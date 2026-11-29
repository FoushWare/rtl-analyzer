import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { ApplyAuditStore, ControlledApplyService, APPLY_CONFIRMATION } from '../src/controlled-apply.js';
import { REVIEW_SOURCE, type PatchRequest, type ReviewRecord } from '../src/review-session.js';
import { evidenceIntegrity, type EvidenceSnapshot } from '../src/evidence-store.js';
import { SECURE_FILE_ACCESS } from './support/secure-access.js';

// Receipt ownership: an audit store and backup root can be shared by several project copies on one machine (the
// default is per user). A receipt written for one copy must never be eligible for, or executable in, another copy, even
// when the relative path and the file bytes are identical.

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const findingId = 'RTL.CSS.PHYSICAL:0dfdf26ee014cb3b23ca8b7f';
const identity = { findingId, sourcePath: REVIEW_SOURCE, inputDigest: 'input', policyDigest: 'policy', schemaVersion: 2 };
const original = 'a {\n  border-left: 1px solid #e7eaf1;\n}\n';
const replacement = 'border-inline-start: 1px solid #e7eaf1;';
const start = original.indexOf('border-left');
const end = start + 'border-left: 1px solid #e7eaf1;'.length;
const patch: PatchRequest = { findingId, path: REVIEW_SOURCE, startOffset: start, endOffset: end, expectedSha256: hash('border-left: 1px solid #e7eaf1;'), replacement };
const candidate = original.slice(0, start) + replacement + original.slice(end);

/** Two project copies with identical relative paths and bytes; one audit store and one backup root shared by both. */
async function twoCopies() {
  const shared = await mkdtemp(join(tmpdir(), 'rtl-ownership-shared-'));
  const auditPath = join(shared, 'audit.json');
  const backupRoot = join(shared, 'backups');
  const make = async (name: string) => {
    const root = await mkdtemp(join(tmpdir(), `rtl-ownership-${name}-`));
    await mkdir(join(root, REVIEW_SOURCE, '..'), { recursive: true });
    await writeFile(join(root, REVIEW_SOURCE), original);
    return { root, service: new ControlledApplyService(root, new ApplyAuditStore(auditPath), backupRoot) };
  };
  const a = await make('a');
  const b = await make('b');
  const payload = {
    ...identity, candidatePatchIdentity: { path: REVIEW_SOURCE, expectedSha256: patch.expectedSha256, replacementSha256: hash(replacement) },
    originalSourceSha256: hash(original), candidateSourceSha256: hash(candidate), codeDiff: '- old\n+ new',
    scannerBefore: { findingPresent: true, resultDigest: hash('before') }, scannerAfter: { findingPresent: false, resultDigest: hash('after') },
    browserDomValidation: ['original-ltr:html.dir=ltr'], screenshotReferences: [], timestamp: new Date().toISOString(),
    decision: 'Approved' as const, patch, snapshotId: 'snapshot',
  };
  const evidence = { ...payload, integritySha256: evidenceIntegrity(payload) } as EvidenceSnapshot;
  const reviewRecord = { ...identity, status: 'Approved' as const, reviewerNotes: 'approved', evidenceReferences: ['snapshot'], timestamp: new Date().toISOString() } as ReviewRecord;
  const cleanup = async () => { await rm(shared, { recursive: true, force: true }); await rm(a.root, { recursive: true, force: true }); await rm(b.root, { recursive: true, force: true }); };
  return { a, b, evidence, reviewRecord, auditPath, backupRoot, cleanup };
}

describe.skipIf(!SECURE_FILE_ACCESS)('rollback receipt ownership', () => {
  it('a receipt from copy A is not eligible in copy B, even with identical paths and bytes', async () => {
    const f = await twoCopies();
    try {
      const receipt = await f.a.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      // A remains eligible: the receipt belongs to A.
      expect(await f.a.service.rollbackEligibility(REVIEW_SOURCE)).toMatchObject({ eligible: true, receipt: { auditId: receipt.auditId } });
      // B's identical file must not be offered A's receipt.
      expect(await f.b.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'NO_APPLIED_RECEIPT' });
      expect(await f.b.service.recoverRollbackReceipt(REVIEW_SOURCE, f.evidence.originalSourceSha256, f.evidence.candidateSourceSha256)).toBeNull();
    } finally { await f.cleanup(); }
  });

  it('rollback of copy A receipt is refused in copy B and leaves B untouched', async () => {
    const f = await twoCopies();
    try {
      // Make B's file the applied content, so only ownership (not digests) can stop the write.
      const receipt = await f.a.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      await writeFile(join(f.b.root, REVIEW_SOURCE), candidate);
      await expect(f.b.service.rollback(receipt)).rejects.toThrow('ROLLBACK_RECEIPT_UNTRUSTED');
      expect(await readFile(join(f.b.root, REVIEW_SOURCE), 'utf8')).toBe(candidate);
    } finally { await f.cleanup(); }
  });

  it('guided rollback of copy A receipts is refused in copy B', async () => {
    const f = await twoCopies();
    try {
      const receipts = await f.a.service.applyAcceptedFiles('operation-a', [{ path: REVIEW_SOURCE, before: original, after: candidate }], APPLY_CONFIRMATION);
      await writeFile(join(f.b.root, REVIEW_SOURCE), candidate);
      await expect(f.b.service.rollbackAcceptedFiles(receipts)).rejects.toThrow('ROLLBACK_RECEIPT_UNTRUSTED');
      expect(await readFile(join(f.b.root, REVIEW_SOURCE), 'utf8')).toBe(candidate);
      // The owning copy still rolls back its own receipts.
      await f.a.service.rollbackAcceptedFiles(receipts);
      expect(await readFile(join(f.a.root, REVIEW_SOURCE), 'utf8')).toBe(original);
    } finally { await f.cleanup(); }
  });

  it('a later apply in B does not hand A its receipt back, and A keeps its own history', async () => {
    const f = await twoCopies();
    try {
      await f.a.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      const receiptB = await f.b.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      expect(await f.b.service.rollbackEligibility(REVIEW_SOURCE)).toMatchObject({ eligible: true, receipt: { auditId: receiptB.auditId } });
      expect(await f.a.service.rollbackEligibility(REVIEW_SOURCE)).toMatchObject({ eligible: true });
    } finally { await f.cleanup(); }
  });

  it('a legacy receipt without an owner is refused conservatively, never trusted by eligibility or rollback', async () => {
    const f = await twoCopies();
    try {
      const receipt = await f.a.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      // Simulate a receipt written before ownership binding: strip projectRoot from the stored events.
      const events = JSON.parse(await readFile(f.auditPath, 'utf8')) as Array<Record<string, unknown>>;
      for (const event of events) delete event.projectRoot;
      await writeFile(f.auditPath, JSON.stringify(events));
      expect(await f.a.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'LEGACY_RECEIPT_UNBOUND' });
      await expect(f.a.service.rollback(receipt)).rejects.toThrow('ROLLBACK_RECEIPT_UNTRUSTED');
    } finally { await f.cleanup(); }
  });

  it('a forged receipt pointing at another backup is refused, and the source is not written', async () => {
    const f = await twoCopies();
    try {
      const receipt = await f.a.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      const forged = { ...receipt, backupPath: join(f.backupRoot, 'not-a-real-backup.bak') };
      await expect(f.a.service.rollback(forged)).rejects.toThrow('ROLLBACK_RECEIPT_UNTRUSTED');
      expect(await readFile(join(f.a.root, REVIEW_SOURCE), 'utf8')).toBe(candidate);
    } finally { await f.cleanup(); }
  });
});
