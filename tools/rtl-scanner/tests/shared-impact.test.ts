import { describe, expect, it } from 'vitest';
import { decideApply, impactOfChanges, type ApplicationScope } from '../src/shared-impact.js';

// B4: the affected applications of a change are listed before Apply; a shared change needs an acknowledgement of exactly
// those applications; Apply is refused when the impact is unknown or validation did not pass.

const apps: ApplicationScope[] = [
  { application: 'invoicing', root: 'apps/invoicing' },
  { application: 'procurement', root: 'apps/procurement' },
];

describe('impactOfChanges (B4)', () => {
  it('lists only the application whose folder holds the change', () => {
    expect(impactOfChanges(['apps/invoicing/src/Invoice.tsx'], apps)).toEqual({ kind: 'application', applications: ['invoicing'] });
    expect(impactOfChanges(['apps/invoicing/src/a.tsx', 'apps/procurement/src/b.tsx'], apps)).toEqual({ kind: 'application', applications: ['invoicing', 'procurement'] });
  });

  it('marks a change outside every application folder as shared and lists every application', () => {
    const impact = impactOfChanges(['libs/ui/src/Button.tsx'], apps);
    expect(impact).toEqual({ kind: 'shared', applications: ['invoicing', 'procurement'], sharedPaths: ['libs/ui/src/Button.tsx'] });
  });

  it('does not treat a sibling folder with the same prefix as the application', () => {
    expect(impactOfChanges(['apps/invoicing-legacy/x.ts'], apps).kind).toBe('shared');
  });

  it('treats a project-root application as owning every path', () => {
    expect(impactOfChanges(['src/app.tsx'], [{ application: 'app', root: '.' }])).toEqual({ kind: 'application', applications: ['app'] });
  });

  it('is unknown for an empty change, no applications, an absolute path or a path that leaves the project', () => {
    expect(impactOfChanges([], apps).kind).toBe('unknown');
    expect(impactOfChanges(['apps/invoicing/x.ts'], []).kind).toBe('unknown');
    expect(impactOfChanges(['/etc/passwd'], apps).kind).toBe('unknown');
    expect(impactOfChanges(['apps/invoicing/../../secret'], apps).kind).toBe('unknown');
    expect(impactOfChanges([''], apps).kind).toBe('unknown');
  });
});

describe('decideApply (B4)', () => {
  const shared = impactOfChanges(['libs/ui/src/Button.tsx'], apps);

  it('refuses when the impact is unknown, even if validation passed', () => {
    const decision = decideApply({ impact: impactOfChanges([], apps), validation: 'passed' });
    expect(decision).toMatchObject({ ok: false, code: 'IMPACT_UNKNOWN' });
  });

  it('refuses when validation did not pass', () => {
    expect(decideApply({ impact: { kind: 'application', applications: ['invoicing'] }, validation: 'failed' })).toMatchObject({ ok: false, code: 'VALIDATION_NOT_PASSED' });
    expect(decideApply({ impact: { kind: 'application', applications: ['invoicing'] }, validation: 'not-run' })).toMatchObject({ ok: false, code: 'VALIDATION_NOT_PASSED' });
  });

  it('allows a change inside one application without a shared acknowledgement', () => {
    expect(decideApply({ impact: { kind: 'application', applications: ['invoicing'] }, validation: 'passed' })).toEqual({ ok: true, applications: ['invoicing'] });
  });

  it('refuses a shared change until every affected application is acknowledged', () => {
    const partial = decideApply({ impact: shared, validation: 'passed', acknowledgedApplications: ['invoicing'] });
    expect(partial).toMatchObject({ ok: false, code: 'SHARED_IMPACT_NOT_ACKNOWLEDGED', applications: ['invoicing', 'procurement'] });
    expect(decideApply({ impact: shared, validation: 'passed' })).toMatchObject({ ok: false, code: 'SHARED_IMPACT_NOT_ACKNOWLEDGED' });
  });

  it('allows a shared change once every listed application is acknowledged', () => {
    expect(decideApply({ impact: shared, validation: 'passed', acknowledgedApplications: ['procurement', 'invoicing'] })).toEqual({ ok: true, applications: ['invoicing', 'procurement'] });
  });
});
