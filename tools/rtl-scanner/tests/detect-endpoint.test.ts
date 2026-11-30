import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DashboardSession, type DetectRequest } from '../src/dashboard-session.js';
import type { DetectionResult } from '../src/locale-detection.js';

// M2: POST /guided/detect. Same-origin, session secret, validated input, single flight. The detector is stubbed here;
// the algorithm and the Chromium probe are covered by locale-detection.test.ts.

const PAGE = '<!doctype html><html><body><main>report</main></body></html>';
const sessions: DashboardSession[] = [];

async function session(detect?: (input: DetectRequest) => Promise<DetectionResult>): Promise<DashboardSession> {
  const dir = await mkdtemp(join(tmpdir(), 'rtl-detect-endpoint-'));
  await writeFile(join(dir, 'rtl-report-dashboard.html'), PAGE);
  const s = new DashboardSession({
    dashboardDir: dir,
    port: 0,
    guided: {
      root: dir,
      discover: async () => { throw new Error('discovery is not used by the detect endpoint'); },
      ...(detect ? { detect } : {}),
    },
  });
  await s.listen();
  sessions.push(s);
  return s;
}

async function secretOf(s: DashboardSession): Promise<string> {
  const html = await (await fetch(s.url)).text();
  const match = /window\.__RTL_PREVIEW_SESSION__=(\{.*?\});<\/script>/.exec(html);
  if (!match) throw new Error('no session config in page');
  return JSON.parse(match[1]).secret as string;
}

function post(s: DashboardSession, body: unknown, headers: Record<string, string> = {}) {
  const origin = `http://127.0.0.1:${new URL(s.url).port}`;
  return fetch(`${origin}/guided/detect`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const result = (status: DetectionResult['status']): DetectionResult => ({ status, reason: 'stub', declaredParams: {}, probes: [] });

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.end();
});

describe('POST /guided/detect', () => {
  it('is not offered when no detector is configured', async () => {
    const s = await session();
    const secret = await secretOf(s);
    const response = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' }, { 'x-rtl-session': secret });
    expect(response.status).toBe(404);
  });

  it('refuses requests without the session secret or from another origin', async () => {
    const s = await session(async () => result('direction-verified'));
    const noSecret = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' });
    expect(noSecret.status).toBe(403);
    const origin = `http://127.0.0.1:${new URL(s.url).port}`;
    const secret = await secretOf(s);
    const wrongOrigin = await fetch(`${origin}/guided/detect`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example', 'x-rtl-session': secret }, body: '{}' });
    expect(wrongOrigin.status).toBe(403);
    const crossSite = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' }, { 'x-rtl-session': secret, 'sec-fetch-site': 'cross-site' });
    expect(crossSite.status).toBe(403);
  });

  it('answers only POST', async () => {
    const s = await session(async () => result('direction-verified'));
    const response = await fetch(`${s.url.replace('/rtl-report-dashboard.html', '')}/guided/detect`);
    expect(response.status).toBe(405);
  });

  it('returns the detector result to an authorised request, and passes the validated input through', async () => {
    let received: DetectRequest | undefined;
    const s = await session(async input => { received = input; return result('direction-verified'); });
    const secret = await secretOf(s);
    const response = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '  #app  ', declaredParams: { demo: 'unmigrated-rtl' } }, { 'x-rtl-session': secret });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'direction-verified' });
    expect(received).toEqual({ baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app', declaredParams: { demo: 'unmigrated-rtl' } });
  });

  it('rejects invalid input before running any detection', async () => {
    let calls = 0;
    const s = await session(async () => { calls++; return result('detected'); });
    const secret = await secretOf(s);
    const cases: unknown[] = [
      'not json{',
      [],
      { baseUrl: 'https://example.com/', readySelector: '#app' },
      { baseUrl: 'http://192.168.0.5/', readySelector: '#app' },
      { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app', declaredParams: { 'bad name': 'x' } },
      { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app', declaredParams: { demo: 42 } },
    ];
    for (const body of cases) {
      const response = await post(s, body, { 'x-rtl-session': secret });
      expect([400, 422], JSON.stringify(body)).toContain(response.status);
    }
    expect(calls).toBe(0);
  });

  it('allows one detection at a time; a second request while one runs gets 409', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const s = await session(async () => { await gate; return result('detected'); });
    const secret = await secretOf(s);
    const first = post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' }, { 'x-rtl-session': secret });
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' }, { 'x-rtl-session': secret });
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });

  it('reports a detector failure as a generic error, not a stack trace', async () => {
    const s = await session(async () => { throw new Error('secret internal detail'); });
    const secret = await secretOf(s);
    const response = await post(s, { baseUrl: 'http://127.0.0.1:4200/', readySelector: '#app' }, { 'x-rtl-session': secret });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).toContain('DETECTION_FAILED');
    expect(text).not.toContain('secret internal detail');
  });
});
