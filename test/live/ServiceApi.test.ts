import { randomBytes } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { zipFiles } from "alchemy/Util/zip";
import { Effect, Schedule, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { mutation, query } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { apiClients } from "../../src/Providers.ts";
import { guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest({ providers: apiClients() });

// The Node image the runtime probe built, so the server has it cached.
const NODE_IMAGE =
  "node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c";

/** A one-file HTTP server whose image carries `bundle` in the Service bundle label. */
const archive = (bundle: string) =>
  zipFiles([
    {
      path: "Dockerfile",
      content: [
        `FROM ${NODE_IMAGE}`,
        "WORKDIR /app",
        `LABEL ${DockerApi.BUNDLE_LABEL}="${bundle}"`,
        'COPY ["server.mjs", "/app/server.mjs"]',
        "USER node",
        'CMD ["node", "/app/server.mjs"]',
        "",
      ].join("\n"),
    },
    {
      path: "server.mjs",
      content: [
        'import { createServer } from "node:http";',
        'const server = createServer((_, response) => response.end("ok")).listen(3000);',
        'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
        "",
      ].join("\n"),
    },
  ]);

/** Count the requests `effect` sends to `procedure`. */
const countingRequests = <A, E, R>(procedure: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    let sent = 0;
    const result = yield* effect.pipe(
      Effect.updateService(HttpClient.HttpClient, (client) =>
        HttpClient.transform(client, (response, request) => {
          if (new URL(request.url).pathname.endsWith(`/${procedure}`)) sent += 1;
          return response;
        }),
      ),
    );
    return { result, sent };
  });

const ImageLine = Schema.Struct({
  Repository: Schema.String,
  Tag: Schema.String,
  ID: Schema.String,
});

/**
 * Remove the image `<appName>:latest` the build tagged, and only that.
 * Docker refuses while the service's last container is still stopping,
 * so that is retried for a minute.
 */
const removeBuiltImage = (appName: string) =>
  Effect.gen(function* () {
    const images = yield* Dokploy.dockerImage
      .getDockerImages({})
      .pipe(query("dockerImage.getImages", Schema.Array(ImageLine)));
    const built = images.filter((line) => line.Repository === appName && line.Tag === "latest");
    yield* Effect.forEach(built, (line) =>
      Dokploy.dockerImage
        .removeDockerImage({ repository: line.Repository, tag: line.Tag, id: line.ID })
        .pipe(
          mutation("dockerImage.removeImage", Schema.Unknown),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
        ),
    );
    return built.length;
  });

test.provider(
  "uploads an archive once and reads the container it runs",
  () =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suffix = randomBytes(3).toString("hex");
      const bundle = randomBytes(32).toString("hex");
      const { project, environment } = yield* ProjectApi.create({
        name: `${TEST_PREFIX}service-api-${suffix}`,
      });
      let appName: string | undefined;
      yield* Effect.gen(function* () {
        const application = yield* ApplicationApi.create({
          name: `${TEST_PREFIX}service-api-${suffix}`,
          appName: `${TEST_PREFIX}service-api-${suffix}`,
          environmentId: environment.environmentId,
        });
        appName = application.appName;
        const { applicationId } = application;
        yield* Effect.gen(function* () {
          const created = yield* ApplicationApi.serviceDetail(applicationId);
          expect(created).toMatchObject({ applicationId, createEnvFile: true, serverId: null });

          yield* ApplicationApi.update({
            applicationId,
            buildType: "dockerfile",
            dockerfile: "Dockerfile",
            dockerContextPath: null,
            dockerBuildStage: null,
            createEnvFile: false,
          });
          const configured = yield* ApplicationApi.serviceDetail(applicationId);
          expect(configured).toMatchObject({ buildType: "dockerfile", createEnvFile: false });

          const zip = yield* archive(bundle);
          const sentAt = Date.now();
          const upload = yield* countingRequests(
            "application.dropDeployment",
            ApplicationApi.dropDeployment({ applicationId, zip }),
          );
          expect(upload).toEqual({ result: true, sent: 1 });

          const uploaded = yield* ApplicationApi.serviceDetail(applicationId);
          expect(uploaded).toMatchObject({
            sourceType: "drop",
            buildType: "dockerfile",
            createEnvFile: false,
            hasBuildArgs: false,
            hasBuildSecrets: false,
          });
          expect(uploaded.dropBuildPath ?? "").toBe("");

          const row = yield* DeploymentApi.all(applicationId).pipe(
            Effect.flatMap((rows) =>
              rows.length === 1 && rows[0]!.status !== "running"
                ? Effect.succeed(rows[0]!)
                : Effect.fail("not finished" as const),
            ),
            Effect.retry({ schedule: Schedule.spaced("1 second"), times: 180 }),
          );
          expect(row).toMatchObject({ title: "Manual deployment", status: "done" });

          // Swarm starts the task after the row is final.
          const container = yield* DockerApi.listRunningSwarmContainers(application.appName).pipe(
            Effect.flatMap((listed) =>
              listed.length === 1
                ? DockerApi.inspectServiceContainer(listed[0]!.containerId)
                : Effect.succeed(undefined),
            ),
            Effect.flatMap((inspected) =>
              inspected?.status === "running" && inspected.bundle === bundle
                ? Effect.succeed(inspected)
                : Effect.fail("not running" as const),
            ),
            Effect.retry({ schedule: Schedule.spaced("1 second"), times: 120 }),
          );
          const runningAfter = Date.now() - sentAt;
          expect(container).toMatchObject({
            status: "running",
            bundle,
            applicationId,
            serviceName: application.appName,
            health: undefined,
          });
          expect(container.image).toMatch(/^sha256:[0-9a-f]{64}$/);
          expect(container.id).toMatch(/^[0-9a-f]{64}$/);

          // The container's Swarm labels name the service and its running task.
          const resolved = yield* DockerApi.resolveService({
            applicationId,
            appName: application.appName,
            neverDeployed: false,
          });
          expect(resolved._tag).toBe("Found");
          expect(resolved._tag === "Found" ? resolved.service.id : undefined).toBe(
            container.serviceId,
          );
          const running = (yield* DockerApi.tasks(application.appName)).filter(
            (task) => task.desired === "running",
          );
          expect(running).toHaveLength(1);
          expect(container.taskId?.startsWith(running[0]!.taskId)).toBe(true);
          yield* Effect.logInfo(`upload to running container: ${runningAfter} ms`);
        }).pipe(
          Effect.ensuring(
            ApplicationApi.remove(applicationId).pipe(
              Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
              Effect.orDie,
            ),
          ),
        );
      }).pipe(
        Effect.ensuring(
          ProjectApi.remove(project.projectId).pipe(
            Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
            Effect.orDie,
          ),
        ),
        Effect.ensuring(
          Effect.suspend(() =>
            appName === undefined ? Effect.void : removeBuiltImage(appName).pipe(Effect.orDie),
          ),
        ),
      );
    }),
  { timeout: 600_000 },
);
