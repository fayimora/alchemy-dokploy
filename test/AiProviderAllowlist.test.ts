import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer } from "effect";
import { HIDDEN_URL } from "../src/AiProvider.ts";
import { AiProviderAllowlist, AiProviderAllowlistProvider } from "../src/AiProviderAllowlist.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeIntegrations } from "./fakeIntegrations.ts";
import { stamp } from "./providerHarness.ts";

// The organization's list of allowed AI provider URLs, read through a
// lookup against a fake Dokploy that keeps the list in memory.

const fake = fakeIntegrations();

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([AiProviderAllowlist])).pipe(
    Layer.provide(AiProviderAllowlistProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const URL_CANARY = "alchemy-test-url-canary-71a0";

const lookedUp = Effect.sync(() => {
  const allowlist = AiProviderAllowlist.lookup({});
  return { providers: allowlist.providers, target: allowlist.target };
});

describe("AiProviderAllowlist", () => {
  test.provider(
    "reads the list of the API key's organization, hiding a URL with a password",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.allowlist.push(
          { name: "alchemy-test-local", apiUrl: "http://127.0.0.1:1/v1" },
          { name: "alchemy-test-secret", apiUrl: `http://user:${URL_CANARY}@192.0.2.10/v1` },
        );
        const read = yield* stack.deploy(lookedUp);
        expect(read).toEqual({
          providers: [
            { name: "alchemy-test-local", apiUrl: "http://127.0.0.1:1/v1" },
            { name: "alchemy-test-secret", apiUrl: HIDDEN_URL },
          ],
          target: stamp,
        });
        expect(JSON.stringify(read)).not.toContain(URL_CANARY);
        expect(fake.count("ai.saveCustomProviders")).toBe(0);
      }),
  );

  test.provider("reads an empty list, which allows every URL", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      expect(yield* stack.deploy(lookedUp)).toEqual({ providers: [], target: stamp });
    }),
  );

  test.provider("refuses to manage the list, and writes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.allowlist.push({ name: "alchemy-test-local", apiUrl: "http://127.0.0.1:1/v1" });
      const error = yield* Effect.flip(stack.deploy(AiProviderAllowlist("List", {} as never)));
      expect(error).toMatchObject({ _tag: "Dokploy.AiProviderAllowlistUnsupported", fqn: "List" });
      expect(fake.count("ai.saveCustomProviders")).toBe(0);
      expect(fake.allowlist).toHaveLength(1);
    }),
  );
});
