import { randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@effect/vitest";
import { unzipFiles } from "alchemy/Util/zip";
import { Cause, Effect, Exit, Layer, Schedule } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Domain } from "../../src/Domain.ts";
import { Environment } from "../../src/Environment.ts";
import { SERVICE_BUNDLE_LABEL } from "../../src/internal/ServiceBundle.ts";
import { serviceReads } from "../../src/internal/ServiceDeploy.ts";
import { markerLabel } from "../../src/internal/WorkloadMarker.ts";
import { Project } from "../../src/Project.ts";
import { providers } from "../../src/Providers.ts";
import { ServiceRolloutReads } from "../../src/ServiceProvider.ts";
import {
  cleanLedger,
  type FixtureLedger,
  guardResolvedCredentials,
  liveTest,
  openLedger,
  TEST_PREFIX,
} from "./helpers.ts";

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

/** Traefik on the test instance, through the tunnel. */
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/runtime-service-live");

/** Write the version the fixture serves, in its git-ignored sibling module. */
const setVersion = (version: string) =>
  writeFileSync(
    join(fixture, "version.ts"),
    `export const version = ${JSON.stringify(version)};\n`,
  );

/**
 * GET / through Traefik with `host` as the `Host` header, on a new connection.
 * The request is aborted when the effect is interrupted, so a timeout
 * around it bounds it whatever the server sends.
 */
const traefikGet = (host: string) =>
  Effect.promise(
    (signal) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve) => {
        const failed = () => resolve({ status: -1, body: "" });
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000, signal },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("error", failed);
            response.on("aborted", failed);
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", failed);
        sent.end();
      }),
  );

/**
 * Poll Traefik until `host` answers `body`, or, with no body, until it no
 * longer routes; Traefik lags the container's health by several seconds.
 * Each request has ten seconds, and the wait three minutes, by the wall clock.
 */
const waitFor = (host: string, body: string | undefined) =>
  traefikGet(host).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.succeed({ status: -1, body: "" }),
    }),
    Effect.flatMap((answer) =>
      (body === undefined ? answer.status === 404 : answer.status === 200 && answer.body === body)
        ? Effect.succeed(answer)
        : Effect.fail(answer),
    ),
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.timeout("3 minutes"),
    Effect.orDie,
  );

/** The bundle labels of the application's running Swarm containers, and their ids. */
const running = (appName: string) =>
  Effect.gen(function* () {
    const listed = yield* DockerApi.listRunningSwarmContainers(appName);
    const inspected = yield* Effect.forEach(listed, (item) =>
      DockerApi.inspectServiceContainer(item.containerId),
    );
    return inspected.flatMap((container) =>
      container === undefined ? [] : [{ id: container.id, bundle: container.bundle }],
    );
  });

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

const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);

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
