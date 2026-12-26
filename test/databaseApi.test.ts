import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, References } from "effect";
import * as DatabaseApi from "../src/api/database.ts";
import type { Engine } from "../src/api/database.ts";
import { isDokployRefusal } from "../src/api/operation.ts";
import { failAgainst, fakeDokploy, fixtureReply, type ApiCall, type Reply } from "./fakeDokploy.ts";
import {
  exported,
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Fixtures are under `probes/fixtures/databases/`. They keep no secret, so
// each test plants made-up canaries where Dokploy sends secrets: the
// password, the root password, the env, the arguments and the nested
// project and environment env.

const CANARY = "alchemy-test-db-canary-7f3a";
const ROOT_CANARY = "alchemy-test-db-root-canary-0b9d";

const fixture = (name: string) => fixtureReply(`databases/${name}`);

const withBody = (reply: Reply, change: (body: any) => void): Reply => {
  const body = structuredClone(reply.body) as any;
  change(body);
  return { ...reply, body };
};

const CREATED: Record<Engine, string> = {
  postgres: "postgres.create.named",
  mysql: "mysql.create.mysql",
  mariadb: "mariadb.create.mariadb",
  mongo: "mongo.create.mongo",
  redis: "redis.create.redis",
};

const DATA_PATHS: Record<Engine, string> = {
  postgres: "/var/lib/postgresql/data",
  mysql: "/var/lib/mysql",
  mariadb: "/var/lib/mysql",
  mongo: "/data/db",
  redis: "/data",
};

/**
 * `one` as Dokploy answers it: the created row with every column the
 * fixtures record by type, its relations, and a secret in every place
 * Dokploy puts one.
 */
const detailReply = (engine: Engine, change: (body: any) => void = () => {}): Reply =>
  withBody(fixture(CREATED[engine]), (body) => {
    Object.assign(body, {
      databasePassword: CANARY,
      ...(engine === "mysql" || engine === "mariadb" ? { databaseRootPassword: ROOT_CANARY } : {}),
      memoryReservation: null,
      memoryLimit: null,
      cpuReservation: null,
      cpuLimit: null,
      healthCheckSwarm: null,
      restartPolicySwarm: null,
      placementSwarm: null,
      updateConfigSwarm: null,
      rollbackConfigSwarm: null,
      modeSwarm: null,
      networkSwarm: null,
      stopGracePeriodSwarm: null,
      endpointSpecSwarm: null,
      shmSize: null,
      logDriverSwarm: null,
      ulimitsSwarm: null,
      createdAt: "2026-11-30T09:00:00.000Z",
      networkIds: [],
      detachDokployNetwork: false,
      environment: {
        environmentId: body.environmentId,
        name: "production",
        env: `ENVIRONMENT_SECRET=${CANARY}`,
        projectId: "CV2oRyrZ7uWnSEkpRU2TO",
        project: {
          projectId: "CV2oRyrZ7uWnSEkpRU2TO",
          organizationId: "Q0rhyolKxNbedLPQkai8I",
          env: `PROJECT_SECRET=${CANARY}`,
        },
      },
      mounts: [
        {
          mountId: "dWQbLbt5ZDMvB7N5uepjG",
          type: "volume",
          hostPath: null,
          volumeName: `${body.appName}-data`,
          content: null,
          mountPath: DATA_PATHS[engine],
          serviceType: engine,
        },
      ],
      server: null,
      backups: [],
    });
    change(body);
  });

const ID: Record<Engine, string> = {
  postgres: "XSizAww1RkDii5qZhvS6b",
  mysql: "7ohxVCq5eezsvn6aYcG2J",
  mariadb: "eY9KEgw10jsRSeiWlHWxN",
  mongo: "B3n68htpt66OYWcI7XGkP",
  redis: "8a-EgEnXIhNBr7SOIGyKX",
};

/** Run `call` against a fake Dokploy, and also return what it sent. */
const sending = <A, E>(routes: Record<string, Reply>, call: ApiCall<A, E>) => {
  const fake = fakeDokploy(routes);
  return Effect.map(Effect.exit(Effect.provide(call, fake.layer)), (exit) => ({
    exit,
    bodies: fake.bodies,
    calls: fake.calls,
  }));
};

describe("one", () => {
  it.effect.each(DatabaseApi.ENGINES)("reads a %s row, every secret into Redacted", (engine) =>
    Effect.gen(function* () {
      const read = yield* Effect.provide(
        DatabaseApi.one(engine, ID[engine]),
        fakeDokploy({
          [`${engine}.one`]: detailReply(engine, (body) => {
            body.env = `APP_SECRET=${CANARY}`;
            body.args = ["--auth", CANARY];
            body.labelsSwarm = { "com.example.team": "db" };
          }),
        }).layer,
      );
      expect(read).toMatchObject({
        databaseId: ID[engine],
        environment: {
          projectId: "CV2oRyrZ7uWnSEkpRU2TO",
          project: { organizationId: "Q0rhyolKxNbedLPQkai8I" },
        },
        replicas: 1,
        externalPort: null,
        labelsSwarm: { "com.example.team": "db" },
        modeSwarm: null,
        hasEndpointSpec: false,
        hasNetworkSwarm: false,
        networkIds: [],
        detachDokployNetwork: false,
        serverId: null,
        mounts: [
          {
            mountId: "dWQbLbt5ZDMvB7N5uepjG",
            type: "volume",
            volumeName: `${read.appName}-data`,
            mountPath: DATA_PATHS[engine],
          },
        ],
      });
      expect(Redacted.value(read.databasePassword)).toBe(CANARY);
      expect(read.env === null ? null : Redacted.value(read.env)).toBe(`APP_SECRET=${CANARY}`);
      expect(read.args === null ? null : Redacted.value(read.args)).toEqual(["--auth", CANARY]);
      if (engine === "mysql" || engine === "mariadb") {
        const root = read.databaseRootPassword;
        expect(root === undefined || root === null ? root : Redacted.value(root)).toBe(ROOT_CANARY);
      }
      expect(JSON.stringify(read)).not.toContain("canary");
      expect(String(read.databasePassword)).not.toContain("canary");
    }),
  );

  it.effect("reads the engine's own columns, and none of another engine's", () =>
    Effect.gen(function* () {
      const read = (engine: Engine) =>
        Effect.provide(
          DatabaseApi.one(engine, ID[engine]),
          fakeDokploy({ [`${engine}.one`]: detailReply(engine) }).layer,
        );
      expect(yield* read("postgres")).toMatchObject({
        databaseName: "alchemy_test_a",
        databaseUser: "alchemy_test_a",
        dockerImage: "postgres:17.5-alpine",
      });
      expect(yield* read("mongo")).toMatchObject({
        databaseUser: "alchemy_test",
        replicaSets: false,
      });
      const redis = yield* read("redis");
      expect(redis).not.toHaveProperty("databaseName");
      expect(redis).not.toHaveProperty("databaseUser");
    }),
  );

  it.effect("reads a fresh row's null env, labels and arguments", () =>
    Effect.gen(function* () {
      const read = yield* Effect.provide(
        DatabaseApi.one("postgres", ID.postgres),
        fakeDokploy({ "postgres.one": detailReply("postgres") }).layer,
      );
      expect(read).toMatchObject({ env: null, labelsSwarm: null, args: null, command: null });
    }),
  );

  it.effect("keeps only the kind and presence of the Swarm overrides", () =>
    Effect.gen(function* () {
      const read = yield* Effect.provide(
        DatabaseApi.one("postgres", ID.postgres),
        fakeDokploy({
          "postgres.one": detailReply("postgres", (body) => {
            body.modeSwarm = { Replicated: { Replicas: 2 } };
            body.endpointSpecSwarm = { Mode: "vip" };
            body.networkSwarm = [{ Target: "net-1" }];
            body.updateConfigSwarm = { Parallelism: 1, Order: "start-first" };
            body.mounts[0].content = CANARY;
            body.mounts[0].hostPath = CANARY;
          }),
        }).layer,
      );
      expect(read).toMatchObject({
        modeSwarm: "replicated",
        hasEndpointSpec: true,
        hasNetworkSwarm: true,
        updateConfigSwarm: { Parallelism: 1, Order: "start-first" },
      });
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );
});

describe("absence", () => {
  it.effect("reads Service not found as DatabaseNotFound on every call", () =>
    Effect.gen(function* () {
      const missing = "alchemy-test-db-missing-id";
      const notFound = (procedure: string) =>
        withBody(fixture("postgres.one.not-found"), (body) => {
          body.data.path = procedure;
        });
      const cases: ReadonlyArray<readonly [string, Reply, ApiCall]> = [
        ["postgres.one", fixture("postgres.one.not-found"), DatabaseApi.one("postgres", missing)],
        [
          "postgres.remove",
          fixture("postgres.remove.not-found"),
          DatabaseApi.remove("postgres", missing),
        ],
        ["mysql.one", fixture("mysql.one.mysql-after-remove"), DatabaseApi.one("mysql", missing)],
        [
          "redis.update",
          notFound("redis.update"),
          DatabaseApi.update("redis", missing, { name: "n" }),
        ],
        ["mongo.deploy", notFound("mongo.deploy"), DatabaseApi.deploy("mongo", missing)],
        [
          "mariadb.saveExternalPort",
          notFound("mariadb.saveExternalPort"),
          DatabaseApi.saveExternalPort("mariadb", missing, 30080),
        ],
        [
          "postgres.changePassword",
          notFound("postgres.changePassword"),
          DatabaseApi.changePassword("postgres", missing, Redacted.make(CANARY)),
        ],
      ];
      for (const [procedure, reply, call] of cases) {
        const error = yield* failAgainst(procedure, reply, call);
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotFound", databaseId: missing });
      }
    }),
  );

  it.effect("reads the finder's own message as DatabaseNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "mysql.one",
        withBody(fixture("mysql.one.mysql-after-remove"), (body) => {
          body.message = "MySql not found";
        }),
        DatabaseApi.one("mysql", "m"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotFound", engine: "mysql" });
    }),
  );
});

describe("create", () => {
  it.effect("sends the password unwrapped and no server, and keeps no secret of the answer", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        {
          "mysql.create": withBody(fixture("mysql.create.mysql"), (body) => {
            body.databasePassword = CANARY;
            body.databaseRootPassword = ROOT_CANARY;
            body.env = `APP_SECRET=${CANARY}`;
          }),
        },
        DatabaseApi.create("mysql", {
          name: "alchemy-test-db-mysql",
          appName: "alchemy-test-db-mysql",
          environmentId: "q4PFHjO-MSNDVr6pciolx",
          dockerImage: "mysql:8.4.6",
          password: Redacted.make(CANARY),
          databaseName: "alchemy_test",
          databaseUser: "alchemy_test",
          rootPassword: Redacted.make(ROOT_CANARY),
        }),
      );
      expect(exit).toMatchObject({
        _tag: "Success",
        value: {
          databaseId: "7ohxVCq5eezsvn6aYcG2J",
          appName: "alchemy-test-db-mysql-5aiux9",
          name: "alchemy-test-db-mysql",
          description: "database probe",
          environmentId: "q4PFHjO-MSNDVr6pciolx",
        },
      });
      expect(JSON.stringify(exit)).not.toContain("canary");
      expect(bodies["mysql.create"]).toEqual([
        {
          name: "alchemy-test-db-mysql",
          appName: "alchemy-test-db-mysql",
          environmentId: "q4PFHjO-MSNDVr6pciolx",
          dockerImage: "mysql:8.4.6",
          databasePassword: CANARY,
          databaseName: "alchemy_test",
          databaseUser: "alchemy_test",
          databaseRootPassword: ROOT_CANARY,
        },
      ]);
    }),
  );

  it.effect.each(DatabaseApi.ENGINES)("decodes the %s create answer", (engine) =>
    Effect.gen(function* () {
      const credentials = {
        postgres: { databaseName: "a", databaseUser: "a" },
        mysql: { databaseName: "a", databaseUser: "a", rootPassword: Redacted.make(ROOT_CANARY) },
        mariadb: { databaseName: "a", databaseUser: "a", rootPassword: Redacted.make(ROOT_CANARY) },
        mongo: { databaseUser: "a" },
        redis: {},
      }[engine];
      const { exit, calls } = yield* sending(
        { [`${engine}.create`]: fixture(CREATED[engine]) },
        DatabaseApi.create(engine, {
          name: "n",
          appName: "n",
          environmentId: "e",
          dockerImage: "i",
          password: Redacted.make(CANARY),
          ...credentials,
        } as DatabaseApi.CreateInput & DatabaseApi.Credentials[typeof engine]),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: { databaseId: ID[engine] } });
      expect(calls[`${engine}.create`]).toBe(1);
    }),
  );

  it.effect("reads a missing environment as EnvironmentNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "redis.create",
        {
          status: 404,
          body: {
            message: "Environment not found",
            code: "NOT_FOUND",
            data: { code: "NOT_FOUND", httpStatus: 404, path: "redis.create" },
          },
        },
        DatabaseApi.create("redis", {
          name: "n",
          appName: "n",
          environmentId: "e",
          dockerImage: "redis:7.4.6",
          password: Redacted.make(CANARY),
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.EnvironmentNotFound", environmentId: "e" });
    }),
  );
});

