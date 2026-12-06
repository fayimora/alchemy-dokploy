import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import mysql from "mysql2/promise";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { MariaDB, Project, type MariaDBProps } from "../../../src/index.ts";
import { clientErrorField, failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { expectNewTask, guardRemote, runningTask, withLedger } from "./fixtures.ts";

// Dokploy.MariaDB on the remote test server. The port it publishes there
// answers at 127.0.0.1:33082, through the remote tunnel. The remote suite
// runs its files one at a time, so this file and the other database files
// take turns on that port.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 600_000 };

/** Published on the remote server and tunnelled to this host. */
const PORT = 33082;

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The MariaDB `Db` on `serverId`, in the default environment of the stack's project. */
const db = (
  serverId: string,
  change: Partial<MariaDBProps> & Pick<MariaDBProps, "password" | "rootPassword">,
) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteDbProject", { name: `${TEST_PREFIX}remote-mariadb` });
    return yield* MariaDB("Db", {
      name: `${TEST_PREFIX}remote-mariadb`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      image: "mariadb:11.4.14",
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

/** Run `sql` through the published port once, as `user`. */
const queryOnce = (user: string, secret: Redacted.Redacted<string>, sql: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      mysql.createConnection({
        host: "127.0.0.1",
        port: PORT,
        user,
        password: Redacted.value(secret),
        database: "alchemy_test",
        connectTimeout: 5000,
      }),
    ),
    (connection) => Effect.tryPromise(() => connection.query(sql).then(([rows]) => rows)),
    (connection) => Effect.promise(() => connection.end().catch(() => undefined)),
  );

/** Run `sql` as the user, retrying while MariaDB starts, which can take a while. */
const query = (secret: Redacted.Redacted<string>, sql: string, user = "alchemy_test") =>
  queryOnce(user, secret, sql).pipe(
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 90 }),
  );

/** The service of the database on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  database: { readonly mariadbId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService(
      {
        applicationId: database.mariadbId,
        appName: database.appName,
        workload: "mariadb",
        neverDeployed: false,
      },
      placement,
    ),
    (resolution) => resolution._tag,
  );

test.provider(
  "runs MariaDB on the server: keeps a row across a redeploy for root and the user, rotates the user's password, refuses a move and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-mariadb",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const rootPassword = Redacted.make(password());
          const first = Redacted.make(password());
          const second = Redacted.make(password());
          const database = yield* stack.deploy(
            db(remote.serverId, { password: first, rootPassword }),
          );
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
          yield* query(first, "create table notes (body text)");
          yield* query(first, "insert into notes values ('kept')");

          // A new env is a new task of the same service on the same
          // volume: the data is read through a task the deploy made.
          const service = {
            applicationId: database.mariadbId,
            appName: database.appName,
            workload: "mariadb" as const,
          };
          const { task: before } = yield* runningTask(service, placement);
          const redeployed = yield* stack.deploy(
            db(remote.serverId, { password: first, rootPassword, env: { TZ: "UTC" } }),
          );
          expect(redeployed.serviceId).toBe(database.serviceId);
          expect(redeployed.envRevision).not.toBe(database.envRevision);
          yield* expectNewTask(service, placement, before);
          expect(yield* query(first, "select body from notes")).toEqual([{ body: "kept" }]);
          expect(yield* query(rootPassword, "select body from notes", "root")).toEqual([
            { body: "kept" },
          ]);

          // The user's password changes inside the database on the server;
          // root's stays.
          const rotated = (change: Partial<MariaDBProps> = {}) =>
            db(remote.serverId, { password: second, rootPassword, env: { TZ: "UTC" }, ...change });
          yield* stack.deploy(rotated());
          expect(yield* query(second, "select body from notes")).toEqual([{ body: "kept" }]);
          expect(
            yield* clientErrorField(queryOnce("alchemy_test", first, "select 1"), "code"),
          ).toBe("ER_ACCESS_DENIED_ERROR");
          expect(yield* queryOnce("root", rootPassword, "select 1 as one")).toEqual([{ one: 1 }]);

          // A second deploy sends nothing, and a changed serverId fails the plan.
          expect((yield* stack.plan(rotated())).resources.Db?.action).toBe("noop");
          expect(
            yield* failure(stack.plan(rotated({ serverId: "alchemy-test-other-server" }))),
          ).toMatchObject({ _tag: "Dokploy.DatabaseReplacementRefused", reason: "server" });

          // Destroy proves the service gone from the server and keeps the
          // volume there, with its files. The ledger's cleanup removes it.
          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one("mariadb", database.mariadbId))).toMatchObject({
            _tag: "Dokploy.DatabaseNotFound",
          });
          expect(yield* resolved(placement, database)).toBe("Absent");
          const files = yield* Dokploy.dockerVolume.listDockerVolumeFiles({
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
