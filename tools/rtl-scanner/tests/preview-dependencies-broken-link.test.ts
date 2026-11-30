import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkProjectDependencies } from '../src/preview-dependencies.js';

// A node_modules link whose target was removed is not an installed dependency tree. It must be reported as missing,
// with the install command, and nothing may be installed or changed by the check.

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-deps-link-'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { dev: 'vite' }, devDependencies: { vite: '^6.0.0' } }));
  await writeFile(join(root, 'package-lock.json'), '{}');
  return root;
}

describe('dependency preflight with a broken node_modules link', () => {
  it('reports a dangling node_modules link as missing dependencies with the install command', async () => {
    const root = await project();
    await symlink(join(root, 'gone-target'), join(root, 'node_modules'), 'dir');
    const result = await checkProjectDependencies(root, [{ application: 'app', startupScript: 'dev' }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe('PREVIEW_DEPENDENCIES_MISSING');
      expect(result.failure.message).toContain('link to a folder that does not exist');
      expect(result.failure.message).toMatch(/npm (ci|install)/);
    }
  });

  it('does not create or repair the link, and never installs', async () => {
    const root = await project();
    await symlink(join(root, 'gone-target'), join(root, 'node_modules'), 'dir');
    await checkProjectDependencies(root, [{ application: 'app', startupScript: 'dev' }]);
    const { lstat } = await import('node:fs/promises');
    expect((await lstat(join(root, 'node_modules'))).isSymbolicLink()).toBe(true);
  });

  it('a real node_modules directory is still accepted when the executable exists', async () => {
    const root = await project();
    await mkdir(join(root, 'node_modules', '.bin'), { recursive: true });
    await writeFile(join(root, 'node_modules', '.bin', 'vite'), '');
    await mkdir(join(root, 'node_modules', 'vite'), { recursive: true });
    const result = await checkProjectDependencies(root, [{ application: 'app', startupScript: 'dev' }]);
    expect(result.ok).toBe(true);
  });
});
