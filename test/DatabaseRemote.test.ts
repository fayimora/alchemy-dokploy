import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Output from "alchemy/Output";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Fiber, type Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import type { Engine } from "../src/api/database.ts";
import { databaseProvider } from "../src/internal/Database.ts";
import type { DatabaseEngine, DatabaseProps } from "../src/internal/DatabaseChecks.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { MariaDB, MARIADB, MariaDBProvider } from "../src/MariaDB.ts";
import { Mongo, MONGO, MongoProvider } from "../src/Mongo.ts";
import { MySQL, MYSQL, MySQLProvider } from "../src/MySQL.ts";
import { Postgres, POSTGRES, PostgresProvider } from "../src/Postgres.ts";
import { Redis, REDIS, RedisProvider } from "../src/Redis.ts";
import { appliedThenLost, databaseTest, lostBefore, timed } from "./databaseProvider.ts";
import { databaseRow } from "./fakeDatabase.ts";
import { fixtureReply, refusal } from "./fakeDokploy.ts";
import { noteTaker, provide, stamp } from "./providerHarness.ts";

// Each engine on a remote server, against a fake Dokploy that answers each
// Docker read from the Docker of the server it names, answers every CLI
// read empty and `cluster.getNodes` with a 500 while the server cannot be
// reached, and leaves the service on the server when a remove cannot reach
// it, as Dokploy v0.31.4 does (`probes/fixtures/remote/main/`). Every
// engine's builder takes the Docker of the row's server
// (`getRemoteDocker(serverId)` in `utils/databases/<engine>.ts`), its
// deploy pulls the image there over SSH first (`deploy<Engine>` in
// `services/<engine>.ts`), and its remove deletes the row even when the
// service could not be removed (`remove` in `routers/<engine>.ts`).

// A deploy that times out here steps through its ten minutes on the test
// clock one second at a time, which takes several real seconds on a busy
// machine.
vi.setConfig({ testTimeout: 60_000 });

const SERVER = "srv-1";
const NODE = "node-remote";
const PASSWORD = "canarypassword0123456789";
const NEW_PASSWORD = "rotatedcanary9876543210";

/** What the shared remote tests need to know of one engine. */
interface RemoteEngine {
  readonly engine: Engine;
  /** The engine's definition, such as `MYSQL`, whose hooks drift repair and nuke call. */
  readonly definition: unknown;
  /** The resource type, such as `Dokploy.MySQL`. */
  readonly type: string;
  /** The prop and attribute naming the database's id, such as `mysqlId`. */
  readonly idField: string;
  readonly resource: unknown;
  readonly provider: Layer.Layer<any, never, any>;
  /** The props besides the common ones: image and credentials. */
  readonly props: Readonly<Record<string, unknown>>;
  /** A later image of the same series and variant. */
  readonly upgrade: string;
  /** The port the engine listens on in the container. */
  readonly port: number;
  /** Where the engine's data volume is mounted. */
  readonly dataPath: string;
  /** The identity attributes state records besides the common ones. */
  readonly identity: Readonly<Record<string, unknown>>;
  /** Row columns a database made with {@link props} holds besides the password. */
  readonly columns: Readonly<Record<string, unknown>>;
  /** The writes a password change sends, in order. */
  readonly rotation: ReadonlyArray<string>;
}

/** The fake, the declarations and the helpers of one engine's remote tests. */
const remoteHarness = (spec: RemoteEngine) => {
  const { engine, idField } = spec;
  const { fake, test, recorded, once } = databaseTest(
    engine,
    spec.resource as never,
    spec.provider as never,
  );
  const resource = spec.resource as (id: string, props: unknown) => Effect.Effect<any, any, any>;

  const props = (change: Readonly<Record<string, unknown>> = {}) => ({
    environmentId: "e1",
    ...spec.props,
    password: Redacted.make(PASSWORD),
    settle: "10 millis",
    serverId: SERVER,
    ...change,
  });

  const declare = (change: Readonly<Record<string, unknown>> = {}) => resource("Db", props(change));

  /** A fresh fake with {@link SERVER} reachable on {@link NODE}. */
  const fresh = () => {
    fake.reset();
    return fake.addServer(SERVER);
  };

  /** The Docker reads that went anywhere but {@link SERVER}. */
  const elsewhere = () => fake.asked.filter((call) => call.serverId !== SERVER);

  const writesSince = (count: number) => fake.writes().slice(count);

  /** The error the delete of `Db` failed with, out of the engine's `DestroyError`. */
  const destroyFailure = (stack: ScratchStack) =>
    Effect.map(
      Effect.flip(timed(stack.destroy())),
      (error: any) => Cause.squash(error.failures[0].cause) as any,
    );

  /** Write the state row of `Db` with `change` applied. */
  const rewriteRow = (stack: ScratchStack, change: (row: any) => any) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      const row = yield* recorded(stack);
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Db",
        value: change(row) as never,
      });
    });

  /** A row of the engine on {@link SERVER}, deployed there. */
  const seed = (id: string, change: Record<string, unknown> = {}) => {
    const row = databaseRow(engine, {
      [idField]: id,
      appName: "db-x1y2z3",
      databasePassword: PASSWORD,
      serverId: SERVER,
      ...spec.columns,
      ...change,
    } as never);
    fake.rows.set(id, row);
    fake.deploy(row);
    return row;
  };

  const provider = databaseProvider(
    spec.definition as DatabaseEngine<any, any, DatabaseProps>,
  ) as any;

  /** Run `effect` as the engine runs a hook of `Res`. */
  const asRes = <A, E, R>(effect: Effect.Effect<A, E, R>, instanceId = "instance") =>
    effect.pipe(
      Effect.provideService(ResourceContext, {
        logicalId: "Res",
        fqn: "Res",
        instanceId,
        type: spec.type,
      }),
    );

  /** What state records for a database `db1` this stack created on {@link SERVER}. */
  const attributes = (change: Record<string, unknown> = {}) => ({
    [idField]: "db1",
    appName: "db-x1y2z3",
    name: "db",
    description: null,
    environmentId: "e1",
    projectId: "p1",
    serverId: SERVER,
    nodeId: NODE,
    image: spec.props.image,
    ...spec.identity,
    externalPort: null,
    host: "db-x1y2z3",
    port: spec.port,
    dataVolume: "db-x1y2z3-data",
    markerValue: workloadMarker(
      { stack: "test-stack", stage: "test", logicalId: "Res" },
      "created",
      "db1",
    ),
    target: stamp,
    adopted: false,
    claimed: true,
    ...change,
  });

  /** The engine's state row of `Res` recording `attr`, as drift repair leaves it. */
  const settled = (attr: Record<string, unknown>) => ({
    Res: {
      status: "created",
      fqn: "Res",
      logicalId: "Res",
      instanceId: "instance",
      namespace: undefined,
      resourceType: spec.type,
      props: props(),
      attr,
      providerVersion: 0,
      bindings: [],
      downstream: [],
    },
  });

  const reconcile = (rows: Record<string, unknown>) =>
    asRes(
      Effect.suspend(() =>
        provider.reconcile({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          news: props(),
          olds: props(),
          output: undefined,
          session: noteTaker().session,
          bindings: [],
        }),
      ) as Effect.Effect<unknown, any, any>,
    ).pipe(provide(fake, rows));

  const destroy = (output: Record<string, unknown>, force = false) =>
    asRes(
      Effect.suspend(() =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: force ? "" : "instance",
          output,
          session: noteTaker().session,
          bindings: [],
          ...(force ? { force: true } : {}),
        }),
      ) as Effect.Effect<unknown, any, any>,
      force ? "" : "instance",
    ).pipe(provide(fake));

  const label = spec.type.slice("Dokploy.".length);

  return {
    spec,
    engine,
    idField,
    label,
    fake,
    test,
    recorded,
    once,
    resource,
    props,
    declare,
    fresh,
    elsewhere,
    writesSince,
    destroyFailure,
    rewriteRow,
    seed,
    provider,
    asRes,
    attributes,
    settled,
    reconcile,
    destroy,
  };
};

type RemoteHarness = ReturnType<typeof remoteHarness>;

/** Dokploy's answer to a command in the container that failed, or whose exit status never arrived. */
const commandFailed = (procedure: string) => ({
  status: 500,
  body: {
    message: "Command failed",
    code: "INTERNAL_SERVER_ERROR",
    data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: procedure },
  },
});

/**
 * Dokploy's answer to a deploy on a remote server whose image pull failed:
 * the pull is `docker pull` over SSH, whose non-zero exit fails as its
 * ExecError (`services/postgres.ts:160-169,185`,
 * `utils/process/execAsync.ts:204-221`, v0.31.4), in the body of
 * `postgres.deploy.bad-image.json`.
 */
const pullFailed = (engine: Engine) => {
  const reply = fixtureReply("databases/postgres.deploy.bad-image");
  const body = structuredClone(reply.body) as any;
  body.message = `Error on deploy ${engine}ExecError: Remote command failed with exit code 1`;
  body.data.path = `${engine}.deploy`;
  return { ...reply, body };
};

/**
 * Dokploy's refusal of a member whose role lacks the permission, at the
 * check each procedure runs first (`services/permission.ts:115-137`, v0.31.4).
 */
