import { describe, expect, it } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { proposeBidiIsolation, dryRunBidiIsolation, TransformationRejected } from '../src/codemod.js';
import { createReviewSession, disposeReviewSession } from '../src/review-session.js';
import type { Finding } from '../src/model.js';
const path = 'apps/invoicing/src/components/InvoiceTable.tsx'; const id = 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea';
const finding = (source: string, findingId = id): Finding => { const tokenStart = source.lastIndexOf('{i.id}'); const start = tokenStart >= 0 ? tokenStart : source.indexOf('{'); const end = source.indexOf('}', start) + 1; return { id: findingId, ruleId: 'RTL.BIDI.ISOLATION', ruleVersion: 1, category: 'MANUAL_REVIEW', severity: 'Minor', confidence: 'Medium', title: 'token', sourceMechanism: 'typescript-structure', applications: ['invoicing'], path, range: { start: { offset: start, line: 1, column: start + 1 }, end: { offset: end, line: 1, column: end + 1 } }, original: source.slice(start, end), context: 'fixture', ownership: 'manual-content', rationale: 'r', treatment: 't', evidenceIds: ['e1'], relatedLocations: [], issueIds: [], suggestion: null, limitation: 'l' }; };
describe('bidi-isolate-auto', () => {
  it('refuses raw text, SVG and unknown component content contracts', () => {
    for (const source of ['<textarea>{i.id}</textarea>', '<svg><text>{i.id}</text></svg>', '<Unknown>{i.id}</Unknown>']) expect(() => proposeBidiIsolation(finding(source), source)).toThrow(/UNSUPPORTED_TEXT_CONTAINER|UNSAFE_HTML_CONTEXT/);
  });
  it('keeps the same bounded bidi proposal for a standalone source path and rejects escaped paths',()=>{const source='<p>{i.id}</p>';for(const path of ['src/Contact.tsx','src/Contact Card.tsx'])expect(proposeBidiIsolation({...finding(source),path},source).patch.path).toBe(path);for(const path of ['../Contact.tsx','/src/Contact.tsx','src/../Contact.tsx'])expect(()=>proposeBidiIsolation({...finding(source),path},source)).toThrow('UNSUPPORTED_FINDING_IDENTITY');});
  it('proposes a deterministic bounded patch without writing source', () => { const source = '<Link>{i.id}</Link>'; const result = proposeBidiIsolation(finding(source), source); expect(result.patch.replacement).toBe('<bdi dir="auto">{i.id}</bdi>'); expect(result.patch.expectedSha256).toBe(createHash('sha256').update('{i.id}').digest('hex')); expect(proposeBidiIsolation(finding(source), source)).toEqual(result); });
  it('rejects unsupported, isolated, and ambiguous shapes', () => { const source = '<Link>{i.id}</Link>'; expect(() => proposeBidiIsolation(finding(source, 'RTL.BIDI.ISOLATION:other'), source)).toThrowError(new TransformationRejected('UNSUPPORTED_FINDING_IDENTITY')); const isolated = '<Link><bdi dir="auto">{i.id}</bdi></Link>'; expect(() => proposeBidiIsolation(finding(isolated), isolated)).toThrow('ALREADY_ISOLATED'); const ambiguous = '<Link>{i.id + 1}</Link>'; expect(() => proposeBidiIsolation(finding(ambiguous), ambiguous)).toThrow('AMBIGUOUS_TOKEN_EXPRESSION'); });
});
