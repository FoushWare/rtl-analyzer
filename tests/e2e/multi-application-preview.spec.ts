import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { startOwnedCompanion, stopOwnedCompanion } from './owned-companion';

// Multi-application Live Preview, end to end in a real browser, on a disposable copy of examples/atlas-nx with no
// rtl-preview.config.json. invoicing (4200) and procurement (4201) are selected together, approved as one plan, started
// together and then reviewed, applied and rolled back in one dashboard session. The steps share the session, so they run
// in order. Nothing is mocked: the product starts the companion and both dev servers.
//
// The change under review is `.brand-mark` in libs/design-system/src/styles.css, a stylesheet both applications load.
const dashboard = 'http://127.0.0.1:4320/rtl-report-dashboard.html';
const companion = 'http://127.0.0.1:4318';
const sharedSource = 'libs/design-system/src/styles.css';
const findingId = 'RTL.CSS.PHYSICAL:ecf95e3ab5ee9d97e51b7b4d';
const apps = [
  { name: 'invoicing', port: 4200, path: '/invoices', candidatePort: 4202, route: '/invoices' },
  { name: 'procurement', port: 4201, path: '/', candidatePort: 4203, route: '/' },
] as const;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const listening = (port: number) => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);

test.describe.configure({ mode: 'serial' });

let page: Page;
let browserHandle: Browser;
let project = '';
let workspace = '';
let originalSha256 = '';
const dialogs: string[] = [];
let candidateRoots: string[] = [];
// A directory next to the candidate workspaces (same parent, same prefix) that the product does not own: it must survive.
let sentinel = '';

const row = (name: string) => page.locator('.rtl-guided-row').filter({ has: page.locator('strong', { hasText: name }) }).first();
const openApps = async () => {
  const panel = page.locator('#rtl-preview-apps');
  await expect(panel).toBeVisible();
  if (!(await panel.evaluate(node => (node as HTMLDetailsElement).open))) await panel.locator('summary').click();
  await expect(panel).toHaveJSProperty('open', true);
};
const appItem = (name: string) => page.locator(`#rtl-preview-apps li[data-application="${name}"]`);
const sharedFile = () => join(project, sharedSource);
const secret = () => page.evaluate(() => (window as unknown as { __RTL_PREVIEW_SESSION__: { secret: string } }).__RTL_PREVIEW_SESSION__.secret);

async function companionHeaders(): Promise<Record<string, string>> {
  const token = (await (await page.request.get('http://127.0.0.1:4320/preview/companion-session')).json() as { token: string }).token;
  return { origin: 'http://127.0.0.1:4320', 'x-rtl-companion-session': token, 'content-type': 'application/json' };
}

async function configure(name: string, port: number, path: string, selector = '.toolbar'): Promise<void> {
  const r = row(name);
  await r.locator('input[id^="rtl-guided-app-"]').check();
  await r.locator('details.rtl-guided-advanced summary').click();
  await r.locator('input[id^="rtl-guided-url-"]').fill(`http://127.0.0.1:${port}${path}`);
  await r.locator('input[id^="rtl-guided-selector-"]').fill(selector);
  await r.locator('input[id^="rtl-guided-lang-"]').fill('lang');
  await r.locator('input[id^="rtl-guided-ltrval-"]').fill('en');
  await r.locator('input[id^="rtl-guided-rtlval-"]').fill('ar');
  await r.locator('.rtl-guided-extra').first().fill('demo=unmigrated-rtl');
  await r.getByRole('button', { name: 'Use these settings' }).click();
  await expect(r.getByText('Manual settings saved. Not verified by Auto Detect.')).toBeVisible();
  await r.locator('details.rtl-guided-advanced summary').click();
}

