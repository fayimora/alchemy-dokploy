import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as RegistryApi from "../src/api/registry.ts";
import { failAgainst, fakeDokploy, fixtureReply } from "./fakeDokploy.ts";
import { fakeRegistry, REGISTRY_CANARY } from "./fakeRegistry.ts";
import { secretTrail } from "./secretTrail.ts";
import { exportedWithValue, recordingTracer } from "./telemetry.ts";

// Against the fake of `fakeRegistry.ts`, which answers as the probes of
// `probes/fixtures/deps-a/registry/` show: `registry.all` with passwords.

const fake = fakeRegistry();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;

const ROW = {
  registryId: "r1",
  registryName: "alchemy-test-r1",
  imagePrefix: null,
  username: "alchemy-test-user",
  registryUrl: "127.0.0.1:30081",
  registryType: "cloud",
  organizationId: "org-1",
};

describe("registry", () => {
  it.effect("accepts registry.all without passwords from v0.31.5", () =>
    Effect.gen(function* () {
      const panel = fakeDokploy({ "registry.all": { status: 200, body: [ROW] } });
      expect(yield* RegistryApi.all().pipe(Effect.provide(panel.layer))).toEqual([ROW]);
    }),
  );

  it.effect("keeps invalid registry URLs out of the list span", () =>
    Effect.gen(function* () {
      const registryUrl = `https://user:${REGISTRY_CANARY}@registry.invalid`;
      const panel = fakeDokploy({
        "registry.all": { status: 200, body: [{ ...ROW, registryUrl }] },
      });
      const traced = recordingTracer();
      const rows = yield* RegistryApi.all().pipe(
        Effect.withTracer(traced.tracer),
        Effect.provide(panel.layer),
      );
      expect(rows[0]?.registryUrl).toBe(registryUrl);
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.registry.all");
      expect(traced.spans.map(exportedWithValue).join("\n")).not.toContain(REGISTRY_CANARY);
    }),
  );

  it.effect("reads one and all without the password", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addRegistry("r1");
      expect(yield* run(RegistryApi.one("r1"))).toEqual(ROW);
      const all = yield* run(RegistryApi.all());
      expect(all).toEqual([ROW]);
      expect(JSON.stringify(all)).not.toContain(REGISTRY_CANARY);
    }),
  );

  it.effect("reads a missing registry as RegistryNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "registry.one",
        fixtureReply("deps-a/registry/registry.one.after-remove"),
        RegistryApi.one("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RegistryNotFound", registryId: "gone" });
    }),
  );

  it.effect("leaves no password in results, logs or spans", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addRegistry("r1");
      const trail = yield* secretTrail(fake.layer, [RegistryApi.all(), RegistryApi.one("r1")]);
      expect(trail.exits).toEqual(["Success", "Success"]);
      expect(trail.text).not.toContain(REGISTRY_CANARY);
    }),
  );
});
