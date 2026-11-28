import { decideApply, impactOfChanges, type ApplicationScope, type ChangeImpact } from './shared-impact.js';
import { captureScopedDirectionEvidence, closeDirectionBrowser, sameScopedDirectionEvidence, type ScopedDirectionEvidence } from './scoped-direction-evidence.js';
import { initializeOriginalPreview } from './original-preview-runtime.js';
import { configuredWorkflowChecks, workflowValidationPresentation, workflowValidationEvidenceIssue } from './workflow-validation.js';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative } from 'node:path';
import { packageManagerInvocation } from './package-manager-command.js';
import { chromium } from '@playwright/test';
import {loadProjectConfiguration,PROJECT_CONFIGURATION} from './project-configuration.js';
import {previewConfigurationDigest,PREVIEW_CONFIGURATION,loadPreviewConfiguration,configuredMapping,routeUrl} from './preview-configuration.js';
import { scan } from './scan.js';
import { retryAcrossNavigation } from './page-navigation.js';
import { verifiedSourceTransition } from './source-context.js';
import type { Finding } from './model.js';
import { directionRequirement, proposeTransformation } from './transformations.js';
import { approvedPreviewForSource } from './preview-manifest.js';
import { copyCandidateRoot, createReviewSession, disposeReviewSession, markCandidateRuntimeStale, startCandidateRuntime, stopCandidateRuntime, validateProjectSourcePath, REVIEW_SOURCE, type PatchRequest, type ReviewSession } from './review-session.js';
import { ControlledApplyService, type ApplyReceipt } from './controlled-apply.js';

const runOwnedCheck=(file:string,args:readonly string[],options:{cwd:string;env?:NodeJS.ProcessEnv;timeout:number;maxBuffer:number})=>execOwned(file,args,{...options,label:'validation-check'});
import { execOwned } from './owned-processes.js';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
export type FindingDecision = 'Pending' | 'Accepted' | 'Rejected' | 'Deferred' | 'Flagged';
export interface WorkflowOperation { id:string; kind:'validate'|'apply'; state:'Running'|'Succeeded'|'Failed'|'Uncertain'; count:number; at:string; error?:string }
export interface WorkflowEntry { batch?:{state:'ready'|'blocked';reason:string}; carriedFrom?:{workflowId:string;findingId:string;decision:FindingDecision}; finding: Finding; patch?: PatchRequest; reason: string; applied: boolean; decision: FindingDecision; notes: string; history: { decision: FindingDecision; notes: string; at: string }[] }
export interface WorkflowCheck { name: string; state: 'Passed' | 'Failed' | 'Unavailable' | 'Error' | 'Not run' | 'Not configured' | 'Not applicable'; detail: string; kind?: 'project' | 'scanner' | 'runtime'; command?: string; scope?: string }
export interface WorkflowValidation { state: 'Passed' | 'Failed' | 'Unavailable'; signature: string; checks: WorkflowCheck[]; at: string; hashes: Record<string, string>; directionEvidence?: ScopedDirectionEvidence }
/** Outcome of removing a candidate workspace. Failures are recorded, never silently dropped. */
export interface WorkspaceDisposal { state: 'disposed' | 'failed'; reason: 'superseded' | 'applied' | 'shutdown'; at: string; error?: string }
export interface ReviewWorkflow {
  /** B4: the applications of the approved preview configuration and their folders, captured when the review began. Absent for a single application. */
  applicationScopes?: ApplicationScope[];
  /** B4: the applications the user acknowledged for a shared change, recorded when Apply was accepted. */
  sharedImpactAck?: { applications: string[]; previewConfigDigest: string; paths: string[]; at: string };
  workspaceDisposal?: WorkspaceDisposal;
  batchPreparedAt?:string; batchPreparation?:'running'|'ready'; previewFocus?:string; validationInvalidation?:string; operations?:WorkflowOperation[]; continuedFrom?:string; id: string; root: string; supersededBy?: string; rolledBackAt?: string; resumedFrom?: string; previewConfigDigest?:string; inputDigest: string; policyDigest: string; mode: 'one-by-one' | 'apply-first'; scope: string[];
  entries: WorkflowEntry[]; baseline: Record<string, string>; sourcePaths: Record<string, string>; session?: ReviewSession;
  validation?: WorkflowValidation; receipts?: ApplyReceipt[]; state: 'Reviewing' | 'Applying' | 'Applied' | 'Rolled Back'; createdAt: string;
}

/** Patches always address immutable originals. Recomposition avoids drift and removes only the rejected edit. */
export function composeWorkflowFile(before: string, patches: readonly PatchRequest[]): string {
  const sorted = [...patches].sort((a, b) => b.startOffset - a.startOffset);
  let boundary = before.length;
  let result = before;
  for (const p of sorted) {
    if (!Number.isInteger(p.startOffset) || !Number.isInteger(p.endOffset) || p.startOffset < 0 || p.endOffset <= p.startOffset || p.endOffset > boundary) throw new Error('OVERLAPPING_OR_INVALID_PATCH');
    if (sha(before.slice(p.startOffset, p.endOffset)) !== p.expectedSha256) throw new Error('STALE_PATCH_RANGE');
    result = result.slice(0, p.startOffset) + p.replacement + result.slice(p.endOffset);
    boundary = p.startOffset;
  }
  return result;
}
const included = (e: WorkflowEntry) => !!e.patch && e.applied && !['Rejected', 'Deferred', 'Flagged'].includes(e.decision);
/** Entries whose patches the candidate files contain. In one-by-one review the candidate is a per-finding preview: it holds only the
 * focused finding, so Live After always equals that finding's code diff. Validate and Apply recompose from accepted entries only. */
export const candidateEntries = (w: ReviewWorkflow): WorkflowEntry[] => {
  const focus = w.mode === 'one-by-one' && w.previewFocus ? w.entries.find(e => e.finding.id === w.previewFocus && included(e)) : undefined;
  return focus ? [focus] : w.entries.filter(included);
};
/** Apply refused because a candidate rebuild cleared the validation; the user must validate the accepted changes again. */
export const VALIDATION_INVALIDATED_BY_REBUILD = 'VALIDATION_INVALIDATED_BY_REBUILD: the candidate was rebuilt after the review was resumed. Validate the accepted changes again before Apply.';
export const signature = (w: ReviewWorkflow) => sha(JSON.stringify(w.entries.filter(e => e.decision === 'Accepted' && included(e)).map(e => e.patch)));

/** Every baseline file in the candidate must equal its composed content; any mismatch is stale. */
async function verifyCandidateRoot(w: ReviewWorkflow, candidateRoot: string): Promise<void> {
  for (const [path, before] of Object.entries(w.baseline)) {
    const expected = composeWorkflowFile(before, candidateEntries(w).filter(e => e.patch!.path === path).map(e => e.patch!));
    const actual = await readFile(await validateProjectSourcePath(candidateRoot, path), 'utf8');
    if (actual !== expected) throw new Error('STALE_CANDIDATE_SOURCE');
  }
}

/**
 * Writes one file into a freshly created candidate root. Every existing ancestor must be a real directory and the
 * target must not be a symlink, so nothing can be written outside the candidate root.
 */