const unauthorized = (procedure: string) => ({
  status: 401,
  body: {
    message: "Permission denied",
    code: "UNAUTHORIZED",
    data: { code: "UNAUTHORIZED", httpStatus: 401, path: procedure },
  },
});

/** Dokploy's refusal at its permission check, which each procedure runs first. */
const forbidden = (procedure: string) => ({
  status: 403,
  body: {
    message: "Forbidden",
    code: "FORBIDDEN",
    data: { code: "FORBIDDEN", httpStatus: 403, path: procedure },
  },
});

/**
 * Answers with a 401 or 403 that are not Dokploy's denial of `procedure`:
 * a gateway's page, a malformed or empty JSON body, and another
 * procedure's denial.
 */
const notDokploysDenials = (procedure: string) => [
  { status: 403, body: "<html>Response blocked</html>" },
  { status: 401, body: "<html>Unauthorized</html>" },
  { status: 403, body: "{", contentType: "application/json" },
  { status: 403, body: "", contentType: "application/json" },
  { ...forbidden("project.all"), status: 403 },
  { ...forbidden(procedure), body: { message: "Forbidden", code: "FORBIDDEN" } },
];

/**
 * What keeps a database on the data its volume holds, for every engine,
 * Postgres included: the shared code runs the same checks for each.
 */