test.beforeAll(async ({ browser }, testInfo) => {
  workspace = String(testInfo.config.metadata?.multiWorkspace ?? '');
  if (!workspace) throw new Error('MULTI_FIXTURE_UNAVAILABLE');
  project = join(workspace, 'project');
  originalSha256 = digest(readFileSync(join(project, sharedSource), 'utf8'));
  sentinel = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-review-sentinel-'));
  mkdirSync(join(sentinel, 'keep'));
  writeFileSync(join(sentinel, 'keep', 'file.txt'), 'unrelated');
  browserHandle = browser;
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept(); });
});

test.afterAll(async () => { await page?.close(); if (sentinel) rmSync(sentinel, { recursive: true, force: true }); });

test('both applications are selected together, one approval covers the exact set, and a changed plan needs a new approval', async () => {
  expect(existsSync(join(project, 'rtl-preview.config.json'))).toBe(false);
  await page.goto(dashboard);
  await expect(page.locator('.rtl-guided-row')).toHaveCount(2, { timeout: 60_000 });
  // One application selected: Start is available. Two selected but not configured: the primary action is still Auto Detect.
  for (const app of apps) await configure(app.name, app.port, app.path);
  const primary = page.locator('.rtl-guided-footer-bar .rtl-preview-primary');
  await expect(primary).toHaveText('Start selected previews');
  await expect(primary).toBeEnabled();
  await expect(page.locator('.rtl-guided-footer-bar')).not.toContainText('not verified yet');
  await primary.click();

  // The plan shows both applications; nothing runs before approval.
  const plan = page.locator('.rtl-guided-plan');
  await expect(plan.getByRole('heading', { name: 'Approve the preview plan' })).toBeVisible();
  for (const app of apps) {
    await expect(plan).toContainText(`npm run dev:${app.name} -- --host 127.0.0.1 --port ${app.port} --strictPort`);
    expect(await listening(app.port)).toBe(false);
  }
  await expect(plan).toContainText('2 start together');
  await expect(plan).toContainText('no rtl-preview.config.json is written');

  // The selection changes after the plan was shown: the old approval no longer matches and nothing starts.
  const changed = await page.evaluate(async ({ session }) => {
    const body = { applications: [
      { application: 'invoicing', ltrRoute: '/invoices?demo=unmigrated-rtl&lang=en', rtlRoute: '/invoices?demo=unmigrated-rtl&lang=ar', readySelector: 'body' },
      { application: 'procurement', ltrRoute: '/?demo=unmigrated-rtl&lang=en', rtlRoute: '/?demo=unmigrated-rtl&lang=ar', readySelector: '.toolbar' },
    ] };
    const response = await fetch('/guided/setup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rtl-session': session }, body: JSON.stringify(body) });
    return response.status;
  }, { session: await secret() });
  expect(changed).toBe(200);
  await plan.getByRole('button', { name: 'Approve and start previews' }).click();
  await expect(plan).toContainText('The plan changed since you reviewed it');
  for (const app of apps) expect(await listening(app.port)).toBe(false);
  await expect(plan).toContainText('body');
});

test('the approved set starts both applications at the same time and reports each one', async () => {
  const plan = page.locator('.rtl-guided-plan');
  await plan.getByRole('button', { name: 'Approve and start previews' }).click();
  await expect(page.locator('#rtl-preview-bar')).toContainText('2 of 2 applications running', { timeout: 180_000 });
  await openApps();
  for (const app of apps) {
    const item = appItem(app.name);
    await expect(item).toBeVisible();
    await expect(item).toContainText('Running');
    await expect(item.getByRole('link', { name: `http://127.0.0.1:${app.port}` })).toBeVisible();
    expect(await listening(app.port)).toBe(true);
  }
  // Both answer at the same moment, each with its own application.
  const [a, b] = await Promise.all(apps.map(app => fetch(`http://127.0.0.1:${app.port}${app.route}?demo=unmigrated-rtl&lang=ar`).then(r => r.text())));
  expect(a).not.toBe(b);
  expect(existsSync(join(project, 'rtl-preview.config.json'))).toBe(false);
  expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);
});

