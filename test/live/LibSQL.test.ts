import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as DockerApi from "../../src/api/docker.ts";
import * as LibSQLApi from "../../src/api/libsql.ts";
import { LIBSQL_DATA_PATH, LIBSQL_IMAGE } from "../../src/api/libsql.ts";
import { LibSQL, Project, type LibSQLProps } from "../../src/index.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const SQLD =
  "sqld --db-path iku.db --http-listen-addr 0.0.0.0:8080 --grpc-listen-addr 0.0.0.0:5001 --admin-listen-addr 0.0.0.0:5000";

// `Dokploy.LibSQL` against the test instance: create, deploy, the image,
// arguments, env and volume the service runs, drift repair of what a
// dashboard update resets, and destroy keeping the volume, through the
// package entry and the providers `providers()` registers.
//
// Only the stack's guarded destroy removes the database: no fixture ledger
// records a LibSQL database yet, so nothing here can prove a row is still
// the test's to remove. When destroy fails, the row and its service are
// left for a manual check, and the cleanup around the file treats the test
// project by its own rules. The data volume `<appName>-data` is kept
// either way, as destroy keeps it; remove it by hand.

const { test } = liveTest();

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The LibSQL `Db` in the default environment of the stack's project. */
const db = (change: Pick<LibSQLProps, "password"> & Partial<LibSQLProps>) =>
  Effect.gen(function* () {
    const project = yield* Project("DbProject", { name: `${TEST_PREFIX}libsql-project` });
    return yield* LibSQL("Db", {
      name: `${TEST_PREFIX}libsql`,
      environmentId: project.defaultEnvironmentId,
      databaseUser: "alchemy_test",
      settle: "5 seconds",
      ...change,
    });
  });

test.provider(
  "creates, runs the fixed image on its volume, repairs drift and keeps the volume",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const secret = Redacted.make(password());
      // Compared, never shown: an assertion reports only true or false.
      const auth = `SQLD_HTTP_AUTH=basic:${Buffer.from(`alchemy_test:${Redacted.value(secret)}`).toString("base64")}`;
      yield* Effect.gen(function* () {
        const database = yield* stack.deploy(db({ password: secret, enableNamespaces: true }));
        expect(database).toMatchObject({
          claimed: true,
          adopted: false,
          image: LIBSQL_IMAGE,
          enableNamespaces: true,
          rollout: { image: LIBSQL_IMAGE },
        });
        const resolved = yield* DockerApi.resolveService(
          { applicationId: database.libsqlId, appName: database.appName, neverDeployed: false },
          DockerApi.LOCAL,
        );
        expect(resolved._tag).toBe("Found");
        if (resolved._tag === "Found") {
          expect(resolved.service.image.split("@")[0]).toBe(LIBSQL_IMAGE);
          expect(resolved.service.mounts).toMatchObject([
            { type: "volume", source: database.dataVolume, target: LIBSQL_DATA_PATH },
          ]);
          expect(Redacted.value(resolved.service.args)).toEqual([
            "-c",
            `${SQLD} --enable-namespaces`,
          ]);
          const env = Redacted.value(resolved.service.env);
          expect(env.includes("SQLD_NODE=primary")).toBe(true);
          expect(env.includes(auth)).toBe(true);
        }

        // A dashboard update that leaves both out resets them.
        yield* LibSQLApi.update(database.libsqlId, {
          dockerImage: "ghcr.io/tursodatabase/libsql-server:v0.24.31",
          enableNamespaces: false,
        });
        const repaired = yield* stack.deploy(db({ password: secret, enableNamespaces: true }));
        expect(repaired).toMatchObject({ image: LIBSQL_IMAGE, enableNamespaces: true });

        yield* stack.destroy();
        expect(yield* failure(LibSQLApi.one(database.libsqlId))).toMatchObject({
          _tag: "Dokploy.DatabaseNotFound",
        });
        expect(yield* DockerApi.volumeListed(database.dataVolume, DockerApi.LOCAL)).toBe(true);
        const files = yield* DokployDockerVolume.listDockerVolumeFiles({
          volumeName: database.dataVolume,
          path: "/",
        });
        expect(Array.isArray(files) && files.length > 0).toBe(true);
      }).pipe(
        // No unguarded remove: a destroy that refused may have found the
        // row someone else's, or still deploying.
        Effect.ensuring(stack.destroy().pipe(Effect.ignore)),
      );
    }),
  { timeout: 600_000 },
);
