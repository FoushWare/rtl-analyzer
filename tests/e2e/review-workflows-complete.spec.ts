import {enterReview} from './enter-review';
import { test, expect } from './companion-test';
import { readFileSync, writeFileSync, chmodSync, statSync, realpathSync, mkdtempSync, readdirSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolveScannerRuntime } from './runtime-path.mjs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';

const origin='http://127.0.0.1:4318';
const invoice='apps/invoicing/src/components/InvoiceTable.tsx',tokens='apps/invoicing/src/review/ReviewTokens.tsx';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
// The dashboard report is a snapshot of the source it scanned, including package.json. When a test changes the project's configured checks,
// the report is regenerated for the changed project (into a fresh directory, then copied over the served files), exactly as a user would rescan.
function regenerateReport(root:string,dashboardDir:string){const fresh=mkdtempSync(join(realpathSync(tmpdir()),'rtl-regen-'));try{execFileSync(process.execPath,[join(resolveScannerRuntime(),'cli.js'),'--root',root,'--format','dashboard','--embed-source-snippets','--output-dir',fresh],{stdio:['ignore','ignore','inherit']});for(const name of readdirSync(fresh))copyFileSync(join(fresh,name),join(dashboardDir,name))}finally{rmSync(fresh,{recursive:true,force:true})}}
test.describe.configure({mode:'serial'});
// Both journeys share one disposable environment and workflow store. Apply First runs first: the journey that follows starts from the
// source digest left by the previous one, and a Rolled Back review for that digest is restored in front of the entry screen.
for(const mode of ['apply-first','one-by-one'] as const)test(mode+' completes actual UI review, validation, accepted source application and protected rollback',async({page,request},info)=>{
  test.setTimeout(240_000);
  const root=info.config.metadata.portableFixtureRoot as string;
  if(!root?.includes('rtl-analyzer-e2e-'))throw Error('DISPOSABLE_TARGET_REQUIRED');
  const env=JSON.parse(readFileSync(process.env.RTL_MANUAL_ENVIRONMENT!,'utf8'));
  const report=JSON.parse(readFileSync(join(env.dashboard,'rtl-report.json'),'utf8'));
  // The companion's sessions are in memory: a restart revokes the session that the request context was configured with. After a restart, mint a live session from the owner-only bootstrap file.
  let liveSession:string|null=null;
  const mintLiveSession=async()=>{const bootstrap=JSON.parse(readFileSync(join(tmpdir(),'rtl-analyzer-auth-'+userInfo().uid,'companion-4318.json'),'utf8')).bootstrap;const response=await fetch(origin+'/auth/session',{method:'POST',headers:{'x-rtl-companion-bootstrap':bootstrap}});if(response.status!==201)throw Error('live session mint failed: '+response.status);liveSession=((await response.json()) as {token:string}).token};
  const snapshot=()=>{const url=origin+'/review/workflows?'+new URLSearchParams({inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode});return (liveSession?fetch(url,{headers:{'x-rtl-companion-session':liveSession}}).then(r=>r.json()):request.get(url).then(r=>r.json())).then(r=>r.workflow)};
  const before=Object.fromEntries([invoice,tokens].map(p=>[p,readFileSync(join(root,p),'utf8')]));
  const network:any[]=[],errors:string[]=[];
  page.on('request',r=>{if(r.url().includes('/review/workflows')&&r.method()==='POST')network.push({url:r.url(),body:r.postDataJSON()})});
  page.on('pageerror',e=>errors.push(e.stack||e.message));
  const invoiceFindings=report.findings.filter((f:any)=>f.path===invoice&&f.original==='{i.id}');
  const tokenFindings=report.findings.filter((f:any)=>f.path===tokens&&f.original==='{item.id}');
  const [a,b]=invoiceFindings,[c,d]=tokenFindings;
  const unsupported=report.findings.find((f:any)=>f.path===invoice&&f.original==='{money(total(i), i.currency)}');
  expect(invoiceFindings).toHaveLength(2);expect(tokenFindings).toHaveLength(2);
  async function select(f:any){
    const url=new URL(page.url());url.searchParams.set('finding',f.id);
    // Use the existing file tree and finding list, so switching is a real UI action.
    const name=f.path.split('/').at(-1)!;
    const file=page.locator('button.file').filter({hasText:name});
    if(await file.count())await file.click();
    const row=page.locator('button.finding').filter({hasText:f.path+':'+f.range.start.line+':'+f.range.start.column});
    await row.click();
    await expect(page.locator('.before-card pre')).toHaveText(f.original);
  }
  const waitSaved=(findingId:string,decision:string)=>expect.poll(async()=>{const w=await snapshot();return w?.entries.find((e:any)=>e.finding.id===findingId).decision}).toBe(decision);
  const selectAndApply=async(f:any)=>{await select(f);await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-preparation-state','ready',{timeout:30000});await expect.poll(async()=>{const w=await snapshot();return w.entries.find((e:any)=>e.finding.id===f.id).applied}).toBe(true)};
  const decide=async(f:any,label:string,decision:string)=>{await select(f);await page.getByRole('button',{name:label,exact:true}).click();if(decision==='Accepted')await page.getByRole('dialog',{name:'Proposed change approved'}).getByRole('button',{name:'Stay on this finding',exact:true}).click();await waitSaved(f.id,decision)};
  const blocker=createServer((_q,r)=>r.end('unrelated-port-owner'));await new Promise<void>((resolve,reject)=>{blocker.once('error',reject);blocker.listen(4202,'127.0.0.1',resolve)});
  try{
    let failRuntime=true;await page.route('**/review/workflows/*/prepare-preview',route=>{if(failRuntime){failRuntime=false;return route.fulfill({status:503,contentType:'application/json',headers:{'access-control-allow-origin':'http://127.0.0.1:4320'},body:JSON.stringify({error:'SIMULATED_PREPARATION_FAILURE'})})}return route.continue()});
    await page.goto('?finding='+encodeURIComponent(a.id),{waitUntil:'domcontentloaded'});
    await enterReview(page,mode);
    await expect(page.locator('.session-identity')).toHaveAttribute('title',mode==='one-by-one'?'One by one review':'Prepare all, then review');
    let w=await snapshot();const id=w.id;
    expect(w.inputDigest).toBe(report.inputDigest);expect(w.policyDigest).toBe(report.policyDigest);expect(w.root).toBe(root);
    const eligible=w.entries.filter((e:{patch?:unknown;batch?:{state?:string}})=>e.patch&&e.batch?.state==='ready');
    if(mode==='one-by-one'){expect(w.session).toBeUndefined();expect(eligible.every((e:any)=>!e.applied)).toBe(true)}
    else {expect(w.session).toBeTruthy();expect(eligible.every((e:any)=>e.applied&&e.decision==='Pending')).toBe(true);for(const f of w.files)expect(readFileSync(join(w.session.candidateRoot,f.path),'utf8')).toBe(f.after)}
    expect(w.entries.filter((e:any)=>!e.patch).every((e:any)=>!e.applied&&e.reason)).toBe(true);
    expect(readFileSync(join(root,invoice),'utf8')).toBe(before[invoice]);
    await expect(page.locator('.component-before .embedded-state')).toHaveAttribute('data-state','ready',{timeout:25_000});
    // The single-finding preview failure is injected on prepare-preview. Apply First prepares its previews in one batch
    // (prepare-batch), so the injected failure applies to one-by-one only; apply-first asserts the batch-prepared preview.
    if(mode==='one-by-one'){
      // Unrelated error codes are shown as a generic failure: the code is internal, and it is not a startup timeout.
      await expect(page.locator('.component-after .embedded-state')).toContainText('the modified preview could not be prepared');
      await expect(page.locator('.component-after .embedded-state')).not.toContainText('SIMULATED_PREPARATION_FAILURE');
      await expect(page.locator('.component-after .embedded-state')).not.toContainText('did not start in time');
      const retrySession=(await snapshot()).session?.id;await page.getByRole('button',{name:'Retry preview',exact:true}).click();
      await expect.poll(async()=>(await snapshot()).session?.runtime?.status).toBe('healthy');
      if(retrySession)expect((await snapshot()).session.id).toBe(retrySession);
      expect(network.filter(e=>e.url.endsWith('/prepare-preview')&&e.body.findingId===a.id)).toHaveLength(2);
    }
    expect(network.filter(e=>e.body.action==='apply'&&e.body.findingId===a.id)).toHaveLength(0);
    await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-state','ready',{timeout:30_000});
    const beforeFrame=page.frameLocator('iframe[title="Before: original application route"]'),afterFrame=page.frameLocator('iframe[title="After: isolated candidate application route"]');
    await expect(beforeFrame.locator('.invoice-link bdi')).toHaveCount(0);
    await expect(afterFrame.locator('.invoice-link > bdi').first()).toHaveText(/INV-/);
    w=await snapshot();expect(w.session.runtime.port).not.toBe(4202);
    expect(await request.get(w.session.runtime.origin+'/__rtl_preview_identity').then(r=>r.json())).toMatchObject({projectRoot:w.session.candidateRoot,sessionId:w.session.id,sourceSha256:w.session.candidateSha256});
    expect(await request.get('http://127.0.0.1:4200/__rtl_preview_identity').then(r=>r.json())).toMatchObject({projectRoot:root,role:'original'});
    const candidateId=w.session.id;
// The candidate is a disposable cache: companion shutdown removes it and the next resume rebuilds it at a new path.
let candidateRoot=w.session.candidateRoot;
    await page.getByRole('button',{name:'Retry context',exact:true}).click();await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-preparation-state','ready',{timeout:30000});
    await expect.poll(async()=>(await snapshot()).session.id).toBe(candidateId);
    expect((await request.get('http://127.0.0.1:4202/')).ok()).toBe(true);
    await page.locator('.component-toolbar').getByRole('button',{name:'RTL',exact:true}).click();await expect(beforeFrame.locator('html')).toHaveAttribute('dir','rtl');await expect(afterFrame.locator('html')).toHaveAttribute('dir','rtl');
    await page.getByRole('button',{name:'Desktop',exact:true}).click();expect(await afterFrame.locator('body').evaluate(()=>innerWidth)).toBe(768);
    await page.getByRole('button',{name:'Tablet',exact:true}).click();expect(await afterFrame.locator('body').evaluate(()=>innerWidth)).toBe(390);
    await page.getByRole('button',{name:'Expand',exact:true}).click();await expect(page.locator('.embedded-expanded')).toBeVisible();await page.screenshot({path:info.outputPath('expanded-rtl.png'),fullPage:true});await page.getByRole('button',{name:'Close',exact:true}).click();
    await page.locator('.component-toolbar').getByRole('button',{name:'LTR',exact:true}).click();
    await decide(a,'Approve fix','Accepted');
    if(mode==='one-by-one')await selectAndApply(b);
    await decide(b,'Reject fix','Rejected');
    const invoiceCandidate=readFileSync(join(candidateRoot,invoice),'utf8');expect(invoiceCandidate).toContain('<bdi dir="auto">{i.id}</bdi>');expect(invoiceCandidate).toContain('className="review-extra-id">{i.id}</span>');
    if(mode==='one-by-one')await selectAndApply(c);
    await decide(c,'Approve fix','Accepted');
    await decide(d,'Defer','Deferred');
    await decide(unsupported,'Needs review','Flagged');
    await expect(page.locator('.after-card pre')).toContainText('Manual review required. No supported candidate patch exists for this finding.');// Unbound finding: no exact source-to-element binding, so neither original nor candidate preview is rendered (no built-in mapping).
await expect(page.locator('.component-before iframe')).toHaveCount(0);await expect(page.locator('.component-helper')).toContainText('No configured source binding');
    await page.reload({waitUntil:'domcontentloaded'});await enterReview(page,mode);await expect(page.locator('.workflow-summary')).toContainText('2 accepted');
    expect((await snapshot()).id).toBe(id);expect((await snapshot()).entries.find((e:any)=>e.finding.id===b.id).decision).toBe('Rejected');
    // Actual Companion outage and restart, no test-only route stubs for the service.
    process.kill(env.supervisorPid,'SIGUSR1');await expect.poll(async()=>request.get(origin+'/health').then(r=>r.ok()).catch(()=>false)).toBe(false);
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();await expect(page.locator('dialog.review-operation')).toContainText('COMPANION_UNAVAILABLE');
    process.kill(env.supervisorPid,'SIGUSR2');await expect.poll(async()=>request.get(origin+'/health',{timeout:1000}).then(r=>r.ok()).catch(()=>false),{timeout:15_000}).toBe(true);
    await mintLiveSession();
    await page.getByRole('button',{name:'Check operation status',exact:true}).click();
    // The server has no record of the validation that the outage interrupted, so it did not run. Reconciliation reports that and
    // leaves the review state to the user: dismiss the result and validate again.
    await expect(page.getByRole('heading',{name:'Validation did not pass'})).toBeVisible();await expect(page.getByRole('dialog').getByText('VALIDATION_NOT_RECORDED')).toBeVisible();await page.getByRole('button',{name:'Back to review',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('2 accepted');expect((await snapshot()).session.id).toBe(candidateId);
    // Original-source conflict must surface in the real UI, without losing decisions.
    writeFileSync(join(root,invoice),before[invoice]+'\n// concurrent user edit\n');
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();await expect(page.getByRole('dialog').getByText('STALE_ORIGINAL_SOURCE')).toBeVisible();await page.getByRole('button',{name:'Back to review',exact:true}).click();expect(readFileSync(join(root,invoice),'utf8')).toContain('concurrent user edit');writeFileSync(join(root,invoice),before[invoice]);
    // Validation after the original is restored rebuilds the disposable candidate; read its new root only after that.
    const preValidationAt=(await snapshot()).validation?.at;
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();
    // Wait for the recorded validation of the rebuilt candidate, then dismiss its result.
    await expect.poll(async()=>{const v=(await snapshot()).validation;return v?.at&&v.at!==preValidationAt?v.state:undefined;},{timeout:180_000}).toMatch(/^(Passed|Failed|Blocked|Unavailable)$/);
    await page.getByRole('dialog').getByRole('button',{name:'Back to review',exact:true}).click();
    candidateRoot=(await snapshot()).session.candidateRoot;
    const candidateBeforeConflict=readFileSync(join(candidateRoot,invoice),'utf8');writeFileSync(join(candidateRoot,invoice),candidateBeforeConflict+'// candidate tamper');
    // Once validation passed, the primary action is Apply: a tampered candidate must be refused there.
    await page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/}).click();await page.getByRole('button',{name:'Apply to source',exact:true}).click();await expect(page.getByRole('dialog').getByText('STALE_CANDIDATE_SOURCE')).toBeVisible();await page.getByRole('button',{name:'Back to review',exact:true}).click();writeFileSync(join(candidateRoot,invoice),candidateBeforeConflict);
    // Restoring the candidate bytes makes the earlier validation valid again; the eligible review keeps its Apply action.
    // The disposable fixture removes its test script (no test files), so 'test' is Not configured. Product contract: Passed requires every configured project check to run; the honest status is Limited validation, which still allows Apply.
    await expect(page.locator('.workflow-validation')).toContainText('Limited validation',{timeout:180_000});
    // Cause and coverage, from the authoritative validation record: the only unavailable project check is the removed test script, and every available check passed.
    { const presentation = (await snapshot()).validationPresentation; const projectChecks = (presentation.checks as { name: string; kind: string; state: string }[]).filter(c => c.kind === 'project');
      expect(presentation.status).toBe('Limited validation');
      expect(projectChecks.find(c => c.name === 'test')?.state).toBe('Not configured');
      expect(projectChecks.filter(c => c.name !== 'test').map(c => [c.name, c.state])).toEqual([['typecheck', 'Passed'], ['build', 'Passed']]);
      expect(presentation.explanation).toContain('Not configured: test'); }
    w=await snapshot();expect(w.validation.checks.filter((x:any)=>x.state==='Failed')).toHaveLength(0);
    await page.screenshot({path:info.outputPath('validated-dashboard.png'),fullPage:true});
    page.on('dialog',dialog=>dialog.accept());
    await mintLiveSession();const preApplyId=(await snapshot()).id;await page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/}).click();await page.getByRole('button',{name:'Apply to source',exact:true}).click();await expect.poll(async()=>{const h=await fetch(origin+'/review/workflows?history=1',{headers:{'x-rtl-companion-session':liveSession!}}).then(x=>x.json()) as {workflows:{id:string;state:string}[]};return h.workflows.find(x=>x.id===preApplyId)?.state;}).toBe('Applied');
    w=await snapshot();expect(w.receipts).toHaveLength(2);const appliedId=w.id;
    for(const f of w.files)if(![invoice,tokens].includes(f.path))expect(readFileSync(join(root,f.path),'utf8')).toBe(f.before);
    // Receipts and final state survive service restart and dashboard reload before rollback.
    process.kill(env.supervisorPid,'SIGUSR1');await expect.poll(async()=>request.get(origin+'/health').then(r=>r.ok()).catch(()=>false)).toBe(false);process.kill(env.supervisorPid,'SIGUSR2');await expect.poll(async()=>request.get(origin+'/health',{timeout:1000}).then(r=>r.ok()).catch(()=>false),{timeout:15_000}).toBe(true);
    await mintLiveSession();
    await page.reload({waitUntil:'domcontentloaded'});
    // Wait until the reloaded view has settled (restore finished), then dismiss the Apply result ("Changes applied") if it is open, so the entry controls are reachable.
    await expect(page.locator('.workflow-summary')).not.toContainText('Loading',{timeout:60_000});
    const backToReviewAfterReload=page.getByRole('button',{name:'Back to review',exact:true});if(await backToReviewAfterReload.count())await backToReviewAfterReload.click();
    await enterReview(page,mode);
    // Product contract: after Apply and the automatic rescan, reload shows the latest fresh review, never the applied review as current.
    // The applied transaction stays in history, and rollback for it is reached from the overflow menu below.
    await expect(page.locator('.workflow-summary')).toContainText('0 accepted',{timeout:30_000});
    await expect(page.locator('.session-identity')).not.toContainText('Historical operation');
    { const historyRes = await fetch(origin+'/review/workflows?history=1',{headers:{'x-rtl-companion-session':liveSession!}}); if (!historyRes.ok) throw new Error('HISTORY_READ '+historyRes.status+' '+(await historyRes.text()).slice(0,200)); const history = await Promise.resolve(historyRes.json()) as { workflows: { id: string; state: string; receipts?: unknown[] }[] }; const retained = history.workflows.find(x => x.id === appliedId); expect(retained, 'applied review retained in history').toBeTruthy(); expect(retained!.state).toBe('Applied'); expect(retained!.receipts?.length ?? 0).toBeGreaterThan(0); }

    for(const r of w.receipts){expect(sha(readFileSync(join(root,r.path),'utf8'))).toBe(r.appliedSha256);expect(sha(readFileSync(r.backupPath,'utf8'))).toBe(r.originalSha256)}
    expect(readFileSync(join(root,invoice),'utf8')).toContain('className="review-extra-id">{i.id}</span>');expect(readFileSync(join(root,tokens),'utf8')).toContain('className="token-two">{item.id}</span>');
    const applied=readFileSync(join(root,invoice),'utf8');writeFileSync(join(root,invoice),applied+'\n// later edit\n');
    // A later user edit changes the original source. Product contract: the active review is the current source's review, and the applied
    // transaction is no longer listed for it. The UI offers no rollback, the server refuses one, and no byte changes.
    if(mode==='one-by-one'){
      // History follows the current source, but the page lists it from its last refresh. Either the later edit was already adopted (no applied review is
      // listed, so there is no rollback to click) or the list is still the earlier one (the applied review is listed and its rollback is offered).
      // In both cases the server refuses the rollback and no byte changes; in the second the refusal is exercised through the UI click.
      await page.getByRole('button',{name:'Session details',exact:true}).click();
      await page.getByRole('dialog').getByRole('button',{name:'History',exact:true}).click();
      const noPrevious=page.getByRole('dialog').getByText('No previous review.'),rollbackOffered=page.getByRole('dialog').getByRole('button',{name:'Rollback applied changes',exact:true});
      await expect(noPrevious.or(rollbackOffered).first()).toBeVisible({timeout:30_000});
      if(await rollbackOffered.count()){await rollbackOffered.click();await page.waitForTimeout(2000)}
      await page.keyboard.press('Escape');
      await expect.poll(async()=>(await fetch(origin+'/review/workflows?history=1',{headers:{'x-rtl-companion-session':liveSession!}}).then(x=>x.json()) as {workflows:{id:string;state:string}[]}).workflows.find(x=>x.id===appliedId)?.state).toBe('Applied');
      expect(readFileSync(join(root,invoice),'utf8')).toContain('later edit');
    }
    // The server refuses the same rollback on the applied review's receipts, with the conflict code, and changes no byte.
    const conflictRes = await fetch(origin+'/review/workflows/'+appliedId+'/rollback',{method:'POST',headers:{'content-type':'application/json','x-rtl-companion-session':liveSession!,origin:'http://127.0.0.1:4320'},body:JSON.stringify({confirmation:'ROLLBACK_CONFIRMED'})});
    const conflictBody = await conflictRes.json() as { error?: string };
    expect(conflictRes.status).toBeGreaterThanOrEqual(400);expect(String(conflictBody.error ?? '')).toContain('ROLLBACK_CONFLICT');
    expect(readFileSync(join(root,invoice),'utf8')).toContain('later edit');
    const unrelated=report.files.find((p:string)=>p.endsWith('.tsx')&&![invoice,tokens].includes(p));const unrelatedBefore=readFileSync(join(root,unrelated),'utf8');writeFileSync(join(root,unrelated),unrelatedBefore+'\n// unrelated user edit\n');
    writeFileSync(join(root,invoice),applied);
    // The identity block clears on a fresh load of the restored source; the rollback then targets the applied review.
    await page.reload({waitUntil:'domcontentloaded'});
    // The reload shows the fresh review entry for both modes (the applied transaction is history). Starting the mode's review exposes the review controls, whose overflow menu offers rollback from history.
    await enterReview(page,mode);
    await page.locator('.session-overflow > button').click();
    await page.getByRole('menuitem',{name:'Rollback applied changes',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('Rolled Back');
    expect(readFileSync(join(root,unrelated),'utf8')).toContain('unrelated user edit');writeFileSync(join(root,unrelated),unrelatedBefore);
    for(const p of [invoice,tokens])expect(readFileSync(join(root,p),'utf8')).toBe(before[p]);
    expect(errors).toEqual([]);
    writeFileSync(info.outputPath('acceptance.json'),JSON.stringify({mode,workflow:w,network,errors,originalHashes:Object.fromEntries(Object.entries(before).map(([p,t])=>[p,sha(t)])),restoredHashes:Object.fromEntries([invoice,tokens].map(p=>[p,sha(readFileSync(join(root,p),'utf8'))]))},null,2));
  }finally{await new Promise<void>(resolve=>blocker.close(()=>resolve()))}
});

test('unavailable runtime and failed configured checks stay distinct and block final source application',async({page,request},info)=>{
  test.setTimeout(240_000);
  const root=info.config.metadata.portableFixtureRoot as string;
  if(!root?.includes('rtl-analyzer-e2e-'))throw Error('DISPOSABLE_TARGET_REQUIRED');
  const env=JSON.parse(readFileSync(process.env.RTL_MANUAL_ENVIRONMENT!,'utf8'));
  const report=JSON.parse(readFileSync(join(env.dashboard,'rtl-report.json'),'utf8'));
  const f=report.findings.find((f:any)=>f.path===invoice&&f.original==='{i.id}');
  const original=readFileSync(join(root,invoice),'utf8');
  const pkgPath=join(root,'package.json'),pkg=readFileSync(pkgPath,'utf8');
  const servers:ReturnType<typeof createServer>[]=[];
  const open=async()=>{await page.goto('?finding='+encodeURIComponent(f.id),{waitUntil:'domcontentloaded'});
    // After the report is regenerated for a changed project, the companion needs a moment to adopt the new source identity; until then the
    // page says SOURCE UNVERIFIED and starts no preview. Reload until the source is verified (bounded), as a user would.
    for(let attempt=0;attempt<30&&await page.getByText('SOURCE UNVERIFIED').count()>0;attempt++){await page.waitForTimeout(2000);await page.reload({waitUntil:'domcontentloaded'})}
    await enterReview(page);await page.locator('.session-overflow > button').click();await page.getByRole('menuitem',{name:'Start new review',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('0 accepted');await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-preparation-state','ready',{timeout:90_000});await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-state','ready',{timeout:60_000});await page.getByRole('button',{name:'Approve fix',exact:true}).click();await page.getByRole('dialog',{name:'Proposed change approved'}).getByRole('button',{name:'Stay on this finding',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('1 accepted')};
  try{
    await open();
    await page.route('**/review/workflows/*/prepare-preview',route=>route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'PORT_POOL_TEST_HOLD'})}));
    process.kill(env.supervisorPid,'SIGUSR1');await expect.poll(()=>request.get(origin+'/health',{timeout:500}).then(r=>r.ok()).catch(()=>false)).toBe(false);process.kill(env.supervisorPid,'SIGUSR2');await expect.poll(()=>request.get(origin+'/health',{timeout:1000}).then(r=>r.ok()).catch(()=>false),{timeout:15000}).toBe(true);
    // Occupy the bounded pool with disposable unrelated owners; don't terminate existing owners.
    for(let port=4202;port<=4212;port++){const server=createServer((_q,r)=>r.end('occupied'));const opened=await new Promise<boolean>(resolve=>{server.once('error',()=>resolve(false));server.listen(port,'127.0.0.1',()=>resolve(true))});if(opened)servers.push(server)}
    // Product contract: a validation the server could not run (the bounded candidate port pool is exhausted) is not recorded. It is reported as
    // "did not pass" with VALIDATION_NOT_RECORDED (or, when the server did get to record it, CANDIDATE_PORT_POOL_EXHAUSTED as Unavailable); either way
    // the original source is untouched and Apply stays unavailable.
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();await expect(page.getByRole('heading',{name:'Validation did not pass'})).toBeVisible({timeout:180_000});await expect(page.getByRole('dialog')).toContainText(/VALIDATION_NOT_RECORDED|CANDIDATE_PORT_POOL_EXHAUSTED/);await page.getByRole('button',{name:'Back to review',exact:true}).click();await expect(page.locator('.workflow-validation')).toContainText(/Validation: (Not run|Unavailable)/);expect(readFileSync(join(root,invoice),'utf8')).toBe(original);await expect(page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/})).toHaveCount(0);
    await page.screenshot({path:info.outputPath('unavailable-check.png'),fullPage:true});
    await page.unroute('**/review/workflows/*/prepare-preview');
    await Promise.all(servers.splice(0).map(s=>new Promise<void>(resolve=>s.close(()=>resolve()))));
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();// The disposable fixture removes its test script (no test files), so 'test' is Not configured. Product contract: Passed requires every configured project check to run; the honest status is Limited validation, which still allows Apply.
    await expect(page.locator('.workflow-validation')).toContainText('Limited validation',{timeout:180_000});
    await page.getByRole('dialog').getByRole('button',{name:'Back to review',exact:true}).click();
    // Apply is confirmed in the Apply dialog; the applied result offers the confirmed rollback (accepted by the page dialog handler).
    page.on('dialog',d=>d.accept());await page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/}).click();await page.getByRole('button',{name:'Apply to source',exact:true}).click();await expect(page.getByRole('heading',{name:'Changes applied'})).toBeVisible({timeout:180_000});await page.getByRole('button',{name:'Rollback applied changes'}).first().click();await expect(page.locator('.source-context-status')).toContainText('Automatic rescan complete',{timeout:120_000});
    const failedPackage=JSON.parse(pkg);failedPackage.scripts.test='node --eval "process.exit(7)"';writeFileSync(pkgPath,JSON.stringify(failedPackage));regenerateReport(root,env.dashboard);
    await open();await page.getByRole('button',{name:'Validate changes',exact:true}).click();await expect(page.locator('.workflow-validation')).toContainText('Validation: Failed',{timeout:180_000});await page.getByRole('dialog').getByRole('button',{name:'Back to review',exact:true}).click();await page.getByRole('button',{name:'Session details',exact:true}).click();await page.getByRole('tab',{name:'Validation',exact:true}).click();await expect(page.getByRole('dialog',{name:'Session details'}).locator('.validation-check[data-status=Failed]').filter({has:page.getByText('test',{exact:true})})).toBeVisible();await page.keyboard.press('Escape');await expect(page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/})).toHaveCount(0);expect(readFileSync(join(root,invoice),'utf8')).toBe(original);
    await page.screenshot({path:info.outputPath('failed-check.png'),fullPage:true});
    const failedReport=JSON.parse(readFileSync(join(env.dashboard,'rtl-report.json'),'utf8'));const snapshot=await request.get(origin+'/review/workflows?'+new URLSearchParams({inputDigest:failedReport.inputDigest,policyDigest:failedReport.policyDigest,mode:'one-by-one'})).then(r=>r.json());writeFileSync(info.outputPath('failed-validation.json'),JSON.stringify(snapshot,null,2));
  }finally{writeFileSync(pkgPath,pkg);regenerateReport(root,env.dashboard);await Promise.all(servers.map(s=>new Promise<void>(resolve=>s.close(()=>resolve()))))}
});