test('each application has its own isolated candidate, in LTR and RTL, and the original is never written', async () => {
  await page.goto(`${dashboard}?finding=${encodeURIComponent(findingId)}`);
  await expect(page.locator('#rtl-preview-bar')).toContainText('2 of 2 applications running', { timeout: 60_000 });
  // The status bar is a real, clickable control on the review entry screen; the header names both applications.
  await expect(page.getByRole('button', { name: 'End Review' })).toBeVisible();
  await expect(page.getByText('2 applications · invoicing, procurement')).toBeVisible();
  await page.getByRole('button', { name: 'Start manual review' }).click();
  const select = page.locator('.component-toolbar select');
  const identities: Array<{ application: string; role: string; sessionId: string; projectRoot: string }> = [];
  for (const app of apps) {
    await select.selectOption(`${app.name}:page`);
    await expect(page.locator('.component-before .embedded-state')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
    await expect(page.locator('.component-after .embedded-state')).toHaveAttribute('data-state', 'ready', { timeout: 120_000 });
    await expect(page.locator('iframe[title^="Before:"]').first()).toHaveAttribute('src', new RegExp(`^http://127\\.0\\.0\\.1:${app.port}${app.route}`));
    await expect(page.locator('iframe[title^="After:"]').first()).toHaveAttribute('src', new RegExp(`^http://127\\.0\\.0\\.1:${app.candidatePort}${app.route}`));
    // LTR and RTL: the candidate frame switches direction with the toolbar.
    await page.locator('.component-toolbar').getByRole('button', { name: 'RTL', exact: true }).click();
    await expect(page.frameLocator('iframe[title^="After:"]').first().locator('html')).toHaveAttribute('dir', 'rtl', { timeout: 60_000 });
    await page.locator('.component-toolbar').getByRole('button', { name: 'LTR', exact: true }).click();
    await expect(page.frameLocator('iframe[title^="After:"]').first().locator('html')).toHaveAttribute('dir', 'ltr', { timeout: 60_000 });
    identities.push(await (await fetch(`http://127.0.0.1:${app.candidatePort}/__rtl_preview_identity`)).json() as typeof identities[number]);
  }
  // Candidate identity: one candidate per application, same review session, and a workspace that is not the original project.
  expect(identities.map(identity => identity.application)).toEqual(['invoicing', 'procurement']);
  expect(identities.every(identity => identity.role === 'candidate')).toBe(true);
  expect(new Set(identities.map(identity => identity.sessionId)).size).toBe(1);
  for (const identity of identities) expect(identity.projectRoot).not.toBe(project);
  candidateRoots = [...new Set(identities.map(identity => identity.projectRoot))];
  expect(candidateRoots.every(root => existsSync(join(root, sharedSource)))).toBe(true);
  expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);
});