describe("update", () => {
  it.effect("sends only the given columns, env and password unwrapped", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        { "redis.update": fixture("postgres.update.labels") },
        DatabaseApi.update("redis", "r1", {
          dockerImage: "redis:7.4.6-alpine",
          labelsSwarm: { "run.alchemy.owner": "x" },
          env: Redacted.make("A=1"),
          password: Redacted.make(CANARY),
        }),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: true });
      expect(bodies["redis.update"]).toEqual([
        {
          redisId: "r1",
          dockerImage: "redis:7.4.6-alpine",
          labelsSwarm: { "run.alchemy.owner": "x" },
          env: "A=1",
          databasePassword: CANARY,
        },
      ]);
      const cleared = yield* sending(
        { "postgres.update": fixture("postgres.update.labels") },
        DatabaseApi.update("postgres", "p1", {
          description: null,
          env: null,
          labelsSwarm: null,
          rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
        }),
      );
      expect(cleared.bodies["postgres.update"]).toEqual([
        {
          postgresId: "p1",
          description: null,
          env: null,
          labelsSwarm: null,
          rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
        },
      ]);
    }),
  );
});

describe("deploy", () => {
  it.effect("sends once and keeps nothing of the answer", () =>
    Effect.gen(function* () {
      const { exit, calls } = yield* sending(
        {
          "postgres.deploy": withBody(fixture("postgres.deploy.cold"), (body) => {
            body.databasePassword = CANARY;
          }),
        },
        DatabaseApi.deploy("postgres", ID.postgres),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: undefined });
      expect(calls["postgres.deploy"]).toBe(1);
      const busy = yield* sending(
        { "postgres.deploy": { status: 503, body: { message: "busy" } } },
        DatabaseApi.deploy("postgres", ID.postgres),
      );
      expect(busy.exit).toMatchObject({ _tag: "Failure" });
      expect(busy.calls["postgres.deploy"]).toBe(1);
    }),
  );

  it.effect("reads a failed pull as that step, keeping none of Docker's text", () =>
    Effect.gen(function* () {
      for (const [engine, name] of [
        ["postgres", "postgres.deploy.bad-image"],
        ["mariadb", "mariadb.deploy.mariadb-default-image"],
        ["mongo", "mongo.deploy.mongo-default-image"],
      ] as const) {
        const error = yield* failAgainst(
          `${engine}.deploy`,
          fixture(name),
          DatabaseApi.deploy(engine, "d"),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDeployStepFailed", step: "pull" });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/manifest|:6|:15/);
      }
    }),
  );

  // On a remote server the pull is `docker pull` over SSH, whose non-zero
  // exit Dokploy reports as its ExecError (`services/postgres.ts:160-169,185`,
  // `utils/process/execAsync.ts:204-221`, v0.31.4).
  it.effect.each(DatabaseApi.ENGINES)(
    "reads a failed %s pull on a remote server as that step",
    (engine) =>
      Effect.gen(function* () {
        const reply = withBody(fixture("postgres.deploy.bad-image"), (body) => {
          body.message = `Error on deploy ${engine}ExecError: Remote command failed with exit code 1`;
          body.data.path = `${engine}.deploy`;
        });
        const error = yield* failAgainst(
          `${engine}.deploy`,
          reply,
          DatabaseApi.deploy(engine, "d"),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DatabaseDeployStepFailed", step: "pull" });
        // An SSH connection that failed is not a pull that failed.
        const unreached = withBody(reply, (body) => {
          body.message = `Error on deploy ${engine}ExecError: SSH connection error: ${CANARY}`;
        });
        const other = yield* failAgainst(
          `${engine}.deploy`,
          unreached,
          DatabaseApi.deploy(engine, "d"),
        );
        expect(other).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          reason: "InternalServerError",
        });
      }),
  );

  it.effect("reads the convergence wait running out as that step", () =>
    Effect.gen(function* () {
      const reply = withBody(fixture("postgres.deploy.bad-image"), (body) => {
        body.message = `Error on deploy redisError: Service alchemy-test-r-abc123 did not converge within 45000ms: 0/1 tasks running (last state: ${CANARY})`;
        body.data.path = "redis.deploy";
      });
      const error = yield* failAgainst("redis.deploy", reply, DatabaseApi.deploy("redis", "r"));
      expect(error).toMatchObject({ step: "convergence", engine: "redis", databaseId: "r" });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("canary");
    }),
  );

  it.effect("reads any other server error as a failure with none of its text", () =>
    Effect.gen(function* () {
      for (const message of [
        `Error on deploy postgresError: (HTTP code 500) server error - ${CANARY}`,
        `Failed query: update "postgres" set "databasePassword" = $1 params: ${CANARY}`,
        `Error on deploy mysqlError: Error response from daemon: ${CANARY}`,
      ]) {
        const reply = withBody(fixture("postgres.deploy.bad-image"), (body) => {
          body.message = message;
        });
        const error = yield* failAgainst(
          "postgres.deploy",
          reply,
          DatabaseApi.deploy("postgres", "p"),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          reason: "InternalServerError",
        });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("canary");
      }
    }),
  );
});

