import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DIRECTION_WORDING, candidateMechanisms, createBrowserProber, detectDirection, isLoopbackHttpUrl,
  type Prober, type ProbeResult,
} from '../src/locale-detection.js';

// M2 (v0.8.0): Auto Detect. Algorithm tests use a scripted prober; the browser tests run real Chromium against a
// disposable local fixture server. The fixture server records every request so read-only behaviour can be asserted.

const ready = '#app';
const scripted = (table: Record<string, Partial<Extract<ProbeResult, { ok: true }>> | { ok: false; reason: string }>): Prober =>
  async url => {
    const hit = table[url];
    if (!hit) return { ok: false, reason: 'UNSCRIPTED_URL' };
    if ('ok' in hit && hit.ok === false) return hit;
    const success = hit as Partial<Extract<ProbeResult, { ok: true }>>;
    return { ok: true, finalUrl: success.finalUrl ?? url, dir: success.dir ?? 'ltr', readyCount: success.readyCount ?? 1, ready: success.ready ?? true };
  };

describe('algorithm (scripted prober)', () => {
  it('detects a simple ?lang=en / ?lang=ar switch and confirms it as direction verified', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/',
      readySelector: ready,
      prober: scripted({
        'http://127.0.0.1:4200/': { dir: 'ltr' },
        'http://127.0.0.1:4200/?lang=en': { dir: 'ltr' },
        'http://127.0.0.1:4200/?lang=ar': { dir: 'rtl' },
      }),
    });
    expect(result.status).toBe('direction-verified');
    expect(result.wording).toBe(DIRECTION_WORDING);
    expect(result.mechanism).toMatchObject({ kind: 'query', parameter: 'lang' });
    expect(result.ltrUrl).toBe('http://127.0.0.1:4200/?lang=en');
    expect(result.rtlUrl).toBe('http://127.0.0.1:4200/?lang=ar');
  });

  it('reports no switching as manual configuration required when no parameter was declared (never guesses)', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/',
      readySelector: ready,
      prober: scripted({ 'http://127.0.0.1:4200/': { dir: 'ltr' } }),
    });
    expect(result.status).toBe('manual-required');
    expect(result.wording).toBeUndefined();
    expect(result.reason).toMatch(/declare it in Advanced settings/);
    // Only the baseline plus the allowlisted mechanisms were tried: no unknown flags.
    for (const probe of result.probes) for (const key of new URL(probe.url).searchParams.keys()) expect(['lang', 'locale', 'dir']).toContain(key);
  });

  it('reports an application with no supported direction switching as unsupported once parameters are declared', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/',
      readySelector: ready,
      declaredParams: { demo: 'unmigrated-rtl' },
      prober: scripted({ 'http://127.0.0.1:4200/?demo=unmigrated-rtl': { dir: 'ltr' } }),
    });
    expect(result.status).toBe('unsupported');
  });

  it('reports a framework that cannot be previewed as unsupported without any probe', async () => {
    let calls = 0;
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, framework: 'unsupported',
      prober: async () => { calls++; return { ok: false, reason: 'x' }; },
    });
    expect(result.status).toBe('unsupported');
    expect(calls).toBe(0);
  });

  it('requires the declared Atlas-style parameter: lang alone is not enough; with demo declared it is verified', async () => {
    const atlas = (demo: boolean): Prober => async url => {
      const u = new URL(url);
      const lang = u.searchParams.get('lang');
      const gated = u.searchParams.get('demo') === 'unmigrated-rtl';
      const rtl = gated && lang === 'ar';
      return { ok: true, finalUrl: url, dir: rtl ? 'rtl' : 'ltr', readyCount: 1, ready: true };
    };
    const without = await detectDirection({ baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, prober: atlas(false) });
    expect(without.status).toBe('manual-required');
    // A parameter typed into the Preview URL itself is user-provided, so it is part of the base and is kept on every probe.
    const inBase = await detectDirection({ baseUrl: 'http://127.0.0.1:4200/?demo=unmigrated-rtl', readySelector: ready, prober: atlas(false) });
    expect(inBase.status).toBe('direction-verified');
    const withDemo = await detectDirection({ baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, declaredParams: { demo: 'unmigrated-rtl' }, prober: atlas(true) });
    expect(withDemo.status).toBe('direction-verified');
    expect(withDemo.ltrUrl).toBe('http://127.0.0.1:4200/?demo=unmigrated-rtl&lang=en');
    expect(withDemo.rtlUrl).toBe('http://127.0.0.1:4200/?demo=unmigrated-rtl&lang=ar');
  });

  it('detects /en and /ar locale paths and keeps the declared parameters on both', async () => {
    expect(candidateMechanisms(new URL('http://127.0.0.1:4200/en/page')).some(m => m.kind === 'path')).toBe(true);
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/en/page', readySelector: ready, declaredParams: { demo: 'x' },
      prober: scripted({
        'http://127.0.0.1:4200/en/page?demo=x': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page?demo=x&lang=en': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page?demo=x&lang=ar': { dir: 'rtl' },
        'http://127.0.0.1:4200/ar/page?demo=x': { dir: 'rtl' },
        'http://127.0.0.1:4200/en/page?demo=x&locale=en': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page?demo=x&locale=ar': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page?demo=x&dir=ltr': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page?demo=x&dir=rtl': { dir: 'ltr' },
        'http://127.0.0.1:4200/en/page': { dir: 'ltr' },
      }),
    });
    expect(result.status).toBe('direction-verified');
    expect(result.mechanism?.kind).toBe('query');
    const pathOnly = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/en/page', readySelector: ready,
      prober: scripted({
        'http://127.0.0.1:4200/en/page': { dir: 'ltr' },
        'http://127.0.0.1:4200/ar/page': { dir: 'rtl' },
      }),
    });
    expect(pathOnly.status).toBe('direction-verified');
    expect(pathOnly.mechanism).toEqual({ kind: 'path', ltrSegment: 'en', rtlSegment: 'ar' });
    expect(pathOnly.rtlUrl).toBe('http://127.0.0.1:4200/ar/page');
  });

  it('marks a flip whose confirmation fails as detected, not verified', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready,
      prober: scripted({
        'http://127.0.0.1:4200/': { dir: 'ltr' },
        'http://127.0.0.1:4200/?lang=en': { dir: 'ltr', readyCount: 2 },
        'http://127.0.0.1:4200/?lang=ar': { dir: 'rtl', readyCount: 1 },
      }),
    });
    expect(result.status).toBe('detected');
    expect(result.wording).toBeUndefined();
  });

  it('refuses a redirect that leaves the origin', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready,
      prober: scripted({ 'http://127.0.0.1:4200/': { finalUrl: 'http://127.0.0.1:4300/', dir: 'ltr' } }),
    });
    expect(result.status).toBe('manual-required');
    expect(result.probes[0]).toMatchObject({ ok: false, reason: 'REDIRECT_LEFT_ORIGIN' });
  });

  it('refuses non-loopback, credentialed or non-http URLs before any probe', async () => {
    let calls = 0;
    const prober: Prober = async () => { calls++; return { ok: false, reason: 'x' }; };
    for (const baseUrl of ['https://example.com/', 'http://user:pw@127.0.0.1:4200/', 'file:///etc/passwd', 'http://192.168.1.10:4200/']) {
      const result = await detectDirection({ baseUrl, readySelector: ready, prober });
      expect(result.status, baseUrl).toBe('manual-required');
    }
    expect(calls).toBe(0);
    expect(isLoopbackHttpUrl('http://localhost:4200/')).toBe(true);
  });

  it('rejects undeclared-looking or malformed declared parameters', async () => {
    const result = await detectDirection({ baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, declaredParams: { 'bad name': 'x' }, prober: scripted({}) });
    expect(result.status).toBe('manual-required');
    expect(result.reason).toMatch(/not allowed/);
  });

  it('enforces the probe budget and reports it', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, maxProbes: 2,
      prober: scripted({ 'http://127.0.0.1:4200/': { dir: 'ltr' } }),
    });
    expect(result.probes.length).toBeLessThanOrEqual(2);
    expect(result.status).toBe('manual-required');
  });

  it('turns a throwing prober into a failed probe, not an exception', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready,
      prober: async () => { throw new Error('boom'); },
    });
    expect(result.status).toBe('manual-required');
    expect(result.probes[0]).toMatchObject({ ok: false, reason: 'boom' });
  });

  it('stops at the overall deadline and marks the remaining work as timed out', async () => {
    const result = await detectDirection({
      baseUrl: 'http://127.0.0.1:4200/', readySelector: ready, timeoutMs: 30,
      prober: (url, signal) => new Promise<ProbeResult>(resolve => {
        const timer = setTimeout(() => resolve({ ok: true, finalUrl: url, dir: 'ltr', readyCount: 1, ready: true }), 200);
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve({ ok: false, reason: 'DETECTION_TIMEOUT' }); });
      }),
    });
    expect(result.status).toBe('manual-required');
    expect(result.probes.some(p => p.reason === 'DETECTION_TIMEOUT')).toBe(true);
  });
});

