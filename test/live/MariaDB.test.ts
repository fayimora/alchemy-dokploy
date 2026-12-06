import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import mysql from "mysql2/promise";
import * as DatabaseApi from "../../src/api/database.ts";
import { MariaDB, type MariaDBProps } from "../../src/MariaDB.ts";
import { Project } from "../../src/Project.ts";
import {
  clientErrorField,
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

/** The MariaDB `Db` in the default environment of the stack's project. */
const db = (change: Pick<MariaDBProps, "password" | "rootPassword">) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", { name: `${TEST_PREFIX}mariadb-project` });
    return yield* MariaDB("Db", {
      name: `${TEST_PREFIX}mariadb`,
      environmentId: project.defaultEnvironmentId,
      image: "mariadb:11.4.14",
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

/** Run `sql` through the published port once, as the database user. */
const queryOnce = (secret: Redacted.Redacted<string>, sql: string) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      mysql.createConnection({
        host: "127.0.0.1",
        port: PORT,
        user: "alchemy_test",
        password: Redacted.value(secret),
        database: "alchemy_test",
        connectTimeout: 5000,
      }),
    ),
    (connection) => Effect.tryPromise(() => connection.query(sql).then(([rows]) => rows)),
    (connection) => Effect.promise(() => connection.end().catch(() => undefined)),
  );

/** Run `sql` through the published port, retrying while MariaDB starts, which can take a while. */
const query = (secret: Redacted.Redacted<string>, sql: string) =>
  queryOnce(secret, sql).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }));

test.provider(
  "creates, queries, rotates the user's password and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const rootPassword = Redacted.make(password());
      const first = Redacted.make(password());
      const second = Redacted.make(password());
      let created:
        | { readonly mariadbId: string; readonly appName: string; readonly serviceId?: string }
        | undefined;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(db({ password: first, rootPassword }));
        created = database;
        expect(database).toMatchObject({ claimed: true, adopted: false, externalPort: PORT });
        expect(yield* query(first, "select version() as version")).toEqual([
          { version: expect.stringMatching(/^11\.4\.14-MariaDB/) },
        ]);
        yield* query(first, "create table notes (body text)");
        yield* query(first, "insert into notes values ('kept')");

        yield* stack.deploy(db({ password: second, rootPassword }));
        expect(yield* query(second, "select body from notes")).toEqual([{ body: "kept" }]);
        expect(yield* clientErrorField(queryOnce(first, "select 1"), "code")).toBe(
          "ER_ACCESS_DENIED_ERROR",
        );

        yield* stack.destroy();
        expect(yield* failure(DatabaseApi.one("mariadb", database.mariadbId))).toMatchObject({
          _tag: "Dokploy.DatabaseNotFound",
        });
        // Dokploy keeps the data volume, and the files in it.
        const files = yield* Dokploy.dockerVolume.listDockerVolumeFiles({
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
                "mariadb",
                created.mariadbId,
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
