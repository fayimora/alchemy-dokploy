import { randomBytes } from "node:crypto";
import { Credentials, type Config } from "@distilled.cloud/dokploy/Credentials";
import { ConfigError } from "@distilled.cloud/dokploy/Errors";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted } from "effect";
import { AiProvider, AiProviderProvider, type AiProviderProps } from "../../src/AiProvider.ts";
import { AiProviderAllowlist, AiProviderAllowlistProvider } from "../../src/AiProviderAllowlist.ts";
import * as AiApi from "../../src/api/ai.ts";
import { Target } from "../../src/internal/Target.ts";
import { transport } from "../../src/internal/Transport.ts";
import { apiClients, Providers } from "../../src/Providers.ts";
import { failureTag, guardResolvedCredentials, liveTest } from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

// The AI providers run in a second alchemy-test- organization, through a
// key of the suite's user bound to it, so nothing here writes the suite's
// own organization or its allowlist. Only this file's providers are in the
// stack's layer, with credentials that name the second organization's key
// once the test has made it.

const acting: { config?: Config } = {};

const actingCredentials = Layer.succeed(
  Credentials,
  Effect.suspend(() =>
    acting.config === undefined
      ? Effect.fail(new ConfigError({ message: "The second organization is not made yet." }))
      : Effect.succeed(acting.config),
  ),
);

const { test } = liveTest({
  providers: Layer.effect(Providers, Provider.collection([AiProvider, AiProviderAllowlist])).pipe(
    Layer.provide(Layer.mergeAll(AiProviderProvider(), AiProviderAllowlistProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(Layer.mergeAll(actingCredentials, transport)),
  ) as never,
});

/** A URL nothing listens on: nothing here calls the model. */
const API_URL = "http://127.0.0.1:1/v1";
const OTHER_URL = "http://127.0.0.1:2/v1";

const madeUpKey = () => Redacted.make(`alchemy-test-not-a-key-${randomBytes(8).toString("hex")}`);

test.provider(
  "creates, changes and deletes an AI provider, and reads the allowlist, in a second organization",
  (stack) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* guardResolvedCredentials;
        const { url } = yield* yield* Credentials;
        const second = yield* secondOrganization;
        acting.config = { url, apiKey: second.apiKey };
        const inSecond = <A, E>(effect: Effect.Effect<A, E, any>) =>
          effect.pipe(Effect.provide(second.clients)) as Effect.Effect<A, E>;
        const apiKey = madeUpKey();
        const declared = (change: Partial<AiProviderProps> = {}) =>
          AiProvider("Assistant", {
            apiUrl: API_URL,
            apiKey,
            model: "alchemy-test-model-a",
            ...change,
          });

        const run = Effect.gen(function* () {
          const first = yield* stack.deploy(declared());
          const live = yield* inSecond(AiApi.one(first.aiId));
          // The marker is the row's name, read back whole.
          expect(live).toEqual({
            aiId: first.aiId,
            name: first.markerValue,
            apiUrl: API_URL,
            model: "alchemy-test-model-a",
            isEnabled: true,
          });
          // The suite's organization has no such row.
          expect(yield* failureTag(AiApi.one(first.aiId))).toBe("Dokploy.AiProviderNotFound");

          const changed = yield* stack.deploy(declared({ model: "alchemy-test-model-b" }));
          expect(changed.aiId).toBe(first.aiId);
          expect((yield* inSecond(AiApi.one(first.aiId))).model).toBe("alchemy-test-model-b");

          const disabled = yield* stack.deploy(
            declared({ model: "alchemy-test-model-b", enabled: false }),
          );
          expect(disabled.enabled).toBe(false);
          expect((yield* inSecond(AiApi.one(first.aiId))).isEnabled).toBe(false);

          // An entry added from the dashboard's side.
          yield* inSecond(
            AiApi.saveCustomProviders([{ name: "alchemy-test-allowed", apiUrl: `${API_URL}/` }]),
          );
          const read = yield* stack.deploy(
            Effect.gen(function* () {
              yield* declared({ model: "alchemy-test-model-b", enabled: false });
              const allowlist = AiProviderAllowlist.lookup({});
              return { providers: allowlist.providers };
            }),
          );
          expect(read.providers).toEqual([{ name: "alchemy-test-allowed", apiUrl: `${API_URL}/` }]);

          // A URL the list does not hold is refused before any write.
          const refused = yield* failureTag(
            stack.deploy(declared({ apiUrl: OTHER_URL, apiKey: madeUpKey() })),
          );
          expect(refused).toBe("Dokploy.AiProviderUrlNotAllowed");
          expect((yield* inSecond(AiApi.one(first.aiId))).apiUrl).toBe(API_URL);

          yield* stack.destroy();
          expect(yield* failureTag(inSecond(AiApi.one(first.aiId)))).toBe(
            "Dokploy.AiProviderNotFound",
          );
          expect(yield* inSecond(AiApi.getAll())).toEqual([]);
        });

        yield* run.pipe(
          Effect.ensuring(Effect.ignore(stack.destroy())),
          Effect.ensuring(Effect.ignore(inSecond(AiApi.saveCustomProviders([])))),
        );
      }),
    ).pipe(Effect.provide(apiClients())),
  { timeout: 300_000 },
);