test('a shared-library change is applied only after every affected application is acknowledged, enforced by the server', async () => {
  await page.getByRole('button', { name: 'Approve proposed change' }).click();
  await expect(page.getByRole('heading', { name: 'Proposed change approved' })).toBeVisible();
  await page.getByRole('button', { name: 'Stay on this finding' }).click();
  await page.getByRole('button', { name: 'Validate changes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Validation passed' })).toBeVisible({ timeout: 180_000 });
  expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);

  // Isolation: after the change is accepted, each candidate application serves the logical property, while each running
  // original still serves the physical one. The accepted edit reached the candidates and never the originals.
  const probe = await browserHandle.newPage();
  try {
    const brandRule = async (port: number, route: string) => {
      await probe.goto(`http://127.0.0.1:${port}${route}?demo=unmigrated-rtl&lang=ar`, { waitUntil: 'domcontentloaded' });
      return probe.evaluate(() => [...document.styleSheets].flatMap(sheet => { try { return [...sheet.cssRules]; } catch { return []; } })
        .filter(rule => (rule as CSSStyleRule).selectorText === '.brand-mark').map(rule => rule.cssText).join('\n'));
    };
    for (const app of apps) {
      await expect.poll(() => brandRule(app.candidatePort, app.route), { timeout: 60_000 }).toContain('margin-inline-end: 10px');
      expect(await brandRule(app.candidatePort, app.route)).not.toContain('margin-right');
      const original = await brandRule(app.port, app.route);
      expect(original).toContain('margin-right: 10px');
      expect(original).not.toContain('margin-inline-end');
    }
  } finally { await probe.close(); }

  // The server refuses without the acknowledgement, whatever the page does.
  const headers = await companionHeaders();
  const list = await (await page.request.get(`${companion}/review/workflows?history=1`, { headers })).json() as { workflows: Array<{ id: string; state: string; sharedImpact?: { kind: string; applications: string[]; sharedPaths: string[] } }> };
  const workflow = list.workflows.find(w => w.state === 'Reviewing');
  expect(workflow?.id).toBeTruthy();
  expect(workflow?.sharedImpact).toMatchObject({ kind: 'shared', applications: ['invoicing', 'procurement'], sharedPaths: [sharedSource] });
  const attempt = async (acknowledgedApplications?: string[]) => {
    const response = await page.request.post(`${companion}/review/workflows/${workflow!.id}/apply`, { headers, data: { confirmation: 'APPLY_CONFIRMED', ...(acknowledgedApplications ? { acknowledgedApplications } : {}) } });
    return { status: response.status(), body: await response.json() as { error?: string } };
  };
  for (const acknowledged of [undefined, [], ['invoicing'], ['procurement'], ['invoicing', 'unknown-app']]) {
    const refused = await attempt(acknowledged);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('SHARED_IMPACT_NOT_ACKNOWLEDGED');
    expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);
  }
  // Complete applications but a missing or foreign configuration digest: the acknowledgement is stale and refused.
  const configDigest = (list.workflows.find(w => w.id === workflow!.id) as unknown as { previewConfigDigest: string }).previewConfigDigest;
  expect(configDigest).toMatch(/^[0-9a-f]{64}$/);
  for (const bad of [undefined, 'f'.repeat(64), 'stale']) {
    const response = await page.request.post(`${companion}/review/workflows/${workflow!.id}/apply`, { headers, data: { confirmation: 'APPLY_CONFIRMED', acknowledgedApplications: ['invoicing', 'procurement'], ...(bad ? { acknowledgedConfigDigest: bad } : {}) } });
    expect(response.status()).toBe(409);
    expect(((await response.json()) as { error: string }).error).toContain('SHARED_IMPACT_ACK_STALE');
    expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);
  }
  const auditPath = join(workspace, 'state', 'apply-audit-v1.json');
  const auditTypes = () => (existsSync(auditPath) ? JSON.parse(readFileSync(auditPath, 'utf8')) as Array<{ type: string; path: string }> : []).filter(event => event.path === sharedSource).map(event => event.type);
  expect(auditTypes()).not.toContain('APPLIED');

  // In the page: Apply is disabled until each application is acknowledged.
  await page.getByRole('button', { name: /^Apply 1 change/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Application impact' })).toBeVisible();
  await expect(dialog).toContainText(sharedSource);
  const applyButton = dialog.getByRole('button', { name: 'Apply to source' });
  await expect(applyButton).toBeDisabled();
  await dialog.getByLabel('I acknowledge the impact on invoicing').check();
  await expect(applyButton).toBeDisabled();
  await dialog.getByLabel('I acknowledge the impact on procurement').check();
  await expect(applyButton).toBeEnabled();
  await applyButton.click();
  await expect(page.getByRole('heading', { name: 'Changes applied' })).toBeVisible({ timeout: 180_000 });

  const appliedSha256 = digest(readFileSync(sharedFile(), 'utf8'));
  expect(appliedSha256).not.toBe(originalSha256);
  // The candidates are released and their workspaces removed; only those, never an unrelated sibling directory.
  for (const root of candidateRoots) expect(existsSync(root)).toBe(false);
  for (const app of apps) expect(await listening(app.candidatePort)).toBe(false);
  expect(existsSync(join(sentinel, 'keep', 'file.txt'))).toBe(true);
  expect(auditTypes()).toContain('APPLIED');
  const applied = await (await page.request.get(`${companion}/review/workflows?history=1`, { headers: await companionHeaders() })).json() as { workflows: Array<{ id: string; state: string; sharedImpactAck?: { applications: string[] } }> };
  expect(applied.workflows.find(w => w.id === workflow!.id)?.sharedImpactAck?.applications).toEqual(['invoicing', 'procurement']);

  // Durable and bound: the workflow store on disk holds the acknowledgement with the approved configuration digest and the
  // shared files, and every audit record of this Apply carries the workflow id, which links it to that acknowledgement.
  const stored = JSON.parse(readFileSync(join(workspace, 'state', 'backups', 'review-workflows-v1.json'), 'utf8')) as { workflows?: Array<{ id: string; previewConfigDigest: string; sharedImpactAck?: { applications: string[]; previewConfigDigest: string; paths: string[]; at: string } }> } | Array<{ id: string; previewConfigDigest: string; sharedImpactAck?: { applications: string[]; previewConfigDigest: string; paths: string[]; at: string } }>;
  const records = Array.isArray(stored) ? stored : stored.workflows ?? [];
  const record = records.find(item => item.id === workflow!.id);
  expect(record?.sharedImpactAck).toMatchObject({ applications: ['invoicing', 'procurement'], previewConfigDigest: configDigest, paths: [sharedSource] });
  expect(record?.previewConfigDigest).toBe(configDigest);
  const trace = (JSON.parse(readFileSync(auditPath, 'utf8')) as Array<{ auditId: string; type: string; path: string }>).filter(event => event.auditId.startsWith(`${workflow!.id}:`));
  expect(trace.map(event => event.type)).toEqual(expect.arrayContaining(['APPLY_PREPARED', 'APPLIED']));
  expect(trace.every(event => event.path === sharedSource)).toBe(true);

  // Persistence across a companion start: a new companion process reads a copy of the persisted state (its own port, the same
  // project) and reports the same acknowledgement, bound to the same configuration digest. The running companion is untouched.
  const restartedState = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-ack-restart-'));
  cpSync(join(workspace, 'state'), restartedState, { recursive: true });
  const restartPort = 4330;
  const second = startOwnedCompanion({
    ...process.env,
    RTL_PREVIEW_PORT: String(restartPort),
    RTL_PROJECT_ROOT: project,
    RTL_REVIEW_STORE_PATH: join(restartedState, 'review-records-v1.json'),
    RTL_EVIDENCE_STORE_PATH: join(restartedState, 'review-evidence-v1.json'),
    RTL_MANUAL_CHANGE_STORE_PATH: join(restartedState, 'manual-changes-v1.json'),
    RTL_SCAN_MANIFEST_STORE_PATH: join(restartedState, 'scan-manifests-v1.json'),
    RTL_AUDIT_STORE_PATH: join(restartedState, 'apply-audit-v1.json'),
    RTL_APPLY_BACKUP_ROOT: join(restartedState, 'backups'),
  }, process.cwd());
  try {
    const bootstrapFile = join(tmpdir(), `rtl-analyzer-auth-${userInfo().uid}`, `companion-${restartPort}.json`);
    await expect.poll(() => fetch(`http://127.0.0.1:${restartPort}/health`).then(r => r.ok, () => false), { timeout: 60_000 }).toBe(true);
    const bootstrap = (JSON.parse(readFileSync(bootstrapFile, 'utf8')) as { bootstrap: string }).bootstrap;
    const reloaded = await (await fetch(`http://127.0.0.1:${restartPort}/review/workflows?history=1`, { headers: { 'x-rtl-companion-bootstrap': bootstrap } })).json() as { workflows: Array<{ id: string; state: string; previewConfigDigest: string; sharedImpactAck?: { applications: string[]; previewConfigDigest: string; paths: string[] } }> };
    const again = reloaded.workflows.find(item => item.id === workflow!.id);
    expect(again?.sharedImpactAck).toMatchObject({ applications: ['invoicing', 'procurement'], previewConfigDigest: configDigest, paths: [sharedSource] });
    expect(again?.previewConfigDigest).toBe(configDigest);
  } finally {
    await stopOwnedCompanion(second);
    rmSync(restartedState, { recursive: true, force: true });
  }
});