describe("saveExternalPort", () => {
  it.effect("opens and closes the port, and keeps nothing of the answer", () =>
    Effect.gen(function* () {
      const answer = withBody(fixture("postgres.saveExternalPort.open"), (body) => {
        body.databasePassword = CANARY;
      });
      const open = yield* sending(
        { "postgres.saveExternalPort": answer },
        DatabaseApi.saveExternalPort("postgres", ID.postgres, 30080),
      );
      const closed = yield* sending(
        { "postgres.saveExternalPort": answer },
        DatabaseApi.saveExternalPort("postgres", ID.postgres, null),
      );
      expect(open.exit).toMatchObject({ _tag: "Success", value: undefined });
      expect(open.bodies["postgres.saveExternalPort"]).toEqual([
        { postgresId: ID.postgres, externalPort: 30080 },
      ]);
      expect(closed.bodies["postgres.saveExternalPort"]).toEqual([
        { postgresId: ID.postgres, externalPort: null },
      ]);
    }),
  );

  it.effect("reads a port in use as DatabaseExternalPortInUse, without the container", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "postgres.saveExternalPort",
        fixture("postgres.saveExternalPort.conflict"),
        DatabaseApi.saveExternalPort("postgres", "W3-wzd3rwhMMaym4paufB", 30080),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseExternalPortInUse",
        engine: "postgres",
        databaseId: "W3-wzd3rwhMMaym4paufB",
        port: 30080,
      });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("w1theu");
    }),
  );
});

