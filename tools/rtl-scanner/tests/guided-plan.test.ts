import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applicationId, derivedMappings, planGuidedStart } from '../src/guided-setup.js';
import { inspectPreviewProject } from '../src/preview-orchestrator.js';
import { discoverProject, type DiscoveryReport } from '../src/preview-discovery.js';

// Milestone 3 planning: the generated preview configuration is built only from discovered facts and checked answers,
// and is validated by the same eligibility rules as a hand-written rtl-preview.config.json.

const app = (name: string, overrides: Partial<DiscoveryReport['applications'][number]> = {}): DiscoveryReport['applications'][number] => ({
  name,
  root: `apps/${name}`,
  framework: 'vite',
  viteConfig: `apps/${name}/vite.config.ts`,
  entry: `apps/${name}/src/main.tsx`,
  declaredPort: 4200,
  devScript: { name: 'dev', command: `nx run ${name}:dev`, source: 'workspace' },
  missing: ['RTL_ROUTE_UNKNOWN', 'READY_SELECTOR_UNKNOWN'],
  ...overrides,
});

const report = (applications: DiscoveryReport['applications'], overrides: Partial<DiscoveryReport> = {}): DiscoveryReport => ({
  packageManager: 'npm',
  packageManagerAssumed: false,
  workspace: 'nx',
  existingPreviewConfig: false,
  applications,
  needsSelection: applications.length > 1,
  ...overrides,
});

const answers = { application: 'invoicing', ltrRoute: '/?demo=unmigrated-rtl&lang=en', rtlRoute: '/?demo=unmigrated-rtl&lang=ar', readySelector: '.brand' };
const free = async () => true;
const occupied = (ports: number[]) => async (port: number) => !ports.includes(port);
const eligible = async () => ({ eligible: true });

describe('planGuidedStart', () => {
  it('plans a single application with the declared port, the workspace command, and the entered routes', async () => {
    const r = report([app('invoicing')]);
    const result = await planGuidedStart(r, '/project', answers, { probePort: free }, eligible);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toMatchObject({ application: 'invoicing', script: 'dev', port: 4200, origin: 'http://127.0.0.1:4200', path: '/', readySelector: '.brand' });
    expect(result.plan.command).toBe('npm run dev -- --host 127.0.0.1 --port 4200 --strictPort');
    const config = JSON.parse(result.plan.configText);
    expect(config.schemaVersion).toBe(1);
    expect(config.applications.invoicing).toMatchObject({ viteConfig: 'apps/invoicing/vite.config.ts', entry: 'apps/invoicing/src/main.tsx', originalOrigin: 'http://127.0.0.1:4200', startupScript: 'dev', dataAdapter: 'none', readySelector: '.brand' });
    expect(config.applications.invoicing.routes).toEqual([{ id: 'page', path: '/', ltr: answers.ltrRoute, rtl: answers.rtlRoute }]);
    expect(config.mappings).toEqual([]);
    expect(result.plan.configDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('for Nx multi-app projects, plans only the selected application and its own script', async () => {
    const r = report([app('invoicing'), app('procurement', { declaredPort: 4201, devScript: { name: 'dev:procurement', command: 'nx run procurement:dev', source: 'workspace' } })]);
    const result = await planGuidedStart(r, '/project', { ...answers, application: 'procurement' }, { probePort: free }, eligible);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan).toMatchObject({ application: 'procurement', script: 'dev:procurement', port: 4201 });
    expect(Object.keys(JSON.parse(result.plan.configText).applications)).toEqual(['procurement']);
  });

  it('refuses missing or invalid answers with the validation reasons and plans nothing', async () => {
    const r = report([app('invoicing')]);
    const missing = await planGuidedStart(r, '/project', { application: 'invoicing', ltrRoute: '', rtlRoute: '', readySelector: '' }, { probePort: free }, eligible);
    expect(missing.ok).toBe(false);
    const invalid = await planGuidedStart(r, '/project', { ...answers, ltrRoute: 'https://evil.example/x' }, { probePort: free }, eligible);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.errors.join(' ')).toContain('path on this application');
  });

  it('refuses an LTR and RTL pair that show different pages, instead of guessing one', async () => {
    const result = await planGuidedStart(report([app('invoicing')]), '/project', { ...answers, rtlRoute: '/other?lang=ar' }, { probePort: free }, eligible);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(' ')).toContain('same page path');
  });

  it("refuses applications that cannot be previewed, with the reason", async () => {
    const cases: Array<[DiscoveryReport, string]> = [
      [report([app("invoicing")], { packageManager: "pnpm" }), "npm"],
      [report([app("invoicing", { framework: "next", viteConfig: undefined })]), "Vite"],
      [report([app("invoicing", { entry: undefined })]), "index.html"],
      [report([app("invoicing", { devScript: undefined })]), "development script"],
      [report([app("invoicing", { devScript: { name: "dev", command: "vite", source: "application" } })]), "application folder"],
    ];
    for (const [r, expected] of cases) {
      const result = await planGuidedStart(r, "/project", answers, { probePort: free }, eligible);
      expect(result.ok, expected).toBe(false);
      if (!result.ok) expect(result.errors.join(" "), expected).toContain(expected);
    }
  });

  it('uses the next free port when the declared port is occupied, and never a reserved preview port', async () => {
    const r = report([app('invoicing', { declaredPort: 4200 })]);
    const busy = await planGuidedStart(r, '/project', answers, { probePort: occupied([4200]) }, eligible);
    expect(busy.ok && busy.plan.port).toBe(4220);
    const reserved = await planGuidedStart(report([app('invoicing', { declaredPort: 4318 })]), '/project', answers, { probePort: free }, eligible);
    expect(reserved.ok && reserved.plan.port).toBe(4220);
  });

  it('reports when no free port is available instead of stopping another process', async () => {
    const result = await planGuidedStart(report([app('invoicing')]), '/project', answers, { probePort: async () => false }, eligible);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain('No free port');
  });

  it('passes the generated configuration through the same eligibility rules and surfaces their refusal', async () => {
    const result = await planGuidedStart(report([app('invoicing')]), '/project', answers, { probePort: free }, async () => ({ eligible: false, failure: { message: 'readySelector is required.' } }));
    expect(result).toEqual({ ok: false, errors: ['readySelector is required.'] });
  });

  it('derives stable application identifiers', () => {
    expect(applicationId('Invoicing App')).toBe('invoicing-app');
    expect(applicationId('9lives')).toBe('app-9lives');
  });
});

