import { StageLog, type StageReporter, type StageSnapshot } from './preview-stages.js';
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { CONTROLS_MARKUP, CONTROLS_SCRIPT } from './dashboard-controls.js';
import type { PreviewFailure } from './preview-orchestrator.js';
import { formatDiagnosticsForCopy } from './preview-diagnostics.js';
import type { DiscoveryReport } from './preview-discovery.js';
import { summarizeForSetup, validateAnswers, validateAnswerSet, type GuidedAnswers, type GuidedPlan, type GuidedPlanResult, type GuidedPlanSet, type GuidedPlanSetResult } from './guided-setup.js';
import type { ApplicationRuntimeSet } from './preview-applications.js';
import { parseDetectRequest, type DetectionResult } from './locale-detection.js';
import { COMPANION_PORT, DASHBOARD_FILE, DASHBOARD_PORT, type ApplicationOutcome, type ServiceResult } from './preview-services.js';
import { COMPANION_BOOTSTRAP_HEADER, COMPANION_SESSION_HEADER, isAllowedLoopbackHost, readCompanionBootstrap, redactAbsolutePaths } from './companion-auth.js';

// Owns the dashboard HTTP server for an interactive run and the preview state shown to the page. The page can
// only drive this session: it cannot reach the companion's lease, and every action needs the per-run secret.

export type SessionState = 'starting' | 'ready' | 'unsupported' | 'startup_failed' | 'static' | 'ended';

export interface SessionStatus {
  readonly state: SessionState;
  readonly failure?: PreviewFailure;
  /** A3: startup stages with their real results, present once an attempt has started. */
  readonly stages?: readonly StageSnapshot[];
  /** B2: per-application state of a multi-application plan, in plan order. Absent for a single application. */
  readonly applications?: readonly ApplicationOutcome[];
}

export interface DashboardSessionOptions {
  /** Directory that contains the generated dashboard HTML. */
  readonly dashboardDir: string;
  /** One startup attempt. Called again on Retry Preview. */
  readonly start?: (signal: AbortSignal, onStage?: StageReporter) => Promise<ServiceResult>;
  readonly log?: (line: string) => void;
  /** Use 0 in tests; the default is the fixed dashboard port the companion accepts. */
  readonly port?: number;
  /** Milestone 2 guided setup: read-only discovery of this project, used by the dashboard's setup panel. */
  readonly guided?: {
    readonly root: string;
    readonly discover: (root: string) => Promise<DiscoveryReport>;
    /** Milestone 3: plans the preview for saved answers (ports are checked here). Absent: no start is offered. */
    readonly plan?: (answers: GuidedAnswers) => Promise<GuidedPlanResult>;
    /** Runs the approved plan. Called only after the user approved this exact plan digest. */
    readonly run?: (plan: GuidedPlan, signal: AbortSignal, onStage?: StageReporter) => Promise<ServiceResult>;
    /** M2: read-only Auto Detect for a loopback Preview URL. Absent: the detect endpoint answers 404. */
    readonly detect?: (input: DetectRequest) => Promise<DetectionResult>;
    /** B2: multi-application plan. Absent: only a single application can be planned and started. */
    readonly multi?: {
      /** Plans every selected application as one set. Each set digest covers all of its routes, selectors and ports. */
      readonly plan: (answers: readonly GuidedAnswers[]) => Promise<GuidedPlanSetResult>;
      /** Creates the runtimes of an approved set. Starting, stopping and retry go through this object only. */
      readonly createRuntime: (set: GuidedPlanSet) => ApplicationRuntimeSet;
    };
  };
}

/** Input accepted by the detect endpoint after validation. */
export interface DetectRequest {
  readonly baseUrl: string;
  readonly readySelector: string;
  readonly declaredParams: Record<string, string>;
}

/** The plan as the page may show it: everything except the configuration text, which stays in memory. */
function publicPlan(plan: GuidedPlan): Omit<GuidedPlan, 'configText'> {
  const { configText: _configText, ...rest } = plan;
  return rest;
}

