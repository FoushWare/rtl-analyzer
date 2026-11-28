import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { userInfo } from 'node:os';
import { readFileSync as readCompanionFile, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveScannerRuntime, repoRoot } from './runtime-path.mjs';
import { cpSync, mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { expect, test } from '@playwright/test';
import { disposeWorkspace, stopOwnedCompanion } from './owned-companion.js';

const createdWorkspaces: string[] = [];
test.afterEach(() => { for (const dir of createdWorkspaces.splice(0)) disposeWorkspace(dir); });

// The product companion port (COMPANION_PORT in preview-services.ts). The dashboard session server only talks to this port.
const companionPort = 4318;
const fixtureSource = (testInfo: { config: { metadata?: Record<string, unknown> } }) => { const root = testInfo.config.metadata?.portableFixtureRoot; if (typeof root !== 'string' || !root) throw new Error('PORTABLE_FIXTURE_UNAVAILABLE'); return root; };
const dashboard = 'http://127.0.0.1:4320/rtl-report-dashboard.html';

function getHealth(): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: companionPort, path: '/health' }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => response.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`HEALTH_${response.statusCode}`)));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForHealth(): Promise<any> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try { return await getHealth(); } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  throw new Error('COMPANION_READINESS_TIMEOUT');
}

function startCompanion(root: string, state: string): ChildProcess {
  const child = spawn(process.execPath, ['dist/tools/rtl-scanner/preview-companion.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      RTL_PREVIEW_PORT: String(companionPort),
      RTL_PROJECT_ROOT: root,
      RTL_REVIEW_STORE_PATH: join(state, 'review-records-v1.json'),
      RTL_EVIDENCE_STORE_PATH: join(state, 'review-evidence-v1.json'),
      RTL_MANUAL_CHANGE_STORE_PATH: join(state, 'manual-changes-v1.json'),
      RTL_SCAN_MANIFEST_STORE_PATH: join(state, 'scan-manifests-v1.json'),
      RTL_AUDIT_STORE_PATH: join(state, 'apply-audit-v1.json'),
      RTL_APPLY_BACKUP_ROOT: join(state, 'backups'),
      RTL_PREVIEW_OWNER_PID: String(process.pid),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.resume();
  child.stderr?.resume();
  return child;
}

async function stopOwned(child: ChildProcess): Promise<void> {
  await stopOwnedCompanion(child);
}

test('restart infrastructure reconnects the same owned companion', async ({ page }, testInfo) => {
  let dashboardProcess: ChildProcess | undefined;
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-restart-'));
  createdWorkspaces.push(workspace);
  const root = join(workspace, 'project');
  const state = join(workspace, 'state');
  mkdirSync(state, { recursive: true });
  mkdirSync(join(state, 'backups'), { recursive: true });
  cpSync(fixtureSource(testInfo), root, { recursive: true });

  const sourceHash = createHash('sha256').update(readFileSync(join(root, 'apps/invoicing/src/components/InvoiceTable.tsx'))).digest('hex');
  const first = startCompanion(root, state);
  try {
    const before = await waitForHealth();
    expect(before.applicationOrigin).toBe('http://127.0.0.1:4200');
    const dashboardDir = publishDashboard(root, workspace);
    dashboardProcess = startDashboardSession(dashboardDir);
    await waitForDashboard();
    await page.goto(`http://127.0.0.1:${dashboardPort}/rtl-report-dashboard.html`);
    const firstHealth = await page.evaluate(async port => (await fetch('http://127.0.0.1:' + port + '/health')).json(), companionPort);
    expect(firstHealth.ok).toBe(true);
    expect(firstHealth.service).toBe('rtl-preview-companion');
    await stopOwned(first);
    await expect.poll(() => getHealth().then(() => true).catch(() => false)).toBe(false);

    const second = startCompanion(root, state);
    try {
      const after = await waitForHealth();
      expect(after.applicationOrigin).toBe(before.applicationOrigin);
      await page.reload();
      const secondHealth = await page.evaluate(async port => (await fetch('http://127.0.0.1:' + port + '/health')).json(), companionPort);
      expect(secondHealth.ok).toBe(true);
      expect(secondHealth.service).toBe(firstHealth.service);
      expect(createHash('sha256').update(readFileSync(join(root, 'apps/invoicing/src/components/InvoiceTable.tsx'))).digest('hex')).toBe(sourceHash);
    } finally {
      await stopOwned(second);
    }
  } finally {
    if (dashboardProcess) await stopOwned(dashboardProcess);
    if (first.exitCode === null) await stopOwned(first);
  }
});

function publishDashboard(root: string, workspace: string): string {
  const dashboardDir = join(workspace, 'dashboard');
  mkdirSync(dashboardDir, { recursive: true });
  execFileSync(process.execPath, [join(resolveScannerRuntime(), 'cli.js'), '--root', root, '--format', 'dashboard', '--embed-source-snippets', '--output-dir', dashboardDir], { stdio: 'pipe' });
  return dashboardDir;
}

// Workflow-driven durability: a completed transaction and its audit survive an owned companion restart.
// This test owns its companion (product port 4318), its dashboard session server (product port 4320), and the dashboard it serves
// (generated for its own project copy). Nothing else is shared with the other E2E suites.
const dashboardPort = 4320;
const workflowFinding = { id: 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea', location: 'InvoiceTable.tsx:19:15', sourcePath: 'apps/invoicing/src/components/InvoiceTable.tsx' };
const bootstrapFor = (port: number): string => { try { return JSON.parse(readCompanionFile(join(tmpdir(), 'rtl-analyzer-auth-' + userInfo().uid, 'companion-' + port + '.json'), 'utf8')).bootstrap; } catch { return ''; } };
function companionGet(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: companionPort, path, headers: { 'x-rtl-companion-bootstrap': bootstrapFor(companionPort) } }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => response.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error('GET ' + path + ' ' + response.statusCode + ' ' + body.slice(0, 200))));
    });
    req.on('error', reject);
    req.end();
  });
}
function startDashboardSession(dashboardDir: string): ChildProcess {
  return spawn(process.execPath, [fileURLToPath(new URL('./dashboard-session-server.mjs', import.meta.url)), dashboardDir], {
    cwd: repoRoot,
    env: { ...process.env, RTL_E2E_COMPANION_PORT: String(companionPort), RTL_E2E_DASHBOARD_PORT: String(dashboardPort), RTL_HARNESS_OWNER_PID: String(process.pid) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
async function waitForDashboard(): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try { const response = await fetch(`http://127.0.0.1:${dashboardPort}/rtl-report-dashboard.html`); if (response.status === 200) return; } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error('DASHBOARD_SESSION_READINESS_TIMEOUT');
}

test('a completed transaction and its audit survive an owned companion restart', async ({ page }, testInfo) => {
  const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-restart-journey-'));
  createdWorkspaces.push(workspace);
  const root = join(workspace, 'project');
  const state = join(workspace, 'state');
  const dashboardDir = join(workspace, 'dashboard');
  mkdirSync(state, { recursive: true });
  mkdirSync(join(state, 'backups'), { recursive: true });
  mkdirSync(dashboardDir, { recursive: true });
  cpSync(fixtureSource(testInfo), root, { recursive: true });
  execFileSync(process.execPath, [join(resolveScannerRuntime(), 'cli.js'), '--root', root, '--format', 'dashboard', '--embed-source-snippets', '--output-dir', dashboardDir], { stdio: 'pipe' });
  const dashboardUrl = `http://127.0.0.1:${dashboardPort}/rtl-report-dashboard.html`;
  const sourceFile = join(root, workflowFinding.sourcePath);
  const hash = () => createHash('sha256').update(readFileSync(sourceFile)).digest('hex');
  const originalHash = hash();
  const rollbackDialogs: string[] = [];
  page.on('dialog', dialog => { rollbackDialogs.push(dialog.message()); void dialog.accept(); });

  const first = startCompanion(root, state);
  let dashboard: ChildProcess | undefined;
  let second: ChildProcess | undefined;
  let secondDashboard: ChildProcess | undefined;
  try {
    await waitForHealth();
    dashboard = startDashboardSession(dashboardDir);
    await waitForDashboard();
    await page.goto(dashboardUrl + '?finding=' + encodeURIComponent(workflowFinding.id));
    await page.getByRole('button', { name: 'Start manual review' }).click();
    await page.getByRole('button', { name: new RegExp(workflowFinding.location.replace(/[.]/g, '\\.')) }).first().click();
    await page.getByRole('button', { name: 'Approve fix' }).click();
    await expect(page.getByRole('heading', { name: 'Proposed change approved' })).toBeVisible();
    await page.getByRole('button', { name: 'Stay on this finding' }).click();
    await page.getByRole('button', { name: 'Validate changes', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Validation passed' })).toBeVisible({ timeout: 120_000 });
    await page.getByRole('button', { name: /^Apply 1 change/ }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Apply to source', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Changes applied' })).toBeVisible({ timeout: 120_000 });
    expect(hash()).not.toBe(originalHash);
    const appliedWorkflow = (await companionGet('/review/workflows?history=1')).workflows.find((w: { state: string; receipts?: unknown[] }) => w.state === 'Applied' && w.receipts?.length);
    expect(appliedWorkflow).toBeDefined();

    // The applied result dialog has to be dismissed first: its details are the same transaction, shown in History below.
    await page.getByRole('dialog').getByRole('button', { name: 'View applied changes / operation details', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Session details' })).toBeVisible();
    await page.keyboard.press('Escape');

    // Rollback from the completed transaction's History entry (after Apply it is history, not the active review).
    await page.getByRole('button', { name: 'View applied changes in History', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'History', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Rollback applied changes', exact: true }).click();
    await expect.poll(() => rollbackDialogs.length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(page.getByText('Rollback succeeded · Automatic rescan complete · Fresh review ready.')).toBeVisible({ timeout: 120_000 });
    expect(hash()).toBe(originalHash);

    const beforeHistory = (await companionGet('/review/workflows?history=1')).workflows;
    const beforeAudit = (await companionGet('/review/audit?sourcePath=' + encodeURIComponent(workflowFinding.sourcePath))).events;
    const rolledBack = beforeHistory.find((w: { id: string }) => w.id === appliedWorkflow.id);
    expect(rolledBack?.state).toBe('Rolled Back');
    expect(beforeAudit.map((event: { type: string }) => event.type)).toEqual(expect.arrayContaining(['APPLIED', 'ROLLED_BACK']));
    const beforeAuditIds = beforeAudit.map((event: { auditId: string }) => event.auditId);

    // Restart the owned companion and its dashboard session; the same records must come back.
    await stopOwned(dashboard);
    dashboard = undefined;
    await stopOwned(first);
    second = startCompanion(root, state);
    await waitForHealth();
    secondDashboard = startDashboardSession(dashboardDir);
    await waitForDashboard();
    await page.goto(dashboardUrl + '?finding=' + encodeURIComponent(workflowFinding.id));
    await expect(page.getByRole('button', { name: 'Start manual review' }).or(page.locator('.workflow-summary')).first()).toBeVisible({ timeout: 30_000 });

    const afterHistory = (await companionGet('/review/workflows?history=1')).workflows;
    const afterAudit = (await companionGet('/review/audit?sourcePath=' + encodeURIComponent(workflowFinding.sourcePath))).events;
    // Durable record only: `runtime` and `session` are live process state (a preview process and its port), which a restart resets by design.
    const durableRecord = (w: Record<string, unknown>) => { const { runtime: _runtime, session: _session, ...record } = w; return record; };
    expect(durableRecord(afterHistory.find((w: { id: string }) => w.id === appliedWorkflow.id))).toEqual(durableRecord(rolledBack));
    expect(afterAudit).toEqual(beforeAudit);
    expect(afterAudit.map((event: { auditId: string }) => event.auditId)).toEqual(beforeAuditIds);
    expect(hash()).toBe(originalHash);
  } finally {
    if (dashboard) await stopOwned(dashboard);
    if (secondDashboard) await stopOwned(secondDashboard);
    if (second) await stopOwned(second);
    if (first.exitCode === null) await stopOwned(first);
  }
});