test('workflow endpoints protect origin, report identity, scope and final-apply authorization',async({request},info)=>{
  const env=JSON.parse(readFileSync(process.env.RTL_MANUAL_ENVIRONMENT!,'utf8')),report=JSON.parse(readFileSync(join(env.dashboard,'rtl-report.json'),'utf8'));
  const root=info.config.metadata.portableFixtureRoot as string;if(!root.includes('rtl-analyzer-e2e-'))throw Error('DISPOSABLE_TARGET_REQUIRED');
  const before=readFileSync(join(root,invoice),'utf8');
  const input={inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode:'apply-first',scope:[]};
  expect((await request.post(origin+'/review/workflows',{data:input})).status()).toBe(403);
  const headers={Origin:'http://127.0.0.1:4320'};
  expect((await request.post(origin+'/review/workflows',{headers,data:{...input,scope:['../escape']}}).then(r=>r.json())).error).toBe('WORKFLOW_SCOPE_MISMATCH');
  expect((await request.post(origin+'/review/workflows',{headers,data:{...input,inputDigest:'wrong'}}).then(r=>r.json())).error).toBe('DASHBOARD_SOURCE_IDENTITY_MISMATCH');
  const latest=await request.get(origin+'/review/workflows?'+new URLSearchParams({inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode:'one-by-one'})).then(r=>r.json());
  expect((await request.post(origin+'/review/workflows/'+latest.workflow.id+'/apply',{headers,data:{confirmation:'APPLY_CONFIRMED'}}).then(r=>r.json())).error).toBe('VALIDATED_ACCEPTED_CANDIDATE_REQUIRED');
  expect((await request.get(origin+'/review/workflows/'+latest.workflow.id+'/preview?findingId=unrelated&mode=ltr').then(r=>r.json())).error).toBe('LIVE_PREVIEW_MAPPING_UNAVAILABLE');
  expect(readFileSync(join(root,invoice),'utf8')).toBe(before);
});

