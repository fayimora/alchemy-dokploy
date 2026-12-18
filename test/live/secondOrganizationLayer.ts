import * as Test from "@alchemy.run/test/Vitest";
import * as DokployUser from "@distilled.cloud/dokploy/user";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { mutation, query } from "../../src/api/operation.ts";
import * as UserApi from "../../src/api/user.ts";
import { apiClients } from "../../src/Providers.ts";
import { secondOrganization, type SecondOrganization } from "./orgFixtures.ts";

// Members and invitations are written in a second `alchemy-test-`
// organization, made before a file's first test and removed after its last,
// so no test writes the suite's own organization. Dokploy keeps an account
// when its organization is deleted, so the accounts the tests made there are
// removed first, by the user ids their creates answered.

/** How many organizations the user belongs to, or `undefined` when Dokploy does not say. */
const organizationsOf = (userId: string) =>
  DokployUser.checkUserOrganizations({ userId }).pipe(
    query("user.checkUserOrganizations", Schema.Number),
    Effect.orElseSucceed(() => undefined),
  );

/**
 * Remove each account a test made: only while the second organization lists
 * it as a member that is neither the suite's user nor an owner, and it
 * belongs to no other organization, so it owns none. Removing an account
 * removes every organization it owns. Any other account is kept and named.
 */
const removeMadeAccounts = (made: ReadonlySet<string>) =>
  Effect.gen(function* () {
    if (made.size === 0) return;
    const acting = yield* UserApi.scope();
    const members = yield* UserApi.all();
    const kept: Array<string> = [];
    for (const userId of made) {
      const row = members.find((member) => member.userId === userId);
      const keep =
        row === undefined ||
        userId === acting.userId ||
        row.role === "owner" ||
        (yield* organizationsOf(userId)) !== 1;
      if (keep) {
        kept.push(userId);
        continue;
      }
      yield* DokployUser.deleteUser({ userId }).pipe(mutation("user.remove", Schema.Unknown));
    }
    const left = (yield* UserApi.all()).filter(
      (row) => made.has(row.userId) && !kept.includes(row.userId),
    );
    if (left.length > 0) return yield* Effect.die("A test account is still in the organization.");
    if (kept.length > 0) {
      yield* Effect.logWarning(
        `Kept test accounts not shown to belong to the second organization alone: ${kept.join(", ")}`,
      );
    }
  });

/**
 * Make the second organization before the file's first test and remove it,
 * with the accounts tests made in it, after the last. `providers` builds a
 * test layer on its clients, which exist only once the first test starts.
 * A test passes `madeAccount` the user id each account create answered.
 */
export const inSecondOrganization = <A, E, R>(
  providers: (clients: SecondOrganization["clients"]) => Layer.Layer<A, E, R>,
) => {
  const made = new Set<string>();
  // Hooks of their own, run with the services a test file's hooks get.
  const { beforeAll, afterAll } = Test.make({ providers: apiClients() as never });
  let second: SecondOrganization | undefined;
  let scope: Scope.Closeable | undefined;
  const ready = beforeAll(
    Effect.gen(function* () {
      scope = yield* Scope.make();
      const suite = yield* Layer.buildWithScope(apiClients(), scope);
      second = yield* secondOrganization.pipe(Effect.provideContext(suite), Scope.provide(scope));
      return second;
    }),
  );
  afterAll(
    Effect.suspend(() =>
      second === undefined
        ? Effect.void
        : removeMadeAccounts(made).pipe(Effect.provide(second.clients)),
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => (scope === undefined ? Effect.void : Scope.close(scope, Exit.void))),
      ),
    ),
  );
  return {
    providers: Layer.unwrap(
      Effect.flatMap(ready, (organization: SecondOrganization | undefined) =>
        organization === undefined
          ? Effect.die("The second organization was not made.")
          : Effect.succeed(providers(organization.clients)),
      ),
    ),
    madeAccount: (userId: string) => void made.add(userId),
  };
};
