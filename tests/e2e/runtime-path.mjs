// Resolves the scanner runtime directory for the e2e harness.
//
// Precedence:
//   1. RTL_E2E_RUNTIME, an explicit override (always wins).
//   2. This repository's build at <repo>/dist/tools/rtl-scanner, produced and verified by scripts/build-e2e-dist.mjs and
//      scripts/verify-e2e-dist.mjs. The build reads only tools/rtl-scanner/src; no submodule is involved.
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));

export function resolveScannerRuntime() {
  if (process.env.RTL_E2E_RUNTIME) return resolve(process.env.RTL_E2E_RUNTIME);
  return join(repoRoot, 'dist', 'tools', 'rtl-scanner');
}
