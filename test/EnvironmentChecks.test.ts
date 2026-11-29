import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted, Schema } from "effect";
import * as EnvironmentApi from "../src/api/environment.ts";
import {
  checkEnvironmentManageable,
  checkEnvironmentName,
  droppedEnvKeys,
  environmentDeleteBlocker,
} from "../src/Environment.ts";
import { fakeDokploy, fixtureReply } from "./fakeDokploy.ts";

const organizationId = "Q0rhyolKxNbedLPQkai8I";

/** The recorded sample keeps only allowlisted fields; fill in the rest by their recorded types. */
const completed = (sample: any) => ({
  ...sample,
  project: { projectId: sample.projectId, organizationId },
  applications: [],
  compose: [],
  libsql: [],
  mariadb: [],
  mongo: [],
  mysql: [],
  postgres: [],
  redis: [],
});

const decodeTree = (change: (tree: any) => unknown = (tree) => tree) =>
  Schema.decodeUnknownEffect(EnvironmentApi.EnvironmentTree)(
    change(completed(structuredClone(fixtureReply("environment.one").body))),
  );

describe("environment name", () => {
  it.effect("refuses production and points at the project's default environment", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkEnvironmentName("production"));
      expect(error).toMatchObject({ _tag: "Dokploy.DefaultEnvironmentRefused", reason: "name" });
      expect(error.message).toContain("defaultEnvironment");
    }),
  );

  it.effect.each([undefined, "staging", "Production", "production-2"])("accepts %j", (name) =>
    checkEnvironmentName(name),
  );
});

describe("manageable environment", () => {
  it.effect("accepts a non-default environment in the declared project and organization", () =>
    Effect.gen(function* () {
      const live = yield* decodeTree();
      yield* checkEnvironmentManageable(live, live.projectId, { organizationId });
    }),
  );

  it.effect("refuses another organization, the default environment and another project", () =>
    Effect.gen(function* () {
      const live = yield* decodeTree();
      expect(
        yield* Effect.flip(
          checkEnvironmentManageable(live, live.projectId, { organizationId: "other" }),
        ),
      ).toMatchObject({ _tag: "Dokploy.EnvironmentNotInOrganization" });
      const fallback = yield* decodeTree((tree) => ({ ...tree, isDefault: true }));
      expect(
        yield* Effect.flip(
          checkEnvironmentManageable(fallback, live.projectId, { organizationId }),
        ),
      ).toMatchObject({
        _tag: "Dokploy.DefaultEnvironmentRefused",
        reason: "default",
        environmentId: live.environmentId,
      });
      expect(
        yield* Effect.flip(checkEnvironmentManageable(live, "another-project", { organizationId })),
      ).toMatchObject({
        _tag: "Dokploy.EnvironmentNotInProject",
        environmentId: live.environmentId,
        projectId: "another-project",
      });
    }),
  );
});

describe("adopted env keys", () => {
  it("names the live keys the props lack, never the values", () => {
    const live = Redacted.make("KEEP=one\nEXTRA=secret-value\n# NOTE=x\nOTHER='a b'");
    expect(droppedEnvKeys(live, { KEEP: "uno" })).toEqual(["EXTRA", "OTHER"]);
    expect(droppedEnvKeys(live, { KEEP: "1", EXTRA: "2", OTHER: Redacted.make("3") })).toEqual([]);
    expect(droppedEnvKeys(Redacted.make(""), {})).toEqual([]);
  });
});

describe("environment delete checks", () => {
  it.effect("allows an environment with no services", () =>
    Effect.map(decodeTree(), (live) => expect(environmentDeleteBlocker(live)).toBe(undefined)),
  );

  it.effect.each(EnvironmentApi.WORKLOAD_LISTS)("counts %s as a service", (list) =>
    Effect.gen(function* () {
      const live = yield* decodeTree((tree) => ({
        ...tree,
        [list]: [{ name: "x" }, { name: "y" }],
      }));
      expect(environmentDeleteBlocker(live)).toMatchObject({
        _tag: "Dokploy.EnvironmentNotEmpty",
        environmentId: live.environmentId,
        workloads: 2,
      });
    }),
  );

  it.effect("fails to decode an environment without its service lists", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeTree((tree) => {
          const { redis: _, ...rest } = tree;
          return rest;
        }),
      );
      expect(error._tag).toBe("SchemaError");
    }),
  );

  it.effect("reads Dokploy's refusal to remove an environment with services", () =>
    Effect.gen(function* () {
      // The message of `deleteEnvironment` in `packages/server/src/services/environment.ts`.
      const reply = {
        status: 400,
        body: {
          message: "Cannot delete environment: it has active services. Delete all services first.",
          code: "BAD_REQUEST",
        },
      };
      const error = yield* Effect.flip(
        EnvironmentApi.remove("e1").pipe(
          Effect.provide(fakeDokploy({ "environment.remove": reply }).layer),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.EnvironmentNotEmpty",
        environmentId: "e1",
        workloads: undefined,
      });
    }),
  );
});