describe('browser probe (real Chromium, disposable fixture server)', () => {
  let server: Server;
  let origin: string;
  const requests: Array<{ method: string; url: string }> = [];
  let hangingRequests = 0;

  const page = (dir: string, label: string) => `<!doctype html><html lang="en" dir="${dir}"><head><meta charset="utf-8"><title>${label}</title></head><body><main id="app">${label}</main></body></html>`;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      requests.push({ method: req.method ?? 'GET', url: req.url ?? '/' });
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (body: string, status = 200) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
      if (url.pathname === '/lang') {
        // Runtime direction set from ?lang, as an application's own effect would.
        return send(page(url.searchParams.get('lang') === 'ar' ? 'rtl' : 'ltr', 'lang-fixture'));
      }
      if (url.pathname === '/en/page' || url.pathname === '/ar/page') {
        return send(page(url.pathname.startsWith('/ar') ? 'rtl' : 'ltr', 'locale-path-fixture'));
      }
      if (url.pathname === '/none') return send(page('ltr', 'no-switching-fixture'));
      if (url.pathname === '/demo') {
        const gated = url.searchParams.get('demo') === 'unmigrated-rtl';
        return send(page(gated && url.searchParams.get('lang') === 'ar' ? 'rtl' : 'ltr', 'demo-fixture'));
      }
      if (url.pathname === '/hang') { hangingRequests++; return; }
      if (url.pathname === '/leave') { res.writeHead(302, { location: 'http://localhost:1/elsewhere' }); return res.end(); }
      res.writeHead(404); res.end('missing');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('simple ?lang=en / ?lang=ar in real Chromium: direction verified with the visual-review wording', async () => {
    requests.length = 0;
    const browser = await createBrowserProber({ readySelector: ready });
    try {
      const result = await detectDirection({ baseUrl: `${origin}/lang`, readySelector: ready, prober: browser.prober });
      expect(result.status).toBe('direction-verified');
      expect(result.wording).toBe(DIRECTION_WORDING);
      expect(result.rtlUrl).toBe(`${origin}/lang?lang=ar`);
    } finally { await browser.close(); }
    expect(requests.every(r => r.method === 'GET')).toBe(true);
  });

  it('/en and /ar locale paths in real Chromium', async () => {
    const browser = await createBrowserProber({ readySelector: ready });
    try {
      const result = await detectDirection({ baseUrl: `${origin}/en/page`, readySelector: ready, prober: browser.prober });
      expect(result.status).toBe('direction-verified');
      expect(result.mechanism?.kind).toBe('path');
      expect(result.rtlUrl).toBe(`${origin}/ar/page`);
    } finally { await browser.close(); }
  });

  it('an application with no direction switching is not verified, and the probe list shows what was tried', async () => {
    const browser = await createBrowserProber({ readySelector: ready });
    try {
      const result = await detectDirection({ baseUrl: `${origin}/none`, readySelector: ready, prober: browser.prober });
      expect(result.status).toBe('manual-required');
      expect(result.probes.length).toBeGreaterThan(1);
    } finally { await browser.close(); }
  });

  it('Atlas-style gate: without the declared demo parameter the switch is not verified; with it, direction is verified', async () => {
    const browser = await createBrowserProber({ readySelector: ready });
    try {
      const without = await detectDirection({ baseUrl: `${origin}/demo`, readySelector: ready, prober: browser.prober });
      expect(without.status).toBe('manual-required');
      const withDemo = await detectDirection({ baseUrl: `${origin}/demo`, readySelector: ready, declaredParams: { demo: 'unmigrated-rtl' }, prober: browser.prober });
      expect(withDemo.status).toBe('direction-verified');
      expect(withDemo.rtlUrl).toBe(`${origin}/demo?demo=unmigrated-rtl&lang=ar`);
    } finally { await browser.close(); }
  });

  it('a hanging page times out per probe, is reported, and its context is released', async () => {
    const opened: number[] = [];
    let closedContexts = 0;
    const { chromium } = await import('@playwright/test');
    const browser = await createBrowserProber({
      readySelector: ready, probeTimeoutMs: 800,
      launch: async () => {
        const real = await chromium.launch({ headless: true });
        const newContext = real.newContext.bind(real);
        real.newContext = (async (options?: Parameters<typeof newContext>[0]) => {
          opened.push(1);
          const context = await newContext(options);
          const close = context.close.bind(context);
          context.close = (async () => { closedContexts++; return close(); }) as typeof context.close;
          return context;
        }) as typeof real.newContext;
        return real;
      },
    });
    const before = hangingRequests;
    const started = Date.now();
    try {
      const result = await detectDirection({ baseUrl: `${origin}/hang`, readySelector: ready, prober: browser.prober, timeoutMs: 20_000 });
      expect(result.status).toBe('manual-required');
      expect(result.probes[0]).toMatchObject({ ok: false });
      expect(hangingRequests).toBeGreaterThan(before);
    } finally { await browser.close(); }
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(closedContexts).toBe(opened.length);
  });

  it('a redirect to another origin is refused in real Chromium', async () => {
    const browser = await createBrowserProber({ readySelector: ready });
    try {
      const result = await detectDirection({ baseUrl: `${origin}/leave`, readySelector: ready, prober: browser.prober });
      expect(result.status).toBe('manual-required');
      expect(result.probes[0]).toMatchObject({ ok: false });
    } finally { await browser.close(); }
  });
});
