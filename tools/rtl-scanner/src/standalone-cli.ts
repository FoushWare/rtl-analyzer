#!/usr/bin/env node
import { lstat, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { runCli, type CliIO } from './cli.js';
import { decidePreviewConsent, inspectPreviewProject, startupNotice, type PreviewEligibility } from './preview-orchestrator.js';
import { DASHBOARD_PORT, startPreviewServices, stopOwnedCompanionProcess, type CompanionOwnership, type ServiceResult } from './preview-services.js';
import { DashboardSession } from './dashboard-session.js';
import { checkProjectDependencies, type DependencyCheck, type PreflightApplication } from './preview-dependencies.js';
import type { PreviewFailure } from './preview-orchestrator.js';
import { describeMissing, discoverProject, type DiscoveryReport } from './preview-discovery.js';
import { applicationId, planGuidedStart, planGuidedStartSet } from './guided-setup.js';
import { ApplicationRuntimeSet } from './preview-applications.js';
import { createBrowserProber } from './locale-detection.js';
import type { StageReporter } from './preview-stages.js';
import { runAutoDetect } from './preview-detection.js';
import { createBrowserReadinessProber } from './readiness-detection.js';
import { probeLoopbackPort } from './preview-services.js';

/** Terminal lines for a read-only discovery report. Discovery failures are reported, never fatal. */
async function discoverySummary(root: string, discover: ((root: string) => Promise<DiscoveryReport>) | undefined): Promise<string[]> {
  let report: DiscoveryReport;
  try { report = await (discover ?? discoverProject)(root); } catch { return ['Project discovery could not read this folder; the static report is unaffected.']; }
  if (!report.applications.length) return [`Discovery: no supported application found (${report.workspace} workspace).`];
  const lines = [`Discovery: ${report.applications.length} application(s), package manager ${report.packageManager}${report.packageManagerAssumed ? ' (assumed; no lockfile)' : ''}.`];
  if (report.needsSelection) lines.push('Discovery: more than one application; a preview needs one to be selected.');
  for (const app of report.applications) {
    const missing = describeMissing(app);
    lines.push(`  ${app.name} (${app.root}): ${missing.length ? `missing: ${missing.join('; ')}` : 'ready'}`);
  }
  return lines;
}

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const browserLaunchTimeoutMs = 5_000;

async function version(): Promise<string> {
  const packageJson = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8')) as { version?: string };
  return packageJson.version ?? '0.0.0';
}

function help(): string {
  return `RTL Analyzer — conservative RTL risk scanning\n\nUsage:\n  rtl-analyzer                    Scan the current directory and open a dashboard\n  rtl-analyzer scan [path] [options]\n  rtl-analyzer preview [--help]\n  rtl-analyzer --help\n  rtl-analyzer --version\n  rtl-analyzer --no-project-scripts        Do not start the project's dev server (static report only)\n\nOptions:\n  --root <path>                 Scan this project root\n  --format <format>             json, markdown, markdown-structured, or dashboard\n  --output-dir <path>           Write report artifacts to this directory\n  --fail-on-findings            Exit 1 when actionable findings exist\n  --embed-source-snippets       Embed bounded source snippets in dashboard output\n`;
}

const io: CliIO = {
  writeStdout: value => process.stdout.write(value),
  writeStderr: value => process.stderr.write(`${value}\n`),
};

/** The process members openDashboard uses; spawn satisfies it, and tests may supply a process-like fake. */
interface LaunchedProcess { once(event: string, listener: (...args: any[]) => void): unknown; removeListener(event: string, listener: (...args: any[]) => void): unknown; kill(signal?: NodeJS.Signals | number): boolean; }
type Launcher = (command: string, args: readonly string[], options: SpawnOptions) => LaunchedProcess;

export function isDirectExecution(invokedPath: string | null, modulePath: string | null, platform = process.platform): boolean {
  if (!invokedPath || !modulePath) return false;
  return platform === 'win32' ? invokedPath.toLowerCase() === modulePath.toLowerCase() : invokedPath === modulePath;
}

export async function openDashboard(path: string, platform = process.platform, launcher: Launcher = spawn, timeoutMs = browserLaunchTimeoutMs): Promise<boolean> {
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer.exe' : 'xdg-open';
  return new Promise(resolve => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<Launcher> | undefined;
    const finish = (opened: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (child) {
        child.removeListener('error', onError);
        child.removeListener('close', onClose);
      }
      resolve(opened);
    };
    const onError = () => finish(false);
    const onClose = (code: number | null) => finish(code === 0);
    try {
      child = launcher(command, [path], { stdio: 'ignore', shell: false });
      child.once('error', onError);
      child.once('close', onClose);
      timer = setTimeout(() => {
        try { child?.kill(); } catch { /* browser process cleanup is best effort */ }
        finish(false);
      }, timeoutMs);
    } catch {
      finish(false);
    }
  });
}

