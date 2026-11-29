import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as ProjectApi from "../src/api/project.ts";
import {
  decodeMarker,
  encodeMarker,
  hasAnyMarker,
  MARKER_PREFIX,
  verifiedMarker,
  type Marker,
} from "../src/internal/Ownership.ts";
import { deleteBlocker, otherProjectOwners } from "../src/Project.ts";
import { fixtureReply } from "./fakeDokploy.ts";

const marker: Marker = {
  origin: "created",
  stack: "my-stack",
  stage: "dev",
  logicalId: "Group/App",
  projectId: "zVbna5Arr6YPCOxfh4D4I",
};
const owner = { stack: "my-stack", stage: "dev", logicalId: "Group/App" };

const link = (tagId: string, name: string) => ({ tagId, tag: { name } });

describe("marker encoding", () => {
  it("round-trips and keeps the fixed prefix", () => {
    const name = encodeMarker(marker);
    expect(name).toBe("alchemy-owner/v1/created/my-stack/dev/Group%2FApp/zVbna5Arr6YPCOxfh4D4I");
    expect(name.startsWith(MARKER_PREFIX)).toBe(true);
    expect(decodeMarker(name)).toEqual(marker);
  });

  it("round-trips parts with separators and odd characters", () => {
    const odd: Marker = {
      origin: "adopted",
      stack: "a/b c",
      stage: "pr-1%",
      logicalId: "x/y/z",
      projectId: "id_-1",
    };
    expect(decodeMarker(encodeMarker(odd))).toEqual(odd);
  });

  it.each([
    "probe-tag",
    "alchemy-owner/v1/created/stack/stage/id",
    "alchemy-owner/v1/created/stack/stage/id/project/extra",
    "alchemy-owner/v1/stolen/stack/stage/id/project",
    "alchemy-owner/v1/created/stack//id/project",
    "alchemy-owner/v1/created/st%ZZack/stage/id/project",
    "alchemy-owner/v1/created/st%61ck/stage/id/project",
    "alchemy-owner/v2/created/stack/stage/id/project",
  ])("rejects %j", (name) => {
    expect(decodeMarker(name)).toBe(undefined);
  });
});

describe("marker verification", () => {
  const projectId = marker.projectId;
  const name = encodeMarker(marker);

  it("verifies a marker naming the project it is attached to", () => {
    const project = { projectId, projectTags: [link("t1", "team"), link("t2", name)] };
    expect(verifiedMarker(project, owner)).toMatchObject({ tagId: "t2", origin: "created" });
  });

  it("does not verify the same marker on a copy with another id", () => {
    const copy = { projectId: "yBfP-SEFsq2vnK0f2QrNW", projectTags: [link("t2", name)] };
    expect(verifiedMarker(copy, owner)).toBe(undefined);
    expect(hasAnyMarker(copy)).toBe(true);
  });

  it.each([
    ["stack", { ...owner, stack: "other" }],
    ["stage", { ...owner, stage: "prod" }],
    ["logical id", { ...owner, logicalId: "Group/Other" }],
  ])("does not verify for another %s", (_, other) => {
    const project = { projectId, projectTags: [link("t2", name)] };
    expect(verifiedMarker(project, other)).toBe(undefined);
  });

  it("finds no marker on a project without one", () => {
    const project = { projectId, projectTags: [link("t1", "team")] };
    expect(verifiedMarker(project, owner)).toBe(undefined);
    expect(hasAnyMarker(project)).toBe(false);
  });
});

describe("single owner", () => {
  const projectId = marker.projectId;

  it("finds no other owner when only this owner's marker is attached", () => {
    const project = {
      projectId,
      projectTags: [link("t1", "team"), link("t2", encodeMarker(marker))],
    };
    expect(otherProjectOwners(project, owner)).toEqual([]);
  });

  it.each([
    ["stack", { stack: "other" }],
    ["stage", { stage: "prod" }],
    ["logical id", { logicalId: "Group/Other" }],
    ["origin and stack", { origin: "adopted" as const, stack: "other" }],
  ])("names the owner of a marker for another %s", (_, change) => {
    const other = { ...marker, ...change };
    const project = { projectId, projectTags: [link("t2", encodeMarker(other))] };
    expect(otherProjectOwners(project, owner)).toEqual([
      `${other.stack}/${other.stage}/${other.logicalId}`,
    ]);
  });

  it("ignores a marker that names another project", () => {
    const copied = encodeMarker({ ...marker, stack: "other", projectId: "yBfP-SEFsq2vnK0f2QrNW" });
    const project = { projectId, projectTags: [link("t2", copied)] };
    expect(otherProjectOwners(project, owner)).toEqual([]);
  });
});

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
