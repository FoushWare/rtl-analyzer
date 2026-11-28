import { defineConfig } from '@playwright/test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guided Setup -> Live Preview -> Accept -> Validate -> Apply -> Rollback on a disposable, zero-config copy of the pinned
// Atlas fixture. The application under test is chosen by RTL_GUIDED_APP (invoicing | procurement); the npm script runs the
// spec once per application, each time with a fresh workspace, dashboard and companion.
// The workspace is created once per run (workers inherit it through the environment) and removed when the run ends.
const app = process.env.RTL_GUIDED_APP ?? 'invoicing';
if (!process.env.RTL_GUIDED_WORKSPACE) {
  process.env.RTL_GUIDED_WORKSPACE = mkdtempSync(join(realpathSync(tmpdir()), 'rtl-guided-e2e-'));
  const owned = process.env.RTL_GUIDED_WORKSPACE;
  if (!process.env.RTL_E2E_KEEP_WORKSPACE) process.on('exit', () => rmSync(owned, { recursive: true, force: true }));
  else console.error(`RTL_E2E_WORKSPACE=${owned}`);
}
const workspace = process.env.RTL_GUIDED_WORKSPACE;
const server = fileURLToPath(new URL('./tests/e2e/serve-guided-setup.mjs', import.meta.url));

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: /guided-setup-workflow\.spec\.ts$/,
  metadata: { guidedApp: app, guidedWorkspace: workspace },
  fullyParallel: false,
  workers: 1,
  timeout: 300_000,
  use: { browserName: 'chromium', viewport: { width: 1440, height: 1000 } },
  webServer: [
    // The product's own default dashboard, in its interactive no-configuration state. The companion and the dev servers are
    // started by the product after the plan is approved in the page; nothing is pre-started here.
    { command: `node "${server}" "${workspace}"`, env: { ...process.env, RTL_HARNESS_OWNER_PID: String(process.pid) }, url: 'http://127.0.0.1:4320/rtl-report-dashboard.html', gracefulShutdown: { signal: 'SIGTERM', timeout: 20_000 }, reuseExistingServer: false, timeout: 90_000 },
  ],
});