const dataSafetyTests = (suite: RemoteHarness) => {
  const {
    engine,
    idField,
    label,
    fake,
    test,
    declare,
    fresh,
    writesSince,
    seed,
    once,
    recorded,
    spec,
  } = suite;
  const containerOf = (appName: string) =>
    fake.services.get(appName)!.inspect.Spec.TaskTemplate.ContainerSpec;
  // Docker keeps a volume mount's subdirectory in the service spec, and
  // Dokploy's deploy mounts the whole volume, so the database would start
  // on the volume's root.
  const mountSubdirectory = (appName: string) =>
    Object.assign(containerOf(appName).Mounts[0], { VolumeOptions: { Subpath: "database" } });

  describe(`${label} on a remote server, its data on its volume`, () => {
    const missingOn = (dataVolume: string) => ({
      _tag: "Dokploy.DatabaseVolumeMissing",
      engine,
      dataVolume,
      serverId: SERVER,
      nodeId: NODE,
    });

    // An adopted database may have run before, as after a transfer in the
    // dashboard that removed the source service and volume and then put
    // the row back, so its service is made again only on a listed volume.
    test.provider(
      "deploys an adopted database whose service is gone only while the server lists its volume",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const row = seed("dbx");
          fake.services.delete(row.appName);
          fake.volumesAt(SERVER).delete(`${row.appName}-data`);
          const declaration = declare({ [idField]: "dbx" }).pipe(adopt(true));
          const claimed = yield* stack.deploy(declaration);
          expect(claimed.rollout).toBeUndefined();
          const count = fake.writes().length;
          const missing = missingOn(claimed.dataVolume);
          expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(missing);
          expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject(missing);
          expect(writesSince(count)).toEqual([]);
          fake.volumesAt(SERVER).add(claimed.dataVolume);
          const db = yield* timed(stack.deploy(declaration));
          expect(db.rollout).toMatchObject({ image: spec.props.image });
          expect(fake.services.get(db.appName)!.serverId).toBe(SERVER);
        }),
    );

    // The reconcile and the read right before the send each check again.
    test.provider(
      "deploys an adopted database nothing once its volume is gone before the send",
      (stack) =>
        Effect.gen(function* () {
          for (const [gone, checked] of [
            [1, 2],
            [2, 3],
          ] as const) {
            fresh();
            const row = seed("dbx");
            fake.services.delete(row.appName);
            const declaration = declare({ [idField]: "dbx" }).pipe(adopt(true));
            const claimed = yield* stack.deploy(declaration);
            // The plan sees the volume, then the reconcile, unless it is
            // gone after the listing numbered `gone`.
            let listings = 0;
            fake.intercepts["dockerVolume.getVolumes"] = (_body, _url, real) => {
              const answer = real();
              if (++listings === gone) fake.volumesAt(SERVER).delete(claimed.dataVolume);
              return answer;
            };
            const count = fake.writes().length;
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject(
              missingOn(claimed.dataVolume),
            );
            expect(listings).toBe(checked);
            // At most the stop-first rollback order went out; nothing was deployed.
            expect(writesSince(count).filter((write) => write !== `${engine}.update`)).toEqual([]);
            delete fake.intercepts["dockerVolume.getVolumes"];
            yield* stack.destroy();
          }
        }),
    );

    test.provider(
      "plans no change of a deployed database whose service and volume are gone",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          fake.services.delete(db.appName);
          fake.volumesAt(SERVER).delete(db.dataVolume);
          const declaration = declare({ image: spec.upgrade });
          const missing = missingOn(db.dataVolume);
          expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(missing);
          const count = fake.writes().length;
          expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject(missing);
          expect(writesSince(count)).toEqual([]);
        }),
    );

    // Props not known until another resource is deployed leave the plan to
    // their diff, which may be an update.
    test.provider(
      "plans no change of props not yet known for a database whose service and volume are gone",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          fake.services.delete(db.appName);
          fake.volumesAt(SERVER).delete(db.dataVolume);
          const declaration = Effect.flatMap(suite.resource("Up", suite.props()), (up) =>
            suite.resource("Db", {
              ...suite.props(),
              description: Output.map(up.environmentId, () => "new"),
            }),
          );
          expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(
            missingOn(db.dataVolume),
          );
        }),
    );

    // A pull that failed left no service and no volume, so a database this
    // stack created is still one it never deployed.
    test.provider("deploys a new database on a new volume after its first pull failed", (stack) =>
      Effect.gen(function* () {
        fresh();
        once(`${engine}.deploy`, () => pullFailed(engine));
        expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
          _tag: "Dokploy.DatabaseDeployFailed",
          reason: "rejected",
        });
        expect((yield* recorded(stack))!.attr.neverDeployed).toBe(true);
        const db = yield* timed(stack.deploy(declare()));
        expect(db.rollout).toMatchObject({ image: spec.props.image });
        expect(fake.volumesAt(SERVER).has(db.dataVolume)).toBe(true);
      }),
    );

    // Dokploy stores the port before it deploys, so a first deploy whose
    // pull failed leaves it stored with no service publishing it.
    test.provider(
      "publishes a port stored by a first deploy whose pull failed through the port check",
      (stack) =>
        Effect.gen(function* () {
          for (const serverId of [SERVER, undefined]) {
            fresh();
            const declaration = declare({ serverId, externalPort: 33082 });
            const procedure = `${engine}.saveExternalPort`;
            once(procedure, (body) => {
              const row = fake.rows.get(body[idField])!;
              row.externalPort = body.externalPort;
              row.applicationStatus = "error";
              const answer = pullFailed(engine);
              answer.body.data.path = procedure;
              if (serverId === undefined) {
                answer.body.message = `Error on deploy ${engine}Error: Error response from daemon: manifest unknown`;
              }
              return answer;
            });
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject({
              _tag: "Dokploy.DatabaseDeployFailed",
              reason: "rejected",
            });
            expect(fake.services.size).toBe(0);
            const ports = fake.count(procedure);
            const deploys = fake.count(`${engine}.deploy`);
            const db = yield* timed(stack.deploy(declaration));
            expect(fake.count(procedure)).toBe(ports + 1);
            expect(fake.count(`${engine}.deploy`)).toBe(deploys);
            expect(db).toMatchObject({ externalPort: 33082, rollout: { externalPort: 33082 } });
            yield* stack.destroy();
          }
        }),
    );

    // Dokploy checks the permission before it deploys anything.
    test.provider(
      "deploys a new database on a new volume after its first deploy was forbidden",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          once(`${engine}.deploy`, () => forbidden(`${engine}.deploy`));
          expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
            _tag: "Dokploy.RequestFailed",
            reason: "Forbidden",
          });
          expect(fake.services.size).toBe(0);
          expect((yield* recorded(stack))!.attr.neverDeployed).toBe(true);
          const count = fake.count(`${engine}.deploy`);
          const db = yield* timed(stack.deploy(declare()));
          expect(fake.count(`${engine}.deploy`)).toBe(count + 1);
          expect(db.rollout).toMatchObject({ image: spec.props.image });
        }),
    );

    // A member may create and change the database, and still lack the
    // permission to deploy it.
    test.provider(
      "deploys a new database on a new volume after its first deploy was not permitted",
      (stack) =>
        Effect.gen(function* () {
          for (const serverId of [SERVER, undefined]) {
            fresh();
            const declaration = declare({ serverId });
            const procedure = `${engine}.deploy`;
            once(procedure, () => unauthorized(procedure));
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject({
              _tag: "Dokploy.RequestFailed",
              reason: "Unauthorized",
            });
            expect(fake.services.size).toBe(0);
            expect((yield* recorded(stack))!.attr.neverDeployed).toBe(true);
            const sends = fake.count(procedure);
            const db = yield* timed(stack.deploy(declaration));
            expect(fake.count(procedure)).toBe(sends + 1);
            expect(db.rollout).toMatchObject({ image: spec.props.image });
            yield* timed(stack.destroy());
          }
        }),
    );

    // A gateway in front of Dokploy may answer with its own page while the
    // deploy runs on and makes the service and volume.
    test.provider("treats a first deploy as sent after a denial that is not Dokploy's", (stack) =>
      Effect.gen(function* () {
        const procedure = `${engine}.deploy`;
        for (const denial of notDokploysDenials(procedure)) {
          fresh();
          // The answer comes before Dokploy marks the row deploying.
          let finish: (() => unknown) | undefined;
          once(procedure, (_body, _url, real) => {
            finish = real;
            return denial;
          });
          yield* Effect.flip(timed(stack.deploy(declare())));
          expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
          finish!();
          const row = [...fake.rows.values()][0]!;
          expect(fake.services.has(row.appName)).toBe(true);
          // The server's Docker data is restored to before the create.
          fake.services.delete(row.appName);
          fake.volumesAt(SERVER).delete(`${row.appName}-data`);
          const sends = fake.count(procedure);
          expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
            _tag: "Dokploy.DatabaseVolumeMissing",
          });
          expect(fake.count(procedure)).toBe(sends);
          yield* stack.destroy();
        }
      }),
    );

    // A row that reads as deploying after the refusal may be a deploy
    // that started after all, or another one.
    test.provider(
      "treats a first deploy as sent when its row still deploys after a refusal",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const procedure = `${engine}.deploy`;
          once(procedure, (body) => {
            fake.rows.get(body[idField])!.applicationStatus = "running";
            return forbidden(procedure);
          });
          expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
            _tag: "Dokploy.RequestFailed",
            reason: "Forbidden",
          });
          expect(fake.services.size).toBe(0);
          expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
          [...fake.rows.values()][0]!.applicationStatus = "idle";
        }),
    );

    // Once a service of the database was found, it may hold data, whatever
    // becomes of the service: a restore of the server's Docker data may
    // remove the service and the volume together.
    test.provider("treats a database whose service was found as deployed for good", (stack) =>
      Effect.gen(function* () {
        fresh();
        const procedure = `${engine}.deploy`;
        once(procedure, () => forbidden(procedure));
        yield* Effect.flip(timed(stack.deploy(declare())));
        expect((yield* recorded(stack))!.attr.neverDeployed).toBe(true);
        const row = [...fake.rows.values()][0]!;
        // Someone deploys the database from the dashboard.
        fake.deploy(row);
        const volume = `${row.appName}-data`;
        once(procedure, () => {
          expect(fake.services.has(row.appName)).toBe(true);
          fake.services.delete(row.appName);
          fake.volumesAt(SERVER).delete(volume);
          return forbidden(procedure);
        });
        expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          reason: "Forbidden",
        });
        expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
        const sends = fake.count(procedure);
        expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
          _tag: "Dokploy.DatabaseVolumeMissing",
        });
        expect(fake.count(procedure)).toBe(sends);
        expect(fake.volumesAt(SERVER).has(volume)).toBe(false);
      }),
    );

    // The read right before the send finds the service the first reads
    // did not, whether the send is then refused or never goes out.
    test.provider(
      "treats a first deploy as sent once its service is found right before the send",
      (stack) =>
        Effect.gen(function* () {
          for (const refusedAt of ["send", "admission"] as const) {
            fresh();
            const procedure = `${engine}.deploy`;
            // The stop-first rollback order goes out after the first reads.
            let row: any;
            fake.intercepts[`${engine}.update`] = (body, _url, real) => {
              const answer = real();
              if (body.rollbackConfigSwarm !== undefined) {
                row = fake.rows.get(body[idField])!;
                fake.deploy(row);
                if (refusedAt === "admission") mountSubdirectory(row.appName);
              }
              return answer;
            };
            once(procedure, () => {
              fake.services.delete(row.appName);
              fake.volumesAt(SERVER).delete(`${row.appName}-data`);
              return forbidden(procedure);
            });
            expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject(
              refusedAt === "send"
                ? { _tag: "Dokploy.RequestFailed", reason: "Forbidden" }
                : { _tag: "Dokploy.DatabaseDataOutsideVolume" },
            );
            delete fake.intercepts[`${engine}.update`];
            delete fake.intercepts[procedure];
            expect(row).toBeDefined();
            expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
            fake.services.delete(row.appName);
            fake.volumesAt(SERVER).delete(`${row.appName}-data`);
            const sends = fake.count(procedure);
            expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
              _tag: "Dokploy.DatabaseVolumeMissing",
            });
            expect(fake.count(procedure)).toBe(sends);
            yield* timed(stack.destroy());
          }
        }),
    );

    // A service found and then gone before the send may have left data on
    // its volume.
    test.provider(
      "deploys a database whose service was found and is gone only on its listed volume",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const procedure = `${engine}.deploy`;
          once(procedure, () => forbidden(procedure));
          yield* Effect.flip(timed(stack.deploy(declare())));
          const row = [...fake.rows.values()][0]!;
          fake.deploy(row);
          // The env goes out after the first reads, and the server's Docker
          // data is restored to before the service.
          once(`${engine}.update`, (_body, _url, real) => {
            const answer = real();
            fake.services.delete(row.appName);
            fake.volumesAt(SERVER).delete(`${row.appName}-data`);
            return answer;
          });
          const sends = fake.count(procedure);
          expect(
            yield* Effect.flip(timed(stack.deploy(declare({ env: { TZ: "UTC" } })))),
          ).toMatchObject({ _tag: "Dokploy.DatabaseVolumeMissing" });
          expect(fake.count(procedure)).toBe(sends);
          expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
        }),
    );

    // A run that fails after it found the service still records it.
    test.provider(
      "records a found service of a database never deployed before any write",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const procedure = `${engine}.deploy`;
          once(procedure, () => forbidden(procedure));
          yield* Effect.flip(timed(stack.deploy(declare())));
          const row = [...fake.rows.values()][0]!;
          fake.deploy(row);
          mountSubdirectory(row.appName);
          const count = fake.writes().length;
          expect(yield* Effect.flip(timed(stack.deploy(declare())))).toMatchObject({
            _tag: "Dokploy.DatabaseDataOutsideVolume",
          });
          expect(writesSince(count)).toEqual([]);
          expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
        }),
    );

    // The service found right before the send may be refused, as a stopped
    // one is, before anything is admitted.
    test.provider(
      "records a service found right before the send of a first deploy that refuses it",
      (stack) =>
        Effect.gen(function* () {
          for (const serverId of [SERVER, undefined]) {
            fresh();
            const procedure = `${engine}.deploy`;
            // The stop-first rollback order goes out after the first reads.
            once(
              `${engine}.update`,
              (body, _url, real) => {
                const answer = real();
                const row = fake.rows.get(body[idField])!;
                fake.deploy(row);
                fake.services.get(row.appName)!.inspect.Spec.Mode.Replicated.Replicas = 0;
                return answer;
              },
              (body) => body.rollbackConfigSwarm !== undefined,
            );
            const declaration = declare({ serverId });
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject({
              _tag: "Dokploy.DatabaseServiceUnsupported",
              reason: "stopped",
            });
            expect(fake.count(procedure)).toBe(0);
            expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
            // The Docker data is restored to before the service.
            const row = [...fake.rows.values()][0]!;
            fake.services.delete(row.appName);
            fake.volumesAt(serverId ?? null).delete(`${row.appName}-data`);
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject({
              _tag: "Dokploy.DatabaseVolumeMissing",
            });
            expect(fake.count(procedure)).toBe(0);
            yield* timed(stack.destroy());
          }
        }),
    );

    // The port report after a refused first port publication reads the
    // service again, after the refusal was judged.
    test.provider(
      "records a service the port report finds after a refused first port publication",
      (stack) =>
        Effect.gen(function* () {
          for (const serverId of [SERVER, undefined]) {
            fresh();
            const procedure = `${engine}.saveExternalPort`;
            let found = false;
            once(procedure, (body) => {
              const row = fake.rows.get(body[idField])!;
              let reads = 0;
              // The status check reads the row first, then the port report.
              fake.intercepts[`${engine}.one`] = (_body, _url, real) => {
                if (++reads === 2) {
                  fake.deploy(row);
                  found = true;
                }
                return real();
              };
              return unauthorized(procedure);
            });
            expect(
              yield* Effect.flip(timed(stack.deploy(declare({ serverId, externalPort: 33082 })))),
            ).toMatchObject({ reason: "Unauthorized" });
            delete fake.intercepts[`${engine}.one`];
            expect(found).toBe(true);
            expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
            yield* timed(stack.destroy());
          }
        }),
    );

    // A read that finds the service reports a database that was deployed.
    test.provider("reports no first deploy due for a database whose service is found", (stack) =>
      Effect.gen(function* () {
        for (const serverId of [SERVER, undefined]) {
          fresh();
          const procedure = `${engine}.deploy`;
          once(procedure, () => forbidden(procedure));
          yield* Effect.flip(timed(stack.deploy(declare({ serverId }))));
          const saved = (yield* recorded(stack))!.attr;
          expect(saved.neverDeployed).toBe(true);
          fake.deploy([...fake.rows.values()][0]!);
          const read = yield* suite.provider.read({
            id: "Db",
            fqn: "Db",
            instanceId: "instance",
            olds: suite.props({ serverId }),
            output: saved,
          });
          expect(read.serviceId).toBeTruthy();
          expect(read.neverDeployed).toBeUndefined();
          yield* timed(stack.destroy());
        }
      }),
    );

    // The task list for the baseline is read only after the found service
    // is recorded, so a failed task list cannot keep the mark.
    test.provider(
      "records a service found right before the send of a first deploy whose task list then fails",
      (stack) =>
        Effect.gen(function* () {
          for (const serverId of [SERVER, undefined]) {
            fresh();
            const procedure = `${engine}.deploy`;
            once(
              `${engine}.update`,
              (body, _url, real) => {
                const answer = real();
                fake.deploy(fake.rows.get(body[idField])!);
                once("docker.getServiceContainersByAppName", () =>
                  forbidden("docker.getServiceContainersByAppName"),
                );
                return answer;
              },
              (body) => body.rollbackConfigSwarm !== undefined,
            );
            const declaration = declare({ serverId });
            yield* Effect.flip(timed(stack.deploy(declaration)));
            expect(fake.count(procedure)).toBe(0);
            expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
            // The Docker data is restored to before the service.
            const row = [...fake.rows.values()][0]!;
            fake.services.delete(row.appName);
            fake.volumesAt(serverId ?? null).delete(`${row.appName}-data`);
            expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject({
              _tag: "Dokploy.DatabaseVolumeMissing",
            });
            expect(fake.count(procedure)).toBe(0);
            yield* timed(stack.destroy());
          }
        }),
    );

    // On the Dokploy host, empty reads by name show no service only for a
    // database never deployed; whether the refused send made one needs the
    // listing of every service.
    test.provider(
      "proves a refused first deploy on the Dokploy host made no service by the listing",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const procedure = `${engine}.deploy`;
          once(procedure, () => {
            // A listing without the panel's own service proves nothing.
            fake.intercepts["swarm.getNodeApps"] = () => ({ status: 200, body: [] });
            return forbidden(procedure);
          });
          expect(
            yield* Effect.flip(timed(stack.deploy(declare({ serverId: undefined })))),
          ).toMatchObject({
            _tag: "Dokploy.RequestFailed",
            reason: "Forbidden",
          });
          delete fake.intercepts["swarm.getNodeApps"];
          expect(fake.services.size).toBe(0);
          expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
        }),
    );

    // A server error or a lost answer may come after Dokploy made the
    // service, and a refusal counts only while the service is shown absent.
    test.provider(
      "treats a first deploy as sent after any other failure, or once its service is found",
      (stack) =>
        Effect.gen(function* () {
          for (const failure of ["server error", "lost answer", "forbidden after"] as const) {
            fresh();
            once(`${engine}.deploy`, (body, url, real) => {
              if (failure === "server error") return commandFailed(`${engine}.deploy`);
              if (failure === "lost answer") return lostBefore(body, url, real);
              real();
              return forbidden(`${engine}.deploy`);
            });
            yield* Effect.flip(timed(stack.deploy(declare())));
            expect((yield* recorded(stack))!.attr.neverDeployed).toBeUndefined();
            yield* stack.destroy();
          }
        }),
    );

    // Only an engine that keeps its data in its working directory, Redis,
    // is held to one.
    if (engine !== "redis") {
      test.provider("adopts a service that starts in any working directory", (stack) =>
        Effect.gen(function* () {
          fresh();
          const row = seed("dbx");
          Object.assign(containerOf(row.appName), { Dir: "/tmp" });
          const db = yield* stack.deploy(declare({ [idField]: "dbx" }).pipe(adopt(true)));
          expect(db).toMatchObject({ claimed: true, adopted: true });
        }),
      );
    }

    test.provider(
      "adopts no service that mounts a subdirectory of its data volume, writing nothing",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const row = seed("dbx");
          mountSubdirectory(row.appName);
          const error = yield* Effect.flip(
            timed(stack.deploy(declare({ [idField]: "dbx" }).pipe(adopt(true)))),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseDataOutsideVolume",
            field: "subpath",
          });
          expect(fake.writes()).toEqual([]);
        }),
    );

    test.provider(
      "deploys no service that mounts a subdirectory of its data volume, writing nothing",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          mountSubdirectory(db.appName);
          const count = fake.writes().length;
          const error = yield* Effect.flip(timed(stack.deploy(declare({ env: { TZ: "UTC" } }))));
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseDataOutsideVolume",
            field: "subpath",
          });
          expect(writesSince(count)).toEqual([]);
        }),
    );

    test.provider(
      "counts no deploy whose service mounts a subdirectory of its data volume",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          once(`${engine}.deploy`, (_body, _url, real) => {
            const answer = real();
            mountSubdirectory(db.appName);
            return answer;
          });
          const error = yield* Effect.flip(timed(stack.deploy(declare({ image: spec.upgrade }))));
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseDeployFailed",
            reason: "config-changed",
          });
        }),
    );
  });
};

