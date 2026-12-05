import { execFileSync } from "node:child_process";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { Duration, Effect, Fiber, Redacted } from "effect";
import * as ServerApi from "../../../src/api/server.ts";
import { Server } from "../../../src/Server.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { TEST_PREFIX } from "../helpers.ts";
import { scratchTest } from "../scratch.ts";
import { whileSshBlocked } from "./sshBlock.ts";

// Dokploy.Server with `setup: "install"` against the remote test server, a
// host that is already set up for Dokploy. Each test registers the host a
// second time and checks that no setup is sent to a host Dokploy's check
// passes. A wrong setup would run Dokploy's install script again on the
// host the other remote tests use, so every test here runs only with
// DOKPLOY_TEST_REMOTE_DISRUPTIVE=1. Destroy keeps each registration, and
// none is removed here: each reached the VM, and Dokploy's removal would
// also remove the VM's monitoring services. `infra/remote-down.sh` removes
// them with every server row at the VM's address.

const { test } = scratchTest();

const DISRUPTIVE = process.env.DOKPLOY_TEST_REMOTE_DISRUPTIVE === "1";

const NAME = `${TEST_PREFIX}remote-install`;

/** The remote test server, checked against the panel and its Swarm. */
const guardRemote = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  return yield* Effect.tryPromise({
    try: () => assertRemoteTarget({ url: config.url, apiKey: Redacted.value(config.apiKey) }),
    catch: (cause) =>
      cause instanceof TestTargetRefused
        ? cause
        : new TestTargetRefused({ message: "The remote target check could not run." }),
  });
});

/** The rows of `serverId`, to see it kept. */
const rowsOf = (serverId: string) =>
  Effect.map(ServerApi.rows(), (rows) => rows.filter((row) => row.serverId === serverId));

test.provider.skipIf(!DISRUPTIVE)(
  "verifies a set-up host without sending setup, and keeps the registration on destroy",
  (stack) =>
    Effect.gen(function* () {
      const remote = yield* guardRemote;
      const recorded = yield* stack.deploy(
        Effect.sync(() => Server.lookup({ serverId: remote.serverId })),
      );
      const server = yield* stack.deploy(
        Server("Edge", {
          name: NAME,
          ipAddress: remote.address,
          sshKeyId: recorded.sshKeyId,
          setup: "install",
        }),
      );
      expect(server.nodeId).toBe(remote.nodeId);
      expect(yield* ServerApi.setupRows(server.serverId)).toEqual([]);
      yield* stack.destroy();
      expect((yield* rowsOf(server.serverId)).map((row) => row.serverId)).toEqual([
        server.serverId,
      ]);
    }),
  { timeout: 600_000 },
);

test.provider.skipIf(!DISRUPTIVE)(
  "waits for the host to answer SSH before it checks it",
  (stack) =>
    Effect.gen(function* () {
      const remote = yield* guardRemote;
      const recorded = yield* stack.deploy(
        Effect.sync(() => Server.lookup({ serverId: remote.serverId })),
      );
      const blockScript = new URL("../../../infra/remote-block.sh", import.meta.url).pathname;
      const deploying = yield* whileSshBlocked(
        (action) => execFileSync(blockScript, [action], { stdio: "inherit" }),
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            stack.deploy(
              Server("Edge", {
                name: NAME,
                ipAddress: remote.address,
                sshKeyId: recorded.sshKeyId,
                setup: "install",
              }),
            ),
          );
          // Longer than one SSH timeout of Dokploy's, 20 s, and shorter than the wait.
          yield* Effect.sleep(Duration.seconds(45));
          return fiber;
        }),
      );
      const server = yield* Fiber.join(deploying);
      expect(server.nodeId).toBe(remote.nodeId);
      expect(yield* ServerApi.setupRows(server.serverId)).toEqual([]);
      yield* stack.destroy();
      expect((yield* rowsOf(server.serverId)).map((row) => row.serverId)).toEqual([
        server.serverId,
      ]);
    }),
  { timeout: 900_000 },
);
