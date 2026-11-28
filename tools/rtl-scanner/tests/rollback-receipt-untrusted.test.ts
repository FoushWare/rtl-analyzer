import { it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplyAuditStore, ControlledApplyService } from '../src/controlled-apply.js';
import { REVIEW_SOURCE } from '../src/review-session.js';

// A rollback receipt the audit journal never wrote is untrusted. It must be refused before any path is read or written, with
// no audit record and no source change. This is the refusal the symlink E2E case reaches; receipt validation is not relaxed.
it('refuses an untrusted rollback receipt without changing the source or writing an audit record', async () => {
  const base = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(base, 'rtl-untrusted-root-'));
  const state = await fs.mkdtemp(join(base, 'rtl-untrusted-state-'));
  try {
    const source = join(root, REVIEW_SOURCE);
    await fs.mkdir(join(root, 'apps/invoicing/src/components'), { recursive: true });
    await fs.writeFile(source, 'real source');
    const audit = new ApplyAuditStore(join(state, 'audit.json'));
    const service = new ControlledApplyService(root, audit, join(state, 'backups'));
    const forged = {
      auditId: 'forged-receipt',
      path: REVIEW_SOURCE,
      originalSha256: 'a'.repeat(64),
      appliedSha256: 'b'.repeat(64),
      backupPath: join(state, 'backups', 'forged.bak'),
      appliedAt: new Date().toISOString(),
    };
    await expect(service.rollbackAcceptedFiles([forged])).rejects.toThrow('ROLLBACK_RECEIPT_UNTRUSTED');
    expect(await fs.readFile(source, 'utf8')).toBe('real source');
    expect(await audit.list()).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(state, { recursive: true, force: true });
  }
});
