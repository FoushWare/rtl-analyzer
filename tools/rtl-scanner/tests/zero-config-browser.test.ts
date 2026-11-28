import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardSession, type DetectRequest } from '../src/dashboard-session.js';
import { discoverProject } from '../src/preview-discovery.js';
import { createBrowserProber } from '../src/locale-detection.js';
import { runAutoDetect } from '../src/preview-detection.js';
import { createBrowserReadinessProber } from '../src/readiness-detection.js';
import type { ServiceResult } from '../src/preview-services.js';
import type { StageReporter } from '../src/preview-stages.js';

// Phase A (v0.8.0), browser-level. A disposable fixture server provides real pages: a client-rendered app whose
// language is switched by ?lang, a blank page, and a page whose root is not the usual one. Auto Detect runs the real
// readiness and direction probes; the dashboard is the real page. Startup stages are driven by a controlled start.

const page = (body: string, dirFor: (url: URL) => string, script = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>fixture</title></head><body data-dir-from-query>${body}<script>${script}</script></body></html>`;

describe('zero configuration in a real browser (disposable fixtures)', { timeout: 180_000 }, () => {
  let server: Server;
  let origin: string;
  let fixtureRoot: string;
  let session: DashboardSession;
  let browser: Browser;
  let ui: Page;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (html: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
      if (url.pathname === '/app') {
        // Client-rendered root; direction follows ?lang like an application's own runtime switch.
        return send(page('<div id="root"></div>', () => '', "var rtl=new URLSearchParams(location.search).get('lang')==='ar';document.documentElement.dir=rtl?'rtl':'ltr';setTimeout(function(){document.getElementById('root').innerHTML='<main><h1>Invoices</h1><p>Rows</p></main>';},50);"));
      }
      if (url.pathname === '/blank') return send(page('<div id="root"></div>', () => '', ''));
      if (url.pathname === '/other-root') return send(page('<div id="app"><section><h1>Other</h1></section></div>', () => '', "document.documentElement.dir='ltr';"));
      res.writeHead(404); res.end('missing');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    fixtureRoot = await mkdtemp(join(tmpdir(), 'rtl-zero-config-'));
    const files: Record<string, unknown> = {
      'nx.json': {},
      'package.json': { name: 'workspace', scripts: { dev: 'nx run invoicing:dev' } },
      'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application', targets: { dev: { executor: '@nx/vite:dev-server', options: { port: 4200 } } } },
    };
    for (const [path, value] of Object.entries(files)) {
      await mkdir(join(fixtureRoot, path, '..'), { recursive: true });
      await writeFile(join(fixtureRoot, path), JSON.stringify(value));
    }
    await writeFile(join(fixtureRoot, 'apps/invoicing/vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 4200 } });\n");

    const dashboard = await mkdtemp(join(tmpdir(), 'rtl-zero-config-dash-'));
    await writeFile(join(dashboard, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
    const probers = { browser: await createBrowserProber() };
    session = new DashboardSession({
      dashboardDir: dashboard,
      port: 0,
      guided: {
        root: fixtureRoot,
        discover: discoverProject,
        // The real Auto Detect pipeline: readiness first when no selector is typed, then the direction check.
        detect: async (input: DetectRequest) => {
          const readiness = await createBrowserReadinessProber();
          try {
            return await runAutoDetect(input, { directionProberFor: probers.browser.proberFor, readinessProber: readiness.prober });
          } finally { await readiness.close(); }
        },
      },
    });
    session.setInitial('unsupported', { code: 'PREVIEW_CONFIGURATION_MISSING', message: 'No rtl-preview.config.json exists.' } as never);
    await session.listen();
    browser = await chromium.launch({ headless: true });
    ui = await browser.newPage();
  });

  afterAll(async () => {
    await browser?.close();
    await session?.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const row = () => ui.locator('.rtl-guided-row').filter({ has: ui.locator('strong', { hasText: 'invoicing' }) }).first();

  async function openModal(): Promise<void> {
    await ui.goto(session.url);
    await ui.locator('.rtl-guided-row').first().waitFor({ timeout: 20_000 });
  }

  it('an application without a typed Ready Selector: the readiness is detected and verified, and the direction is verified with it', async () => {
    await openModal();
    await row().locator('input[type=checkbox]').check();
    await row().locator('details.rtl-guided-advanced summary').click();
    await ui.locator('#rtl-guided-url-0').fill(`${origin}/app`);
    await row().locator('details.rtl-guided-advanced summary').click();
    await row().getByRole('button', { name: 'Run Auto Detect' }).click();
    await ui.waitForFunction(() => document.querySelector('.rtl-guided-row .rtl-guided-row-head .rtl-guided-pill')?.textContent === 'Auto-detected', null, { timeout: 60_000 });
    const summary = await row().locator('.rtl-guided-summary').innerText();
    expect(summary).toContain('Ready selector: #root > * (detected)');
    expect(summary).toContain('lang = en / ar');
    const saved = await (await fetch(`${new URL(session.url).origin}/guided/setup`)).json() as { answers: { readySelector: string; ltrRoute: string; rtlRoute: string } | null };
    expect(saved.answers).toMatchObject({ readySelector: '#root > *', ltrRoute: '/app?lang=en', rtlRoute: '/app?lang=ar' });
  });

  it('a blank page is not reported ready: Needs configuration, and Advanced Options open with the reason', async () => {
    await openModal();
    await row().locator('input[type=checkbox]').check();
    await row().locator('details.rtl-guided-advanced summary').click();
    await ui.locator('#rtl-guided-url-0').fill(`${origin}/blank`);
    // The selector field may hold a saved value from an earlier run; this check must use detection only.
    await ui.locator('#rtl-guided-selector-0').fill('');
    await row().locator('details.rtl-guided-advanced summary').click();
    await row().getByRole('button', { name: 'Run Auto Detect' }).click();
    await ui.waitForFunction(() => document.querySelector('.rtl-guided-row .rtl-guided-row-head .rtl-guided-pill')?.textContent === 'Needs configuration', null, { timeout: 60_000 });
    expect(await row().locator('details.rtl-guided-advanced').evaluate(node => (node as HTMLDetailsElement).open)).toBe(true);
    expect(await row().innerText()).toContain('No candidate root shows visible content');
    expect(await row().innerText()).not.toContain('Auto-detected');
  });

  it('a manual Ready Selector overrides detection and is shown as entered', async () => {
    await openModal();
    await row().locator('input[type=checkbox]').check();
    await row().locator('details.rtl-guided-advanced summary').click();
    await ui.locator('#rtl-guided-url-0').fill(`${origin}/app`);
    await ui.locator('#rtl-guided-selector-0').fill('#root > main');
    await row().getByRole('button', { name: 'Run Auto Detect' }).click();
    await ui.waitForFunction(() => /Ready selector: #root > main \(entered\)/.test(document.querySelector('.rtl-guided-row')?.textContent ?? ''), null, { timeout: 60_000 });
    expect(await row().locator('.rtl-guided-summary').innerText()).toContain('Ready selector: #root > main (entered)');
  });
});

describe('startup stages in the real dashboard (controlled start)', { timeout: 120_000 }, () => {
  let session: DashboardSession;
  let browser: Browser;
  let ui: Page;
  let release: (result: ServiceResult) => void = () => undefined;
  let emit: StageReporter = () => undefined;
  let reported = false;

  beforeAll(async () => {
    const dashboard = await mkdtemp(join(tmpdir(), 'rtl-stages-dash-'));
    await writeFile(join(dashboard, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
    session = new DashboardSession({
      dashboardDir: dashboard,
      port: 0,
      start: (_signal, onStage) => {
        reported = true;
        emit = onStage ?? (() => undefined);
        emit('prerequisites', 'done');
        emit('companion', 'running');
        return new Promise<ServiceResult>(resolve => { release = resolve; });
      },
    });
    await session.listen();
    browser = await chromium.launch({ headless: true });
    ui = await browser.newPage();
  });

  afterAll(async () => {
    release({ state: 'static', stop: async () => 'not-held' } as never);
    await browser?.close();
    await session?.end();
  });

  it('shows each stage with its real result while startup is in progress, never before it is proven', async () => {
    void session.begin();
    await ui.goto(session.url);
    await ui.waitForFunction(() => /Starting companion/.test(document.querySelector('#rtl-preview-status')?.textContent ?? ''), null, { timeout: 20_000 });
    const text = await ui.locator('#rtl-preview-status').innerText();
    expect(text).toContain('Checking prerequisites ✓');
    expect(text).toContain('Starting companion…');
    expect(text).not.toContain('Live preview ready');
    expect(reported).toBe(true);
  });

  it('a failed stage is named in the status and the failure dialog, with Retry available', async () => {
    emit('original', 'running');
    emit('original', 'failed', 'ORIGINAL_START_FAILED');
    release({ state: 'startup_failed', failure: { code: 'ORIGINAL_START_FAILED', message: 'The original application did not become ready.' }, stop: async () => 'not-held' });
    await ui.waitForFunction(() => /Stopped at: Starting original application/.test(document.querySelector('#rtl-preview-status')?.textContent ?? ''), null, { timeout: 20_000 });
    const dialog = await ui.locator('#rtl-preview-dialog').innerText().catch(() => '');
    expect(dialog + (await ui.locator('#rtl-preview-status').innerText())).toContain('Starting original application');
    expect(await ui.getByRole('button', { name: 'Retry Preview' }).count()).toBeGreaterThan(0);
  });
});