test('partial original-source write remains recoverable through scoped UI rollback',async({page,request},info)=>{
  test.setTimeout(180_000);
  const root=info.config.metadata.portableFixtureRoot as string;if(!root?.includes('rtl-analyzer-e2e-'))throw Error('DISPOSABLE_TARGET_REQUIRED');
  const env=JSON.parse(readFileSync(process.env.RTL_MANUAL_ENVIRONMENT!,'utf8')),report=JSON.parse(readFileSync(join(env.dashboard,'rtl-report.json'),'utf8'));
  const first=report.findings.find((f:any)=>f.path===invoice&&f.original==='{i.id}'),second=report.findings.find((f:any)=>f.path===tokens&&f.original==='{item.id}');
  const before=readFileSync(join(root,invoice),'utf8'),secondBefore=readFileSync(join(root,second.path),'utf8'),directory=dirname(join(root,second.path)),mode=statSync(directory).mode&0o777;
  try{
    await page.goto('?finding='+encodeURIComponent(first.id),{waitUntil:'domcontentloaded'});
    // This journey follows the others, so an apply-first review may already exist for this source: choosing Prepare all then resumes it and shows no
    // batch overview. A new review does show it, and its diff is opened as enterReview does.
    await expect(page.locator('.workflow-screen:visible,.workflow-summary:visible').first()).toBeVisible();await page.getByRole('button',{name:'Prepare all & review',exact:true}).click();
    await page.locator('.batch-review').waitFor({state:'visible',timeout:30_000}).catch(()=>{});if(await page.locator('.batch-review').count())await page.locator('.batch-review').getByRole('button',{name:'View diff',exact:true}).first().click();
    await expect(page.locator('.session-identity')).toHaveAttribute('title','Prepare all, then review');await page.locator('.session-overflow > button').click();await page.getByRole('menuitem',{name:'Start new review',exact:true}).click();
    await expect(page.getByRole('button',{name:'Approve fix',exact:true})).toBeEnabled();await page.getByRole('button',{name:'Approve fix',exact:true}).click();await page.getByRole('dialog',{name:'Proposed change approved'}).getByRole('button',{name:'Stay on this finding',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('1 accepted');
    await page.locator('button.file').filter({hasText:'ReviewTokens.tsx'}).click();
    await page.locator('button.finding').filter({hasText:second.path+':'+second.range.start.line+':'+second.range.start.column}).click();await page.getByRole('button',{name:'Approve fix',exact:true}).click();await page.getByRole('dialog',{name:'Proposed change approved'}).getByRole('button',{name:'Stay on this finding',exact:true}).click();await expect(page.locator('.workflow-summary')).toContainText('2 accepted');
    await page.getByRole('button',{name:'Validate changes',exact:true}).click();await expect(page.locator('.workflow-validation')).toContainText('Limited validation',{timeout:120_000});await page.getByRole('dialog').getByRole('button',{name:'Back to review',exact:true}).click();
    chmodSync(directory,0o500);page.on('dialog',d=>d.accept());await page.getByRole('button',{name:/^Apply \d+ accepted changes? to source$/}).click();await page.getByRole('button',{name:'Apply to source',exact:true}).click();await expect(page.getByRole('dialog').getByText('EACCES')).toBeVisible();await page.getByRole('button',{name:'Back to review',exact:true}).click();await expect(page.locator('.decision-card .source-context-status')).toContainText('Source apply incomplete');
    expect(readFileSync(join(root,invoice),'utf8')).not.toBe(before);expect(readFileSync(join(root,second.path),'utf8')).toBe(secondBefore);
    await page.screenshot({path:info.outputPath('partial-apply.png'),fullPage:true});
    chmodSync(directory,mode);
    process.kill(env.supervisorPid,'SIGUSR1');await expect.poll(async()=>request.get(origin+'/health').then(r=>r.ok()).catch(()=>false)).toBe(false);process.kill(env.supervisorPid,'SIGUSR2');await expect.poll(async()=>request.get(origin+'/health',{timeout:1000}).then(r=>r.ok()).catch(()=>false),{timeout:15_000}).toBe(true);await page.reload({waitUntil:'domcontentloaded'});
    // After the restart the interrupted review is recovered (state Applying); its entry resumes it and shows no batch overview.
    await expect(page.locator('.workflow-screen:visible,.workflow-summary:visible').first()).toBeVisible();
    if(await page.locator('.workflow-screen').count()){const resume=page.getByRole('button',{name:'Resume existing review',exact:true});await (await resume.count()?resume:page.getByRole('button',{name:'Prepare all & review',exact:true})).click()}
    await expect(page.locator('.workflow-summary')).toContainText('Applying');
    await page.locator('.session-overflow > button').click();await expect(page.getByRole('menuitem',{name:'Rollback applied changes',exact:true})).toBeEnabled();await page.getByRole('menuitem',{name:'Rollback applied changes',exact:true}).click();await expect(page.locator('.source-context-status')).toContainText('Automatic rescan complete');
    expect(readFileSync(join(root,invoice),'utf8')).toBe(before);expect(readFileSync(join(root,second.path),'utf8')).toBe(secondBefore);
    const w=await request.get(origin+'/review/workflows?'+new URLSearchParams({inputDigest:report.inputDigest,policyDigest:report.policyDigest,mode:'apply-first'})).then(r=>r.json());writeFileSync(info.outputPath('partial-recovery.json'),JSON.stringify(w,null,2));
  }finally{chmodSync(directory,mode)}
});