describe("changePassword", () => {
  it.effect("changes the user's password, sending it unwrapped", () =>
    Effect.gen(function* () {
      const postgres = yield* sending(
        { "postgres.changePassword": fixture("postgres.changePassword.running") },
        DatabaseApi.changePassword("postgres", ID.postgres, Redacted.make(CANARY)),
      );
      expect(postgres.exit).toMatchObject({ _tag: "Success", value: true });
      expect(postgres.bodies["postgres.changePassword"]).toEqual([
        { postgresId: ID.postgres, password: CANARY },
      ]);
      for (const engine of ["mysql", "mariadb"] as const) {
        const { bodies } = yield* sending(
          { [`${engine}.changePassword`]: fixture("postgres.changePassword.running") },
          DatabaseApi.changePassword(engine, "m1", Redacted.make(CANARY)),
        );
        expect(bodies[`${engine}.changePassword`]).toEqual([
          { [`${engine}Id`]: "m1", password: CANARY, type: "user" },
        ]);
      }
    }),
  );

  it.effect("reads a failed command as DatabasePasswordChangeFailed, without its output", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "postgres.changePassword",
        fixture("postgres.changePassword.unknown-user"),
        DatabaseApi.changePassword("postgres", ID.postgres, Redacted.make(CANARY)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabasePasswordChangeFailed" });
      expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/alchemy_test_b|psql/);
    }),
  );

  it.effect("tells a Mongo password change failure apart from a reason to retry", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "mongo.changePassword",
        fixture("postgres.changePassword.unknown-user"),
        DatabaseApi.changePassword("mongo", "mo1", Redacted.make(CANARY)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabasePasswordChangeFailed" });
      expect(error.message).toContain("logs in with the password Dokploy holds");
      expect(error.message).not.toContain(CANARY);
      expect(
        new DatabaseApi.DatabasePasswordChangeFailed({ engine: "postgres", databaseId: "pg1" })
          .message,
      ).not.toContain("logs in");
    }),
  );

  it.effect("reads no running container as DatabaseNotRunning", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "mongo.changePassword",
        {
          status: 400,
          body: {
            message: "No running container found for alchemy-test-db-mongo-lkj4we",
            code: "BAD_REQUEST",
            data: { code: "BAD_REQUEST", httpStatus: 400, path: "mongo.changePassword" },
          },
        },
        DatabaseApi.changePassword("mongo", ID.mongo, Redacted.make(CANARY)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotRunning", engine: "mongo" });
    }),
  );
});

