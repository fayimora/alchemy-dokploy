import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import postgres from "postgres";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { Postgres, Project, type PostgresProps } from "../../../src/index.ts";
import { clientErrorField, failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { guardRemote, withLedger } from "./fixtures.ts";

// Dokploy.Postgres on the remote test server. The port it publishes there
// answers at 127.0.0.1:33082, through the remote tunnel.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 600_000 };

/** Published on the remote server and tunnelled to this host. */
const PORT = 33082;

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The Postgres `Db` on `serverId`, in the default environment of the stack's project. */
const db = (serverId: string, change: Partial<PostgresProps> & Pick<PostgresProps, "password">) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteDbProject", { name: `${TEST_PREFIX}remote-postgres` });
    return yield* Postgres("Db", {
      name: `${TEST_PREFIX}remote-postgres`,
      environmentId: project.defaultEnvironmentId,
      serverId,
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
  queryOnce(secret, query).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }));

/** The service of the database on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  database: { readonly postgresId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService(
      {
        applicationId: database.postgresId,
        appName: database.appName,
        workload: "postgres",
        neverDeployed: false,
      },
      placement,
    ),
    (resolution) => resolution._tag,
  );

test.provider(
  "runs Postgres on the server: keeps a row across a redeploy, rotates the password, publishes its port there, refuses a move and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-postgres",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const first = Redacted.make(password());
          const second = Redacted.make(password());
          const database = yield* stack.deploy(db(remote.serverId, { password: first }));
          expect(database).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            externalPort: PORT,
            claimed: true,
            adopted: false,
          });
          // The service runs on the server's Swarm, not the panel's.
          expect(yield* resolved(placement, database)).toBe("Found");
          expect(yield* resolved(DockerApi.LOCAL, database)).toBe("Absent");

          // The published port is the server's.
          yield* query(first, (sql) => sql`create table notes (body text)`);
          yield* query(first, (sql) => sql`insert into notes values ('kept')`);

          // A new image is a new task on the same volume.
          const upgraded = yield* stack.deploy(
            db(remote.serverId, { password: first, image: "postgres:17.6-alpine" }),
          );
          expect(upgraded).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
          expect(upgraded.rollout?.image).toBe("postgres:17.6-alpine");
          expect(
            yield* query(first, (sql) => sql`select current_setting('server_version') as version`),
          ).toEqual([{ version: expect.stringMatching(/^17\.6/) }]);
          expect(yield* query(first, (sql) => sql`select body from notes`)).toEqual([
            { body: "kept" },
          ]);

          // The password changes inside the database on the server.
          const rotated = (change: Partial<PostgresProps> = {}) =>
            db(remote.serverId, { password: second, image: "postgres:17.6-alpine", ...change });
          yield* stack.deploy(rotated());
          expect(yield* query(second, (sql) => sql`select body from notes`)).toEqual([
            { body: "kept" },
          ]);
          // The database itself refuses the old password (SQLSTATE 28P01,
          // invalid_password), and the new one connects again.
          expect(
            yield* clientErrorField(
              queryOnce(first, (sql) => sql`select 1`),
              "code",
            ),
          ).toBe("28P01");
          expect(yield* queryOnce(second, (sql) => sql`select 1 as one`)).toEqual([{ one: 1 }]);

          // A second deploy sends nothing, and a changed serverId fails the plan.
          expect((yield* stack.plan(rotated())).resources.Db?.action).toBe("noop");
          expect(
            yield* failure(stack.plan(rotated({ serverId: "alchemy-test-other-server" }))),
          ).toMatchObject({ _tag: "Dokploy.DatabaseReplacementRefused", reason: "server" });

          // Destroy proves the service gone from the server and keeps the
          // volume there, with its files. The ledger's cleanup removes it.
          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one("postgres", database.postgresId))).toMatchObject({
            _tag: "Dokploy.DatabaseNotFound",
          });
          expect(yield* resolved(placement, database)).toBe("Absent");
          const files = yield* DokployDockerVolume.listDockerVolumeFiles({
            volumeName: `${database.appName}-data`,
            path: "/",
            serverId: remote.serverId,
          });
          expect(Array.isArray(files) && files.length > 0).toBe(true);
        }),
      );
    }),
  LIVE_TIMEOUT,
);
