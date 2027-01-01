import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import {
  checkVersion,
  compareTargets,
  SUPPORTED_DOKPLOY_VERSION,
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
  const OVERRIDE = { DOKPLOY_ALLOW_UNTESTED_VERSION: "1" };
  const OLDER = [
    "v0.31.4",
    "v0.32.0",
    "v0.32.2",
    // By number: 13 comes after 4, and before the supported release.
    "v0.31.13",
    "v0.9.99",
    // Pre-releases of the supported release and of older ones come before it.
    "v0.32.3-rc.1",
    "v0.32.3-canary",
    "v0.31.13-rc.1",
    "0.31.13",
    "v0.31",
  ];
  const NEWER = ["v0.32.4", "v0.32.10", "v0.33.0", "v0.33.0-rc.1", "v1.0.0"];
  const UNORDERED = ["canary", "latest", "feature-0.31.4", "0.32.3", "v0.32.3+build", ""];
  const refused = (version: string, env: Record<string, string>) =>
    Effect.flip(checkVersion(version).pipe(withEnv(env)));

  it.effect("accepts exactly the supported release, without the override", () =>
    checkVersion(SUPPORTED_DOKPLOY_VERSION).pipe(withEnv({})),
  );

  it.effect.each(OLDER)("never accepts %s, and says to upgrade Dokploy", (version) =>
    Effect.gen(function* () {
      for (const env of [{}, OVERRIDE]) {
        const error = yield* refused(version, env);
        expect(error).toMatchObject({
          _tag: "Dokploy.UnsupportedDokployVersion",
          version,
          supported: "v0.32.3",
        });
        expect(error.message).toContain("Upgrade Dokploy to v0.32.3");
        expect(error.message).not.toContain("DOKPLOY_ALLOW_UNTESTED_VERSION");
      }
    }),
  );

  it.effect.each(NEWER)("accepts %s only with the override", (version) =>
    Effect.gen(function* () {
      const error = yield* refused(version, {});
      expect(error).toMatchObject({ _tag: "Dokploy.UnsupportedDokployVersion", version });
      expect(error.message).toContain("Upgrade the provider");
      expect(error.message).toContain("DOKPLOY_ALLOW_UNTESTED_VERSION=1");
      yield* checkVersion(version).pipe(withEnv(OVERRIDE));
    }),
  );

  it.effect.each(UNORDERED)("accepts %j, which has no order, only with the override", (version) =>
    Effect.gen(function* () {
      const error = yield* refused(version, {});
      expect(error).toMatchObject({ _tag: "Dokploy.UnsupportedDokployVersion", version });
      expect(error.message).toContain("not a release tag this provider recognizes");
      expect(error.message).toContain("DOKPLOY_ALLOW_UNTESTED_VERSION=1");
      yield* checkVersion(version).pipe(withEnv(OVERRIDE));
    }),
  );

  it.effect.each(["1", "true", "TRUE"])("reads the override %j", (value) =>
    checkVersion("v0.32.4").pipe(withEnv({ DOKPLOY_ALLOW_UNTESTED_VERSION: value })),
  );

  it.effect("ignores other override values", () =>
    Effect.gen(function* () {
      const error = yield* refused("v0.32.4", { DOKPLOY_ALLOW_UNTESTED_VERSION: "yes" });
      expect(error._tag).toBe("Dokploy.UnsupportedDokployVersion");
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
  it.effect("resolves the stamp once and checks a stored one against it", () =>
    Effect.gen(function* () {
      const fake = instance(() => "v0.32.3");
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
      const fake = instance(() => "v0.32.3", {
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
      let version = "v0.32.3";
      const fake = instance(() => version);
      yield* withTarget(
        fake,
        Effect.gen(function* () {
          const target = yield* Target;
          yield* target.assertWritable;
          yield* target.assertDeletable;
          version = "v0.32.4";
          // Writes keep the version read at first use; a delete reads it again.
          yield* target.assertWritable;
          const refused = yield* Effect.flip(target.assertDeletable);
          expect(refused).toMatchObject({ _tag: "Dokploy.UnsupportedDokployVersion", version });
        }),
      );
      expect(fake.calls["settings.getDokployVersion"]).toBe(3);
    }),
  );
});
