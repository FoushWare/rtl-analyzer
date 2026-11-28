import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// Real Auto Detect: the product's own detector (real Chromium probes), not a stub, against two real running applications
// of a disposable copy of examples/atlas-nx with no rtl-preview.config.json.
// Auto Detect inspects an application that is already running, so before the applications run it must report that, and
// manual settings are the way forward. Once they run, it verifies direction and the ready selector for each of them.
const dashboard = 'http://127.0.0.1:4320/rtl-report-dashboard.html';
const apps = [
  { name: 'invoicing', port: 4200, path: '/invoices' },
  { name: 'procurement', port: 4201, path: '/' },
] as const;

test.describe.configure({ mode: 'serial' });

let page: Page;
let project = '';
const servers: ChildProcess[] = [];
const row = (name: string) => page.locator('.rtl-guided-row').filter({ has: page.locator('strong', { hasText: name }) }).first();

async function up(port: number, path: string): Promise<boolean> {
  return fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(2000) }).then(response => response.ok, () => false);
}

test.beforeAll(async ({ browser }, testInfo) => {
  project = join(String(testInfo.config.metadata?.autoDetectWorkspace ?? ''), 'project');
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
});

test.afterAll(async () => {
  await page?.close();
  for (const server of servers) if (server.exitCode === null) server.kill('SIGTERM');
  await Promise.all(servers.map(server => new Promise<void>(resolve => { if (server.exitCode !== null) resolve(); else server.once('exit', () => resolve()); })));
});

test('before the applications run, Auto Detect reports that it cannot load the Preview URL and manual settings are required', async () => {
  await page.goto(dashboard);
  await expect(page.locator('.rtl-guided-row')).toHaveCount(2, { timeout: 60_000 });
  const r = row('invoicing');
  await r.locator('input[id^="rtl-guided-app-"]').check();
  await r.locator('details.rtl-guided-advanced summary').click();
  await r.locator('input[id^="rtl-guided-url-"]').fill('http://127.0.0.1:4200/invoices');
  await r.locator('input[id^="rtl-guided-selector-"]').fill('.toolbar');
  await r.getByRole('button', { name: 'Run Auto Detect' }).click();
  await expect(r.locator('.rtl-guided-row-head .rtl-guided-pill')).toHaveText('Needs configuration', { timeout: 120_000 });
  await expect(r).toContainText('PROBE_FAILED');
  await expect(r).toContainText('Start the application and try again, or enter explicit routes');
  await expect(r).not.toContainText('Auto-detected');
});

test('with both applications running, Auto Detect verifies each one against the real page', async () => {
  for (const app of apps) {
    const child = spawn(process.execPath, [join(process.cwd(), 'node_modules/vite/bin/vite.js'), '--config', `apps/${app.name}/vite.config.ts`, '--host', '127.0.0.1', '--port', String(app.port), '--strictPort'], { cwd: project, stdio: 'ignore' });
    servers.push(child);
  }
  for (const app of apps) await expect.poll(() => up(app.port, app.path), { timeout: 90_000 }).toBe(true);

  await page.goto(dashboard);
  await expect(page.locator('.rtl-guided-row')).toHaveCount(2, { timeout: 60_000 });
  for (const app of apps) {
    const r = row(app.name);
    await r.locator('input[id^="rtl-guided-app-"]').check();
    await r.locator('details.rtl-guided-advanced summary').click();
    await r.locator('input[id^="rtl-guided-url-"]').fill(`http://127.0.0.1:${app.port}${app.path}`);
    await r.locator('input[id^="rtl-guided-selector-"]').fill('.toolbar');
    await r.locator('.rtl-guided-extra').first().fill('demo=unmigrated-rtl');
    await r.locator('details.rtl-guided-advanced summary').click();
  }
  await page.locator('.rtl-guided-footer-bar .rtl-preview-primary').click();
  for (const app of apps) {
    const r = row(app.name);
    await expect(r.locator('.rtl-guided-row-head .rtl-guided-pill')).toHaveText('Auto-detected', { timeout: 180_000 });
    await expect(r).toContainText('lang = en / ar');
    await expect(r).toContainText('Direction verified');
  }
  // Verified settings are what the default path needs: Start is offered.
  await expect(page.locator('.rtl-guided-footer-bar .rtl-preview-primary')).toHaveText('Start selected previews');
});

test('Start after Auto Detect does not reuse the running applications: the plan allocates free ports for its own instances', async () => {
  await page.locator('.rtl-guided-footer-bar .rtl-preview-primary').click();
  const plan = page.locator('.rtl-guided-plan');
  await expect(plan.getByRole('heading', { name: 'Approve the preview plan' })).toBeVisible({ timeout: 30_000 });
  // 4200 and 4201 are occupied by the applications Auto Detect inspected, so the planner picks the next free ports.
  await expect(plan).toContainText('--port 4220 --strictPort');
  await expect(plan).toContainText('--port 4221 --strictPort');
  await expect(plan).not.toContainText('--port 4200 ');
  await expect(plan).not.toContainText('--port 4201 ');
  expect(await up(4220, '/')).toBe(false);
  expect(await up(4221, '/')).toBe(false);
});
