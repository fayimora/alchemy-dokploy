import { randomBytes } from "node:crypto";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import mysql from "mysql2/promise";
import * as DatabaseApi from "../../src/api/database.ts";
import {
  MariaDB,
  MySQL,
  Project,
  type MariaDBAttributes,
  type MySQLAttributes,
  type MySQLProps,
} from "../../src/index.ts";
import {
  clientErrorField,
  failure,
  guardResolvedCredentials,
  liveTest,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";

const engines = {
  mysql: { image: "mysql:8.4.13", port: 30080, version: /^8\.4\.13/ },
  mariadb: { image: "mariadb:11.4.14", port: 30081, version: /^11\.4\.14-MariaDB/ },
};

export type MysqlEngine = keyof typeof engines;
type Database = MySQLAttributes | MariaDBAttributes;
export const databaseId = (db: Database) => ("mysqlId" in db ? db.mysqlId : db.mariadbId);
export const password = () => Redacted.make(randomBytes(16).toString("hex"));

/** Remote files take turns on the same tunnel. Local databases have separate ports. */
export const mysqlFixture = (engine: MysqlEngine, serverId?: string) => {
  const { image, version } = engines[engine];
  const remote = serverId !== undefined;
  const port = remote ? 33082 : engines[engine].port;
  const name = TEST_PREFIX + (remote ? `remote-${engine}` : engine);

  const db = (change: Pick<MySQLProps, "password" | "rootPassword" | "env" | "serverId">) =>
    Effect.gen(function* () {
      const project = yield* Project(remote ? "RemoteDbProject" : "DbProject", {
        name: remote ? name : `${name}-project`,
      });
      const props = {
        name,
        environmentId: project.defaultEnvironmentId,
        ...(remote ? { serverId } : {}),
        image,
        databaseName: "alchemy_test",
        databaseUser: "alchemy_test",
        externalPort: port,
        settle: "5 seconds" as const,
        ...change,
      };
      return engine === "mysql" ? yield* MySQL("Db", props) : yield* MariaDB("Db", props);
    });

  /** Run `sql` through the published port once, as `user`. */
  const queryOnce = (secret: Redacted.Redacted<string>, sql: string, user = "alchemy_test") =>
    Effect.acquireUseRelease(
      Effect.tryPromise(() =>
        mysql.createConnection({
          host: "127.0.0.1",
          port,
          user,
          password: Redacted.value(secret),
          database: "alchemy_test",
          connectTimeout: 5000,
          // Only the MySQL test image generates a self-signed certificate for fresh logins.
          ...(engine === "mysql" ? { ssl: { rejectUnauthorized: false } } : {}),
        }),
      ),
      (connection) => Effect.tryPromise(() => connection.query(sql).then(([rows]) => rows)),
      (connection) => Effect.promise(() => connection.end().catch(() => undefined)),
    );

  /** Run `sql` as the user, retrying while the database starts. */
  const query = (secret: Redacted.Redacted<string>, sql: string, user = "alchemy_test") =>
    queryOnce(secret, sql, user).pipe(
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: remote ? 90 : 60 }),
    );

  return { db, port, version, query, queryOnce };
};

export function mysqlLiveTest(engine: MysqlEngine) {
  const { test } = liveTest();
  const { db, port, version, query, queryOnce } = mysqlFixture(engine);
  // ScratchStack.deploy, plan and destroy expose `any` errors in @alchemy.run/test.
  /* oxlint-disable effecttsgo/any-unknown-in-error-context */
  test.provider(
    `creates and queries ${engine}, rotates the user's password and keeps the volume on destroy`,
    (stack) =>
      Effect.gen(function* () {
        yield* guardResolvedCredentials;
        const rootPassword = password();
        const first = password();
        const second = password();
        let created: Database | undefined;
        yield* Effect.gen(function* () {
          const database = yield* stack.deploy(db({ password: first, rootPassword }));
          created = database;
          expect(database).toMatchObject({ claimed: true, adopted: false, externalPort: port });
          expect(yield* query(first, "select version() as version")).toEqual([
            { version: expect.stringMatching(version) },
          ]);
          yield* query(first, "create table notes (body text)");
          yield* query(first, "insert into notes values ('kept')");

          yield* stack.deploy(db({ password: second, rootPassword }));
          expect(yield* query(second, "select body from notes")).toEqual([{ body: "kept" }]);
          expect(yield* clientErrorField(queryOnce(first, "select 1"), "code")).toBe(
            "ER_ACCESS_DENIED_ERROR",
          );

          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one(engine, databaseId(database)))).toMatchObject({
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
                  engine,
                  databaseId(created),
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
  /* oxlint-enable effecttsgo/any-unknown-in-error-context */
}
