import { it, expect } from 'vitest';
import { extractTypescript } from '../src/typescript.js';
import { classifyDiagnostics } from '../src/coverage.js';
import { emptyPolicy, type Policy } from '../src/policy.js';
import { detect } from '../src/rules.js';

// Completion is blocked by any blocking diagnostic. An unresolved document direction must block it, and the
// manual-review finding must remain visible so the reviewer sees what needs verification.
const policy = (): Policy => ({ ...emptyPolicy, ownership: { css: 'custom-css', 'react-inline': 'custom-inline' }, approvals: [], exceptions: [], roles: [], dynamicExceptions: [], issueBindings: [] });
function jsx(s: string, p = policy()) {
  const r = extractTypescript('a.tsx', s);
  const sources = new Map([['a.tsx', s]]);
  const d = classifyDiagnostics(r.diagnostics, r.evidence, sources, p);
  return { findings: detect(r.evidence, sources, p, d), diagnostics: d };
}

it('an unresolved document direction is a blocking diagnostic and keeps the manual-review finding visible', () => {
  const r = jsx('document.documentElement.dir=getDirection();');
  expect(r.diagnostics).toContainEqual(expect.objectContaining({ code: 'RUNTIME_DIRECTION_UNKNOWN', blocking: true }));
  expect(r.diagnostics.some(d => d.blocking)).toBe(true);
  expect(r.findings).toContainEqual(expect.objectContaining({ ruleId: 'RTL.RUNTIME.DIRECTION_UNKNOWN', category: 'RUNTIME_CONFIG' }));
});

it('a statically resolved document direction does not raise the blocking diagnostic', () => {
  const r = jsx("document.documentElement.dir='rtl';");
  expect(r.diagnostics.some(d => d.code === 'RUNTIME_DIRECTION_UNKNOWN')).toBe(false);
});