/**
 * What settles a password change whose result never arrived, for every
 * engine that changes it in the container.
 */
const pendingPasswordTests = (suite: RemoteHarness) => {
  const { engine, idField, label, fake, test, declare, fresh, once, recorded, rewriteRow } = suite;
  if (engine === "redis") return;

  describe(`${label} on a remote server, a password change`, () => {
    // The change runs outside the transaction that writes the row, so a
    // change whose exit status never arrived may have reached the database
    // while Dokploy rolled the row back.
    const failedRotation = (accepts: { password: string }) =>
      once(`${engine}.changePassword`, (body) => {
        accepts.password = body.password;
        return commandFailed(`${engine}.changePassword`);
      });
    const follow = (accepts: { password: string }) => {
      fake.intercepts[`${engine}.changePassword`] = (body, _url, real) => {
        accepts.password = body.password;
        return real();
      };
    };

    // Dokploy checks the permission and the input, and finds the running
    // container, before it runs the change, so such a refusal reached
    // nothing.
    test.provider("withdraws a password change Dokploy refused before it ran", (stack) =>
      Effect.gen(function* () {
        const procedure = `${engine}.changePassword`;
        for (const refused of [
          forbidden(procedure),
          refusal(procedure, 400, "Invalid password"),
          refusal(procedure, 400, "No running container found for db-x1y2z3"),
        ]) {
          fresh();
          yield* stack.deploy(declare());
          fake.intercepts[procedure] = () => refused;
          yield* Effect.flip(stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })));
          expect((yield* recorded(stack))!.attr.passwordPending).toBeUndefined();
          const count = fake.count(procedure);
          yield* stack.deploy(declare());
          expect(fake.count(procedure)).toBe(count);
          delete fake.intercepts[procedure];
          yield* stack.destroy();
        }
      }),
    );

    // A gateway in front of Dokploy may answer with its own page after the
    // command ran and the row was rolled back.
    test.provider("keeps a password change pending after a denial that is not Dokploy's", (stack) =>
      Effect.gen(function* () {
        const procedure = `${engine}.changePassword`;
        const placements = [SERVER, undefined];
        for (const [serverId, denial] of placements.flatMap((serverId) =>
          notDokploysDenials(procedure).map((denial) => [serverId, denial] as const),
        )) {
          fresh();
          const declaration = declare({ serverId });
          const db = yield* timed(stack.deploy(declaration));
          const accepts = { password: PASSWORD };
          once(procedure, (body) => {
            accepts.password = body.password;
            return denial;
          });
          yield* Effect.flip(
            timed(stack.deploy(declare({ serverId, password: Redacted.make(NEW_PASSWORD) }))),
          );
          expect(accepts.password).toBe(NEW_PASSWORD);
          expect(fake.rows.get(db[idField])!.databasePassword).toBe(PASSWORD);
          expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
          follow(accepts);
          const count = fake.count(procedure);
          yield* timed(stack.deploy(declaration));
          expect(fake.count(procedure)).toBe(count + 1);
          expect(accepts.password).toBe(PASSWORD);
          delete fake.intercepts[procedure];
          yield* timed(stack.destroy());
        }
      }),
    );

    // A refused change sent again proves nothing of the one sent before.
    test.provider(
      "keeps an earlier password change pending when the one sent again is refused",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          yield* stack.deploy(declare());
          const procedure = `${engine}.changePassword`;
          failedRotation({ password: PASSWORD });
          const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });
          yield* Effect.flip(stack.deploy(rotated));
          expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
          fake.intercepts[procedure] = () => forbidden(procedure);
          expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject({
            _tag: "Dokploy.RequestFailed",
            reason: "Forbidden",
          });
          expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
          delete fake.intercepts[procedure];
        }),
    );

    test.provider(
      "plans a pending password change as an update, with nothing else changed",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          yield* stack.deploy(declare());
          expect((yield* stack.plan(declare())).resources.Db).toMatchObject({ action: "noop" });
          yield* rewriteRow(stack, (row) => ({
            ...row,
            attr: { ...row.attr, passwordPending: true },
          }));
          expect((yield* stack.plan(declare())).resources.Db).toMatchObject({ action: "update" });
          const count = fake.count(`${engine}.changePassword`);
          yield* stack.deploy(declare());
          expect(fake.count(`${engine}.changePassword`)).toBe(count + 1);
          expect((yield* stack.plan(declare())).resources.Db).toMatchObject({ action: "noop" });
        }),
    );

    if (engine !== "mongo") {
      test.provider(
        "sends a password change whose result never arrived again, also once reverted",
        (stack) =>
          Effect.gen(function* () {
            fresh();
            const db = yield* stack.deploy(declare());
            const accepts = { password: PASSWORD };
            failedRotation(accepts);
            expect(
              yield* Effect.flip(stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }))),
            ).toMatchObject({ _tag: "Dokploy.DatabasePasswordChangeFailed" });
            expect(fake.rows.get(db[idField])!.databasePassword).toBe(PASSWORD);
            expect(accepts.password).toBe(NEW_PASSWORD);
            expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
            // The props match the row again, and the change is still due.
            expect((yield* stack.plan(declare())).resources.Db).toMatchObject({
              action: "update",
            });
            follow(accepts);
            const count = fake.count(`${engine}.changePassword`);
            yield* stack.deploy(declare());
            expect(fake.count(`${engine}.changePassword`)).toBe(count + 1);
            expect(accepts.password).toBe(PASSWORD);
            expect((yield* recorded(stack))!.attr.passwordPending).toBeUndefined();
            yield* stack.deploy(declare());
            expect(fake.count(`${engine}.changePassword`)).toBe(count + 1);
            delete fake.intercepts[`${engine}.changePassword`];
          }),
      );

      test.provider(
        "keeps a password change pending when the change sent again is not confirmed",
        (stack) =>
          Effect.gen(function* () {
            fresh();
            yield* stack.deploy(declare());
            const accepts = { password: PASSWORD };
            failedRotation(accepts);
            const rotated = declare({ password: Redacted.make(NEW_PASSWORD) });
            yield* Effect.flip(stack.deploy(rotated));
            // The row now holds the declared password, as if changed in
            // the dashboard; only an answered change confirms it.
            fake.rows.get([...fake.rows.keys()][0]!)!.databasePassword = NEW_PASSWORD;
            once(`${engine}.changePassword`, lostBefore);
            expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject({
              _tag: "Dokploy.DatabasePasswordUnconfirmed",
            });
            expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
            // The props match the row and the last props, and the change
            // is still due.
            expect((yield* stack.plan(rotated)).resources.Db).toMatchObject({
              action: "update",
            });
            follow(accepts);
            yield* stack.deploy(rotated);
            expect(accepts.password).toBe(NEW_PASSWORD);
            expect((yield* recorded(stack))!.attr.passwordPending).toBeUndefined();
            delete fake.intercepts[`${engine}.changePassword`];
          }),
      );
    } else {
      // Mongo's change logs in with the password the row holds, so it
      // fails while the database took another one.
      test.provider(
        "fails with steps to settle a password change whose result never arrived",
        (stack) =>
          Effect.gen(function* () {
            fresh();
            const db = yield* stack.deploy(declare());
            const accepts = { password: PASSWORD };
            failedRotation(accepts);
            expect(
              yield* Effect.flip(stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }))),
            ).toMatchObject({ _tag: "Dokploy.DatabasePasswordChangeFailed" });
            expect((yield* stack.plan(declare())).resources.Db).toMatchObject({
              action: "update",
            });
            fake.intercepts["mongo.changePassword"] = (body, _url, real) => {
              const row = fake.rows.get(db[idField])!;
              if (row.databasePassword !== accepts.password) {
                return commandFailed("mongo.changePassword");
              }
              accepts.password = body.password;
              return real();
            };
            const error = yield* Effect.flip(stack.deploy(declare()));
            expect(error).toMatchObject({
              _tag: "Dokploy.DatabasePasswordUnsettled",
              engine,
              databaseId: db[idField],
            });
            expect(error.message).toContain("mongo.update and databasePassword");
            expect(accepts.password).toBe(NEW_PASSWORD);
            expect((yield* recorded(stack))!.attr.passwordPending).toBe(true);
            // Storing the password the database accepts settles it.
            fake.rows.get(db[idField])!.databasePassword = NEW_PASSWORD;
            yield* stack.deploy(declare());
            expect(accepts.password).toBe(PASSWORD);
            expect(fake.rows.get(db[idField])!.databasePassword).toBe(PASSWORD);
            expect((yield* recorded(stack))!.attr.passwordPending).toBeUndefined();
            delete fake.intercepts["mongo.changePassword"];
          }),
      );
    }
  });
};

