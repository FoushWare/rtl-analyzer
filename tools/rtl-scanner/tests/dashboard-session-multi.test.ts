import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DashboardSession } from '../src/dashboard-session.js';
import { ApplicationRuntimeSet } from '../src/preview-applications.js';
import { planGuidedStartSet, type GuidedAnswers } from '../src/guided-setup.js';
import type { ReleaseOutcome, ServiceOptions, ServiceResult } from '../src/preview-services.js';
import type { DiscoveryReport } from '../src/preview-discovery.js';

// B2 through the dashboard: a two-application selection is approved as one digest, started, partially failed, retried for
// the failed application only, and stopped one application at a time. The companion is replaced by a fake start.

const PAGE = '<!doctype html><html><body><main>report</main></body></html>';
const app = (name: string): DiscoveryReport['applications'][number] => ({
  name, root: `apps/${name}`, framework: 'vite', viteConfig: `apps/${name}/vite.config.ts`, entry: `apps/${name}/src/main.tsx`, missing: [],
  devScript: { name: 'dev', command: `nx run ${name}:dev`, source: 'workspace' },
});
const report: DiscoveryReport = { packageManager: 'npm', packageManagerAssumed: false, workspace: 'nx', existingPreviewConfig: false, needsSelection: true, applications: [app('invoicing'), app('procurement')] };
const answers: GuidedAnswers[] = [
  { application: 'invoicing', ltrRoute: '/invoices?lang=en', rtlRoute: '/invoices?lang=ar', readySelector: '.invoices' },
  { application: 'procurement', ltrRoute: '/orders?lang=en', rtlRoute: '/orders?lang=ar', readySelector: '.orders' },
];

