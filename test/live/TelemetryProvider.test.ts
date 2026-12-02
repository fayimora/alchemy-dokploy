import { expect } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import * as TelemetryApi from "../../src/api/telemetryProvider.ts";
import { providers } from "../../src/Providers.ts";
import {
  OWNER_KEY,
  TelemetryProvider,
  TelemetryProviderProvider,
  type TelemetryProviderProps,
} from "../../src/TelemetryProvider.ts";
import { failureTag, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

// Made-up credentials and an endpoint under .invalid: Dokploy stores
// them without contacting it. No server binding and no connection test.

const { test } = liveTest({
  providers: TelemetryProviderProvider().pipe(Layer.provideMerge(providers())) as never,
});

const loki = (change: Partial<TelemetryProviderProps> = {}): TelemetryProviderProps => ({
  name: TEST_PREFIX + "telemetry",
  providerType: "loki",
  signals: ["logs"],
  endpoint: "http://loki.alchemy-test.invalid/loki/api/v1/push",
  apiKey: Redacted.make("canary-loki-key"),
  extraConfig: { username: "alchemy-test", tenantId: "alchemy-test-tenant" },
  ...change,
});

test.provider(
  "keeps a telemetry provider, follows renames, settings and a type change, and removes it",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const ids = new Set<string>();
      yield* Effect.gen(function* () {
        const first = yield* stack.deploy(TelemetryProvider("Logs", loki()));
        ids.add(first.telemetryProviderId);
        const row = yield* TelemetryApi.one(first.telemetryProviderId);
        expect(row).toMatchObject({
          name: TEST_PREFIX + "telemetry",
          providerType: "loki",
          signals: ["logs"],
          enabled: true,
          extraConfig: {
            username: "alchemy-test",
            tenantId: "alchemy-test-tenant",
            [OWNER_KEY]: first.markerValue,
          },
        });

        const renamed = yield* stack.deploy(
          TelemetryProvider("Logs", loki({ name: TEST_PREFIX + "telemetry-renamed" })),
        );
        expect(renamed.telemetryProviderId).toBe(first.telemetryProviderId);
        expect((yield* TelemetryApi.one(first.telemetryProviderId)).name).toBe(
          TEST_PREFIX + "telemetry-renamed",
        );

        // A changed setting and a dropped one: the settings are cleared, then written whole.
        const dropped = yield* stack.deploy(
          TelemetryProvider(
            "Logs",
            loki({
              name: TEST_PREFIX + "telemetry-renamed",
              extraConfig: { username: "alchemy-test-2" },
            }),
          ),
        );
        expect(dropped.extraConfig).toEqual({ username: "alchemy-test-2" });
        expect((yield* TelemetryApi.one(first.telemetryProviderId)).extraConfig).toEqual({
          username: "alchemy-test-2",
          [OWNER_KEY]: first.markerValue,
        });

        const datadog = yield* stack.deploy(
          TelemetryProvider("Logs", {
            name: TEST_PREFIX + "telemetry-renamed",
            providerType: "datadog",
            signals: ["logs", "metrics"],
            apiKey: Redacted.make("canary-datadog-key"),
          }),
        );
        expect(datadog).toMatchObject({
          telemetryProviderId: first.telemetryProviderId,
          providerType: "datadog",
          signals: ["logs", "metrics"],
          extraConfig: {},
        });
        expect(yield* TelemetryApi.one(first.telemetryProviderId)).toMatchObject({
          providerType: "datadog",
          signals: ["logs", "metrics"],
          extraConfig: { [OWNER_KEY]: first.markerValue },
        });
        const targets = yield* TelemetryApi.serverStatus();
        expect(targets.flatMap((target) => target.telemetryProviderIds)).not.toContain(
          first.telemetryProviderId,
        );

        // Another organization's key is refused the row, which never reads as gone.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const other = yield* secondOrganization;
            expect(
              yield* failureTag(
                TelemetryApi.one(first.telemetryProviderId).pipe(Effect.provide(other.clients)),
              ),
            ).toBe("Dokploy.TelemetryProviderOfAnotherOrganization");
          }),
        );

        yield* stack.destroy();
        expect(yield* failureTag(TelemetryApi.one(first.telemetryProviderId))).toBe(
          "Dokploy.TelemetryProviderNotFound",
        );
      }).pipe(
        // Whatever failed above, nothing this test made stays.
        Effect.ensuring(
          Effect.forEach(
            ids,
            (telemetryProviderId) => Effect.ignore(TelemetryApi.remove(telemetryProviderId)),
            { discard: true },
          ),
        ),
      );
    }),
);
