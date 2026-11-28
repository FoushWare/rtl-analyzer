// Refuses to run the Playwright regression suites against a stale or foreign scanner runtime. Every recorded input hash
// must match the current canonical source, and every output hash must match the file on disk.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVENANCE_FILE, inputHashes } from './build-e2e-dist.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(repo, 'dist', 'tools', 'rtl-scanner');
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const fail = message => { console.error(`E2E_DIST_STALE: ${message}. Run: npm run rtl:e2e:build`); process.exit(1); };

const provenancePath = join(outDir, PROVENANCE_FILE);
if (!existsSync(provenancePath)) fail('no provenance file (the runtime was not built by scripts/build-e2e-dist.mjs)');
const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
const current = inputHashes();
for (const [name, digest] of Object.entries(current)) if (provenance.inputs[name] !== digest) fail(`input ${name} changed since the build`);
if (Object.keys(provenance.inputs).length !== Object.keys(current).length) fail('input list differs from the recorded build');
const onDisk = readdirSync(outDir).filter(n => n.endsWith('.js')).sort();
const recorded = Object.keys(provenance.outputs).sort();
if (JSON.stringify(onDisk) !== JSON.stringify(recorded)) fail('module list differs from the recorded build');
for (const name of recorded) if (sha256(readFileSync(join(outDir, name))) !== provenance.outputs[name]) fail(`module ${name} was modified after the build`);
console.log(`E2E_DIST_VERIFIED wrapper=${provenance.wrapperHead.slice(0, 7)} modules=${recorded.length} inputs=${Object.keys(current).length} sourceDirty=${provenance.wrapperSourceDirtyFiles.length}`);
