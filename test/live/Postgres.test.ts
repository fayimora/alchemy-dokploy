import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import postgres from "postgres";
import * as DatabaseApi from "../../src/api/database.ts";
import { Postgres, type PostgresProps } from "../../src/Postgres.ts";
import { Project } from "../../src/Project.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest();

/** Published on the Dokploy server and tunnelled to this host. */
const PORT = 30081;

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The Postgres `Db` in the default environment of the stack's project. */
const db = (change: Partial<PostgresProps> & Pick<PostgresProps, "password">) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", { name: `${TEST_PREFIX}postgres-project` });
    return yield* Postgres("Db", {
      name: `${TEST_PREFIX}postgres`,
      environmentId: project.defaultEnvironmentId,
      image: "postgres:17.5-alpine",
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

const connect = (secret: Redacted.Redacted<string>) =>
  postgres({
    host: "127.0.0.1",
    port: PORT,
    database: "alchemy_test",
    username: "alchemy_test",
    password: Redacted.value(secret),
    max: 1,
    connect_timeout: 5,
    onnotice: () => {},
  });

/** Run `query` through the published port once. */
const queryOnce = <A>(
  secret: Redacted.Redacted<string>,
  query: (sql: postgres.Sql) => Promise<A>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => connect(secret)),
    (sql) => Effect.tryPromise(() => query(sql)),
    (sql) => Effect.promise(() => sql.end({ timeout: 1 })),
  );

/** Run `query` through the published port, retrying while the database starts. */
const query = <A>(secret: Redacted.Redacted<string>, query: (sql: postgres.Sql) => Promise<A>) =>
  queryOnce(secret, query).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }));

test.provider(
  "creates, queries, rotates the password, upgrades the minor version and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const first = Redacted.make(password());
      const second = Redacted.make(password());
      let created:
        | { readonly postgresId: string; readonly appName: string; readonly serviceId?: string }
        | undefined;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(db({ password: first }));
        created = database;
        expect(database).toMatchObject({ claimed: true, adopted: false, externalPort: PORT });
        const live = yield* DatabaseApi.one("postgres", database.postgresId);
        expect(live.rollbackConfigSwarm).toEqual({ Parallelism: 1, Order: "stop-first" });
        expect(yield* query(first, (sql) => sql`select 1 as one`)).toEqual([{ one: 1 }]);
        yield* query(first, (sql) => sql`create table notes (body text)`);
        yield* query(first, (sql) => sql`insert into notes values ('kept')`);

        yield* stack.deploy(db({ password: second }));
        expect(yield* query(second, (sql) => sql`select body from notes`)).toEqual([
          { body: "kept" },
        ]);
        expect(yield* failure(queryOnce(first, (sql) => sql`select 1`))).toBeDefined();

        const upgraded = yield* stack.deploy(
          db({ password: second, image: "postgres:17.6-alpine" }),
        );
        expect(upgraded.rollout?.image).toBe("postgres:17.6-alpine");
        expect(
          yield* query(second, (sql) => sql`select current_setting('server_version') as version`),
        ).toEqual([{ version: expect.stringMatching(/^17\.6/) }]);
        expect(yield* query(second, (sql) => sql`select body from notes`)).toEqual([
          { body: "kept" },
        ]);

        yield* stack.destroy();
        expect(yield* failure(DatabaseApi.one("postgres", database.postgresId))).toMatchObject({
          _tag: "Dokploy.DatabaseNotFound",
        });
        // Dokploy keeps the data volume, and the files in it.
        const files = yield* DokployDockerVolume.listDockerVolumeFiles({
          volumeName: `${database.appName}-data`,
          path: "/",
        });
        expect(Array.isArray(files) && files.length > 0).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            if (created !== undefined) {
              yield* removeDatabase(
                "postgres",
                created.postgresId,
                created.appName,
                created.serviceId,
              ).pipe(Effect.orDie);
            }
          }),
        ),
      );
    }),
  { timeout: 600_000 },
);

test.provider(
  "keeps the data of Postgres 18 in its volume when the task is replaced",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const secret = Redacted.make(password());
      let created:
        | { readonly postgresId: string; readonly appName: string; readonly serviceId?: string }
        | undefined;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(
          db({ password: secret, image: "postgres:18.1-alpine" }),
        );
        created = database;
        yield* query(secret, (sql) => sql`create table notes (body text)`);
        yield* query(secret, (sql) => sql`insert into notes values ('kept')`);

        // A new image is a new task, with a new container and none of the old one's files.
        const upgraded = yield* stack.deploy(
          db({ password: secret, image: "postgres:18.2-alpine" }),
        );
        expect(upgraded.serviceId).toBe(database.serviceId);
        expect(
          yield* query(secret, (sql) => sql`select current_setting('server_version') as version`),
        ).toEqual([{ version: expect.stringMatching(/^18\.2/) }]);
        expect(yield* query(secret, (sql) => sql`select body from notes`)).toEqual([
          { body: "kept" },
        ]);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            if (created !== undefined) {
              yield* removeDatabase(
                "postgres",
                created.postgresId,
                created.appName,
                created.serviceId,
              ).pipe(Effect.orDie);
            }
          }),
        ),
      );
    }),
  { timeout: 600_000 },
);