/** How long ending a session waits for busy connections before closing them. */
const SESSION_END_CONNECTION_GRACE_MS = 1_000;

export class DashboardSession {
  private server?: Server;
  private port = 0;
  private readonly secret = randomUUID();
  private state: SessionState = 'static';
  private detecting = false;
  private failure?: PreviewFailure;
  /** A3: the latest real result of each startup stage. Reset when an attempt begins. */
  private readonly stageLog = new StageLog();
  private services?: { readonly stop: () => Promise<'released' | 'not-held' | 'release-failed'>; readonly companion?: { readonly origin: string; readonly bootstrap: string } };
  // The companion session token this dashboard hands to its page. It is reused while the companion accepts it, replaced
  // only after the companion rejects it (for example after a restart), and minted once for concurrent requests.
  private pageToken?: string;
  private pageTokenMint?: Promise<string | undefined>;
  // The companion bootstrap secret under which pageToken was issued.
  private pageTokenBootstrap?: string;
  private attempt?: { readonly controller: AbortController; readonly done: Promise<void> };
  private readonly endedPromise: Promise<void>;
  private resolveEnded!: () => void;
  private ended = false;
  // Guided setup answers. Held in memory for this session only; never written to the project.
  private guidedAnswers?: GuidedAnswers;
  // The plan the user approved. Retry reuses it; a new approval replaces it.
  private approvedPlan?: GuidedPlan;
  // B2: the selected applications of a multi-application plan, the approved set, and its runtimes. Exclusive with the
  // single-application answers above: saving one kind of answers replaces the other.
  private guidedAnswerSet?: readonly GuidedAnswers[];
  private approvedSet?: GuidedPlanSet;
  private runtimeSet?: ApplicationRuntimeSet;

  constructor(private readonly options: DashboardSessionOptions) {
    this.endedPromise = new Promise(resolve => { this.resolveEnded = resolve; });
  }