async function writeCandidateFile(candidateRoot: string, path: string, text: string): Promise<void> {
  if (!path || isAbsolute(path) || path.includes('\\') || path.split('/').some(part => part === '' || part === '..')) throw new Error('CANDIDATE_PATH_INVALID');
  let current = candidateRoot;
  const parts = path.split('/');
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const stat = await lstat(current).catch(() => undefined);
    if (!stat) await mkdir(current);
    else if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('CANDIDATE_PATH_ESCAPES_ROOT');
  }
  const target = join(current, basename(path));
  const existing = await lstat(target).catch(() => undefined);
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) throw new Error('CANDIDATE_PATH_ESCAPES_ROOT');
  const rel = relative(candidateRoot, target);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error('CANDIDATE_PATH_ESCAPES_ROOT');
  await writeFile(target, text, 'utf8');
}

export class ReviewWorkflowStore {
  private workflows: ReviewWorkflow[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  constructor(readonly root: string, readonly path: string, private readonly applyService: ControlledApplyService, private readonly originalOrigin = 'http://127.0.0.1:4200') {}
  async load(): Promise<void> {
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8')) as { version: number; workflows: ReviewWorkflow[] };
      if (data.version !== 1 || !Array.isArray(data.workflows)) throw new Error('WORKFLOW_STORE_INVALID');
      this.workflows = data.workflows.filter(w => w.root === this.root);
      const current=await scan(this.root);
      for (const w of this.workflows) {
        if(w.state==='Reviewing'&&w.inputDigest===current.inputDigest&&w.policyDigest===current.policyDigest){const ids=new Set(current.findings.filter(f=>!['INFORMATIONAL','INTENTIONAL_LTR'].includes(f.category)&&f.ruleId!=='RTL.RUNTIME.DIRECTION_UNKNOWN').map(f=>f.id));w.entries=w.entries.filter(e=>!!e.patch||ids.has(e.finding.id));for(const e of w.entries)if(!e.patch)e.reason=e.finding.rationale+' '+e.finding.treatment+' No supported candidate patch; approval unavailable.';}
        for(const op of w.operations??[])if(op.state==='Running'){op.state='Uncertain';op.error='Server restarted during operation. Inspect operation details and source receipts before retrying.';}
        if (w.session) w.session.runtime = undefined;
        if (w.state === 'Applying') w.receipts = await this.applyService.recoverAcceptedFileReceipts(w.id);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  async persist(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, workflows: this.workflows }, null, 2), { flag: 'wx', mode: 0o600 });
    await rename(tmp, this.path);
  }
  exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation); this.queue = result.catch(() => undefined); return result;
  }
  list(): ReviewWorkflow[] { return [...this.workflows].reverse(); }
  get(id: string): ReviewWorkflow { const w = this.workflows.find(w => w.id === id); if (!w) throw new Error('WORKFLOW_NOT_FOUND'); return w; }
  find(inputDigest: string, policyDigest: string, mode: string): ReviewWorkflow | undefined { return [...this.workflows].reverse().find(w => w.inputDigest === inputDigest && w.policyDigest === policyDigest && w.mode === mode); }
  async begin(input: { inputDigest: string; policyDigest: string; mode: ReviewWorkflow['mode']; scope?: string[]; restart?: boolean }, resuming?: ReviewWorkflow): Promise<ReviewWorkflow> {
    if (!['one-by-one', 'apply-first'].includes(input.mode)) throw new Error('INVALID_WORKFLOW_MODE');
    const scope = input.scope ?? [];
    if (!Array.isArray(scope) || scope.some(p => typeof p !== 'string')) throw new Error('INVALID_WORKFLOW_SCOPE');
    const prior = this.find(input.inputDigest, input.policyDigest, input.mode);
    const restartable=prior&&['Rolled Back','Reviewing'].includes(prior.state);
    if (prior && !resuming && !(input.restart === true && restartable)) { if (JSON.stringify(prior.scope) !== JSON.stringify(scope)) throw new Error('WORKFLOW_SCOPE_MISMATCH'); return prior; }
    const report = await scan(this.root);
    if (report.inputDigest !== input.inputDigest || report.policyDigest !== input.policyDigest) throw new Error('DASHBOARD_SOURCE_IDENTITY_MISMATCH');
    if (scope.some(path => !report.files.includes(path))) throw new Error('INVALID_WORKFLOW_SCOPE');
    const previewConfigDigest=await previewConfigurationDigest(this.root);
    let configuredFiles:string[]=[];
    let applicationScopes:ApplicationScope[]=[];
    try{const configuration=await loadPreviewConfiguration(this.root);configuredFiles=Object.values(configuration.applications).flatMap(a=>[a.viteConfig,a.entry]);
      // B4: with two or more configured applications, Apply is decided by the shared-impact rule. Each folder is the one holding the application's Vite configuration.
      if(Object.keys(configuration.applications).length>1)applicationScopes=Object.entries(configuration.applications).map(([application,a])=>({application,root:posix.dirname(a.viteConfig)}));
    }catch{/* Invalid preview configuration cannot disable code-only proposals. */}
    const baseline: Record<string, string> = {}, sourcePaths: Record<string, string> = {};
    // Whole scanned source/config identity protects unchanged files too.
    const rootConfigs = (await readdir(this.root)).filter(p => /^(tsconfig.*\.json|(?:vite|vitest|playwright|eslint)(?:\.[\w-]+)*\.config\.[cm]?[jt]s|package-lock\.json|rtl-preview\.config\.json)$/.test(p));
    const project=await loadProjectConfiguration(this.root);
    const projectConfigs: string[] = [];
    if(!project){
    // A project without an apps or libs directory (a single-application tree) has no project group to read.
    for (const group of ['apps', 'libs']) for (const project of await readdir(join(this.root, group)).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]; throw error; })) {
      // Repository-relative keys are POSIX on every platform; platform join() would produce backslashes on Windows.
      const directory = posix.join(group, project);
      for (const name of await readdir(join(this.root, directory))) if (/^(project\.json|tsconfig.*\.json|vite\.config\.[cm]?[jt]s)$/.test(name)) projectConfigs.push(posix.join(directory, name));
    }
    }
    const optionalConfigs=await Promise.all(['nx.json','rtl-scanner.config.json',PROJECT_CONFIGURATION].map(async path=>await readFile(join(this.root,path)).then(()=>path).catch(error=>{if(error.code==='ENOENT')return '';throw error})));
    for (const path of [...new Set([...report.files, 'package.json', ...optionalConfigs.filter(Boolean), ...rootConfigs, ...projectConfigs,...configuredFiles])]) {
      sourcePaths[path] = await validateProjectSourcePath(this.root, path);
      baseline[path] = await readFile(sourcePaths[path], 'utf8');
    }
    const entries = report.findings.filter(f => !['INFORMATIONAL','INTENTIONAL_LTR'].includes(f.category)&&f.ruleId!=='RTL.RUNTIME.DIRECTION_UNKNOWN'&&(!scope.length || scope.includes(f.path))).map(finding => {
      const entry: WorkflowEntry = { finding, reason: '', applied: false, decision: 'Pending', notes: '', history: [] };
      try { if (!report.complete) throw new Error('INCOMPLETE_SCAN_REQUIRES_MANUAL_RESOLUTION'); if (finding.exceptionReason) throw new Error('POLICY_EXCEPTION_REQUIRES_REVIEW'); const proposal=proposeTransformation(finding,baseline[finding.path]);entry.patch=proposal.patch;entry.reason=proposal.transformationId+': '+proposal.reason; }
      catch (error) { entry.reason = `${error instanceof Error ? error.message : 'UNSUPPORTED'}: ${finding.rationale} ${finding.treatment} No supported candidate patch; approval unavailable.`; }
      return entry;
    });
    const conflicting = entries.filter(e => e.patch && entries.some(other => other !== e && other.patch && other.patch.path === e.patch!.path && other.patch.startOffset < e.patch!.endOffset && e.patch!.startOffset < other.patch.endOffset));
    for (const e of conflicting) { e.reason = 'CONFLICTING_PATCH: overlapping transformations need manual resolution.'; e.patch = undefined; }
    const w: ReviewWorkflow = { id: randomUUID(), root: this.root, ...(resuming?{resumedFrom:resuming.id}:{}), previewConfigDigest,...(applicationScopes.length?{applicationScopes}:{}),inputDigest: report.inputDigest, policyDigest: report.policyDigest, mode: input.mode, scope, entries, baseline, sourcePaths, state: 'Reviewing', createdAt: new Date().toISOString() };
    if(input.restart&&prior&&restartable&&!resuming){if(prior.session){prior.session=await stopCandidateRuntime(prior.session);await this.disposeCandidate(prior,'superseded');}prior.supersededBy=w.id;}
    this.workflows.push(w);
    if (!resuming && w.mode === 'apply-first' && entries.some(e => e.patch)) { for (const e of entries) e.applied = !!e.patch; await this.rebuild(w); }
    await this.persist(); return w;
  }
  /** Resume analysis only. Historical decisions, candidates and validation never enter the new review. */
  async runOperation(id:string,kind:'validate'|'apply',operationId:string,run:()=>Promise<ReviewWorkflow>) {
    if(!/^[a-zA-Z0-9-]{8,100}$/.test(operationId))throw Error('INVALID_OPERATION_ID');
    const w=this.get(id),prior=w.operations?.find(op=>op.id===operationId);
    if(prior){if(prior.kind!==kind)throw Error('OPERATION_IDENTITY_MISMATCH');return w;}
    if(w.operations?.some(op=>['Running','Uncertain'].includes(op.state)))throw Error('OPERATION_RECONCILIATION_REQUIRED');
    const op:WorkflowOperation={id:operationId,kind,state:'Running',count:w.entries.filter(e=>e.decision==='Accepted'&&included(e)).length,at:new Date().toISOString()};
    (w.operations??=[]).push(op);await this.persist();
    try{await run();op.state=kind==='apply'?w.state==='Applied'?'Succeeded':'Failed':w.validation?.state==='Passed'?'Succeeded':'Failed';if(op.state==='Failed')op.error=w.validation?.checks.filter(c=>['Failed','Unavailable','Error'].includes(c.state)&&!c.name.startsWith('live-preview:')).map(c=>c.name+': '+c.detail).join('\n')||'Validation requirements were not satisfied.';}
    catch(error){op.state='Failed';op.error=error instanceof Error?error.message:String(error);if(w.state==='Applying')op.error+=' Source write may be partial; inspect receipts and use protected rollback.';}
    await this.persist();return w;
  }
  async reviewRemaining(id:string):Promise<ReviewWorkflow> {
    const historical=this.get(id);if(historical.state!=='Applied')throw Error('SUCCESSFUL_APPLY_REQUIRED');
    const report=await verifiedSourceTransition(this.root,historical),prior=this.workflows.find(w=>w.continuedFrom===id);
    if(prior){await this.fresh(prior);return prior;}
    const next=await this.begin({inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode:historical.mode,scope:historical.scope},historical);
    delete next.resumedFrom;next.continuedFrom=id;
    for(const old of historical.entries.filter(e=>e.decision!=='Accepted')){
      const start=old.finding.range.start.offset,end=old.finding.range.end.offset;
      const patches=historical.entries.filter(e=>e.finding.path===old.finding.path&&e.decision==='Accepted'&&e.applied&&e.patch).map(e=>e.patch!);
      if(patches.some(p=>p.startOffset<end&&p.endOffset>start))continue;
      const shift=patches.filter(p=>p.endOffset<=start).reduce((n,p)=>n+p.replacement.length-(p.endOffset-p.startOffset),0);
      const matches=next.entries.filter(e=>e.finding.path===old.finding.path&&e.finding.ruleId===old.finding.ruleId&&e.finding.context===old.finding.context&&e.finding.sourceMechanism===old.finding.sourceMechanism&&e.finding.original===old.finding.original&&e.finding.range.start.offset===start+shift&&e.finding.range.end.offset===end+shift);
      const oldMatches=historical.entries.filter(e=>e.finding.path===old.finding.path&&e.finding.range.start.offset===start&&e.finding.range.end.offset===end);
      if(matches.length!==1||oldMatches.length!==1||historical.baseline[old.finding.path]?.slice(start,end)!==old.finding.original)continue;
      const entry=matches[0];entry.decision=old.decision;entry.notes=old.notes;entry.history=[...old.history];entry.carriedFrom={workflowId:id,findingId:old.finding.id,decision:old.decision};
    }
    await this.persist();return next;
  }
  async resumeAfterRollback(id:string):Promise<ReviewWorkflow> {
    const historical=this.get(id);
    if(historical.state!=='Rolled Back')throw Error('SUCCESSFUL_ROLLBACK_REQUIRED');
    const report=await verifiedSourceTransition(this.root,historical);
    const prior=this.workflows.find(w=>w.resumedFrom===id);
    if(prior){await this.fresh(prior);return prior;}
    return this.begin({inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode:historical.mode,scope:historical.scope},historical);
  }
  private verifiedDirectionGates=new Set<string>();
  /** Identity of one preview state: the review, the source identity, the finding, and every composed file's content digest. */
  private async directionGateKey(w: ReviewWorkflow, entry: WorkflowEntry): Promise<string> {
    const parts: string[] = [w.id, w.inputDigest, w.policyDigest, entry.finding.id, w.previewFocus ?? ''];
    for (const path of Object.keys(w.baseline).sort()) parts.push(path + ':' + sha(await readFile(await validateProjectSourcePath(w.session!.candidateRoot, path), 'utf8')));
    return sha(parts.join('\n'));
  }
  private async fresh(w: ReviewWorkflow): Promise<void> {
    if(await previewConfigurationDigest(this.root)!==(w.previewConfigDigest??sha('')))throw Error('PREVIEW_CONFIGURATION_CHANGED');
    if (await realpath(w.root) !== w.root || w.root !== this.root) throw new Error('PROJECT_ROOT_IDENTITY_MISMATCH');
    for (const [path, before] of Object.entries(w.baseline)) {
      const target = await validateProjectSourcePath(this.root, path);
      if (target !== w.sourcePaths[path] || sha(await readFile(target, 'utf8')) !== sha(before)) throw new Error('STALE_ORIGINAL_SOURCE');
    }
    const report = await scan(this.root);
    if (report.inputDigest !== w.inputDigest || report.policyDigest !== w.policyDigest) throw new Error('STALE_PROJECT_IDENTITY');
  }
  private async candidateFresh(w: ReviewWorkflow): Promise<void> {
    if (!w.session) throw new Error('CANDIDATE_REQUIRED');
    await this.ensureCandidate(w);
    await verifyCandidateRoot(w, w.session!.candidateRoot);
  }
  /**
   * Candidate directories are disposable caches. A missing root is rebuilt from the persisted baseline and patches;
   * the session ID, decisions, patches, receipts and audit records are kept. Concurrent resumes of one workflow share
   * a single rebuild.
   */
  private async ensureCandidate(w: ReviewWorkflow): Promise<void> {
    if (!w.session) throw new Error('CANDIDATE_REQUIRED');
    if (await lstat(w.session.candidateRoot).then(() => true, () => false)) return;
    const pending = this.recovering.get(w.id);
    if (pending) return pending;
    const job = this.recoverCandidate(w).finally(() => { this.recovering.delete(w.id); });
    this.recovering.set(w.id, job);
    return job;
  }
  private recovering = new Map<string, Promise<void>>();
  private async recoverCandidate(w: ReviewWorkflow): Promise<void> {
    const session = w.session!;
    // Source freshness: the project must still equal the recorded baseline and the project identity must be unchanged.
    await this.fresh(w);
    const candidateRoot = await copyCandidateRoot(this.root, session.sourcePath);
    try {
      for (const [path, before] of Object.entries(w.baseline)) {
        const after = composeWorkflowFile(before, candidateEntries(w).filter(e => e.patch!.path === path).map(e => e.patch!));
        await writeCandidateFile(candidateRoot, path, after);
      }
      // The rebuilt root must pass the same verification every resume uses before it replaces the persisted root.
      await verifyCandidateRoot(w, candidateRoot);
    } catch (error) {
      await rm(candidateRoot, { recursive: true, force: true });
      throw error;
    }
    session.candidateRoot = candidateRoot;
    session.runtime = undefined;
    session.candidateSha256 = sha(await readFile(join(candidateRoot, session.sourcePath), 'utf8'));
    w.validation = undefined;
    w.validationInvalidation = 'Candidate rebuilt after the review was resumed; validation must be run again.';
    await this.persist();
  }
  private ensureReviewing(w: ReviewWorkflow): void { if (w.supersededBy) throw new Error('HISTORICAL_REVIEW_LOCKED'); if (w.state !== 'Reviewing') throw new Error('WORKFLOW_LOCKED_' + w.state); }
  async rebuild(w: ReviewWorkflow): Promise<void> {
    await this.fresh(w);
    if (w.session) await this.candidateFresh(w);
    if (!w.session) w.session = await createReviewSession(this.root,Object.hasOwn(w.baseline,REVIEW_SOURCE)?REVIEW_SOURCE:w.entries.find(e=>e.patch)?.finding.path);
    if (w.session.runtime) w.session = await stopCandidateRuntime(w.session);
    for (const path of new Set(w.entries.filter(e => e.patch).map(e => e.finding.path))) {
      const after = composeWorkflowFile(w.baseline[path], candidateEntries(w).filter(e => e.patch!.path === path).map(e => e.patch!));
      await writeFile(await validateProjectSourcePath(w.session.candidateRoot, path), after, 'utf8');
    }
    w.session.candidateSha256 = sha(await readFile(join(w.session.candidateRoot, w.session.sourcePath), 'utf8'));
    w.validation = undefined;
  }
  async change(id: string, findingId: string, input: { action: string; notes?: string }): Promise<ReviewWorkflow> {
    const w = this.get(id); this.ensureReviewing(w); await this.fresh(w);
    const e = w.entries.find(e => e.finding.id === findingId); if (!e) throw new Error('FINDING_NOT_IN_SCOPE');
    if (!['apply', 'notes', 'Accepted', 'Rejected', 'Deferred', 'Flagged'].includes(input.action)) throw new Error('INVALID_REVIEW_ACTION');
    if (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 4000)) throw new Error('INVALID_REVIEW_NOTES');
    if (input.action === 'notes') { e.notes = input.notes ?? ''; e.history.push({ decision: e.decision, notes: e.notes, at: new Date().toISOString() }); await this.persist(); return w; }
    if (input.action === 'apply' && !e.patch) throw new Error('UNSUPPORTED_TRANSFORMATION');
    if (input.action === 'Accepted' && (!e.patch || !e.applied || ['Rejected', 'Deferred', 'Flagged'].includes(e.decision))) throw new Error('APPLY_CANDIDATE_BEFORE_ACCEPTANCE');
    // Check the previous composition before changing membership.
    if (w.session) await this.candidateFresh(w);
    const previous = { ...e };
    const previousState = this.previewState(w);
    if (input.action === 'apply') { e.applied = true; if (['Rejected', 'Deferred', 'Flagged'].includes(e.decision)) e.decision = 'Pending'; w.previewFocus = undefined; /* explicit apply composes every applied entry; previews re-focus */ }
    else { e.decision = input.action as FindingDecision; e.notes = input.notes ?? ''; if (e.decision !== 'Accepted') e.applied = false; if (w.previewFocus === e.finding.id && !included(e)) w.previewFocus = undefined; e.history.push({ decision: e.decision, notes: e.notes, at: new Date().toISOString() }); }
    // Rebuild from original coordinates, not from the previously patched content.
    try { await this.writeComposition(w); await this.persist(); return w; }
    catch (error) { Object.assign(e, previous); this.restorePreviewState(w, previousState); throw error; }
  }
  /** One-by-one invariant: the only pending entry in the candidate is the focused one. Accepted entries keep their membership. */
  private focusEntry(w: ReviewWorkflow, entry: WorkflowEntry): void {
    if (w.mode !== 'one-by-one') return;
    for (const other of w.entries) if (other !== entry && other.decision === 'Pending') other.applied = false;
    w.previewFocus = entry.finding.id;
  }
  private previewState(w: ReviewWorkflow) { return { focus: w.previewFocus, applied: w.entries.map(e => e.applied) }; }
  private restorePreviewState(w: ReviewWorkflow, state: { focus?: string; applied: boolean[] }): void { w.previewFocus = state.focus; w.entries.forEach((e, i) => { e.applied = state.applied[i]; }); }
  /** Recompose the candidate from accepted entries only (no preview focus). Used before Apply so validated hashes still match after previews. */
  private async restoreAcceptedCandidate(w: ReviewWorkflow): Promise<void> {
    if (w.mode !== 'one-by-one' || (!w.previewFocus && !w.entries.some(e => e.decision !== 'Accepted' && e.applied))) return;
    if (w.session) await this.candidateFresh(w);
    w.previewFocus = undefined;
    for (const e of w.entries) if (e.decision !== 'Accepted') e.applied = false;
    await this.writeComposition(w, true); await this.persist();
  }
  private async writeComposition(w: ReviewWorkflow, preserveValidation = false): Promise<void> {
    if (!w.session && !candidateEntries(w).length) { if (!preserveValidation) w.validation = undefined; return; }
    if (!w.session) w.session = await createReviewSession(this.root,Object.hasOwn(w.baseline,REVIEW_SOURCE)?REVIEW_SOURCE:w.entries.find(e=>e.patch)?.finding.path);
    // Only files whose composed content changed are rewritten. A running candidate server is kept: it is reused after a
    // verified state refresh, or it is restarted by the runtime step. When nothing changed, its runtime stays valid.
    let changed = false;
    for (const path of new Set(w.entries.filter(e => e.patch).map(e => e.finding.path))) {
      const target = await validateProjectSourcePath(w.session.candidateRoot, path);
      const next = composeWorkflowFile(w.baseline[path], candidateEntries(w).filter(e => e.patch!.path === path).map(e => e.patch!));
      const current = await readFile(target, 'utf8').catch(error => { if (error.code === 'ENOENT') return undefined; throw error; });
      if (current !== next) { await writeFile(target, next, 'utf8'); changed = true; }
    }
    if (changed && w.session.runtime) w.session = markCandidateRuntimeStale(w.session);
    w.session.candidateSha256 = sha(await readFile(join(w.session.candidateRoot, w.session.sourcePath), 'utf8'));
    if (preserveValidation) return; // Preview-only recomposition: the accepted set (and its signature) did not change.
    if(w.validation)w.validationInvalidation='The accepted candidate changed; previous validation no longer applies. Validate the new accepted subset.'; w.validation = undefined;
  }
  async runtime(id: string,application?:string): Promise<ReviewWorkflow> {
    const w = this.get(id); await this.fresh(w); await this.candidateFresh(w);
    w.session = await startCandidateRuntime(w.session!,application); await this.persist(); return w;
  }
  /** Called only after the client verifies the original target. Serialized by Companion.
   * Reuses the current composition/runtime; never changes a decision or applies to source. */
  async preparePreview(id:string,input:{findingId:string;application:string;routeId:string;inputDigest:string;policyDigest:string}):Promise<ReviewWorkflow> {
    const w=this.get(id);this.ensureReviewing(w);await this.fresh(w);
    if(input.inputDigest!==w.inputDigest||input.policyDigest!==w.policyDigest)throw Error('PREVIEW_SOURCE_IDENTITY_MISMATCH');
    const entry=w.entries.find(e=>e.finding.id===input.findingId);
    if(!entry?.patch)throw Error(entry?.reason||'PREVIEW_FIX_UNSUPPORTED');
    if(['Rejected','Deferred','Flagged'].includes(entry.decision))throw Error('PREVIEW_DECISION_'+entry.decision.toUpperCase());
    const mapping=configuredMapping(entry.finding,await loadPreviewConfiguration(this.root));
    if(!mapping.routes.some(r=>r.id===input.routeId&&r.application===input.application))throw Error('PREVIEW_MAPPING_UNAVAILABLE');
    if(w.session)await this.candidateFresh(w);
    if(w.mode==='one-by-one'){
      // Live After must equal this finding's code diff: other pending findings leave the candidate. Validation of the accepted set is kept.
      const unchanged=w.previewFocus===entry.finding.id&&entry.applied&&!w.entries.some(o=>o!==entry&&o.decision==='Pending'&&o.applied);
      if(!unchanged){
        const previousState=this.previewState(w);entry.applied=true;this.focusEntry(w,entry);
        try{await this.writeComposition(w,true);await this.persist();}catch(error){this.restorePreviewState(w,previousState);throw error;}
      }
    }else if(!entry.applied)await this.change(id,entry.finding.id,{action:'apply'});
    const prepared=await this.runtime(id,input.application);
    if(prepared.session?.runtime?.status!=='healthy')throw Error(prepared.session?.runtime?.error||'CANDIDATE_RUNTIME_UNAVAILABLE');
    if(directionRequirement(entry.finding)==='dependent'){
      // The same finding over the same composition renders the same pages: a verified gate is reused, a failed one is never recorded.
      const gateKey=await this.directionGateKey(w,entry);
      if(!this.verifiedDirectionGates.has(gateKey)){await captureScopedDirectionEvidence(this.root,w,[entry],async application=>{await initializeOriginalPreview(this.root,application);await this.runtime(id,application)});this.verifiedDirectionGates.add(gateKey);}
    }
    return prepared;
  }
  /** Explicit batch preparation verifies real mapped targets before offering batch approval. */
  async prepareBatch(id:string):Promise<ReviewWorkflow>{
    const w=this.get(id);this.ensureReviewing(w);await this.fresh(w);if(w.mode!=='apply-first')throw Error('BATCH_MODE_REQUIRED');
    if(w.session)await this.candidateFresh(w);
    w.batchPreparation='running';await this.persist();
    let config:Awaited<ReturnType<typeof loadPreviewConfiguration>>|undefined;
    try{config=await loadPreviewConfiguration(this.root)}catch{/* Each entry receives an honest mapping blocker. */}
    for(const e of w.entries){
      const mapping=config&&configuredMapping(e.finding,config);
      const reason=!e.patch?e.reason:!mapping?.configured||!mapping.routes.length?'No verified preview target: explicit page/element mapping is required.':directionRequirement(e.finding)==='unknown'?'Runtime direction strategy is unknown.':'';
      e.batch=reason?{state:'blocked',reason}:{state:'ready',reason:'Prepared in the isolated candidate; pending explicit approval.'};
      if(e.decision==='Pending')e.applied=!reason;
    }
    await this.writeComposition(w);await this.persist();
    const targets=w.entries.filter(e=>e.batch?.state==='ready'&&!['Rejected','Deferred','Flagged'].includes(e.decision));
    const verify=(entries:WorkflowEntry[])=>captureScopedDirectionEvidence(this.root,w,entries,async application=>{await initializeOriginalPreview(this.root,application);await this.runtime(id,application)});
    if(targets.length)try{await verify(targets)}catch{
      // A partially supported batch isolates failures without weakening any target proof.
      for(const e of targets)try{await verify([e])}catch(error){e.batch={state:'blocked',reason:'Preview verification failed: '+(error instanceof Error?error.message:String(error))};}
    }
    const unavailable=targets.filter(e=>e.batch?.state==='blocked'&&e.decision==='Pending');
    for(const e of unavailable)e.applied=false;
    if(unavailable.length)await this.writeComposition(w);
    w.batchPreparation='ready';w.batchPreparedAt=new Date().toISOString();await this.persist();return w;
  }
  async approveBatch(id:string,findingIds:string[]):Promise<ReviewWorkflow>{
    const w=this.get(id);this.ensureReviewing(w);await this.fresh(w);if(w.mode!=='apply-first'||w.batchPreparation!=='ready')throw Error('PREPARE_BATCH_BEFORE_APPROVAL');
    if(!Array.isArray(findingIds)||!findingIds.length||new Set(findingIds).size!==findingIds.length||findingIds.length>w.entries.length)throw Error('INVALID_BATCH_SELECTION');
    const selected=findingIds.map(id=>w.entries.find(e=>e.finding.id===id));
    if(selected.some(e=>!e?.patch||e.batch?.state!=='ready'||e.decision!=='Pending'))throw Error('BATCH_SELECTION_NOT_ELIGIBLE');
    if(w.session)await this.candidateFresh(w);
    const previous=selected.map(e=>({...e!,history:[...e!.history]}));
    for(const e of selected){e!.applied=true;e!.decision='Accepted';e!.history.push({decision:'Accepted',notes:e!.notes,at:new Date().toISOString()})}
    try{await this.writeComposition(w);await this.persist();return w}catch(error){selected.forEach((e,i)=>Object.assign(e!,previous[i]));throw error}
  }
  async preview(id: string, findingId: string, mode: string): Promise<unknown> {
    const w = this.get(id); const e = w.entries.find(e => e.finding.id === findingId);
    const mapping = e && approvedPreviewForSource(e.finding.path);
    if (!mapping || !e?.patch || !['ltr', 'rtl'].includes(mode)) throw new Error('LIVE_PREVIEW_MAPPING_UNAVAILABLE');
    await this.fresh(w); if (w.session) await this.candidateFresh(w);
    let originalAvailable = false;
    try { const identity = await fetch(this.originalOrigin + '/__rtl_preview_identity', { signal: AbortSignal.timeout(1200) }).then(r => r.json()) as { role: string; sourceSha256: string; projectRoot: string }; originalAvailable = identity.projectRoot === this.root && identity.role === 'original' && identity.sourceSha256 === sha(w.baseline[REVIEW_SOURCE]); } catch { /* show unavailable */ }
    const route = mapping.routes[mode as 'ltr' | 'rtl'];
    const candidateOrigin = w.session?.runtime?.status === 'healthy' ? w.session.runtime.origin : null;
    return { originalAvailable, originalUrl: this.originalOrigin + route, originalSourceSha256: sha(w.baseline[REVIEW_SOURCE]), candidateSessionId: w.session?.id ?? null, candidateSourceSha256: w.session?.candidateSha256 ?? null, candidateOrigin, url: (candidateOrigin ?? this.originalOrigin) + route, findingId };
  }
  private async directionEvidence(w:ReviewWorkflow):Promise<ScopedDirectionEvidence|undefined>{
    const selected=w.entries.filter(e=>e.decision==='Accepted'&&included(e));
    if(selected.some(e=>directionRequirement(e.finding)==='unknown'))throw Error('RUNTIME_DIRECTION_STRATEGY_UNKNOWN');
    const dependent=selected.filter(e=>directionRequirement(e.finding)==='dependent');if(!dependent.length)return undefined;
    return captureScopedDirectionEvidence(this.root,w,dependent,async application=>{await initializeOriginalPreview(this.root,application);await this.runtime(w.id,application)});
  }
  async validate(id: string): Promise<ReviewWorkflow> {
    const w = this.get(id); this.ensureReviewing(w); await this.fresh(w);
    if (!w.entries.some(e => e.decision === 'Accepted' && included(e))) throw new Error('ACCEPTED_CHANGES_REQUIRED');
    if (w.session) await this.candidateFresh(w);
    // The final candidate contains only explicit acceptances. Pending batch edits remain pending in the inventory.
    w.previewFocus = undefined;
    for (const e of w.entries) if (e.decision !== 'Accepted') e.applied = false;
    await this.writeComposition(w); await this.persist();
    const checks: WorkflowCheck[] = []; const hashes: Record<string, string> = {};
    const pkg = JSON.parse(w.baseline['package.json']) as { scripts?: Record<string, string> };
    const project=await loadProjectConfiguration(this.root);
    for (const name of ['typecheck', 'build', 'test'] as const) {
      const args=project?project.validation[name]:pkg.scripts?.[name]?['run',name]:undefined;
      const configured=configuredWorkflowChecks(w).find(c=>c.name===name)!;
      if (!args) { checks.push(configured); continue; }
      const resolution = packageManagerInvocation(project?.packageManager ?? 'npm', args);
      if (!resolution.ok) { checks.push({ ...configured, name, state: 'Error', detail: resolution.error }); continue; }
      const invocation = resolution.invocation;
      try { const result = await runOwnedCheck(invocation.file, invocation.args, { cwd: w.session!.candidateRoot, env: { ...process.env, NX_DAEMON: 'false', NX_ISOLATE_PLUGINS: 'false' }, timeout: 180_000, maxBuffer: 2_000_000 }); checks.push({ ...configured, name, state: 'Passed', detail: (result.stdout + result.stderr).slice(-8000) }); }
      catch (error) { const failure = error as { stdout?: string; stderr?: string; message: string; code?: string | number; signal?: string }; checks.push({ ...configured, name, state: typeof failure.code === 'number' || failure.signal ? 'Failed' : 'Error', detail: ((failure.stdout ?? '') + (failure.stderr ?? '') + failure.message).slice(-8000) }); }
    }
    try {
      const before = await scan(this.root), after = await scan(w.session!.candidateRoot);
      const unresolved = w.entries.filter(e => e.decision === 'Accepted' && after.findings.filter(f => f.ruleId === e.finding.ruleId && f.path === e.finding.path).length !== before.findings.filter(f => f.ruleId === e.finding.ruleId && f.path === e.finding.path).length - w.entries.filter(a => a.decision === 'Accepted' && a.finding.ruleId === e.finding.ruleId && a.finding.path === e.finding.path).length);
      checks.push({ name: 'scanner', state: after.complete && !unresolved.length ? 'Passed' : 'Failed', detail: JSON.stringify({ before: before.inputDigest, after: after.inputDigest, beforeFindings: before.findings.length, afterFindings: after.findings.length, unresolved: unresolved.map(e => e.finding.id), complete: after.complete }) });
    } catch (error) { checks.push({ name: 'scanner', state: 'Failed', detail: String(error) }); }
    const configuration=await loadPreviewConfiguration(this.root);
    // A configured preview applies to the review when it declares applications (zero-config Guided Setup or rtl-preview.config.json),
    // or when a project configuration is present. Accepted changes without a mapped route still fail closed below.
    if(project||Object.keys(configuration.applications).length){
      const accepted=w.entries.filter(e=>e.decision==='Accepted'&&included(e));
      const routes=new Map<string,{application:string;route:ReturnType<typeof configuredMapping>['routes'][number];entries:WorkflowEntry[]}>();
      for(const entry of accepted){
        const mapping=configuredMapping(entry.finding,configuration);
        if(!mapping.configured||!mapping.routes.length){checks.push({name:'runtime:'+entry.finding.id,state:'Unavailable',detail:'Accepted change has no explicit configured source-to-target route.'});continue;}
        for(const route of mapping.routes){const prior=routes.get(route.id);if(prior)prior.entries.push(entry);else routes.set(route.id,{application:route.application,route,entries:[entry]});}
      }
      for(const {application,route,entries} of routes.values())try{
        await this.runtime(id,application);
        if(w.session?.runtime?.status!=='healthy')throw Error('CANDIDATE_RUNTIME_UNAVAILABLE');
        const browser=await chromium.launch({headless:true});
        try{for(const mode of ['ltr','rtl'] as const){
          const page=await browser.newPage({viewport:{width:1280,height:800}}),errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));
          await page.goto(routeUrl(route,mode,w.session.runtime.origin),{waitUntil:'domcontentloaded',timeout:20000});
          await page.locator(configuration.applications[application].readySelector).first().waitFor();
          await page.waitForFunction(mode=>document.documentElement.dir===mode,mode,{timeout:10000});
          const targets=[];
          for(const entry of entries){
            const mapping=configuredMapping(entry.finding,configuration);
            const evidence=await retryAcrossNavigation(async()=>{
            await page.locator(mapping.selector).first().waitFor({state:'visible',timeout:10000});
            return await page.evaluate(({selector,sourceSelector,path,bidi})=>{
              const nodes=[...document.querySelectorAll(selector)],styles=[...document.querySelectorAll('style[data-vite-dev-id],link[rel=stylesheet]')].filter(n=>{if(n.tagName==='LINK'){const u=new URL((n as HTMLLinkElement).href,location.href);return u.origin===location.origin&&decodeURIComponent(u.pathname)==='/'+path}return n.getAttribute('data-vite-dev-id')?.replaceAll('\\','/').endsWith('/'+path)});
              const rules:CSSStyleRule[]=[];function walk(items:CSSRuleList){for(const rule of items){if('selectorText' in rule)rules.push(rule as CSSStyleRule);else if('cssRules' in rule)walk((rule as CSSGroupingRule).cssRules);}}
              for(const style of styles)if((style as HTMLStyleElement).sheet)walk((style as HTMLStyleElement).sheet!.cssRules);
              const matched=!sourceSelector||rules.some(r=>r.selectorText.split(',').map(s=>s.trim()).includes(sourceSelector)&&nodes.some(n=>n.matches(r.selectorText)));
              return {path,selector,sourceRuleMatched:matched,count:nodes.length,bdi:!bidi||nodes.some(n=>n.matches('bdi[dir="auto"]')||n.querySelector('bdi[dir="auto"]')),computed:nodes.slice(0,5).map(n=>({direction:getComputedStyle(n).direction,textAlign:getComputedStyle(n).textAlign,insetInlineStart:getComputedStyle(n).insetInlineStart,insetInlineEnd:getComputedStyle(n).insetInlineEnd}))};
            },{selector:mapping.selector,sourceSelector:mapping.sourceSelector,path:entry.finding.path,bidi:entry.finding.ruleId==='RTL.BIDI.ISOLATION'});
            });
            if(!evidence.sourceRuleMatched||!evidence.bdi)throw Error('CONFIGURED_SOURCE_TARGET_NOT_VERIFIED:'+entry.finding.path);
            targets.push(evidence);
          }
          if(errors.length)throw Error('RUNTIME_DOM_FAILED:'+errors.join(';'));
          checks.push({name:'runtime-'+route.id+'-'+mode,state:'Passed',detail:JSON.stringify({route:page.url(),direction:mode,viewport:{width:1280,height:800},targets,errors})});await page.close();
        }}finally{await browser.close();}
      }catch(error){checks.push({name:'runtime-'+route.id,state:'Unavailable',detail:String(error)});}
    }else{
    // M1 (v0.8.0): no preview configuration applies to this review. The former application-specific route check is removed;
    // the review reports an explicit result instead of guessing routes.
    // validate() requires at least one accepted change, so this branch always has one to verify.
    checks.push({ name: 'runtime', state: 'Unavailable', detail: 'Live preview not configured: no preview configuration applies to this review. Use Guided Setup or declare routes in rtl-preview.config.json. Code review remains available.' });
    for (const e of w.entries.filter(e => e.decision === 'Accepted')) if (!approvedPreviewForSource(e.finding.path)) checks.push({ name: 'live-preview:' + e.finding.path, state: 'Unavailable', detail: 'No approved owning-route mapping. Code review remains available.' });
    }
    let directionEvidence:ScopedDirectionEvidence|undefined;
    try{directionEvidence=await this.directionEvidence(w);if(directionEvidence)checks.push({name:'runtime-scoped-direction',state:'Passed',detail:'Server observed matching mapped target direction in configured LTR and RTL application states; semantic review remains required.'});}
    catch(error){checks.push({name:'runtime-scoped-direction',state:'Unavailable',detail:String(error)});}
    await this.candidateFresh(w); await this.fresh(w);
    for (const path of Object.keys(w.baseline)) hashes[path] = sha(await readFile(await validateProjectSourcePath(w.session!.candidateRoot, path), 'utf8'));
    const required = checks.filter(c => !c.name.startsWith('live-preview:') && !(['Not configured','Not applicable'].includes(c.state) && ['typecheck', 'build', 'test'].includes(c.name)));
    w.validation = { state: required.some(c => c.state === 'Failed') ? 'Failed' : required.some(c => ['Unavailable','Error','Not run'].includes(c.state)) ? 'Unavailable' : 'Passed', signature: signature(w), checks, hashes, ...(directionEvidence?{directionEvidence}:{}), at: new Date().toISOString() };
    await this.persist(); return w;
  }
  async apply(id: string, confirmation: string, acknowledgedApplications?: readonly string[], acknowledgedConfigDigest?: string): Promise<ReviewWorkflow> {
    const w = this.get(id); if(w.supersededBy)throw Error('HISTORICAL_REVIEW_LOCKED'); if (w.state === 'Applied') return w;
    // A reviewing workflow whose candidate is missing is rebuilt before validation is checked. A rebuild clears validation,
    // so Apply must see the post-rebuild state and refuse with a clear message instead of using a stale validation.
    if (w.state === 'Reviewing' && w.session) {
      const hadValidation = !!w.validation;
      await this.candidateFresh(w);
      if (hadValidation && !w.validation) throw new Error(VALIDATION_INVALIDATED_BY_REBUILD);
    }
    if (!w.validation || w.validation.state !== 'Passed' || w.validation.signature !== signature(w)) throw new Error('VALIDATED_ACCEPTED_CANDIDATE_REQUIRED');
    const evidenceIssue=workflowValidationEvidenceIssue(w);if(evidenceIssue)throw Error('VALIDATION_EVIDENCE_MISSING: '+evidenceIssue);
    if(w.entries.some(e=>e.decision==='Accepted'&&included(e)&&directionRequirement(e.finding)==='unknown'))throw Error('RUNTIME_DIRECTION_STRATEGY_UNKNOWN');
    if (w.state === 'Reviewing') await this.fresh(w);
    if (!['Reviewing', 'Applying'].includes(w.state)) throw new Error('WORKFLOW_LOCKED_' + w.state);
    if (w.state === 'Applying') {
      for (const [path, before] of Object.entries(w.baseline)) {
        const target = await validateProjectSourcePath(this.root, path);
        const after = composeWorkflowFile(before, w.entries.filter(e => e.decision === 'Accepted' && included(e) && e.finding.path === path).map(e => e.patch!));
        const current = sha(await readFile(target, 'utf8'));
        if (target !== w.sourcePaths[path] || (current !== sha(before) && current !== sha(after))) throw new Error('STALE_APPLY_SOURCE');
      }
    }
    if (w.state === 'Reviewing') await this.restoreAcceptedCandidate(w);
    await this.candidateFresh(w);
    if (!w.validation) throw new Error(VALIDATION_INVALIDATED_BY_REBUILD);
    if(w.entries.some(e=>e.decision==='Accepted'&&included(e)&&directionRequirement(e.finding)==='dependent')){
      if(w.state!=='Reviewing'||!w.validation.directionEvidence)throw Error('DIRECTION_EVIDENCE_REVALIDATION_REQUIRED');
      const current=await this.directionEvidence(w);if(!current||!sameScopedDirectionEvidence(w.validation.directionEvidence,current))throw Error('DIRECTION_EVIDENCE_STALE');
      await this.fresh(w);await this.candidateFresh(w);
    }
    for (const [path, hash] of Object.entries(w.validation.hashes)) if (sha(await readFile(await validateProjectSourcePath(w.session!.candidateRoot, path), 'utf8')) !== hash) throw new Error('STALE_VALIDATED_CANDIDATE');
    if (confirmation !== 'APPLY_CONFIRMED') throw new Error('APPLY_CONFIRMATION_REQUIRED');
    // B4: a change that can affect several applications needs the user's acknowledgement of exactly those applications. The
    // impact is recomputed here from the accepted entries, so a stale or partial acknowledgement from the page never counts.
    const impact = this.sharedImpact(w);
    if (impact) {
      const decision = decideApply({ impact, validation: 'passed', acknowledgedApplications });
      if (!decision.ok) throw new Error(`${decision.code}: ${decision.message}`);
      if (impact.kind === 'shared') {
        // The acknowledgement is bound to the approved configuration: one given for another digest (an older page, another
        // selection or other settings) is stale and refused. The record keeps the digest, the applications and the files.
        if (!w.previewConfigDigest || acknowledgedConfigDigest !== w.previewConfigDigest) throw new Error('SHARED_IMPACT_ACK_STALE: The acknowledgement does not match the approved preview configuration. Review the impact again.');
        w.sharedImpactAck = { applications: [...decision.applications], previewConfigDigest: w.previewConfigDigest, paths: [...impact.sharedPaths], at: new Date().toISOString() };
      }
    }
    w.state = 'Applying'; await this.persist();
    const files = [...new Set(w.entries.filter(e => e.decision === 'Accepted' && included(e)).map(e => e.finding.path))].map(path => ({ path, before: w.baseline[path], after: composeWorkflowFile(w.baseline[path], w.entries.filter(e => e.decision === 'Accepted' && included(e) && e.finding.path === path).map(e => e.patch!)) }));
    try { w.receipts = await this.applyService.applyAcceptedFiles(w.id, files, confirmation); w.state = 'Applied'; await this.persist(); await this.releaseRuntime(w).catch(() => undefined); await this.disposeCandidate(w, 'applied'); await this.persist(); return w; }
    catch (error) { w.receipts = await this.applyService.recoverAcceptedFileReceipts(w.id); await this.persist(); throw error; }
  }
  async rollback(id: string, confirmation: string): Promise<ReviewWorkflow> {
    const w = this.get(id); if (confirmation !== 'ROLLBACK_CONFIRMED') throw new Error('ROLLBACK_CONFIRMATION_REQUIRED');
    if (w.state === 'Rolled Back') return w;
    if (!w.receipts?.length) throw new Error('APPLY_RECEIPTS_REQUIRED');
    await this.applyService.rollbackAcceptedFiles(w.receipts); w.state = 'Rolled Back'; w.rolledBackAt=new Date().toISOString(); await this.persist(); await this.releaseRuntime(w).catch(() => undefined); await this.persist(); return w;
  }
  /** Stops every candidate runtime in parallel (a failing stop never blocks the others) and always records the stopped state. Sessions and receipts stay for protected rollback. */
  async shutdown(): Promise<void> {
    try {
      await Promise.allSettled(this.workflows.map(async w => { if (w.session) w.session = await stopCandidateRuntime(w.session); }));
      // Candidates of Reviewing workflows are disposable caches: resume rebuilds them from the persisted baseline and patches.
      // Applied candidates were removed when Apply recorded its receipts; rollback needs receipts and backups, not the candidate.
      await Promise.allSettled(this.workflows.filter(w => w.state === 'Reviewing' && w.session).map(w => this.disposeCandidate(w, 'shutdown')));
      await closeDirectionBrowser();
    } finally { await this.persist(); }
  }
  /** Removes this workflow's candidate workspace and records the outcome. Caller persists. */
  async disposeCandidate(w: ReviewWorkflow, reason: WorkspaceDisposal['reason']): Promise<void> {
    if (!w.session) return;
    try { await disposeReviewSession(w.session); w.workspaceDisposal = { state: 'disposed', reason, at: new Date().toISOString() }; }
    catch (error) { w.workspaceDisposal = { state: 'failed', reason, at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) }; }
  }
  /** A finished Apply or Rollback no longer needs its candidate runtime; the session and receipts remain for protected rollback. */
  private async releaseRuntime(w: ReviewWorkflow): Promise<void> { if (w.session) w.session = await stopCandidateRuntime(w.session); }
  /** The impact of the accepted changes on the configured applications. Absent when fewer than two applications are configured. */
  private sharedImpact(w: ReviewWorkflow): ChangeImpact | undefined {
    if (!w.applicationScopes?.length) return undefined;
    const paths = [...new Set(w.entries.filter(e => e.decision === 'Accepted' && included(e)).map(e => e.finding.path))];
    return impactOfChanges(paths, w.applicationScopes);
  }

  view(w: ReviewWorkflow): unknown {
    const { baseline, sourcePaths: _paths, ...rest } = w;
    const files = [...new Set(w.entries.map(e => e.finding.path))].map(path => {
      const before = baseline[path], after = composeWorkflowFile(before, candidateEntries(w).filter(e => e.finding.path === path).map(e => e.patch!));
      return { path, originalSha256: sha(before), candidateSha256: sha(after), before, after, diff: before === after ? 'No candidate changes.' : `--- ${path}\n+++ ${path}\n- ${before.split('\n').join('\n- ')}\n+ ${after.split('\n').join('\n+ ')}` };
    });
    const fresh=!!w.validation&&w.validation.signature===signature(w);
    const evidenceIssue=w.validation?workflowValidationEvidenceIssue(w):undefined;
    // A missing candidate is detected without rebuilding it: viewing a review stays read-only, and Apply rebuilds on demand.
    const candidateRecoveryRequired=w.state==='Reviewing'&&!!w.session&&!existsSync(w.session.candidateRoot);
    const eligible=!candidateRecoveryRequired&&!evidenceIssue&&!w.supersededBy&&fresh&&w.validation?.state==='Passed'&&['Reviewing','Applying'].includes(w.state)&&w.entries.some(e=>e.decision==='Accepted'&&included(e));
    const reason=w.supersededBy?'Historical review was superseded; start from the current review.':eligible?'Snapshot eligible under existing Apply policy: missing or explicitly excluded project commands are not required; scanner/runtime checks and source/candidate identity guards still apply.':candidateRecoveryRequired?'Revalidation required: the isolated candidate is missing. Validate the accepted changes again before Apply.':w.state!=='Reviewing'&&w.state!=='Applying'?'Historical review cannot apply changes.':!w.entries.some(e=>e.decision==='Accepted'&&included(e))?'Approve at least one prepared change.':!fresh?'Validate the current accepted candidate before Apply.':evidenceIssue?evidenceIssue:'Resolve required checks: '+(w.validation?.checks.filter(c=>['Failed','Unavailable','Error','Not run'].includes(c.state)&&!c.name.startsWith('live-preview:')).map(c=>c.name+': '+c.state+' · '+c.detail.slice(0,180)).join('; ')||w.validation?.state);
    const presentation=workflowValidationPresentation(w,fresh);
    const revalidation=candidateRecoveryRequired&&w.validation;
    return { ...rest, schemaVersion: 2, files, candidateRecoveryRequired, validationPresentation:revalidation?{...presentation,status:'Revalidation required' as const,explanation:'The isolated candidate was removed when the review was stopped. Validate the accepted changes again; that rebuilds the candidate and checks it before Apply.'}:presentation, applyEligibility:{eligible,reason}, ...(w.applicationScopes?.length?{sharedImpact:this.sharedImpact(w)??null}:{}) };
  }
}
