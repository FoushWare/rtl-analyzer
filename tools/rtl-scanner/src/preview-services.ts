import type { StageId, StageReporter } from './preview-stages.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { openSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { PreviewFailure, PreviewState } from './preview-orchestrator.js';
import { classifyStartupFailure, sanitizeDiagnosticText, type StartupEvidence } from './preview-diagnostics.js';
import { detectPackageManager } from './preview-dependencies.js';
import { hash as configHash } from './model.js';
import { COMPANION_BOOTSTRAP_HEADER, projectRootDigest, readCompanionBootstrap } from './companion-auth.js';

// Orchestrates the packaged preview companion. All preview runtime logic (original dev-server start, identity
// checks, ownership and cleanup) lives in the companion (preview-companion.ts); this module starts the companion as a process,
// waits on its HTTP API, and holds this run's lease. The dashboard server lives in dashboard-session.ts.

export const COMPANION_PORT = 4318;
export const DASHBOARD_PORT = 4320;
export const DASHBOARD_FILE = 'rtl-report-dashboard.html';
export const DASHBOARD_ORIGIN = `http://127.0.0.1:${DASHBOARD_PORT}`;
const COMPANION_ORIGIN = `http://127.0.0.1:${COMPANION_PORT}`;
const COMPANION_READY_TIMEOUT_MS = 15_000;
const ORIGINAL_START_TIMEOUT_MS = 30_000;
// The original start may legitimately take as long as its configured startupTimeoutMs (at most 180 s). This outer timeout
// must exceed that, so a valid slow start is never cut off here.
const ORIGINAL_START_HTTP_TIMEOUT_MS = 240_000;
// Mapping probes are read-only and cheap, so every finding is probed within a time budget, not a fixed prefix:
// in a large report the mapped findings can sit far behind the first findings.
const MAPPING_PROBE_BUDGET_MS = 20_000;
const COMPANION_LOG = 'preview-companion.log';
const COMPANION_STDERR_TAIL = 2000;

/**
 * `released`: this run's lease was released (the companion stops the original when no other session holds one).
 * `not-held`: this run never obtained a lease, so there was nothing to release.
 * `release-failed`: the companion did not confirm the release; the original may still be running.
 */
export type ReleaseOutcome = 'released' | 'not-held' | 'release-failed';

export type ServiceResult =
  | { readonly state: 'ready'; readonly stop: () => Promise<ReleaseOutcome>; readonly companion?: { readonly origin: string; readonly bootstrap: string }; readonly applications?: readonly ApplicationOutcome[] }
  | { readonly state: Exclude<PreviewState, 'ready' | 'starting'>; readonly failure: PreviewFailure; readonly stop: () => Promise<ReleaseOutcome>; readonly applications?: readonly ApplicationOutcome[]; /** A partial multi-application start: the companion of the applications that are running. */ readonly companion?: { readonly origin: string; readonly bootstrap: string } };

/** The companion process a run spawned. Shared across retries of the same run. */
export interface CompanionOwnership { companion?: ChildProcess }

/** Every application a generated plan configures, in its own order. Empty when the text is not a plan. */
export function configuredApplications(configText: string): string[] {
  try {
    return Object.keys((JSON.parse(configText) as { applications?: Record<string, unknown> }).applications ?? {});
  } catch {
    return [];
  }
}

/** The single application a generated plan configures, read from its own text. Undefined when none is present. */
function generatedApplicationOf(configText: string): string | undefined {
  try {
    const applications = (JSON.parse(configText) as { applications?: Record<string, unknown> }).applications ?? {};
    return Object.keys(applications)[0];
  } catch {
    return undefined;
  }
}

/** Stops the companion this run spawned, if any, after its leases are released. Reused companions are never touched. */
export function stopOwnedCompanionProcess(ownership: CompanionOwnership | undefined): void {
  if (!ownership?.companion) return;
  stopOwnedCompanion(ownership.companion);
  ownership.companion = undefined;
}

