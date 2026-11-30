import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as ProjectApi from "../../src/api/project.ts";
import {
  drain,
  dokployReads,
  rollout,
  withApplicationLock,
  type RolloutInput,
} from "../../src/internal/Deploy.ts";
import { apiClients } from "../../src/Providers.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest({ providers: apiClients() });

const ORIGIN = "live-deploy-test";

/**
 * Make a project with one application on `image`, run `body` on it, and
 * delete both whatever happens.
 */
const withApplication = <A, E, R>(
  suffix: string,
  image: string,
  settings: { readonly command?: string },
  body: (application: ApplicationApi.ApplicationRow) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}deploy-${suffix}`,
    });
    return yield* Effect.gen(function* () {
      const application = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}${suffix}`,
        appName: `${TEST_PREFIX}${suffix}`,
        environmentId: environment.environmentId,
      });
      return yield* Effect.gen(function* () {
        yield* ApplicationApi.saveDockerProvider({
          applicationId: application.applicationId,
          dockerImage: image,
        });
        if (settings.command !== undefined) {
          yield* ApplicationApi.update({
            applicationId: application.applicationId,
            command: settings.command,
          });
        }
        return yield* body(application);
      }).pipe(
        Effect.ensuring(
          ApplicationApi.remove(application.applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
            Effect.orDie,
          ),
        ),
      );
    }).pipe(Effect.ensuring(ProjectApi.remove(project.projectId).pipe(Effect.orDie)));
  });

const deploy = <E = never, R = never>(
  application: ApplicationApi.ApplicationRow,
  image: string,
  extra: Pick<RolloutInput<E, R>, "config" | "afterBaseline"> = {},
) =>
  Effect.gen(function* () {
    const drained = yield* drain(dokployReads, {
      applicationId: application.applicationId,
      queueTimeout: "2 minutes",
    });
    return yield* rollout(dokployReads, drained, {
      applicationId: application.applicationId,
      appName: application.appName,
      logicalId: "Web",
      image,
      replicas: 1,
      timeout: "2 minutes",
      settle: "3 seconds",
      ...extra,
    });
  }).pipe(withApplicationLock(ORIGIN, application.applicationId));

test.provider(
  "deploys whoami and returns its row once the new task runs",
  () =>
    withApplication("healthy", "traefik/whoami:v1.10", {}, (application) =>
      Effect.gen(function* () {
        const result = yield* deploy(application, "traefik/whoami:v1.10");
        expect(result.title).toMatch(/^alchemy-[0-9a-f]{16}$/);
        expect(result.forceUpdate).toBe(0);
        expect(result.taskIds).toHaveLength(1);
        const service = yield* DockerApi.service(application.appName);
        expect(service).toMatchObject({
          forceUpdate: 0,
          image: "traefik/whoami:v1.10",
          replicas: 1,
        });
      }),
    ),
  { timeout: 180_000 },
);

test.provider(
  "fails a missing image tag with the row's error status",
  () =>
    withApplication("missing", "traefik/whoami:no-such-tag", {}, (application) =>
      Effect.gen(function* () {
        const error = yield* failure(deploy(application, "traefik/whoami:no-such-tag"));
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentFailed",
          reason: "deployment-error",
          status: "error",
        });
      }),
    ),
  { timeout: 180_000 },
);

test.provider(
  "fails an image that exits at once as a crash loop",
  () =>
    withApplication("exit", "busybox:1.37", { command: "false" }, (application) =>
      Effect.gen(function* () {
        const error = yield* failure(deploy(application, "busybox:1.37"));
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentFailed",
          reason: "crash-loop",
          status: "done",
          exitCode: 1,
        });
      }),
    ),
  { timeout: 180_000 },
);

test.provider(
  "fails a deploy that runs arguments written after the config as a config change",
  () =>
    withApplication("args", "traefik/whoami:v1.10", {}, (application) =>
      Effect.gen(function* () {
        const { applicationId } = application;
        const error = yield* failure(
          deploy(application, "traefik/whoami:v1.10", {
            config: {
              command: null,
              args: null,
              resources: {
                memoryLimit: null,
                memoryReservation: null,
                cpuLimit: null,
                cpuReservation: null,
              },
              env: undefined,
              ports: undefined,
            },
            // A dashboard edit after this deploy wrote its config; the job
            // Dokploy runs reads the row and deploys the edit.
            afterBaseline: Effect.asVoid(
              ApplicationApi.update({ applicationId, args: ["--port", "8080"] }),
            ),
          }),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentFailed",
          reason: "config-changed",
          status: "done",
        });
        expect((yield* DockerApi.service(application.appName))?.args).toEqual(["--port", "8080"]);
      }),
    ),
  { timeout: 180_000 },
);
