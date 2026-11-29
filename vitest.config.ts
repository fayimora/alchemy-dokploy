import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Refuses the whole run unless the credentials reach the recorded test instance.
    globalSetup: ["test/setup.ts"],
    // Every live file uses the one test instance, so files run one at a time.
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
