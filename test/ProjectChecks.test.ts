import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as ProjectApi from "../src/api/project.ts";
import { deleteBlocker } from "../src/Project.ts";
import { fixtureReply } from "./fakeDokploy.ts";

const decodeProject = (fixture: string, change: (sample: any) => unknown = (sample) => sample) =>
  Schema.decodeUnknownEffect(ProjectApi.ProjectDetail)(
    change(structuredClone(fixtureReply(fixture).body)),
  );

/** The recorded samples keep only allowlisted fields; fill in the rest by their recorded types. */
const completed = (sample: any) => ({
  ...sample,
  organizationId: "Q0rhyolKxNbedLPQkai8I",
  projectTags: sample.projectTags ?? [],
  environments: sample.environments.map((environment: any, index: number) => ({
    environmentId: `env-${index}`,
    applications: [],
    compose: [],
    libsql: [],
    mariadb: [],
    mongo: [],
    mysql: [],
    postgres: [],
    redis: [],
    ...environment,
  })),
});

describe("delete checks", () => {
  it.effect("allows an owner to delete a project with only an empty default environment", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one", completed);
      expect(deleteBlocker(project, "owner")).toBe(undefined);
      expect(deleteBlocker(project, "admin")).toBe(undefined);
    }),
  );

  it.effect("refuses a member key", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one", completed);
      expect(deleteBlocker(project, "member")).toMatchObject({
        _tag: "Dokploy.ProjectDeleteNotPermitted",
        role: "member",
      });
    }),
  );

  it.effect("refuses a project whose environment holds a service", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one.duplicate", (sample) => {
        const full = completed(sample);
        full.environments[0].applications = [{ applicationId: "a1", name: "app" }];
        return full;
      });
      expect(deleteBlocker(project, "owner")).toMatchObject({
        _tag: "Dokploy.ProjectNotEmpty",
        environments: 1,
        workloads: 1,
      });
    }),
  );

  it.effect.each(["compose", "libsql", "mariadb", "mongo", "mysql", "postgres", "redis"])(
    "counts %s as a service",
    (list) =>
      Effect.gen(function* () {
        const project = yield* decodeProject("project.one", (sample) => {
          const full = completed(sample);
          full.environments[0][list] = [{ name: "x" }];
          return full;
        });
        expect(deleteBlocker(project, "owner")?._tag).toBe("Dokploy.ProjectNotEmpty");
      }),
  );

  it.effect("refuses a project with a second environment", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one", (sample) => {
        const full = completed(sample);
        full.environments.push({ ...full.environments[0], name: "staging", isDefault: false });
        return full;
      });
      expect(deleteBlocker(project, "owner")).toMatchObject({
        _tag: "Dokploy.ProjectNotEmpty",
        environments: 2,
        workloads: 0,
      });
    }),
  );

  it.effect("refuses a project with no default environment", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one", (sample) => {
        const full = completed(sample);
        full.environments[0].isDefault = false;
        return full;
      });
      expect(deleteBlocker(project, "owner")?._tag).toBe("Dokploy.ProjectNotEmpty");
    }),
  );

  it.effect("decodes the env of a project only into Redacted", () =>
    Effect.gen(function* () {
      const project = yield* decodeProject("project.one.with-tag", completed);
      expect(String(project.env)).not.toContain("PROBE_VAR");
      expect(JSON.stringify(project)).not.toContain("PROBE_VAR");
      expect(project.projectTags[0]?.tag.name).toBe("probe-tag-renamed");
    }),
  );
});