export interface PreviewPlanOptions {
  /** Accepted for compatibility (`--approve-project-scripts`); project startup is already the default. */
  readonly authorized?: boolean;
  /** Explicit opt-out (`--no-project-scripts`): no project script runs. */
  readonly optOut?: boolean;
  readonly interactive?: boolean;
  /** Checks that the executables the startup scripts need are installed. Injectable for tests. */
  readonly dependencies?: (root: string, applications: readonly PreflightApplication[]) => Promise<DependencyCheck>;
  readonly inspect?: (root: string) => Promise<PreviewEligibility>;
  /** Read-only project discovery used to explain a missing preview requirement. */
  readonly discover?: (root: string) => Promise<DiscoveryReport>;
  /** Starts the packaged companion and dashboard server; injectable for tests. */
  readonly start?: (options: Parameters<typeof startPreviewServices>[0]) => Promise<ServiceResult>;
  /** Dashboard port; tests use 0 for an ephemeral port. Default: the fixed port the companion accepts. */
  readonly dashboardPort?: number;
  /** Resolves when the user asks to stop (Ctrl-C or SIGTERM). Injectable for tests. */
  readonly waitForStop?: () => Promise<void>;
}

export interface DefaultDashboardOptions {
  readonly io?: CliIO;
  readonly run?: typeof runCli;
  readonly open?: typeof openDashboard;
  readonly tempRoot?: string;
  readonly root?: string;
  readonly preview?: PreviewPlanOptions;
}

const APPROVE_PROJECT_SCRIPTS = '--approve-project-scripts';
const NO_PROJECT_SCRIPTS = '--no-project-scripts';

/** Aborts on Ctrl-C or SIGTERM. Installed before services start, so startup can be cancelled too. */
function stopSignalController(): AbortController {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return controller;
}

function abortPromise(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
}