const remoteDatabase = (spec: RemoteEngine) => {
  const harness = remoteHarness(spec);
  const {
    engine,
    idField,
    label,
    fake,
    test,
    recorded,
    once,
    resource,
    props,
    declare,
    fresh,
    elsewhere,
    writesSince,
    destroyFailure,
    rewriteRow,
    seed,
    provider,
    asRes,
    attributes,
    settled,
    reconcile,
    destroy,
  } = harness;

  describe(`${label} on a remote server`, () => {
    test.provider(
      "creates on the server, records its server and node, and reads its Docker only",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          expect(fake.bodies(`${engine}.create`)).toEqual([
            expect.objectContaining({ serverId: SERVER }),
          ]);
          expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
          expect(db.rollout).toMatchObject({ image: spec.props.image });
          const service = fake.services.get(db.appName)!;
          expect(service.serverId).toBe(SERVER);
          // The data volume is mounted where the engine keeps its data.
          expect(service.inspect.Spec.TaskTemplate.ContainerSpec.Mounts).toEqual([
            { Type: "volume", Source: `${db.appName}-data`, Target: spec.dataPath },
          ]);
          expect(db.dataVolume).toBe(`${db.appName}-data`);
          expect(fake.volumesAt(SERVER).has(db.dataVolume)).toBe(true);
          expect(fake.asked.length).toBeGreaterThan(0);
          expect(elsewhere()).toEqual([]);
          // Nothing changed, nothing written, still on the server only.
          const count = fake.writes().length;
          yield* stack.deploy(declare());
          expect(writesSince(count)).toEqual([]);
          expect(elsewhere()).toEqual([]);
        }),
    );

    test.provider("records the server and node in state before the create is sent", (stack) =>
      Effect.gen(function* () {
        fresh();
        once(`${engine}.create`, lostBefore);
        yield* Effect.flip(stack.deploy(declare()));
        const row = (yield* recorded(stack)) as any;
        expect(row.createIntent).toEqual({ serverId: SERVER, nodeId: NODE });
        // That create made nothing, so the next one goes ahead.
        const db = yield* stack.deploy(declare());
        expect(fake.rows.size).toBe(1);
        expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE });
      }),
    );

    test.provider("recovers a create whose answer was lost on the server it was sent to", (stack) =>
      Effect.gen(function* () {
        fresh();
        once(`${engine}.create`, appliedThenLost);
        const db = yield* stack.deploy(declare());
        expect(fake.count(`${engine}.create`)).toBe(1);
        expect(fake.rows.size).toBe(1);
        expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      }),
    );

    /** A create that lands while its answer is a refusal, so this run does not look for it. */
    const createRefused = () =>
      once(`${engine}.create`, (_body, _url, real) => {
        real();
        return refusal(`${engine}.create`, 400, "Bad Request");
      });

    test.provider(
      "recovers an interrupted create only with the node state recorded for it",
      (stack) =>
        Effect.gen(function* () {
          const server = fresh();
          createRefused();
          yield* Effect.flip(stack.deploy(declare()));
          expect(fake.rows.size).toBe(1);
          server.nodes = ["node-other"];
          const count = fake.writes().length;
          expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
            _tag: "Dokploy.WorkloadServerUnusable",
            serverId: SERVER,
            reason: "node-changed",
          });
          expect(writesSince(count)).toEqual([]);
          server.nodes = [NODE];
          const db = yield* stack.deploy(declare());
          expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
          expect(fake.count(`${engine}.create`)).toBe(1);
        }),
    );

    test.provider(
      "manages no interrupted create on the server that state records no intent for",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          createRefused();
          yield* Effect.flip(stack.deploy(declare()));
          yield* rewriteRow(stack, ({ createIntent: _, ...row }) => row);
          const count = fake.writes().length;
          expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
            _tag: "Dokploy.DatabaseCreateUnrecorded",
            serverId: SERVER,
          });
          expect(writesSince(count)).toEqual([]);
          expect(fake.rows.size).toBe(1);
        }),
    );

    test.provider("refuses a changed serverId as a replacement, writing nothing", (stack) =>
      Effect.gen(function* () {
        fresh();
        fake.addServer("srv-2");
        const db = yield* stack.deploy(declare());
        const count = fake.writes().length;
        const unknown = Effect.flatMap(resource("Up", props()), (up: any) =>
          resource("Db", {
            ...props(),
            serverId: Output.map(up.environmentId, () => SERVER),
          }),
        );
        for (const declaration of [
          declare({ serverId: "srv-2" }),
          declare({ serverId: undefined }),
          unknown,
        ]) {
          for (const run of [stack.plan(declaration), stack.deploy(declaration)]) {
            const error = yield* Effect.flip(run as Effect.Effect<unknown, any>);
            expect(error).toMatchObject({
              _tag: "Dokploy.DatabaseReplacementRefused",
              engine,
              databaseId: db[idField],
              reason: "server",
            });
          }
        }
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.size).toBe(1);
      }),
    );

    test.provider(
      "refuses a database that runs on another server since, writing nothing",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          fake.addServer("srv-2");
          const db = yield* stack.deploy(declare());
          fake.rows.get(db[idField])!.serverId = "srv-2";
          const count = fake.writes().length;
          const error = yield* Effect.flip(
            stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.DatabaseNotOnServer",
            serverId: SERVER,
            live: "srv-2",
          });
          expect(writesSince(count)).toEqual([]);
          expect(yield* destroyFailure(stack)).toMatchObject({
            _tag: "Dokploy.DatabaseNotOnServer",
          });
          expect(fake.rows.size).toBe(1);
        }),
    );

    test.provider(
      "publishes and closes the engine's port on the server",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          yield* stack.deploy(declare());
          const published = yield* stack.deploy(declare({ externalPort: 33082 }));
          expect(fake.bodies(`${engine}.saveExternalPort`)).toEqual([
            expect.objectContaining({ externalPort: 33082 }),
          ]);
          expect(published).toMatchObject({
            externalPort: 33082,
            rollout: { externalPort: 33082 },
          });
          const ports = fake.services.get(published.appName)!.inspect.Spec.EndpointSpec.Ports;
          expect(ports).toEqual([
            expect.objectContaining({ PublishedPort: 33082, TargetPort: spec.port }),
          ]);
          // Another target port publishes nothing the engine listens on.
          ports[0].TargetPort = spec.port + 1;
          const count = fake.writes().length;
          expect(
            yield* Effect.flip(timed(stack.deploy(declare({ externalPort: 33082 })))),
          ).toMatchObject({ _tag: "Dokploy.DatabasePortUnpublished", port: 33082 });
          expect(writesSince(count)).toEqual([]);
          ports[0].TargetPort = spec.port;
          const closed = yield* stack.deploy(declare({ externalPort: null }));
          expect(closed).toMatchObject({ externalPort: null, rollout: { externalPort: null } });
          expect(elsewhere()).toEqual([]);
        }),
      30_000,
    );

    test.provider("changes the password on the server", (stack) =>
      Effect.gen(function* () {
        fresh();
        const db = yield* stack.deploy(declare());
        const count = fake.writes().length;
        yield* stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) }));
        expect(writesSince(count)).toEqual(spec.rotation);
        expect(fake.rows.get(db[idField])!.databasePassword).toBe(NEW_PASSWORD);
        expect(elsewhere()).toEqual([]);
      }),
    );

    // The node is read again right before each write that reaches the
    // server, so a machine that took the server's address after the first
    // read gets nothing.
    test.provider("sends no password change once the node changed since the first read", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        yield* stack.deploy(declare());
        const count = fake.writes().length;
        once("docker.getConfig", (_body, _url, real) => {
          server.nodes = ["node-other"];
          return real();
        });
        const error = yield* Effect.flip(
          stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })),
        );
        expect(error).toMatchObject({ reason: "node-changed" });
        expect(writesSince(count)).toEqual([]);
        server.nodes = [NODE];
      }),
    );

    test.provider("writes nothing once the server reports another node than recorded", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        yield* stack.deploy(declare());
        server.nodes = ["node-other"];
        const count = fake.writes().length;
        const error = yield* Effect.flip(
          stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD), externalPort: 33082 })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason: "node-changed",
        });
        expect(writesSince(count)).toEqual([]);
        expect(yield* destroyFailure(stack)).toMatchObject({ reason: "node-changed" });
        expect(fake.rows.size).toBe(1);
        server.nodes = [NODE];
      }),
    );

    test.provider("writes and deletes nothing while the server cannot be reached", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        const db = yield* stack.deploy(declare());
        server.up = false;
        const count = fake.writes().length;
        const error = yield* Effect.flip(
          stack.deploy(declare({ password: Redacted.make(NEW_PASSWORD) })).pipe(Dokploy.Retry.none),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
        expect(yield* destroyFailure(stack).pipe(Dokploy.Retry.none)).toMatchObject({
          _tag: "Dokploy.DatabaseNodeUnverified",
          databaseId: db[idField],
          serverId: SERVER,
          nodeId: NODE,
          phase: "remove-not-sent",
        });
        expect(writesSince(count)).toEqual([]);
        expect(fake.rows.has(db[idField])).toBe(true);
        expect((yield* recorded(stack))?.attr).toMatchObject({ [idField]: db[idField] });
        server.up = true;
      }),
    );

    test.provider("counts a deploy only while the node still runs the server after it", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        yield* stack.deploy(declare());
        once(`${engine}.deploy`, (_body, _url, real) => {
          const answer = real();
          server.nodes = ["node-other"];
          return answer;
        });
        const error = yield* Effect.flip(stack.deploy(declare({ image: spec.upgrade })));
        expect(error).toMatchObject({ reason: "node-changed" });
        expect((yield* recorded(stack))!.attr.rolloutPending).toBe(true);
        server.nodes = [NODE];
        const db = yield* stack.deploy(declare({ image: spec.upgrade }));
        expect(db.rollout).toMatchObject({ image: spec.upgrade });
        expect(fake.services.get(db.appName)!.serverId).toBe(SERVER);
      }),
    );

    // Docker creates a missing named volume empty when a new service mounts
    // it, so the service is made again only on the volume that holds the data.
    test.provider("deploys a gone service again only while the server lists its volume", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        const declaration = declare();
        const db = yield* stack.deploy(declaration);
        fake.services.delete(db.appName);
        fake.volumesAt(SERVER).delete(db.dataVolume);
        const missing = {
          _tag: "Dokploy.DatabaseVolumeMissing",
          dataVolume: db.dataVolume,
          serverId: SERVER,
          nodeId: NODE,
        };
        const count = fake.writes().length;
        expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(missing);
        expect(yield* Effect.flip(timed(stack.deploy(declaration)))).toMatchObject(missing);
        // The volume on the Dokploy server is not the one on the server.
        fake.volumesAt(null).add(db.dataVolume);
        expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(missing);
        // A listing between reads that show another node shows nothing.
        fake.volumesAt(SERVER).add(db.dataVolume);
        once("dockerVolume.getVolumes", (_body, _url, real) => {
          server.nodes = ["node-replacement"];
          return real();
        });
        expect(yield* Effect.flip(stack.plan(declaration))).toMatchObject(missing);
        server.nodes = [NODE];
        expect(writesSince(count)).toEqual([]);
        const again = yield* timed(stack.deploy(declaration));
        expect(fake.services.get(db.appName)!.serverId).toBe(SERVER);
        expect(again.serviceId).not.toBe(db.serviceId);
      }),
    );

    test.provider("makes no database again once the node changed or cannot be read", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        const db = yield* stack.deploy(declare());
        fake.rows.delete(db[idField]);
        fake.services.delete(db.appName);
        const count = fake.writes().length;
        server.nodes = ["node-replacement"];
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.DatabaseServiceRemains",
          dataVolume: db.dataVolume,
          nodeId: NODE,
          reason: "node-changed",
        });
        server.nodes = [NODE];
        server.up = false;
        expect(yield* Effect.flip(stack.deploy(declare()).pipe(Dokploy.Retry.none))).toMatchObject({
          _tag: "Dokploy.DatabaseServiceRemains",
          reason: "unverifiable",
        });
        expect(writesSince(count)).toEqual([]);
        server.up = true;
      }),
    );

    test.provider(
      "destroys on the server once its service is shown gone there, keeping the volume",
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const db = yield* stack.deploy(declare());
          yield* stack.destroy();
          expect(fake.count(`${engine}.remove`)).toBe(1);
          expect(fake.rows.size).toBe(0);
          expect(fake.services.has(db.appName)).toBe(false);
          expect(fake.volumesAt(SERVER).has(db.dataVolume)).toBe(true);
          expect(yield* recorded(stack)).toBeUndefined();
          expect(elsewhere()).toEqual([]);
        }),
    );

    test.provider("removes nothing once the node changed since the service was found", (stack) =>
      Effect.gen(function* () {
        const server = fresh();
        yield* stack.deploy(declare());
        once("docker.getConfig", (_body, _url, real) => {
          server.nodes = ["node-other"];
          return real();
        });
        expect(yield* destroyFailure(stack)).toMatchObject({ reason: "node-changed" });
        expect(fake.count(`${engine}.remove`)).toBe(0);
        expect(fake.rows.size).toBe(1);
        server.nodes = [NODE];
      }),
    );

    test.provider("adopts a database on the server it is declared on", (stack) =>
      Effect.gen(function* () {
        fresh();
        seed("dbx", { appName: "legacy-db-abc123" });
        const db = yield* stack.deploy(declare({ [idField]: "dbx" }).pipe(adopt(true)));
        expect(db).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true, adopted: true });
        expect(elsewhere()).toEqual([]);
        const count = fake.writes().length;
        yield* stack.destroy();
        // Only the label goes.
        expect(writesSince(count)).toEqual([`${engine}.update`]);
        expect(fake.rows.has("dbx")).toBe(true);
      }),
    );

    test.provider("adopts nothing that runs on another place than declared", (stack) =>
      Effect.gen(function* () {
        fresh();
        seed("dbx", { appName: "legacy-db-abc123", serverId: null });
        const error = yield* Effect.flip(
          stack.deploy(declare({ [idField]: "dbx" }).pipe(adopt(true))),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", serverId: SERVER });
        expect(fake.writes()).toEqual([]);
      }),
    );
  });

  describe(`${label} on a remote server, nuke`, () => {
    it.effect("lists a database on a server, then leaves it, also once the node changed", () =>
      Effect.gen(function* () {
        const server = fresh();
        const output = attributes();
        seed("db1", { labelsSwarm: { "run.alchemy.owner": output.markerValue } });
        const listed = yield* asRes(
          Effect.suspend(() => provider.list()) as Effect.Effect<Array<any>, any, any>,
          "",
        ).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
          ),
          provide(fake),
        );
        expect(listed).toHaveLength(1);
        for (const nodes of [[NODE], ["node-replacement"]]) {
          server.nodes = nodes;
          expect(yield* Effect.flip(destroy(listed[0]!, true))).toMatchObject({
            _tag: "Dokploy.DatabaseNukeRefused",
            engine,
            databaseId: "db1",
            appName: output.appName,
            serverId: SERVER,
            reason: "node-unrecorded",
          });
        }
        expect(fake.writes()).toEqual([]);
        expect(fake.rows.size).toBe(1);
      }),
    );
  });

  describe(`${label} on a remote server, drift repair`, () => {
    it.effect("creates nothing once the server reports another node than state records", () =>
      Effect.gen(function* () {
        const server = fresh();
        server.nodes = ["node-other"];
        expect(yield* Effect.flip(reconcile(settled(attributes())))).toMatchObject({
          _tag: "Dokploy.DatabaseNodeChanged",
          databaseId: "db1",
          serverId: SERVER,
          recordedNodeId: NODE,
          nodeId: "node-other",
        });
        expect(fake.writes()).toEqual([]);
      }),
    );

    it.effect("creates nothing on the same node, where state cannot record the create first", () =>
      Effect.gen(function* () {
        for (const rows of [settled(attributes()), {}]) {
          fresh();
          expect(yield* Effect.flip(reconcile(rows))).toMatchObject({
            _tag: "Dokploy.DatabaseRepairNeedsDeploy",
            serverId: SERVER,
          });
          expect(fake.writes()).toEqual([]);
        }
      }),
    );
  });

  describe(`${label} on a remote server, destroy`, () => {
    it.effect("keeps state until the service is shown gone from the recorded node", () =>
      Effect.gen(function* () {
        const output = attributes();
        const server = fresh();
        const row = seed("db1", { labelsSwarm: { "run.alchemy.owner": output.markerValue } });
        // The remove cuts SSH first, so Dokploy deletes the row and leaves
        // the service.
        once(`${engine}.remove`, (_body, _url, real) => {
          server.up = false;
          return real();
        });
        const fiber = yield* destroy(output).pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("61 seconds");
        expect(yield* Fiber.join(fiber)).toMatchObject({
          _tag: "Dokploy.DatabaseServiceRemovalUnconfirmed",
          databaseId: "db1",
          appName: output.appName,
          serverId: SERVER,
          nodeId: NODE,
        });
        expect(fake.rows.size).toBe(0);
        expect(fake.services.has(row.appName)).toBe(true);

        // With SSH back, the service still runs, so the next destroy fails
        // again, sending nothing.
        server.up = true;
        const count = fake.writes().length;
        const again = yield* destroy(output).pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("61 seconds");
        expect(yield* Fiber.join(again)).toMatchObject({
          _tag: "Dokploy.DatabaseServiceRemovalUnconfirmed",
          nodeId: NODE,
        });
        // Removed by hand, it is shown gone, and state lets it go.
        fake.services.delete(row.appName);
        yield* destroy(output);
        expect(writesSince(count)).toEqual([]);
      }),
    );
  });

  dataSafetyTests(harness);
  pendingPasswordTests(harness);

  return harness;
};

