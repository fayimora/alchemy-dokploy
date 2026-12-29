import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, Effect, Layer, Redacted } from "effect";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { LibSQL, LibSQLProvider, type LibSQLProps } from "../src/LibSQL.ts";
import { Providers } from "../src/Providers.ts";
import { appliedThenLost } from "./databaseProvider.ts";
import { ENVIRONMENT_ID, fakeDatabase, PROJECT_ID, type Intercept } from "./fakeDatabase.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { inPlan } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";

// `Dokploy.LibSQL` driven by the Alchemy engine. LibSQL's rows live here,
// answered as Dokploy v0.31.4 does (`probes/fixtures/databases/libsql.*`):
// create answers `true`, an update resets the image and namespaces it is
// not sent, and a deploy runs the fixed image whatever the row names. The
// Swarm services, volumes and nodes come from the shared database fake,
// which builds the service from the row LibSQL's builder would give it.

const PASSWORD = "libsqlcanary0123456789";

// What Dokploy v0.31.4 runs (`utils/databases/libsql.ts`, `buildLibsql`),
// written out here rather than taken from the provider.
const IMAGE = "ghcr.io/tursodatabase/libsql-server:v0.24.32";
const SQLD =
  "sqld --db-path iku.db --http-listen-addr 0.0.0.0:8080 --grpc-listen-addr 0.0.0.0:5001 --admin-listen-addr 0.0.0.0:5000";