describe("remove", () => {
  it.effect("removes once and keeps the id and app name only", () =>
    Effect.gen(function* () {
      const { exit, calls } = yield* sending(
        {
          "postgres.remove": withBody(fixture("postgres.remove.remove"), (body) => {
            body.databasePassword = CANARY;
          }),
        },
        DatabaseApi.remove("postgres", ID.postgres),
      );
      expect(exit).toMatchObject({
        _tag: "Success",
        value: { databaseId: ID.postgres, appName: "alchemy-test-db-pg-w1theu" },
      });
      expect(JSON.stringify(exit)).not.toContain("canary");
      expect(calls["postgres.remove"]).toBe(1);
    }),
  );
});

describe("inEnvironment", () => {
  it.effect("lists one engine's databases of an environment with their appName", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "environment.one": withBody(fixtureReply("environment.one"), (body) => {
          body.environmentId = "nHT0ZA294H-O0lJe3sHN3";
        }),
        "project.one": withBody(fixtureReply("deploy/project.one.with-application"), (body) => {
          body.environments[0].postgres = [
            {
              postgresId: ID.postgres,
              name: "alchemy-test-db-pg",
              appName: "alchemy-test-db-pg-w1theu",
              databasePassword: CANARY,
            },
          ];
          body.environments[0].redis = [];
        }),
      });
      const postgres = yield* DatabaseApi.inEnvironment("nHT0ZA294H-O0lJe3sHN3", "postgres").pipe(
        Effect.provide(fake.layer),
      );
      const redis = yield* DatabaseApi.inEnvironment("nHT0ZA294H-O0lJe3sHN3", "redis").pipe(
        Effect.provide(fake.layer),
      );
      expect(postgres).toEqual([
        {
          databaseId: ID.postgres,
          name: "alchemy-test-db-pg",
          appName: "alchemy-test-db-pg-w1theu",
        },
      ]);
      expect(redis).toEqual([]);
    }),
  );
});

