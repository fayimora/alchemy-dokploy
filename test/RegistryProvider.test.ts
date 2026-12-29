import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Layer, Logger, References } from "effect";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { Registry, RegistryProvider } from "../src/Registry.ts";
import { fakeRegistry, REGISTRY_CANARY } from "./fakeRegistry.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// The Registry provider, lookup only, against a fake Dokploy that keeps
// registries with a password canary.

const fake = fakeRegistry();

const layer = () =>
  Layer.effect(Providers, Provider.collection([Registry])).pipe(
    Layer.provide(RegistryProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const hooks = providerOf<Registry>("Dokploy.Registry");

/** Run a hook as the engine runs it, against the fake, with no state. */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "lookup", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

const lookup = (registryId: string) =>
  provide(Effect.flatMap(hooks, (provider) => provider.lookup!({ registryId } as never)));

/** What Dokploy sent other than the target checks every hook makes. */
const registryCalls = () => fake.sent.filter((call) => !/^(settings|user)\./.test(call.procedure));

describe("Registry lookup", () => {
  it.effect("reads a registry without its password, and an unknown one as undefined", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addRegistry("r1", { imagePrefix: "team", registryUrl: "registry.invalid:5000" });
      expect(yield* lookup("r1")).toEqual({
        registryId: "r1",
        name: "alchemy-test-r1",
        type: "cloud",
        url: "registry.invalid:5000",
        username: "alchemy-test-user",
        imagePrefix: "team",
        target: stamp,
      });
      expect(yield* lookup("none")).toBeUndefined();
      expect(registryCalls().map((call) => call.procedure)).toEqual([
        "registry.one",
        "registry.one",
      ]);
    }),
  );

  it.effect("keeps the password out of attributes, logs and spans when a read answers it", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addRegistry("r1");
      // As `registry.all` does, so nothing depends on `registry.one` leaving it out.
      fake.intercepts["registry.one"] = () => ok({ ...fake.registries.get("r1") });
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = Layer.mergeAll(
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const found = yield* lookup("r1").pipe(
        Effect.withTracer(traced.tracer),
        Effect.provide(debug),
      );
      expect(found?.registryId).toBe("r1");
      expect(traced.spans.length).toBeGreaterThan(0);
      for (const text of [
        JSON.stringify(found),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ]) {
        expect(text).not.toContain(REGISTRY_CANARY);
      }
    }),
  );

  test.provider("refuses a managed registry and writes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(stack.deploy(Registry("Images", undefined as never)));
      expect(error).toMatchObject({ _tag: "Dokploy.RegistryUnsupported", fqn: "Images" });
      expect(error.message).toContain("Dokploy.Registry.lookup({ registryId })");
      expect(registryCalls()).toEqual([]);
    }),
  );
});