test('rollback restores the shared source to its original SHA-256 and the audit records it', async () => {
  const before = dialogs.length;
  await page.getByRole('button', { name: 'Rollback applied changes' }).first().click();
  await expect.poll(() => dialogs.length, { timeout: 30_000 }).toBeGreaterThan(before);
  await expect(page.getByText('Rollback succeeded · Automatic rescan complete · Fresh review ready.')).toBeVisible({ timeout: 180_000 });
  expect(digest(readFileSync(sharedFile(), 'utf8'))).toBe(originalSha256);
  const audit = JSON.parse(readFileSync(join(workspace, 'state', 'apply-audit-v1.json'), 'utf8')) as Array<{ type: string; path: string; projectRoot: string }>;
  const types = audit.filter(event => event.path === sharedSource && event.projectRoot === project).map(event => event.type);
  expect(types).toEqual(expect.arrayContaining(['APPLIED', 'ROLLED_BACK']));
  expect(types.indexOf('APPLIED')).toBeLessThan(types.lastIndexOf('ROLLED_BACK'));
  // Both applications are still running after the Apply and Rollback.
  for (const app of apps) expect(await listening(app.port)).toBe(true);
});

test('one application can be stopped, fail on a port conflict and be retried while the other keeps running', async () => {
  await page.goto(dashboard);
  await expect(page.locator('#rtl-preview-bar')).toContainText('2 of 2 applications running', { timeout: 60_000 });
  await openApps();

  // Stop procurement only.
  await appItem('procurement').getByRole('button', { name: 'Stop procurement' }).click();
  await expect(appItem('procurement')).toContainText('Stopped', { timeout: 60_000 });
  await expect.poll(() => listening(4201), { timeout: 30_000 }).toBe(false);
  expect(await listening(4200)).toBe(true);
  await expect(appItem('invoicing')).toContainText('Running');

  // Something else takes procurement's port: its retry fails alone, and invoicing is unaffected.
  const squatter: Server = createServer(socket => socket.destroy());
  await new Promise<void>(resolve => squatter.listen(4201, '127.0.0.1', resolve));
  try {
    await appItem('procurement').getByRole('button', { name: 'Retry procurement' }).click();
    await expect(appItem('procurement')).toContainText('Failed', { timeout: 120_000 });
    await expect(appItem('procurement').locator('.rtl-apps-error')).not.toBeEmpty();
    await expect(appItem('invoicing')).toContainText('Running');
    expect(await listening(4200)).toBe(true);
    await expect(page.locator('#rtl-preview-bar')).toContainText('1 of 2 applications running');
  } finally {
    await new Promise<void>(resolve => squatter.close(() => resolve()));
  }

  // The port is free again: retrying procurement alone brings it back.
  await appItem('procurement').getByRole('button', { name: 'Retry procurement' }).click();
  await expect(appItem('procurement')).toContainText('Running', { timeout: 180_000 });
  await expect(page.locator('#rtl-preview-bar')).toContainText('2 of 2 applications running');
  expect(await listening(4201)).toBe(true);
});

test('ending the review releases both applications and the companion', async () => {
  // The status bar sits above the review screens, so End Review is an ordinary click (its confirmation is accepted above).
  await page.getByRole('button', { name: 'End Review' }).click();
  await expect(page.locator('#rtl-preview-bar')).toContainText('Review ended');
  for (const port of [4200, 4201]) await expect.poll(() => listening(port), { timeout: 60_000 }).toBe(false);
  await expect.poll(() => fetch(`${companion}/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false), { timeout: 60_000 }).toBe(false);
});
