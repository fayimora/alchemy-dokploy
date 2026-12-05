import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import * as State from "alchemy/State";
import { Effect, Redacted } from "effect";
import * as ServerApi from "../../../src/api/server.ts";
import { Server } from "../../../src/Server.ts";
import { SshKey } from "../../../src/SshKey.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { failure, stateKey, TEST_PREFIX, type StackName } from "../helpers.ts";
import { scratchTest } from "../scratch.ts";

// Dokploy.Server against the remote test server, a host that is already set
// up for Dokploy and registered under the id in the remote record. Each
// test checks the record against the panel and the host before any write.
// No hook sweeps leftovers: a test removes only what it recorded, and only
// once the remote check passed, so a refused remote deletes nothing.

const { test } = scratchTest();

const NAME = `${TEST_PREFIX}remote-server`;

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

/** The id and create token the state row of `Edge` records, once it has both. */
const recordedRegistration = (stack: StackName) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get(stateKey(stack, "Edge"));
    const attr = (row !== undefined && "attr" in row ? row.attr : undefined) as
      | { readonly serverId?: unknown; readonly attempt?: unknown }
      | undefined;
    return typeof attr?.serverId === "string" && typeof attr.attempt === "string"
      ? { serverId: attr.serverId, description: `alchemy-create-attempt/v1/${attr.attempt}` }
      : undefined;
  });

/**
 * Remove the registration this run made, only while the row still holds
 * this run's create token and `unreachable` holds for it: an SSH port or a
 * key the host refuses. Dokploy's removal then cannot reach the host, so
 * the host's monitoring services stay.
 */
const removeOwnUnreachable = (
  stack: StackName,
  unreachable: (row: ServerApi.ServerRow) => boolean,
) =>
  Effect.gen(function* () {
    const own = yield* recordedRegistration(stack);
    if (own === undefined) return;
    const row = (yield* ServerApi.rows()).find((item) => item.serverId === own.serverId);
    if (row === undefined || row.description !== own.description || !unreachable(row)) return;
    yield* ServerApi.remove(own.serverId).pipe(
      Effect.catchTag("Dokploy.ServerNotFound", () => Effect.void),
    );
  });

test.provider("looks up the recorded server with its one Swarm node", (stack) =>
  Effect.gen(function* () {
    const remote = yield* guardRemote;
    const found = yield* stack.deploy(
      Effect.sync(() => Server.lookup({ serverId: remote.serverId })),
    );
    yield* stack.destroy();
    expect(Object.keys(found).sort()).toEqual([
      "dockerCleanup",
      "ipAddress",
      "name",
      "nodeId",
      "port",
      "serverId",
      "sshKeyId",
      "target",
      "username",
    ]);
    expect(found.serverId).toBe(remote.serverId);
    expect(found.ipAddress === remote.address).toBe(true);
    expect(found.nodeId).toBe(remote.nodeId);
  }),
);

// The second registration stays in Dokploy after the test: removing it
// while SSH works would also remove the host's Vector and cAdvisor
// services, which the recorded registration may run. infra/remote-down.sh
// removes every registration of the host before it deletes the server.
test.provider(
  "registers the host again, verifies the same node, renames it, and forgets it on destroy",
  (stack) =>
    Effect.gen(function* () {
      const remote = yield* guardRemote;
      const recorded = yield* stack.deploy(
        Effect.sync(() => Server.lookup({ serverId: remote.serverId })),
      );
      const declare = (name: string) =>
        Server("Edge", { name, ipAddress: remote.address, sshKeyId: recorded.sshKeyId });

      const server = yield* stack.deploy(declare(NAME));
      expect(server.serverId).not.toBe(remote.serverId);
      expect(server.nodeId).toBe(remote.nodeId);
      expect(server.dockerCleanup).toBe(false);
      const own = Effect.map(ServerApi.rows(), (rows) =>
        rows.filter((row) => row.serverId === server.serverId),
      );
      expect(yield* own).toEqual([
        expect.objectContaining({
          name: NAME,
          description: server.markerValue,
          enableDockerCleanup: false,
          serverType: "deploy",
          serverStatus: "active",
        }),
      ]);

      const renamed = yield* stack.deploy(declare(`${NAME}-renamed`));
      expect(renamed.serverId).toBe(server.serverId);
      expect(yield* own).toEqual([
        expect.objectContaining({ name: `${NAME}-renamed`, enableDockerCleanup: false }),
      ]);

      yield* stack.destroy();
      expect((yield* own).map((row) => row.serverId)).toEqual([server.serverId]);
    }),
);

test.provider("keeps a registration on a port where nothing answers SSH", (stack) =>
  Effect.gen(function* () {
    const remote = yield* guardRemote;
    yield* Effect.gen(function* () {
      const recorded = yield* stack.deploy(
        Effect.sync(() => Server.lookup({ serverId: remote.serverId })),
      );
      const error = yield* failure(
        stack.deploy(
          Server("Edge", {
            name: NAME,
            ipAddress: remote.address,
            port: 1,
            sshKeyId: recorded.sshKeyId,
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "connection" });
      const own = (yield* recordedRegistration(stack))!;
      expect(
        (yield* ServerApi.rows()).filter((row) => row.description === own.description),
      ).toEqual([expect.objectContaining({ serverId: own.serverId, port: 1 })]);
    }).pipe(
      Effect.ensuring(removeOwnUnreachable(stack, (row) => row.port === 1).pipe(Effect.ignore)),
    );
  }),
);

test.provider("keeps a registration whose key the host does not authorize", (stack) =>
  Effect.gen(function* () {
    const remote = yield* guardRemote;
    const keys: { stranger?: string } = {};
    yield* Effect.gen(function* () {
      const keyOf = SshKey("StrangerKey", { name: `${TEST_PREFIX}remote-stranger-key` });
      const key = yield* stack.deploy(keyOf);
      keys.stranger = key.sshKeyId;
      const error = yield* failure(
        stack.deploy(
          Effect.all([
            keyOf,
            Server("Edge", { name: NAME, ipAddress: remote.address, sshKeyId: key.sshKeyId }),
          ]),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServerNotVerified", reason: "authentication" });
      const own = (yield* recordedRegistration(stack))!;
      expect(
        (yield* ServerApi.rows()).filter((row) => row.description === own.description),
      ).toEqual([expect.objectContaining({ serverId: own.serverId, sshKeyId: key.sshKeyId })]);
    }).pipe(
      Effect.ensuring(
        removeOwnUnreachable(
          stack,
          (row) => keys.stranger !== undefined && row.sshKeyId === keys.stranger,
        ).pipe(Effect.ignore),
      ),
    );
  }),
);
