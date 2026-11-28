import { PreviewSupersession } from './preview-supersession.js';
import { COMPANION_BOOTSTRAP_HEADER, COMPANION_SESSION_HEADER, CompanionSessions, isAllowedLoopbackHost, projectRootDigest, redactAbsolutePaths, removeCompanionBootstrap, secretsEqual, writeCompanionBootstrap } from './companion-auth.js';
import { sweepOrphanedReviewWorkspaces } from './review-session.js';
import { killOwnedGroupsSync, markOwnedShutdownStarted, removeOwnManifest, sweepOwnedManifests, terminateOwnedGroups, COMPANION_SHUTDOWN_DEADLINE_MS } from './owned-processes.js';
import { initializeOriginalPreview, hasOriginalLease, leaseOriginalPreview, originalLeaseCount, OriginalPreviewStartupError, releaseOriginalPreview } from './original-preview-runtime.js';
import {loadPreviewConfiguration, previewConfigurationDigest} from './preview-configuration.js';
import { contextualPreview } from './contextual-preview.js';
import { verifiedSourceTransition, reconcileSourceRuntimes, reconcileSelectedFinding, type FindingSelection } from './source-context.js';
import { scan } from './scan.js';
import { directionRequirement, proposeTransformation, sameSupportedPatch } from './transformations.js';
import { toSchemaV2Presentation } from './presentation-adapter.js';
import { toDashboardData } from './dashboard-data.js';
import { extractSourceSnippets } from './source-snippets.js';
import { ReviewWorkflowStore } from './review-workflow.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { PREVIEW_COMPANION_ORIGIN, previewManifest, validatedPreviewRoute } from './preview-manifest.js';
import { applyReviewPatch, createReviewSession, disposeReviewSession, reviewSessionComparison, reviewSessionDiff, startCandidateRuntime, stopCandidateRuntime, validateProjectSourcePath, validateReviewIdentity, CANDIDATE_ORIGIN, REVIEW_SOURCE, type PatchRequest, type ReviewIdentity, type ReviewRecord, type ReviewSession } from './review-session.js';
import { ReviewRecordStore, type MigrationDecision } from './review-store.js';
import { EvidenceSnapshotStore } from './evidence-store.js';
import { ApplyAuditStore, ControlledApplyService } from './controlled-apply.js';
import { DASHBOARD_ORIGIN, isAllowedDashboardOrigin } from './companion-security.js';
import { analyzeBidiIsolation } from './codemod.js';
import type { Finding } from './model.js';
import { recoverCandidateSessionId } from './review-approval.js';
import { validateCandidate, type ValidationResult } from './validation.js';
import { projectLifecycle } from './migration-lifecycle.js';
import { ManualChangeStore } from './manual-change-store.js';
import { ScanManifestStore } from './scan-manifest-store.js';
import type { ScanManifest } from './scan-history.js';
import { resolveTrustedProjectRoot } from './project-root.js';
const host = '127.0.0.1'; const port = Number(process.env.RTL_PREVIEW_PORT ?? 4318);
// Session tokens for dashboard pages (idle and absolute lifetimes) and the per-run bootstrap secret held by the CLI.
const companionSessions = new CompanionSessions(Number(process.env.RTL_PREVIEW_SESSION_IDLE_MS ?? 20 * 60_000), Number(process.env.RTL_PREVIEW_SESSION_MAX_MS ?? 8 * 60 * 60_000));
let bootstrapSecret = '';
const hasBootstrap = (request: IncomingMessage): boolean => secretsEqual(request.headers[COMPANION_BOOTSTRAP_HEADER], bootstrapSecret);
const hasSession = (request: IncomingMessage): boolean => companionSessions.validate(request.headers[COMPANION_SESSION_HEADER]); const applicationOrigin = 'http://127.0.0.1:4200';
const sessions = new Map<string, ReviewSession>();
const reviewStore = new ReviewRecordStore();
await reviewStore.load();
const evidenceStore = new EvidenceSnapshotStore();
await evidenceStore.load();
const projectRoot = await resolveTrustedProjectRoot();
const cwd = (): string => projectRoot;
const applyService = new ControlledApplyService(projectRoot);
const auditStore = new ApplyAuditStore(process.env.RTL_AUDIT_STORE_PATH || join(homedir(), '.rtl-migration-analyzer', 'apply-audit-v1.json'));
// B4: the applications the page acknowledged for a shared change. Anything but a list of strings counts as no acknowledgement.
const acknowledgedApplications = (input: { acknowledgedApplications?: unknown }): string[] | undefined => Array.isArray(input.acknowledgedApplications) && input.acknowledgedApplications.every(item => typeof item === 'string') ? input.acknowledgedApplications as string[] : undefined;
const workflowStore = new ReviewWorkflowStore(projectRoot, join(process.env.RTL_APPLY_BACKUP_ROOT || join(homedir(), '.rtl-migration-analyzer'), 'review-workflows-v1.json'), applyService, applicationOrigin);
await workflowStore.load();
const validations = new Map<string, ValidationResult>();
const manualChangeStore = new ManualChangeStore();
await manualChangeStore.load();
const scanManifestStore = new ScanManifestStore();
await scanManifestStore.load();
const screenshotRoot = join(homedir(), '.rtl-migration-analyzer');
const screenshotPath = (reference: string): string => {
  if (reference.length > 1000 || reference.startsWith('/') || reference.split(/[\\/]/).includes('..')) throw new Error('INVALID_SCREENSHOT_REFERENCE');
  const target = resolve(screenshotRoot, reference);
  const rel = relative(screenshotRoot, target);
  if (rel === '..' || rel.startsWith('..' + sep) || resolve(target) !== target) throw new Error('INVALID_SCREENSHOT_REFERENCE');
  return target;
};
async function assertScreenshotFile(path: string, expectedDigest: string): Promise<Buffer> {
  const stat = await lstat(path);
  if (!stat.isFile()) throw new Error('SCREENSHOT_NOT_REGULAR_FILE');
  const bytes = await readFile(path);
  if (createHash('sha256').update(bytes).digest('hex') !== expectedDigest) throw new Error('SCREENSHOT_INTEGRITY_MISMATCH');
  return bytes;
}
function normalizeBidiFinding(input: Finding, source: string): Finding { if (input.id !== 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea' || input.path !== 'apps/invoicing/src/components/InvoiceTable.tsx') throw new Error('UNSUPPORTED_FINDING_IDENTITY'); if (input.range?.start?.offset !== undefined) return input; const line = Number((input as Finding & { line?: number }).line); const column = Number((input as Finding & { column?: number }).column); if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) throw new Error('INVALID_FINDING_RANGE'); const lines = source.split(/\r?\n/); const offset = lines.slice(0, line - 1).reduce((n, value) => n + value.length + 1, 0) + column - 1; if (source.slice(offset, offset + 6) !== '{i.id}') throw new Error('SOURCE_RANGE_MISMATCH'); return { ...input, range: { start: { offset, line, column }, end: { offset: offset + 6, line, column: column + 6 } }, original: '{i.id}' } as Finding; }
async function previewCapabilities(){try{const configuration=await loadPreviewConfiguration(projectRoot),configured=Object.keys(configuration.applications),applications=configured.length?configured:['invoicing','procurement'];return {application:applications[0],applications,applicationOrigin:configuration.applications[applications[0]]?.originalOrigin??applicationOrigin,previewConfigurationError:null};}catch(error){return {application:null,applications:[],applicationOrigin:null,previewConfigurationError:error instanceof Error?error.message:'PREVIEW_CONFIGURATION_INVALID'};}}
function send(response: ServerResponse, status: number, body: unknown): void { const payload = typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string' ? { ...body, error: redactAbsolutePaths((body as { error: string }).error) } : body; response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': DASHBOARD_ORIGIN, 'vary': 'Origin' }); response.end(JSON.stringify(payload)); }
async function body(request: IncomingMessage): Promise<any> { let value=''; for await (const chunk of request) value += chunk; if (value.length > 100_000) throw new Error('REQUEST_TOO_LARGE'); return JSON.parse(value || '{}'); }
function requestUrl(request: IncomingMessage): URL { return new URL(request.url ?? '/', PREVIEW_COMPANION_ORIGIN); }
// A companion started by the CLI (RTL_PREVIEW_EXIT_WHEN_IDLE=1) exits after it holds no session lease for a grace period.
// A manually started companion never sets the flag and never exits on its own.
const idleExitEnabled = process.env.RTL_PREVIEW_EXIT_WHEN_IDLE === '1';
const idleGraceMs = Number(process.env.RTL_PREVIEW_IDLE_EXIT_MS ?? 15_000);
let idleTimer: ReturnType<typeof setTimeout> | undefined;
// A start in progress holds no lease until it succeeds, so it counts as activity: the companion must not exit under it.
let originalStartsInFlight = 0;
// Any request still being handled (for example a preview preparation) keeps the companion alive until its response is closed.
let requestsInFlight = 0;
// An open dashboard keeps the companion alive by heartbeat; the page sends one every 10 s.
const dashboardHeartbeatGraceMs = Number(process.env.RTL_PREVIEW_HEARTBEAT_GRACE_MS ?? 45_000);
let lastDashboardHeartbeat = 0;
function dashboardConnected(): boolean { return Date.now() - lastDashboardHeartbeat < dashboardHeartbeatGraceMs; }
const supersession = new PreviewSupersession();
function armIdleExit(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  if (!idleExitEnabled || originalLeaseCount() > 0 || originalStartsInFlight > 0 || requestsInFlight > 0) return;
  // While the dashboard is connected, the next check is when its heartbeat would expire; otherwise after the idle grace.
  const wait = dashboardConnected() ? lastDashboardHeartbeat + dashboardHeartbeatGraceMs - Date.now() : idleGraceMs;
  idleTimer = setTimeout(() => { idleTimer = undefined; if (originalLeaseCount() === 0 && originalStartsInFlight === 0 && requestsInFlight === 0 && !dashboardConnected()) void shutdown(); else armIdleExit(); }, Math.max(0, wait));
}
// Orphan recovery: remove candidate workspaces this tool created whose owner process is gone and no stored review references.
// Unmarked (legacy) workspaces are reported only. A failure is reported; it never stops the companion.
async function sweepStartupOrphans(): Promise<void> {
  try {
    const recovered = await sweepOwnedManifests();
    if (recovered.recovered.length || recovered.skipped.length) console.log(`RTL preview companion: owned-process sweep recovered ${recovered.recovered.length}, skipped ${recovered.skipped.length} (identity not proven)`);
    const referenced = new Set(workflowStore.list().flatMap(w => (w.session?.candidateRoot ? [w.session.candidateRoot] : [])));
    const result = await sweepOrphanedReviewWorkspaces({ referenced, graceMs: 10 * 60_000 });
    if (result.removed.length || result.failures.length || result.legacyUnmarked.length)
      console.log(`RTL preview companion: workspace sweep removed ${result.removed.length}, kept ${result.kept.length}, legacy unmarked ${result.legacyUnmarked.length}, failed ${result.failures.length}`);
    for (const failure of result.failures) console.error(`RTL preview companion: workspace removal failed for ${failure.path}: ${failure.error}`);
  } catch (error) { console.error(`RTL preview companion: workspace sweep failed: ${error instanceof Error ? error.message : String(error)}`); }
}
const server = createServer(async (request, response) => {
  requestsInFlight++;
  response.once('close', () => { requestsInFlight--; armIdleExit(); });
  if (idleExitEnabled && originalLeaseCount() === 0) armIdleExit();
  const url = requestUrl(request);
  if (!isAllowedLoopbackHost(request.headers.host, port)) return send(response, 403, { error: 'HOST_NOT_ALLOWED' });
  if(shuttingDown)return send(response,503,{error:'COMPANION_SHUTTING_DOWN'});
  if (request.method === 'OPTIONS') { if (!isAllowedDashboardOrigin(request.headers.origin)) return send(response, 403, { error: 'ORIGIN_NOT_ALLOWED' }); response.writeHead(204, { 'access-control-allow-origin': DASHBOARD_ORIGIN, 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type, ' + COMPANION_SESSION_HEADER, 'access-control-max-age': '300', vary: 'Origin' }); return response.end(); }
  // Session-scoped authorization: the CLI (bootstrap secret) mints page sessions; every other route except /health needs a live token.
  if (url.pathname === '/auth/session' && request.method === 'POST') { if (!hasBootstrap(request)) return send(response, 401, { error: 'COMPANION_AUTH_REQUIRED' }); return send(response, 201, companionSessions.issue()); }
  if (url.pathname === '/auth/revoke' && request.method === 'POST') { if (!hasBootstrap(request)) return send(response, 401, { error: 'COMPANION_AUTH_REQUIRED' }); const input = await body(request).catch(() => ({})); return send(response, 200, { revoked: companionSessions.revoke(input?.token) }); }
  if (url.pathname !== '/health' && !hasBootstrap(request) && !hasSession(request)) return send(response, 401, { error: 'COMPANION_AUTH_REQUIRED' });
  const isReviewWrite = url.pathname === '/dashboard/heartbeat' || url.pathname === '/preview/application/start' || url.pathname === '/contextual-preview/original' || url.pathname === '/contextual-preview/original/release' || url.pathname.startsWith('/review/workflows') || url.pathname === '/review/sessions' || url.pathname === '/review/records' || url.pathname === '/review/decisions' || url.pathname === '/review/evidence' || url.pathname === '/review/manual-changes' || url.pathname === '/review/rescan' || url.pathname === '/review/apply' || url.pathname === '/review/rollback' || url.pathname === '/review/codemod/analyze' || /^\/review\/sessions\/[^/]+\/(patch|cleanup|runtime\/(start|stop)|codemod\/apply|validate|validation\/archive)$/.test(url.pathname);
  const dashboardRequest = isAllowedDashboardOrigin(request.headers.origin) || (!request.headers.origin && request.headers.referer?.startsWith(`${DASHBOARD_ORIGIN}/`));
  if (isReviewWrite && request.method === 'POST' && !dashboardRequest) return send(response, 403, { error: 'ORIGIN_NOT_ALLOWED' });
  if (request.method !== 'GET' && !(isReviewWrite && request.method === 'POST')) return send(response, 405, { error: 'GET_OR_REVIEW_POST_REQUIRED' });
  if (url.pathname === '/dashboard/heartbeat' && request.method === 'POST') { lastDashboardHeartbeat = Date.now(); return send(response, 200, { ok: true, graceMs: dashboardHeartbeatGraceMs }); }
  if (url.pathname === '/review/manual-changes' && request.method === 'POST') { try { const input = await body(request) as { beforeText?: string; afterText?: string } & ReviewIdentity; const identity = input as ReviewIdentity; validateReviewIdentity(identity); if (typeof input.beforeText !== 'string' || typeof input.afterText !== 'string' || input.beforeText.length > 200_000 || input.afterText.length > 200_000) throw new Error('MANUAL_CHANGE_TEXT_INVALID'); const current = await readFile(await validateProjectSourcePath(cwd(), identity.sourcePath), 'utf8'); const beforeHash = createHash('sha256').update(input.beforeText).digest('hex'); const afterHash = createHash('sha256').update(input.afterText).digest('hex'); if (input.afterText !== current) throw new Error('STALE_MANUAL_SOURCE'); if (beforeHash === afterHash) throw new Error('MANUAL_CHANGE_UNCHANGED'); const item = await manualChangeStore.append({ ...identity, beforeSourceSha256: beforeHash, afterSourceSha256: afterHash, beforeText: input.beforeText, afterText: input.afterText }); return send(response, 201, { change: item, validation: { state: 'Passed', sourceMatches: true, changed: true } }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'MANUAL_CHANGE_FAILED' }); } }
  if (url.pathname === '/review/lifecycle' && request.method === 'GET') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; const source = await readFile(await validateProjectSourcePath(cwd(), identity.sourcePath), 'utf8'); const sourceSha256 = createHash('sha256').update(source).digest('hex'); const evidence = evidenceStore.list(identity); const audit = (await auditStore.list()).filter(event => event.path === identity.sourcePath); return send(response, 200, { lifecycle: projectLifecycle({ decision: reviewStore.getDecision(identity), review: reviewStore.get(identity), evidence, audit, currentSourceSha256: sourceSha256 }), decision: reviewStore.getDecision(identity), review: reviewStore.get(identity), manualChanges: manualChangeStore.list(identity), sourceSha256 }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'LIFECYCLE_UNAVAILABLE' }); } }
  if (url.pathname === '/review/manual-changes') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; if (request.method === 'GET') return send(response, 200, { changes: manualChangeStore.list(identity) }); const input = await body(request) as { beforeText?: string; afterText?: string } & ReviewIdentity; if (input.findingId !== identity.findingId || input.sourcePath !== identity.sourcePath || input.inputDigest !== identity.inputDigest || input.policyDigest !== identity.policyDigest || input.schemaVersion !== identity.schemaVersion) throw new Error('MANUAL_CHANGE_IDENTITY_MISMATCH'); if (typeof input.beforeText !== 'string' || typeof input.afterText !== 'string' || input.beforeText.length > 200_000 || input.afterText.length > 200_000) throw new Error('MANUAL_CHANGE_TEXT_INVALID'); const current = await readFile(await validateProjectSourcePath(cwd(), identity.sourcePath), 'utf8'); const beforeHash = createHash('sha256').update(input.beforeText).digest('hex'); const afterHash = createHash('sha256').update(input.afterText).digest('hex'); if (input.afterText !== current) throw new Error('STALE_MANUAL_SOURCE'); if (beforeHash === afterHash) throw new Error('MANUAL_CHANGE_UNCHANGED'); const item = await manualChangeStore.append({ ...identity, beforeSourceSha256: beforeHash, afterSourceSha256: afterHash, beforeText: input.beforeText, afterText: input.afterText }); return send(response, 201, { change: item, validation: { state: 'Passed', sourceMatches: true, changed: true } }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'MANUAL_CHANGE_FAILED' }); } }
  if (url.pathname === '/review/rescan') { try { if (request.method === 'GET') return send(response, 200, { scans: scanManifestStore.list() }); const input = await body(request) as { project?: string; manifest?: ScanManifest }; if (input.project !== 'invoicing' || !input.manifest) throw new Error('INVALID_SCAN_IDENTITY'); if (input.manifest.sourceCoverage && (input.manifest.sourceCoverage.filesAnalyzed < 0 || input.manifest.sourceCoverage.filesExpected !== undefined && input.manifest.sourceCoverage.filesAnalyzed > input.manifest.sourceCoverage.filesExpected)) throw new Error('INVALID_SCAN_COVERAGE'); const item = await scanManifestStore.append(input.manifest); return send(response, 201, item); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'RESCAN_FAILED' }); } }
  if (url.pathname === '/review/progress' && request.method === 'GET') { try { const latest = scanManifestStore.latest(); if (!latest) return send(response, 200, { totalFindings: 0, recommendationDistribution: {}, lifecycleDistribution: {}, reconciliationDistribution: {}, validated: 0, outstanding: 0, failed: 0, stale: 0, progressPercent: 0, findings: [] }); const recommendations: Record<string, number> = {}; const lifecycle: Record<string, number> = {}; const reconciliation: Record<string, number> = {}; let validated = 0; const audit = await auditStore.list(); const findings = await Promise.all(latest.manifest.findings.map(async f => { const recommendation = f.category === 'RUNTIME_CONFIG' ? 'Assisted' : f.category === 'INFORMATIONAL' || f.category === 'INTENTIONAL_LTR' ? 'Automated' : 'Manual'; recommendations[recommendation] = (recommendations[recommendation] ?? 0) + 1; const identity = { findingId: f.id, sourcePath: f.path, inputDigest: latest.manifest.inputDigest, policyDigest: latest.manifest.policyDigest, schemaVersion: 2 } as ReviewIdentity; const evidence = evidenceStore.list(identity); const manuals = manualChangeStore.list(identity); if (evidence.length || manuals.length) validated += 1; const state = projectLifecycle({ decision: reviewStore.getDecision(identity), review: reviewStore.get(identity), evidence, audit: audit.filter(event => event.path === f.path), currentSourceSha256: await (async () => { try { return createHash('sha256').update(await readFile(await validateProjectSourcePath(cwd(), f.path))).digest('hex'); } catch { return undefined; } })() }); lifecycle[state] = (lifecycle[state] ?? 0) + 1; const rec = latest.reconciliation.find(x => x.findingId === f.id); if (rec) reconciliation[rec.status] = (reconciliation[rec.status] ?? 0) + 1; return { findingId: f.id, recommendation, lifecycle: state, validated: Boolean(evidence.length || manuals.length), reconciliation: rec?.status ?? 'Unresolved', evidenceCount: evidence.length, manualChangeCount: manuals.length }; })); const stale = reconciliation.Stale ?? 0; const failed = lifecycle['Validation Failed'] ?? 0; const totalFindings = findings.length; return send(response, 200, { totalFindings, recommendationDistribution: recommendations, lifecycleDistribution: lifecycle, reconciliationDistribution: reconciliation, validated, outstanding: Math.max(0, totalFindings - validated), failed, stale, progressPercent: totalFindings ? Math.round(validated / totalFindings * 100) : 0, findings }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'PROGRESS_UNAVAILABLE' }); } }
  if (url.pathname === '/review/source-context' && request.method === 'GET') {
    try {
      const context=await workflowStore.exclusive(async()=>{
        const input=url.searchParams.get('inputDigest')??'',policy=url.searchParams.get('policyDigest')??'';
        const workflow=url.searchParams.get('workflowId')?workflowStore.get(url.searchParams.get('workflowId')!):workflowStore.find(input,policy,url.searchParams.get('mode')||'one-by-one');
        if(workflow&&(workflow.inputDigest!==input||workflow.policyDigest!==policy))throw Error('DASHBOARD_SOURCE_IDENTITY_MISMATCH');
        const closed=workflow&&['Applied','Rolled Back'].includes(workflow.state);
        if(closed&&workflow.state==='Applied'){
          // Authoritative source wins: once Apply has changed the source, the applied transaction is history (kept with its receipts and rollback),
          // and the current scan is the active review. A stale embedded digest must not restore it as the active review.
          const current=await scan(projectRoot);
          if(current.inputDigest!==workflow.inputDigest||current.policyDigest!==workflow.policyDigest)return {data:toDashboardData(toSchemaV2Presentation(current),await extractSourceSnippets(projectRoot,current.findings)),transition:null};
        }
        const report=closed?await verifiedSourceTransition(projectRoot,workflow):await scan(projectRoot);
        if(!closed&&(report.inputDigest!==input||report.policyDigest!==policy))throw Error('DASHBOARD_SOURCE_IDENTITY_MISMATCH');
        if(closed)await reconcileSourceRuntimes(projectRoot);
        let anchor:FindingSelection|undefined;
        const selection=url.searchParams.get('selection');
        if(selection&&selection.length<8000){const value=JSON.parse(selection);if(typeof value.path==='string'&&typeof value.ruleId==='string'&&Number.isInteger(value.line)&&value.line>0&&Number.isInteger(value.column)&&value.column>0)anchor=value;}
        const previous=anchor?workflow?.entries.find(e=>e.finding.path===anchor!.path&&e.finding.ruleId===anchor!.ruleId&&e.finding.range.start.line===anchor!.line&&e.finding.range.start.column===anchor!.column)?.finding??anchor:workflow?.entries.find(e=>e.finding.id===url.searchParams.get('findingId'))?.finding;
        return {data:toDashboardData(toSchemaV2Presentation(report),await extractSourceSnippets(projectRoot,report.findings)),transition:closed?{workflowId:workflow.id,state:workflow.state,historicalInputDigest:workflow.inputDigest,currentInputDigest:report.inputDigest,sessionId:workflow.session?.id??null,selection:reconcileSelectedFinding(previous,report,workflow.scope)}:null};
      });return send(response,200,context);
    }catch(error){return send(response,409,{error:error instanceof Error?error.message:'SOURCE_CONTEXT_UNAVAILABLE'});}
  }
  // Milestone 3: start one configured application without a finding (generated preview plan). Same lease model as the
  // finding-driven start, so release and stop work unchanged. Nothing is started for an application that is not configured.
  if (url.pathname === '/preview/application/start' && request.method === 'POST') {
    try {
      const application = url.searchParams.get('application') ?? '';
      const configuration = await loadPreviewConfiguration(projectRoot);
      if (!Object.prototype.hasOwnProperty.call(configuration.applications, application)) return send(response, 404, { error: 'APPLICATION_NOT_CONFIGURED' });
      originalStartsInFlight++;
      try {
        await initializeOriginalPreview(projectRoot, application);
        const token = leaseOriginalPreview(projectRoot, application);
        return send(response, 200, { original: { available: true }, originalLease: { application, token } });
      } finally {
        originalStartsInFlight--;
        armIdleExit();
      }
    } catch (error) {
      const message: string = error instanceof Error ? error.message : 'ORIGINAL_PREVIEW_FAILED';
      return send(response, 409, error instanceof OriginalPreviewStartupError ? { error: message, diagnostics: error.diagnostics } : { error: message });
    }
  }
  if (url.pathname === '/contextual-preview/original' && request.method === 'POST') {
    originalStartsInFlight++;
    try {
      // The original start can take tens of seconds. It runs outside the exclusive lock, so page reads (workflow, records,
      // routes) stay responsive while it starts. initializeOriginalPreview is idempotent per application, so concurrent
      // callers share one runtime.
      const workflowId=url.searchParams.get('workflowId');
      const before=await workflowStore.exclusive(async()=>contextualPreview(projectRoot,url.searchParams,workflowId?workflowStore.get(workflowId):undefined));
      if(before.route&&!before.original.available)await initializeOriginalPreview(projectRoot,before.route.application);
      const result=await workflowStore.exclusive(async()=>{
        const workflow=workflowId?workflowStore.get(workflowId):undefined;
        const after=await contextualPreview(projectRoot,url.searchParams,workflow);
        // Every successful start issues this caller its own lease, even when the server was already running for another session.
        // Older clients ignore `originalLease`; they keep the existing response fields unchanged.
        if(after.route&&after.original.available===true){
          const application=after.route.application;
          // A caller that presents a still-valid lease for this application gets the same token back, so retries
          // and repeated starts from one page never accumulate leases.
          const presented=url.searchParams.get('dashboardLease');
          const token=presented&&hasOriginalLease(projectRoot,application,presented)?presented:leaseOriginalPreview(projectRoot,application);
          return {...after,originalLease:{application,token}};
        }
        return after;
      });armIdleExit();return send(response,200,result);
    }catch(error){
      // Startup diagnostics are bounded and redacted by the runtime; the page never receives raw child output.
      const message:string=error instanceof Error?error.message:'ORIGINAL_PREVIEW_FAILED';
      return send(response,409,error instanceof OriginalPreviewStartupError?{error:message,diagnostics:error.diagnostics}:{error:message});
    } finally {
      originalStartsInFlight--;
      armIdleExit();
    }
  }
  if (url.pathname === '/contextual-preview/original/release' && request.method === 'POST') {
    try {
      const input=await body(request) as {application?:unknown;lease?:unknown};
      if(typeof input.application!=='string'||typeof input.lease!=='string')throw new Error('ORIGINAL_LEASE_REQUEST_INVALID');
      const application=input.application,token=input.lease;
      const released=await workflowStore.exclusive(()=>releaseOriginalPreview(projectRoot,application,token));
      armIdleExit();
      return send(response,200,released);
    }catch(error){
      const code=error instanceof Error?error.message:'ORIGINAL_LEASE_FAILED';
      return send(response,code==='ORIGINAL_LEASE_NOT_FOUND'?404:400,{error:code});
    }
  }
  if (url.pathname === '/contextual-preview' && request.method === 'GET') {
    try { const result = await contextualPreview(projectRoot,url.searchParams,url.searchParams.get('workflowId')?workflowStore.get(url.searchParams.get('workflowId')!):undefined);return send(response,200,result); }
    catch(error){return send(response,409,{error:error instanceof Error?error.message:'CONTEXTUAL_PREVIEW_FAILED'});}
  }
  if (url.pathname.startsWith('/review/workflows')) {
    try {
      if(request.method==='GET'&&url.pathname==='/review/workflows'&&url.searchParams.get('history')==='1')return send(response,200,{workflows:workflowStore.list().map(w=>workflowStore.view(w)),projectRoot});
      const match = url.pathname.match(/^\/review\/workflows(?:\/([^/]+)(?:\/(change|runtime|validate|apply|rollback|preview|resume|remaining|prepare-preview|prepare-batch|approve-batch))?)?$/);
      if (!match) throw new Error('WORKFLOW_ROUTE_NOT_FOUND');
      const id = match[1], action = match[2];
      if (request.method === 'GET') {
        if (action === 'preview' && id) return send(response, 200, await workflowStore.exclusive(() => workflowStore.preview(id, url.searchParams.get('findingId') ?? '', url.searchParams.get('mode') ?? '')));
        // Queued behind earlier accepted writes, so a read issued after a write sees that write (read-after-write order).
        const snapshot = await workflowStore.exclusive(async () => { const w = id ? workflowStore.get(id) : workflowStore.find(url.searchParams.get('inputDigest') ?? '', url.searchParams.get('policyDigest') ?? '', url.searchParams.get('mode') ?? ''); return w ? workflowStore.view(w) : null; });
        return send(response, 200, { workflow: snapshot, projectRoot });
      }
      const input = await body(request);
      const previewSeq = action === 'prepare-preview' && id ? supersession.begin(id) : 0;
      const w = await workflowStore.exclusive(async () => {
        if (!id) return workflowStore.begin(input);
        if (action === 'change') return workflowStore.change(id, input.findingId, input);
        if (action === 'prepare-batch') return workflowStore.prepareBatch(id);
        if (action === 'approve-batch') return workflowStore.approveBatch(id,input.findingIds);
        if (action === 'prepare-preview') { if (!supersession.isCurrent(id, previewSeq)) throw new Error('PREVIEW_SUPERSEDED'); return workflowStore.preparePreview(id,input); }
        if (action === 'runtime') { return workflowStore.runtime(id,input.application); }
        if (action === 'validate') return input.operationId?workflowStore.runOperation(id,'validate',input.operationId,()=>workflowStore.validate(id)):workflowStore.validate(id);
        if (action === 'apply') return input.operationId?workflowStore.runOperation(id,'apply',input.operationId,()=>workflowStore.apply(id,input.confirmation,acknowledgedApplications(input),typeof input.acknowledgedConfigDigest==='string'?input.acknowledgedConfigDigest:undefined)):workflowStore.apply(id,input.confirmation,acknowledgedApplications(input),typeof input.acknowledgedConfigDigest==='string'?input.acknowledgedConfigDigest:undefined);
        if (action === 'rollback') return workflowStore.rollback(id, input.confirmation);
        if (action === 'remaining') return workflowStore.reviewRemaining(id);
        if (action === 'resume') return workflowStore.resumeAfterRollback(id);
        throw new Error('WORKFLOW_ACTION_REQUIRED');
      });
      return send(response, 200, { workflow: workflowStore.view(w), projectRoot });
    } catch (error) { return send(response, 409, { error: error instanceof Error ? error.message : 'WORKFLOW_FAILED' }); }
  }
  if (url.pathname === '/review/apply/eligibility' && request.method === 'GET') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; validateReviewIdentity(identity); const record = reviewStore.get(identity); const evidence = evidenceStore.list(identity).find(x => (x.decision === 'Approved' || x.decision === 'Ready for Review') && !!x.patch && !x.scannerAfter.findingPresent); const currentSourceSha256 = createHash('sha256').update(await readFile(await validateProjectSourcePath(cwd(), identity.sourcePath))).digest('hex'); const stale = !!evidence && currentSourceSha256 !== evidence.originalSourceSha256 && currentSourceSha256 !== evidence.candidateSourceSha256; const ready = !!record && record.status === 'Approved' && !!evidence && !stale; return send(response, 200, { ready, reason: stale ? 'STALE_SOURCE' : ready ? null : 'APPROVED_REVIEW_REQUIRED', findingId: identity.findingId, sourcePath: identity.sourcePath, reviewStatus: record?.status ?? null, currentSourceSha256, evidence: evidence ? { snapshotId: evidence.snapshotId, originalSourceSha256: evidence.originalSourceSha256, candidateSourceSha256: evidence.candidateSourceSha256, codeDiff: evidence.codeDiff, patch: evidence.patch } : null }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'APPLY_ELIGIBILITY_FAILED' }); } }
  if (url.pathname === '/health') return send(response, 200, { ok: true, service: 'rtl-preview-companion', projectRootDigest: projectRootDigest(projectRoot), previewConfigDigest: await previewConfigurationDigest(projectRoot), activeOriginalLeases: originalLeaseCount(), manifestVersion: previewManifest.version, ...await previewCapabilities(), contextualPreviewVersion:2, configuredMappingVersion:1, reviewPersistence: { available: !reviewStore.loadError }, evidencePersistence: { available: !evidenceStore.loadError } });
  if (url.pathname === '/capabilities') return send(response, 200, { manifestVersion: previewManifest.version, ...await previewCapabilities(), contextualPreviewVersion:2,configuredMappingVersion:1,modes: ['ltr', 'rtl'], mappingLookup: true });
  if (url.pathname === '/review/sessions' && request.method === 'POST') { try { const session = await createReviewSession(cwd()); sessions.set(session.id, session); return send(response, 201, { id: session.id, state: session.state, classification: session.classification, source: session.sourcePath, originalSha256: session.originalSha256, candidateOrigin: null }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'REVIEW_SESSION_FAILED' }); } }
  if (url.pathname === '/review/codemod/analyze' && request.method === 'POST') { try { const input = await body(request) as { finding: Finding; sourceSha256?: string }; const source = await readFile(await validateProjectSourcePath(cwd(), input.finding.path), 'utf8'); const finding = normalizeBidiFinding(input.finding, source); const digest = createHash('sha256').update(source).digest('hex'); if (input.sourceSha256 && input.sourceSha256 !== digest) return send(response, 409, { error: 'STALE_SOURCE' }); const proposal = analyzeBidiIsolation(finding, source); return send(response, 200, { analyzed: true, sourceSha256: digest, transformationId: proposal.transformationId, reason: proposal.reason, patch: proposal.patch }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'CODEMOD_ANALYSIS_FAILED' }); } }
  if (url.pathname.match(/^\/review\/sessions\/[^/]+\/validate$/) && request.method === 'POST') { const id = decodeURIComponent(url.pathname.split('/')[3] ?? ''); const session = sessions.get(id); if (!session) return send(response, 404, { error: 'REVIEW_SESSION_NOT_FOUND' }); if (validations.has(id)) return send(response, 409, { error: 'VALIDATION_ALREADY_EXISTS', result: validations.get(id) }); try { const input = await body(request) as { finding: Finding; patch: PatchRequest }; const original = await readFile(join(cwd(), REVIEW_SOURCE), 'utf8'); const finding = normalizeBidiFinding(input.finding, original); const result = await validateCandidate(session, finding, input.patch, async candidate => { const next = await startCandidateRuntime(candidate); sessions.set(id, next); return next; }); validations.set(id, result); return send(response, 200, { result }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'VALIDATION_FAILED', state: 'Failed' }); } }
  if (url.pathname.match(/^\/review\/sessions\/[^/]+\/validation$/) && request.method === 'GET') { const id = decodeURIComponent(url.pathname.split('/')[3] ?? ''); return send(response, 200, { state: validations.has(id) ? validations.get(id)?.state : 'Idle', result: validations.get(id) ?? null }); }
  if (url.pathname.match(/^\/review\/sessions\/[^/]+\/validation\/archive$/) && request.method === 'POST') { const id = decodeURIComponent(url.pathname.split('/')[3] ?? ''); const session = sessions.get(id); const result = validations.get(id); if (!session || !result) return send(response, 404, { error: 'VALIDATION_NOT_FOUND' }); if (result.state !== 'Passed') return send(response, 400, { error: 'VALIDATION_NOT_PASSED' }); try { const snapshot = await evidenceStore.append({ findingId: result.patch.findingId, sourcePath: result.patch.path, inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: 2, candidatePatchIdentity: { path: result.patch.path, expectedSha256: result.patch.expectedSha256, replacementSha256: createHash('sha256').update(result.patch.replacement).digest('hex') }, originalSourceSha256: result.originalSourceSha256, candidateSourceSha256: result.candidateSourceSha256, codeDiff: await reviewSessionDiff(session), scannerBefore: result.scannerBefore, scannerAfter: result.scannerAfter, browserDomValidation: result.browserDomValidation, screenshotReferences: result.screenshotReferences, screenshotDigests: await Promise.all(result.screenshotReferences.map(async reference => createHash('sha256').update(await readFile(screenshotPath(reference))).digest('hex'))), timestamp: result.finishedAt, decision: 'Ready for Review', patch: result.patch }); return send(response, 201, { snapshot }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'EVIDENCE_ARCHIVE_FAILED' }); } }
  if (url.pathname === '/review/records') { try { if (request.method === 'GET') { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; return send(response, 200, { record: reviewStore.get(identity) }); } const input = await body(request) as Omit<ReviewRecord, 'timestamp'> & { timestamp?: string }; const current = reviewStore.get(input); const candidateSessionId = (input.status === 'Approved' || input.status === 'Ready for Review') ? recoverCandidateSessionId(input, current) : input.candidateSessionId; if ((input.status === 'Approved' || input.status === 'Ready for Review') && (!input.evidenceReferences.length || !input.reviewerNotes.trim())) return send(response, 400, { error: 'REVIEW_EVIDENCE_REQUIRED' }); if (input.status === 'Approved' && (sessions.get(candidateSessionId!)?.runtime?.status !== 'healthy')) return send(response, 400, { error: 'HEALTHY_CANDIDATE_REQUIRED' }); const record = await reviewStore.saveAndPersist((input.status === 'Approved' || input.status === 'Ready for Review') ? { ...input, candidateSessionId } : input); return send(response, 200, { record }); } catch (error) { const message = error instanceof Error ? error.message : 'REVIEW_RECORD_FAILED'; return send(response, message.startsWith('REVIEW_STORE_UNAVAILABLE') ? 503 : 400, { error: message }); } }
  if (url.pathname === '/review/decisions' && request.method === 'POST') { try { const input = await body(request) as Omit<MigrationDecision, 'timestamp' | 'history'> & { timestamp?: string; history?: MigrationDecision['history'] }; validateReviewIdentity(input); const source = await readFile(await validateProjectSourcePath(cwd(), input.sourcePath), 'utf8'); const sourceDigest = createHash('sha256').update(source).digest('hex'); if (sourceDigest !== input.sourceDigest) throw new Error('STALE_DECISION_SOURCE'); const decision = await reviewStore.saveDecision(input); return send(response, 200, { decision }); } catch (error) { const message = error instanceof Error ? error.message : 'MIGRATION_DECISION_FAILED'; return send(response, message.startsWith('REVIEW_STORE_UNAVAILABLE') ? 503 : 400, { error: message }); } }
  if (url.pathname === '/review/decisions') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; const source = await readFile(await validateProjectSourcePath(cwd(), identity.sourcePath), 'utf8'); const sourceDigest = createHash('sha256').update(source).digest('hex'); if (request.method === 'GET') return send(response, 200, { decision: reviewStore.getDecision(identity), sourceDigest }); const input = await body(request) as Omit<MigrationDecision, 'timestamp' | 'history'> & { timestamp?: string; history?: MigrationDecision['history'] }; if (input.findingId !== identity.findingId || input.sourcePath !== identity.sourcePath || input.inputDigest !== identity.inputDigest || input.policyDigest !== identity.policyDigest || input.schemaVersion !== identity.schemaVersion) throw new Error('DECISION_IDENTITY_MISMATCH'); if (sourceDigest !== input.sourceDigest) throw new Error('STALE_DECISION_SOURCE'); const decision = await reviewStore.saveDecision(input); return send(response, 200, { decision }); } catch (error) { const message = error instanceof Error ? error.message : 'MIGRATION_DECISION_FAILED'; return send(response, message.startsWith('REVIEW_STORE_UNAVAILABLE') ? 503 : 400, { error: message }); } }
  if (url.pathname === '/review/evidence') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; if (request.method === 'GET') return send(response, 200, { snapshots: evidenceStore.list(identity) }); const input = await body(request); if (Array.isArray(input.screenshotReferences)) input.screenshotDigests = await Promise.all(input.screenshotReferences.map(async (reference: string) => createHash('sha256').update(await readFile(screenshotPath(reference))).digest('hex'))); if (input.patch?.replacement && input.candidatePatchIdentity?.replacementSha256 === null) input.candidatePatchIdentity.replacementSha256 = createHash('sha256').update(input.patch.replacement).digest('hex'); const snapshot = await evidenceStore.append(input); return send(response, 201, { snapshot }); } catch (error) { const message = error instanceof Error ? error.message : 'EVIDENCE_SNAPSHOT_FAILED'; return send(response, message.includes('UNAVAILABLE') ? 503 : 400, { error: message }); } }
  const screenshotMatch = url.pathname.match(/^\/review\/evidence\/([^/]+)\/screenshot\/(.+)$/); if (screenshotMatch && request.method === 'GET') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; const snapshot = evidenceStore.list(identity).find(x => x.snapshotId === decodeURIComponent(screenshotMatch[1])); if (!snapshot) return send(response, 404, { error: 'EVIDENCE_NOT_FOUND' }); const reference = decodeURIComponent(screenshotMatch[2]); const index = snapshot.screenshotReferences.indexOf(reference); const expectedDigest = snapshot.screenshotDigests?.[index]; if (index < 0 || !expectedDigest) return send(response, 404, { error: 'SCREENSHOT_NOT_AVAILABLE' }); const bytes = await assertScreenshotFile(screenshotPath(reference), expectedDigest); const type = reference.toLowerCase().endsWith('.jpg') || reference.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : reference.toLowerCase().endsWith('.webp') ? 'image/webp' : 'image/png'; response.writeHead(200, { 'content-type': type, 'cache-control': 'private, no-store', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" }); return response.end(bytes); } catch (error) { const message = error instanceof Error ? error.message : 'SCREENSHOT_UNAVAILABLE'; return send(response, message === 'SCREENSHOT_INTEGRITY_MISMATCH' ? 409 : 404, { error: message }); } }
  if (url.pathname === '/review/apply/eligibility' && request.method === 'GET') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; const record = reviewStore.get(identity); const evidence = evidenceStore.list(identity); const approved = evidence.find(x => (x.decision === 'Approved' || x.decision === 'Ready for Review') && !!x.patch && !x.scannerAfter.findingPresent && x.browserDomValidation.length > 0); const ready = !!record && record.status === 'Approved' && !!approved; return send(response, 200, { ready, reason: ready ? null : (!record ? 'APPROVED_REVIEW_REQUIRED' : record.status !== 'Approved' ? 'APPROVED_REVIEW_REQUIRED' : !approved ? 'VALIDATION_EVIDENCE_REQUIRED' : 'APPLY_NOT_ELIGIBLE'), findingId: identity.findingId, sourcePath: identity.sourcePath, reviewStatus: record?.status ?? null, evidence: approved ? { snapshotId: approved.snapshotId, originalSourceSha256: approved.originalSourceSha256, candidateSourceSha256: approved.candidateSourceSha256, codeDiff: approved.codeDiff, patch: approved.patch } : null }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'APPLY_ELIGIBILITY_FAILED' }); } }
  if (url.pathname === '/review/audit' && request.method === 'GET') { try { const events = await auditStore.list(); const path = url.searchParams.get('sourcePath'); return send(response, 200, { events: path ? events.filter(x => x.path === path) : events }); } catch (error) { return send(response, 503, { error: error instanceof Error ? error.message : 'APPLY_AUDIT_UNREADABLE' }); } }
  if (url.pathname === '/review/rollback/eligibility' && request.method === 'GET') { try { const identity = { findingId: url.searchParams.get('findingId') ?? '', sourcePath: url.searchParams.get('sourcePath') ?? '', inputDigest: url.searchParams.get('inputDigest') ?? '', policyDigest: url.searchParams.get('policyDigest') ?? '', schemaVersion: Number(url.searchParams.get('schemaVersion') ?? '') } as ReviewIdentity; const eligibility = await applyService.rollbackEligibility(identity.sourcePath); return send(response, 200, eligibility.eligible ? { eligible: true, receipt: eligibility.receipt, reason: null } : { eligible: false, receipt: null, reason: 'ROLLBACK_NOT_ELIGIBLE', detail: eligibility.reason }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'ROLLBACK_ELIGIBILITY_FAILED' }); } }
  if (url.pathname === '/review/apply' && request.method === 'POST') { try { const input = await body(request) as { identity: ReviewIdentity; confirmation: string }; validateReviewIdentity(input.identity); const record = reviewStore.get(input.identity); if (!record) return send(response, 400, { error: 'APPROVED_REVIEW_REQUIRED' }); const report=await scan(cwd()); if(!report.complete) throw new Error('INCOMPLETE_SCAN_REQUIRES_MANUAL_RESOLUTION'); if(report.inputDigest!==input.identity.inputDigest||report.policyDigest!==input.identity.policyDigest)throw new Error('STALE_PROJECT_IDENTITY'); const currentFinding=report.findings.find(f=>f.id===input.identity.findingId&&f.path===input.identity.sourcePath);if(!currentFinding||directionRequirement(currentFinding)!=='independent')throw new Error('LEGACY_DIRECTION_DEPENDENT_APPLY_UNSUPPORTED'); const evidence = evidenceStore.list(input.identity); const approved = evidence.find(x => (x.decision === 'Approved' || x.decision === 'Ready for Review') && x.patch); if (!approved?.patch) return send(response, 400, { error: 'PATCH_METADATA_REQUIRED' }); const proposal=proposeTransformation(currentFinding,await readFile(await validateProjectSourcePath(cwd(),currentFinding.path),'utf8')); if(!sameSupportedPatch(proposal.patch,approved.patch))throw new Error('UNSUPPORTED_CANDIDATE_PATCH'); const receipt = await applyService.apply({ identity: input.identity, confirmation: input.confirmation, reviewRecord: record, evidence, patch: approved.patch }); return send(response, 200, { receipt, state: 'APPLIED' }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'CONTROLLED_APPLY_FAILED', state: 'APPLY_FAILED' }); } }
  if (url.pathname === '/review/rollback' && request.method === 'POST') { try { await applyService.rollback(await body(request)); return send(response, 200, { state: 'ROLLED_BACK' }); } catch (error) { return send(response, 409, { error: error instanceof Error ? error.message : 'ROLLBACK_FAILED', state: 'ROLLBACK_FAILED' }); } }
  const diffMatch = url.pathname.match(/^\/review\/sessions\/([^/]+)\/diff$/);
  if (diffMatch && request.method === 'GET') { const session = sessions.get(decodeURIComponent(diffMatch[1])); if (!session) return send(response, 404, { error: 'REVIEW_SESSION_NOT_FOUND' }); const comparison = await reviewSessionComparison(session); return send(response, 200, { ...comparison, source: session.sourcePath, candidateSessionId: session.id }); }
  const reviewMatch = url.pathname.match(/^\/review\/sessions\/([^/]+)(?:\/(patch|cleanup|diff|codemod\/apply))?$/);
  if (reviewMatch) { const session = sessions.get(decodeURIComponent(reviewMatch[1])); if (!session) return send(response, 404, { error: 'REVIEW_SESSION_NOT_FOUND' }); try { if (reviewMatch[2] === 'patch' && request.method === 'POST') { const next = await applyReviewPatch(session, await body(request) as PatchRequest); sessions.set(next.id, next); return send(response, 200, { id: next.id, state: next.state, candidateSha256: next.candidateSha256, candidateOrigin: session.runtime?.origin ?? null }); } if (reviewMatch[2] === 'cleanup' && request.method === 'POST') { await disposeReviewSession(session); sessions.delete(session.id); return send(response, 200, { ok: true }); } if (url.pathname.endsWith('/codemod/apply') && request.method === 'POST') { const input = await body(request) as { finding: Finding; confirmation: string; sourceSha256?: string }; if (input.confirmation !== 'CANDIDATE_APPLY_CONFIRMED') throw new Error('CANDIDATE_CONFIRMATION_REQUIRED'); const source = await readFile(await validateProjectSourcePath(cwd(), input.finding.path), 'utf8'); const digest = createHash('sha256').update(source).digest('hex'); if (input.sourceSha256 && input.sourceSha256 !== digest) throw new Error('STALE_SOURCE'); const proposal = analyzeBidiIsolation(normalizeBidiFinding(input.finding, source), source); const next = await applyReviewPatch(session, proposal.patch); sessions.set(next.id, next); return send(response, 200, { id: next.id, state: next.state, candidateSha256: next.candidateSha256, transformationId: proposal.transformationId, patch: proposal.patch, candidateOrigin: session.runtime?.origin ?? null }); } if (url.pathname.endsWith('/diff')) return send(response, 200, { diff: await reviewSessionDiff(session), source: session.sourcePath, candidateSessionId: session.id }); return send(response, 200, { id: session.id, state: session.state, classification: session.classification, source: session.sourcePath, candidateOrigin: session.runtime?.origin ?? null, runtime: session.runtime, originalSha256: session.originalSha256, candidateSha256: session.candidateSha256, findingId: session.patch?.findingId }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'REVIEW_REQUEST_FAILED' }); } }
  const runtimeMatch = url.pathname.match(/^\/review\/sessions\/([^/]+)\/runtime\/(start|stop)$/);
  if (runtimeMatch) { const session = sessions.get(decodeURIComponent(runtimeMatch[1])); if (!session) return send(response, 404, { error: 'REVIEW_SESSION_NOT_FOUND' }); try { const next = runtimeMatch[2] === 'start' ? await startCandidateRuntime(session) : await stopCandidateRuntime(session); sessions.set(next.id, next); return send(response, 200, { id: next.id, runtime: next.runtime, candidateOrigin: next.runtime?.origin ?? null, urls: { ltr: next.runtime ? `${next.runtime.origin}/invoices` : null, rtl: next.runtime ? `${next.runtime.origin}/invoices?demo=unmigrated-rtl&lang=ar` : null } }); } catch (error) { return send(response, 400, { error: error instanceof Error ? error.message : 'RUNTIME_REQUEST_FAILED' }); } }
  const match = url.pathname.match(/^\/mappings\/([^/]+)\/preview$/);
  if (match) { const result = validatedPreviewRoute(decodeURIComponent(match[1]), url.searchParams.get('mode') ?? ''); if (!result) return send(response, 404, { error: 'APPROVED_PREVIEW_NOT_FOUND' }); const sessionId = url.searchParams.get('session'); const session = sessionId ? sessions.get(sessionId) : undefined; if (sessionId && (!session || session.sourcePath !== result.mapping.source || (url.searchParams.has('findingId') && url.searchParams.get('findingId') !== session.patch?.findingId))) return send(response, 404, { error: 'PREVIEW_SESSION_IDENTITY_MISMATCH' }); const sourceSha256 = createHash('sha256').update(await readFile(await validateProjectSourcePath(cwd(), result.mapping.source))).digest('hex'); let originalAvailable = false; try { const probe = await fetch(applicationOrigin + '/__rtl_preview_identity', { signal: AbortSignal.timeout(1500) }); const identity = await probe.json() as { role?: string; sourceSha256?: string }; originalAvailable = probe.ok && identity.role === 'original' && identity.sourceSha256 === sourceSha256; } catch { /* optional original runtime */ } const candidateOrigin = session?.runtime?.status === 'healthy' ? session.runtime.origin : null; return send(response, 200, { manifestVersion: previewManifest.version, mappingId: result.mapping.id, source: result.mapping.source, application: result.mapping.application, owningRoute: result.mapping.owningRoute, mode: result.mode, route: result.route, url: `${candidateOrigin ?? applicationOrigin}${result.route}`, originalUrl: `${applicationOrigin}${result.route}`, originalAvailable, originalSourceSha256: sourceSha256, candidateOrigin, candidateSessionId: session?.id ?? null, candidateSourceSha256: session?.candidateSha256 ?? null, findingId: session?.patch?.findingId ?? null }); }
  return send(response, 404, { error: 'NOT_FOUND' });
});
let shuttingDown = false;
  // Idempotent: npm/npx forward the terminal's SIGINT, so the companion routinely receives it twice. A second signal must not abort the first shutdown.
  // Bounded, deterministic shutdown. Order: stop accepting and drop open sockets; stop every owned process group
  // (candidate runtimes, original runtime, validation commands) by group; persist workflow state; dispose session
  // workspaces; exit. Each step has its own deadline, and a hard deadline (ref'd, so it always fires) SIGKILLs the owned
  // groups and then this process if anything is still stuck.
  const shutdown = async (reason: string = 'unknown') => {
    if (shuttingDown) return; shuttingDown = true;
    const shutdownStartedAt = Date.now();
    console.error(`RTL preview companion: shutdown started pid=${process.pid} owner=${Number.isInteger(ownerPid) && ownerPid > 0 ? ownerPid : 'none'} reason=${reason}`);
    markOwnedShutdownStarted();
    companionSessions.clear();
    removeCompanionBootstrap(port);
    const hard = setTimeout(() => { killOwnedGroupsSync(); process.kill(process.pid, 'SIGKILL'); }, COMPANION_SHUTDOWN_DEADLINE_MS);
    const failures: string[] = [];
    const bounded = async (name: string, work: () => Promise<unknown>, ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const began = Date.now();
      try { await Promise.race([work(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('deadline exceeded')), ms); })]); console.error(`RTL preview companion: shutdown step ${name} ok in ${Date.now() - began}ms`); }
      catch (error) { failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); console.error(`RTL preview companion: shutdown step ${name} failed after ${Date.now() - began}ms`); }
      finally { if (timer) clearTimeout(timer); }
    };
    server.closeAllConnections(); server.close();
    await bounded('owned-process-groups', () => terminateOwnedGroups(), 4_000);
    await bounded('workflows', () => workflowStore.shutdown(), 2_000);
    await bounded('session-workspaces', () => Promise.all([...sessions.values()].map(session => disposeReviewSession(session))), 2_000);
    await bounded('owned-manifest', removeOwnManifest, 500);
    for (const failure of failures) console.error(`RTL preview companion: shutdown step failed: ${failure}`);
    clearTimeout(hard);
    console.error(`RTL preview companion: shutdown finished pid=${process.pid} in ${Date.now() - shutdownStartedAt}ms failures=${failures.length}`);
    process.exit(failures.length ? 1 : 0);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => { void shutdown(signal); });
// The CLI that started this companion owns it. When that process is gone, the companion runs its normal shutdown (which
// disposes its candidate workspaces), even while an open dashboard tab keeps sending heartbeats.
const ownerPid = Number(process.env.RTL_PREVIEW_OWNER_PID ?? '');
if (Number.isInteger(ownerPid) && ownerPid > 0) {
  const ownerWatch = setInterval(() => {
    try { process.kill(ownerPid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') { clearInterval(ownerWatch); void shutdown('owner-gone'); } }
  }, 2000);
  ownerWatch.unref();
}
  // Last resort for any exit path: never leave an owned runtime process group behind.
  process.on('exit', () => { killOwnedGroupsSync(); removeCompanionBootstrap(port); }); server.listen(port, host, () => { bootstrapSecret = writeCompanionBootstrap(port, projectRoot); console.log(`RTL preview companion listening on ${host}:${port} pid=${process.pid} owner=${Number.isInteger(ownerPid) && ownerPid > 0 ? ownerPid : 'none'}`); armIdleExit(); void sweepStartupOrphans(); });
