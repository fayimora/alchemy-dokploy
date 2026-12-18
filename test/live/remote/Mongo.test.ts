import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import { MongoClient, type Db } from "mongodb";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { Mongo, Project, type MongoProps } from "../../../src/index.ts";
import { clientErrorField, failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { expectNewTask, guardRemote, runningTask, withLedger } from "./fixtures.ts";

// Dokploy.Mongo on the remote test server. The port it publishes there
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

/** The Mongo `Db` on `serverId`, in the default environment of the stack's project. */
const db = (serverId: string, change: Partial<MongoProps> & Pick<MongoProps, "password">) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteDbProject", { name: `${TEST_PREFIX}remote-mongo` });
    return yield* Mongo("Db", {
      name: `${TEST_PREFIX}remote-mongo`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      image: "mongo:8.0.38",
      databaseUser: "alchemy_test",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

/**
 * Run `use` on the `alchemy_test` database through the published port
 * once, as the user, which the image creates as a root user in `admin`.
 */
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

const notes = (database: Db) =>
  database
    .collection("notes")
    .find({}, { projection: { _id: 0 } })
    .toArray();

/** The service of the database on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  database: { readonly mongoId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService(
      {
        applicationId: database.mongoId,
        appName: database.appName,
        workload: "mongo",
        neverDeployed: false,
      },
      placement,
    ),
    (resolution) => resolution._tag,
  );

test.provider(
  "runs Mongo on the server: keeps a document across a redeploy, rotates the password, refuses a move and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-mongo",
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
          yield* use(first, (mongo) => mongo.collection("notes").insertOne({ body: "kept" }));

          // A new env is a new task of the same service on the same
          // volume: the data is read through a task the deploy made.
          const service = {
            applicationId: database.mongoId,
            appName: database.appName,
            workload: "mongo" as const,
          };
          const { task: before } = yield* runningTask(service, placement);
          const redeployed = yield* stack.deploy(
            db(remote.serverId, { password: first, env: { TZ: "UTC" } }),
          );
          expect(redeployed.serviceId).toBe(database.serviceId);
          expect(redeployed.envRevision).not.toBe(database.envRevision);
          yield* expectNewTask(service, placement, before);
          expect(yield* use(first, notes)).toEqual([{ body: "kept" }]);

          // The password changes inside the database on the server.
          const rotated = (change: Partial<MongoProps> = {}) =>
            db(remote.serverId, { password: second, env: { TZ: "UTC" }, ...change });
          yield* stack.deploy(rotated());
          expect(yield* use(second, notes)).toEqual([{ body: "kept" }]);
          expect(
            yield* clientErrorField(
              useOnce(first, (mongo) => mongo.command({ ping: 1 })),
              "codeName",
            ),
          ).toBe("AuthenticationFailed");

          // A second deploy sends nothing, and a changed serverId fails the plan.
          expect((yield* stack.plan(rotated())).resources.Db?.action).toBe("noop");
          expect(
            yield* failure(stack.plan(rotated({ serverId: "alchemy-test-other-server" }))),
          ).toMatchObject({ _tag: "Dokploy.DatabaseReplacementRefused", reason: "server" });

          // Destroy proves the service gone from the server and keeps the
          // volume there, with its files. The ledger's cleanup removes it.
          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one("mongo", database.mongoId))).toMatchObject({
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
