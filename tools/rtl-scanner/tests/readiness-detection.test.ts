import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  candidatePasses, createBrowserReadinessProber, detectReadiness, READINESS_CANDIDATES,
  type CandidateObservation, type ReadinessProber,
} from '../src/readiness-detection.js';

// A1 (v0.8.0): readiness is verified by observation, never assumed. The browser fixtures are real pages served from a
// disposable local server; the scripted tests pin the decision rules.

const obs = (selector: string, patch: Partial<CandidateObservation> = {}): CandidateObservation =>
  ({ selector, matches: 1, visible: true, hasContent: true, ...patch });

describe('readiness decision rules (scripted)', () => {
  it('a candidate passes only with a match, a visible box and real content', () => {
    expect(candidatePasses(obs('#root > *'))).toBe(true);
    expect(candidatePasses(obs('#root > *', { matches: 0 }))).toBe(false);
    expect(candidatePasses(obs('#root > *', { visible: false }))).toBe(false);
    expect(candidatePasses(obs('#root > *', { hasContent: false }))).toBe(false);
    expect(candidatePasses(undefined)).toBe(false);
  });

  it('verifies the first candidate that passes in every load, in fixed order', async () => {
    const prober: ReadinessProber = async (url) => ({
      url, ok: true,
      observations: READINESS_CANDIDATES.map(selector => obs(selector, { matches: selector === '#app > *' || selector === 'main' ? 1 : 0 })),
    });
    const result = await detectReadiness({ urls: ['http://127.0.0.1:4200/', 'http://127.0.0.1:4200/?lang=ar'], prober });
    expect(result).toMatchObject({ status: 'verified', selector: '#app > *' });
  });

  it('does not verify a candidate that passes in one load but not the other', async () => {
    const prober: ReadinessProber = async (url) => ({
      url, ok: true,
      observations: READINESS_CANDIDATES.map(selector => obs(selector, { matches: url.includes('ar') ? 0 : 1 })),
    });
    const result = await detectReadiness({ urls: ['http://127.0.0.1:4200/', 'http://127.0.0.1:4200/?lang=ar'], prober });
    expect(result.status).toBe('not-verified');
  });

  it('never verifies when a page cannot be loaded, and refuses non-loopback pages before probing', async () => {
    let calls = 0;
    const prober: ReadinessProber = async url => { calls++; return { url, ok: false, reason: 'PROBE_TIMEOUT' }; };
    const failed = await detectReadiness({ urls: ['http://127.0.0.1:4200/'], prober });
    expect(failed.status).toBe('not-verified');
    const remote = await detectReadiness({ urls: ['https://example.com/'], prober });
    expect(remote.status).toBe('not-verified');
    expect(calls).toBe(1);
  });

  it('never assumes #root > * : with no passing candidate the result is not verified', async () => {
    const prober: ReadinessProber = async url => ({ url, ok: true, observations: READINESS_CANDIDATES.map(s => obs(s, { matches: 0 })) });
    const result = await detectReadiness({ urls: ['http://127.0.0.1:4200/'], prober });
    expect(result.status).toBe('not-verified');
    expect(result.reason).toMatch(/Enter a ready selector/);
  });
});

describe('readiness in real Chromium (disposable fixture server)', { timeout: 120_000 }, () => {
  let server: Server;
  let origin: string;

  const page = (body: string, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>fixture</title></head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const send = (html: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
      if (url.pathname === '/client-rendered') return send(page('<div id="root"></div>', "setTimeout(function(){document.getElementById('root').innerHTML='<main><h1>Invoices</h1><p>Rows</p></main>';},50)"));
      if (url.pathname === '/static-content') return send(page('<div id="root"><header>Brand</header></div>'));
      if (url.pathname === '/empty-root') return send(page('<div id="root"></div>'));
      if (url.pathname === '/hidden-content') return send(page('<div id="root"><p style="display:none">Hidden</p></div>'));
      if (url.pathname === '/app-root') return send(page('<div id="app"><h1>App</h1></div>'));
      if (url.pathname === '/one-language') {
        const ar = url.searchParams.get('lang') === 'ar';
        return send(page(ar ? '<div id="root"></div>' : '<div id="root"><p>English</p></div>'));
      }
      res.writeHead(404); res.end('missing');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  it('verifies the root children of a client-rendered application after it mounts', async () => {
    const browser = await createBrowserReadinessProber();
    try {
      const result = await detectReadiness({ urls: [`${origin}/client-rendered`], prober: browser.prober });
      expect(result).toMatchObject({ status: 'verified', selector: '#root > *' });
    } finally { await browser.close(); }
  });

  it('verifies a root whose children are static content, and does not assume the selector when nothing is rendered', async () => {
    const browser = await createBrowserReadinessProber();
    try {
      const ok = await detectReadiness({ urls: [`${origin}/static-content`], prober: browser.prober });
      expect(ok).toMatchObject({ status: 'verified', selector: '#root > *' });
      const empty = await detectReadiness({ urls: [`${origin}/empty-root`], prober: browser.prober });
      expect(empty.status).toBe('not-verified');
    } finally { await browser.close(); }
  });

  it('does not verify hidden content as ready', async () => {
    const browser = await createBrowserReadinessProber();
    try {
      const result = await detectReadiness({ urls: [`${origin}/hidden-content`], prober: browser.prober });
      expect(result.status).toBe('not-verified');
    } finally { await browser.close(); }
  });

  it('verifies a different root (#app) when that is what the page uses', async () => {
    const browser = await createBrowserReadinessProber();
    try {
      const result = await detectReadiness({ urls: [`${origin}/app-root`], prober: browser.prober });
      expect(result).toMatchObject({ status: 'verified', selector: '#app > *' });
    } finally { await browser.close(); }
  });

  it('a page ready in one language only is not verified across both LTR and RTL', async () => {
    const browser = await createBrowserReadinessProber();
    try {
      const result = await detectReadiness({ urls: [`${origin}/one-language?lang=en`, `${origin}/one-language?lang=ar`], prober: browser.prober });
      expect(result.status).toBe('not-verified');
      expect(result.loads).toHaveLength(2);
    } finally { await browser.close(); }
  });
});
