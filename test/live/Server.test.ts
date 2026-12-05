import { expect } from "@effect/vitest";
import * as State from "alchemy/State";
import { Effect } from "effect";
import * as ServerApi from "../../src/api/server.ts";
import { Server } from "../../src/Server.ts";
import { SshKey } from "../../src/SshKey.ts";
import {
  failure,
  guardResolvedCredentials,
  stateKey,
  TEST_PREFIX,
  type StackName,
} from "./helpers.ts";
import { scratchTest } from "./scratch.ts";

// No sweep: cleanup removes only the server and key this run recorded.
const { test } = scratchTest();

const HOST = "alchemy-test-server.invalid";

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
 * Remove the server this run registered: the one `made` holds, or else
 * the id its state records, while the row still holds this run's create
 * token and the unroutable address, so Dokploy's removal reaches no host.
 */
const removeOwn = (
  stack: StackName,
  made: { own?: { readonly serverId: string; readonly description: string } },
) =>
  Effect.gen(function* () {
    const own = made.own ?? (yield* recordedRegistration(stack));
    if (own === undefined) return;
    const row = (yield* ServerApi.rows()).find((item) => item.serverId === own.serverId);
    if (row?.description !== own.description || row.ipAddress !== HOST) return;
    yield* ServerApi.remove(own.serverId).pipe(
      Effect.catchTag("Dokploy.ServerNotFound", () => Effect.void),
    );
  });

// Dokploy does not contact the host when it registers a server, so a
// registration at an address that cannot resolve is safe on the test
// instance. Its check then fails over SSH, and the provider keeps the row.
test.provider(
  "keeps a registration whose host cannot be reached, checks it again, and keeps it on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      // Cleanup starts only once the guard passed, and only for this run's row.
      const made: { own?: { readonly serverId: string; readonly description: string } } = {};
      yield* Effect.gen(function* () {
        const keyOf = SshKey("ServerKey", { name: `${TEST_PREFIX}server-key` });
        const key = yield* stack.deploy(keyOf);
        const declare = () =>
          Effect.all([
            keyOf,
            Server("Edge", {
              name: `${TEST_PREFIX}server`,
              ipAddress: HOST,
              sshKeyId: key.sshKeyId,
            }),
          ]);
        const error = yield* failure(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          reason: "connection",
          missing: [],
        });
        const own = (yield* recordedRegistration(stack))!;
        expect(own).toBeDefined();
        made.own = own;
        const holding = Effect.map(ServerApi.rows(), (rows) =>
          rows.filter((row) => row.description === own.description),
        );
        // Kept, with cleanup off as every create sends it.
        expect(yield* holding).toEqual([
          expect.objectContaining({
            serverId: own.serverId,
            ipAddress: HOST,
            serverType: "deploy",
            enableDockerCleanup: false,
          }),
        ]);

        // The next deploy checks the same registration and makes no other.
        const again = yield* failure(stack.deploy(declare()));
        expect(again).toMatchObject({
          _tag: "Dokploy.ServerNotVerified",
          serverId: own.serverId,
          reason: "connection",
        });
        expect((yield* holding).map((row) => row.serverId)).toEqual([own.serverId]);

        // Destroy forgets the registration and sends nothing: the row stays.
        yield* stack.deploy(keyOf);
        expect((yield* holding).map((row) => row.serverId)).toEqual([own.serverId]);

        // The test removes it; Dokploy's attempt to remove the host's
        // monitoring fails at the unresolvable address, and the removal goes
        // on. The key goes after, since the server names it by a plain id.
        yield* removeOwn(stack, made);
        expect(yield* holding).toEqual([]);
      }).pipe(Effect.ensuring(removeOwn(stack, made).pipe(Effect.ignore)));
    }),
);