/** Fields this module reads from companion responses; each is checked before use. */
export interface CompanionBody {
  readonly route?: unknown;
  readonly error?: unknown;
  /** Bounded, redacted startup evidence from the runtime (present on a failed original start). */
  readonly diagnostics?: unknown;
  readonly original?: { readonly available?: unknown; readonly reason?: unknown };
  readonly originalLease?: { readonly application?: unknown; readonly token?: unknown };
}

export interface ServiceDependencies {
  readonly probePort?: (port: number) => Promise<boolean>;
  readonly health?: (origin: string) => Promise<Record<string, unknown> | null>;
  readonly spawnCompanion?: (root: string, entry: string, logPath: string, extraEnv?: Record<string, string>) => ChildProcess;
  readonly fetchJson?: (url: string, init?: RequestInit) => Promise<{ status: number; body: CompanionBody }>;
  /** Reads the companion's bootstrap secret for a port (injectable for tests). */
  readonly readBootstrap?: (port: number) => string | undefined;
}

export interface ServiceOptions {
  /** Absolute project root; must be the same root the scan used. */
  readonly root: string;
  /** Path to the `rtl-report.json` written by the scan. */
  readonly reportPath: string;
  /** Directory for the companion log. */
  readonly logDir: string;
  /** Path to the packaged companion entry (`dist/preview-cli.js`). */
  readonly companionEntry: string;
  readonly log?: (line: string) => void;
  /** Reports each real startup stage transition (A3). Optional. */
  readonly onStage?: StageReporter;
  /** Aborting releases this run's lease (if any) and reports `CANCELLED`. The CLI never signals the companion. */
  readonly signal?: AbortSignal;
  /** Records the companion this run spawned (never a reused one), so the run can stop it when it ends. */
  readonly ownership?: CompanionOwnership;
  /** Milestone 3: generated preview configuration, passed to the companion in memory. Its digest must match. */
  readonly previewConfigText?: string;
  /**
   * B2: the application of the configuration this start targets. Each application of a multi-application plan gets its
   * own start, so its own lease. Absent: the configuration's first application (the single-application behaviour).
   */
  readonly application?: string;
}

/** B2: one application's outcome inside a multi-application start. */
export interface ApplicationOutcome {
  readonly application: string;
  readonly state: 'pending' | 'starting' | 'ready' | 'failed' | 'stopped';
  readonly failure?: PreviewFailure;
  /** The application's original address, from the approved plan. Added by the dashboard session for display. */
  readonly origin?: string;
}

/** True when nothing listens on the loopback port. Any listener, including one of ours, counts as occupied. */
export function probeLoopbackPort(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createNetServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

export async function healthOf(origin: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return null;
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function fetchJsonDefault(url: string, init?: RequestInit): Promise<{ status: number; body: CompanionBody }> {
  const isOriginalStart = init?.method === 'POST' && url.includes('/contextual-preview/original');
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(isOriginalStart ? ORIGINAL_START_HTTP_TIMEOUT_MS : ORIGINAL_START_TIMEOUT_MS) });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as CompanionBody };
}

// Companion error codes that describe configuration rather than a failed start. Startup failures are classified instead.
const ORIGINAL_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  UNAPPROVED_PREVIEW_ORIGIN: 'The original application origin must be an http://127.0.0.1 address in rtl-preview.config.json.',
  ORIGINAL_APPLICATION_NOT_CONFIGURED: 'rtl-preview.config.json does not configure an original application origin.',
};

/** Codes that come from a failed original start and are explained with a classified diagnostic. */
const ORIGINAL_STARTUP_CODES = new Set(['ORIGINAL_PREVIEW_STARTUP_FAILED', 'ORIGINAL_PREVIEW_PORT_OCCUPIED', 'PREVIEW_STARTUP_SCRIPT_MISSING']);

