import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
import { failure, guardResolvedCredentials, openLedger, TEST_PREFIX } from "./helpers.ts";
import { cleanUp, recording, recordingLiveTest, tracked } from "./serviceFixtures.ts";
import { gone, running, seconds, waitFor } from "./serviceRoute.ts";

const { test } = recordingLiveTest();

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

test.provider(
  "binds a private MySQL, Mongo and Redis, logs into each with only its URL, rotates all three with one upload, and destroys them",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      const { default: Api } = yield* Effect.promise(
        () => import("../fixtures/runtime-bindings/engines.ts"),
      );
      const root = Redacted.make(password());
      const passwords = () => ({
        mysql: Redacted.make(password()),
        mongo: Redacted.make(password()),
        redis: Redacted.make(password()),
      });
      const declaration = (secrets: ReturnType<typeof passwords>) =>
        Effect.gen(function* () {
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
            rootPassword: root,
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
      const first = passwords();
      // Written before anything is built; each database and upload is listed in it first.
      const opened = yield* openLedger(`bound-engines-${suffix}`);
      recording.ledger = opened;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const deployed = yield* tracked(stack.deploy(declaration(first)));
        yield* Effect.logInfo(`databases, Service and first rollout: ${seconds(started)} s`);
        expect(deployed.sent).toEqual({ uploads: 1, deploys: 0 });
        const out = deployed.result;
        const appName = out.api.appName;
        const databases = [
          ["mysql", out.my.mysqlId, out.my.appName],
          ["mongo", out.mo.mongoId, out.mo.appName],
          ["redis", out.rd.redisId, out.rd.appName],
        ] as const;
        const listed = JSON.parse(readFileSync(opened.path, "utf8"));
        // The three creates run at once, so the ledger lists them in any order.
        const recorded = listed.databases.map(
          (entry: { engine: string; databaseId: string; volume: string }) =>
            `${entry.engine} ${entry.databaseId} ${entry.volume}`,
        );
        expect(recorded.toSorted()).toEqual(
          databases.map(([engine, id, name]) => `${engine} ${id} ${name}-data`).toSorted(),
        );
        for (const [engine, id] of databases) {
          expect((yield* DatabaseApi.one(engine, id)).externalPort).toBeNull();
        }
        started = Date.now();
        yield* waitFor(host, "mysql:true mongo:true redis:true");
        yield* Effect.logInfo(`first logins through Traefik: ${seconds(started)} s`);
        const before = yield* running(appName);
        expect(before).toEqual([{ id: expect.any(String), bundle: out.api.bundleHash }]);

        // All three passwords change: new revisions, then one upload of the same bundle.
        const second = passwords();
        const plan = yield* stack.plan(declaration(second));
        for (const id of ["My", "Mo", "Rd", "Api"]) {
          expect(plan.resources[id]?.action).toBe("update");
        }
        started = Date.now();
        const rotating = yield* tracked(stack.deploy(declaration(second)));
        yield* Effect.logInfo(`three password changes and rollout: ${seconds(started)} s`);
        expect(rotating.sent).toEqual({ uploads: 1, deploys: 0 });
        const rotated = rotating.result;
        expect(rotated.my.passwordRevision).not.toBe(out.my.passwordRevision);
        expect(rotated.mo.passwordRevision).not.toBe(out.mo.passwordRevision);
        expect(rotated.rd.passwordRevision).not.toBe(out.rd.passwordRevision);
        expect(rotated.api.bundleHash).toBe(out.api.bundleHash);
        const after = yield* running(appName);
        expect(after).toEqual([{ id: expect.any(String), bundle: out.api.bundleHash }]);
        expect(after[0]!.id).not.toBe(before[0]!.id);
        // Only the new container runs, and each request logs in anew.
        started = Date.now();
        yield* waitFor(host, "mysql:true mongo:true redis:true");
        yield* Effect.logInfo(`logins after the password changes: ${seconds(started)} s`);

        started = Date.now();
        yield* tracked(stack.destroy());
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
          cleanUp(stack.destroy().pipe(Effect.timeout("5 minutes"), Effect.orDie), opened.path),
        ),
      );
    }),
  { timeout: 900_000 },
);
