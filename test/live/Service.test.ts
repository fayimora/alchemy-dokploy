import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Domain } from "../../src/Domain.ts";
import { Environment } from "../../src/Environment.ts";
import { Postgres } from "../../src/Postgres.ts";
import { Project } from "../../src/Project.ts";
import { failure, guardResolvedCredentials, openLedger, TEST_PREFIX } from "./helpers.ts";
import { cleanUp, recording, recordingLiveTest, tracked } from "./serviceFixtures.ts";
import { gone, running, seconds, setVersion as writeVersion, waitFor } from "./serviceRoute.ts";

const { test } = recordingLiveTest();

/** Destroy the stack on its own five minutes. */
const destroyWithin = (stack: ScratchStack) =>
  stack.destroy().pipe(Effect.timeout("5 minutes"), Effect.orDie);

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/runtime-service-live");
const bindingsFixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/runtime-bindings",
);

const setVersion = (version: string) => writeVersion(fixture, version);

const password = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

test.provider(
  "deploys a Service behind a Domain, sends nothing unchanged, uploads a new version once, and destroys it",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      setVersion(`a-${suffix}`);
      // The entry imports the version module, so it is loaded once that exists.
      const { default: Api } = yield* Effect.promise(
        () => import("../fixtures/runtime-service-live/main.ts"),
      );
      const declaration = Effect.gen(function* () {
        const project = yield* Project("Project", { name: `${TEST_PREFIX}service-${suffix}` });
        yield* Environment("Env", {
          projectId: project.projectId,
          name: `${TEST_PREFIX}service-env`,
        });
        const api = yield* Api;
        const route = yield* Domain("Route", {
          applicationId: api.applicationId,
          host,
          port: api.port,
        });
        return { project, api, route };
      });
      // Written before anything is built; each upload is listed in it first.
      const opened = yield* openLedger(`service-${suffix}`);
      recording.ledger = opened;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const first = yield* tracked(stack.deploy(declaration));
        yield* Effect.logInfo(`create and first rollout: ${seconds(started)} s`);
        expect(first.sent).toEqual({ uploads: 1, deploys: 0 });
        const { api } = first.result;
        const applicationId = api.applicationId;
        // The upload listed its application and bundle before it was sent.
        expect(statSync(opened.path).mode & 0o777).toBe(0o600);
        const listed = JSON.parse(readFileSync(opened.path, "utf8"));
        expect(listed.applications).toEqual([
          {
            applicationId,
            appName: api.appName,
            projectId: first.result.project.projectId,
            environmentId: api.environmentId,
            marker: expect.stringMatching(/./),
            serverId: null,
            buildServerId: null,
          },
        ]);
        // Built on the Dokploy host, where the row runs.
        expect(listed.bundles).toEqual([{ bundle: api.bundleHash, serverId: null }]);
        started = Date.now();
        yield* waitFor(host, `version:a-${suffix}`);
        yield* Effect.logInfo(`first answer through Traefik: ${seconds(started)} s`);
        const before = yield* running(api.appName);
        expect(before).toEqual([{ id: expect.any(String), bundle: api.bundleHash }]);
        const rows = (yield* DeploymentApi.all(applicationId)).length;
        expect(rows).toBe(1);

        // Unchanged: no upload, no deploy, no new container.
        const plan = yield* tracked(stack.plan(declaration));
        expect(plan.result.resources.Api?.action).toBe("noop");
        expect(plan.sent).toEqual({ uploads: 0, deploys: 0 });
        started = Date.now();
        const again = yield* tracked(stack.deploy(declaration));
        yield* Effect.logInfo(`unchanged deploy: ${seconds(started)} s`);
        expect(again.sent).toEqual({ uploads: 0, deploys: 0 });
        expect(again.result.api).toEqual(api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(api.appName)).toEqual(before);

        // A new version: one upload, a new label, version B served.
        setVersion(`b-${suffix}`);
        expect((yield* stack.plan(declaration)).resources.Api?.action).toBe("update");
        started = Date.now();
        const changed = yield* tracked(stack.deploy(declaration));
        yield* Effect.logInfo(`code change rollout: ${seconds(started)} s`);
        expect(changed.sent).toEqual({ uploads: 1, deploys: 0 });
        const next = changed.result.api;
        expect(next.applicationId).toBe(applicationId);
        expect(next.bundleHash).not.toBe(api.bundleHash);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 1);
        const after = yield* running(api.appName);
        expect(after).toEqual([{ id: expect.any(String), bundle: next.bundleHash }]);
        expect(after[0]!.id).not.toBe(before[0]!.id);
        yield* waitFor(host, `version:b-${suffix}`);
        expect(changed.result.route.domainId).toBe(first.result.route.domainId);

        started = Date.now();
        yield* tracked(stack.destroy());
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        yield* waitFor(host, undefined);
        expect(
          yield* DomainApi.one(first.result.route.domainId).pipe(
            Effect.catchTag("Dokploy.DomainNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(
          yield* ApplicationApi.serviceDetail(applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(
          yield* ProjectApi.one(first.result.project.projectId).pipe(
            Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
      }).pipe(Effect.ensuring(cleanUp(destroyWithin(stack), opened.path)));
    }),
  { timeout: 900_000 },
);

test.provider(
  "binds a private Postgres, rolls out a code change and a password change with one upload each, and destroys both",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      writeVersion(bindingsFixture, `a-${suffix}`);
      const { default: Api } = yield* Effect.promise(
        () => import("../fixtures/runtime-bindings/postgres.ts"),
      );
      const declaration = (secret: Redacted.Redacted<string>) =>
        Effect.gen(function* () {
          const project = yield* Project("Project", { name: `${TEST_PREFIX}bound-${suffix}` });
          const environment = yield* Environment("Env", {
            projectId: project.projectId,
            name: `${TEST_PREFIX}bound-env`,
          });
          const db = yield* Postgres("Db", {
            name: `${TEST_PREFIX}bound-db`,
            environmentId: environment.environmentId,
            image: "postgres:17.5-alpine",
            databaseName: "alchemy_test",
            databaseUser: "alchemy_test",
            password: secret,
            settle: "5 seconds",
          });
          const api = yield* Api;
          const route = yield* Domain("Route", {
            applicationId: api.applicationId,
            host,
            port: api.port,
          });
          return { project, db, api, route };
        });
      const first = Redacted.make(password());
      const second = Redacted.make(password());
      // Written before anything is built; each database and upload is listed in it first.
      const opened = yield* openLedger(`bound-${suffix}`);
      recording.ledger = opened;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const deployed = yield* tracked(stack.deploy(declaration(first)));
        yield* Effect.logInfo(`database, Service and first rollout: ${seconds(started)} s`);
        expect(deployed.sent).toEqual({ uploads: 1, deploys: 0 });
        const created = deployed.result;
        const appName = created.api.appName;
        const applicationId = created.api.applicationId;
        expect(JSON.parse(readFileSync(opened.path, "utf8")).databases).toEqual([
          {
            engine: "postgres",
            databaseId: created.db.postgresId,
            appName: created.db.appName,
            environmentId: created.api.environmentId,
            volume: `${created.db.appName}-data`,
            serverId: null,
          },
        ]);
        expect(created.db.externalPort).toBeNull();
        expect((yield* DatabaseApi.one("postgres", created.db.postgresId)).externalPort).toBeNull();
        started = Date.now();
        yield* waitFor(host, `postgres:true envfile:false version:a-${suffix}`);
        yield* Effect.logInfo(`first SELECT 1 through Traefik: ${seconds(started)} s`);
        const rows = (yield* DeploymentApi.all(applicationId)).length;
        expect(rows).toBe(1);
        const before = yield* running(appName);
        expect(before).toEqual([{ id: expect.any(String), bundle: created.api.bundleHash }]);

        // Unchanged: nothing sent.
        expect((yield* stack.plan(declaration(first))).resources.Api?.action).toBe("noop");
        const again = yield* tracked(stack.deploy(declaration(first)));
        expect(again.sent).toEqual({ uploads: 0, deploys: 0 });
        expect(again.result.api).toEqual(created.api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(appName)).toEqual(before);

        // Code B: one upload, a new bundle.
        writeVersion(bindingsFixture, `b-${suffix}`);
        started = Date.now();
        const coding = yield* tracked(stack.deploy(declaration(first)));
        yield* Effect.logInfo(`code change rollout: ${seconds(started)} s`);
        expect(coding.sent).toEqual({ uploads: 1, deploys: 0 });
        const changed = coding.result;
        expect(changed.api.applicationId).toBe(applicationId);
        expect(changed.api.bundleHash).not.toBe(created.api.bundleHash);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 1);
        yield* waitFor(host, `postgres:true envfile:false version:b-${suffix}`);
        const coded = yield* running(appName);

        // A password change: a new revision, then one upload of the same bundle.
        const plan = yield* stack.plan(declaration(second));
        expect(plan.resources.Db?.action).toBe("update");
        expect(plan.resources.Api?.action).toBe("update");
        started = Date.now();
        const rotating = yield* tracked(stack.deploy(declaration(second)));
        yield* Effect.logInfo(`password change and rollout: ${seconds(started)} s`);
        expect(rotating.sent).toEqual({ uploads: 1, deploys: 0 });
        const rotated = rotating.result;
        expect(rotated.db.passwordRevision).not.toBe(changed.db.passwordRevision);
        expect(rotated.api.bundleHash).toBe(changed.api.bundleHash);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 2);
        const after = yield* running(appName);
        expect(after).toEqual([{ id: expect.any(String), bundle: changed.api.bundleHash }]);
        expect(after[0]!.id).not.toBe(coded[0]!.id);
        // Only the new container runs, so this is a new login with the new password.
        started = Date.now();
        yield* waitFor(host, `postgres:true envfile:false version:b-${suffix}`);
        yield* Effect.logInfo(`SELECT 1 after the password change: ${seconds(started)} s`);

        started = Date.now();
        yield* tracked(stack.destroy());
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        yield* waitFor(host, undefined);
        expect(yield* gone(appName)).toEqual([]);
        expect(
          yield* ApplicationApi.serviceDetail(applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(yield* failure(DatabaseApi.one("postgres", created.db.postgresId))).toMatchObject({
          _tag: "Dokploy.DatabaseNotFound",
        });
        expect(
          yield* ProjectApi.one(created.project.projectId).pipe(
            Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
      }).pipe(Effect.ensuring(cleanUp(destroyWithin(stack), opened.path)));
    }),
  { timeout: 900_000 },
);
