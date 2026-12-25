import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import { createClient } from "redis";
import * as DatabaseApi from "../../src/api/database.ts";
import { Project } from "../../src/Project.ts";
import { Redis, type RedisProps } from "../../src/Redis.ts";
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

/** The Redis `Db` in the default environment of the stack's project. */
const db = (change: Pick<RedisProps, "password"> & Partial<Pick<RedisProps, "image">>) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", { name: `${TEST_PREFIX}redis-project` });
    return yield* Redis("Db", {
      name: `${TEST_PREFIX}redis`,
      environmentId: project.defaultEnvironmentId,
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

test.provider(
  "creates, connects, rotates the password with a redeploy and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const first = Redacted.make(password());
      const second = Redacted.make(password());
      let created:
        | { readonly redisId: string; readonly appName: string; readonly serviceId?: string }
        | undefined;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(db({ password: first }));
        created = database;
        expect(database).toMatchObject({ claimed: true, adopted: false, externalPort: PORT });
        expect(yield* use(first, (redis) => redis.info("server"))).toMatch(/redis_version:7\.4\.7/);
        // The running command line reads as the row's, on either release line.
        expect(yield* stack.deploy(db({ password: first }))).toEqual(database);
        // Not saved: only the snapshot Redis writes when it is stopped keeps
        // it across the restart the rotation needs. On redis:7.4.7, Debian,
        // the same steps lost it.
        yield* use(first, (redis) => redis.set("note", "kept"));

        const rotated = yield* stack.deploy(db({ password: second }));
        expect(rotated.passwordRevision).not.toBe(database.passwordRevision);
        expect(yield* use(second, (redis) => redis.get("note"))).toBe("kept");
        expect(
          yield* clientErrorField(
            useOnce(first, (redis) => redis.ping()),
            "message",
          ),
        ).toMatch(/^WRONGPASS /);

        yield* stack.destroy();
        expect(yield* failure(DatabaseApi.one("redis", database.redisId))).toMatchObject({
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
                "redis",
                created.redisId,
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

test.provider("refuses a Debian Redis, whose redeploy lost the latest write", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const error = yield* failure(
      stack.deploy(db({ password: Redacted.make(password()), image: "redis:7.4.7" })),
    );
    expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field: "image" });
  }),
);
