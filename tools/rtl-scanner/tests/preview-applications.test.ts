import { describe, expect, it } from 'vitest';
import { ApplicationRuntimeSet, type ApplicationSetOptions } from '../src/preview-applications.js';
import type { ReleaseOutcome, ServiceDependencies, ServiceOptions, ServiceResult } from '../src/preview-services.js';
import { planGuidedStartSet } from '../src/guided-setup.js';
import type { DiscoveryReport } from '../src/preview-discovery.js';

// B2/B5: the runtimes of a multi-application plan. A fake companion start stands in for the real companion, so these tests
// prove the state model: partial failure, port conflict, per-application retry, stop one, stop all, and the release rules.

const configText = JSON.stringify({
  schemaVersion: 1,
  applications: {
    invoicing: { originalOrigin: 'http://127.0.0.1:4220', routes: [] },
    procurement: { originalOrigin: 'http://127.0.0.1:4221', routes: [] },
  },
  mappings: [],
});

const base: ApplicationSetOptions['base'] = { root: '/project', reportPath: '/out/rtl-report.json', logDir: '/out', companionEntry: '/dist/preview-cli.js' };
const signal = () => new AbortController().signal;

/** A fake companion start. Each application's behaviour is set by `plan`: ready, or a failure code. Records every call. */
function fakeRuntime(plan: Record<string, 'ready' | { code: string }>, options: { delayMs?: number } = {}) {
  const starts: string[] = [];
  const releases: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const start = async (opts: ServiceOptions): Promise<ServiceResult> => {
    const application = opts.application ?? '';
    starts.push(application);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 0));
    inFlight -= 1;
    const behaviour = plan[application];
    if (behaviour === 'ready') {
      return { state: 'ready', companion: { origin: 'http://127.0.0.1:4318', bootstrap: 'secret' }, stop: async (): Promise<ReleaseOutcome> => { releases.push(application); return 'released'; } };
    }
    return { state: 'startup_failed', failure: { code: behaviour?.code ?? 'ORIGINAL_START_FAILED', message: `${application} did not start` }, stop: async () => 'not-held' };
  };
  return { start, starts, releases, maxInFlight: () => maxInFlight };
}

const healthy: ServiceDependencies['health'] = async () => ({ service: 'rtl-preview-companion' });
const absent: ServiceDependencies['health'] = async () => null;

function set(plan: Record<string, 'ready' | { code: string }>, extra: Partial<ApplicationSetOptions> = {}, options: { delayMs?: number; health?: ServiceDependencies['health'] } = {}) {
  const runtime = fakeRuntime(plan, options);
  const runtimeSet = new ApplicationRuntimeSet({ base, configText, applications: ['invoicing', 'procurement'], ...extra }, { start: runtime.start, health: options.health ?? healthy });
  return { runtimeSet, ...runtime };
}

