import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import postgres from "postgres";
import * as DatabaseApi from "../../src/api/database.ts";
import { getDokployVersion } from "../../src/api/settings.ts";
import { isSince } from "../../src/internal/Release.ts";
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

/**
 * A pgvector, PostGIS or TimescaleDB image on Postgres 18: `store` creates
 * the extension and stores rows, `check` reads them back, before and after
 * a deploy of `change` replaces the container. A release before v0.31.13
 * must refuse the create.
 */
const keepsExtensionData = (
  image: string,
  change: Partial<PostgresProps>,
  store: (sql: postgres.Sql) => Promise<unknown>,
  check: (sql: postgres.Sql) => Promise<void>,
) =>
  test.provider(
    `keeps the data of ${image.split("@")[0]} when the task is replaced`,
    (stack) =>
      Effect.gen(function* () {
        yield* guardResolvedCredentials;
        const secret = Redacted.make(password());
        let created:
          | { readonly postgresId: string; readonly appName: string; readonly serviceId?: string }
          | undefined;
        yield* Effect.gen(function* () {
          if (!isSince(yield* getDokployVersion(), "v0.31.13")) {
            const error = yield* failure(stack.deploy(db({ password: secret, image })));
            expect(error).toMatchObject({
              _tag: "Dokploy.DokployReleaseRequired",
              required: "v0.31.13",
            });
            return;
          }
          const database = yield* stack.deploy(db({ password: secret, image }));
          created = database;
          expect(database.rollout?.image).toBe(image);
          const live = yield* DatabaseApi.one("postgres", database.postgresId);
          expect(live.dockerImage).toBe(image);
          expect(live.mounts).toMatchObject([{ mountPath: "/var/lib/postgresql/18/docker" }]);
          yield* query(secret, (sql) => sql`select 1`);
          yield* queryOnce(secret, store);
          yield* queryOnce(secret, check);
          const started = (sql: postgres.Sql) => sql`select pg_postmaster_start_time()::text as at`;
          const [before] = yield* queryOnce(secret, started);

          const replaced = yield* stack.deploy(db({ password: secret, image, ...change }));
          expect(replaced.serviceId).toBe(database.serviceId);
          expect(replaced.rollout?.image).toBe(change.image ?? image);
          yield* query(secret, check);
          const [after] = yield* queryOnce(secret, started);
          expect(after!.at).not.toBe(before!.at);

          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one("postgres", database.postgresId))).toMatchObject({
            _tag: "Dokploy.DatabaseNotFound",
          });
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

const PGVECTOR = "pgvector/pgvector:0.8.7-pg18";

keepsExtensionData(
  `${PGVECTOR}@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11`,
  // Without the digest the tag names the same version, in a new task.
  { image: PGVECTOR },
  async (sql) => {
    await sql`create extension if not exists vector`;
    await sql`create table items (name text, embedding vector(3))`;
    await sql`insert into items values ('near', '[1,1,1]'), ('middle', '[3,3,3]'), ('far', '[9,9,9]')`;
  },
  async (sql) => {
    const rows = await sql`select name from items order by embedding <-> '[1,1,2]' limit 2`;
    expect([...rows]).toEqual([{ name: "near" }, { name: "middle" }]);
  },
);

keepsExtensionData(
  "postgis/postgis:18-3.6",
  { env: { TZ: "UTC" } },
  async (sql) => {
    await sql`create extension if not exists postgis`;
    await sql`create table places (name text, spot geometry(Point, 4326))`;
    await sql`insert into places values ('kept', ST_SetSRID(ST_MakePoint(3.5, 6.5), 4326))`;
  },
  async (sql) => {
    const rows = await sql`select name, ST_AsText(spot) as spot from places`;
    expect([...rows]).toEqual([{ name: "kept", spot: "POINT(3.5 6.5)" }]);
  },
);

keepsExtensionData(
  "timescale/timescaledb:2.32.3-pg18",
  { env: { TZ: "UTC" } },
  async (sql) => {
    await sql`create extension if not exists timescaledb`;
    await sql`create table readings (at timestamptz not null, value int)`;
    await sql`select create_hypertable('readings', 'at')`;
    await sql`insert into readings values ('2026-01-02T03:04:05Z', 7)`;
  },
  async (sql) => {
    const rows = await sql`select value from readings`;
    expect([...rows]).toEqual([{ value: 7 }]);
    const tables =
      await sql`select hypertable_name as name from timescaledb_information.hypertables`;
    expect([...tables]).toEqual([{ name: "readings" }]);
  },
);
