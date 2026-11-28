import { it, expect } from 'vitest';
import { proposeBidiIsolation, TransformationRejected } from '../src/codemod.js';
import type { Finding } from '../src/model.js';

// Eligibility for bidi isolation is decided by the AST shape, the exact source range, and the transformation
// preconditions. The variable name is not part of the decision: `row`, `customer` and `i` are equally valid.
const ID = 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea';
function finding(source: string, token: string, opts: { offset?: number; original?: string } = {}): Finding {
  const start = opts.offset ?? source.indexOf(token);
  return { id: ID, ruleId: 'RTL.BIDI.ISOLATION', ruleVersion: 1, category: 'MANUAL_REVIEW', severity: 'Minor', confidence: 'Medium', title: 'token', sourceMechanism: 'typescript-structure', applications: ['demo'], path: 'src/Cell.tsx', range: { start: { offset: start, line: 1, column: start + 1 }, end: { offset: start + token.length, line: 1, column: start + token.length + 1 } }, original: opts.original ?? token, context: 'cell', ownership: 'unknown', rationale: 'r', treatment: 't', evidenceIds: ['e1'], relatedLocations: [], issueIds: [], suggestion: null, limitation: 'l' } as unknown as Finding;
}

it('accepts the verified identifier properties for any variable name', () => {
  for (const [source, token] of [
    ['<Link>{row.email}</Link>', '{row.email}'],
    ['<Link>{customer.name}</Link>', '{customer.name}'],
    ['<Link>{x.address}</Link>', '{x.address}'],
    ['<Link>{i.id}</Link>', '{i.id}'],
  ] as const) {
    const result = proposeBidiIsolation(finding(source, token), source);
    expect(result.patch.replacement).toBe(`<bdi dir="auto">${token}</bdi>`);
  }
});

it('rejects expressions whose shape is not a direct verified identifier property', () => {
  const cases: Array<[string, string]> = [
    ['<Link>{i.age}</Link>', '{i.age}'],
    ['<Link>{i.name.first}</Link>', '{i.name.first}'],
    ['<Link>{getRow().name}</Link>', '{getRow().name}'],
    ['<Link>{i.id + 1}</Link>', '{i.id + 1}'],
  ];
  for (const [source, token] of cases) {
    expect(() => proposeBidiIsolation(finding(source, token), source)).toThrow(TransformationRejected);
  }
});

it('rejects a source range that does not match the expression node', () => {
  const source = '<Link>{i.id}</Link>';
  expect(() => proposeBidiIsolation(finding(source, '{i.id}', { offset: source.indexOf('{i.id}') + 1 }), source)).toThrow('UNSUPPORTED_AST_RANGE');
});

it('rejects a finding whose recorded original text does not match the source slice', () => {
  const source = '<Link>{i.id}</Link>';
  expect(() => proposeBidiIsolation(finding(source, '{i.id}', { original: 'x' }), source)).toThrow('SOURCE_RANGE_MISMATCH');
});

it('rejects an expression in an attribute, which is not text content', () => {
  const source = '<Link title={i.name}>x</Link>';
  expect(() => proposeBidiIsolation(finding(source, '{i.name}'), source)).toThrow(TransformationRejected);
});
