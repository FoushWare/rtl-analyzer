import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardSession, type DetectRequest } from '../src/dashboard-session.js';
import { ApplicationRuntimeSet } from '../src/preview-applications.js';
import { discoverProject } from '../src/preview-discovery.js';
import { planGuidedStartSet } from '../src/guided-setup.js';
import type { DetectionResult } from '../src/locale-detection.js';
import type { ReleaseOutcome, ServiceOptions, ServiceResult } from '../src/preview-services.js';

// The multi-application default path in the real dashboard page: select both applications, run Auto Detect for each, Next
// shows one plan for the set, Start starts both, and the per-application panel reports and controls each one. The
// detector and the companion start are stubs here; the real-process run is tests/e2e/multi-application-preview.spec.ts.

async function nxProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-multi-modal-'));
  const files: Record<string, unknown> = {
    'nx.json': {},
    'package.json': { name: 'workspace', scripts: { 'dev:invoicing': 'nx run invoicing:dev', 'dev:procurement': 'nx run procurement:dev' } },
    'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application' },
    'apps/procurement/project.json': { name: 'procurement', projectType: 'application' },
  };
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), JSON.stringify(value));
  }
  for (const [name, port] of [['invoicing', 4200], ['procurement', 4201]] as const) {
    await writeFile(join(root, `apps/${name}/vite.config.ts`), `import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: ${port} } });\n`);
    await writeFile(join(root, `apps/${name}/index.html`), '<!doctype html><script type="module" src="/src/main.tsx"></script>');
  }
  return root;
}

describe('multi-application Guided Setup (browser)', { timeout: 120_000 }, () => {
  let browser: Browser;
  let page: Page;
  let session: DashboardSession;
  const started: string[] = [];
  const released: string[] = [];

  beforeAll(async () => {
    const root = await nxProject();
    const dir = await mkdtemp(join(tmpdir(), 'rtl-multi-modal-dash-'));
    await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
    const fakeStart = async (options: ServiceOptions): Promise<ServiceResult> => {
      started.push(options.application ?? '');
      return { state: 'ready', companion: { origin: 'http://127.0.0.1:4318', bootstrap: 'b' }, stop: async (): Promise<ReleaseOutcome> => { released.push(options.application ?? ''); return 'released'; } };
    };
    session = new DashboardSession({
      dashboardDir: dir,
      port: 0,
      guided: {
        root,
        discover: discoverProject,
        detect: async (input: DetectRequest): Promise<DetectionResult> => {
          const base = new URL(input.baseUrl);
          const ltr = new URL(base.href); ltr.searchParams.set('lang', 'en');
          const rtl = new URL(base.href); rtl.searchParams.set('lang', 'ar');
          return {
            status: 'direction-verified', reason: 'The lang switch changes html[dir].', declaredParams: input.declaredParams, probes: [],
            mechanism: { kind: 'query', parameter: 'lang', ltrValue: 'en', rtlValue: 'ar' }, ltrUrl: ltr.href, rtlUrl: rtl.href, wording: 'Direction verified · Visual review required',
          };
        },
        multi: {
          plan: async answers => planGuidedStartSet(await discoverProject(root), root, answers, { probePort: async () => true }, async () => ({ eligible: true })),
          createRuntime: set => new ApplicationRuntimeSet(
            { base: { root, reportPath: join(dir, 'rtl-report.json'), logDir: dir, companionEntry: '/dist/preview-cli.js' }, configText: set.configText, applications: set.plans.map(plan => plan.application) },
            { start: fakeStart, health: async () => ({ service: 'rtl-preview-companion' }) },
          ),
        },
      },
    });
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
  const primary = () => page.locator('.rtl-guided-footer-bar .rtl-preview-primary');

  it('Auto Detect for both, Next shows one plan for the set, Start runs both, and each application is reported and stoppable', async () => {
    await page.goto(session.url);
    await page.locator('.rtl-guided-row').first().waitFor({ timeout: 20_000 });
    for (const name of ['invoicing', 'procurement']) {
      await row(name).locator('input[id^="rtl-guided-app-"]').check();
      await row(name).locator('details.rtl-guided-advanced summary').click();
      await row(name).locator('input[id^="rtl-guided-selector-"]').fill('.brand');
      await row(name).locator('details.rtl-guided-advanced summary').click();
    }
    expect(await page.locator('#rtl-guided-select-all').isChecked()).toBe(true);
    expect(await primary().innerText()).toBe('Next: Auto Detect (2)');
    await primary().click();
    await page.waitForFunction(() => document.querySelector('.rtl-guided-footer-bar .rtl-preview-primary')?.textContent === 'Start selected previews', null, { timeout: 30_000 });
    expect(await primary().isDisabled()).toBe(false);
    expect(await page.locator('.rtl-guided-footer-bar').innerText()).not.toContain('not verified yet');

    await primary().click();
    const plan = page.locator('.rtl-guided-plan');
    await plan.getByRole('heading', { name: 'Approve the preview plan' }).waitFor({ timeout: 10_000 });
    const text = await plan.innerText();
    expect(text).toContain('invoicing');
    expect(text).toContain('procurement');
    expect(text).toContain('2 start together');
    expect(started).toEqual([]);

    await plan.getByRole('button', { name: 'Approve and start previews' }).click();
    await page.waitForFunction(() => /2 of 2 applications running/.test(document.getElementById('rtl-preview-bar')?.textContent ?? ''), null, { timeout: 30_000 });
    expect([...started].sort()).toEqual(['invoicing', 'procurement']);

    // The panel is a native details element: reachable and operable from the keyboard.
    const summary = page.locator('#rtl-preview-apps > summary');
    await summary.focus();
    await page.keyboard.press('Enter');
    expect(await page.locator('#rtl-preview-apps').evaluate(node => (node as HTMLDetailsElement).open)).toBe(true);
    const item = (name: string) => page.locator(`#rtl-preview-apps li[data-application="${name}"]`);
    expect(await item('invoicing').innerText()).toContain('Running');
    expect(await item('procurement').innerText()).toContain('http://127.0.0.1:4201');

    await item('procurement').getByRole('button', { name: 'Stop procurement' }).click();
    await page.waitForFunction(() => /1 of 2 applications running/.test(document.getElementById('rtl-preview-bar')?.textContent ?? ''), null, { timeout: 10_000 });
    expect(released).toEqual(['procurement']);
    expect(await item('invoicing').innerText()).toContain('Running');
    expect(await item('procurement').innerText()).toContain('Stopped');
    expect(await item('procurement').getByRole('button', { name: 'Retry procurement' }).count()).toBe(1);
  });
});
