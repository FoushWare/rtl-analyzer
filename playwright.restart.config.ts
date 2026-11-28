import { defineConfig } from '@playwright/test';
import { project } from './tests/e2e/portable-fixture.mjs';

// No web servers: the restart tests start and stop their own companion (4318) and dashboard session server (4320), and the
// companion starts the original application runtime (4200) for each copied project. Port ownership stays with the test.
export default defineConfig({
  testDir: './tests/e2e',
  metadata: { portableFixtureRoot: project },
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  use: { browserName: 'chromium', viewport: { width: 1440, height: 1000 } },
});
