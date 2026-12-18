import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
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
import { readTargetRecord } from "../guard.ts";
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
  extra: Partial<
    Pick<RolloutInput<E, R>, "config" | "afterBaseline" | "serviceId" | "settle" | "timeout">
  > = {},
) =>
  Effect.gen(function* () {
    const live = yield* ApplicationApi.one(application.applicationId);
    // This test made the application and is its only writer, so no row
    // means it was never deployed.
    const neverDeployed = (yield* DeploymentApi.all(application.applicationId)).length === 0;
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
      neverDeployed,
      timeout: "2 minutes",
      settle: "3 seconds",
      // What the row holds, which the deploy runs; env and ports are not checked.
      config: {
        command: live.command,
        args: live.args,
        resources: {
          memoryLimit: live.memoryLimit,
          memoryReservation: live.memoryReservation,
          cpuLimit: live.cpuLimit,
          cpuReservation: live.cpuReservation,
        },
        env: undefined,
        ports: undefined,
        removedPorts: [],
        swarm: undefined,
        labels: undefined,
      },
      ...extra,
    });
  }).pipe(withApplicationLock(ORIGIN, application.applicationId));

/** The application's Swarm service, or `undefined` when none is found. */
const serviceOf = (application: ApplicationApi.ApplicationRow) =>
  Effect.map(
    DockerApi.resolveService({ ...application, neverDeployed: false }, DockerApi.LOCAL),
    (resolved) => (resolved._tag === "Found" ? resolved.service : undefined),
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
              removedPorts: [],
              swarm: undefined,
              labels: undefined,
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
        const service = yield* serviceOf(application);
        expect(service === undefined ? undefined : Redacted.value(service.args)).toEqual([
          "--port",
          "8080",
        ]);
      }),
    ),
  { timeout: 180_000 },
);

test.provider(
  "verifies a healthy whoami deployment and reports a failed update as rolled back",
  () =>
    withApplication("rollback", "traefik/whoami:v1.10", {}, (application) =>
      Effect.gen(function* () {
        const { applicationId } = application;
        const result = yield* deploy(application, "traefik/whoami:v1.10");
        expect(result.title).toMatch(/^alchemy-[0-9a-f]{16}$/);
        expect(result.forceUpdate).toBe(0);
        expect(result.taskIds).toHaveLength(1);
        const service = yield* serviceOf(application);
        expect(service).toMatchObject({
          forceUpdate: 0,
          image: "traefik/whoami:v1.10",
          replicas: 1,
        });

        yield* ApplicationApi.saveDockerProvider({ applicationId, dockerImage: "busybox:1.37" });
        yield* ApplicationApi.update({ applicationId, command: "false" });
        const error = yield* failure(deploy(application, "busybox:1.37"));
        // Before v0.31.8 Dokploy marked the row done without waiting for Swarm.
        const earlyDone = ["v0.31.4", "v0.31.5", "v0.31.6", "v0.31.7"].includes(
          readTargetRecord().dokployVersion,
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentFailed",
          reason: "rolled-back",
          status: earlyDone ? "done" : "error",
        });
        expect((yield* serviceOf(application))?.image).toBe("traefik/whoami:v1.10");
      }),
    ),
  { timeout: 300_000 },
);

test.provider(
  "reports a competing deploy that finishes before ours as ambiguous",
  () =>
    withApplication("competitor", "traefik/whoami:v1.10", {}, (application) =>
      Effect.gen(function* () {
        const { applicationId } = application;
        // Another writer deploys after our baseline and its row is done
        // before ours is sent.
        const competitor = Effect.gen(function* () {
          yield* ApplicationApi.deploy({
            applicationId,
            title: `${TEST_PREFIX}competitor`,
            description: "another writer",
          });
          while (true) {
            const rows = yield* DeploymentApi.all(applicationId);
            const row = rows.find((item) => item.title === `${TEST_PREFIX}competitor`);
            if (row !== undefined && row.status !== "running") return row;
            yield* Effect.sleep("500 millis");
          }
        });
        let competitorId: string | undefined;
        const error = yield* failure(
          deploy(application, "traefik/whoami:v1.10", {
            afterBaseline: Effect.map(competitor, (row) => {
              competitorId = row.deploymentId;
            }),
          }),
        );
        expect(competitorId).toEqual(expect.any(String));
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentAmbiguous",
          cause: "competing-deploy",
          competitorDeploymentIds: [competitorId],
        });
      }),
    ),
  { timeout: 300_000 },
);

test.provider(
  "verifies a Git build through the stored service id, then through its tasks",
  () =>
    withApplication("git", "traefik/whoami:v1.10", {}, (application) =>
      Effect.gen(function* () {
        const { applicationId, appName } = application;
        yield* ApplicationApi.update({
          applicationId,
          sourceType: "git",
          customGitUrl: "https://github.com/traefik/whoami.git",
          customGitBranch: "master",
          customGitBuildPath: "/",
          enableSubmodules: false,
          buildType: "dockerfile",
          dockerfile: "Dockerfile",
          dockerContextPath: null,
          dockerBuildStage: null,
          createEnvFile: false,
        });
        const live = yield* ApplicationApi.one(applicationId);
        expect(live).toMatchObject({
          sourceType: "git",
          customGitUrl: { _tag: "Accepted", url: "https://github.com/traefik/whoami.git" },
          buildType: "dockerfile",
          createEnvFile: false,
        });
        // The overwrite of our row with the commit follows the final status.
        const git = { timeout: "8 minutes", settle: "10 seconds" } as const;
        const image = `${appName}:latest`;
        const first = yield* deploy(application, image, git);
        expect(first.forceUpdate).toBe(0);
        expect(first.commit).toMatch(/^[0-9a-f]{40}$/);
        const rows = yield* DeploymentApi.all(applicationId);
        expect(rows.find((row) => row.deploymentId === first.deploymentId)?.title).not.toBe(
          first.title,
        );
        // The name now reads the built image, so only an id finds the service.
        const stored = yield* deploy(application, image, { ...git, serviceId: first.serviceId });
        expect(stored).toMatchObject({ forceUpdate: 1, serviceId: first.serviceId });
        const cleared = yield* deploy(application, image, git);
        expect(cleared).toMatchObject({ forceUpdate: 2, serviceId: first.serviceId });
      }),
    ),
  { timeout: 1_800_000 },
);
