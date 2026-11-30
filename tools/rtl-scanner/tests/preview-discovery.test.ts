import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeMissing, discoverProject } from '../src/preview-discovery.js';

async function fixture(files: Record<string, string | object>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'rtl-discovery-'));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const viteConfig = (port?: number) => `import { defineConfig } from "vite";\nexport default defineConfig({ ${port ? `server: { port: ${port}, strictPort: true }` : ''} });\n`;

describe('discoverProject', () => {
  it('detects a single Vite + React app, its dev script and a declared port', async () => {
    const root = await fixture({
      'package.json': { name: 'shop', scripts: { dev: 'vite' } },
      'package-lock.json': '{}',
      'vite.config.ts': viteConfig(5173),
      'index.html': '<div id="root"></div>',
    });
    const report = await discoverProject(root);
    expect(report.workspace).toBe('single');
    expect(report.packageManager).toBe('npm');
    expect(report.packageManagerAssumed).toBe(false);
    expect(report.needsSelection).toBe(false);
    expect(report.existingPreviewConfig).toBe(false);
    expect(report.applications).toHaveLength(1);
    const [app] = report.applications;
    expect(app).toMatchObject({ name: 'shop', root: '.', framework: 'vite', viteConfig: 'vite.config.ts', declaredPort: 5173 });
    expect(app.devScript).toEqual({ name: 'dev', command: 'vite', source: 'application' });
  });

  it('never invents routes or ready selectors and says so', async () => {
    const root = await fixture({ 'package.json': { name: 'shop', scripts: { dev: 'vite' } }, 'vite.config.ts': viteConfig() });
    const [app] = (await discoverProject(root)).applications;
    expect(app.missing).toEqual(['RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN']);
    expect(describeMissing(app)).toContain('no LTR/RTL route is declared (routes are not inferred from source)');
  });

  it('reports a missing dev script without failing discovery', async () => {
    const root = await fixture({ 'package.json': { name: 'shop', scripts: { build: 'vite build' } }, 'vite.config.ts': viteConfig() });
    const [app] = (await discoverProject(root)).applications;
    expect(app.devScript).toBeUndefined();
    expect(app.missing).toContain('DEV_SCRIPT_MISSING');
  });

  it('does not treat a config that does not import vite as a Vite config', async () => {
    const root = await fixture({ 'package.json': { name: 'shop', scripts: { dev: 'node server.js' } }, 'vite.config.ts': 'export default {};\n' });
    const [app] = (await discoverProject(root)).applications;
    expect(app.viteConfig).toBeUndefined();
    expect(app.missing).toContain('VITE_CONFIG_MISSING');
  });

  it('marks Next.js apps as unsupported for live preview', async () => {
    const root = await fixture({ 'package.json': { name: 'site', scripts: { dev: 'next dev' } }, 'next.config.mjs': 'export default {};\n' });
    const [app] = (await discoverProject(root)).applications;
    expect(app.framework).toBe('next');
    expect(app.missing).toContain('FRAMEWORK_UNSUPPORTED_FOR_PREVIEW');
  });

  it('discovers Nx applications, uses the workspace dev script, and requires a selection', async () => {
    const root = await fixture({
      'nx.json': {},
      'package.json': { name: 'workspace', scripts: { dev: 'nx run invoicing:dev' } },
      'pnpm-lock.yaml': '',
      'apps/invoicing/project.json': { name: 'invoicing', projectType: 'application', sourceRoot: 'apps/invoicing/src' },
      'apps/invoicing/vite.config.ts': viteConfig(4200),
      'apps/procurement/project.json': { name: 'procurement', projectType: 'application', sourceRoot: 'apps/procurement/src' },
      'apps/procurement/vite.config.ts': viteConfig(4201),
      'libs/shared/project.json': { name: 'shared', projectType: 'library' },
    });
    const report = await discoverProject(root);
    expect(report.workspace).toBe('nx');
    expect(report.packageManager).toBe('pnpm');
    expect(report.needsSelection).toBe(true);
    expect(report.applications.map(app => [app.name, app.root, app.declaredPort])).toEqual([
      ['invoicing', 'apps/invoicing', 4200],
      ['procurement', 'apps/procurement', 4201],
    ]);
    expect(report.applications[0].devScript).toEqual({ name: 'dev', command: 'nx run invoicing:dev', source: 'workspace' });
    // The root dev script starts invoicing only: procurement must not inherit it.
    expect(report.applications[1].devScript).toBeUndefined();
    expect(report.applications[1].missing).toContain('DEV_SCRIPT_MISSING');
    expect(report.applications[0].viteConfig).toBe('apps/invoicing/vite.config.ts');
  });

  it('reports an assumed npm when no lockfile exists', async () => {
    const root = await fixture({ 'package.json': { name: 'shop', scripts: { dev: 'vite' } }, 'vite.config.ts': viteConfig() });
    expect(await discoverProject(root)).toMatchObject({ packageManager: 'npm', packageManagerAssumed: true });
  });

  it('detects an existing rtl-preview.config.json without parsing or changing it', async () => {
    const root = await fixture({ 'package.json': { name: 'shop', scripts: { dev: 'vite' } }, 'vite.config.ts': viteConfig(), 'rtl-preview.config.json': 'not json' });
    expect((await discoverProject(root)).existingPreviewConfig).toBe(true);
  });

  it('returns an empty application list for a directory with no package or workspace files', async () => {
    const root = await fixture({ 'README.md': '# empty\n' });
    const report = await discoverProject(root);
    expect(report).toMatchObject({ workspace: 'unknown', applications: [], needsSelection: false });
  });
});
