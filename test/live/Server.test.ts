import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as ServerApi from "../../src/api/server.ts";
import { Server } from "../../src/Server.ts";
import { SshKey } from "../../src/SshKey.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const NAME = `${TEST_PREFIX}server`;

/** The server rows named as this test names its own. */
const named = Effect.map(ServerApi.rows(), (rows) => rows.filter((row) => row.name === NAME));

/** Remove the rows a failure left; a passing test leaves none. */
const removeNamed = Effect.flatMap(named, (rows) =>
  Effect.forEach(rows, (row) =>
    ServerApi.remove(row.serverId).pipe(
      Effect.catchTag("Dokploy.ServerNotFound", () => Effect.void),
    ),
  ),
);

// Dokploy does not contact the host when it registers a server, so a
// registration at an address that cannot resolve is safe on the test
// instance. Its check then fails over SSH, and the provider removes the row
// it made.
test.provider("removes a registration whose host cannot be reached", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const keyOf = SshKey("ServerKey", { name: `${TEST_PREFIX}server-key` });
    const key = yield* stack.deploy(keyOf);
    const error = yield* failure(
      stack.deploy(
        Effect.all([
          keyOf,
          Server("Edge", {
            name: NAME,
            ipAddress: "alchemy-test-server.invalid",
            sshKeyId: key.sshKeyId,
          }),
        ]),
      ),
    );
    expect(error).toMatchObject({
      _tag: "Dokploy.ServerNotVerified",
      reason: "connection",
      missing: [],
      registration: "removed",
    });
    expect(yield* named).toEqual([]);
  }).pipe(Effect.ensuring(removeNamed.pipe(Effect.ignore))),
);
