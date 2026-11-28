import { describe, expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposeBidiIsolation, dryRunBidiIsolation, TransformationRejected } from '../src/codemod.js';
import { createReviewSession, disposeReviewSession } from '../src/review-session.js';
import type { Finding } from '../src/model.js';
const path = 'apps/invoicing/src/components/InvoiceTable.tsx'; const id = 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea';
// Byte copy of the pinned invoicing InvoiceTable (a1e169c). The isolation test below uses it so the live app can change without altering the assertion.
const PINNED_FIXTURE = new URL('./fixtures/invoice-table-pinned.tsx', import.meta.url);
const finding = (source: string, findingId = id): Finding => { const tokenStart = source.lastIndexOf('{i.id}'); const start = tokenStart >= 0 ? tokenStart : source.indexOf('{'); const end = source.indexOf('}', start) + 1; return { id: findingId, ruleId: 'RTL.BIDI.ISOLATION', ruleVersion: 1, category: 'MANUAL_REVIEW', severity: 'Minor', confidence: 'Medium', title: 'token', sourceMechanism: 'typescript-structure', applications: ['invoicing'], path, range: { start: { offset: start, line: 1, column: start + 1 }, end: { offset: end, line: 1, column: end + 1 } }, original: source.slice(start, end), context: 'fixture', ownership: 'manual-content', rationale: 'r', treatment: 't', evidenceIds: ['e1'], relatedLocations: [], issueIds: [], suggestion: null, limitation: 'l' }; };
describe('bidi-isolate-auto', () => {
  it('proposes a deterministic bounded patch without writing source', () => { const source = '<Link>{i.id}</Link>'; const result = proposeBidiIsolation(finding(source), source); expect(result.patch.replacement).toBe('<bdi dir="auto">{i.id}</bdi>'); expect(result.patch.expectedSha256).toBe(createHash('sha256').update('{i.id}').digest('hex')); expect(proposeBidiIsolation(finding(source), source)).toEqual(result); });
  it('rejects unsupported, isolated, and ambiguous shapes', () => { const source = '<Link>{i.id}</Link>'; expect(() => proposeBidiIsolation(finding(source, 'RTL.BIDI.ISOLATION:other'), source)).toThrowError(new TransformationRejected('UNSUPPORTED_FINDING_IDENTITY')); const isolated = '<Link><bdi dir="auto">{i.id}</bdi></Link>'; expect(() => proposeBidiIsolation(finding(isolated), isolated)).toThrow('ALREADY_ISOLATED'); const ambiguous = '<Link>{i.id + 1}</Link>'; expect(() => proposeBidiIsolation(finding(ambiguous), ambiguous)).toThrow('AMBIGUOUS_TOKEN_EXPRESSION'); });
  it('applies only inside an isolated session and cleans up', async () => {
    // A disposable project root holds the pinned file at the approved path, so the live app is never read or changed.
    const root = await mkdtemp(join(tmpdir(), 'rtl-codemod-isolation-'));
    await mkdir(join(root, path, '..'), { recursive: true });
    await copyFile(PINNED_FIXTURE, join(root, path));
    const session = await createReviewSession(root);
    try {
      const source = await readFile(join(root, path), 'utf8');
      const start = source.indexOf('{i.id}', source.indexOf('{i.id}') + 1);
      const result = await dryRunBidiIsolation(session, { ...finding(source), range: { start: { offset: start, line: 19, column: 15 }, end: { offset: start + 6, line: 19, column: 21 } } }, source);
      expect(await readFile(join(root, path), 'utf8')).toBe(source);
      expect((await readFile(`${result.candidate.candidateRoot}/${path}`, 'utf8')).slice(start, start + 31)).toContain('<bdi dir="auto">{i.id}</bdi>');
      await disposeReviewSession(result.candidate);
      await expect(readFile(`${result.candidate.candidateRoot}/${path}`, 'utf8')).rejects.toThrow();
    } finally {
      await rm(session.candidateRoot, { recursive: true, force: true }).catch(() => {});
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }, 15000);
});
