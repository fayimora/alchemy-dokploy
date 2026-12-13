import { randomUUID } from "node:crypto";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { Application } from "../../src/Application.ts";
import { Compose } from "../../src/Compose.ts";
import { Project } from "../../src/Project.ts";
import { readApplicationLogs, readComposeLogs } from "../../src/RuntimeLogs.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const WHOAMI = "traefik/whoami:v1.10";

/** Prints the token once, then sleeps and stops at once on SIGTERM. */
const file = (token: string) =>
  [
    "services:",
    "  talk:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "echo said-${token}; trap 'exit 0' TERM; sleep 86400 & wait"]`,
    "  quiet:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "trap 'exit 0' TERM; sleep 86400 & wait"]`,
    "",
  ].join("\n");

test.provider("reads the logs of a deployed application and Compose", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const token = randomUUID().slice(0, 8);
    const { web, talk } = yield* stack.deploy(
      Effect.gen(function* () {
        const project = yield* Project("LogsProject", { name: `${TEST_PREFIX}logs-project` });
        const web = yield* Application("LogsWeb", {
          name: `${TEST_PREFIX}logs-web`,
          environmentId: project.defaultEnvironmentId,
          source: { type: "docker", image: WHOAMI },
          rollout,
        });
        const talk = yield* Compose("LogsTalk", {
          name: `${TEST_PREFIX}logs-talk`,
          environmentId: project.defaultEnvironmentId,
          composeFile: file(token),
          rollout: { timeout: "3 minutes", settle: "3 seconds" },
        });
        return { web, talk };
      }),
    );

    const app = yield* readApplicationLogs(web, { tail: 100 });
    expect(Redacted.value(app.text)).toContain("Starting up on port 80");
    expect(app.lines).toBeGreaterThan(0);
    expect(app.lines).toBeLessThanOrEqual(100);

    const said = yield* readComposeLogs(talk, { tail: 100, service: "talk" });
    expect(Redacted.value(said.text)).toContain(`said-${token}`);
    expect(said.service).toBe("talk");
    expect(talk.containers?.talk?.[0]).toBe(said.containerId);

    const quiet = yield* readComposeLogs(talk, { tail: 100, service: "quiet" });
    expect(Redacted.value(quiet.text)).not.toContain(token);

    expect(yield* failure(readComposeLogs(talk, { tail: 100 }))).toMatchObject({
      _tag: "Dokploy.RuntimeLogsUnavailable",
      reason: "service-required",
    });

    yield* stack.destroy();
  }),
);
