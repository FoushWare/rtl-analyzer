import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardSession } from '../src/dashboard-session.js';
import { discoverProject } from '../src/preview-discovery.js';

// M3 (v0.8.0): single supported application layout, and an unsupported framework that must not be claimed as supported.

async function project(files: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-modal-single-'));
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  }
  return root;
}

describe('Live Preview Setup modal: single and unsupported applications (browser)', { timeout: 60_000 }, () => {
  let browser: Browser;
  let page: Page;
  let session: DashboardSession;

  beforeAll(async () => {
    const root = await project({
      'nx.json': {},
      'package.json': { name: 'workspace', scripts: { dev: 'nx run invoicing:dev', 'dev:shop': 'next dev' } },
      'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application', targets: { dev: { executor: '@nx/vite:dev-server', options: { port: 4200 } } } },
      'apps/invoicing/vite.config.ts': "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 4200 } });\n",
      'apps/shop/project.json': { name: 'shop', projectType: 'application' },
      'apps/shop/next.config.mjs': 'export default {};\n',
      'apps/shop/package.json': { name: 'shop', dependencies: { next: '*' } },
    });
    const dir = await mkdtemp(join(tmpdir(), 'rtl-modal-single-dash-'));
    await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
    session = new DashboardSession({ dashboardDir: dir, port: 0, guided: { root, discover: discoverProject } });
    session.setInitial('unsupported', { code: 'PREVIEW_CONFIGURATION_MISSING', message: 'No rtl-preview.config.json exists.' } as never);
    await session.listen();
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.goto(session.url);
    await page.locator('.rtl-guided-row').first().waitFor({ timeout: 15_000 });
  });

  afterAll(async () => {
    await browser?.close();
    await session?.end();
  });

  it('a supported application is preselected and expanded, and the layout stays single-screen', async () => {
    const invoicing = page.locator('.rtl-guided-row').filter({ hasText: 'invoicing' }).first();
    expect(await invoicing.locator('input[type=checkbox]').isChecked()).toBe(true);
    expect(await invoicing.locator('.rtl-guided-row-body').isVisible()).toBe(true);
    expect(await page.locator('#rtl-guided-setup').innerText()).not.toMatch(/Step \d of 3/);
  });

  it('a framework that cannot be previewed is shown as Unsupported, cannot be selected, and is not claimed as supported', async () => {
    const shop = page.locator('.rtl-guided-row').filter({ hasText: 'shop' }).first();
    expect(await shop.locator('.rtl-guided-row-head .rtl-guided-pill').innerText()).toBe('Unsupported');
    expect(await shop.locator('input[type=checkbox]').isDisabled()).toBe(true);
    const text = await page.locator('#rtl-guided-setup').innerText();
    expect(text).not.toMatch(/shop[\s\S]{0,80}Auto-detected/);
  });
});