/** Copies only the known, typed fields of a runtime diagnostic. Anything else in the body is ignored. */
function evidenceFrom(raw: unknown): Omit<StartupEvidence, 'code'> {
  if (typeof raw !== 'object' || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const text = (field: unknown) => (typeof field === 'string' ? field : undefined);
  const number = (field: unknown) => (typeof field === 'number' && Number.isFinite(field) ? field : undefined);
  return {
    ...(text(value.reason) ? { reason: text(value.reason) } : {}),
    ...(value.exitCode === null ? { exitCode: null } : number(value.exitCode) !== undefined ? { exitCode: number(value.exitCode) } : {}),
    ...(value.signal === null ? { signal: null } : text(value.signal) ? { signal: text(value.signal) } : {}),
    ...(text(value.spawnErrorCode) ? { spawnErrorCode: text(value.spawnErrorCode) } : {}),
    ...(text(value.command) ? { command: text(value.command) } : {}),
    ...(text(value.startupScript) ? { startupScript: text(value.startupScript) } : {}),
    ...(text(value.cwd) ? { cwd: text(value.cwd) } : {}),
    ...(number(value.port) !== undefined ? { port: number(value.port) } : {}),
    ...(number(value.waitedMs) !== undefined ? { waitedMs: number(value.waitedMs) } : {}),
    ...(text(value.output) ? { output: text(value.output) } : {}),
  };
}

/** Startup failure for the page: a classified diagnostic, with the stable code kept for compatibility. */
async function originalStartFailure(root: string, code: string, body: CompanionBody, status: number): Promise<PreviewFailure> {
  if (!ORIGINAL_STARTUP_CODES.has(code)) {
    return failure('ORIGINAL_START_FAILED', `The original application did not start: ${describeOriginalError(code, `HTTP ${status}`)}`);
  }
  const packageInfo = await detectPackageManager(root).catch(() => undefined);
  const diagnostic = classifyStartupFailure({
    ...evidenceFrom(body.diagnostics),
    code,
    cwd: root,
    ...(packageInfo ? { packageManager: packageInfo.name, installCommand: packageInfo.installCommand } : {}),
  });
  return { code: 'ORIGINAL_START_FAILED', message: `${diagnostic.title}. ${diagnostic.explanation}`, diagnostic };
}

function describeOriginalError(error: unknown, fallback: string): string {
  const code = typeof error === 'string' ? error : fallback;
  return ORIGINAL_ERROR_MESSAGES[code] ?? code;
}

/** Stops a companion this run spawned and that never became ready. Signals only our own child handle. */
function stopOwnedCompanion(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

function failure(code: string, message: string): PreviewFailure {
  return { code, message };
}

/** A port that another process or service owns. The message names the port; the diagnostic explains the next step. */
function portConflict(code: string, port: number, message: string): PreviewFailure {
  return { code, message, diagnostic: classifyStartupFailure({ code, port }) };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Starts (or reuses) the companion and proves readiness: companion health for this root, and one original-application
 * runtime started through the companion's own contextual-preview route. Nothing is reported `ready` before that.
 */
export async function startPreviewServices(options: ServiceOptions, deps: ServiceDependencies = {}): Promise<ServiceResult> {
  const log = options.log ?? (() => undefined);
  const probePort = deps.probePort ?? probeLoopbackPort;
  const health = deps.health ?? healthOf;
  const fetchJson = deps.fetchJson ?? fetchJsonDefault;
  // The companion is detached so a terminal Ctrl-C reaches only this CLI. It exits by itself once no session holds a
  // lease, so the CLI never signals a companion that another session may be using. Output goes to a log file, so a
  // closed pipe cannot break the companion after this CLI exits.
  const spawnCompanion = deps.spawnCompanion ?? ((root: string, entry: string, logPath: string, extraEnv?: Record<string, string>) => {
    const logFd = openSync(logPath, 'a');
    const child = spawn(process.execPath, [entry], {
      cwd: root,
      env: { ...process.env, RTL_PROJECT_ROOT: root, RTL_PREVIEW_EXIT_WHEN_IDLE: '1', RTL_PREVIEW_OWNER_PID: String(process.pid), ...extraEnv },
      stdio: ['ignore', logFd, logFd],
      shell: false,
      detached: true,
    });
    child.unref();
    return child;
  });

  const root = await realpath(options.root);
  // Milestone 3: when a generated configuration is used, a companion is reused only if it reports the same digest.
  const expectedConfigDigest = options.previewConfigText === undefined ? undefined : configHash(`preview-config\0${options.previewConfigText}`);
  const cancelled = () => options.signal?.aborted === true;
  // This run's lease on the original server. Set only after the companion confirms the start.
  let lease: { application: string; token: string } | undefined;
  const logPath = join(options.logDir, COMPANION_LOG);
  // Releases only this run's lease; never signals the companion. Safe to call repeatedly, and it also releases a
  // lease that arrives after an earlier call (cancellation can overlap a start request that is still in flight).
  // Every call to the companion carries the bootstrap secret once the companion is ready (see companion-auth.ts).
  let bootstrap: string | undefined;
  const companionFetch = (url: string, init?: RequestInit) => fetchJson(url, bootstrap ? { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), [COMPANION_BOOTSTRAP_HEADER]: bootstrap } } : init);
  const stop = async (): Promise<ReleaseOutcome> => {
    const held = lease;
    if (!held) return 'not-held';
    lease = undefined;
    try {
      const response = await companionFetch(`${COMPANION_ORIGIN}/contextual-preview/original/release`, {
        method: 'POST',
        headers: { origin: DASHBOARD_ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ application: held.application, lease: held.token }),
      });
      return response.status === 200 ? 'released' : 'release-failed';
    } catch {
      return 'release-failed';
    }
  };
  // A3: the stage in progress, so a failure is attributed to the step that failed.
  let currentStage: StageId | undefined;
  const enter = (id: StageId) => { currentStage = id; options.onStage?.(id, 'running'); };
  const finish = (id: StageId) => { options.onStage?.(id, 'done'); };
  const fail = async (state: 'unsupported' | 'startup_failed', reason: PreviewFailure): Promise<ServiceResult> => {
    if (currentStage) options.onStage?.(currentStage, 'failed', reason.code);
    await stop();
    return { state, failure: reason, stop: async () => 'not-held' };
  };
  const cancelledResult = () => fail('startup_failed', failure('CANCELLED', 'Live preview startup was cancelled. Owned services were stopped.'));

  enter('companion');
  // 1. Companion: reuse only a companion that serves this exact root; otherwise the port must be free.
  const existing = await health(COMPANION_ORIGIN);
  if (existing) {
    if (expectedConfigDigest !== undefined && existing.service === 'rtl-preview-companion' && existing.projectRootDigest === projectRootDigest(root) && existing.previewConfigDigest !== expectedConfigDigest) {
      return fail('startup_failed', { code: 'PREVIEW_CONFIG_MISMATCH', message: `A preview companion for a different configuration is already running on port ${COMPANION_PORT}. RTL Analyzer did not stop it; stop that companion and retry.` });
    }
    if (existing.service !== 'rtl-preview-companion' || existing.projectRootDigest !== projectRootDigest(root)) {
      return fail('startup_failed', portConflict('PORT_CONFLICT_COMPANION', COMPANION_PORT, `Port ${COMPANION_PORT} is serving a different service or project. RTL Analyzer did not stop it.`));
    }
    log(`Reusing the preview companion already serving this project on port ${COMPANION_PORT}.`);
  } else {
    if (!(await probePort(COMPANION_PORT))) {
      return fail('startup_failed', portConflict('PORT_CONFLICT_COMPANION', COMPANION_PORT, `Port ${COMPANION_PORT} is in use by another process. RTL Analyzer did not stop it; free the port and retry.`));
    }
    const companion = spawnCompanion(root, options.companionEntry, logPath, options.previewConfigText === undefined ? undefined : { RTL_PREVIEW_CONFIG_JSON: options.previewConfigText });
    if (options.ownership) options.ownership.companion = companion;
    let stderrTail = '';
    companion.stderr?.on('data', chunk => { stderrTail = `${stderrTail}${String(chunk)}`.slice(-COMPANION_STDERR_TAIL); });
    const exited = new Promise<'exited'>(resolve => companion.once('exit', () => resolve('exited')));
    const deadline = Date.now() + COMPANION_READY_TIMEOUT_MS;
    let ready = false;
    while (Date.now() < deadline && !cancelled()) {
      const probe = await health(COMPANION_ORIGIN);
      if (probe && probe.service === 'rtl-preview-companion' && probe.projectRootDigest === projectRootDigest(root) && (expectedConfigDigest === undefined || probe.previewConfigDigest === expectedConfigDigest)) { ready = true; break; }
      if (companion.exitCode !== null || companion.signalCode !== null) break;
      await Promise.race([sleep(150), exited]);
    }
    if (cancelled()) return cancelledResult();
    if (!ready) {
      // This run spawned the companion and it never became ready, so this run stops that child before reporting.
      stopOwnedCompanion(companion);
      const logged = await readFile(logPath, 'utf8').then(text => text.slice(-COMPANION_STDERR_TAIL), () => '');
      const output = (stderrTail || logged).trim();
      const diagnostic = classifyStartupFailure({ code: 'COMPANION_START_FAILED', port: COMPANION_PORT, output, ...(companion.exitCode !== null ? { reason: 'exited', exitCode: companion.exitCode } : { reason: 'timeout' }) });
      return fail('startup_failed', { code: 'COMPANION_START_FAILED', message: `${diagnostic.title}. ${diagnostic.explanation}`, diagnostic });
    }
    log(`Preview companion ready on port ${COMPANION_PORT}.`);
  }

  finish('companion');
  bootstrap = (deps.readBootstrap ?? readCompanionBootstrap)(COMPANION_PORT);
  if (!bootstrap) return fail('startup_failed', failure('COMPANION_AUTH_UNAVAILABLE', 'The preview companion did not publish its authorization secret. Restart the preview.'));

  // 2. Find a finding that the companion maps to a configured preview route. Read-only: nothing starts yet.
  let report: { inputDigest?: string; policyDigest?: string; findings?: Array<{ id: string }> };
  try {
    report = JSON.parse(await readFile(options.reportPath, 'utf8'));
  } catch {
    return fail('startup_failed', failure('REPORT_UNREADABLE', 'The scan report could not be read for preview mapping.'));
  }
  const params = (findingId: string) => new URLSearchParams({ findingId, inputDigest: String(report.inputDigest), policyDigest: String(report.policyDigest), mode: 'ltr' });
  // Milestone 3: a generated plan names its application, so the original starts directly. Findings are not needed to start it.
  if (options.previewConfigText !== undefined) {
    if (cancelled()) return cancelledResult();
    enter('original');
    const application = options.application ?? generatedApplicationOf(options.previewConfigText);
    if (!application || !configuredApplications(options.previewConfigText).includes(application)) return fail('startup_failed', failure('PREVIEW_CONFIG_INVALID', 'The generated preview plan names no application.'));
    try {
      const started = await companionFetch(`${COMPANION_ORIGIN}/preview/application/start?application=${encodeURIComponent(application)}`, { method: 'POST', headers: { origin: DASHBOARD_ORIGIN } });
      if (started.status !== 200) {
        const code = typeof started.body?.error === 'string' ? started.body.error : `HTTP ${started.status}`;
        return fail('startup_failed', await originalStartFailure(root, code, started.body ?? {}, started.status));
      }
      if (started.body?.original?.available !== true) return fail('startup_failed', failure('ORIGINAL_START_FAILED', 'The original application did not become ready.'));
      const granted = started.body?.originalLease;
      if (typeof granted?.application === 'string' && typeof granted?.token === 'string') lease = { application: granted.application, token: granted.token };
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      const diagnostic = timedOut ? classifyStartupFailure({ code: 'ORIGINAL_PREVIEW_STARTUP_FAILED', reason: 'timeout' }) : classifyStartupFailure({ code: 'COMPANION_REQUEST_FAILED', port: COMPANION_PORT, output: error instanceof Error ? sanitizeDiagnosticText(error.message) : '' });
      return fail('startup_failed', { code: 'ORIGINAL_START_FAILED', message: `${diagnostic.title}. ${diagnostic.explanation}`, diagnostic });
    }
    if (cancelled()) return cancelledResult();
    finish('original');
    options.onStage?.('ready', 'done');
    return { state: 'ready', stop, companion: { origin: COMPANION_ORIGIN, bootstrap } };
  }
  let mappedFinding: string | undefined;
  let mappingError: string | undefined;
  const probeDeadline = Date.now() + MAPPING_PROBE_BUDGET_MS;
  for (const finding of report.findings ?? []) {
    if (Date.now() > probeDeadline) break;
    if (cancelled()) return cancelledResult();
    try {
      const response = await companionFetch(`${COMPANION_ORIGIN}/contextual-preview?${params(finding.id)}`);
      if (response.status === 200 && response.body?.route) { mappedFinding = finding.id; break; }
      if (response.status !== 200) mappingError ??= String(response.body?.error ?? `HTTP ${response.status}`);
    } catch (error) {
      mappingError ??= error instanceof Error ? error.message : 'Preview mapping request failed.';
    }
  }
  if (!mappedFinding) {
    if (mappingError) return fail('startup_failed', failure('PREVIEW_MAPPING_FAILED', `Preview mapping failed: ${mappingError}`));
    return fail('unsupported', failure('PREVIEW_NO_MAPPED_FINDINGS', 'No finding in this report maps to a configured preview route.'));
  }

  // 3. Start the original application through the companion's own route (Origin = this dashboard's origin).
  if (cancelled()) return cancelledResult();
  try {
    const started = await companionFetch(`${COMPANION_ORIGIN}/contextual-preview/original?${params(mappedFinding)}`, {
      method: 'POST',
      headers: { origin: DASHBOARD_ORIGIN },
    });
    if (started.status !== 200) {
      const code = typeof started.body?.error === 'string' ? started.body.error : `HTTP ${started.status}`;
      return fail('startup_failed', await originalStartFailure(root, code, started.body ?? {}, started.status));
    }
    if (started.body?.original?.available !== true) {
      return fail('startup_failed', failure('ORIGINAL_START_FAILED', `The original application did not become ready: ${String(started.body?.original?.reason ?? 'no reason reported')}`));
    }
    // Older companions omit the lease; this run then has nothing to release and reports `not-held`.
    const granted = started.body?.originalLease;
    if (typeof granted?.application === 'string' && typeof granted?.token === 'string') {
      lease = { application: granted.application, token: granted.token };
    }
  } catch (error) {
    // The companion did not answer in time, or the connection dropped. Either way the original start is unconfirmed.
    // A timeout means the original is still starting or never answered; an error means the companion itself was unreachable.
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    const diagnostic = timedOut
      ? classifyStartupFailure({ code: 'ORIGINAL_PREVIEW_STARTUP_FAILED', reason: 'timeout' })
      : classifyStartupFailure({ code: 'COMPANION_REQUEST_FAILED', port: COMPANION_PORT, output: error instanceof Error ? sanitizeDiagnosticText(error.message) : '' });
    return fail('startup_failed', { code: 'ORIGINAL_START_FAILED', message: `${diagnostic.title}. ${diagnostic.explanation}`, diagnostic });
  }

  if (cancelled()) return cancelledResult();
  options.onStage?.('ready', 'done');
  return { state: 'ready', stop, companion: { origin: COMPANION_ORIGIN, bootstrap } };
}
