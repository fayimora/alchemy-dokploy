import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  everywhere,
  vaultNames,
  vaultUsers,
  type VaultUser,
  type Within,
} from "../src/internal/VaultReferences.ts";
import { refusal } from "./fakeDokploy.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";
import { secretTrail } from "./secretTrail.ts";

// Which env text names a vault provider, read across an organization held
// in memory: projects, environments and every kind of service, each with
// its env text, as Dokploy v0.32.3 answers `project.all` and each row's `one`.

/** In every env text; never in a result, an error, a log line or a span. */
const CANARY = "alchemy-test-vault-env-canary-61f2";

const ref = (name: string) => `TOKEN=\${{vault.${name}.app/db:url}}\nOTHER=${CANARY}`;

const DATABASES = {
  postgres: "postgresId",
  mysql: "mysqlId",
  mariadb: "mariadbId",
  mongo: "mongoId",
  redis: "redisId",
  libsql: "libsqlId",
} as const;
type Database = keyof typeof DATABASES;

const SERVICE_KINDS = ["applications", "compose", ...Object.keys(DATABASES)] as const;
type ServiceKind = "applications" | "compose" | Database;

interface Org {
  role: string;
  projects: Map<string, { env: string; environments: Array<string> }>;
  environments: Map<string, { env: string }>;
  /** Each service, with the environment it is in and the fields its `one` answers. */
  services: Map<string, { kind: ServiceKind; environmentId: string; fields: Record<string, any> }>;
  /** The `rollbackId` of each deployment of an application, when it has any. */
  rollbackIds: Map<string, Array<string | null>>;
}

const org: Org = {
  role: "owner",
  projects: new Map(),
  environments: new Map(),
  services: new Map(),
  rollbackIds: new Map(),
};

const idField = (kind: ServiceKind) =>
  kind === "applications" ? "applicationId" : kind === "compose" ? "composeId" : DATABASES[kind];

const serviceOne = (kind: ServiceKind, procedure: string) => (_body: unknown, url: URL) => {
  const id = url.searchParams.get(idField(kind)) ?? "";
  const row = org.services.get(id);
  return row === undefined || row.kind !== kind
    ? refusal(procedure, 404, "Service not found")
    : ok({ [idField(kind)]: id, ...row.fields });
};

const listing = () =>
  ok(
    [...org.projects].map(([projectId, project]) => ({
      projectId,
      name: projectId,
      env: project.env,
      environments: project.environments.map((environmentId) => ({
        environmentId,
        name: environmentId,
        isDefault: false,
        ...Object.fromEntries(
          SERVICE_KINDS.map((kind) => [
            kind,
            [...org.services]
              .filter(([, row]) => row.kind === kind && row.environmentId === environmentId)
              .map(([id]) => ({ [idField(kind as ServiceKind)]: id, name: id })),
          ]),
        ),
      })),
    })),
  );

const routes: Record<string, Route> = {
  "user.get": () => ok({ organizationId: "org-1", role: org.role }),
  "project.all": listing,
  "environment.one": (_body: unknown, url: URL) => {
    const environmentId = url.searchParams.get("environmentId") ?? "";
    const row = org.environments.get(environmentId);
    return row === undefined
      ? refusal("environment.one", 404, "Environment not found")
      : ok({ environmentId, name: environmentId, env: row.env });
  },
  "application.one": serviceOne("applications", "application.one"),
  "deployment.all": (_body: unknown, url: URL) => {
    const id = url.searchParams.get("applicationId") ?? "";
    return org.services.has(id)
      ? ok((org.rollbackIds.get(id) ?? []).map((rollbackId) => ({ rollbackId })))
      : refusal("deployment.all", 404, "Application not found");
  },
  "compose.one": serviceOne("compose", "compose.one"),
  ...Object.fromEntries(
    (Object.keys(DATABASES) as Array<Database>).map((kind) => [
      `${kind}.one`,
      serviceOne(kind, `${kind}.one`),
    ]),
  ),
};

const fake = recordingDokploy(routes);

const reset = () => {
  org.role = "owner";
  org.projects.clear();
  org.environments.clear();
  org.services.clear();
  org.rollbackIds.clear();
  fake.sent.length = 0;
};

const addProject = (projectId: string, environments: Record<string, string>, env = "") => {
  org.projects.set(projectId, { env, environments: Object.keys(environments) });
  for (const [environmentId, text] of Object.entries(environments)) {
    org.environments.set(environmentId, { env: text });
  }
};

const APPLICATION = {
  env: null,
  buildArgs: null,
  buildSecrets: null,
  previewEnv: null,
  previewBuildArgs: null,
  previewBuildSecrets: null,
};

const ENV_FIELDS = Object.keys(APPLICATION);

const addApplication = (id: string, environmentId: string, fields: Record<string, any> = {}) =>
  org.services.set(id, {
    kind: "applications",
    environmentId,
    fields: { ...APPLICATION, ...fields },
  });

const addService = (id: string, kind: ServiceKind, environmentId: string, env: string | null) =>
  org.services.set(id, { kind, environmentId, fields: { env } });

const scan = (name: string, within: Within = everywhere) =>
  Effect.provide(vaultUsers(name, within), fake.layer);

const procedures = () => fake.sent.map((call) => call.procedure);

