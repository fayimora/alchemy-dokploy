import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import { createClient } from "redis";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { Project, Redis, type RedisProps } from "../../../src/index.ts";
import { clientErrorField, failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { expectNewTask, guardRemote, runningTask, withLedger } from "./fixtures.ts";

// Dokploy.Redis on the remote test server. The port it publishes there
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

/** The Redis `Db` on `serverId`, in the default environment of the stack's project. */
const db = (serverId: string, change: Partial<RedisProps> & Pick<RedisProps, "password">) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteDbProject", { name: `${TEST_PREFIX}remote-redis` });
    return yield* Redis("Db", {
      name: `${TEST_PREFIX}remote-redis`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      image: "redis:7.4.7-alpine",
      externalPort: PORT,
      settle: "5 seconds",
      ...change,
    });
  });

/** A client for the published port, as the default user. */
const client = (secret: Redacted.Redacted<string>) =>
  createClient({
    socket: { host: "127.0.0.1", port: PORT, connectTimeout: 5000, reconnectStrategy: false },
    password: Redacted.value(secret),
  });

type Client = ReturnType<typeof client>;

/** Run `use` through the published port once, as the default user. */
const useOnce = <A>(secret: Redacted.Redacted<string>, use: (redis: Client) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      client(secret)
        // A failed connection also emits `error`; the rejected promise
        // carries it.
        .on("error", () => {})
        .connect(),
    ),
    (client) => Effect.tryPromise(() => use(client)),
    (client) => Effect.promise(() => client.close()),
  );

/** Run `use` through the published port, retrying while Redis starts. */
const use = <A>(secret: Redacted.Redacted<string>, run: (redis: Client) => Promise<A>) =>
  useOnce(secret, run).pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }));

/** The service of the database on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  database: { readonly redisId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService(
      {
        applicationId: database.redisId,
        appName: database.appName,
        workload: "redis",
        neverDeployed: false,
      },
      placement,
    ),
    (resolution) => resolution._tag,
  );

test.provider(
  "runs Redis on the server: keeps an unsaved key across a redeploy and a password change, refuses a move and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-redis",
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

          // The published port is the server's. The key is not saved: only
          // the snapshot Redis writes when it is stopped keeps it across a
          // restart.
          yield* use(first, (redis) => redis.set("note", "kept"));

          // A new env is a new task of the same service on the same
          // volume: the data is read through a task the deploy made.
          const service = {
            applicationId: database.redisId,
            appName: database.appName,
            workload: "redis" as const,
          };
          const { task: before } = yield* runningTask(service, placement);
          const redeployed = yield* stack.deploy(
            db(remote.serverId, { password: first, env: { TZ: "UTC" } }),
          );
          expect(redeployed.serviceId).toBe(database.serviceId);
          expect(redeployed.envRevision).not.toBe(database.envRevision);
          yield* expectNewTask(service, placement, before);
          expect(yield* use(first, (redis) => redis.get("note"))).toBe("kept");
          yield* use(first, (redis) => redis.set("second", "kept too"));

          // The password changes by a deploy, which restarts Redis on the
          // server with the new one.
          const rotated = (change: Partial<RedisProps> = {}) =>
            db(remote.serverId, { password: second, env: { TZ: "UTC" }, ...change });
          const changed = yield* stack.deploy(rotated());
          expect(changed.passwordRevision).not.toBe(redeployed.passwordRevision);
          expect(yield* use(second, (redis) => redis.mGet(["note", "second"]))).toEqual([
            "kept",
            "kept too",
          ]);
          expect(
            yield* clientErrorField(
              useOnce(first, (redis) => redis.ping()),
              "message",
            ),
          ).toMatch(/^WRONGPASS /);

          // A second deploy sends nothing, and a changed serverId fails the plan.
          expect((yield* stack.plan(rotated())).resources.Db?.action).toBe("noop");
          expect(
            yield* failure(stack.plan(rotated({ serverId: "alchemy-test-other-server" }))),
          ).toMatchObject({ _tag: "Dokploy.DatabaseReplacementRefused", reason: "server" });

          // Destroy proves the service gone from the server and keeps the
          // volume there, with its files. The ledger's cleanup removes it.
          yield* stack.destroy();
          expect(yield* failure(DatabaseApi.one("redis", database.redisId))).toMatchObject({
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
