import { describe, expect, it } from 'vitest';
import { hash } from '../src/model.js';
import { planGuidedStart, planGuidedStartSet, validateAnswerSet, MAX_PLANNED_APPLICATIONS, type GuidedAnswers } from '../src/guided-setup.js';
import type { DiscoveryReport } from '../src/preview-discovery.js';

// B1: one approved plan over several applications. Its digest covers every route, selector and port in the set, and a
// single-application selection is the one-element case with the same digest as before.

type App = DiscoveryReport['applications'][number];

const app = (name: string, overrides: Partial<App> = {}): App => ({
  name,
  root: `apps/${name}`,
  framework: 'vite',
  viteConfig: `apps/${name}/vite.config.ts`,
  entry: `apps/${name}/src/main.tsx`,
  declaredPort: 4200,
  devScript: { name: 'dev', command: `nx run ${name}:dev`, source: 'workspace' },
  missing: ['RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'],
  ...overrides,
});

const report = (applications: App[]): DiscoveryReport => ({
  packageManager: 'npm',
  packageManagerAssumed: false,
  workspace: 'nx',
  existingPreviewConfig: false,
  applications,
  needsSelection: applications.length > 1,
});

const free = async () => true;
const occupied = (ports: number[]) => async (port: number) => !ports.includes(port);
const eligible = async () => ({ eligible: true });

const invoicing: GuidedAnswers = { application: 'invoicing', ltrRoute: '/invoices?lang=en', rtlRoute: '/invoices?lang=ar', readySelector: '.invoice-list' };
const procurement: GuidedAnswers = { application: 'procurement', ltrRoute: '/orders?lang=en', rtlRoute: '/orders?lang=ar', readySelector: '.order-list' };
const two = report([app('invoicing', { declaredPort: 4200 }), app('procurement', { declaredPort: 4200 })]);

describe('planGuidedStartSet (B1)', () => {
  it('plans two applications as one set: distinct ports, one shared digest over the whole configuration', async () => {
    const result = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: free }, eligible);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { set } = result;
    expect(set.plans.map(p => p.application)).toEqual(['invoicing', 'procurement']);
    // The second application cannot take the port the first one was given, even though both declared 4200.
    expect(new Set(set.plans.map(p => p.port)).size).toBe(2);
    expect(set.plans.every(p => p.configDigest === set.configDigest)).toBe(true);
    expect(set.configDigest).toBe(hash(`preview-config\0${set.configText}`));
    const config = JSON.parse(set.configText) as { applications: Record<string, { originalOrigin: string; routes: unknown[] }> };
    expect(Object.keys(config.applications)).toEqual(['invoicing', 'procurement']);
    expect(config.applications.procurement.originalOrigin).toBe(`http://127.0.0.1:${set.plans[1].port}`);
  });

  it('merges a mapping shared by two applications into one mapping that names both (the configuration rejects duplicates)', async () => {
    const shared = [{ ruleId: 'RTL.CSS.PHYSICAL', sourceMechanism: 'css', path: 'libs/design-system/src/styles.css', context: 'stylesheet/.brand' }];
    const result = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: free }, eligible, shared);
    if (!result.ok) throw new Error('plan refused');
    const config = JSON.parse(result.set.configText) as { mappings: { source: string; sourceSelector: string; routes: { application: string }[] }[] };
    expect(config.mappings).toHaveLength(1);
    expect(config.mappings[0].routes.map(route => route.application)).toEqual(['invoicing', 'procurement']);
  });

  it('changes the digest when a route, a ready selector or a port of any application changes', async () => {
    const base = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: free }, eligible);
    if (!base.ok) throw new Error('base plan refused');
    const route = await planGuidedStartSet(two, '/project', [invoicing, { ...procurement, rtlRoute: '/orders?lang=fr' }], { probePort: free }, eligible);
    const selector = await planGuidedStartSet(two, '/project', [invoicing, { ...procurement, readySelector: '.orders' }], { probePort: free }, eligible);
    const port = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: occupied([4200]) }, eligible);
    for (const other of [route, selector, port]) {
      if (!other.ok) throw new Error('variant refused');
      expect(other.set.configDigest).not.toBe(base.set.configDigest);
    }
  });

  it('refuses the whole set when one application is not plannable, naming it', async () => {
    const broken = report([app('invoicing'), app('procurement', { framework: 'next', viteConfig: undefined })]);
    const result = await planGuidedStartSet(broken, '/project', [invoicing, procurement], { probePort: free }, eligible);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toMatch(/procurement: live preview needs a Vite configuration/);
  });

  it('refuses a set when the combined configuration is not eligible', async () => {
    const result = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: free }, async () => ({ eligible: false, failure: { message: 'Set rejected by the eligibility rules.' } }));
    expect(result).toEqual({ ok: false, errors: ['Set rejected by the eligibility rules.'] });
  });

  it('refuses when no free port is left for an application of the set', async () => {
    const result = await planGuidedStartSet(two, '/project', [invoicing, procurement], { probePort: async () => false }, eligible);
    expect(result.ok).toBe(false);
  });

  it('keeps a single-application plan identical to the one-element set', async () => {
    const single = await planGuidedStart(report([app('invoicing')]), '/project', invoicing, { probePort: free }, eligible);
    const set = await planGuidedStartSet(report([app('invoicing')]), '/project', [invoicing], { probePort: free }, eligible);
    if (!single.ok || !set.ok) throw new Error('plan refused');
    expect(single.plan).toEqual(set.set.plans[0]);
    expect(single.plan.configDigest).toBe(hash(`preview-config\0${single.plan.configText}`));
  });

  it('refuses two applications that share a preview identifier', async () => {
    const clash = report([app('Shop'), app('shop')]);
    const result = await planGuidedStartSet(clash, '/project', [{ ...invoicing, application: 'Shop' }, { ...invoicing, application: 'shop' }], { probePort: free }, eligible);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toMatch(/share the preview identifier "shop"/);
  });

  it('refuses an empty or oversized selection', async () => {
    expect((await planGuidedStartSet(two, '/project', [], { probePort: free }, eligible)).ok).toBe(false);
    const many = Array.from({ length: MAX_PLANNED_APPLICATIONS + 1 }, (_, i) => ({ ...invoicing, application: `app${i}` }));
    expect((await planGuidedStartSet(two, '/project', many, { probePort: free }, eligible)).ok).toBe(false);
  });
});

describe('validateAnswerSet (B1)', () => {
  it('accepts a single answer as a one-element list, and a list of applications', () => {
    const single = validateAnswerSet(two, invoicing);
    expect(single.ok && single.answers.map(a => a.application)).toEqual(['invoicing']);
    const list = validateAnswerSet(two, { applications: [invoicing, procurement] });
    expect(list.ok && list.answers.map(a => a.application)).toEqual(['invoicing', 'procurement']);
  });

  it('refuses a duplicate selection and reports the invalid entry', () => {
    const duplicate = validateAnswerSet(two, { applications: [invoicing, invoicing] });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.errors).toEqual(['"invoicing" is selected more than once.']);
    const invalid = validateAnswerSet(two, { applications: [invoicing, { ...procurement, rtlRoute: '' }] });
    expect(invalid.ok).toBe(false);
  });
});