describe('planGuidedStart against a real project on disk', () => {
  it('produces a plan that the shared preview eligibility rules accept, for a single Vite app', async () => {
    const root = await mkdtemp(join(tmpdir(), 'rtl-m3-single-'));
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'shop', scripts: { dev: 'vite' } }));
    await writeFile(join(root, 'vite.config.ts'), "import { defineConfig } from 'vite';\nexport default defineConfig({ server: { port: 5173 } });\n");
    await writeFile(join(root, 'index.html'), '<div id="root"></div>\n<script type="module" src="/src/main.tsx"></script>\n');
    await writeFile(join(root, 'src/main.tsx'), 'export {};\n');
    const discovered = await discoverProject(root);
    expect(discovered.applications[0].entry).toBe('src/main.tsx');
    const result = await planGuidedStart(discovered, root, { application: 'shop', ltrRoute: '/', rtlRoute: '/?lang=ar', readySelector: '#root' }, { probePort: free }, (r, text) => inspectPreviewProject(r, text));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.plan).toMatchObject({ port: 5173, command: 'npm run dev -- --host 127.0.0.1 --port 5173 --strictPort' });
  });
});

describe('derived target mappings (Milestone 4)', () => {
  it('maps a CSS class finding to its own class selector, once per file and selector', async () => {
    const findings = [
      { ruleId: 'RTL.CSS.PHYSICAL', sourceMechanism: 'css', path: 'libs/design-system/src/styles.css', context: 'stylesheet/.header-divider' },
      { ruleId: 'RTL.CSS.PHYSICAL', sourceMechanism: 'css', path: 'libs/design-system/src/styles.css', context: 'stylesheet/.header-divider' },
    ];
    const result = await planGuidedStart(report([app('invoicing')]), '/project', answers, { probePort: free }, eligible, findings);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.plan.configText).mappings).toEqual([{ source: 'libs/design-system/src/styles.css', sourceSelector: '.header-divider', targetSelector: '.header-divider', routes: [{ application: 'invoicing', route: 'page' }] }]);
  });

  it('does not invent mappings for non-class, non-CSS or non-physical findings', () => {
    const mappings = derivedMappings([
      { ruleId: 'RTL.CSS.PHYSICAL', sourceMechanism: 'css', path: 'a.css', context: 'stylesheet/div > span' },
      { ruleId: 'RTL.CSS.PHYSICAL', sourceMechanism: 'react-inline', path: 'a.tsx', context: 'Sidebar/a' },
      { ruleId: 'RTL.BIDI.ISOLATION', sourceMechanism: 'typescript-structure', path: 'a.tsx', context: 'Invoice' },
    ], 'invoicing');
    expect(mappings).toEqual([]);
  });
});
