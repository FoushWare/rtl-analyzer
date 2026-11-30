// Serves the real default dashboard (Guided Setup entry) for a disposable zero-config copy of the pinned Atlas fixture.
// There is no rtl-preview.config.json: the dashboard opens Guided Setup and every later step (Auto Detect, plan approval,
// owned companion, dev servers, workflow, Apply, Rollback) is the product's own. Nothing here pre-configures a preview.
//
//   node serve-guided-setup.mjs <workspace-dir>
//
// The workspace directory is created by the Playwright config, which also owns its removal. Ownership: this process exits
// when RTL_HARNESS_OWNER_PID is gone, and stops every service it started through the CLI's own shutdown path (SIGTERM).
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveScannerRuntime } from './runtime-path.mjs';

const repo = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const workspace = process.argv[2];
if (!workspace) throw new Error('usage: serve-guided-setup.mjs <workspace-dir>');
const project = join(workspace, 'project');
const state = join(workspace, 'state');

// RTL_GUIDED_BASE=example uses the shipped examples/atlas-nx; the default is the pinned fixture the other suites expect.
const atlas = process.env.RTL_GUIDED_BASE === 'example' ? join(repo, 'examples/atlas-nx') : join(repo, 'tools/rtl-scanner/tests/fixtures/atlas-pinned');
for (const name of ['apps', 'libs']) cpSync(join(atlas, name), join(project, name), { recursive: true });
for (const name of ['package.json', 'tsconfig.json', 'nx.json']) cpSync(join(repo, name), join(project, name));
cpSync(join(atlas, 'rtl-scanner.config.json'), join(project, 'rtl-scanner.config.json'));
symlinkSync(join(repo, 'node_modules'), join(project, 'node_modules'), 'dir');
mkdirSync(join(state, 'backups'), { recursive: true });

// Same adaptation as portable-fixture.mjs (no Nx resolution in a copied tree, no test files), plus one dev script per
// application in the shape Guided Setup discovers (`dev:<name>`). No preview configuration is written.
const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'));
const scripts = { ...(pkg.scripts ?? {}) };
delete scripts.test;
pkg.scripts = {
  ...scripts,
  build: 'vite build --config apps/invoicing/vite.config.ts',
  'dev:invoicing': 'vite --config apps/invoicing/vite.config.ts --host 127.0.0.1 --port 4200 --strictPort',
  'dev:procurement': 'vite --config apps/procurement/vite.config.ts --host 127.0.0.1 --port 4201 --strictPort',
};
writeFileSync(join(project, 'package.json'), JSON.stringify(pkg, null, 2));

// State stays inside the disposable workspace, never in the user's home directory.
process.env.RTL_REVIEW_STORE_PATH = join(state, 'review-records-v1.json');
process.env.RTL_EVIDENCE_STORE_PATH = join(state, 'review-evidence-v1.json');
process.env.RTL_MANUAL_CHANGE_STORE_PATH = join(state, 'manual-changes-v1.json');
process.env.RTL_SCAN_MANIFEST_STORE_PATH = join(state, 'scan-manifests-v1.json');
process.env.RTL_AUDIT_STORE_PATH = join(state, 'apply-audit-v1.json');
process.env.RTL_APPLY_BACKUP_ROOT = join(state, 'backups');
process.env.RTL_E2E_PROJECT = project;

const owner = Number(process.env.RTL_HARNESS_OWNER_PID ?? '');
if (owner) setInterval(() => { try { process.kill(owner, 0); } catch { process.kill(process.pid, 'SIGTERM'); } }, 2000).unref();

const { runDefaultDashboard } = await import(pathToFileURL(join(resolveScannerRuntime(), 'standalone-cli.js')).href);
const code = await runDefaultDashboard({
  root: project,
  tempRoot: workspace,
  open: async () => true,
  preview: { interactive: true },
});
process.exit(code);