async function session(failing: Set<string>) {
  const dir = await mkdtemp(join(tmpdir(), 'rtl-multi-'));
  await writeFile(join(dir, 'rtl-report-dashboard.html'), PAGE);
  const releases: string[] = [];
  const started: string[] = [];
  const start = async (opts: ServiceOptions): Promise<ServiceResult> => {
    const application = opts.application ?? '';
    started.push(application);
    if (failing.has(application)) return { state: 'startup_failed', failure: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED', message: `${application} port busy` }, stop: async () => 'not-held' };
    return { state: 'ready', companion: { origin: 'http://127.0.0.1:4318', bootstrap: 'b' }, stop: async (): Promise<ReleaseOutcome> => { releases.push(application); return 'released'; } };
  };
  const s = new DashboardSession({
    dashboardDir: dir,
    port: 0,
    guided: {
      root: '/project',
      discover: async () => report,
      multi: {
        plan: async selected => planGuidedStartSet(report, '/project', selected, { probePort: async () => true }, async () => ({ eligible: true })),
        createRuntime: set => new ApplicationRuntimeSet({ base: { root: '/project', reportPath: '/out/r.json', logDir: '/out', companionEntry: '/dist/preview-cli.js' }, configText: set.configText, applications: set.plans.map(p => p.application.toLowerCase()), }, { start, health: async () => null }),
      },
    },
  });
  await s.listen();
  const origin = `http://127.0.0.1:${new URL(s.url).port}`;
  const html = await (await fetch(s.url)).text();
  const secret = JSON.parse(/window\.__RTL_PREVIEW_SESSION__=(\{.*?\});<\/script>/.exec(html)![1]).secret as string;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${origin}${path}`, { method: 'POST', headers: { origin, 'x-rtl-session': secret, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const status = async () => (await fetch(`${origin}/preview/status`)).json() as Promise<{ state: string; applications?: { application: string; state: string }[] }>;
  const settle = async () => { for (let i = 0; i < 200; i++) { const s0 = await status(); if (s0.state !== 'starting') return s0; await new Promise(r => setTimeout(r, 5)); } throw new Error('startup did not settle'); };
  return { s, post, status, settle, releases, started, origin };
}

describe('dashboard session, multi-application plan (B2)', () => {
  it('approves one digest for the selection, then reports partial failure with the other application ready', async () => {
    const failing = new Set(['procurement']);
    const t = await session(failing);
    expect((await t.post('/guided/setup', { applications: answers })).status).toBe(200);
    const view = await (await fetch(`${t.origin}/guided/setup`)).json() as { planSet: { configDigest: string; plans: { application: string }[] } };
    expect(view.planSet.plans.map(p => p.application)).toEqual(['invoicing', 'procurement']);

    expect((await t.post('/guided/start', { digest: 'stale', confirm: 'START_APPROVED' })).status).toBe(409);
    expect((await t.post('/guided/start', { digest: view.planSet.configDigest, confirm: 'START_APPROVED' })).status).toBe(202);

    const settled = await t.settle();
    expect(settled.state).toBe('startup_failed');
    expect(settled.applications).toEqual([
      expect.objectContaining({ application: 'invoicing', state: 'ready' }),
      expect.objectContaining({ application: 'procurement', state: 'failed' }),
    ]);
    await t.s.end();
    expect(t.releases).toEqual(['invoicing']);
  });

  it('retry restarts only the failed application, and stop one releases only its lease', async () => {
    const failing = new Set(['procurement']);
    const t = await session(failing);
    await t.post('/guided/setup', { applications: answers });
    const view = await (await fetch(`${t.origin}/guided/setup`)).json() as { planSet: { configDigest: string } };
    await t.post('/guided/start', { digest: view.planSet.configDigest, confirm: 'START_APPROVED' });
    await t.settle();

    failing.delete('procurement');
    expect((await t.post('/preview/retry', {})).status).toBe(202);
    const retried = await t.settle();
    expect(retried.state).toBe('ready');
    expect(t.started.filter(a => a === 'invoicing')).toHaveLength(1);

    const stop = await t.post('/preview/application/stop', { application: 'procurement' });
    expect(stop.status).toBe(200);
    expect(t.releases).toEqual(['procurement']);
    const after = await t.status();
    expect(after.applications).toEqual([
      expect.objectContaining({ application: 'invoicing', state: 'ready' }),
      expect.objectContaining({ application: 'procurement', state: 'stopped' }),
    ]);
    expect((await t.post('/preview/application/stop', { application: 'shop' })).status).toBe(422);
    // A stopped application of a ready set is restarted by Retry; the running one is not started again.
    expect((await t.post('/preview/retry', {})).status).toBe(202);
    const restarted = await t.settle();
    expect(restarted.state).toBe('ready');
    expect(t.started.filter(a => a === 'invoicing')).toHaveLength(1);
    expect(t.started.filter(a => a === 'procurement')).toHaveLength(3);
    await t.s.end();
    // procurement was released by the stop, then again at session end (after Retry restarted it); invoicing once.
    expect(t.releases.filter(a => a === 'invoicing')).toHaveLength(1);
    expect(t.releases.filter(a => a === 'procurement')).toHaveLength(2);
  });

  it('per-application Retry restarts only the named application, and each status carries its approved address', async () => {
    const failing = new Set(['invoicing', 'procurement']);
    const t = await session(failing);
    expect((await (await fetch(`${t.origin}/guided/setup`)).json() as { multi: boolean }).multi).toBe(true);
    await t.post('/guided/setup', { applications: answers });
    const view = await (await fetch(`${t.origin}/guided/setup`)).json() as { planSet: { configDigest: string; plans: { application: string; origin: string }[] } };
    await t.post('/guided/start', { digest: view.planSet.configDigest, confirm: 'START_APPROVED' });
    const settled = await t.settle();
    expect(settled.applications?.map(a => a.state)).toEqual(['failed', 'failed']);
    for (const application of settled.applications as { application: string; origin?: string }[]) {
      expect(application.origin).toBe(view.planSet.plans.find(plan => plan.application === application.application)!.origin);
    }
    failing.delete('procurement');
    expect((await t.post('/preview/application/retry', { application: 'shop' })).status).toBe(422);
    expect((await t.post('/preview/application/retry', { application: 'procurement' })).status).toBe(202);
    const after = await t.settle();
    // invoicing was not retried: it is still failed, and procurement is the only application that started again.
    expect(after.applications?.map(a => a.state)).toEqual(['failed', 'ready']);
    expect(t.started.filter(a => a === 'invoicing')).toHaveLength(1);
    expect(t.started.filter(a => a === 'procurement')).toHaveLength(2);
    // A running application cannot be retried.
    expect((await t.post('/preview/application/retry', { application: 'procurement' })).body).toMatchObject({ error: 'RETRY_NOT_AVAILABLE' });
    await t.s.end();
  });

  it('refuses a duplicated selection when it is saved, and starts nothing', async () => {
    const t = await session(new Set());
    // A duplicated selection is refused when it is saved, so nothing is approvable and nothing starts.
    expect((await t.post('/guided/setup', { applications: [answers[0], answers[0]] })).status).toBe(422);
    expect((await t.post('/guided/start', { digest: 'x', confirm: 'START_APPROVED' })).body).toMatchObject({ error: 'ANSWERS_REQUIRED' });
    expect(t.started).toEqual([]);
    await t.s.end();
  });
});
