// Builds the scanner runtime used by the Playwright regression suites from this repository's canonical sources:
// the base modules listed in packages/rtl-analyzer/base-modules.json plus the overlay modules, all read from
// tools/rtl-scanner/src. No Atlas submodule, pinned commit or Git object is read. Provenance records the hash of every
// input, so a stale or edited input is detectable by scripts/verify-e2e-dist.mjs.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = join(repo, 'tools/rtl-scanner/src');
const outDir = join(repo, 'dist', 'tools', 'rtl-scanner');
export const OVERLAY_MODULES = ['standalone-cli.ts', 'preview-orchestrator.ts', 'preview-services.ts', 'preview-dependencies.ts', 'preview-diagnostics.ts', 'dashboard-session.ts', 'dashboard-controls.ts', 'preview-discovery.ts', 'guided-setup.ts', 'locale-detection.ts', 'readiness-detection.ts', 'preview-detection.ts', 'preview-stages.ts', 'preview-applications.ts', 'shared-impact.ts'];
export const PROVENANCE_FILE = 'PROVENANCE.json';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

export function baseModules() {
  return JSON.parse(readFileSync(join(repo, 'packages/rtl-analyzer/base-modules.json'), 'utf8')).modules;
}

// Hash of every scanner input (base and overlay modules), in a stable order.
export function inputHashes() {
  return Object.fromEntries([...baseModules(), ...OVERLAY_MODULES].sort().map(name => [name, sha256(readFileSync(join(sourceDir, name)))]));
}

function main() {
  const bases = baseModules();
  for (const name of OVERLAY_MODULES) if (bases.includes(name)) throw new Error(`overlay is also a base module: ${name}`);
  const stage = join(repo, `.build-e2e-stage-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'src'), { recursive: true });
  try {
    for (const name of [...bases, ...OVERLAY_MODULES]) {
      if (!existsSync(join(sourceDir, name))) throw new Error(`scanner source missing: ${name}`);
      copyFileSync(join(sourceDir, name), join(stage, 'src', name));
    }
    const tsconfig = { compilerOptions: { target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext', strict: true, esModuleInterop: true, skipLibCheck: true, types: ['node'], outDir, rootDir: join(stage, 'src') }, include: [join(stage, 'src', '*.ts')] };
    writeFileSync(join(stage, 'tsconfig.json'), JSON.stringify(tsconfig));
    rmSync(outDir, { recursive: true, force: true });
    execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', join(stage, 'tsconfig.json')], { stdio: 'inherit' });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const outputs = Object.fromEntries(readdirSync(outDir).filter(n => n.endsWith('.js')).sort().map(n => [n, sha256(readFileSync(join(outDir, n)))]));
  const provenance = {
    builtAt: new Date().toISOString(),
    wrapperHead: git(['rev-parse', 'HEAD']),
    wrapperSourceDirtyFiles: git(['status', '--porcelain', '--', 'tools/rtl-scanner/src', 'packages/rtl-analyzer/base-modules.json']).split('\n').filter(Boolean),
    inputs: inputHashes(),
    outputs,
    node: process.version,
    typescript: JSON.parse(readFileSync(join(repo, 'node_modules/typescript/package.json'), 'utf8')).version,
  };
  writeFileSync(join(outDir, PROVENANCE_FILE), JSON.stringify(provenance, null, 2) + '\n');
  console.log(`E2E_DIST_BUILT modules=${Object.keys(outputs).length} inputs=${Object.keys(provenance.inputs).length}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
