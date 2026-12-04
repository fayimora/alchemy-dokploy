import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Domain } from "../../src/Domain.ts";
import { Environment } from "../../src/Environment.ts";
import { Mongo } from "../../src/Mongo.ts";
import { MySQL } from "../../src/MySQL.ts";
import { Project } from "../../src/Project.ts";
import { Redis } from "../../src/Redis.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  removeBuiltImage,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";
import { gone, seconds, setVersion, waitFor } from "./serviceRoute.ts";

const { test } = liveTest();

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/runtime-bindings");

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

test.provider(
  "binds a private MySQL, Mongo and Redis, logs into each with only its URL, and destroys them",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      setVersion(fixture, `a-${suffix}`);
      const { default: Api } = yield* Effect.promise(
        () => import("../fixtures/runtime-bindings/engines.ts"),
      );
      const secrets = {
        mysql: Redacted.make(password()),
        root: Redacted.make(password()),
        mongo: Redacted.make(password()),
        redis: Redacted.make(password()),
      };
      const declaration = Effect.gen(function* () {
        const project = yield* Project("Project", { name: `${TEST_PREFIX}bound-${suffix}` });
        const environment = yield* Environment("Env", {
          projectId: project.projectId,
          name: `${TEST_PREFIX}bound-env`,
        });
        const common = { environmentId: environment.environmentId, settle: "5 seconds" } as const;
        const my = yield* MySQL("My", {
          ...common,
          name: `${TEST_PREFIX}bound-mysql`,
          image: "mysql:8.4.13",
          databaseName: "alchemy_test",
          databaseUser: "alchemy_test",
          password: secrets.mysql,
          rootPassword: secrets.root,
        });
        const mo = yield* Mongo("Mo", {
          ...common,
          name: `${TEST_PREFIX}bound-mongo`,
          image: "mongo:8.0.38",
          databaseUser: "alchemy_test",
          password: secrets.mongo,
        });
        const rd = yield* Redis("Rd", {
          ...common,
          name: `${TEST_PREFIX}bound-redis`,
          image: "redis:7.4.7-alpine",
          password: secrets.redis,
        });
        const api = yield* Api;
        const route = yield* Domain("Route", {
          applicationId: api.applicationId,
          host,
          port: api.port,
        });
        return { project, my, mo, rd, api, route };
      });
      let appName: string | undefined;
      const databases: Array<readonly [DatabaseApi.Engine, string, string]> = [];
      yield* Effect.gen(function* () {
        let started = Date.now();
        const out = yield* stack.deploy(declaration);
        appName = out.api.appName;
        databases.push(
          ["mysql", out.my.mysqlId, out.my.appName],
          ["mongo", out.mo.mongoId, out.mo.appName],
          ["redis", out.rd.redisId, out.rd.appName],
        );
        yield* Effect.logInfo(`databases, Service and first rollout: ${seconds(started)} s`);
        for (const [engine, id] of databases) {
          expect((yield* DatabaseApi.one(engine, id)).externalPort).toBeNull();
        }
        started = Date.now();
        yield* waitFor(host, "mysql:true mongo:true redis:true");
        yield* Effect.logInfo(`first logins through Traefik: ${seconds(started)} s`);

        started = Date.now();
        yield* stack.destroy();
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        yield* waitFor(host, undefined);
        expect(yield* gone(appName)).toEqual([]);
        expect(
          yield* ApplicationApi.serviceDetail(out.api.applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        for (const [engine, id] of databases) {
          expect(yield* failure(DatabaseApi.one(engine, id))).toMatchObject({
            _tag: "Dokploy.DatabaseNotFound",
          });
        }
        expect(
          yield* ProjectApi.one(out.project.projectId).pipe(
            Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            if (appName !== undefined) {
              const removed = yield* removeBuiltImage(appName).pipe(Effect.orDie);
              yield* Effect.logInfo(`removed ${removed} built image`);
            }
            for (const [engine, id, name] of databases) {
              yield* removeDatabase(engine, id, name).pipe(Effect.orDie);
            }
          }),
        ),
      );
    }),
  { timeout: 600_000 },
);
