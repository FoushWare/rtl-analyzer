import { it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishReports, PublicationError, type PublisherFs } from '../src/report-publisher.js';

// An artifact this publication created and recorded as owned is replaced before rollback. Ownership must not be
// assumed again: the publisher reports an incomplete rollback and leaves the replaced file untouched.
it('reports incomplete rollback and never removes an owned artifact that was replaced before cleanup', async () => {
  // Real paths: the ancestor check refuses symbolic links, and tmpdir() is reached through one on macOS.
  const base = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(base, 'rtl-publisher-root-'));
  const out = await fs.mkdtemp(join(base, 'rtl-publisher-out-'));
  let replaced = false;
  const fsOps: PublisherFs = {
    platform: 'linux',
    open: fs.open as PublisherFs['open'],
    unlink: fs.unlink,
    link: async (from: string, to: string) => {
      if (to.endsWith('rtl-report.md')) { replaced = true; throw new Error('injected markdown link failure'); }
      return fs.link(from, to);
    },
    lstat: async (path: string) => {
      const real = await fs.lstat(path);
      if (replaced && path.endsWith('rtl-report.json') && !path.includes('.rtl-report.json.')) {
        return { ...real, ino: real.ino === 0 ? 1 : 0, isSymbolicLink: () => real.isSymbolicLink(), isDirectory: () => real.isDirectory() };
      }
      return real;
    },
  };
  try {
    const error = await publishReports(root, out, 'json\n', 'md\n', fsOps).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(PublicationError);
    expect((error as PublicationError).rollbackIncomplete).toBe(true);
    expect((error as Error).message).toContain('ROLLBACK_INCOMPLETE');
    expect(await fs.readFile(join(out, 'rtl-report.json'), 'utf8')).toBe('json\n');
    await expect(fs.stat(join(out, 'rtl-report.md'))).rejects.toThrow();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(out, { recursive: true, force: true });
  }
});
