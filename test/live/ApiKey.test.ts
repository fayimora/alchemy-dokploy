import { Credentials, credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import * as UserApi from "../../src/api/user.ts";
import {
  ApiKey,
  ApiKeyProvider,
  type ApiKeyAttributes,
  type ApiKeyProps,
} from "../../src/ApiKey.ts";
import { DokployAuth } from "../../src/AuthProvider.ts";
import { fromAuthProvider } from "../../src/Credentials.ts";
import { Target } from "../../src/internal/Target.ts";
import { transport } from "../../src/internal/Transport.ts";
import { Providers } from "../../src/Providers.ts";
import { failure, guardResolvedCredentials, liveTest, stateKey } from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

/**
 * The key the provider acts with in place of the suite's, while set: a
 * test sets it to a key its stack made, to destroy that key with itself.
 */
const actingKey: { current?: Redacted.Redacted<string> } = {};

const switchable = Layer.effect(
  Credentials,
  Effect.map(Credentials, (resolve) =>
    Effect.map(resolve, (config) =>
      actingKey.current === undefined ? config : { ...config, apiKey: actingKey.current },
    ),
  ),
).pipe(Layer.provide(fromAuthProvider()));

const { test } = liveTest({
  providers: Layer.effect(Providers, Provider.collection([ApiKey])).pipe(
    Layer.provide(ApiKeyProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(switchable),
    Layer.provideMerge(transport),
    Layer.provideMerge(DokployAuth),
    Layer.provideMerge(ProfileStoreLive),
    Layer.provideMerge(CredentialsStoreLive),
    Layer.orDie,
  ) as never,
});

const declare = (props: ApiKeyProps = {}) => ApiKey("Key", props);

/** The scope a key acts in, read through that key. */
const actingAs = (key: ApiKeyAttributes) =>
  Effect.flatMap(Credentials, (resolve) => resolve).pipe(
    Effect.flatMap(({ url }) =>
      UserApi.scope().pipe(
        Effect.provide(Layer.mergeAll(credentials({ url, apiKey: key.key }), transport)),
      ),
    ),
  );

const listed = (apiKeyId: string) =>
  Effect.map(UserApi.apiKeys(), (keys) => keys.find((key) => key.id === apiKeyId));

/**
 * Delete, with the suite's key, the keys this test made that still hold
 * the name they were made with; a passing test leaves none. The suite's
 * own keys, listed when the test started, are never touched.
 */
const removeMade = (made: Map<string, string>, suiteKeys: ReadonlySet<string>) =>
  Effect.suspend(() => {
    actingKey.current = undefined;
    return Effect.forEach([...made], ([apiKeyId, name]) =>
      Effect.flatMap(listed(apiKeyId), (row) =>
        row?.name === name && !suiteKeys.has(apiKeyId)
          ? UserApi.deleteApiKey(apiKeyId).pipe(
              Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void),
            )
          : Effect.void,
      ),
    );
  });

const suiteKeyIds = Effect.map(UserApi.apiKeys(), (keys) => new Set(keys.map((key) => key.id)));

test.provider(
  "mints a key with no rate limit, which answers past Dokploy's default limit, then deletes it",
  (stack) => {
    const made = new Map<string, string>();
    let suiteKeys: ReadonlySet<string> = new Set();
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      suiteKeys = yield* suiteKeyIds;
      const suite = yield* UserApi.scope();
      const before = Date.now();
      // One day is Better Auth's shortest lifetime.
      const key = yield* stack.deploy(
        declare({ prefix: "alchemy_test", expiresInSeconds: 86_400 }),
      );
      made.set(key.apiKeyId, key.name);
      expect(key).toMatchObject({
        organizationId: suite.organizationId,
        userId: suite.userId,
        prefix: "alchemy_test",
        expiresInSeconds: 86_400,
      });
      const expiresIn = Date.parse(key.expiresAt!) - before;
      expect(expiresIn).toBeGreaterThan(86_300_000);
      expect(expiresIn).toBeLessThan(86_700_000);
      expect(yield* listed(key.apiKeyId)).toMatchObject({
        name: key.name,
        prefix: "alchemy_test",
        enabled: true,
      });
      // State keeps the key as `Redacted`, for the state store to encrypt.
      const state = yield* yield* State.State;
      const row: any = yield* state.get(stateKey(stack, "Key"));
      expect(Redacted.isRedacted(row.attr.key)).toBe(true);

      // Dokploy's default would refuse the sixth call of the day.
      for (let call = 0; call < 11; call++) {
        expect(yield* actingAs(key)).toMatchObject({
          organizationId: suite.organizationId,
          userId: suite.userId,
        });
      }

      yield* stack.destroy();
      expect(yield* listed(key.apiKeyId)).toBeUndefined();
      expect(yield* failure(actingAs(key))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "Unauthorized",
      });
    }).pipe(Effect.ensuring(Effect.suspend(() => removeMade(made, suiteKeys)).pipe(Effect.ignore)));
  },
  { timeout: 120_000 },
);

