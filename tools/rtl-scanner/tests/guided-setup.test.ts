import { describe, expect, it } from 'vitest';
import type { DiscoveryReport } from '../src/preview-discovery.js';
import { summarizeForSetup, validateAnswers } from '../src/guided-setup.js';

const app = (name: string, overrides: Partial<DiscoveryReport['applications'][number]> = {}) => ({
  name,
  root: `apps/${name}`,
  framework: 'vite' as const,
  viteConfig: `apps/${name}/vite.config.ts`,
  declaredPort: 4200,
  devScript: { name: 'dev', command: `nx run ${name}:dev`, source: 'workspace' as const },
  missing: ['RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'] as DiscoveryReport['applications'][number]['missing'],
  ...overrides,
});

const report = (applications: DiscoveryReport['applications']): DiscoveryReport => ({
  packageManager: 'npm',
  packageManagerAssumed: false,
  workspace: 'nx',
  existingPreviewConfig: false,
  applications,
  needsSelection: applications.length > 1,
});

const good = { application: 'invoicing', ltrRoute: '/invoices', rtlRoute: '/invoices?demo=unmigrated-rtl&lang=ar', readySelector: '.brand' };

describe('summarizeForSetup', () => {
  it('shows every application with its framework, command and port, and never writes or starts anything', () => {
    const view = summarizeForSetup(report([app('invoicing'), app('procurement', { devScript: undefined, missing: ['DEV_SCRIPT_MISSING', 'RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'] })]));
    expect(view.writesConfig).toBe(false);
    expect(view.startsScripts).toBe(false);
    expect(view.needsSelection).toBe(true);
    expect(view.applications[0]).toMatchObject({ name: 'invoicing', frameworkLabel: 'Vite', devCommand: 'nx run invoicing:dev', declaredPort: 4200, selectable: true, blockers: [] });
    expect(view.applications[1]).toMatchObject({ name: 'procurement', selectable: false });
    expect(view.applications[1].blockers.map(b => b.code)).toEqual(['DEV_SCRIPT_MISSING']);
    expect(view.applications[1].blockers[0].explanation).toContain('Add one');
  });

  it('explains a Next.js application as unsupported rather than hiding it', () => {
    const view = summarizeForSetup(report([app('site', { framework: 'next', viteConfig: undefined, declaredPort: undefined, missing: ['FRAMEWORK_UNSUPPORTED_FOR_PREVIEW', 'RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'] })]));
    expect(view.applications[0]).toMatchObject({ frameworkLabel: 'Next.js', selectable: false });
    expect(view.applications[0].blockers[0].explanation).toContain('not supported');
  });

  it('lists the questions the user must answer, including the RTL route', () => {
    const view = summarizeForSetup(report([app('invoicing')]));
    expect(view.questions.join('\n')).toContain('RTL route');
    expect(view.questions.join('\n')).toContain('ready selector');
  });
});

describe('validateAnswers', () => {
  const discovered = report([app('invoicing'), app('procurement', { devScript: undefined, missing: ['DEV_SCRIPT_MISSING', 'RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'] })]);

  it('accepts a complete answer for a selectable application', () => {
    expect(validateAnswers(discovered, good)).toEqual({ ok: true, answers: good });
  });

  it('refuses an application that was not discovered', () => {
    const result = validateAnswers(discovered, { ...good, application: 'admin' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain('not an application discovered');
  });

  it('refuses an application with a blocker, with its explanation', () => {
    const result = validateAnswers(discovered, { ...good, application: 'procurement' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toContain('Add one');
  });

  it('requires both routes and a ready selector, and never infers them', () => {
    const result = validateAnswers(discovered, { application: 'invoicing', ltrRoute: '', rtlRoute: '', readySelector: '' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toEqual([
      'The LTR route is required. Enter a path that starts with /.',
      'The RTL route is required. Enter a path that starts with /.',
      'A ready selector is required. Enter a CSS selector that exists once the page has loaded.',
    ]);
  });

  it('refuses full URLs, traversal and whitespace in routes', () => {
    for (const bad of ['https://example.com/invoices', '//evil.example/x', '/a/../b', '/with space']) {
      const result = validateAnswers(discovered, { ...good, ltrRoute: bad });
      expect(result.ok, bad).toBe(false);
    }
  });

  it('refuses a selector with markup or script characters', () => {
    const result = validateAnswers(discovered, { ...good, readySelector: '<script>x</script>' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain('not allowed');
  });

  it('refuses over-long values', () => {
    const long = '/' + 'a'.repeat(250);
    const result = validateAnswers(discovered, { ...good, rtlRoute: long });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toContain('longer than 200');
  });

  it('treats a non-object body as empty input rather than throwing', () => {
    const result = validateAnswers(discovered, 'not an object');
    expect(result.ok).toBe(false);
  });
});
