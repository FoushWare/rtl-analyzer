import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ControlledApplyService, ApplyAuditStore } from '../src/controlled-apply.js';
import { ReviewWorkflowStore } from '../src/review-workflow.js';
import { scan } from '../src/scan.js';
import { emptyPolicy } from '../src/policy.js';

// M1 (v0.8.0): an unconfigured review must not navigate to an application-specific route. Without a preview
// configuration, validation reports an explicit "Live preview not configured" result.

const SOURCE = 'libs/any-name/src/spacing.css';
const CSS = '.a{margin-left:12px;padding-right:4px}.b{margin-right:8px}';

async function project(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rtl-generic-fallback-')));
  await mkdir(join(root, 'apps'), { recursive: true });
  await mkdir(join(root, 'libs/any-name/src'), { recursive: true });
  await writeFile(join(root, 'libs/any-name/project.json'), JSON.stringify({ sourceRoot: 'libs/any-name/src' }));
  await writeFile(join(root, SOURCE), CSS);
  for (const name of ['nx.json', 'package.json', 'tsconfig.json']) await writeFile(join(root, name), '{}');
  await writeFile(join(root, 'rtl-scanner.config.json'), JSON.stringify({ ...emptyPolicy, ownership: { css: 'custom-css' } }));
  return root;
}

function storeFor(root: string): ReviewWorkflowStore {
  return new ReviewWorkflowStore(root, join(root, 'state/workflows.json'), new ControlledApplyService(root, new ApplyAuditStore(join(root, 'state/audit.json')), join(root, 'state/backups')));
}

describe('unconfigured review fallback (M1)', () => {
  it('reports "Live preview not configured" for an accepted change and never starts a runtime', async () => {
    const root = await project();
    const store = storeFor(root);
    const runtime = vi.spyOn(store, 'runtime');
    const candidates: string[] = [];
    try {
      const report = await scan(root);
      const w = await store.begin({ ...report, mode: 'one-by-one' });
      const entry = w.entries.find(e => e.patch)!;
      await store.change(w.id, entry.finding.id, { action: 'apply' });
      candidates.push(w.session!.candidateRoot);
      await store.change(w.id, entry.finding.id, { action: 'Accepted' });
      await store.validate(w.id);
      const check = w.validation!.checks.find(c => c.name === 'runtime');
      expect(check?.state).toBe('Unavailable');
      expect(check?.detail).toContain('Live preview not configured');
      expect(check?.detail).not.toMatch(/invoice/i);
      expect(runtime).not.toHaveBeenCalled();
      expect(w.validation!.state).toBe('Unavailable');
    } finally {
      for (const candidate of candidates) await rm(candidate, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses validation with no accepted change before any runtime starts', async () => {
    const root = await project();
    const store = storeFor(root);
    const runtime = vi.spyOn(store, 'runtime');
    const candidates: string[] = [];
    try {
      const report = await scan(root);
      const w = await store.begin({ ...report, mode: 'one-by-one' });
      const entry = w.entries.find(e => e.patch)!;
      await store.change(w.id, entry.finding.id, { action: 'apply' });
      candidates.push(w.session!.candidateRoot);
      await store.change(w.id, entry.finding.id, { action: 'Deferred' });
      await expect(store.validate(w.id)).rejects.toThrow('ACCEPTED_CHANGES_REQUIRED');
      expect(runtime).not.toHaveBeenCalled();
    } finally {
      for (const candidate of candidates) await rm(candidate, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('no application-specific route literals in the generic runner (M1)', () => {
  it('review-workflow.ts contains no Atlas route, selector or demo flag in its runtime validation', async () => {
    const source = await readFile(join(process.cwd(), 'tools/rtl-scanner/src/review-workflow.ts'), 'utf8');
    for (const literal of ["'/invoices'", '.invoice-link', 'demo=unmigrated-rtl', 'PATCHED_DOM_MISSING']) {
      expect(source, literal).not.toContain(literal);
    }
  });
});