test.provider(
  "binds a key to another organization of the user, where it acts, then deletes it",
  (stack) => {
    const made = new Map<string, string>();
    let suiteKeys: ReadonlySet<string> = new Set();
    return Effect.scoped(
      Effect.gen(function* () {
        yield* guardResolvedCredentials;
        suiteKeys = yield* suiteKeyIds;
        const suite = yield* UserApi.scope();
        const second = yield* secondOrganization;
        const key = yield* stack.deploy(declare({ organizationId: second.organizationId }));
        made.set(key.apiKeyId, key.name);
        expect(key.organizationId).toBe(second.organizationId);
        expect(yield* actingAs(key)).toMatchObject({
          organizationId: second.organizationId,
          userId: suite.userId,
        });

        yield* stack.destroy();
        expect(yield* listed(key.apiKeyId)).toBeUndefined();
        expect(yield* failure(actingAs(key))).toMatchObject({ reason: "Unauthorized" });
      }).pipe(
        Effect.ensuring(Effect.suspend(() => removeMade(made, suiteKeys)).pipe(Effect.ignore)),
      ),
    );
  },
  { timeout: 120_000 },
);

test.provider(
  "refuses to destroy the key the stack acts with, and destroys it with another key",
  (stack) => {
    const made = new Map<string, string>();
    let suiteKeys: ReadonlySet<string> = new Set();
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      suiteKeys = yield* suiteKeyIds;
      const key = yield* stack.deploy(declare());
      made.set(key.apiKeyId, key.name);

      actingKey.current = key.key;
      expect(yield* failure(stack.destroy())).toMatchObject({
        _tag: "Dokploy.ApiKeyIsCredential",
        apiKeyId: key.apiKeyId,
      });
      expect(yield* listed(key.apiKeyId)).toMatchObject({ name: key.name });

      actingKey.current = undefined;
      yield* stack.destroy();
      expect(yield* listed(key.apiKeyId)).toBeUndefined();
    }).pipe(Effect.ensuring(Effect.suspend(() => removeMade(made, suiteKeys)).pipe(Effect.ignore)));
  },
  { timeout: 120_000 },
);

test.provider("finds Dokploy's shortest key lifetime at one day", () => {
  const made = new Map<string, string>();
  let suiteKeys: ReadonlySet<string> = new Set();
  return Effect.gen(function* () {
    yield* guardResolvedCredentials;
    suiteKeys = yield* suiteKeyIds;
    const suite = yield* UserApi.scope();
    const name = `alchemy-test-k-${Date.now().toString(36)}`;
    const refused = yield* failure(
      UserApi.createApiKey({ name, boundTo: suite.organizationId, expiresInSeconds: 86_399 }).pipe(
        Effect.tap((created) => Effect.sync(() => made.set(created.id, created.name))),
      ),
    );
    expect(refused).toMatchObject({
      _tag: "Dokploy.RequestFailed",
      reason: "InternalServerError",
      description: "the expiry is shorter than Dokploy allows",
    });
    expect((yield* UserApi.apiKeys()).filter((key) => key.name === name)).toEqual([]);
  }).pipe(Effect.ensuring(Effect.suspend(() => removeMade(made, suiteKeys)).pipe(Effect.ignore)));
});
