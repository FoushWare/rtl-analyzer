import { defineConfig } from '@playwright/test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real Auto Detect (no stubbed detector) on a disposable, zero-config copy of examples/atlas-nx. The spec starts the two
// dev servers itself, because Auto Detect only inspects an application that is already running.
// The workspace is created once per run (workers inherit it through the environment) and removed when the run ends.
process.env.RTL_GUIDED_BASE = 'example';
if (!process.env.RTL_AUTODETECT_WORKSPACE) {
  process.env.RTL_AUTODETECT_WORKSPACE = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-autodetect-e2e-'));
  const owned = process.env.RTL_AUTODETECT_WORKSPACE;
  if (!process.env.RTL_E2E_KEEP_WORKSPACE) process.on('exit', () => rmSync(owned, { recursive: true, force: true }));
  else console.error(`RTL_E2E_WORKSPACE=${owned}`);
}
const workspace = process.env.RTL_AUTODETECT_WORKSPACE;
const server = fileURLToPath(new URL('./tests/e2e/serve-guided-setup.mjs', import.meta.url));

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: /real-auto-detect\.spec\.ts$/,
  metadata: { autoDetectWorkspace: workspace },
  fullyParallel: false,
  workers: 1,
  timeout: 240_000,
  use: { actionTimeout: 60_000, browserName: 'chromium', viewport: { width: 1440, height: 1000 } },
  webServer: [
    // The product's own default dashboard, in its interactive no-configuration state. The companion and the dev servers are
    // started by the product after the plan is approved in the page; nothing is pre-started here.
    { command: `node "${server}" "${workspace}"`, env: { ...process.env, RTL_HARNESS_OWNER_PID: String(process.pid) }, url: 'http://127.0.0.1:4320/rtl-report-dashboard.html', gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 }, reuseExistingServer: false, timeout: 90_000 },
  ],
});
