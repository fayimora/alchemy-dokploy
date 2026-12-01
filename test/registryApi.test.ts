import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import * as RegistryApi from "../src/api/registry.ts";
import { failAgainst, fixtureReply } from "./fakeDokploy.ts";
import { fakeRegistry, REGISTRY_CANARY } from "./fakeRegistry.ts";
import { secretTrail } from "./secretTrail.ts";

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
