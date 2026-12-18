import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import { MongoClient, type Db } from "mongodb";
import * as DatabaseApi from "../../src/api/database.ts";
import { Mongo, type MongoProps } from "../../src/Mongo.ts";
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
const PORT = 30080;

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The Mongo `Db` in the default environment of the stack's project. */
const db = (change: Pick<MongoProps, "password">) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", { name: `${TEST_PREFIX}mongo-project` });
    return yield* Mongo("Db", {
      name: `${TEST_PREFIX}mongo`,
      environmentId: project.defaultEnvironmentId,
      image: "mongo:8.0.38",
      databaseUser: "alchemy_test",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

/** Run `use` on the `alchemy_test` database through the published port once, as the root user. */
const useOnce = <A>(secret: Redacted.Redacted<string>, use: (database: Db) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.sync(
      () =>
        new MongoClient(`mongodb://127.0.0.1:${PORT}/?directConnection=true`, {
          auth: { username: "alchemy_test", password: Redacted.value(secret) },
          authSource: "admin",
          serverSelectionTimeoutMS: 5000,
          connectTimeoutMS: 5000,
        }),
    ),
    (client) => Effect.tryPromise(() => use(client.db("alchemy_test"))),
    (client) => Effect.promise(() => client.close()),
  );

/** Run `use` through the published port, retrying while Mongo starts. */
const use = <A>(secret: Redacted.Redacted<string>, run: (database: Db) => Promise<A>) =>
  useOnce(secret, run).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }));

test.provider(
  "creates, pings, rotates the password and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const first = Redacted.make(password());
      const second = Redacted.make(password());
      let created:
        | { readonly mongoId: string; readonly appName: string; readonly serviceId?: string }
        | undefined;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(db({ password: first }));
        created = database;
        expect(database).toMatchObject({ claimed: true, adopted: false, externalPort: PORT });
        expect(yield* use(first, (mongo) => mongo.command({ ping: 1 }))).toMatchObject({ ok: 1 });
        yield* use(first, (mongo) => mongo.collection("notes").insertOne({ body: "kept" }));

        yield* stack.deploy(db({ password: second }));
        expect(
          yield* use(second, (mongo) =>
            mongo
              .collection("notes")
              .find({}, { projection: { _id: 0 } })
              .toArray(),
          ),
        ).toEqual([{ body: "kept" }]);
        expect(
          yield* clientErrorField(
            useOnce(first, (mongo) => mongo.command({ ping: 1 })),
            "codeName",
          ),
        ).toBe("AuthenticationFailed");

        yield* stack.destroy();
        expect(yield* failure(DatabaseApi.one("mongo", database.mongoId))).toMatchObject({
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
                "mongo",
                created.mongoId,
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