describe("secrets in logs and spans", () => {
  it.effect("neither logs nor traces a password, env or argument, with debug logging on", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const failure = withBody(fixture("postgres.deploy.bad-image"), (body) => {
        body.message = `Failed query: insert into "redis" params: ${CANARY}`;
        body.data.path = "redis.create";
      });
      const debug = Layer.mergeAll(
        fakeDokploy({
          "redis.one": detailReply("redis", (body) => {
            body.env = `APP_SECRET=${CANARY}`;
            body.args = ["-c", `redis-server --requirepass ${CANARY}`];
          }),
          "redis.create": failure,
          "redis.update": fixture("postgres.update.labels"),
        }).layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const traced = recordingTracer();
      const run = <A, E>(call: ApiCall<A, E>) =>
        Effect.exit(call.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)));

      const read = yield* run(DatabaseApi.one("redis", ID.redis));
      const created = yield* run(
        DatabaseApi.create("redis", {
          name: "n",
          appName: "n",
          environmentId: "e",
          dockerImage: "redis:7.4.6",
          password: Redacted.make(CANARY),
        }),
      );
      const updated = yield* run(
        DatabaseApi.update("redis", ID.redis, { password: Redacted.make(CANARY) }),
      );
      expect(read._tag).toBe("Success");
      expect(created).toMatchObject({ _tag: "Failure" });
      expect(updated).toMatchObject({ _tag: "Success" });
      expect(JSON.stringify([read, created, updated])).not.toContain("canary");
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exported(span).includes(CANARY))).toBe(false);
      expect(traced.spans.map((span) => span.name)).toEqual(
        expect.arrayContaining([
          "Dokploy.redis.one",
          "Dokploy.redis.create",
          "Dokploy.redis.update",
        ]),
      );
    }),
  );

  // A span keeps the value it ended with, and an exporter may send it, so
  // every answer that holds a password is narrowed inside its span.
  it.effect.each(DatabaseApi.ENGINES)(
    "ends no %s deploy, port change or service inspection span with a credential",
    (engine) =>
      Effect.gen(function* () {
        const DockerApi = yield* Effect.promise(() => import("../src/api/docker.ts"));
        const traced = recordingTracer();
        const row = detailReply(engine, (body) => {
          body.serverId = "srv-1";
          body.env = `APP_SECRET=${CANARY}`;
        });
        const inspection = withBody(fixture(`docker.getConfig.${engine}`), (body) => {
          const container = body.Spec.TaskTemplate.ContainerSpec;
          container.Env = [`MYSQL_ROOT_PASSWORD=${ROOT_CANARY}`, `APP_SECRET=${CANARY}`];
          container.Args = ["-c", `redis-server --requirepass ${CANARY}`];
        });
        const client = fakeDokploy({
          [`${engine}.deploy`]: row,
          [`${engine}.saveExternalPort`]: row,
          "docker.getConfig": inspection,
        }).layer;
        yield* Effect.gen(function* () {
          yield* DatabaseApi.deploy(engine, ID[engine]);
          yield* DatabaseApi.saveExternalPort(engine, ID[engine], 33082);
          yield* DockerApi.taskSpec("task-id", DockerApi.onServer("srv-1", "node-1"));
        }).pipe(Effect.withTracer(traced.tracer), Effect.provide(client));
        const names = [`${engine}.deploy`, `${engine}.saveExternalPort`, "docker.getConfig"];
        expect(traced.spans.map((span) => span.name)).toEqual(
          expect.arrayContaining(names.map((name) => `Dokploy.${name}`)),
        );
        for (const span of traced.spans) {
          expect(span.status._tag).toBe("Ended");
          const sent = exportedWithValue(span);
          expect(sent).not.toContain(CANARY);
          expect(sent).not.toContain(ROOT_CANARY);
        }
      }),
  );
});

