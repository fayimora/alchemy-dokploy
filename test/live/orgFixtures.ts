import { randomBytes } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Credentials, credentials } from "@distilled.cloud/dokploy/Credentials";
import { Data, Effect, Layer, Redacted, Schema } from "effect";
import { mutation, whenNotFound } from "../../src/api/operation.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as UserApi from "../../src/api/user.ts";
import { transport } from "../../src/internal/Transport.ts";
import { guardResolvedCredentials, TEST_PREFIX } from "./helpers.ts";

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
  readonly clients: Layer.Layer<Dokploy.DokployOpContext>;
}

const suffix = () => randomBytes(4).toString("hex");

// `organization.delete` has no function in the API layer, which never
// deletes an organization; the helper deletes only its own, which holds
// nothing.
const deleteOrganization = (organizationId: string) =>
  Dokploy.organization.deleteOrganization({ organizationId }).pipe(
    mutation(
      "organization.delete",
      Schema.Unknown,
      whenNotFound(
        /^Organization not found$/,
        () => new OrganizationApi.OrganizationNotFound({ organizationId }),
      ),
    ),
    Effect.catchTag("Dokploy.OrganizationNotFound", () => Effect.void),
  );

const deleteKey = (apiKeyId: string) =>
  UserApi.deleteApiKey(apiKeyId).pipe(Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void));

/**
 * Make a second organization and a key bound to it, and remove both by id
 * when the scope closes. Needs the suite's API clients.
 */
export const secondOrganization = Effect.gen(function* () {
  yield* guardResolvedCredentials;
  const { url } = yield* yield* Credentials;
  const suite = yield* UserApi.scope();
  const suiteKeys = new Set((yield* UserApi.apiKeys()).map((key) => key.id));

  const organization = yield* Effect.acquireRelease(
    OrganizationApi.create({ name: `${TEST_PREFIX}org-${suffix()}` }),
    (created) =>
      created.id === suite.organizationId
        ? Effect.die(new NotOurs({ object: "organization", id: created.id }))
        : deleteOrganization(created.id).pipe(Effect.orDie),
  );
  if (organization.id === suite.organizationId || !organization.name.startsWith(TEST_PREFIX)) {
    return yield* new NotOurs({ object: "organization", id: organization.id });
  }

  const key = yield* Effect.acquireRelease(
    UserApi.createApiKey({ name: `${TEST_PREFIX}key-${suffix()}`, boundTo: organization.id }),
    (created) =>
      suiteKeys.has(created.id)
        ? Effect.die(new NotOurs({ object: "API key", id: created.id }))
        : deleteKey(created.id).pipe(Effect.orDie),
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
