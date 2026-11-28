import { defineConfig } from "vitest/config";
export default defineConfig({ test: {
    environment: "node",
    include: ["tools/rtl-scanner/tests/**/*.test.ts"],
    exclude: ["tools/rtl-scanner/tests/policy-historical.test.ts"],
    // Bounded parallelism: the suite starts companions, dashboards and browsers, and timing-bound tests fail under heavy load.
    maxWorkers: 4,
    // Every run gets its own temporary root, removed after the run, so overlay tests leave nothing in the OS temporary directory.
    globalSetup: ["tools/rtl-scanner/tests/support/temp-root.ts"]
  } });
