import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import {
  checkVersion,
  compareTargets,
  isVersionAllowed,
  Target,
  type TargetStamp,
} from "../src/internal/Target.ts";
import { fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";

const stamp: TargetStamp = {
  origin: "https://dokploy.test",
  organizationId: "org-1",
  instanceId: "instance-1",
};

const withEnv = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }));

describe("compareTargets", () => {
  it("matches an identical stamp", () => {
    expect(compareTargets(stamp, { ...stamp })).toBe(undefined);
  });

  it.each([
    ["origin", "when changed", { origin: "https://other.test" }],
    ["organizationId", "when changed", { organizationId: "org-2" }],
    ["instanceId", "when changed", { instanceId: "instance-2" }],
    ["instanceId", "when missing", { instanceId: undefined }],
  ] as const)("names %s %s", (part, _, change) => {
    expect(compareTargets(stamp, { ...stamp, ...change })).toBe(part);
  });
});

describe("version gate", () => {
  it.each(["v0.31.3", "v0.31.13", "v0.31.12-rc.1", "0.31.12", "v0.32.0", "latest"])(
    "requires the explicit override for %s",
    (version) => {
      expect(isVersionAllowed(version, false)).toBe(false);
      expect(isVersionAllowed(version, true)).toBe(true);
    },
  );

  it.effect("refuses an untested release", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkVersion("v0.32.0").pipe(withEnv({})));
      expect(error._tag).toBe("Dokploy.UntestedDokployVersion");
      expect(error.message).toContain("DOKPLOY_ALLOW_UNTESTED_VERSION");
    }),
  );

  it.effect.each(["1", "true", "TRUE"])("accepts the override %j", (value) =>
    checkVersion("v0.32.0").pipe(withEnv({ DOKPLOY_ALLOW_UNTESTED_VERSION: value })),
  );

  it.effect("ignores other override values", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkVersion("v0.32.0").pipe(withEnv({ DOKPLOY_ALLOW_UNTESTED_VERSION: "yes" })),
      );
      expect(error._tag).toBe("Dokploy.UntestedDokployVersion");
    }),
  );
});

const instance = (version: () => string, extra: Record<string, Reply> = {}) =>
  fakeDokploy({
    "user.get": { status: 200, body: { organizationId: "org-1", role: "owner" } },
    "settings.isCloud": fixtureReply("settings.isCloud"),
    "settings.getWebServerSettings": {
      status: 200,
      body: { id: "instance-1", metricsConfig: { server: { token: "metrics-token" } } },
    },
    "settings.getDokployVersion": () => ({ status: 200, body: version() }),
    ...extra,
  });

const withTarget = <A, E>(fake: ReturnType<typeof instance>, effect: Effect.Effect<A, E, Target>) =>
  effect.pipe(Effect.provide(Target.layer.pipe(Layer.provide(fake.layer))), withEnv({}));

describe("Target", () => {
  it.effect.each(Array.from({ length: 9 }, (_, i) => `v0.31.${i + 4}`))(
    "allows writes and deletes on %s without the override",
    (version) =>
      Effect.gen(function* () {
        const fake = instance(() => version);
        yield* withTarget(
          fake,
          Effect.gen(function* () {
            const target = yield* Target;
            expect(yield* target.version).toBe(version);
            yield* target.assertWritable;
            yield* target.assertDeletable;
          }),
        );
        expect(fake.calls["settings.getDokployVersion"]).toBe(2);
      }),
  );

  it.effect("resolves the stamp once and checks a stored one against it", () =>
    Effect.gen(function* () {
      const fake = instance(() => "v0.31.4");
      yield* withTarget(
        fake,
        Effect.gen(function* () {
          const target = yield* Target;
          expect(yield* target.current).toEqual(stamp);
          expect(yield* target.bind()).toEqual(stamp);
          expect(yield* target.bind(stamp)).toEqual(stamp);
          const mismatch = yield* Effect.flip(target.bind({ ...stamp, organizationId: "org-2" }));
          expect(mismatch).toMatchObject({
            _tag: "Dokploy.TargetMismatch",
            part: "organizationId",
          });
          expect(mismatch.message).not.toContain("org-2");
        }),
      );
      expect(fake.calls["user.get"]).toBe(1);
      expect(fake.calls["settings.getWebServerSettings"]).toBe(1);
    }),
  );

  it.effect("has no instance id on Dokploy Cloud", () =>
    Effect.gen(function* () {
      const fake = instance(() => "v0.31.4", {
        "settings.isCloud": { status: 200, body: true },
      });
      const current = yield* withTarget(
        fake,
        Effect.flatMap(Target, (target) => target.current),
      );
      expect(current).toEqual({ origin: "https://dokploy.test", organizationId: "org-1" });
      expect(fake.calls["settings.getWebServerSettings"]).toBe(undefined);
    }),
  );

  it.effect("gates writes on the version and reads it again before a delete", () =>
    Effect.gen(function* () {
      let version = "v0.31.4";
      const fake = instance(() => version);
      yield* withTarget(
        fake,
        Effect.gen(function* () {
          const target = yield* Target;
          yield* target.assertWritable;
          yield* target.assertDeletable;
          version = "v0.32.0";
          // Writes keep the version read at first use; a delete reads it again.
          yield* target.assertWritable;
          const refused = yield* Effect.flip(target.assertDeletable);
          expect(refused).toMatchObject({ _tag: "Dokploy.UntestedDokployVersion", version });
        }),
      );
      expect(fake.calls["settings.getDokployVersion"]).toBe(3);
    }),
  );
});
