import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@effect/vitest";
import { unzipFiles } from "alchemy/Util/zip";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Domain } from "../../src/Domain.ts";
import { Environment } from "../../src/Environment.ts";
import { SERVICE_BUNDLE_LABEL } from "../../src/internal/ServiceBundle.ts";
import { serviceReads } from "../../src/internal/ServiceDeploy.ts";
import { markerLabel } from "../../src/internal/WorkloadMarker.ts";
import { Postgres } from "../../src/Postgres.ts";
import { Project } from "../../src/Project.ts";
import { providers } from "../../src/Providers.ts";
import { ServiceRolloutReads } from "../../src/ServiceProvider.ts";
import {
  cleanLedger,
  failure,
  type FixtureLedger,
  guardResolvedCredentials,
  liveTest,
  openLedger,
  removeBuiltImage,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";
import { gone, running, seconds, setVersion as writeVersion, waitFor } from "./serviceRoute.ts";

/** The ledger of the running test, which learns each upload's application and bundle before it is sent. */
let ledger: FixtureLedger | undefined;

/** The bundle label the Dockerfile in an upload's archive sets. */
const bundleOf = (zip: Uint8Array) =>
  Effect.map(unzipFiles(zip), (files) => {
    const dockerfile = new TextDecoder().decode(files.Dockerfile!);
    return new RegExp(`${SERVICE_BUNDLE_LABEL}="([0-9a-f]{64})"`).exec(dockerfile)![1]!;
  });

/** Record the application an upload goes to, where it is and what it is marked with, and its bundle. */
const recordUpload = (open: FixtureLedger, applicationId: string, zip: Uint8Array) =>
  Effect.gen(function* () {
    const live = yield* ApplicationApi.serviceDetail(applicationId);
    open.add({
      applications: [
        {
          applicationId,
          appName: live.appName,
          projectId: live.environment.projectId,
          environmentId: live.environmentId,
          marker: markerLabel(live.labelsSwarm) ?? "",
        },
      ],
      bundles: [yield* bundleOf(zip)],
    });
  }).pipe(Effect.orDie);

const { test } = liveTest({
  providers: providers().pipe(
    Layer.provideMerge(
      Layer.succeed(ServiceRolloutReads, {
        ...serviceReads,
        upload: (input) =>
          Effect.suspend(() =>
            ledger === undefined
              ? serviceReads.upload(input)
              : Effect.andThen(
                  recordUpload(ledger, input.applicationId, input.zip),
                  serviceReads.upload(input),
                ),
          ),
      }),
    ),
  ),
});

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

/** The requests `effect` sends that upload code or start a deploy. */
const countingRollouts = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sent = { uploads: 0, deploys: 0 };
    const result = yield* effect.pipe(
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const procedure = new URL(url).pathname.split("/").at(-1);
        if (procedure === "application.dropDeployment") sent.uploads += 1;
        if (procedure === "application.deploy" || procedure === "application.redeploy") {
          sent.deploys += 1;
        }
        return globalThis.fetch(input, init);
      }),
    );
    return { result, sent };
  });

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
      ledger = opened;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const first = yield* countingRollouts(stack.deploy(declaration));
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
          },
        ]);
        expect(listed.bundles).toEqual([api.bundleHash]);
        started = Date.now();
        yield* waitFor(host, `version:a-${suffix}`);
        yield* Effect.logInfo(`first answer through Traefik: ${seconds(started)} s`);
        const before = yield* running(api.appName);
        expect(before).toEqual([{ id: expect.any(String), bundle: api.bundleHash }]);
        const rows = (yield* DeploymentApi.all(applicationId)).length;
        expect(rows).toBe(1);

        // Unchanged: no upload, no deploy, no new container.
        const plan = yield* countingRollouts(stack.plan(declaration));
        expect(plan.result.resources.Api?.action).toBe("noop");
        expect(plan.sent).toEqual({ uploads: 0, deploys: 0 });
        started = Date.now();
        const again = yield* countingRollouts(stack.deploy(declaration));
        yield* Effect.logInfo(`unchanged deploy: ${seconds(started)} s`);
        expect(again.sent).toEqual({ uploads: 0, deploys: 0 });
        expect(again.result.api).toEqual(api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(api.appName)).toEqual(before);

        // A new version: one upload, a new label, version B served.
        setVersion(`b-${suffix}`);
        expect((yield* stack.plan(declaration)).resources.Api?.action).toBe("update");
        started = Date.now();
        const changed = yield* countingRollouts(stack.deploy(declaration));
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
        yield* stack.destroy();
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
      }).pipe(
        // The destroy gets its own five minutes, then the ledger's cleanup its
        // own; a failure of either fails the test.
        Effect.ensuring(
          Effect.gen(function* () {
            const destroyed = yield* Effect.exit(stack.destroy().pipe(Effect.timeout("5 minutes")));
            const cleaned = yield* Effect.exit(cleanLedger(opened.path));
            if (Exit.isSuccess(cleaned)) {
              yield* Effect.logInfo(`removed ${cleaned.value} built images`);
            }
            const causes = [
              ...(Exit.isFailure(destroyed) ? [destroyed.cause] : []),
              ...(Exit.isFailure(cleaned) ? [cleaned.cause] : []),
            ] as Array<Cause.Cause<unknown>>;
            if (causes.length > 0) {
              return yield* Effect.die(Cause.squash(causes.reduce((a, b) => Cause.combine(a, b))));
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                ledger = undefined;
              }),
            ),
          ),
        ),
      );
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
      let appName: string | undefined;
      let database: { readonly postgresId: string; readonly appName: string } | undefined;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const created = yield* stack.deploy(declaration(first));
        appName = created.api.appName;
        database = created.db;
        const applicationId = created.api.applicationId;
        yield* Effect.logInfo(`database, Service and first rollout: ${seconds(started)} s`);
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
        const again = yield* stack.deploy(declaration(first));
        expect(again.api).toEqual(created.api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(appName)).toEqual(before);

        // Code B: one upload, a new bundle.
        writeVersion(bindingsFixture, `b-${suffix}`);
        started = Date.now();
        const changed = yield* stack.deploy(declaration(first));
        yield* Effect.logInfo(`code change rollout: ${seconds(started)} s`);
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
        const rotated = yield* stack.deploy(declaration(second));
        yield* Effect.logInfo(`password change and rollout: ${seconds(started)} s`);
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
        yield* stack.destroy();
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
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            if (appName !== undefined) {
              const removed = yield* removeBuiltImage(appName).pipe(Effect.orDie);
              yield* Effect.logInfo(`removed ${removed} built image`);
            }
            if (database !== undefined) {
              yield* removeDatabase("postgres", database.postgresId, database.appName).pipe(
                Effect.orDie,
              );
            }
          }),
        ),
      );
    }),
  { timeout: 600_000 },
);
