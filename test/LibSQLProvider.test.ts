import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import { LIBSQL_ARGS, LIBSQL_IMAGE } from "../src/api/libsql.ts";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { LibSQL, LibSQLProvider, type LibSQLProps } from "../src/LibSQL.ts";
import { Providers } from "../src/Providers.ts";
import { appliedThenLost } from "./databaseProvider.ts";
import { ENVIRONMENT_ID, fakeDatabase, PROJECT_ID, type Intercept } from "./fakeDatabase.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok } from "./recordingDokploy.ts";

// `Dokploy.LibSQL` driven by the Alchemy engine. LibSQL's rows live here,
// answered as Dokploy v0.31.4 does (`probes/fixtures/databases/libsql.*`):
// create answers `true`, an update resets the image and namespaces it is
// not sent, and a deploy runs the fixed image whatever the row names. The
// Swarm services, volumes and nodes come from the shared database fake,
// which builds the service from the row LibSQL's builder would give it.

const PASSWORD = "libsqlcanary0123456789";

type Row = Record<string, any>;
const rows = new Map<string, Row>();
const intercepts: Record<string, Intercept> = {};
const ids = { next: 0 };

const missing = (procedure: string) => refusal(procedure, 404, "LibSQL not found");

const libsqlRow = (body: any): Row => {
  const libsqlId = `ls${++ids.next}`;
  const appName = `${body.appName}-x1y2z3`;
  return {
    libsqlId,
    name: body.name,
    appName,
    description: body.description,
    databaseUser: body.databaseUser,
    databasePassword: body.databasePassword,
    dockerImage: body.dockerImage,
    sqldNode: body.sqldNode,
    sqldPrimaryUrl: body.sqldPrimaryUrl,
    enableNamespaces: body.enableNamespaces,
    command: null,
    args: null,
    env: null,
    externalPort: null,
    externalGRPCPort: null,
    externalAdminPort: null,
    replicas: 1,
    labelsSwarm: null,
    environmentId: body.environmentId,
    serverId: body.serverId,
    applicationStatus: "idle",
    placementSwarm: null,
    updateConfigSwarm: null,
    rollbackConfigSwarm: null,
    modeSwarm: null,
    networkSwarm: null,
    stopGracePeriodSwarm: null,
    endpointSpecSwarm: null,
    networkIds: [],
    detachDokployNetwork: false,
    environment: {
      environmentId: ENVIRONMENT_ID,
      projectId: PROJECT_ID,
      project: { projectId: PROJECT_ID, organizationId: "org-1" },
    },
    backups: [],
    mounts: [
      {
        mountId: `m-${libsqlId}`,
        type: "volume",
        volumeName: `${appName}-data`,
        mountPath: "/var/lib/sqld",
        serviceType: "libsql",
      },
    ],
  };
};

const real: Record<string, (body: any, url: URL) => Reply> = {
  "libsql.create": (body) => {
    const row = libsqlRow(body);
    rows.set(row.libsqlId, row);
    return ok(true);
  },
  "libsql.one": (_body, url) => {
    const row = rows.get(url.searchParams.get("libsqlId") ?? "");
    return row === undefined ? missing("libsql.one") : ok(structuredClone(row));
  },
  // `libsql.one.libsql-after-omit.json`: what is left out takes the
  // create schema's default.
  "libsql.update": (body) => {
    const { libsqlId, ...fields } = body;
    const row = rows.get(libsqlId);
    if (row === undefined) return missing("libsql.update");
    Object.assign(row, { dockerImage: LIBSQL_IMAGE, enableNamespaces: false }, fields);
    return ok(true);
  },
  // Dokploy runs its fixed image, entrypoint and arguments
  // (`docker.getConfig.libsql.json`).
  "libsql.deploy": (body) => {
    const row = rows.get(body.libsqlId);
    if (row === undefined) return missing("libsql.deploy");
    fake.deploy({
      ...row,
      appName: row.appName,
      redisId: row.libsqlId,
      dockerImage: LIBSQL_IMAGE,
      command: "/bin/sh",
      args: [...LIBSQL_ARGS],
    } as never);
    return ok({ ...row });
  },
  "libsql.remove": (body) => {
    const row = rows.get(body.libsqlId);
    if (row === undefined) return missing("libsql.remove");
    rows.delete(body.libsqlId);
    fake.services.delete(row.appName);
    return ok({ ...row });
  },
  "project.one": () =>
    ok({
      environments: [
        {
          environmentId: ENVIRONMENT_ID,
          libsql: [...rows.values()].map((row) => ({
            libsqlId: row.libsqlId,
            appName: row.appName,
            name: row.name,
          })),
        },
      ],
    }),
};

const fake = fakeDatabase(
  "redis",
  Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        const intercept = intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  ),
);

const { test } = Test.make({
  providers: Layer.effect(Providers, Provider.collection([LibSQL])).pipe(
    Layer.provide(LibSQLProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  ) as never,
});

const reset = () => {
  fake.reset();
  rows.clear();
  ids.next = 0;
  for (const key of Object.keys(intercepts)) delete intercepts[key];
};

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  intercepts[procedure] = (body, url, realAnswer) => {
    delete intercepts[procedure];
    return answer(body, url, realAnswer);
  };
};

const writes = () =>
  fake.sent
    .filter((call) => /^libsql\.(create|update|deploy|remove)$/.test(call.procedure))
    .map((call) => call.procedure);

