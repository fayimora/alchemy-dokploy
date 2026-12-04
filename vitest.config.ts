import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          // Fixtures, pure functions and fake HTTP: nothing here reaches Dokploy.
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: ["test/live/**"],
        },
      },
      {
        test: {
          name: "live",
          include: ["test/live/**/*.test.ts"],
          exclude: ["test/live/remote/**"],
          // Refuses the whole run unless the credentials reach the recorded test instance.
          globalSetup: ["test/live/setup.ts"],
          // Every live file uses the one test instance, so files run one at a time.
          fileParallelism: false,
          // Runs after the unit project.
          sequence: { groupOrder: 1 },
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          // Deploys to the remote test server through the test instance.
          name: "live-remote",
          include: ["test/live/remote/*.test.ts"],
          // Refuses the whole run unless the remote record matches the panel and the server.
          globalSetup: ["test/live/remote/setup.ts"],
          // The remote files share the one panel and the one remote server.
          fileParallelism: false,
          sequence: { groupOrder: 2 },
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
