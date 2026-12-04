import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as ServerApi from "../../../src/api/server.ts";
import { Server } from "../../../src/Server.ts";
import { SshKey } from "../../../src/SshKey.ts";
import { readRemoteRecord } from "../../guard.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "../helpers.ts";

// Dokploy.Server against the remote test server, a host that is already set
// up for Dokploy and registered under the id in the remote record. The
// global setup has checked the record against the panel and the host.

const { test } = liveTest();

const remote = readRemoteRecord();
const NAME = `${TEST_PREFIX}remote-server`;

const lookupRecorded = () => Server.lookup({ serverId: remote.serverId! });

/** The server rows named as these tests name their own. */
const named = Effect.map(ServerApi.rows(), (rows) =>
  rows.filter((row) => row.name.startsWith(NAME)),
);

/**
 * Remove the rows these tests registered. Dokploy's removal also removes its
 * Vector and cAdvisor services from the host, which the remote test server
 * does not run.
 */
const removeNamed = Effect.flatMap(named, (rows) =>
  Effect.forEach(rows, (row) =>
    ServerApi.remove(row.serverId).pipe(
      Effect.catchTag("Dokploy.ServerNotFound", () => Effect.void),
    ),
  ),
);

test.provider("looks up the recorded server with its one Swarm node", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const found = yield* stack.deploy(Effect.sync(lookupRecorded));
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

test.provider(
  "registers the host again, verifies the same node, renames it, and forgets it on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const recorded = yield* stack.deploy(Effect.sync(lookupRecorded));
      const declare = (name: string) =>
        Server("Edge", { name, ipAddress: remote.address, sshKeyId: recorded.sshKeyId });

      const server = yield* stack.deploy(declare(NAME));
      expect(server.serverId).not.toBe(remote.serverId);
      expect(server.nodeId).toBe(remote.nodeId);
      expect(server.dockerCleanup).toBe(false);
      expect(yield* named).toEqual([
        expect.objectContaining({
          serverId: server.serverId,
          description: server.markerValue,
          enableDockerCleanup: false,
          serverType: "deploy",
          serverStatus: "active",
        }),
      ]);

      const renamed = yield* stack.deploy(declare(`${NAME}-renamed`));
      expect(renamed.serverId).toBe(server.serverId);
      expect(yield* named).toEqual([
        expect.objectContaining({ name: `${NAME}-renamed`, enableDockerCleanup: false }),
      ]);

      yield* stack.destroy();
      expect((yield* named).map((row) => row.serverId)).toEqual([server.serverId]);
    }).pipe(Effect.ensuring(removeNamed.pipe(Effect.ignore))),
);

test.provider("removes a registration on a port where nothing answers SSH", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const recorded = yield* stack.deploy(Effect.sync(lookupRecorded));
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
    expect(error).toMatchObject({
      _tag: "Dokploy.ServerNotVerified",
      reason: "connection",
      registration: "removed",
    });
    expect(yield* named).toEqual([]);
  }).pipe(Effect.ensuring(removeNamed.pipe(Effect.ignore))),
);

test.provider("removes a registration whose key the host does not authorize", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const keyOf = SshKey("StrangerKey", { name: `${TEST_PREFIX}remote-stranger-key` });
    const key = yield* stack.deploy(keyOf);
    const error = yield* failure(
      stack.deploy(
        Effect.all([
          keyOf,
          Server("Edge", { name: NAME, ipAddress: remote.address, sshKeyId: key.sshKeyId }),
        ]),
      ),
    );
    expect(error).toMatchObject({
      _tag: "Dokploy.ServerNotVerified",
      reason: "authentication",
      registration: "removed",
    });
    expect(yield* named).toEqual([]);
  }).pipe(Effect.ensuring(removeNamed.pipe(Effect.ignore))),
);