export async function runDefaultDashboard(options: DefaultDashboardOptions = {}): Promise<number> {
  const outputDir = await mkdtemp(join(await realpath(options.tempRoot ?? tmpdir()), 'rtl-analyzer-dashboard-'));
  const dashboardPath = join(outputDir, 'rtl-report-dashboard.html');
  const output = options.io ?? io;
  const root = options.root ?? process.cwd();
  // Source snippets are part of the default workflow; they are embedded only inside the external dashboard output.
  // The scan writes the dashboard into outputDir; its HTML must not be echoed to the terminal.
  const scanIo: CliIO = { writeStdout: () => undefined, writeStderr: value => output.writeStderr(value) };
  const code = await (options.run ?? runCli)(['--root', root, '--format', 'dashboard', '--output-dir', outputDir, '--embed-source-snippets'], scanIo);
  let dashboardExists = false;
  try { dashboardExists = (await lstat(dashboardPath)).isFile(); } catch { /* report the scan error below */ }
  if (!dashboardExists) {
    output.writeStderr(`Dashboard was not generated: ${dashboardPath}`);
    return code === 0 ? 2 : code;
  }
  output.writeStderr(`Dashboard: ${dashboardPath}`);

  const preview = options.preview ?? {};
  const interactive = preview.interactive ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const eligibility = await (preview.inspect ?? inspectPreviewProject)(root);
  // Shared by every attempt of this run, so the companion this run spawned is stopped when the run ends, even after a retry.
  const ownership: CompanionOwnership = {};
  const startServices = async (signal: AbortSignal, onStage?: StageReporter): Promise<ServiceResult> => {
    // Runs before any project script. A clearly missing dependency is reported as setup, not as a doomed startup.
    const applications = eligibility.eligible ? eligibility.applications : [];
    onStage?.('prerequisites', 'running');
    const dependencies = await (preview.dependencies ?? checkProjectDependencies)(root, applications);
    if (!dependencies.ok) { onStage?.('prerequisites', 'failed', dependencies.failure.code); return { state: 'startup_failed', failure: dependencies.failure, stop: async () => 'not-held' }; }
    onStage?.('prerequisites', 'done');
    // Announced only now: the dependency check has passed, and this attempt starts the dev server right away.
    if (eligibility.eligible) for (const line of startupNotice(eligibility.commands)) output.writeStderr(line);
    return (preview.start ?? startPreviewServices)({
      root,
      reportPath: join(outputDir, 'rtl-report.json'),
      logDir: outputDir,
      companionEntry: join(dirname(fileURLToPath(import.meta.url)), 'preview-cli.js'),
      log: line => output.writeStderr(line),
      signal,
      ownership,
      onStage,
    });
  };

  if (!eligibility.eligible) {
    // --no-project-scripts also turns Guided Setup off: it can start a project script after approval, and the opt-out forbids that.
    if (preview.optOut) {
      output.writeStderr('Live preview not started: project scripts are disabled by --no-project-scripts. The static report is available.');
    } else if (interactive) {
      return runSession(options, outputDir, dashboardPath, code, { initial: { state: 'unsupported', failure: eligibility.failure }, interactive: true });
    } else {
      output.writeStderr(`Live Preview Unavailable: ${eligibility.failure.message} The static report is available.`);
      // Read-only: names the project's applications and what each still lacks. Nothing is started or written.
      for (const line of await discoverySummary(root, preview.discover)) output.writeStderr(line);
    }
  } else {
    const decision = await decidePreviewConsent(eligibility, {
      authorized: preview.authorized,
      optOut: preview.optOut,
      interactive,
    });
    if (!decision.approved) {
      output.writeStderr(`Live preview not started: ${decision.failure.message}`);
    } else {
      return runSession(options, outputDir, dashboardPath, code, { start: startServices, interactive, ownership });
    }
  }

  if (!(await (options.open ?? openDashboard)(dashboardPath))) output.writeStderr(`Could not open dashboard automatically. Open: ${dashboardPath}`);
  return code;
}

interface SessionRequest {
  /** Startup attempt for an approved project. */
  readonly start?: (signal: AbortSignal) => Promise<ServiceResult>;
  /** Interactive runs keep the page open so the preview modal can offer Retry, Continue, and Cancel. */
  readonly interactive?: boolean;
  /** The companion this run spawns, stopped when the run ends. */
  readonly ownership?: CompanionOwnership;
  /** A state that needs no attempt, such as an unsupported project. */
  readonly initial?: { state: 'unsupported'; failure: PreviewFailure };
}

/**
 * Serves the dashboard for this run and drives the preview state. The CLI stays up until End Review, Ctrl-C, or
 * (non-interactive runs only) a failed startup, which falls back to the static report and exits.
 */
/** Findings recorded by the scan that produced this dashboard. Missing or unreadable report means no derived mappings. */
async function scanFindings(outputDir: string): Promise<Array<{ ruleId: string; sourceMechanism: string; path: string; context: string }>> {
  try {
    const report = JSON.parse(await readFile(join(outputDir, 'rtl-report.json'), 'utf8')) as { findings?: Array<{ ruleId: string; sourceMechanism: string; path: string; context: string }> };
    return Array.isArray(report.findings) ? report.findings.map(f => ({ ruleId: f.ruleId, sourceMechanism: f.sourceMechanism, path: f.path, context: f.context })) : [];
  } catch {
    return [];
  }
}

