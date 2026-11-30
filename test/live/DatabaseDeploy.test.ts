import { expect } from "@effect/vitest";
import { Duration, Effect, Redacted, Schedule } from "effect";
import postgres from "postgres";
import * as DatabaseApi from "../../src/api/database.ts";
import type { DatabaseRow } from "../../src/api/database.ts";
import type { PublishedPort } from "../../src/api/docker.ts";
import * as ProjectApi from "../../src/api/project.ts";
import {
  databaseReads,
  databaseRollout,
  withDatabaseLock,
} from "../../src/internal/DatabaseDeploy.ts";
import { MARKER_LABEL } from "../../src/internal/WorkloadMarker.ts";
import { apiClients } from "../../src/Providers.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest({ providers: apiClients() });

const ORIGIN = "live-database-deploy-test";
const IMAGE = "postgres:17.5-alpine";
const MISSING_IMAGE = "postgres:alchemy-test-no-such-tag";
const MARKER = `${TEST_PREFIX}database-deploy`;
/** Published on the Dokploy server and tunnelled to this host. */
const PORT = 30080;
const PUBLISHED: PublishedPort = {
  published: PORT,
  target: 5432,
  protocol: "tcp",
  publishMode: "host",
};

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** Make a project with one Postgres, run `body` on it, and delete both and the data volume whatever happens. */
const withPostgres = <A, E, R>(
  body: (database: DatabaseRow, secret: Redacted.Redacted<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}database-deploy`,
    });
    return yield* Effect.gen(function* () {
      const secret = Redacted.make(password());
      const database = yield* DatabaseApi.create("postgres", {
        name: `${TEST_PREFIX}database-deploy`,
        appName: `${TEST_PREFIX}database-deploy`,
        environmentId: environment.environmentId,
        dockerImage: IMAGE,
        password: secret,
        databaseName: "alchemy_test",
        databaseUser: "alchemy_test",
      });
      return yield* body(database, secret).pipe(
        Effect.ensuring(
          removeDatabase("postgres", database.databaseId, database.appName).pipe(Effect.orDie),
        ),
      );
    }).pipe(Effect.ensuring(ProjectApi.remove(project.projectId).pipe(Effect.orDie)));
  });

/** Send `send` once through the waiter, expecting what the row says now, published on {@link PORT}. */
const rollout = <E extends { readonly _tag: string }, R>(
  database: DatabaseRow,
  send: Effect.Effect<void, E, R>,
  options: { readonly neverDeployed: boolean; readonly serviceId?: string },
) =>
  Effect.gen(function* () {
    const live = yield* DatabaseApi.one("postgres", database.databaseId);
    return yield* databaseRollout(databaseReads, {
      engine: "postgres",
      databaseId: database.databaseId,
      appName: database.appName,
      ...options,
      send,
      expected: {
        image: live.dockerImage,
        env: Redacted.make([
          `POSTGRES_DB=${live.databaseName}`,
          `POSTGRES_USER=${live.databaseUser}`,
          `POSTGRES_PASSWORD=${Redacted.value(live.databasePassword)}`,
        ]),
        command: null,
        args: Redacted.make([]),
        ports: [PUBLISHED],
        mount: { source: `${database.appName}-data`, target: live.mounts[0]!.mountPath },
        marker: MARKER,
      },
      timeout: Duration.minutes(4),
      settle: Duration.seconds(5),
    });
  }).pipe(withDatabaseLock(ORIGIN, "postgres", database.databaseId));

/** Run `query` on the database through the published port, retrying while it starts. */
const query = <A>(secret: Redacted.Redacted<string>, query: (sql: postgres.Sql) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      postgres({
        host: "127.0.0.1",
        port: PORT,
        database: "alchemy_test",
        username: "alchemy_test",
        password: Redacted.value(secret),
        max: 1,
        connect_timeout: 5,
        onnotice: () => {},
      }),
    ),
    (sql) => Effect.tryPromise(() => query(sql)),
    (sql) => Effect.promise(() => sql.end({ timeout: 1 })),
  ).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }));

test.provider(
  "verifies a cold and a warm Postgres deploy, and rejects a missing tag on a running one",
  () =>
    withPostgres((database, secret) =>
      Effect.gen(function* () {
        const { databaseId } = database;
        // Dokploy would write a start-first rollback, which the waiter refuses to verify.
        yield* DatabaseApi.update("postgres", databaseId, {
          labelsSwarm: { [MARKER_LABEL]: MARKER },
          rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first" },
        });

        // Opening the port deploys the new database: the first generation, 0.
        const cold = yield* rollout(
          database,
          DatabaseApi.saveExternalPort("postgres", databaseId, PORT),
          { neverDeployed: true },
        );
        expect(cold.forceUpdate).toBe(0);
        yield* query(secret, (sql) => sql`create table notes (body text)`);
        yield* query(secret, (sql) => sql`insert into notes values ('kept')`);

        // Dokploy's 200 can come before Swarm stops the old task.
        const warm = yield* rollout(database, DatabaseApi.deploy("postgres", databaseId), {
          neverDeployed: false,
          serviceId: cold.serviceId,
        });
        expect(warm).toMatchObject({ forceUpdate: 1, serviceId: cold.serviceId });
        expect(warm.taskId).not.toBe(cold.taskId);
        const notes = yield* query(secret, (sql) => sql`select body from notes`);
        expect(notes.map((row) => row.body)).toEqual(["kept"]);

        yield* DatabaseApi.update("postgres", databaseId, { dockerImage: MISSING_IMAGE });
        const error = yield* failure(
          rollout(database, DatabaseApi.deploy("postgres", databaseId), {
            neverDeployed: false,
            serviceId: warm.serviceId,
          }),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DatabaseDeployFailed",
          engine: "postgres",
          reason: "rejected",
        });
        // The old version still serves.
        const after = yield* query(secret, (sql) => sql`select body from notes`);
        expect(after.map((row) => row.body)).toEqual(["kept"]);
      }),
    ),
  { timeout: 600_000 },
);
