import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { Domain } from "../../src/Domain.ts";
import { Environment } from "../../src/Environment.ts";
import { Project } from "../../src/Project.ts";
import { guardResolvedCredentials, liveTest, removeBuiltImage, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

/** Traefik on the test instance, through the tunnel. */
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

const fixture = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/runtime-service");

/** Write the version the fixture serves, in its git-ignored sibling module. */
const setVersion = (version: string) =>
  writeFileSync(
    join(fixture, "version.ts"),
    `export const version = ${JSON.stringify(version)};\n`,
  );

/** GET / through Traefik with `host` as the `Host` header, on a new connection. */
const traefikGet = (host: string) =>
  Effect.promise(
    () =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve) => {
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000 },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", () => resolve({ status: -1, body: "" }));
        sent.end();
      }),
  );

/**
 * Poll Traefik until `host` answers `body`, or, with no body, until it no
 * longer routes; Traefik lags the container's health by several seconds.
 */
const waitFor = (host: string, body: string | undefined) =>
  traefikGet(host).pipe(
    Effect.flatMap((answer) =>
      (body === undefined ? answer.status === 404 : answer.status === 200 && answer.body === body)
        ? Effect.succeed(answer)
        : Effect.fail(answer),
    ),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 90 }),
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
        () => import("../fixtures/runtime-service/main.ts"),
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
      let appName: string | undefined;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const first = yield* stack.deploy(declaration);
        appName = first.api.appName;
        const applicationId = first.api.applicationId;
        yield* Effect.logInfo(`create and first rollout: ${seconds(started)} s`);
        started = Date.now();
        yield* waitFor(host, `version:a-${suffix}`);
        yield* Effect.logInfo(`first answer through Traefik: ${seconds(started)} s`);
        const before = yield* running(first.api.appName);
        expect(before).toEqual([{ id: expect.any(String), bundle: first.api.bundleHash }]);
        const rows = (yield* DeploymentApi.all(applicationId)).length;
        expect(rows).toBe(1);

        // Unchanged: no upload, no new container.
        expect((yield* stack.plan(declaration)).resources.Api?.action).toBe("noop");
        started = Date.now();
        const again = yield* stack.deploy(declaration);
        yield* Effect.logInfo(`unchanged deploy: ${seconds(started)} s`);
        expect(again.api).toEqual(first.api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(first.api.appName)).toEqual(before);

        // A new version: one upload, a new label, version B served.
        setVersion(`b-${suffix}`);
        expect((yield* stack.plan(declaration)).resources.Api?.action).toBe("update");
        started = Date.now();
        const changed = yield* stack.deploy(declaration);
        yield* Effect.logInfo(`code change rollout: ${seconds(started)} s`);
        expect(changed.api.applicationId).toBe(applicationId);
        expect(changed.api.bundleHash).not.toBe(first.api.bundleHash);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 1);
        const after = yield* running(first.api.appName);
        expect(after).toEqual([{ id: expect.any(String), bundle: changed.api.bundleHash }]);
        expect(after[0]!.id).not.toBe(before[0]!.id);
        yield* waitFor(host, `version:b-${suffix}`);
        expect(changed.route.domainId).toBe(first.route.domainId);

        started = Date.now();
        yield* stack.destroy();
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        yield* waitFor(host, undefined);
        expect(
          yield* DomainApi.one(first.route.domainId).pipe(
            Effect.catchTag("Dokploy.DomainNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(
          yield* ApplicationApi.serviceDetail(applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(
          yield* ProjectApi.one(first.project.projectId).pipe(
            Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            appName === undefined
              ? Effect.void
              : stack.destroy().pipe(
                  Effect.ignore,
                  Effect.andThen(removeBuiltImage(appName)),
                  Effect.tap((removed) => Effect.logInfo(`removed ${removed} built image`)),
                  Effect.orDie,
                ),
          ),
        ),
      );
    }),
  { timeout: 600_000 },
);