const props = (change: Partial<LibSQLProps> = {}): LibSQLProps => ({
  environmentId: ENVIRONMENT_ID,
  name: "app-db",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  ...change,
});

const declare = (change: Partial<LibSQLProps> = {}) => LibSQL("Db", props(change));

const recorded = (stack: Test.ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Db" })) as unknown as
      | { readonly status: string; readonly attr: Record<string, unknown> }
      | undefined;
  });

describe("LibSQL", () => {
  test.provider("creates, deploys the fixed image once, and keeps the volume", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      expect(writes()).toEqual([
        "libsql.create",
        "libsql.update",
        "libsql.update",
        "libsql.deploy",
      ]);
      expect(fake.bodies("libsql.create")[0]).toMatchObject({
        dockerImage: LIBSQL_IMAGE,
        serverId: null,
        sqldNode: "primary",
        enableNamespaces: false,
      });
      // Every update keeps the image and namespaces.
      for (const body of fake.bodies("libsql.update")) {
        expect(body).toMatchObject({ dockerImage: LIBSQL_IMAGE, enableNamespaces: false });
      }
      const service = fake.services.get(db.appName)!.inspect;
      expect(service.Spec.TaskTemplate.ContainerSpec.Image).toBe(LIBSQL_IMAGE);
      expect(service.Spec.TaskTemplate.ContainerSpec.Mounts).toEqual([
        { Type: "volume", Source: `${db.appName}-data`, Target: "/var/lib/sqld" },
      ]);
      expect(db).toMatchObject({
        libsqlId: "ls1",
        name: "app-db",
        image: LIBSQL_IMAGE,
        port: 8080,
        dataVolume: `${db.appName}-data`,
        rollout: { image: LIBSQL_IMAGE },
        claimed: true,
      });
      expect(db.appName).toMatch(/-x1y2z3$/);
      expect(db.neverDeployed).toBeUndefined();
      expect(rows.get("ls1")!.labelsSwarm).toEqual({
        [MARKER_LABEL]: workloadMarker(
          { stack: stack.name, stage: stack.stage, logicalId: "Db" },
          "created",
          "ls1",
        ),
      });
      expect(JSON.stringify((yield* recorded(stack))!.attr)).not.toContain(PASSWORD);

      // A run with nothing changed writes nothing.
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(4);

      yield* stack.destroy();
      expect(writes().at(-1)).toBe("libsql.remove");
      expect(rows.size).toBe(0);
      expect(fake.services.size).toBe(0);
      expect(fake.volumesAt(null).has(`${db.appName}-data`)).toBe(true);
    }),
  );

  test.provider("finds the row again when the create's answer is lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("libsql.create", appliedThenLost);
      const db = yield* stack.deploy(declare());
      expect(writes().filter((write) => write === "libsql.create")).toHaveLength(1);
      expect(db.libsqlId).toBe("ls1");
      expect(rows.size).toBe(1);
    }),
  );

  test.provider("writes back the image and namespaces a dashboard update reset", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare({ enableNamespaces: true }));
      Object.assign(rows.get(db.libsqlId)!, {
        dockerImage: "ghcr.io/tursodatabase/libsql-server:v0.24.31",
        enableNamespaces: false,
      });
      const before = writes().length;
      const repaired = yield* stack.deploy(declare({ enableNamespaces: true }));
      expect(writes().slice(before)).toEqual(["libsql.update", "libsql.deploy"]);
      expect(fake.bodies("libsql.update").at(-1)).toMatchObject({
        dockerImage: LIBSQL_IMAGE,
        enableNamespaces: true,
      });
      expect(repaired).toMatchObject({ image: LIBSQL_IMAGE, enableNamespaces: true });
    }),
  );

  test.provider("refuses to change the password or user, sending nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      const before = writes().length;
      const password = yield* Effect.flip(
        stack.deploy(declare({ password: Redacted.make("anotherpassword0123") })),
      );
      expect(String(password)).toContain("LibSQLChangeUnsupported");
      expect(String(password)).not.toContain("anotherpassword0123");
      const user = yield* Effect.flip(stack.deploy(declare({ databaseUser: "other" })));
      expect(String(user)).toContain("LibSQLChangeUnsupported");
      expect(writes()).toHaveLength(before);
    }),
  );

  test.provider("leaves a database another stack labelled", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      rows.get(db.libsqlId)!.labelsSwarm = {
        [MARKER_LABEL]: workloadMarker(
          { stack: "other", stage: "prod", logicalId: "Db" },
          "created",
          db.libsqlId,
        ),
      };
      const before = writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ name: "renamed" })));
      expect(String(error)).toMatch(/OwnedElsewhere|OwnershipChanged/);
      const destroyed = yield* Effect.flip(stack.destroy());
      expect(String(destroyed)).toContain("OwnershipChanged");
      expect(writes()).toHaveLength(before);
      expect(rows.has(db.libsqlId)).toBe(true);
    }),
  );

  test.provider("refuses to make a deployed database's service again without its volume", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      fake.services.delete(db.appName);
      fake.volumesAt(null).delete(`${db.appName}-data`);
      const before = writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ name: "renamed" })));
      expect(String(error)).toContain("VolumeMissing");
      expect(writes()).toHaveLength(before);
    }),
  );
});