const NAMESPACED = `${SQLD} --enable-namespaces`;
/** `basic:` and base64 of `app:${PASSWORD}`. */
const AUTH = "basic:YXBwOmxpYnNxbGNhbmFyeTAxMjM0NTY3ODk=";
const ENV = ["SQLD_HTTP_AUTH=" + AUTH, "SQLD_NODE=primary"];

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
    Object.assign(row, { dockerImage: IMAGE, enableNamespaces: false }, fields);
    return ok(true);
  },
  "libsql.deploy": (body) => {
    const row = rows.get(body.libsqlId);
    if (row === undefined) return missing("libsql.deploy");
    deployAs(row);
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

/**
 * Build the service as Dokploy does from `row`: its fixed image, `/bin/sh
 * -c` with the `sqld` line, `--enable-namespaces` appended when the row
 * enables them, the env of the node kind and the basic auth of the user
 * and password, and no `ForceUpdate`: an unchanged task template restarts
 * nothing.
 */
const deployAs = (row: Row) => {
  const auth = Buffer.from(`${row.databaseUser}:${row.databasePassword}`).toString("base64");
  fake.deploy(
    {
      ...row,
      redisId: row.libsqlId,
      dockerImage: IMAGE,
      command: "/bin/sh",
      args: ["-c", row.enableNamespaces ? NAMESPACED : SQLD],
    } as never,
    { env: [`SQLD_NODE=primary`, `SQLD_HTTP_AUTH=basic:${auth}`], forceUpdate: "omitted" },
  );
};

const containerSpec = (appName: string) =>
  fake.services.get(appName)!.inspect.Spec.TaskTemplate.ContainerSpec;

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

const layer = () =>
  Layer.effect(Providers, Provider.collection([LibSQL])).pipe(
    Layer.provide(LibSQLProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** Drift repair of `stack`, with the providers the deploys use. */
const repair = (stack: Test.ScratchStack) =>
  Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
    Effect.provide(stack.state),
    Effect.provide(layer()),
    Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
    Effect.provideService(Stage, stack.stage),
    inPlan,
  );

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

/** The error the delete of `Db` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: Test.ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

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
        dockerImage: IMAGE,
        serverId: null,
        sqldNode: "primary",
        enableNamespaces: false,
      });
      // Every update keeps the image and namespaces.
      for (const body of fake.bodies("libsql.update")) {
        expect(body).toMatchObject({ dockerImage: IMAGE, enableNamespaces: false });
      }
      const spec = containerSpec(db.appName);
      expect(spec.Image).toBe(IMAGE);
      expect(spec.Command).toEqual(["/bin/sh"]);
      expect(spec.Args).toEqual(["-c", SQLD]);
      expect([...spec.Env].toSorted()).toEqual(ENV);
      expect(spec.Mounts).toEqual([
        { Type: "volume", Source: `${db.appName}-data`, Target: "/var/lib/sqld" },
      ]);
      expect(db).toMatchObject({
        libsqlId: "ls1",
        name: "app-db",
        image: IMAGE,
        port: 8080,
        dataVolume: `${db.appName}-data`,
        rollout: { image: IMAGE },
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
      const attr = JSON.stringify((yield* recorded(stack))!.attr);
      expect(attr).not.toContain(PASSWORD);
      expect(attr).not.toContain(AUTH.slice("basic:".length));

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

  test.provider("runs sqld with namespaces when they are enabled", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare({ enableNamespaces: true }));
      expect(containerSpec(db.appName).Args).toEqual(["-c", NAMESPACED]);
      expect([...containerSpec(db.appName).Env].toSorted()).toEqual(ENV);
      expect(db).toMatchObject({ enableNamespaces: true, rollout: { image: IMAGE } });
      // A run with nothing changed writes nothing.
      const before = writes().length;
      yield* stack.deploy(declare({ enableNamespaces: true }));
      expect(writes()).toHaveLength(before);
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
        dockerImage: IMAGE,
        enableNamespaces: true,
      });
      expect(repaired).toMatchObject({ image: IMAGE, enableNamespaces: true });
      expect(containerSpec(db.appName).Args).toEqual(["-c", NAMESPACED]);
    }),
  );

  test.provider("deploys namespaces back after a dashboard deploy ran without them", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare({ enableNamespaces: true }));
      const row = rows.get(db.libsqlId)!;
      row.enableNamespaces = false;
      deployAs(row);
      expect(containerSpec(db.appName).Args).toEqual(["-c", SQLD]);
      const before = writes().length;
      yield* stack.deploy(declare({ enableNamespaces: true }));
      expect(writes().slice(before)).toEqual(["libsql.update", "libsql.deploy"]);
      expect(containerSpec(db.appName).Args).toEqual(["-c", NAMESPACED]);
    }),
  );

  const envDrifts: ReadonlyArray<readonly [string, (env: Array<string>) => Array<string>]> = [
    ["missing", (env: Array<string>) => env.filter((line) => !line.startsWith("SQLD_HTTP_AUTH="))],
    [
      "another",
      (env: Array<string>) =>
        env.map((line) =>
          line.startsWith("SQLD_HTTP_AUTH=")
            ? `SQLD_HTTP_AUTH=basic:${Buffer.from("app:wrongpassword0000").toString("base64")}`
            : line,
        ),
    ],
    ["no node kind", (env: Array<string>) => env.filter((line) => line !== "SQLD_NODE=primary")],
  ];
  for (const [drift, change] of envDrifts) {
    test.provider(`deploys again over a service with ${drift} auth env`, (stack) =>
      Effect.gen(function* () {
        reset();
        const db = yield* stack.deploy(declare());
        const spec = containerSpec(db.appName);
        spec.Env = change([...spec.Env]);
        const before = writes().length;
        const repaired = yield* stack.deploy(declare());
        expect(writes().slice(before)).toEqual(["libsql.deploy"]);
        expect([...containerSpec(db.appName).Env].toSorted()).toEqual(ENV);
        expect(JSON.stringify(repaired)).not.toContain(PASSWORD);
        expect(JSON.stringify(repaired)).not.toContain(AUTH.slice("basic:".length));
      }),
    );
  }

  test.provider("refuses a service whose sqld keeps its data elsewhere, sending nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      containerSpec(db.appName).Args = ["-c", SQLD.replace("iku.db", "/tmp/iku.db")];
      const before = writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ name: "renamed" })));
      expect(String(error)).toContain("DataOutsideVolume");
      expect(writes()).toHaveLength(before);
    }),
  );

  test.provider("never makes a deployed database again when its row is gone", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      // A dashboard delete takes the row and the service, and keeps the volume.
      rows.delete(db.libsqlId);
      fake.services.delete(db.appName);
      const before = writes().length;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(String(error)).toContain("LibSQLRowLost");
      const repaired: any = yield* Effect.flip(repair(stack));
      expect(repaired.cause).toMatchObject({
        _tag: "Dokploy.LibSQLRowLost",
        databaseId: db.libsqlId,
        dataVolume: `${db.appName}-data`,
      });
      expect(writes()).toHaveLength(before);
      expect(fake.volumesAt(null).has(`${db.appName}-data`)).toBe(true);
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

  test.provider("refuses its delete while a schedule runs in it", (stack) =>
    Effect.gen(function* () {
      reset();
      const { libsqlId } = yield* stack.deploy(declare());
      fake.schedules.push(
        { scheduleId: "sch-1", libsqlId },
        { scheduleId: "sch-other", libsqlId: "someone-else" },
      );
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        engine: "libsql",
        databaseId: libsqlId,
        backupIds: [],
        volumeBackupIds: [],
        scheduleIds: ["sch-1"],
      });
      expect(error.message).toContain("1 schedules (sch-1), which Dokploy would delete with it");
      expect(writes()).not.toContain("libsql.remove");
      expect(rows.has(libsqlId)).toBe(true);

      fake.schedules.splice(0, 1);
      yield* stack.destroy();
      expect(rows.has(libsqlId)).toBe(false);
    }),
  );

  test.provider("refuses its delete for a schedule made while its service is read", (stack) =>
    Effect.gen(function* () {
      reset();
      const { libsqlId } = yield* stack.deploy(declare());
      fake.intercepts["docker.getConfig"] = (_body, _url, real) => {
        if (fake.schedules.length === 0) fake.schedules.push({ scheduleId: "sch-late", libsqlId });
        return real();
      };
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.DatabaseHasDependents",
        scheduleIds: ["sch-late"],
      });
      expect(writes()).not.toContain("libsql.remove");
      delete fake.intercepts["docker.getConfig"];
      fake.schedules.length = 0;
      yield* stack.destroy();
    }),
  );

  test.provider(
    "refuses its delete once another service takes its name while the dependents are read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const [service] = fake.services.values();
        const own = service!.inspect;
        // The first check of the dependents comes before the service's, and
        // the second after it.
        fake.intercepts["volumeBackups.list"] = (_body, _url, real) => {
          const inspect = structuredClone(own);
          inspect.ID = "another-service";
          inspect.Spec.TaskTemplate.ContainerSpec.Labels = {};
          service!.inspect = inspect;
          return real();
        };
        expect(yield* destroyFailure(stack)).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipUnclear",
        });
        expect(writes()).not.toContain("libsql.remove");
        delete fake.intercepts["volumeBackups.list"];
        service!.inspect = own;
        yield* stack.destroy();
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
  /** The service of `appName`, with the `ForceUpdate` and tasks the fake keeps. */
  const swarm = (appName: string) => {
    const service = fake.services.get(appName)!;
    return {
      forceUpdate: service.inspect.Spec.TaskTemplate.ForceUpdate as number,
      tasks: service.tasks.map((task) => `${task.taskId}:${task.state}`),
    };
  };

  test.provider("verifies a warm redeploy, which leaves ForceUpdate 0, by its new task", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare({ enableNamespaces: true }));
      // A dashboard update and deploy run the database without namespaces.
      const row = rows.get(db.libsqlId)!;
      row.enableNamespaces = false;
      deployAs(row);
      const before = swarm(db.appName).tasks;
      yield* stack.deploy(declare({ enableNamespaces: true }));
      const after = swarm(db.appName);
      expect(after.forceUpdate).toBe(0);
      expect(after.tasks.slice(0, -1)).toEqual(
        before.map((task) => task.replace(":running", ":shutdown")),
      );
      expect(after.tasks.at(-1)).toMatch(/:running$/);
      expect(before).not.toContain(after.tasks.at(-1));
      expect((yield* recorded(stack))!.attr).toMatchObject({ enableNamespaces: true });
      expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
    }),
  );

  test.provider("sends no deploy while Docker lists none of a found service's tasks", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare({ enableNamespaces: true }));
      const row = rows.get(db.libsqlId)!;
      row.enableNamespaces = false;
      deployAs(row);
      // Dokploy answers `[]` whenever `docker service ps` fails.
      fake.intercepts["docker.getServiceContainersByAppName"] = () => ok([]);
      const before = swarm(db.appName);
      const error = yield* Effect.flip(stack.deploy(declare({ enableNamespaces: true })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseServiceUnsupported",
        reason: "tasks-unlisted",
      });
      expect(writes().filter((write) => write === "libsql.deploy")).toHaveLength(1);
      expect(swarm(db.appName)).toEqual(before);
      // Once the listing works again, the next run deploys.
      delete fake.intercepts["docker.getServiceContainersByAppName"];
      yield* stack.deploy(declare({ enableNamespaces: true }));
      expect(writes().filter((write) => write === "libsql.deploy")).toHaveLength(2);
      expect(swarm(db.appName).tasks.at(-1)).toMatch(/:running$/);
      expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
    }),
  );

  test.provider("accepts the deploy of an unchanged spec, which restarts nothing", (stack) =>
    Effect.gen(function* () {
      reset();
      const db = yield* stack.deploy(declare());
      const before = swarm(db.appName);
      // A dashboard update resets the image; Dokploy runs the fixed one anyway.
      rows.get(db.libsqlId)!.dockerImage = "ghcr.io/tursodatabase/libsql-server:v0.24.31";
      const sent = writes().length;
      yield* stack.deploy(declare());
      expect(writes().slice(sent)).toEqual(["libsql.update", "libsql.deploy"]);
      expect(swarm(db.appName)).toEqual(before);
      expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
    }),
  );

  test.provider(
    "deploys again after a lost answer, keeping the task the first one started",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const db = yield* stack.deploy(declare());
        const spec = containerSpec(db.appName);
        spec.Env = spec.Env.filter((line: string) => !line.startsWith("SQLD_HTTP_AUTH="));
        once("libsql.deploy", appliedThenLost);
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(String(error)).toContain("DatabaseDeployAmbiguous");
        expect(String(error)).toContain("never answered");
        expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
        const started = swarm(db.appName);
        const sent = writes().length;
        yield* stack.deploy(declare());
        expect(writes().slice(sent)).toEqual(["libsql.deploy"]);
        expect(swarm(db.appName)).toEqual(started);
        expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
        expect(JSON.stringify((yield* recorded(stack))!.attr)).not.toContain(PASSWORD);
      }),
  );

  const interfered: ReadonlyArray<readonly [string, (appName: string) => void, string]> = [
    [
      "another writer forced",
      (appName) => {
        fake.services.get(appName)!.inspect.Spec.TaskTemplate.ForceUpdate = 1;
      },
      "Another deploy of the database updated its service",
    ],
    [
      "Swarm rolled back",
      (appName) => {
        fake.services.get(appName)!.inspect.UpdateStatus = { State: "rollback_completed" };
      },
      "Swarm rolled the update back",
    ],
  ];
  for (const [what, interfere, reported] of interfered) {
    test.provider(`fails a deploy ${what}, and settles on the next run`, (stack) =>
      Effect.gen(function* () {
        reset();
        const db = yield* stack.deploy(declare());
        const spec = containerSpec(db.appName);
        spec.Env = spec.Env.filter((line: string) => line !== "SQLD_NODE=primary");
        once("libsql.deploy", (_body, _url, real) => {
          const reply = real();
          interfere(db.appName);
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(String(error)).toContain(reported);
        expect(String(error)).not.toContain(PASSWORD);
        expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
        yield* stack.deploy(declare());
        expect(swarm(db.appName).forceUpdate).toBe(0);
        expect([...containerSpec(db.appName).Env].toSorted()).toEqual(ENV);
        expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
      }),
    );
  }

  const interrupted: ReadonlyArray<readonly [string, string]> = [
    ["its config write", "libsql.update"],
    ["its deploy", "libsql.deploy"],
  ];
  for (const [step, procedure] of interrupted) {
    test.provider(`keeps the recorded namespaces when a repair fails at ${step}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const db = yield* stack.deploy(declare({ enableNamespaces: true }));
        rows.get(db.libsqlId)!.enableNamespaces = false;
        deployAs(rows.get(db.libsqlId)!);
        once(procedure, () => refusal(procedure, 400, "refused"));
        yield* Effect.flip(stack.deploy(declare({ enableNamespaces: true })));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          enableNamespaces: true,
          rolloutPending: true,
        });
        const repaired = yield* stack.deploy(declare({ enableNamespaces: true }));
        expect(repaired).toMatchObject({ enableNamespaces: true, rollout: { image: IMAGE } });
        expect(containerSpec(db.appName).Args).toEqual(["-c", NAMESPACED]);
        expect((yield* recorded(stack))!.attr.rolloutPending).toBeUndefined();
      }),
    );
  }

  const credentials: ReadonlyArray<readonly [string, Row, string]> = [
    ["password", { databasePassword: "dashboardsecret0123456" }, "LibSQLChangeUnsupported"],
    ["user", { databaseUser: "other" }, "DatabaseIdentityMismatch"],
  ];
  for (const [field, change, reported] of credentials) {
    test.provider(
      `refuses a ${field} changed in the row and the service, sending nothing`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const db = yield* stack.deploy(declare());
          const row = rows.get(db.libsqlId)!;
          Object.assign(row, change);
          // A dashboard deploy builds the service from the changed row.
          deployAs(row);
          const sent = writes().length;
          const error = yield* Effect.flip(stack.deploy(declare()));
          expect(String(error)).toContain(reported);
          expect(String(error)).not.toContain(PASSWORD);
          expect(String(error)).not.toContain("dashboardsecret0123456");
          expect(writes()).toHaveLength(sent);
        }),
    );
  }
});