describe("denials", () => {
  const sends = (engine: Engine): ReadonlyArray<readonly [string, ApiCall]> => [
    [`${engine}.deploy`, DatabaseApi.deploy(engine, "d")],
    [`${engine}.saveExternalPort`, DatabaseApi.saveExternalPort(engine, "d", 33082)],
    ...(engine === "redis"
      ? []
      : [
          [
            `${engine}.changePassword`,
            DatabaseApi.changePassword(engine, "d", Redacted.make(CANARY)),
          ] as const,
        ]),
  ];
  const trpc = (status: 401 | 403, path: string): Reply => {
    const code = status === 401 ? "UNAUTHORIZED" : "FORBIDDEN";
    return {
      status,
      body: { message: "Permission denied", code, data: { code, httpStatus: status, path } },
    };
  };

  it.effect.each(DatabaseApi.ENGINES)(
    "reads Dokploy's own 401 or 403 of a %s deploy, port or password change as its denial",
    (engine) =>
      Effect.gen(function* () {
        for (const [procedure, call] of sends(engine)) {
          for (const [status, reason] of [
            [401, "Unauthorized"],
            [403, "Forbidden"],
          ] as const) {
            const error = yield* failAgainst(procedure, trpc(status, procedure), call);
            expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason });
          }
        }
      }),
  );

  // A gateway in front of Dokploy may answer with its own page while the
  // request runs on.
  it.effect.each(DatabaseApi.ENGINES)(
    "reads any other 401 or 403 of a %s deploy, port or password change as an answer that never arrived",
    (engine) =>
      Effect.gen(function* () {
        for (const [procedure, call] of sends(engine)) {
          for (const reply of [
            { status: 403, body: "<html>Gateway error</html>" },
            { status: 401, body: "<html>Unauthorized</html>" },
            { status: 403, body: "{", contentType: "application/json" },
            { status: 403, body: "", contentType: "application/json" },
            { status: 403, body: { message: "Forbidden", code: "FORBIDDEN" } },
            trpc(403, "project.all"),
            { ...trpc(401, procedure), status: 403 },
          ] satisfies ReadonlyArray<Reply>) {
            const error = yield* failAgainst(procedure, reply, call);
            expect(error).toMatchObject({
              _tag: "Dokploy.RequestFailed",
              reason: "HttpClientError",
            });
          }
        }
      }),
  );
});