// MySQL and MariaDB: the root password, which Dokploy's password change
// logs in with (`routers/mysql.ts:430-467`, `routers/mariadb.ts:412-449`,
// v0.31.4) and the provider never changes.

const ROOT_PASSWORD = "rootcanary0123456789abc";

const rootPasswordTests = (
  suite: ReturnType<typeof remoteDatabase>,
  engine: "mysql" | "mariadb",
  idField: "mysqlId" | "mariadbId",
) =>
  describe(`${suite.label} on a remote server, root password`, () => {
    suite.test.provider("changes the user's password on the server, never root's", (stack) =>
      Effect.gen(function* () {
        suite.fresh();
        const db = yield* stack.deploy(suite.declare());
        expect(suite.fake.bodies(`${engine}.create`)).toEqual([
          expect.objectContaining({
            serverId: SERVER,
            databaseName: "app",
            databaseUser: "app",
            databaseRootPassword: ROOT_PASSWORD,
          }),
        ]);
        yield* stack.deploy(suite.declare({ password: Redacted.make(NEW_PASSWORD) }));
        expect(suite.fake.bodies(`${engine}.changePassword`)).toEqual([
          { [idField]: db[idField], password: NEW_PASSWORD, type: "user" },
        ]);
        expect(suite.fake.rows.get(db[idField])!.databaseRootPassword).toBe(ROOT_PASSWORD);
      }),
    );

    suite.test.provider("refuses a changed root password on the server, writing nothing", (stack) =>
      Effect.gen(function* () {
        suite.fresh();
        const db = yield* stack.deploy(suite.declare());
        const count = suite.fake.writes().length;
        const error = yield* Effect.flip(
          stack.deploy(suite.declare({ rootPassword: Redacted.make("otherrootcanary0123456") })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseReplacementRefused",
          databaseId: db[idField],
          reason: "rootPassword",
        });
        expect(suite.writesSince(count)).toEqual([]);
      }),
    );

    suite.test.provider(
      "adopts on the server only a database whose root password is declared",
      (stack) =>
        Effect.gen(function* () {
          suite.fresh();
          const row = suite.seed("dbx", {
            appName: "legacy-db-abc123",
            databaseRootPassword: "dashboardroot0123456789",
          });
          const adopting = suite.declare({ [idField]: "dbx" }).pipe(adopt(true));
          expect(yield* Effect.flip(stack.deploy(adopting))).toMatchObject({
            _tag: "Dokploy.DatabaseIdentityMismatch",
            field: "rootPassword",
          });
          expect(suite.fake.writes()).toEqual([]);
          row.databaseRootPassword = ROOT_PASSWORD;
          suite.fake.deploy(row);
          expect(yield* stack.deploy(adopting)).toMatchObject({ serverId: SERVER, adopted: true });
        }),
    );
  });

