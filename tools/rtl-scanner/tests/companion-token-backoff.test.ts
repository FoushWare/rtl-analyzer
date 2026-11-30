import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { DashboardSession } from '../src/dashboard-session.js';

// Regression: while the companion is not ready, every companion request from the page used to request a new session
// token, which produced one 409 per fetch. The page guard now allows one token request at a time, with a cooldown after
// a failure. This runs the real page guard in jsdom against a counting fetch stub.

const PAGE = '<!doctype html><html><head></head><body><main>report</main></body></html>';

async function pageHtml(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'rtl-token-backoff-'));
  await writeFile(join(dir, 'rtl-report-dashboard.html'), PAGE);
  const session = new DashboardSession({ dashboardDir: dir, port: 0 });
  await session.listen();
  try { return await (await fetch(session.url)).text(); } finally { await session.end(); }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('companion token requests while the companion is not ready', () => {
  it('sends one token request for a burst of companion fetches, then one more after the cooldown', async () => {
    const html = await pageHtml();
    const companionOrigin = 'http://127.0.0.1:4318';
    const tokenCalls: string[] = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:4320/rtl-report-dashboard.html',
      beforeParse(window) {
        window.fetch = (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
          if (url.includes('/preview/companion-session')) {
            tokenCalls.push(url);
            // The same answer the dashboard gives while the companion is not ready.
            return Promise.resolve(new Response(JSON.stringify({ error: 'COMPANION_NOT_READY' }), { status: 409 }));
          }
          // The companion itself is unreachable.
          return Promise.reject(new TypeError('fetch failed: ERR_CONNECTION_REFUSED'));
        };
      },
    });
    try {
      const win = dom.window as unknown as { fetch: (input: string) => Promise<unknown>; __RTL_PREVIEW_SESSION__?: { companionOrigin?: string } };
      expect(win.__RTL_PREVIEW_SESSION__?.companionOrigin).toBe(companionOrigin);
      // A burst, as a dashboard does when several panels refresh at once.
      const burst = Array.from({ length: 50 }, () => win.fetch(`${companionOrigin}/review/progress`).catch(() => undefined));
      await Promise.all(burst);
      expect(tokenCalls.length).toBe(1);
      // After the cooldown (starts at 500 ms), one new attempt is allowed; no more than that.
      await sleep(600);
      await win.fetch(`${companionOrigin}/health`).catch(() => undefined);
      expect(tokenCalls.length).toBe(2);
    } finally {
      dom.window.close();
    }
  });

  it('a request made during the cooldown waits for the token and carries it once the companion is ready', async () => {
    const html = await pageHtml();
    const companionOrigin = 'http://127.0.0.1:4318';
    let tokenRequests = 0;
    const companionHeaders: Array<string | null> = [];
    const dom = new JSDOM(html, {
      runScripts: 'dangerously',
      url: 'http://127.0.0.1:4320/rtl-report-dashboard.html',
      beforeParse(window) {
        window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
          if (url.includes('/preview/companion-session')) {
            tokenRequests += 1;
            // Not ready on the first ask; ready on the second.
            return Promise.resolve(tokenRequests === 1
              ? new Response(JSON.stringify({ error: 'COMPANION_NOT_READY' }), { status: 409 })
              : new Response(JSON.stringify({ token: 'token-after-ready' }), { status: 200 }));
          }
          companionHeaders.push(new Headers(init?.headers).get('x-rtl-companion-session'));
          return Promise.resolve(new Response('{}', { status: 200 }));
        };
      },
    });
    try {
      const win = dom.window as unknown as { fetch: (input: string, init?: RequestInit) => Promise<Response> };
      // First request starts the failed attempt; the second arrives during the cooldown.
      await win.fetch(`${companionOrigin}/review/progress`).catch(() => undefined);
      await win.fetch(`${companionOrigin}/review/progress`);
      expect(tokenRequests).toBe(2);
      // The request sent after the cooldown carries the token; nothing was sent without one after the companion was ready.
      expect(companionHeaders[companionHeaders.length - 1]).toBe('token-after-ready');
    } finally {
      dom.window.close();
    }
  });
});
