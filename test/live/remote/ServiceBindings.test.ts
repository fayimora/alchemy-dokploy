import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { ref } from "alchemy/Ref";
import { Effect, Layer, Redacted } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ApplicationApi from "../../../src/api/application.ts";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { ConnectPostgres, ConnectPostgresLive } from "../../../src/ConnectPostgres.ts";
import { ConnectRedis, ConnectRedisLive } from "../../../src/ConnectRedis.ts";
import { Domain } from "../../../src/Domain.ts";
import { Environment } from "../../../src/Environment.ts";
import { Postgres } from "../../../src/Postgres.ts";
import { Project } from "../../../src/Project.ts";
import { Redis } from "../../../src/Redis.ts";
import { Service } from "../../../src/Service.ts";
import { failure, openLedger, TEST_PREFIX } from "../helpers.ts";
import { cleanUp, recording, recordingLiveTest, tracked } from "../serviceFixtures.ts";
import { REMOTE_TRAEFIK, seconds, traefikGet, waitFor } from "../serviceRoute.ts";
import { guardRemote } from "./fixtures.ts";

// The database bindings of a Dokploy.Service on the remote test server: a
// Service bound to a Postgres and a Redis on the same server reaches both
// by host name on the server's Swarm, behind a Dokploy.Domain on the
// server's Traefik (127.0.0.1:33080 through the remote tunnel). A Service
// on the server bound to a database on the Dokploy server fails before
// anything is written.

const { test } = recordingLiveTest();

/** Destroy the stack on its own five minutes. */
const destroyWithin = (stack: ScratchStack) =>
  stack.destroy().pipe(Effect.timeout("5 minutes"), Effect.orDie);

const MAIN = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/runtime-bindings-remote/main.ts",
);

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/**
 * The Service `Api` on `serverId`, bound to `Db` and `Rd` with the
 * aliases the fixture reads, built from the fixture.
 */
const boundApi = (serverId: string, redis: string) => {
  class Api extends Service<Api>()(
    "Api",
    { environmentId: ref<Environment>("Env"), main: MAIN, serverId },
    Effect.gen(function* () {
      yield* ConnectPostgres("Orders", () => ref<Postgres>("Db"));
      yield* ConnectRedis("Cache", () => ref<Redis>(redis));
      return { fetch: Effect.succeed(HttpServerResponse.text("plan")) };
    }).pipe(Effect.provide(Layer.mergeAll(ConnectPostgresLive, ConnectRedisLive))),
  ) {}
  return Api;
};