describe("vaultNames", () => {
  it("finds each name Dokploy resolves, once, and no look-alike", () => {
    expect(
      vaultNames(
        [
          "A=${{vault.team.app/db:url}}",
          "B=x${{vault.team.other}}y ${{vault.ops_2.k}}",
          "C=${{vault.team.app/db:url}} ${{vault.look.alike.k}}",
          // Look-alikes Dokploy does not resolve.
          "D={{vault.lookalike.k}} ${{ vault.lookalike.k }} ${{vault.lookalike}}",
          "E=${{vault.lookalike.}} ${{vault.lookalike.k}",
        ].join("\n"),
      ),
    ).toEqual(["team", "ops_2", "look"]);
    expect(vaultNames(null)).toEqual([]);
  });
});

describe("vaultUsers", () => {
  it.effect("finds the provider in every env source, and keeps only the rows' ids", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: ref("team") }, ref("team"));
      addProject("p2", { e2: "" });
      for (const field of ENV_FIELDS)
        addApplication(`app-${field}`, "e2", { [field]: ref("team") });
      addApplication("app-none", "e2", { env: ref("teams"), buildArgs: ref("tea") });
      addService("c1", "compose", "e2", ref("team"));
      addService("c2", "compose", "e2", ref("other"));
      for (const kind of Object.keys(DATABASES) as Array<Database>) {
        addService(`${kind}-1`, kind, "e2", ref("team"));
        addService(`${kind}-2`, kind, "e2", null);
      }
      const users = yield* scan("team");
      expect(users).toEqual<ReadonlyArray<VaultUser>>([
        { kind: "project", id: "p1" },
        { kind: "environment", id: "e1" },
        ...ENV_FIELDS.map((field) => ({ kind: "application" as const, id: `app-${field}` })),
        { kind: "compose", id: "c1" },
        ...(Object.keys(DATABASES) as Array<Database>).map((kind) => ({ kind, id: `${kind}-1` })),
      ]);
      expect(JSON.stringify(users)).not.toContain(CANARY);
      expect(yield* scan("absent")).toEqual([]);
    }),
  );

  it.effect("reads the env only within, a project's where any is, and every application", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: ref("team"), e2: ref("team") }, ref("team"));
      addProject("p2", { e3: ref("team") }, ref("team"));
      addProject("p3", {}, ref("team"));
      addProject("p4", {}, ref("team"));
      addApplication("a1", "e1", { env: ref("team") });
      addApplication("a2", "e2", { env: ref("team") });
      const within: Within = (projectId, environmentId) =>
        environmentId === undefined ? projectId === "p3" : environmentId === "e2";
      expect(yield* scan("team", within)).toEqual([
        { kind: "project", id: "p1" },
        { kind: "environment", id: "e2" },
        { kind: "application", id: "a2" },
        { kind: "project", id: "p3" },
      ]);
      expect(procedures()).toEqual([
        "user.get",
        "project.all",
        // a1, outside, only for its saved rollback contexts.
        "deployment.all",
        "environment.one",
        "application.one",
        "deployment.all",
      ]);
    }),
  );

  it.effect("refuses a member's key before reading any env", () =>
    Effect.gen(function* () {
      reset();
      org.role = "member";
      addProject("p1", { e1: ref("team") });
      const error = yield* Effect.flip(scan("team"));
      expect(error._tag).toBe("Dokploy.VaultInventoryIncomplete");
      expect(error).toMatchObject({ reason: "role" });
      expect(procedures()).toEqual(["user.get"]);
    }),
  );

  it.effect("refuses when saved rollback contexts might name the provider", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: "" });
      addApplication("a1", "e1");
      org.rollbackIds.set("a1", ["rb-1", null]);
      addApplication("a2", "e1");
      org.rollbackIds.set("a2", [null]);
      const error = yield* Effect.flip(scan("team"));
      expect(error).toMatchObject({ reason: "rollback", applicationIds: ["a1"] });
      // A reference found refuses the change already, rollbacks or not.
      addApplication("a3", "e1", { env: ref("team") });
      expect(yield* scan("team")).toEqual([{ kind: "application", id: "a3" }]);
    }),
  );

  it.effect("refuses on saved rollback contexts of an application outside the scan", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: "", e2: "" });
      addProject("p2", { e3: "" });
      // Saved in e1, then moved to e3, which keeps the provider.
      addApplication("a1", "e3");
      org.rollbackIds.set("a1", ["rb-1"]);
      const within: Within = (projectId, environmentId) =>
        projectId === "p1" && environmentId === "e1";
      const error = yield* Effect.flip(scan("team", within));
      expect(error).toMatchObject({ reason: "rollback", applicationIds: ["a1"] });
    }),
  );

  it.effect("counts a row deleted after the listing as naming nothing", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: ref("team") });
      addApplication("a1", "e1", { env: ref("team") });
      addService("c1", "compose", "e1", ref("team"));
      addService("pg", "postgres", "e1", ref("team"));
      addService("sql", "libsql", "e1", ref("team"));
      const listed = listing();
      org.environments.clear();
      org.services.clear();
      const gone = recordingDokploy({ ...routes, "project.all": listed });
      expect(yield* Effect.provide(vaultUsers("team", everywhere), gone.layer)).toEqual([]);
    }),
  );

  it.effect("leaves no env text in its exit, its logs or its spans", () =>
    Effect.gen(function* () {
      reset();
      addProject("p1", { e1: ref("team") }, ref("team"));
      addApplication("a1", "e1", { env: ref("team"), previewEnv: ref("team") });
      addService("c1", "compose", "e1", ref("team"));
      const trail = yield* secretTrail(fake.layer, [vaultUsers("team", everywhere)]);
      expect(trail.exits).toEqual(["Success"]);
      expect(trail.text).not.toContain(CANARY);
    }),
  );
});