describe("secrets in Docker inspection spans", () => {
  // A health check that logs in carries the password on its command line,
  // which no decoding can tell from any other word of it.
  it.effect.each(DatabaseApi.ENGINES)(
    "ends no %s service inspection span with an authenticated health check",
    (engine) =>
      Effect.gen(function* () {
        const DockerApi = yield* Effect.promise(() => import("../src/api/docker.ts"));
        const traced = recordingTracer();
        const inspection = withBody(fixture(`docker.getConfig.${engine}`), (body) => {
          body.Spec.Name = "db-name";
          const container = body.Spec.TaskTemplate.ContainerSpec;
          container.Labels = { [DockerApi.OWNER_LABEL]: "db-id" };
          container.Healthcheck = { Test: ["CMD", "ping", `--password=${CANARY}`] };
        });
        const resolved = yield* DockerApi.resolveService(
          { applicationId: "db-id", appName: "db-name", workload: engine, neverDeployed: false },
          DockerApi.onServer("srv-1", "node-1"),
        ).pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(fakeDokploy({ "docker.getConfig": inspection }).layer),
        );
        // The caller still reads the whole service.
        expect(resolved._tag === "Found" && resolved.service.settings.healthCheck).toEqual({
          Test: ["CMD", "ping", `--password=${CANARY}`],
        });
        const ended = traced.spans.filter((span) => span.name === "Dokploy.docker.getConfig");
        expect(ended).toHaveLength(1);
        expect(ended[0]!.status._tag).toBe("Ended");
        expect(exportedWithValue(ended[0]!)).not.toContain(CANARY);
      }),
  );
});

describe("recorded refusals", () => {
  it.effect.each([
    "postgres.one.not-found",
    "postgres.remove.not-found",
    "mysql.one.mysql-after-remove",
  ])("reads the recorded refusal %s as Dokploy's", (name) =>
    Effect.sync(() => {
      const reply = fixture(name);
      const operation = name.split(".").slice(0, 2).join(".");
      expect(isDokployRefusal(reply.status, operation, JSON.stringify(reply.body))).toBe(true);
    }),
  );
});