/** The service of a database on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  workload: "postgres" | "redis",
  database: { readonly applicationId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService({ ...database, workload, neverDeployed: false }, placement),
    (resolution) => resolution._tag,
  );

test.provider(
  "binds a Postgres and a Redis on the server to a Service there, reaches both through its Traefik, refuses a database on the Dokploy server before any write, and destroys them",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      const secrets = { postgres: Redacted.make(password()), redis: Redacted.make(password()) };
      /** The stack, with `Rd` on the server, or `Local`, a Redis on the Dokploy server, bound in its place. */
      const declaration = (local = false) =>
        Effect.gen(function* () {
          const project = yield* Project("Project", {
            name: `${TEST_PREFIX}remote-bound-${suffix}`,
          });
          const environment = yield* Environment("Env", {
            projectId: project.projectId,
            name: `${TEST_PREFIX}remote-bound-env`,
          });
          const common = {
            environmentId: environment.environmentId,
            settle: "5 seconds",
          } as const;
          const db = yield* Postgres("Db", {
            ...common,
            name: `${TEST_PREFIX}remote-bound-postgres`,
            serverId: remote.serverId,
            image: "postgres:17.5-alpine",
            databaseName: "alchemy_test",
            databaseUser: "alchemy_test",
            password: secrets.postgres,
          });
          const rd = yield* Redis("Rd", {
            ...common,
            name: `${TEST_PREFIX}remote-bound-redis`,
            serverId: remote.serverId,
            image: "redis:7.4.7-alpine",
            password: secrets.redis,
          });
          if (local) {
            yield* Redis("Local", {
              ...common,
              name: `${TEST_PREFIX}remote-bound-local-redis`,
              image: "redis:7.4.7-alpine",
              password: secrets.redis,
            });
          }
          const api = yield* boundApi(remote.serverId, local ? "Local" : "Rd");
          const route = yield* Domain("Route", {
            applicationId: api.applicationId,
            host,
            port: api.port,
          });
          return { project, db, rd, api, route };
        });
      // Written before anything is built; each database and upload is
      // listed in it first, with the server and node it runs on.
      const opened = yield* openLedger(`remote-bound-${suffix}`);
      recording.ledger = opened;
      recording.remote = remote;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const first = yield* tracked(stack.deploy(declaration()));
        yield* Effect.logInfo(`databases, Service and first rollout: ${seconds(started)} s`);
        expect(first.sent).toEqual({ uploads: 1, deploys: 0 });
        const { db, rd, api } = first.result;
        const on = { serverId: remote.serverId, nodeId: remote.nodeId };
        expect(api).toMatchObject(on);
        expect(db).toMatchObject({ ...on, externalPort: null });
        expect(rd).toMatchObject({ ...on, externalPort: null });
        const databases = [
          ["postgres", db.postgresId, db.appName],
          ["redis", rd.redisId, rd.appName],
        ] as const;
        const listed = JSON.parse(readFileSync(opened.path, "utf8"));
        expect(
          listed.databases
            .map((entry: Record<string, unknown>) =>
              [entry.engine, entry.databaseId, entry.serverId, entry.nodeId].join(" "),
            )
            .toSorted(),
        ).toEqual(
          databases
            .map(([engine, id]) => [engine, id, remote.serverId, remote.nodeId].join(" "))
            .toSorted(),
        );
        // Both databases run on the server's Swarm, not the panel's.
        for (const [engine, id, appName] of databases) {
          const database = { applicationId: id, appName };
          expect(yield* resolved(placement, engine, database)).toBe("Found");
          expect(yield* resolved(DockerApi.LOCAL, engine, database)).toBe("Absent");
        }

        // The Service logs into both by host name on the server's Swarm,
        // and only the server's Traefik routes it.
        started = Date.now();
        yield* waitFor(host, "postgres:true redis:true", REMOTE_TRAEFIK);
        yield* Effect.logInfo(`first logins through the server's Traefik: ${seconds(started)} s`);
        expect((yield* traefikGet(host)).status).toBe(404);

        // Unchanged: nothing planned, nothing sent.
        const plan = yield* tracked(stack.plan(declaration()));
        expect(plan.result.resources.Api?.action).toBe("noop");
        expect(plan.sent).toEqual({ uploads: 0, deploys: 0 });

        // The Service on the server bound to a Redis on the Dokploy server
        // fails before anything is created or sent.
        const rows = (yield* DeploymentApi.all(api.applicationId)).length;
        const refused = yield* tracked(failure(stack.deploy(declaration(true))));
        expect(refused.result).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          binding: "ConnectRedis",
          alias: "Cache",
          reason: "server",
          sides: "service-on-server",
        });
        expect(refused.sent).toEqual({ uploads: 0, deploys: 0 });
        // Nothing was changed in Dokploy: no env write, no create, no deploy.
        expect(refused.mutations).toEqual([]);
        expect(JSON.parse(readFileSync(opened.path, "utf8")).databases).toHaveLength(2);
        expect((yield* DeploymentApi.all(api.applicationId)).length).toBe(rows);
        yield* waitFor(host, "postgres:true redis:true", REMOTE_TRAEFIK);

        // Destroy proves the Service and both databases gone from the
        // server. The ledger's cleanup removes their volumes there.
        started = Date.now();
        yield* tracked(stack.destroy());
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        expect(
          yield* ApplicationApi.serviceDetail(api.applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        for (const [engine, id, appName] of databases) {
          expect(yield* failure(DatabaseApi.one(engine, id))).toMatchObject({
            _tag: "Dokploy.DatabaseNotFound",
          });
          expect(yield* resolved(placement, engine, { applicationId: id, appName })).toBe("Absent");
        }
        yield* waitFor(host, undefined, REMOTE_TRAEFIK);
      }).pipe(Effect.ensuring(cleanUp(destroyWithin(stack), opened.path)));
    }),
  { timeout: 900_000 },
);
