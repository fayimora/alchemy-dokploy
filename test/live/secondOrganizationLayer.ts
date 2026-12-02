import * as Test from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Exit, Layer, Schema, Scope } from "effect";
import { mutation } from "../../src/api/operation.ts";
import * as UserApi from "../../src/api/user.ts";
import { apiClients } from "../../src/Providers.ts";
import { secondOrganization, type SecondOrganization } from "./orgFixtures.ts";

// Members and invitations are written in a second `alchemy-test-`
// organization, made before a file's first test and removed after its last,
// so no test writes the suite's own organization. Dokploy keeps an account
// when its organization is deleted, so the accounts the tests made there are
// removed first.

/** An email of an account or invitation a test makes. */
export const TEST_EMAIL = /^alchemy-test-[a-z0-9-]+@example\.com$/;

/** Remove the accounts of the second organization that tests made: test emails, never an owner. */
const removeTestAccounts = Effect.gen(function* () {
  const acting = yield* UserApi.scope();
  const made = (yield* UserApi.all()).filter(
    (row) => row.userId !== acting.userId && row.role !== "owner" && TEST_EMAIL.test(row.email),
  );
  yield* Effect.forEach(made, (row) =>
    Dokploy.user.deleteUser({ userId: row.userId }).pipe(mutation("user.remove", Schema.Unknown)),
  );
  const left = (yield* UserApi.all()).filter((row) => made.some((m) => m.userId === row.userId));
  if (left.length > 0) return yield* Effect.die("A test account is still in the organization.");
});

/**
 * Make the second organization before the file's first test and remove it,
 * with the accounts tests made in it, after the last. `providers` builds a
 * test layer on its clients, which exist only once the first test starts.
 */
export const inSecondOrganization = <A, E, R>(
  providers: (clients: SecondOrganization["clients"]) => Layer.Layer<A, E, R>,
) => {
  // Hooks of their own, run with the services a test file's hooks get.
  const { beforeAll, afterAll } = Test.make({ providers: apiClients() as never });
  let second: SecondOrganization | undefined;
  let scope: Scope.Closeable | undefined;
  const made = beforeAll(
    Effect.gen(function* () {
      scope = yield* Scope.make();
      const suite = yield* Layer.buildWithScope(apiClients(), scope);
      second = yield* secondOrganization.pipe(Effect.provideContext(suite), Scope.provide(scope));
      return second;
    }),
  );
  afterAll(
    Effect.suspend(() =>
      second === undefined ? Effect.void : removeTestAccounts.pipe(Effect.provide(second.clients)),
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => (scope === undefined ? Effect.void : Scope.close(scope, Exit.void))),
      ),
    ),
  );
  return Layer.unwrap(
    Effect.flatMap(made, (organization: SecondOrganization | undefined) =>
      organization === undefined
        ? Effect.die("The second organization was not made.")
        : Effect.succeed(providers(organization.clients)),
    ),
  );
};
