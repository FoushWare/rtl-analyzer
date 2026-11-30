// Compile the canonical scanner sources of this repository, then overlay the consumer router modules.
// No Atlas submodule, pinned commit or Git object is read: the build is reproducible from this repository alone.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = dirname(fileURLToPath(import.meta.url));
const repo = resolve(packageDir, '../..');
const sourceDir = join(repo, 'tools/rtl-scanner/src');
const baseModules = JSON.parse(readFileSync(join(packageDir, 'base-modules.json'), 'utf8')).modules;
const overlayModules = ['standalone-cli.ts', 'preview-orchestrator.ts', 'preview-services.ts', 'preview-dependencies.ts', 'preview-diagnostics.ts', 'dashboard-session.ts', 'dashboard-controls.ts', 'preview-discovery.ts', 'guided-setup.ts', 'locale-detection.ts', 'readiness-detection.ts', 'preview-detection.ts', 'preview-stages.ts', 'preview-applications.ts', 'shared-impact.ts'];

for (const name of overlayModules) {
  if (baseModules.includes(name)) throw Error(`Overlay module is also a base module: ${name}`);
}
const missing = [...baseModules, ...overlayModules].filter(name => !existsSync(join(sourceDir, name)));
if (missing.length) throw Error(`Scanner source missing from ${sourceDir}: ${missing.join(', ')}`);

const staging = mkdtempSync(join(packageDir, '.build-source-'));
try {
  for (const name of [...baseModules, ...overlayModules]) cpSync(join(sourceDir, name), join(staging, name));
  // dist is generated output, never a source input. Remove stale modules before compiling.
  rmSync(join(packageDir, 'dist'), { recursive: true, force: true });
  execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '--project', join(packageDir, 'tsconfig.json'), '--rootDir', staging], { cwd: packageDir, stdio: 'inherit' });
} finally {
  rmSync(staging, { recursive: true, force: true });
}