rootPasswordTests(
  remoteDatabase({
    engine: "mysql",
    definition: MYSQL,
    type: "Dokploy.MySQL",
    idField: "mysqlId",
    resource: MySQL,
    provider: MySQLProvider(),
    props: {
      image: "mysql:8.4.3",
      databaseName: "app",
      databaseUser: "app",
      rootPassword: Redacted.make(ROOT_PASSWORD),
    },
    upgrade: "mysql:8.4.7",
    port: 3306,
    dataPath: "/var/lib/mysql",
    identity: { databaseName: "app", databaseUser: "app" },
    columns: { databaseRootPassword: ROOT_PASSWORD },
    rotation: ["mysql.changePassword"],
  }),
  "mysql",
  "mysqlId",
);

rootPasswordTests(
  remoteDatabase({
    engine: "mariadb",
    definition: MARIADB,
    type: "Dokploy.MariaDB",
    idField: "mariadbId",
    resource: MariaDB,
    provider: MariaDBProvider(),
    props: {
      image: "mariadb:11.4.5",
      databaseName: "app",
      databaseUser: "app",
      rootPassword: Redacted.make(ROOT_PASSWORD),
    },
    upgrade: "mariadb:11.4.7",
    port: 3306,
    dataPath: "/var/lib/mysql",
    identity: { databaseName: "app", databaseUser: "app" },
    columns: { databaseRootPassword: ROOT_PASSWORD },
    rotation: ["mariadb.changePassword"],
  }),
  "mariadb",
  "mariadbId",
);

// Mongo: the user is the root user the image creates in the `admin`
// database, and Dokploy's password change logs in as that user with the
// password the row holds (`routers/mongo.ts:433-467`, v0.31.4).

const mongo = remoteDatabase({
  engine: "mongo",
  definition: MONGO,
  type: "Dokploy.Mongo",
  idField: "mongoId",
  resource: Mongo,
  provider: MongoProvider(),
  props: { image: "mongo:8.0.12", databaseUser: "app" },
  upgrade: "mongo:8.0.15",
  port: 27017,
  dataPath: "/data/db",
  identity: { databaseUser: "app" },
  columns: {},
  rotation: ["mongo.changePassword"],
});