async function runSession(options: DefaultDashboardOptions, outputDir: string, dashboardPath: string, code: number, request: SessionRequest): Promise<number> {
  const output = options.io ?? io;
  const preview = options.preview ?? {};
  // Owns the companion this run spawns, for guided starts as well as the default path. Stopped when the run ends.
  const ownership = request.ownership ?? {};
  const projectRoot = options.root ?? process.cwd();
  const session = new DashboardSession({
    dashboardDir: outputDir,
    start: request.start,
    log: line => output.writeStderr(line),
    port: preview.dashboardPort,
    guided: {
      root: projectRoot,
      discover: preview.discover ?? discoverProject,
      // M2: read-only Auto Detect. One browser per request, a fresh context per probe, closed when the request ends.
      // A2: a typed Ready Selector is used as given; otherwise readiness is detected and verified first.
      detect: async input => {
        const browser = await createBrowserProber();
        const readiness = await createBrowserReadinessProber();
        try { return await runAutoDetect(input, { directionProberFor: browser.proberFor, readinessProber: readiness.prober }); }
        finally { await browser.close(); await readiness.close(); }
      },
      // Milestone 3: plan from the current discovery and the saved answers. Ports are probed here.
      plan: async answers => planGuidedStart(await (preview.discover ?? discoverProject)(projectRoot), projectRoot, answers, { probePort: probeLoopbackPort }, (root, text) => inspectPreviewProject(root, text), await scanFindings(outputDir)),
      // Runs only the plan the user approved (the dashboard checks the digest). Same services as the default path.
      run: async (plan, signal, onStage) => {
        onStage?.('prerequisites', 'running');
        const dependencies = await (preview.dependencies ?? checkProjectDependencies)(projectRoot, [{ application: applicationId(plan.application), startupScript: plan.script }]);
        if (!dependencies.ok) { onStage?.('prerequisites', 'failed', dependencies.failure.code); return { state: 'startup_failed', failure: dependencies.failure, stop: async () => 'not-held' }; }
        onStage?.('prerequisites', 'done');
        for (const line of startupNotice([`${plan.command}   (${applicationId(plan.application)})`])) output.writeStderr(line);
        return (preview.start ?? startPreviewServices)({
          root: projectRoot,
          reportPath: join(outputDir, 'rtl-report.json'),
          logDir: outputDir,
          companionEntry: join(dirname(fileURLToPath(import.meta.url)), 'preview-cli.js'),
          log: line => output.writeStderr(line),
          signal,
          ownership,
          previewConfigText: plan.configText,
          onStage,
        });
      },
      // B2: a multi-application plan. One companion serves the approved configuration; each application starts through its
      // own companion call, so it holds its own lease. The dependency check runs once, before any application starts.
      multi: {
        plan: async answers => planGuidedStartSet(await (preview.discover ?? discoverProject)(projectRoot), projectRoot, answers, { probePort: probeLoopbackPort }, (root, text) => inspectPreviewProject(root, text), await scanFindings(outputDir)),
        createRuntime: set => new ApplicationRuntimeSet({
          base: {
            root: projectRoot,
            reportPath: join(outputDir, 'rtl-report.json'),
            logDir: outputDir,
            companionEntry: join(dirname(fileURLToPath(import.meta.url)), 'preview-cli.js'),
            log: line => output.writeStderr(line),
          },
          configText: set.configText,
          applications: set.plans.map(plan => applicationId(plan.application)),
          ownership,
          prerequisites: async onStage => {
            onStage?.('prerequisites', 'running');
            const dependencies = await (preview.dependencies ?? checkProjectDependencies)(projectRoot, set.plans.map(plan => ({ application: applicationId(plan.application), startupScript: plan.script })));
            if (!dependencies.ok) { onStage?.('prerequisites', 'failed', dependencies.failure.code); return dependencies.failure; }
            onStage?.('prerequisites', 'done');
            for (const plan of set.plans) for (const line of startupNotice([`${plan.command}   (${applicationId(plan.application)})`])) output.writeStderr(line);
            return undefined;
          },
        }, { start: preview.start }),
      },
    },
  });
  const openPage = options.open ?? openDashboard;
  try {
    await session.listen();
  } catch (error) {
    // Same wording as the earlier port check, so a busy dashboard port reads the same to the user.
    const port = preview.dashboardPort ?? DASHBOARD_PORT;
    const busy = (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE';
    output.writeStderr(busy
      ? `Couldn't Start Live Preview: Port ${port} is in use by another process. RTL Analyzer did not stop it; free the port and retry. The static report is available.`
      : "Couldn't Start Live Preview: The local dashboard server did not answer. The static report is available.");
    if (!(await openPage(dashboardPath))) output.writeStderr(`Could not open dashboard automatically. Open: ${dashboardPath}`);
    return code;
  }
  const stopSignal = stopSignalController();
  stopSignal.signal.addEventListener('abort', () => { void session.end(); }, { once: true });

  if (request.initial) session.setInitial(request.initial.state, request.initial.failure);
  const attempt = request.start ? session.begin() : undefined;
  if (!request.interactive && attempt) {
    await attempt;
    if (session.status().state !== 'ready') {
      output.writeStderr(`Couldn't Start Live Preview: ${session.status().failure?.message ?? 'Startup failed.'} The static report is available.`);
      await session.end();
      stopOwnedCompanionProcess(ownership);
      if (!(await openPage(dashboardPath))) output.writeStderr(`Could not open dashboard automatically. Open: ${dashboardPath}`);
      return code;
    }
  }

  if (session.status().state === 'ready') output.writeStderr(`Live preview ready: ${session.url}`);
  output.writeStderr(`Dashboard: ${session.url}`);
  if (!(await openPage(session.url))) output.writeStderr(`Could not open dashboard automatically. Open: ${session.url}`);
  void (preview.waitForStop ?? (() => abortPromise(stopSignal.signal)))().then(() => session.end());
  await session.waitForEnd();
  stopOwnedCompanionProcess(ownership);
  output.writeStderr('Live preview services owned by this run were stopped.');
  return code;
}

/**
 * Project-script flags apply only to the default dashboard command. Any other argument list is left to its own command,
 * which keeps its existing argument checks.
 */
export function parseProjectScriptFlags(argv: readonly string[]): { isDefaultCommand: boolean; authorized: boolean; optOut: boolean; error?: string } {
  const authorized = argv.includes(APPROVE_PROJECT_SCRIPTS);
  const optOut = argv.includes(NO_PROJECT_SCRIPTS);
  // Flags count only when nothing else is on the command line (the bare `rtl-analyzer` command with flags).
  const isDefaultCommand = argv.every(arg => arg === APPROVE_PROJECT_SCRIPTS || arg === NO_PROJECT_SCRIPTS);
  if (!isDefaultCommand) return { isDefaultCommand, authorized: false, optOut: false };
  if (authorized && optOut) return { isDefaultCommand, authorized, optOut, error: APPROVE_PROJECT_SCRIPTS + ' and ' + NO_PROJECT_SCRIPTS + ' cannot be used together.' };
  return { isDefaultCommand, authorized, optOut };
}

export async function main(argv: string[], output: CliIO = io): Promise<number> {
  const scriptFlags = parseProjectScriptFlags(argv);
  if (scriptFlags.error) {
    output.writeStderr(scriptFlags.error);
    return 2;
  }
  if (scriptFlags.isDefaultCommand) return runDefaultDashboard({ io: output, preview: { authorized: scriptFlags.authorized, optOut: scriptFlags.optOut } });
  if (argv[0] === '--help' || argv[0] === '-h') {
    output.writeStdout(help());
    return 0;
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    output.writeStdout(`${await version()}\n`);
    return 0;
  }
  if (argv[0] === 'preview') {
    // The preview CLI consumes process argv and stays lazy for read-only scans.
    if (argv.slice(1).some(arg => !['--help', '-h'].includes(arg)) || argv.length > 2) {
      output.writeStderr('Unknown option. Use rtl-analyzer preview --help.');
      return 2;
    }
    if (argv.length === 2) {
      output.writeStdout('Usage: RTL_PROJECT_ROOT=/absolute/project rtl-preview (or rtl-analyzer preview)\nServe dashboard reports on http://127.0.0.1:4320. See README for project, preview, Chromium and state prerequisites.\n');
      return 0;
    }
    await import('./preview-companion.js');
    return 0;
  }
  if (argv[0] !== 'scan') {
    output.writeStderr(`Unknown command: ${argv[0]}. Use --help for usage.`);
    return 2;
  }
  const scanArgs = argv.slice(1);
  const firstPath = scanArgs[0];
  if (firstPath && !firstPath.startsWith('-')) {
    scanArgs.splice(0, 1, '--root', firstPath);
  }
  return runCli(scanArgs, output);
}

const invokedPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
const modulePath = await realpath(fileURLToPath(import.meta.url)).catch(() => null);
if (isDirectExecution(invokedPath, modulePath)) process.exitCode = await main(process.argv.slice(2));
