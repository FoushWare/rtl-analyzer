import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CandidateWorkspaceMissing,
  candidateWorkspaceMissing,
  createReviewSession,
  disposeReviewSession,
  reviewSessionComparison,
  startCandidateRuntime,
} from '../src/review-session.js';

// A review whose candidate workspace was removed (after a restart, a sweep, or a manual cleanup) must fail with an
// actionable error, never a raw filesystem error, and cleanup of such a review must stay idempotent.

const SOURCE = 'apps/invoicing/src/components/InvoiceTable.tsx';

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-recovery-'));
  await mkdir(join(root, 'apps/invoicing/src/components'), { recursive: true });
  await writeFile(join(root, SOURCE), 'export const Table = () => <td>{i.id}</td>;\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { dev: 'vite' } }));
  return root;
}

describe('review workspace recovery', () => {
  it('detects a missing candidate workspace and refuses candidate operations with an actionable error', async () => {
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      expect(await candidateWorkspaceMissing(session)).toBe(false);
      await rm(session.candidateRoot, { recursive: true, force: true });
      expect(await candidateWorkspaceMissing(session)).toBe(true);
      await expect(reviewSessionComparison(session)).rejects.toBeInstanceOf(CandidateWorkspaceMissing);
      await expect(startCandidateRuntime(session, 'invoicing')).rejects.toThrow(/^CANDIDATE_WORKSPACE_MISSING: .*Start a new review/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('never surfaces the raw ENOENT realpath message for a restored review', async () => {
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      await rm(session.candidateRoot, { recursive: true, force: true });
      const error = await startCandidateRuntime(session, 'invoicing').then(() => undefined, (e: Error) => e);
      expect(error?.message).not.toMatch(/ENOENT|realpath/);
      expect(error?.message).toContain('CANDIDATE_WORKSPACE_MISSING');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('disposing a review whose candidate workspace is already gone succeeds and touches nothing else', async () => {
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      await rm(session.candidateRoot, { recursive: true, force: true });
      await expect(disposeReviewSession(session)).resolves.toBeUndefined();
      await expect(disposeReviewSession(session)).resolves.toBeUndefined();
      // The original source is never touched by recovery or cleanup.
      expect(await readFile(join(root, SOURCE), 'utf8')).toContain('{i.id}');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('a restarted session (fresh process state) still reports the missing workspace from disk alone', async () => {
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      const persisted = JSON.parse(JSON.stringify(session)) as typeof session;
      await rm(session.candidateRoot, { recursive: true, force: true });
      // A persisted record has no in-memory runtime, so only the workspace path decides the outcome.
      expect(await candidateWorkspaceMissing(persisted)).toBe(true);
      await expect(reviewSessionComparison(persisted)).rejects.toBeInstanceOf(CandidateWorkspaceMissing);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('an existing candidate workspace is not reported as missing', async () => {
    const root = await project();
    try {
      const session = await createReviewSession(root, SOURCE);
      expect(await candidateWorkspaceMissing(session)).toBe(false);
      await disposeReviewSession(session);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