describe("Mongo on a remote server, its own rules", () => {
  mongo.test.provider("creates the user and changes its password on the server", (stack) =>
    Effect.gen(function* () {
      mongo.fresh();
      const db = yield* stack.deploy(mongo.declare());
      expect(mongo.fake.bodies("mongo.create")).toEqual([
        expect.objectContaining({ serverId: SERVER, databaseUser: "app" }),
      ]);
      expect(mongo.fake.bodies("mongo.create")[0]).not.toHaveProperty("replicaSets");
      yield* stack.deploy(mongo.declare({ password: Redacted.make(NEW_PASSWORD) }));
      expect(mongo.fake.bodies("mongo.changePassword")).toEqual([
        { mongoId: db.mongoId, password: NEW_PASSWORD },
      ]);
    }),
  );

  // Dokploy logs in with the password the row holds, so a change whose
  // answer was lost may have reached the database while the row kept the
  // old one.
  mongo.test.provider("tells a lost password change on the server to check the database", (stack) =>
    Effect.gen(function* () {
      mongo.fresh();
      yield* stack.deploy(mongo.declare());
      mongo.once("mongo.changePassword", lostBefore);
      const lost = yield* Effect.flip(
        stack.deploy(mongo.declare({ password: Redacted.make(NEW_PASSWORD) })),
      );
      expect(lost).toMatchObject({ _tag: "Dokploy.DatabasePasswordUnconfirmed", row: "unchanged" });
      expect(lost.message).not.toContain("Run again to change it");
      expect(mongo.elsewhere()).toEqual([]);
    }),
  );

  mongo.test.provider("refuses a replica set on the server, writing nothing", (stack) =>
    Effect.gen(function* () {
      mongo.fresh();
      mongo.seed("mox", { appName: "legacy-db-abc123", replicaSets: true });
      expect(
        yield* Effect.flip(stack.deploy(mongo.declare({ mongoId: "mox" }).pipe(adopt(true)))),
      ).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "replicaSets" });
      expect(mongo.fake.writes()).toEqual([]);
    }),
  );
});

// Redis: no user, and the password on the command line Dokploy gives the
// container (`utils/databases/redis.ts:83-94`, v0.31.4), so it changes by
// a deploy, which restarts Redis, and never through `changePassword`.

const redis = remoteDatabase({
  engine: "redis",
  definition: REDIS,
  type: "Dokploy.Redis",
  idField: "redisId",
  resource: Redis,
  provider: RedisProvider(),
  props: { image: "redis:7.4.2-alpine" },
  upgrade: "redis:7.4.7-alpine",
  port: 6379,
  dataPath: "/data",
  identity: {},
  columns: {},
  rotation: ["redis.update", "redis.deploy"],
});

describe("Redis on a remote server, its own rules", () => {
  const argsOf = (appName: string) =>
    redis.fake.services.get(appName)!.inspect.Spec.TaskTemplate.ContainerSpec.Args;

  redis.test.provider(
    "changes the password by a deploy on the server, never through changePassword",
    (stack) =>
      Effect.gen(function* () {
        redis.fresh();
        const db = yield* stack.deploy(redis.declare());
        expect(redis.fake.bodies("redis.create")[0]).not.toHaveProperty("databaseUser");
        const rotated = yield* stack.deploy(
          redis.declare({ password: Redacted.make(NEW_PASSWORD) }),
        );
        expect(redis.fake.count("redis.changePassword")).toBe(0);
        expect(redis.fake.services.get(db.appName)!.serverId).toBe(SERVER);
        expect(argsOf(db.appName).at(-1)).toContain(NEW_PASSWORD);
        expect(rotated.passwordRevision).not.toBe(db.passwordRevision);
        expect(redis.elsewhere()).toEqual([]);
      }),
  );

  // The password reaches the row before the deploy, so a deploy that does
  // not reach the server leaves the row ahead of the running Redis.
  redis.test.provider("deploys the password the row holds once the server is back", (stack) =>
    Effect.gen(function* () {
      const server = redis.fresh();
      const db = yield* stack.deploy(redis.declare());
      redis.once("redis.deploy", (_body, _url, real) => {
        server.up = false;
        return real();
      });
      const rotated = redis.declare({ password: Redacted.make(NEW_PASSWORD) });
      yield* Effect.flip(stack.deploy(rotated).pipe(Dokploy.Retry.none));
      expect(redis.fake.rows.get(db.redisId)!.databasePassword).toBe(NEW_PASSWORD);
      expect(argsOf(db.appName).at(-1)).not.toContain(NEW_PASSWORD);
      server.up = true;
      const count = redis.fake.writes().length;
      yield* stack.deploy(rotated);
      expect(redis.writesSince(count)).toEqual(["redis.deploy"]);
      expect(argsOf(db.appName).at(-1)).toContain(NEW_PASSWORD);
    }),
  );

  redis.test.provider(
    "refuses a service on the server that may lose its snapshot or keep data elsewhere",
    (stack) =>
      Effect.gen(function* () {
        redis.fresh();
        redis.seed("rdx", { appName: "legacy-db-abc123", stopGracePeriodSwarm: 1_000_000_000 });
        const adopting = redis.declare({ redisId: "rdx" }).pipe(adopt(true));
        expect(yield* Effect.flip(stack.deploy(adopting))).toMatchObject({
          _tag: "Dokploy.DatabaseUnsupported",
          field: "stopGracePeriodSwarm",
        });
        redis.fresh();
        redis.seed("rdx", { appName: "legacy-db-abc123" });
        argsOf("legacy-db-abc123")[1] = `redis-server --requirepass ${PASSWORD} --dir /srv`;
        expect(yield* Effect.flip(stack.deploy(adopting))).toMatchObject({
          _tag: "Dokploy.DatabaseDataOutsideVolume",
          field: "args",
        });
        expect(redis.fake.writes()).toEqual([]);
      }),
  );
  // Redis writes its snapshot to the directory it starts in, and Dokploy's
  // deploy starts it in the image's `/data`, so a service that starts
  // elsewhere would lose its snapshot to the next deploy.
  const containerOf = (appName: string) =>
    redis.fake.services.get(appName)!.inspect.Spec.TaskTemplate.ContainerSpec;

  redis.test.provider(
    "adopts no Redis that starts in another directory than its data, writing nothing",
    (stack) =>
      Effect.gen(function* () {
        redis.fresh();
        const row = redis.seed("rdx");
        Object.assign(containerOf(row.appName), { Dir: "/tmp" });
        const adopting = redis.declare({ redisId: "rdx" }).pipe(adopt(true));
        expect(yield* Effect.flip(stack.deploy(adopting))).toMatchObject({
          _tag: "Dokploy.DatabaseDataOutsideVolume",
          field: "workingDir",
        });
        expect(redis.fake.writes()).toEqual([]);
        // The image's own directory is the data's.
        Object.assign(containerOf(row.appName), { Dir: "/data" });
        expect(yield* stack.deploy(adopting)).toMatchObject({ claimed: true, adopted: true });
      }),
  );

  redis.test.provider(
    "changes no password of a Redis that starts in another directory since, writing nothing",
    (stack) =>
      Effect.gen(function* () {
        redis.fresh();
        const db = yield* stack.deploy(redis.declare());
        Object.assign(containerOf(db.appName), { Dir: "/tmp" });
        const count = redis.fake.writes().length;
        const error = yield* Effect.flip(
          timed(stack.deploy(redis.declare({ password: Redacted.make(NEW_PASSWORD) }))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseDataOutsideVolume",
          field: "workingDir",
        });
        expect(redis.writesSince(count)).toEqual([]);
      }),
  );

  redis.test.provider("counts no deploy whose Redis starts in another directory", (stack) =>
    Effect.gen(function* () {
      redis.fresh();
      const db = yield* stack.deploy(redis.declare());
      redis.once("redis.deploy", (_body, _url, real) => {
        const answer = real();
        Object.assign(containerOf(db.appName), { Dir: "/tmp" });
        return answer;
      });
      const error = yield* Effect.flip(
        timed(stack.deploy(redis.declare({ password: Redacted.make(NEW_PASSWORD) }))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseDeployFailed",
        reason: "config-changed",
      });
    }),
  );
});

// Postgres has its own remote tests (`PostgresRemote.test.ts`); the shared
// checks that keep a database on its data run for it here too.
const postgresHarness = remoteHarness({
  engine: "postgres",
  definition: POSTGRES,
  type: "Dokploy.Postgres",
  idField: "postgresId",
  resource: Postgres,
  provider: PostgresProvider(),
  props: { image: "postgres:17.5-alpine", databaseName: "app", databaseUser: "app" },
  upgrade: "postgres:17.6-alpine",
  port: 5432,
  dataPath: "/var/lib/postgresql/data",
  identity: { databaseName: "app", databaseUser: "app" },
  columns: {},
  rotation: ["postgres.changePassword"],
});
dataSafetyTests(postgresHarness);
pendingPasswordTests(postgresHarness);
