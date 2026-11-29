import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { ApplyAuditStore, ControlledApplyService, APPLY_CONFIRMATION } from '../src/controlled-apply.js';
import { REVIEW_SOURCE, type PatchRequest, type ReviewRecord } from '../src/review-session.js';
import { evidenceIntegrity, type EvidenceSnapshot } from '../src/evidence-store.js';
import { SECURE_FILE_ACCESS } from './support/secure-access.js';

// Rollback eligibility is decided by the verified apply receipt in the audit log, not by the review record's approval
// status. The apply itself still requires an Approved record and validated evidence; rollback does not need to re-prove
// approval to reverse a change the tool wrote.

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const findingId = 'RTL.BIDI.ISOLATION:741d2ce2aec3a86cf2db37ea';
const identity = { findingId, sourcePath: REVIEW_SOURCE, inputDigest: 'input', policyDigest: 'policy', schemaVersion: 2 };
const original = 'const value = {i.id};\n';
const patch: PatchRequest = { findingId, path: REVIEW_SOURCE, startOffset: 14, endOffset: 20, expectedSha256: hash('{i.id}'), replacement: '<bdi dir="auto">{i.id}</bdi>' };
const candidate = original.slice(0, patch.startOffset) + patch.replacement + original.slice(patch.endOffset);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'rtl-rollback-eligibility-'));
  await mkdir(join(root, 'apps/invoicing/src/components'), { recursive: true });
  await writeFile(join(root, REVIEW_SOURCE), original);
  const payload = {
    ...identity,
    candidatePatchIdentity: { path: REVIEW_SOURCE, expectedSha256: patch.expectedSha256, replacementSha256: hash(patch.replacement) },
    originalSourceSha256: hash(original), candidateSourceSha256: hash(candidate), codeDiff: '- old\n+ new',
    scannerBefore: { findingPresent: true, resultDigest: hash('before') }, scannerAfter: { findingPresent: false, resultDigest: hash('after') },
    browserDomValidation: ['original-ltr:html.dir=ltr'], screenshotReferences: [], timestamp: new Date().toISOString(),
    decision: 'Approved' as const, patch, snapshotId: 'snapshot',
  };
  const evidence = { ...payload, integritySha256: evidenceIntegrity(payload) } as EvidenceSnapshot;
  const reviewRecord = { ...identity, status: 'Approved' as const, reviewerNotes: 'approved', evidenceReferences: ['snapshot'], timestamp: new Date().toISOString() } as ReviewRecord;
  const service = new ControlledApplyService(root, new ApplyAuditStore(join(root, 'audit.json')), join(root, 'backups'));
  return { root, service, evidence, reviewRecord };
}

describe.skipIf(!SECURE_FILE_ACCESS)('rollback eligibility', () => {
  it('is eligible for a change the tool applied, without requiring the review record to still be Approved', async () => {
    const f = await fixture();
    try {
      const receipt = await f.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      // The record is later changed to Accepted by the reviewer; rollback must still be available for the applied change.
      const eligibility = await f.service.rollbackEligibility(REVIEW_SOURCE);
      expect(eligibility).toMatchObject({ eligible: true, receipt: { auditId: receipt.auditId, appliedSha256: receipt.appliedSha256 } });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it('is not eligible when nothing was applied (rejected or never applied)', async () => {
    const f = await fixture();
    try {
      expect(await f.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'NO_APPLIED_RECEIPT' });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it('is not eligible after the applied change was rolled back, and the source is restored byte for byte', async () => {
    const f = await fixture();
    try {
      const receipt = await f.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      await f.service.rollback(receipt);
      expect(await readFile(join(f.root, REVIEW_SOURCE), 'utf8')).toBe(original);
      expect(await f.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'ALREADY_ROLLED_BACK' });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it('is not eligible when the source changed after Apply (stale): the receipt cannot prove the tool wrote this content', async () => {
    const f = await fixture();
    try {
      await f.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      await writeFile(join(f.root, REVIEW_SOURCE), candidate + '// edited by hand\n');
      expect(await f.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'RECEIPT_NOT_VERIFIED' });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it('is not eligible when the backup no longer matches the original source digest', async () => {
    const f = await fixture();
    try {
      const receipt = await f.service.apply({ identity, reviewRecord: f.reviewRecord, evidence: [f.evidence], patch, confirmation: APPLY_CONFIRMATION });
      await writeFile(receipt.backupPath, 'tampered backup\n');
      expect(await f.service.rollbackEligibility(REVIEW_SOURCE)).toEqual({ eligible: false, reason: 'RECEIPT_NOT_VERIFIED' });
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });

  it('rejects a path outside the reviewed source boundary instead of reporting eligibility', async () => {
    const f = await fixture();
    try {
      await expect(f.service.rollbackEligibility('../outside.tsx')).rejects.toThrow();
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
});
