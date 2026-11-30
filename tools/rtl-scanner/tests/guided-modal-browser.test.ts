import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardSession, type DetectRequest } from '../src/dashboard-session.js';
import { discoverProject } from '../src/preview-discovery.js';
import type { DetectionResult } from '../src/locale-detection.js';

// Live Preview Setup modal, driven in real Chromium against the real dashboard page. The default view is a read-only
// summary; editable settings sit in Advanced Options (collapsed by default). Auto Detect goes through the real endpoint;
// the detector itself is stubbed so the test does not need a running application.

const HELPER = 'Settings are detected automatically. You can customize URLs, language parameters, and runtime settings in Advanced Options.';

async function nxProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-modal-browser-'));
  const files: Record<string, unknown> = {
    'nx.json': {},
    'package.json': { name: 'workspace', scripts: { dev: 'nx run invoicing:dev', 'dev:procurement': 'nx run procurement:dev' } },
    'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application', targets: { dev: { executor: '@nx/vite:dev-server', options: { port: 4200 } } } },
    'apps/procurement/project.json': { name: 'procurement', projectType: 'application', targets: { dev: { executor: '@nx/vite:dev-server', options: { port: 4201 } } } },
  };
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(value));
  }
  await writeFile(join(root, 'apps/invoicing/vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 4200 } });\n");
  await writeFile(join(root, 'apps/procurement/vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 4201 } });\n");
  return root;
}

describe('Live Preview Setup modal (browser)', { timeout: 120_000 }, () => {
  let browser: Browser;
  let page: Page;
  let session: DashboardSession;
  let detectMode: 'verified' | 'inconclusive' = 'verified';
  const detectCalls: DetectRequest[] = [];
  const origin = () => new URL(session.url).origin;

  beforeAll(async () => {
    const root = await nxProject();
    const dir = await mkdtemp(join(tmpdir(), 'rtl-modal-dash-'));
    await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
    session = new DashboardSession({
      dashboardDir: dir,
      port: 0,
      guided: {
        root,
        discover: discoverProject,
        detect: async (input: DetectRequest): Promise<DetectionResult> => {
          detectCalls.push(input);
          if (detectMode === 'inconclusive') {
            return { status: 'manual-required', reason: 'The ready selector is not visible on the Preview URL.', declaredParams: input.declaredParams, probes: [] };
          }
          const base = new URL(input.baseUrl);
          const ltr = new URL(base.href); ltr.searchParams.set('lang', 'en');
          const rtl = new URL(base.href); rtl.searchParams.set('lang', 'ar');
          return {
            status: 'direction-verified', reason: 'The lang switch changes html[dir].', declaredParams: input.declaredParams, probes: [],
            mechanism: { kind: 'query', parameter: 'lang', ltrValue: 'en', rtlValue: 'ar' },
            ltrUrl: ltr.href, rtlUrl: rtl.href, wording: 'Direction verified · Visual review required',
          };
        },
      },
    });
    // The CLI starts the dashboard in the unsupported state when no preview configuration exists; that opens Guided Setup.
    session.setInitial('unsupported', { code: 'PREVIEW_CONFIGURATION_MISSING', message: 'No rtl-preview.config.json exists.' } as never);
    await session.listen();
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
  });

  afterAll(async () => {
    await browser?.close();
    await session?.end();
  });

  const row = (name: string) => page.locator('.rtl-guided-row').filter({ has: page.locator('strong', { hasText: name }) }).first();
  const headPill = (name: string) => row(name).locator('.rtl-guided-row-head .rtl-guided-pill');
  const verifyPill = (name: string) => row(name).locator('.rtl-guided-verify .rtl-guided-pill');
  const advanced = (name: string) => row(name).locator('details.rtl-guided-advanced');
  const isOpen = (name: string) => advanced(name).evaluate(node => (node as HTMLDetailsElement).open);
  const primary = () => page.locator('.rtl-guided-footer-bar .rtl-preview-primary');

  async function openModal(): Promise<void> {
    await page.goto(session.url);
    await page.locator('.rtl-guided-row').first().waitFor({ timeout: 20_000 });
  }

  it('default view: one compact screen, a read-only summary, the helper text, and Advanced Options collapsed for every application', async () => {
    await openModal();
    const text = await page.locator('#rtl-guided-setup').innerText();
    expect(text).not.toMatch(/Step \d of 3/);
    expect(await page.locator('.rtl-guided-row').count()).toBe(2);
    expect(await page.locator('#rtl-guided-select-all').count()).toBe(1);
    expect(await row('invoicing').locator('.rtl-guided-summary').innerText()).toContain(HELPER);
    expect(await isOpen('invoicing')).toBe(false);
    expect(await isOpen('procurement')).toBe(false);
    expect(await page.getByRole('button', { name: 'Cancel', exact: true }).count()).toBe(1);
    expect(await primary().innerText()).toBe('Next: Auto Detect');
    expect(await primary().isDisabled()).toBe(true);
  });

  it('successful Auto Detect: Auto-detected only after verification, Advanced Options stay collapsed, and the detected settings are summarised', async () => {
    detectMode = 'verified';
    detectCalls.length = 0;
    await openModal();
    await page.locator('#rtl-guided-app-0').check();
    await advanced('invoicing').locator('summary').click();
    await page.locator('#rtl-guided-selector-0').fill('.brand');
    await advanced('invoicing').locator('summary').click(); // collapse before the run
    await row('invoicing').getByRole('button', { name: 'Run Auto Detect' }).click();
    await page.waitForFunction(() => document.querySelector('.rtl-guided-row .rtl-guided-row-head .rtl-guided-pill')?.textContent === 'Auto-detected', null, { timeout: 15_000 });
    expect(await isOpen('invoicing')).toBe(false);
    expect(await verifyPill('invoicing').getAttribute('class')).toContain('rtl-guided-pill-ok');
    const summary = await row('invoicing').locator('.rtl-guided-summary').innerText();
    expect(summary).toContain('URL query parameter');
    expect(summary).toContain('lang = en / ar');
    expect(detectCalls.at(-1)?.baseUrl).toBe('http://127.0.0.1:4200/');
    const saved = await (await fetch(`${origin()}/guided/setup`)).json() as { answers: { ltrRoute: string; rtlRoute: string; readySelector: string } | null };
    expect(saved.answers).toMatchObject({ ltrRoute: '/?lang=en', rtlRoute: '/?lang=ar', readySelector: '.brand' });
    expect(await primary().innerText()).toBe('Start selected previews');
  });

  it('a manual override after verification makes the settings stale: no Verified claim, and Auto Detect must run again', async () => {
    await openModal();
    await page.locator('#rtl-guided-app-0').check();
    await advanced('invoicing').locator('summary').click();
    await page.locator('#rtl-guided-url-0').fill('http://127.0.0.1:4200/other/');
    expect(await headPill('invoicing').innerText()).toBe('Changed · re-run Auto Detect');
    expect(await row('invoicing').innerText()).not.toContain('Auto-detected');
    expect(await primary().innerText()).toMatch(/^Next: Auto Detect/);
    expect(await primary().isDisabled()).toBe(false);
  });

  it('failed Auto Detect: Needs configuration is shown and Advanced Options open immediately', async () => {
    detectMode = 'inconclusive';
    await openModal();
    await page.locator('#rtl-guided-app-0').check();
    await advanced('invoicing').locator('summary').click();
    await page.locator('#rtl-guided-selector-0').fill('.missing');
    await advanced('invoicing').locator('summary').click(); // close: the failure must reopen it
    await row('invoicing').getByRole('button', { name: 'Run Auto Detect' }).click();
    await page.waitForFunction(() => document.querySelector('.rtl-guided-row .rtl-guided-row-head .rtl-guided-pill')?.textContent === 'Needs configuration', null, { timeout: 15_000 });
    expect(await isOpen('invoicing')).toBe(true);
    expect(await row('invoicing').innerText()).toContain('The ready selector is not visible');
    expect(await row('invoicing').innerText()).not.toContain('Auto-detected');
    detectMode = 'verified';
  });

  it('reopening the modal rebuilds from the saved settings: saved settings are shown as not re-verified, never as Auto-detected', async () => {
    await openModal();
    await page.locator('.rtl-guided-close').click();
    await page.locator('#rtl-guided-reopen').click();
    await page.locator('.rtl-guided-row').first().waitFor({ timeout: 10_000 });
    expect(await page.locator('#rtl-guided-setup').evaluate(node => (node as HTMLDialogElement).open)).toBe(true);
    expect(await headPill('invoicing').innerText()).toBe('Saved · not re-verified');
    expect(await isOpen('invoicing')).toBe(false);
  });

  it('multi-select: after both applications are verified, Start stays disabled with the multi-application reason', async () => {
    await openModal();
    // procurement needs its own ready selector before Auto Detect can verify it.
    await row('procurement').locator('.rtl-guided-toggle').click();
    await advanced('procurement').locator('summary').click();
    await page.locator('#rtl-guided-selector-1').fill('.brand');
    await advanced('procurement').locator('summary').click();
    await page.locator('#rtl-guided-select-all').check();
    await primary().click();
    await page.waitForFunction(() => document.querySelector('.rtl-guided-footer-bar .rtl-preview-primary')?.textContent === 'Start selected previews', null, { timeout: 60_000 });
    expect(await primary().isDisabled()).toBe(true);
    expect(await page.locator('.rtl-guided-footer-bar').innerText()).toContain('Starting several applications at once is not verified yet');
    await page.locator('#rtl-guided-select-all').uncheck();
  });

  it('refuses a non-loopback Preview URL at the endpoint, and the row shows the reason', async () => {
    await openModal();
    await page.locator('#rtl-guided-app-0').check();
    await advanced('invoicing').locator('summary').click();
    await page.locator('#rtl-guided-url-0').fill('https://example.com/');
    await page.locator('#rtl-guided-selector-0').fill('.brand');
    await row('invoicing').getByRole('button', { name: 'Run Auto Detect' }).click();
    await page.waitForFunction(() => /loopback/.test(document.querySelector('.rtl-guided-row .rtl-guided-note-line')?.textContent ?? ''), null, { timeout: 10_000 });
    expect(detectCalls.some(call => call.baseUrl === 'https://example.com/')).toBe(false);
  });

  it('manual fallback: a custom language parameter and an extra parameter are saved as explicit routes, without a Verified status', async () => {
    await openModal();
    await page.locator('#rtl-guided-app-0').check();
    await advanced('invoicing').locator('summary').click();
    await page.locator('#rtl-guided-url-0').fill('http://127.0.0.1:4200/');
    await page.locator('#rtl-guided-selector-0').fill('.brand');
    await page.locator('#rtl-guided-lang-0').fill('locale');
    await page.locator('#rtl-guided-ltrval-0').fill('en-US');
    await page.locator('#rtl-guided-rtlval-0').fill('ar-EG');
    await page.locator('.rtl-guided-extra').first().fill('demo=unmigrated-rtl');
    await row('invoicing').getByRole('button', { name: 'Use these settings' }).click();
    await page.waitForFunction(() => document.body.innerText.includes('Settings saved for this session'), null, { timeout: 15_000 });
    expect(await headPill('invoicing').innerText()).toBe('Manual settings');
    expect(await row('invoicing').locator('.rtl-guided-summary').innerText()).toContain('locale = en-US / ar-EG');
    const saved = await (await fetch(`${origin()}/guided/setup`)).json() as { answers: { ltrRoute: string; rtlRoute: string } | null };
    expect(saved.answers?.ltrRoute).toBe('/?demo=unmigrated-rtl&locale=en-US');
    expect(saved.answers?.rtlRoute).toBe('/?demo=unmigrated-rtl&locale=ar-EG');
  });
});
