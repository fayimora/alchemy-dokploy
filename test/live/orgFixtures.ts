import { randomBytes } from "node:crypto";
import { Credentials, credentials } from "@distilled.cloud/dokploy/Credentials";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Data, Effect, Layer, Redacted } from "effect";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as UserApi from "../../src/api/user.ts";
import { transport } from "../../src/internal/Transport.ts";
import { guardResolvedCredentials, TEST_PREFIX } from "./helpers.ts";
import { deleteOrganization, fixturesInUse } from "./organizations.ts";

// A second `alchemy-test-` organization and an API key of the suite's user
// bound to it, made through the API for tests that need another
// organization: a key there sees nothing of the suite's organization. Both
// are removed by id when the scope closes, the key first. Nothing here
// writes the suite's own user, organization, membership or key: the
// organization and key ids it removes are the ones its creates answered,
// and each is checked against the suite's before the request.

/** A removal named something this helper did not make. */
export class NotOurs extends Data.TaggedError("Test.NotOurs")<{
  readonly object: "organization" | "API key";
  readonly id: string;
}> {
  override get message() {
    return `The test helper refused to remove ${this.object} ${this.id}: it is not one it made.`;
  }
}

/** The organization this helper made, and a key of the suite's user that acts in it. */
export interface SecondOrganization {
  readonly organizationId: string;
  readonly name: string;
  readonly apiKeyId: string;
  readonly apiKey: Redacted.Redacted<string>;
  /** The SDK's clients, acting in the second organization through its key. */
  readonly clients: Layer.Layer<DokployOpContext>;
}

const suffix = () => randomBytes(4).toString("hex");

const deleteKey = (apiKeyId: string) =>
  UserApi.deleteApiKey(apiKeyId).pipe(Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void));

/** Mark a made organization or key in use, so the leftover sweep leaves it until it is released. */
const inUse = (made: { readonly id: string }) => Effect.sync(() => fixturesInUse.add(made.id));

const released = (made: { readonly id: string }) =>
  Effect.sync(() => fixturesInUse.delete(made.id));

/**
 * Make a second organization and a key bound to it, and remove both by id
 * when the scope closes. Needs the suite's API clients. The leftover sweep
 * leaves both until then.
 */
export const secondOrganization = Effect.gen(function* () {
  yield* guardResolvedCredentials;
  const { url } = yield* yield* Credentials;
  const suite = yield* UserApi.scope();
  const suiteKeys = new Set((yield* UserApi.apiKeys()).map((key) => key.id));

  const organization = yield* Effect.acquireRelease(
    OrganizationApi.create({ name: `${TEST_PREFIX}org-${suffix()}` }).pipe(Effect.tap(inUse)),
    (created) =>
      (created.id === suite.organizationId
        ? Effect.die(new NotOurs({ object: "organization", id: created.id }))
        : deleteOrganization(created.id).pipe(Effect.orDie)
      ).pipe(Effect.ensuring(released(created))),
  );
  if (organization.id === suite.organizationId || !organization.name.startsWith(TEST_PREFIX)) {
    return yield* new NotOurs({ object: "organization", id: organization.id });
  }

  const key = yield* Effect.acquireRelease(
    UserApi.createApiKey({ name: `${TEST_PREFIX}key-${suffix()}`, boundTo: organization.id }).pipe(
      Effect.tap(inUse),
    ),
    (created) =>
      (suiteKeys.has(created.id)
        ? Effect.die(new NotOurs({ object: "API key", id: created.id }))
        : deleteKey(created.id).pipe(Effect.orDie)
      ).pipe(Effect.ensuring(released(created))),
  );
  if (suiteKeys.has(key.id)) return yield* new NotOurs({ object: "API key", id: key.id });

  const clients = Layer.mergeAll(credentials({ url, apiKey: key.key }), transport);
  const acting = yield* UserApi.scope().pipe(Effect.provide(clients));
  if (acting.organizationId !== organization.id || acting.userId !== suite.userId) {
    return yield* Effect.die("The second key does not act in the second organization.");
  }
  return {
    organizationId: organization.id,
    name: organization.name,
    apiKeyId: key.id,
    apiKey: key.key,
    clients,
  } satisfies SecondOrganization;
});