describe('ApplicationRuntimeSet (B2)', () => {
  it('reports partial failure: the ready application stays ready and the failed one carries its classified failure', async () => {
    const s = set({ invoicing: 'ready', procurement: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED' } });
    const result = await s.runtimeSet.startMissing(signal());
    expect(result.state).toBe('startup_failed');
    expect(s.runtimeSet.statuses()).toEqual([
      { application: 'invoicing', state: 'ready' },
      { application: 'procurement', state: 'failed', failure: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED', message: 'procurement: procurement did not start' } },
    ]);
    // The ready application's lease is held by the result, so the session can release it on stop.
    expect(s.releases).toEqual([]);
    await result.stop();
    expect(s.releases).toEqual(['invoicing']);
  });

  it('a port conflict is reported with the application name; nothing is reassigned silently', async () => {
    const s = set({ invoicing: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED' }, procurement: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED' } });
    const result = await s.runtimeSet.startMissing(signal());
    if (result.state === 'ready') throw new Error('expected a failure');
    expect(result.failure.code).toBe('ORIGINAL_PREVIEW_PORT_OCCUPIED');
    expect(result.failure.message.startsWith('invoicing: ')).toBe(true);
  });

  it('retry restarts only the application that failed; the ready one is not started again', async () => {
    const plan: Record<string, 'ready' | { code: string }> = { invoicing: 'ready', procurement: { code: 'ORIGINAL_START_FAILED' } };
    const s = set(plan);
    await s.runtimeSet.startMissing(signal());
    plan.procurement = 'ready';
    const retried = await s.runtimeSet.startMissing(signal());
    expect(retried.state).toBe('ready');
    expect(s.starts).toEqual(['invoicing', 'procurement', 'procurement']);
    expect(s.runtimeSet.statuses().map(status => status.state)).toEqual(['ready', 'ready']);
  });

  it('stop one releases only that application lease; the other keeps running', async () => {
    const s = set({ invoicing: 'ready', procurement: 'ready' });
    await s.runtimeSet.startMissing(signal());
    expect(await s.runtimeSet.stopOne('procurement')).toBe('released');
    expect(s.releases).toEqual(['procurement']);
    expect(s.runtimeSet.statuses()).toEqual([
      { application: 'invoicing', state: 'ready' },
      { application: 'procurement', state: 'stopped' },
    ]);
    // Stopped applications are restarted by the next attempt; the running one is left alone.
    await s.runtimeSet.startMissing(signal());
    expect(s.starts.filter(a => a === 'invoicing')).toHaveLength(1);
    expect(s.starts.filter(a => a === 'procurement')).toHaveLength(2);
  });

  it('stop all releases every lease the set holds, once, and is safe to repeat', async () => {
    const s = set({ invoicing: 'ready', procurement: 'ready' });
    await s.runtimeSet.startMissing(signal());
    expect(await s.runtimeSet.stopAll()).toBe('released');
    expect(s.releases.sort()).toEqual(['invoicing', 'procurement']);
    expect(await s.runtimeSet.stopAll()).toBe('not-held');
    expect(s.releases).toHaveLength(2);
    expect(s.runtimeSet.statuses().map(status => status.state)).toEqual(['stopped', 'stopped']);
  });

  it('a start that lands after stop all releases what it acquired and records nothing', async () => {
    const s = set({ invoicing: 'ready', procurement: 'ready' }, {}, { delayMs: 20 });
    const attempt = s.runtimeSet.startMissing(signal());
    await new Promise(resolve => setTimeout(resolve, 5));
    await s.runtimeSet.stopAll();
    await attempt;
    // Both starts were in flight together when stop all ran; each releases the lease it acquired and records nothing.
    expect(s.releases.sort()).toEqual(['invoicing', 'procurement']);
    expect(s.runtimeSet.statuses().map(status => status.state)).toEqual(['stopped', 'stopped']);
  });

  it('starts the rest concurrently once the companion answers, and one at a time when it does not', async () => {
    const concurrent = set({ invoicing: 'ready', procurement: 'ready' }, {}, { delayMs: 15, health: healthy });
    await concurrent.runtimeSet.startMissing(signal());
    expect(concurrent.maxInFlight()).toBe(2);
    const sequential = set({ invoicing: 'ready', procurement: 'ready' }, {}, { delayMs: 15, health: absent });
    await sequential.runtimeSet.startMissing(signal());
    expect(sequential.maxInFlight()).toBe(1);
  });

  it('a dependency refusal stops the attempt before any application starts', async () => {
    const s = set({ invoicing: 'ready', procurement: 'ready' }, { prerequisites: async () => ({ code: 'DEPENDENCIES_MISSING', message: 'Install dependencies first.' }) });
    const result = await s.runtimeSet.startMissing(signal());
    expect(s.starts).toEqual([]);
    expect(result.state).toBe('startup_failed');
    if (result.state !== 'startup_failed') return;
    expect(result.failure.code).toBe('DEPENDENCIES_MISSING');
  });

  it('refuses a set with a duplicate or an unconfigured application', () => {
    const runtime = fakeRuntime({});
    expect(() => new ApplicationRuntimeSet({ base, configText, applications: ['invoicing', 'invoicing'] }, { start: runtime.start })).toThrow('APPLICATION_DUPLICATE');
    expect(() => new ApplicationRuntimeSet({ base, configText, applications: ['shop'] }, { start: runtime.start })).toThrow('APPLICATION_NOT_CONFIGURED:shop');
  });

  it('works from an approved plan: each application gets its own start, with the set configuration and digest', async () => {
    const report: DiscoveryReport = {
      packageManager: 'npm', packageManagerAssumed: false, workspace: 'nx', existingPreviewConfig: false, needsSelection: true,
      applications: [
        { name: 'invoicing', root: 'apps/invoicing', framework: 'vite', viteConfig: 'apps/invoicing/vite.config.ts', entry: 'apps/invoicing/src/main.tsx', missing: [], devScript: { name: 'dev', command: 'nx run invoicing:dev', source: 'workspace' } },
        { name: 'procurement', root: 'apps/procurement', framework: 'vite', viteConfig: 'apps/procurement/vite.config.ts', entry: 'apps/procurement/src/main.tsx', missing: [], devScript: { name: 'dev', command: 'nx run procurement:dev', source: 'workspace' } },
      ],
    };
    const plan = await planGuidedStartSet(report, '/project', [
      { application: 'invoicing', ltrRoute: '/a?lang=en', rtlRoute: '/a?lang=ar', readySelector: '.a' },
      { application: 'procurement', ltrRoute: '/b?lang=en', rtlRoute: '/b?lang=ar', readySelector: '.b' },
    ], { probePort: async () => true }, async () => ({ eligible: true }));
    if (!plan.ok) throw new Error('plan refused');
    const seen: ServiceOptions[] = [];
    const runtimeSet = new ApplicationRuntimeSet({ base, configText: plan.set.configText, applications: ['invoicing', 'procurement'] }, {
      health: absent,
      start: async opts => { seen.push(opts); return { state: 'ready', stop: async () => 'released' }; },
    });
    await runtimeSet.startMissing(signal());
    expect(seen.map(opts => opts.application)).toEqual(['invoicing', 'procurement']);
    expect(seen.every(opts => opts.previewConfigText === plan.set.configText)).toBe(true);
  });

  it('a partial start keeps the companion of the ready application, and `only` limits an attempt to one application', async () => {
    const s = set({ invoicing: 'ready', procurement: { code: 'ORIGINAL_PREVIEW_PORT_OCCUPIED' } });
    const first = await s.runtimeSet.startMissing(signal());
    expect(first.state).toBe('startup_failed');
    expect(first.state === 'startup_failed' ? first.companion : undefined).toEqual({ origin: 'http://127.0.0.1:4318', bootstrap: 'secret' });
    s.starts.length = 0;
    await s.runtimeSet.startMissing(signal(), undefined, 'invoicing');
    expect(s.starts).toEqual([]);
    await s.runtimeSet.startMissing(signal(), undefined, 'procurement');
    expect(s.starts).toEqual(['procurement']);
  });
});
