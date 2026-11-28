import { readFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { phase5Manifest } from './phase5-fixture.mjs';

// The Operations panel (Migration Progress and Durable Rescan) is hidden by the dashboard's simplified layout
// (a global rule in the client's milestone style). These tests keep the authoritative content assertions by reading
// the panel's rendered body without requiring it to be visible, and they assert that the panel stays hidden so that
// a change in layout is a deliberate decision rather than an accident. See the Phase 5 verification record.
const operations = (page: import('@playwright/test').Page) => page.locator('details.operations');
const operationBody = (page: import('@playwright/test').Page) => page.locator('.operation-body');

test('renders authoritative progress and finding details after reload', async ({ page }) => {
  await page.goto('http://127.0.0.1:4320/rtl-report-dashboard.html');
  const manifest = phase5Manifest;
  const result = await page.evaluate(async manifest => { const r = await fetch('http://127.0.0.1:4318/review/rescan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: 'invoicing', manifest }) }); return r.status; }, manifest);
  expect(result).toBe(201);
  await page.reload();
  await expect(operations(page)).toBeHidden();
  await expect(operationBody(page)).toContainText('Total current findings: 2');
  await expect(operationBody(page)).toContainText('Validated: 0 · Outstanding: 2');
  await expect(operationBody(page)).toContainText(/Recommendations:.*Manual 1.*Assisted 1/);
  await expect(operationBody(page)).toContainText(/Rescan:.*New 2/);
  await expect(operationBody(page)).toContainText(/manual-1.*Pending.*New/);
  const progress = await page.evaluate(async () => (await fetch('http://127.0.0.1:4318/review/progress')).json());
  expect(progress.totalFindings).toBe(2);
  expect(progress.progressPercent).toBe(0);
  expect(progress.outstanding).toBe(2);
});

test('recovers authoritative progress after a reload of the dashboard', async ({ page }) => {
  await page.goto('http://127.0.0.1:4320/rtl-report-dashboard.html');
  await expect(operations(page)).toBeHidden();
  await expect(operationBody(page)).toContainText('Total current findings: 2');
  const progress = await page.evaluate(async () => (await fetch('http://127.0.0.1:4318/review/progress')).json());
  expect(progress.totalFindings).toBe(2);
});

// Reads the per-run bootstrap secret from the companion's owner-only file. v0.6.2 writes no file and needs none.
const readCompanionBootstrap = (port: number): string | undefined => { try { return JSON.parse(readFileSync(join(tmpdir(), 'rtl-analyzer-auth-' + userInfo().uid, 'companion-' + port + '.json'), 'utf8')).bootstrap; } catch { return undefined; } };
// The page is served without a session here, so the test acts as a dashboard session: it mints a companion token with the
// per-run bootstrap secret, exactly as the CLI does, and presents that token like the dashboard page does.
async function sessionToken(): Promise<string> {
  const response = await fetch('http://127.0.0.1:4318/auth/session', { method: 'POST', headers: { 'x-rtl-companion-bootstrap': readCompanionBootstrap(4318) ?? '' } });
  return ((await response.json()) as { token: string }).token;
}
test('recovers authoritative progress after companion restart', async ({ page }) => {
  await page.goto('http://127.0.0.1:4320/rtl-report-dashboard.html');
  await expect(page.locator('details.operations')).toBeHidden();
  await expect(page.locator('.operation-body')).toContainText('Total current findings: 2');
  const progress = await page.evaluate(async token => (await fetch('http://127.0.0.1:4318/review/progress', { headers: { 'x-rtl-companion-session': token } })).json(), await sessionToken());
  expect(progress.totalFindings).toBe(2);
});
