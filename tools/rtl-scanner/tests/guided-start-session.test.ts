import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DashboardSession } from '../src/dashboard-session.js';
import type { GuidedAnswers, GuidedPlan, GuidedPlanResult } from '../src/guided-setup.js';
import type { ServiceResult } from '../src/preview-services.js';

// The approval gate for a guided start: nothing runs before the user approves the exact plan shown, a changed plan needs
// a new approval, and the services a start creates are released when the session ends.

const answers: GuidedAnswers = { application: 'invoicing', ltrRoute: '/?lang=en', rtlRoute: '/?lang=ar', readySelector: '.brand' };
const plan: GuidedPlan = {
  application: 'invoicing',
  script: 'dev',
  command: 'npm run dev -- --host 127.0.0.1 --port 4220 --strictPort',
  port: 4220,
  origin: 'http://127.0.0.1:4220',
  configText: '{"schemaVersion":1}',
  configDigest: 'a'.repeat(64),
  path: '/',
  ltrRoute: answers.ltrRoute,
  rtlRoute: answers.rtlRoute,
  readySelector: answers.readySelector,
  writes: ['Runtime preview configuration under .rtl-preview/ in the project.'],
};

async function session(options: { plan?: GuidedPlanResult; run?: (p: GuidedPlan, signal: AbortSignal) => Promise<ServiceResult> }) {
  const dir = await mkdtemp(join(tmpdir(), 'rtl-guided-start-'));
  await writeFile(join(dir, 'rtl-report-dashboard.html'), '<!doctype html><html><body><main>report</main></body></html>');
  const s = new DashboardSession({
    dashboardDir: dir,
    port: 0,
    guided: {
      root: dir,
      discover: async () => ({ packageManager: 'npm', packageManagerAssumed: false, workspace: 'nx', existingPreviewConfig: false, needsSelection: false, applications: [{ name: 'invoicing', root: 'apps/invoicing', framework: 'vite', viteConfig: 'apps/invoicing/vite.config.ts', entry: 'apps/invoicing/src/main.tsx', declaredPort: 4200, devScript: { name: 'dev', command: 'nx run invoicing:dev', source: 'workspace' }, missing: ['RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'] }] }),
      plan: async () => options.plan ?? { ok: true, plan },
      run: options.run ?? (async () => ({ state: 'ready', stop: async () => 'released' }) as unknown as ServiceResult),
    },
  });
  await s.listen();
  // The CLI sets this for an unsupported project before the dashboard is shown.
  s.setInitial('unsupported', { code: 'PREVIEW_CONFIGURATION_MISSING', message: 'No rtl-preview.config.json.' });
  const origin = `http://127.0.0.1:${new URL(s.url).port}`;
  const html = await (await fetch(s.url)).text();
  const secret = JSON.parse(/window\.__RTL_PREVIEW_SESSION__=(\{.*?\});<\/script>/.exec(html)?.[1] ?? '{}').secret as string;
  const headers = { origin, 'x-rtl-session': secret, 'content-type': 'application/json' };
  return { s, origin, secret, headers };
}

async function saveAnswers(f: Awaited<ReturnType<typeof session>>) {
  return fetch(`${f.origin}/guided/setup`, { method: 'POST', headers: f.headers, body: JSON.stringify(answers) });
}

async function start(f: Awaited<ReturnType<typeof session>>, body: unknown, headers: Record<string, string> = f.headers) {
  return fetch(`${f.origin}/guided/start`, { method: 'POST', headers, body: JSON.stringify(body) });
}

describe('guided start approval', () => {
  it('does not start anything without saved answers', async () => {
    let ran = false;
    const f = await session({ run: async () => { ran = true; return { state: 'ready', stop: async () => 'released' } as unknown as ServiceResult; } });
    try {
      expect((await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' })).status).toBe(409);
      expect(ran).toBe(false);
    } finally { await f.s.end(); }
  });

  it('refuses a start that was not approved, and reports the plan again', async () => {
    let ran = false;
    const f = await session({ run: async () => { ran = true; return { state: 'ready', stop: async () => 'released' } as unknown as ServiceResult; } });
    try {
      await saveAnswers(f);
      const response = await start(f, { digest: plan.configDigest });
      expect(response.status).toBe(409);
      const body = await response.json() as { error: string; plan: { command: string } };
      expect(body).toMatchObject({ error: 'PLAN_NOT_APPROVED', plan: { command: plan.command } });
      expect(ran).toBe(false);
      expect(f.s.status().state).toBe('unsupported');
    } finally { await f.s.end(); }
  });

  it('refuses an approval for a plan that has changed since it was shown', async () => {
    let ran = false;
    const f = await session({ run: async () => { ran = true; return { state: 'ready', stop: async () => 'released' } as unknown as ServiceResult; } });
    try {
      await saveAnswers(f);
      expect((await start(f, { digest: 'b'.repeat(64), confirm: 'START_APPROVED' })).status).toBe(409);
      expect(ran).toBe(false);
    } finally { await f.s.end(); }
  });

  it('starts only the approved plan, and reports ready only after the run succeeds', async () => {
    const seen: GuidedPlan[] = [];
    const f = await session({ run: async p => { seen.push(p); return { state: 'ready', stop: async () => 'released' } as unknown as ServiceResult; } });
    try {
      await saveAnswers(f);
      expect((await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' })).status).toBe(202);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(seen.map(p => p.command)).toEqual([plan.command]);
      expect(f.s.status().state).toBe('ready');
    } finally { await f.s.end(); }
  });

  it('reports a failed run as a startup failure with its message, and offers no silent retry', async () => {
    const f = await session({ run: async () => ({ state: 'startup_failed', failure: { code: 'ORIGINAL_PREVIEW_STARTUP_FAILED', message: 'The dev server exited.' }, stop: async () => 'not-held' }) as unknown as ServiceResult });
    try {
      await saveAnswers(f);
      await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' });
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(f.s.status()).toMatchObject({ state: 'startup_failed', failure: { message: 'The dev server exited.' } });
    } finally { await f.s.end(); }
  });

  it('refuses a request without the page origin or the session secret', async () => {
    const f = await session({});
    try {
      await saveAnswers(f);
      expect((await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' }, { 'content-type': 'application/json' })).status).toBe(403);
      expect((await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' }, { ...f.headers, origin: 'http://evil.example' })).status).toBe(403);
    } finally { await f.s.end(); }
  });

  it('shows the plan refusal reasons and starts nothing when the plan is no longer valid', async () => {
    let ran = false;
    const f = await session({ plan: { ok: false, errors: ['The LTR and RTL routes must show the same page path.'] }, run: async () => { ran = true; return { state: 'ready', stop: async () => 'released' } as unknown as ServiceResult; } });
    try {
      await saveAnswers(f);
      const response = await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' });
      expect(response.status).toBe(422);
      expect(ran).toBe(false);
    } finally { await f.s.end(); }
  });

  it('releases the services of a ready preview when the session ends', async () => {
    let stopped = 0;
    const f = await session({ run: async () => ({ state: 'ready', stop: async () => { stopped += 1; return 'released'; } }) as unknown as ServiceResult });
    await saveAnswers(f);
    await start(f, { digest: plan.configDigest, confirm: 'START_APPROVED' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(f.s.status().state).toBe('ready');
    await f.s.end();
    expect(stopped).toBe(1);
  });
});