  /** Binds the dashboard port and checks that the page answers. Throws when the port is unavailable. */
  async listen(): Promise<void> {
    const server = createServer((request, response) => { void this.handle(request, response); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? DASHBOARD_PORT, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    const check = await fetch(this.url, { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!check?.ok) {
      server.close();
      throw new Error('The local dashboard server did not answer.');
    }
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/${DASHBOARD_FILE}`;
  }

  /** Sets a state that needs no startup attempt (for example, an unsupported project). */
  setInitial(state: 'unsupported', failure: PreviewFailure): void {
    this.state = state;
    this.failure = failure;
  }

  status(): SessionStatus {
    const stages = this.stageLog.snapshot();
    const origins = new Map((this.approvedSet?.plans ?? []).map(plan => [plan.application, plan.origin] as const));
    const applications = this.runtimeSet?.statuses().map(status => (origins.has(status.application) ? { ...status, origin: origins.get(status.application) } : status));
    return { state: this.state, ...(this.failure ? { failure: this.failure } : {}), ...(stages.length ? { stages } : {}), ...(applications ? { applications } : {}) };
  }

  /** Runs one startup attempt in the background. Retry Preview and the first run both use this. */
  begin(only?: string): Promise<void> {
    const guided = this.options.guided;
    const runtime = this.runtimeSet;
    const start = runtime ? (signal: AbortSignal, onStage?: StageReporter) => runtime.startMissing(signal, onStage, only) : (this.options.start ?? (this.approvedPlan && guided?.run ? (signal: AbortSignal) => guided.run!(this.approvedPlan!, signal) : undefined));
    if (this.attempt || this.ended || !start) return this.attempt?.done ?? Promise.resolve();
    const controller = new AbortController();
    this.stageLog.reset();
    this.state = 'starting';
    this.failure = undefined;
    const done = (async () => {
      const result = await start(controller.signal, this.stageLog.report);
      if (this.attempt?.controller !== controller || this.ended) {
        // Cancelled or ended while starting: release anything this attempt acquired and record nothing.
        await result.stop();
        return;
      }
      this.attempt = undefined;
      if (result.state === 'ready') {
        this.services = result;
        this.state = 'ready';
        this.failure = undefined;
      } else {
        this.state = result.state;
        this.failure = result.failure;
        // B2: applications that started in a partial result keep their leases until this session stops them or Retry
        // restarts the rest. Holding the result is what lets the end of the session release them.
        if (result.applications?.some(application => application.state === 'ready')) this.services = result;
      }
    })().catch(error => {
      if (this.attempt?.controller === controller) {
        this.attempt = undefined;
        this.state = 'startup_failed';
        this.failure = { code: 'STARTUP_ERROR', message: error instanceof Error ? error.message : 'Startup failed.' };
      }
    });
    this.attempt = { controller, done };
    return done;
  }

  /** Resolves once the session has ended (End Review, Cancel of the whole run, or shutdown). */
  waitForEnd(): Promise<void> {
    return this.endedPromise;
  }

  /** Releases this run's lease, aborts any startup, and closes the dashboard server. Safe to call repeatedly. */
  async end(): Promise<void> {
    if (this.ended) return this.endedPromise;
    this.ended = true;
    await this.revokePageTokens();
    await this.cancelWork(true);
    this.state = 'ended';
    // close() waits for every open connection. Idle keep-alive connections are dropped at once; a connection that is still busy
    // (an open dashboard tab, a stalled client) gets a short grace period and is then closed, so ending a session is bounded.
    await new Promise<void>(resolve => {
      const server = this.server;
      if (!server) { resolve(); return; }
      server.close(() => resolve());
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), SESSION_END_CONNECTION_GRACE_MS).unref();
    });
    this.resolveEnded();
  }

  /** Stops whatever this run holds: an in-flight startup (its result is released when it lands) and ready services. */
  private async cancelWork(waitForInflight: boolean): Promise<void> {
    // An in-flight startup that already granted a lease releases it when it lands. Cancel does not wait for that;
    // shutdown does, so no lease can outlive the process.
    const inflight = this.attempt;
    this.attempt = undefined;
    inflight?.controller.abort();
    if (inflight && waitForInflight) await inflight.done;
    const held = this.services;
    this.services = undefined;
    if (held) {
      const outcome = await held.stop();
      if (outcome === 'release-failed') this.options.log?.('The preview companion did not confirm this run\'s release.');
    }
  }

  private async act(path: string): Promise<{ status: number; body: unknown }> {
    switch (path) {
      case '/preview/retry': {
        // A failed start can be retried. So can a session whose set has an application that was stopped or failed: Retry
        // then starts only those applications; the running ones are left alone.
        const restartable = this.runtimeSet?.statuses().some(status => status.state === 'stopped' || status.state === 'failed') === true;
        if (this.state !== 'startup_failed' && !(restartable && this.state === 'ready')) return { status: 409, body: { error: 'RETRY_NOT_AVAILABLE' } };
        void this.begin();
        return { status: 202, body: this.status() };
      }
      case '/preview/cancel':
        await this.cancelWork(false);
        this.state = 'static';
        this.failure = undefined;
        return { status: 200, body: this.status() };
      case '/preview/diagnostics': {
        // Sanitized plain text for Copy Diagnostics. Only a classified startup failure has anything to copy.
        const diagnostic = this.failure?.diagnostic;
        if (!diagnostic) return { status: 409, body: { error: 'DIAGNOSTICS_NOT_AVAILABLE' } };
        return { status: 200, body: { text: redactAbsolutePaths(formatDiagnosticsForCopy(diagnostic)) } };
      }
      case '/preview/continue':
        // A partial start keeps its running applications: Continue only dismisses the failure notice for them.
        if (this.state === 'startup_failed' && this.runtimeSet?.statuses().some(application => application.state === 'ready')) return { status: 200, body: this.status() };
        if (this.state === 'startup_failed' || this.state === 'unsupported') {
          this.state = 'static';
          this.failure = undefined;
        }
        return { status: 200, body: this.status() };
      case '/preview/end':
        // Respond first, then tear down; the page shows the ended state from this response.
        setImmediate(() => { void this.end(); });
        this.state = 'ended';
        return { status: 200, body: this.status() };
      default:
        return { status: 404, body: { error: 'NOT_FOUND' } };
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = (request.url ?? '/').split('?')[0];
    // DNS-rebinding defense: only the exact loopback host names for this server's port reach any handler.
    if (!isAllowedLoopbackHost(request.headers.host, this.port)) {
      response.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ error: 'HOST_NOT_ALLOWED' }));
      return;
    }
    const send = (status: number, body: unknown, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (request.method === 'GET' && path === `/${DASHBOARD_FILE}`) {
      // The report and its session secret are served only to top-level navigations and same-origin fetches, never cross-site.
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'none' && site !== 'same-origin') { send(403, { error: 'CROSS_SITE_REQUEST_REJECTED' }); return; }
      try {
        send(200, await this.pageHtml(), 'text/html; charset=utf-8');
      } catch {
        send(404, { error: 'NOT_FOUND' });
      }
      return;
    }
    if (request.method === 'GET' && path === '/preview/companion-session') {
      // Same-origin page requests only: cross-site navigations and fetches are refused, as for the report itself.
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'none' && site !== 'same-origin') { send(403, { error: 'CROSS_SITE_REQUEST_REJECTED' }); return; }
      // `rejected` names a token the page just got 401 for. Only that token is replaced; a newer live token is returned as is.
      const rejected = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('rejected') ?? undefined;
      const token = await this.mintPageToken(rejected);
      if (!token) { const starting = this.state === 'starting'; send(starting ? 202 : 409, { error: starting ? 'COMPANION_STARTING' : 'COMPANION_NOT_READY', state: this.state }); return; }
      send(200, { token });
      return;
    }
    if (request.method === 'GET' && path === '/preview/status') {
      send(200, this.status());
      return;
    }
    if (path === '/guided/detect' && this.options.guided?.detect) {
      // M2: read-only direction detection for a loopback Preview URL. Same-origin only; the POST also needs the session secret.
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'none' && site !== 'same-origin') { send(403, { error: 'CROSS_SITE_REQUEST_REJECTED' }); return; }
      if (request.method !== 'POST') { send(405, { error: 'METHOD_NOT_ALLOWED' }); return; }
      if (request.headers.origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) { send(403, { error: 'SESSION_REQUEST_REJECTED' }); return; }
      let raw = '';
      for await (const chunk of request) { raw += chunk; if (raw.length > 4096) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
      let input: unknown;
      try { input = JSON.parse(raw); } catch { send(400, { error: 'INVALID_JSON' }); return; }
      const parsed = parseDetectRequest(input);
      if (!parsed.ok) { send(422, { error: 'DETECT_INPUT_INVALID', errors: parsed.errors }); return; }
      if (this.detecting) { send(409, { error: 'DETECTION_IN_PROGRESS' }); return; }
      this.detecting = true;
      try { send(200, await this.options.guided.detect(parsed.input) as DetectionResult); }
      catch { send(500, { error: 'DETECTION_FAILED' }); }
      finally { this.detecting = false; }
      return;
    }
    if (path === '/guided/setup' && this.options.guided) {
      // Read-only discovery and answer checks. Same-origin only; the POST also needs the session secret.
      const site = request.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'none' && site !== 'same-origin') { send(403, { error: 'CROSS_SITE_REQUEST_REJECTED' }); return; }
      const guided = this.options.guided;
      if (request.method === 'GET') {
        try {
          const report = await guided.discover(guided.root);
          const plan = this.guidedAnswers && guided.plan ? await guided.plan(this.guidedAnswers) : undefined;
          const setPlan = this.guidedAnswerSet && guided.multi ? await guided.multi.plan(this.guidedAnswerSet) : undefined;
          send(200, {
            view: summarizeForSetup(report), answers: this.guidedAnswers ?? null, plan: plan?.ok ? publicPlan(plan.plan) : null, planErrors: plan && !plan.ok ? plan.errors : [],
            ...(this.guidedAnswerSet ? { answerSet: this.guidedAnswerSet, planSet: setPlan?.ok ? { configDigest: setPlan.set.configDigest, plans: setPlan.set.plans.map(publicPlan) } : null, planSetErrors: setPlan && !setPlan.ok ? setPlan.errors : [] } : {}),
            multi: Boolean(guided.multi), writesConfig: false, startsScripts: false,
          });
        } catch {
          send(500, { error: 'DISCOVERY_FAILED' });
        }
        return;
      }
      if (request.method === 'POST') {
        if (request.headers.origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) { send(403, { error: 'SESSION_REQUEST_REJECTED' }); return; }
        let raw = '';
        for await (const chunk of request) { raw += chunk; if (raw.length > 8192) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
        let input: unknown;
        try { input = JSON.parse(raw); } catch { send(400, { error: 'INVALID_JSON' }); return; }
        try {
          const report = await guided.discover(guided.root);
          if (input && typeof input === 'object' && Array.isArray((input as { applications?: unknown }).applications)) {
            // B2: a selection of applications, checked as one set. Refused without the multi-application plan.
            if (!guided.multi) { send(404, { error: 'NOT_FOUND' }); return; }
            const selected = validateAnswerSet(report, input);
            if (!selected.ok) { send(422, { error: 'ANSWERS_INVALID', errors: selected.errors }); return; }
            this.guidedAnswerSet = selected.answers;
            this.guidedAnswers = undefined;
            send(200, { answerSet: selected.answers, writesConfig: false, startsScripts: false });
            return;
          }
          const result = validateAnswers(report, input);
          if (!result.ok) { send(422, { error: 'ANSWERS_INVALID', errors: result.errors }); return; }
          this.guidedAnswers = result.answers;
          this.guidedAnswerSet = undefined;
          send(200, { answers: result.answers, writesConfig: false, startsScripts: false });
        } catch {
          send(500, { error: 'DISCOVERY_FAILED' });
        }
        return;
      }
      send(405, { error: 'METHOD_NOT_ALLOWED' });
      return;
    }
    if (request.method === 'POST' && path === '/guided/start' && ((this.options.guided?.plan && this.options.guided.run) || this.options.guided?.multi)) {
      // Starting runs project scripts and writes runtime files, so it needs an explicit approval of the exact plan shown.
      if (request.headers.origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) { send(403, { error: 'SESSION_REQUEST_REJECTED' }); return; }
      if (this.state === 'starting' || this.state === 'ready') { send(409, { error: 'PREVIEW_ALREADY_RUNNING', state: this.state }); return; }
      if (this.guidedAnswerSet) {
        // B2: one approval covers the whole selected set. Its digest covers every application's routes, selector and port.
        const multi = this.options.guided.multi;
        if (!multi) { send(409, { error: 'ANSWERS_REQUIRED' }); return; }
        let setRaw = '';
        for await (const chunk of request) { setRaw += chunk; if (setRaw.length > 4096) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
        let setBody: { digest?: unknown; confirm?: unknown } = {};
        try { setBody = JSON.parse(setRaw) as typeof setBody; } catch { send(400, { error: 'INVALID_JSON' }); return; }
        const planned = await multi.plan(this.guidedAnswerSet);
        if (!planned.ok) { send(422, { error: 'PLAN_INVALID', errors: planned.errors }); return; }
        if (setBody.confirm !== 'START_APPROVED' || setBody.digest !== planned.set.configDigest) {
          send(409, { error: 'PLAN_NOT_APPROVED', digest: planned.set.configDigest, plans: planned.set.plans.map(publicPlan) });
          return;
        }
        // A previous set (a partial start may still hold its ready applications) is released before the new one takes over.
        await this.releaseApplicationSet();
        this.approvedSet = planned.set;
        this.runtimeSet = multi.createRuntime(planned.set);
        this.begin();
        send(202, { state: this.state, applications: this.runtimeSet.statuses() });
        return;
      }
      if (!this.guidedAnswers) { send(409, { error: 'ANSWERS_REQUIRED' }); return; }
      let raw = '';
      for await (const chunk of request) { raw += chunk; if (raw.length > 4096) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
      let body: { digest?: unknown; confirm?: unknown } = {};
      try { body = JSON.parse(raw) as typeof body; } catch { send(400, { error: 'INVALID_JSON' }); return; }
      const planSingle = this.options.guided.plan;
      if (!planSingle || !this.guidedAnswers) { send(409, { error: 'ANSWERS_REQUIRED' }); return; }
      const planned = await planSingle(this.guidedAnswers);
      if (!planned.ok) { send(422, { error: 'PLAN_INVALID', errors: planned.errors }); return; }
      if (body.confirm !== 'START_APPROVED' || body.digest !== planned.plan.configDigest) { send(409, { error: 'PLAN_NOT_APPROVED', plan: publicPlan(planned.plan) }); return; }
      await this.releaseApplicationSet();
      this.approvedPlan = planned.plan;
      this.begin();
      send(202, { state: this.state });
      return;
    }
    if (request.method === 'POST' && path === '/preview/application/retry') {
      // Restarts one failed or stopped application of the approved set; the others are left running as they are.
      if (request.headers.origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) { send(403, { error: 'SESSION_REQUEST_REJECTED' }); return; }
      if (!this.runtimeSet) { send(409, { error: 'NO_APPLICATION_SET' }); return; }
      let retryRaw = '';
      for await (const chunk of request) { retryRaw += chunk; if (retryRaw.length > 1024) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
      let retryBody: { application?: unknown } = {};
      try { retryBody = JSON.parse(retryRaw) as typeof retryBody; } catch { send(400, { error: 'INVALID_JSON' }); return; }
      const target = this.runtimeSet.statuses().find(status => status.application === retryBody.application);
      if (typeof retryBody.application !== 'string' || !target) { send(422, { error: 'APPLICATION_NOT_IN_SET' }); return; }
      if (target.state === 'ready' || target.state === 'starting' || this.state === 'starting') { send(409, { error: 'RETRY_NOT_AVAILABLE' }); return; }
      void this.begin(retryBody.application);
      send(202, this.status());
      return;
    }
    if (request.method === 'POST' && path === '/preview/application/stop') {
      // B2: stops one application of the approved set. Its lease is released; the others keep running.
      if (request.headers.origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) { send(403, { error: 'SESSION_REQUEST_REJECTED' }); return; }
      if (!this.runtimeSet) { send(409, { error: 'NO_APPLICATION_SET' }); return; }
      let raw = '';
      for await (const chunk of request) { raw += chunk; if (raw.length > 1024) { send(413, { error: 'REQUEST_TOO_LARGE' }); return; } }
      let body: { application?: unknown } = {};
      try { body = JSON.parse(raw) as typeof body; } catch { send(400, { error: 'INVALID_JSON' }); return; }
      const known = this.runtimeSet.statuses().some(status => status.application === body.application);
      if (typeof body.application !== 'string' || !known) { send(422, { error: 'APPLICATION_NOT_IN_SET' }); return; }
      try { await this.runtimeSet.stopOne(body.application); send(200, this.status()); }
      catch { send(409, { error: 'APPLICATION_STARTING' }); }
      return;
    }
    if (request.method === 'POST' && path.startsWith('/preview/')) {
      const origin = request.headers.origin;
      // Origin and the session secret both gate actions; neither one alone is authentication for this session.
      if (origin !== `http://127.0.0.1:${this.port}` || request.headers['x-rtl-session'] !== this.secret) {
        send(403, { error: 'SESSION_REQUEST_REJECTED' });
        return;
      }
      const result = await this.act(path);
      send(result.status, result.body);
      return;
    }
    send(404, { error: 'NOT_FOUND' });
  }


  /** B2: releases the applications of a previous multi-application set and forgets it. Safe to call when none is held. */
  private async releaseApplicationSet(): Promise<void> {
    const previous = this.runtimeSet;
    if (!previous) return;
    this.runtimeSet = undefined;
    this.approvedSet = undefined;
    this.services = undefined;
    await previous.stopAll();
  }

  /** Revokes the page's companion token (session termination). Safe to call when none is held. */
  private async revokePageTokens(): Promise<void> {
    const companion = this.services?.companion;
    const token = this.pageToken;
    this.pageToken = undefined;
    if (!companion || !token) return;
    await fetch(`${companion.origin}/auth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [COMPANION_BOOTSTRAP_HEADER]: companion.bootstrap },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined);
  }

  /**
   * Returns the page's companion token. A live token is returned without minting. A `rejected` token (the companion refused
   * it) is replaced once: concurrent callers share one in-flight mint, so no request revokes a token another request holds.
   * A companion restart replaces its bootstrap secret, so a refused mint re-reads the published secret once and retries.
   */
  private async mintPageToken(rejected?: string): Promise<string | undefined> {
    const companion = this.services?.companion;
    // A partial multi-application start (some applications ready, the rest failed) keeps its companion reachable.
    if (!companion || !(this.state === 'ready' || (this.state === 'startup_failed' && this.runtimeSet))) return undefined;
    // A companion restart publishes a new bootstrap secret. A token issued under the previous secret is dead even if the page
    // has not been refused yet, so reuse requires the same bootstrap identity as the one that issued it.
    const published = readCompanionBootstrap(Number(new URL(companion.origin).port));
    if (published && published !== companion.bootstrap) (companion as { bootstrap: string }).bootstrap = published;
    if (this.pageToken && this.pageToken !== rejected && this.pageTokenBootstrap === companion.bootstrap) return this.pageToken;
    if (!this.pageTokenMint) {
      this.pageTokenMint = this.issuePageToken(companion, this.pageToken).finally(() => { this.pageTokenMint = undefined; });
    }
    return this.pageTokenMint;
  }

  private async issuePageToken(companion: { readonly origin: string; readonly bootstrap: string }, previous: string | undefined): Promise<string | undefined> {
    if (previous) {
      this.pageToken = undefined;
      await fetch(`${companion.origin}/auth/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [COMPANION_BOOTSTRAP_HEADER]: companion.bootstrap },
        body: JSON.stringify({ token: previous }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
    }
    const mint = (bootstrap: string) => fetch(`${companion.origin}/auth/session`, {
      method: 'POST',
      headers: { [COMPANION_BOOTSTRAP_HEADER]: bootstrap },
      signal: AbortSignal.timeout(2000),
    }).catch(() => null);
    let response = await mint(companion.bootstrap);
    if (response?.status === 401) {
      const fresh = readCompanionBootstrap(Number(new URL(companion.origin).port));
      if (fresh && fresh !== companion.bootstrap) { (companion as { bootstrap: string }).bootstrap = fresh; response = await mint(fresh); }
    }
    if (!response?.ok) return undefined;
    const issuedUnder = companion.bootstrap;
    const issued = (await response.json().catch(() => ({}))) as { token?: unknown };
    if (typeof issued.token !== 'string') return undefined;
    this.pageToken = issued.token;
    this.pageTokenBootstrap = issuedUnder;
    return issued.token;
  }

  private async pageHtml(): Promise<string> {
    const html = await readFile(`${this.options.dashboardDir}/${DASHBOARD_FILE}`, 'utf8');
    const companion = this.services?.companion;
    // JSON with < escaped, so no status text can close the script element.
    const config = JSON.stringify({ secret: this.secret, ...this.status(), companionOrigin: `http://127.0.0.1:${COMPANION_PORT}` }).replace(/</g, '\\u003c');
    // Runs before the page script. Requests to the companion origin get a session header; the token is fetched from this
    // dashboard (same origin, Host-checked) on first use, so a page loaded while the preview is still starting still works.
    // A 401 from the companion means the token expired or was revoked: the guard fetches a fresh one and retries once.
    const guard = `(function(){
 var c=window.__RTL_PREVIEW_SESSION__||{};var o=c.companionOrigin;if(!o||!window.fetch)return;
 var H='x-rtl-companion-session';var tok=null;var f=window.fetch.bind(window);
 // Fetches the page's token. rejected names the token the companion refused, so the dashboard replaces only that one.
 function attempt(n,rejected){
  var url='/preview/companion-session'+(rejected?'?rejected='+encodeURIComponent(rejected):'');
  return f(url,{cache:'no-store',credentials:'same-origin'}).then(function(r){
   if(r.status===202&&n<240)return new Promise(function(res){setTimeout(res,250);}).then(function(){return attempt(n+1,rejected);});
   return r.ok?r.json().then(function(b){tok=(b&&b.token)||null;return tok;}):null;
  }).catch(function(){return null;});
 }
 // One token request at a time, and after a failed one (companion not ready or unreachable) no new request until a cooldown
 // passes. The cooldown doubles up to 8 s and resets on success, so a companion that is down is not re-asked per fetch.
 var pending=null,cooldownUntil=0,backoff=500;
 function token(){
  if(tok)return Promise.resolve(tok);
  // Requests made during a cooldown wait for the same single attempt, so they are not sent without a token.
  if(pending)return pending;
  var wait=Math.max(0,cooldownUntil-Date.now());
  pending=new Promise(function(res){setTimeout(res,wait);}).then(function(){return attempt(0);}).then(function(t){
   pending=null;
   if(t){backoff=500;cooldownUntil=0;}
   else{cooldownUntil=Date.now()+backoff;backoff=Math.min(backoff*2,8000);}
   return t;
  });
  return pending;
 }
 function withToken(input,init,t){var h=new Headers((init&&init.headers)||(typeof input!=='string'&&input.headers)||undefined);h.set(H,t);return Object.assign({},init||{},{headers:h});}
 function method(input,init){return String((init&&init.method)||(typeof input!=='string'&&input.method)||'GET').toUpperCase();}
 window.fetch=function(input,init){
  var u=typeof input==='string'?input:(input&&input.url)||'';
  if(u!==o&&u.indexOf(o+'/')!==0)return f(input,init);
  var safe=method(input,init)==='GET'||method(input,init)==='HEAD';
  return token().then(function(t){
   if(!t)return f(input,init);
   return f(input,withToken(input,init,t)).then(function(res){
    if(res.status!==401)return res;
    tok=null;
    // Only idempotent reads are retried after recovery. A write refused for authorization is reported, never replayed.
    if(!safe)return res;
    return attempt(0,t).then(function(t2){return t2?f(input,withToken(input,init,t2)):res;});
   });
  });
 };
})();`;
    const head = `<script>window.__RTL_PREVIEW_SESSION__=${config};${guard}</script>`;
const script = `<script>window.__RTL_PREVIEW_SESSION__=${config};</script>\n<script>${CONTROLS_SCRIPT}</script>`;
    // The status bar is placed in normal page flow at the top of the body, not as a fixed overlay, so it never covers
    // Approve, Validate, Apply or navigation controls at the bottom or right edge of the review.
    const withHead = /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, match => `${match}\n${head}`) : `${head}\n${html}`;
    const withBar = /<body\b[^>]*>/i.test(withHead) ? withHead.replace(/<body\b[^>]*>/i, match => `${match}\n${CONTROLS_MARKUP}`) : `${CONTROLS_MARKUP}\n${withHead}`;
    return withBar.includes('</body>') ? withBar.replace('</body>', () => `${script}\n</body>`) : `${withBar}\n${script}`;
  }

}
