import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import * as ApplicationApi from "../src/api/application.ts";
import * as DockerApi from "../src/api/docker.ts";
import { failAgainst, fakeDokploy, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { secretTrail } from "./secretTrail.ts";

const CANARY = "alchemy-test-service-canary-7f3e";
const APPLICATION_ID = "lySGHzqIArLAgad6JqCs5";
const ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...Array.from({ length: 18 }, () => 0)]);

const drop = () => ApplicationApi.dropDeployment({ applicationId: APPLICATION_ID, zip: ZIP });

/** Send one upload against a fake that always answers `reply`, and count what it received. */
const upload = (reply: Reply) =>
  Effect.gen(function* () {
    const fake = fakeDokploy({ "application.dropDeployment": reply });
    const exit = yield* Effect.exit(Effect.provide(drop(), fake.layer));
    return { exit, calls: fake.calls, forms: fake.forms };
  });

const failureOf = (exit: { readonly _tag: string; readonly cause?: unknown }) =>
  exit._tag === "Failure" ? JSON.parse(JSON.stringify(exit.cause)) : undefined;

describe("application.dropDeployment", () => {
  it.effect("sends the archive in one multipart request and accepts true", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "application.dropDeployment": fixtureReply(
          "runtime/request/application.dropDeployment.upload",
        ),
      });
      const accepted = yield* Effect.provide(drop(), fake.layer);
      expect(accepted).toBe(true);
      expect(fake.calls).toEqual({ "application.dropDeployment": 1 });
      expect(fake.bodies).toEqual({});
      expect(fake.forms["application.dropDeployment"]).toEqual([
        [
          { name: "applicationId", fileBytes: undefined },
          { name: "zip", fileBytes: ZIP.byteLength },
        ],
      ]);
    }),
  );

  it.effect("sends a 500 once: the upload is never retried", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "application.dropDeployment": fixtureReply(
          "runtime/request/application.dropDeployment.bad-archive",
        ),
      });
      const sending = yield* Effect.forkChild(Effect.exit(Effect.provide(drop(), fake.layer)));
      // Long enough for every retry the SDK's default policy would make.
      yield* TestClock.adjust("1 hour");
      const exit = yield* Fiber.join(sending);
      expect(fake.calls).toEqual({ "application.dropDeployment": 1 });
      expect(exit).toMatchObject({
        _tag: "Failure",
        cause: {
          reasons: [
            {
              error: {
                _tag: "Dokploy.RequestFailed",
                operation: "application.dropDeployment",
                reason: "InternalServerError",
              },
            },
          ],
        },
      });
    }),
  );

  it.effect("fails on a success that is not true, after one request", () =>
    Effect.gen(function* () {
      for (const body of [false, {}, "ok", null]) {
        const { exit, calls } = yield* upload({
          status: 200,
          body,
          contentType: "application/json",
        });
        expect(calls).toEqual({ "application.dropDeployment": 1 });
        expect(exit).toMatchObject({
          _tag: "Failure",
          cause: { reasons: [{ error: { _tag: "Dokploy.UnexpectedResponse", path: "$" } }] },
        });
      }
    }),
  );

  it.effect("reads Dokploy's 404 as a missing application and a proxy's as a failed request", () =>
    Effect.gen(function* () {
      const missing = yield* failAgainst(
        "application.dropDeployment",
        fixtureReply("runtime/request/application.dropDeployment.not-found"),
        drop(),
      );
      expect(missing).toMatchObject({
        _tag: "Dokploy.ApplicationNotFound",
        applicationId: APPLICATION_ID,
      });
      const proxy = yield* failAgainst(
        "application.dropDeployment",
        { status: 404, body: "<html>404 Not Found</html>" },
        drop(),
      );
      expect(proxy).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
    }),
  );

  it.effect("fails once, without Dokploy's text, on a refused request", () =>
    Effect.gen(function* () {
      const replies: ReadonlyArray<readonly [Reply, string]> = [
        [fixtureReply("runtime/request/application.dropDeployment.missing-zip"), "BadRequest"],
        [
          fixtureReply("runtime/request/application.dropDeployment.missing-application-id"),
          "BadRequest",
        ],
        [
          { status: 411, body: { message: `Content-Length required ${CANARY}` } },
          "UnknownDokployError",
        ],
        [{ status: 413, body: { message: `Payload too large ${CANARY}` } }, "UnknownDokployError"],
        [{ status: 413, body: `<html>${CANARY}</html>` }, "UnknownDokployError"],
        [{ status: 403, body: { message: CANARY, code: "FORBIDDEN" } }, "Forbidden"],
      ];
      for (const [reply, reason] of replies) {
        const { exit, calls } = yield* upload(reply);
        expect(calls).toEqual({ "application.dropDeployment": 1 });
        expect(failureOf(exit)).toMatchObject({
          reasons: [{ error: { _tag: "Dokploy.RequestFailed", reason } }],
        });
        expect(JSON.stringify(failureOf(exit))).not.toContain(CANARY);
      }
    }),
  );
});

// `application.one` for an uploaded Dockerfile application, as the runtime
// probe's fixture records its fields: the columns a Service reads ...
const SERVICE_COLUMNS = {
  applicationId: APPLICATION_ID,
  name: "alchemy-test-runtime-dockerfile",
  appName: "alchemy-test-runtime-dockerfile-k2m9xq",
  description: "",
  environmentId: "env-1",
  environment: {
    environmentId: "env-1",
    name: "production",
    description: "",
    createdAt: "2026-12-03T18:40:00.000Z",
    env: `ENV_SECRET=${CANARY}`,
    projectId: "project-1",
    isDefault: true,
    project: {
      projectId: "project-1",
      name: "alchemy-test-runtime",
      description: "",
      createdAt: "2026-12-03T18:40:00.000Z",
      organizationId: "org-1",
      env: `PROJECT_SECRET=${CANARY}`,
    },
  },
  serverId: null,
  buildServerId: null,
  applicationStatus: "done",
  sourceType: "drop",
  dropBuildPath: "",
  dockerImage: null,
  customGitUrl: null,
  repository: null,
  githubId: null,
  gitlabId: null,
  giteaId: null,
  bitbucketId: null,
  registryId: null,
  buildRegistryId: null,
  rollbackRegistryId: null,
  buildType: "dockerfile",
  dockerfile: "Dockerfile",
  dockerContextPath: null,
  dockerBuildStage: null,
  publishDirectory: null,
  createEnvFile: false,
  cleanCache: false,
  buildArgs: "",
  buildSecrets: "",
  env: `TOKEN=${CANARY}`,
  command: null,
  args: null,
  autoDeploy: true,
  triggerType: "push",
  isPreviewDeploymentsActive: false,
  rollbackActive: false,
  replicas: 1,
  labelsSwarm: null,
  healthCheckSwarm: null,
  restartPolicySwarm: null,
  placementSwarm: null,
  updateConfigSwarm: null,
  rollbackConfigSwarm: null,
  modeSwarm: null,
  networkSwarm: null,
  stopGracePeriodSwarm: null,
  endpointSpecSwarm: null,
  shmSize: null,
  logDriverSwarm: null,
  ulimitsSwarm: null,
  detachDokployNetwork: false,
  networkIds: [],
  mounts: [],
  ports: [],
};

// ... and the rest, which it never reads. Each holds the canary where its
// type allows one.
const OTHER_COLUMNS = {
  previewEnv: `PREVIEW=${CANARY}`,
  watchPaths: null,
  previewBuildArgs: CANARY,
  previewBuildSecrets: CANARY,
  previewLabels: [CANARY],
  previewWildcard: null,
  previewPort: 3000,
  previewHttps: false,
  previewPath: "/",
  previewCertificateType: "none",
  previewCustomCertResolver: null,
  previewLimit: 3,
  previewForwardAuthEnabled: false,
  previewRequireCollaboratorPermissions: true,
  memoryReservation: null,
  memoryLimit: null,
  cpuReservation: null,
  cpuLimit: null,
  title: null,
  enabled: null,
  subtitle: null,
  icon: null,
  refreshToken: CANARY,
  owner: null,
  branch: null,
  buildPath: "/",
  gitlabProjectId: null,
  gitlabRepository: null,
  gitlabOwner: null,
  gitlabBranch: null,
  gitlabBuildPath: "/",
  gitlabPathNamespace: null,
  giteaRepository: null,
  giteaOwner: null,
  giteaBranch: null,
  giteaBuildPath: "/",
  bitbucketRepository: null,
  bitbucketRepositorySlug: null,
  bitbucketOwner: null,
  bitbucketBranch: null,
  bitbucketBuildPath: "/",
  username: null,
  password: CANARY,
  registryUrl: null,
  customGitBranch: null,
  customGitBuildPath: null,
  customGitSSHKeyId: null,
  enableSubmodules: false,
  railpackVersion: null,
  herokuVersion: null,
  isStaticSpa: false,
  createdAt: "2026-12-03T18:40:00.000Z",
  domains: [{ domainId: "d1", host: `${CANARY}.invalid` }],
  deployments: [{ deploymentId: "dep-1", title: CANARY, errorMessage: CANARY }],
  redirects: [],
  security: [{ username: "u", password: CANARY }],
  gitlab: null,
  github: null,
  bitbucket: null,
  gitea: null,
  server: null,
  previewDeployments: [],
  registry: null,
  buildRegistry: null,
  rollbackRegistry: null,
  hasGitProviderAccess: true,
  unauthorizedProvider: null,
};

const serviceApp = (change: (body: any) => void = () => {}): Reply => {
  const body: any = structuredClone({ ...SERVICE_COLUMNS, ...OTHER_COLUMNS });
  change(body);
  return { status: 200, body };
};

const readService = (reply: Reply) =>
  Effect.provide(
    ApplicationApi.serviceDetail(APPLICATION_ID),
    fakeDokploy({ "application.one": reply }).layer,
  );

describe("application.one before a Service's delete", () => {
  it.effect("keeps where the row is, its names, labels and domains", () =>
    Effect.gen(function* () {
      const reply = serviceApp((body) => {
        body.serverId = "srv-1";
        body.labelsSwarm = { "run.alchemy.marker": "m" };
        body.domains = [
          { domainId: "d1", host: "a.invalid", https: false, certificateType: "none", port: 3000 },
        ];
      });
      const detail = yield* Effect.provide(
        ApplicationApi.serviceDeleteDetail(APPLICATION_ID),
        fakeDokploy({ "application.one": reply }).layer,
      );
      expect(detail).toEqual({
        applicationId: APPLICATION_ID,
        name: "alchemy-test-runtime-dockerfile",
        appName: "alchemy-test-runtime-dockerfile-k2m9xq",
        description: "",
        environmentId: "env-1",
        environment: { projectId: "project-1", project: { organizationId: "org-1" } },
        serverId: "srv-1",
        labelsSwarm: { "run.alchemy.marker": "m" },
        domains: [{ domainId: "d1", host: "a.invalid", https: false, certificateType: "none" }],
      });
    }),
  );
});

describe("application.one for a Service", () => {
  it.effect("keeps only the columns a Service checks", () =>
    Effect.gen(function* () {
      const detail = yield* readService(serviceApp());
      const { env, ...rest } = detail;
      expect(env === null ? null : Redacted.value(env)).toBe(`TOKEN=${CANARY}`);
      expect(rest).toEqual({
        applicationId: APPLICATION_ID,
        name: "alchemy-test-runtime-dockerfile",
        appName: "alchemy-test-runtime-dockerfile-k2m9xq",
        description: "",
        environmentId: "env-1",
        environment: { projectId: "project-1", project: { organizationId: "org-1" } },
        serverId: null,
        buildServerId: null,
        applicationStatus: "done",
        sourceType: "drop",
        dropBuildPath: "",
        hasDockerImage: false,
        hasCustomGitUrl: false,
        hasRepository: false,
        githubId: null,
        gitlabId: null,
        giteaId: null,
        bitbucketId: null,
        registryId: null,
        buildRegistryId: null,
        rollbackRegistryId: null,
        buildType: "dockerfile",
        dockerfile: "Dockerfile",
        dockerContextPath: null,
        dockerBuildStage: null,
        publishDirectory: null,
        createEnvFile: false,
        cleanCache: false,
        hasBuildArgs: false,
        hasBuildSecrets: false,
        command: null,
        args: null,
        autoDeploy: true,
        triggerType: "push",
        isPreviewDeploymentsActive: false,
        rollbackActive: false,
        replicas: 1,
        labelsSwarm: null,
        hasHealthCheckSwarm: false,
        hasRestartPolicySwarm: false,
        hasPlacementSwarm: false,
        hasUpdateConfigSwarm: false,
        hasRollbackConfigSwarm: false,
        hasModeSwarm: false,
        hasNetworkSwarm: false,
        hasStopGracePeriodSwarm: false,
        hasEndpointSpecSwarm: false,
        hasUlimitsSwarm: false,
        hasShmSize: false,
        hasLogDriverSwarm: false,
        detachDokployNetwork: false,
        networkCount: 0,
        mountCount: 0,
        portCount: 0,
      });
    }),
  );

  it.effect("reads secret-bearing and override columns only as set or not", () =>
    Effect.gen(function* () {
      const detail = yield* readService(
        serviceApp((body) => {
          body.dockerImage = `registry.invalid/${CANARY}:latest`;
          body.customGitUrl = `https://${CANARY}@git.invalid/repo.git`;
          body.repository = CANARY;
          body.buildArgs = `ARG=${CANARY}`;
          body.buildSecrets = `SECRET=${CANARY}`;
          body.healthCheckSwarm = { Test: ["CMD", CANARY] };
          body.restartPolicySwarm = { Condition: "any" };
          body.placementSwarm = { Constraints: [CANARY] };
          body.updateConfigSwarm = { Parallelism: 1 };
          body.rollbackConfigSwarm = { Parallelism: 1 };
          body.modeSwarm = { Global: {} };
          body.networkSwarm = [{ Target: CANARY }];
          body.stopGracePeriodSwarm = 0;
          body.endpointSpecSwarm = { Mode: "dnsrr" };
          body.ulimitsSwarm = [{ Name: "nofile", Soft: 1, Hard: 2 }];
          body.shmSize = "67108864";
          body.logDriverSwarm = { Name: CANARY };
          body.networkIds = [CANARY, "n2"];
          body.mounts = [{ type: "file", content: CANARY }];
          body.ports = [{ publishedPort: 8080, targetPort: 3000 }];
          body.detachDokployNetwork = true;
        }),
      );
      expect(detail).toMatchObject({
        hasDockerImage: true,
        hasCustomGitUrl: true,
        hasRepository: true,
        hasBuildArgs: true,
        hasBuildSecrets: true,
        hasHealthCheckSwarm: true,
        hasRestartPolicySwarm: true,
        hasPlacementSwarm: true,
        hasUpdateConfigSwarm: true,
        hasRollbackConfigSwarm: true,
        hasModeSwarm: true,
        hasNetworkSwarm: true,
        hasStopGracePeriodSwarm: true,
        hasEndpointSpecSwarm: true,
        hasUlimitsSwarm: true,
        hasShmSize: true,
        hasLogDriverSwarm: true,
        detachDokployNetwork: true,
        networkCount: 2,
        mountCount: 1,
        portCount: 1,
      });
      expect(JSON.stringify(detail)).not.toContain(CANARY);
    }),
  );

  it.effect("refuses a response that leaves out any column it reads", () =>
    Effect.gen(function* () {
      for (const key of Object.keys(SERVICE_COLUMNS)) {
        const error = yield* Effect.flip(
          readService(
            serviceApp((body) => {
              delete body[key];
            }),
          ),
        );
        expect({ key, error }).toMatchObject({
          key,
          error: { _tag: "Dokploy.UnexpectedResponse", path: `$.${key}` },
        });
      }
    }),
  );

  it.effect("reads a missing application as missing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        readService(refusal("application.one", 404, "Service not found")),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotFound" });
    }),
  );
});

const FULL_ID = "43f61a1f35f9" + "0123456789abcdef".repeat(3) + "0123";
const IMAGE_ID = "sha256:d7b36258e39bfaca1a723d1a96d598cc72383a053e79d3e1b34811754981fece";
const BUNDLE = "5d41402abc4b2a76b9719d911017c592".repeat(2);

// `docker inspect` of a running Service container, shaped like
// `runtime/identity/docker.getConfig.upload-2-container.json`, with the
// labels Docker and Dokploy add. Every field it does not read holds the
// canary where its type allows one.
const containerBody = (change: (body: any) => void = () => {}) => {
  const body: any = {
    Id: FULL_ID,
    Created: "2026-12-03T18:47:30.100000000Z",
    Path: "docker-entrypoint.sh",
    Args: ["node", CANARY],
    State: {
      Status: "running",
      Running: true,
      Paused: false,
      Restarting: false,
      OOMKilled: false,
      Dead: false,
      Pid: 4242,
      ExitCode: 0,
      Error: CANARY,
      StartedAt: "2026-12-03T18:47:31.300709329Z",
      FinishedAt: "0001-01-01T00:00:00Z",
      Health: {
        Status: "healthy",
        FailingStreak: 0,
        Log: [{ ExitCode: 0, Output: CANARY }],
      },
    },
    Image: IMAGE_ID,
    Name: `/${CANARY}`,
    RestartCount: 0,
    HostConfig: { NetworkMode: "default", Binds: [CANARY] },
    Mounts: [{ Type: "bind", Source: CANARY, Destination: "/data" }],
    Config: {
      Hostname: "43f61a1f35f9",
      Env: [`TOKEN=${CANARY}`, "PORT=3000"],
      Cmd: ["node", "/app/index.mjs", CANARY],
      Image: "alchemy-test-runtime-identity-vvdq8p:latest",
      Labels: {
        [DockerApi.BUNDLE_LABEL]: BUNDLE,
        "dokploy.application.id": APPLICATION_ID,
        "com.docker.swarm.service.id": "mwdf7g9qsai5j2cqyzr7gfi4k",
        "com.docker.swarm.service.name": "alchemy-test-runtime-identity-vvdq8p",
        "com.docker.swarm.task.id": "8t7wpyaj44y9ke1684css4kl1",
        "com.docker.swarm.task.name":
          "alchemy-test-runtime-identity-vvdq8p.1.8t7wpyaj44y9ke1684css4kl1",
        "user.secret": CANARY,
      },
    },
  };
  change(body);
  return body;
};

const inspectReply = (body: unknown): Reply => ({ status: 200, body });

const inspect = (reply: Reply, containerId = "43f61a1f35f9") =>
  Effect.provide(
    DockerApi.inspectServiceContainer(containerId, DockerApi.LOCAL),
    fakeDokploy({ "docker.getConfig": reply }).layer,
  );

const fixtureSample = (name: string) => fixtureReply(name).body as any;

describe("docker reads for a Service", () => {
  it.effect("lists the running containers of the Swarm service by app name", () =>
    Effect.gen(function* () {
      const reply = fixtureReply("runtime/identity/docker.getContainersByAppLabel.upload-2");
      const [running] = reply.body as ReadonlyArray<{ containerId: string; name: string }>;
      // The app name is the container name up to its task slot.
      const appName = running!.name.slice(0, running!.name.indexOf("."));
      const asked: Array<Record<string, string>> = [];
      const fake = fakeDokploy({
        "docker.getContainersByAppLabel": (url) => {
          asked.push(Object.fromEntries(url.searchParams));
          return reply;
        },
      });
      const listed = yield* Effect.provide(
        DockerApi.listRunningSwarmContainers(appName, DockerApi.LOCAL),
        fake.layer,
      );
      expect(asked).toEqual([{ appName, type: "swarm" }]);
      expect(listed).toEqual([
        { containerId: running!.containerId, name: running!.name, state: "running" },
      ]);
    }),
  );

  it.effect("lists nothing for an empty answer and refuses a line without an id", () =>
    Effect.gen(function* () {
      const list = (reply: Reply) =>
        Effect.provide(
          DockerApi.listRunningSwarmContainers("app", DockerApi.LOCAL),
          fakeDokploy({ "docker.getContainersByAppLabel": reply }).layer,
        );
      expect(yield* list({ status: 200, body: [] })).toEqual([]);
      expect(yield* list({ status: 200, body: "", contentType: "application/json" })).toEqual([]);
      const malformed = yield* Effect.flip(
        list({
          status: 200,
          body: [{ containerId: "No container id", name: "app.1.x", state: "running" }],
        }),
      );
      expect(malformed).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        path: "$[0].containerId",
      });
      const missingState = yield* Effect.flip(
        list({ status: 200, body: [{ containerId: "43f61a1f35f9", name: "app.1.x" }] }),
      );
      expect(missingState).toMatchObject({ _tag: "Dokploy.UnexpectedResponse" });
    }),
  );

  it.effect("inspects a container down to its id, image id, labels and state", () =>
    Effect.gen(function* () {
      const container = yield* inspect(inspectReply(containerBody()));
      expect(container).toEqual({
        id: FULL_ID,
        image: IMAGE_ID,
        status: "running",
        health: "healthy",
        startedAt: Date.parse("2026-12-03T18:47:31.300709329Z"),
        restartCount: 0,
        bundle: BUNDLE,
        applicationId: APPLICATION_ID,
        serviceId: "mwdf7g9qsai5j2cqyzr7gfi4k",
        serviceName: "alchemy-test-runtime-identity-vvdq8p",
        taskId: "8t7wpyaj44y9ke1684css4kl1",
      });
      const bare = yield* inspect(
        inspectReply(
          containerBody((body) => {
            delete body.State.Health;
            body.Config.Labels = null;
          }),
        ),
      );
      expect(bare).toMatchObject({
        health: undefined,
        bundle: undefined,
        applicationId: undefined,
        serviceId: undefined,
        taskId: undefined,
      });
    }),
  );

  it.effect("reads a service, task, image, other id or nothing as no container", () =>
    Effect.gen(function* () {
      const answers = [
        fixtureSample("runtime/failures/docker.getConfig.crashes-service"),
        fixtureSample("runtime/identity/docker.getConfig.survey-app-name"),
        fixtureSample("deploy/docker.getConfig.healthy"),
        {},
        containerBody((body) => {
          body.Id = "ffffffffffff" + FULL_ID.slice(12);
        }),
      ];
      for (const body of answers) {
        expect(yield* inspect(inspectReply(body))).toBeUndefined();
      }
      expect(
        yield* inspect({ status: 200, body: "", contentType: "application/json" }),
      ).toBeUndefined();
      // A prefix shorter than a short id proves nothing.
      expect(yield* inspect(inspectReply(containerBody()), "43f6")).toBeUndefined();
    }),
  );

  it.effect("refuses a container whose id, image id or state is malformed", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [(body: any) => void, string]> = [
        [(body) => (body.Image = "alchemy-test-runtime-identity-vvdq8p:latest"), "$.Image"],
        [(body) => (body.Image = "sha256:d7b36258e39b"), "$.Image"],
        [(body) => delete body.Image, "$.Image"],
        [(body) => (body.Id = "43f61a1f35f9"), "$.Id"],
        [(body) => delete body.State.StartedAt, "$.State.StartedAt"],
        [(body) => (body.State.StartedAt = "yesterday"), "$.State.StartedAt"],
        [(body) => delete body.State.Status, "$.State.Status"],
        [(body) => (body.Config.Labels = { [DockerApi.BUNDLE_LABEL]: 1 }), "$.Config.Labels"],
        [(body) => delete body.RestartCount, "$.RestartCount"],
      ];
      for (const [change, path] of cases) {
        const error = yield* Effect.flip(inspect(inspectReply(containerBody(change))));
        expect(error).toMatchObject({ _tag: "Dokploy.UnexpectedResponse" });
        expect((error as { path?: string }).path?.startsWith(path)).toBe(true);
        expect(JSON.stringify(error)).not.toContain(CANARY);
      }
    }),
  );

  it.effect("reports a key that may not read Docker state", () =>
    Effect.gen(function* () {
      const forbidden = { status: 403, body: { message: CANARY, code: "FORBIDDEN" } };
      const listed = yield* failAgainst(
        "docker.getContainersByAppLabel",
        forbidden,
        DockerApi.listRunningSwarmContainers("app", DockerApi.LOCAL),
      );
      expect(listed).toMatchObject({
        _tag: "Dokploy.RolloutUnverifiable",
        operation: "docker.getContainersByAppLabel",
      });
      const inspected = yield* failAgainst(
        "docker.getConfig",
        forbidden,
        DockerApi.inspectServiceContainer("43f61a1f35f9", DockerApi.LOCAL),
      );
      expect(inspected).toMatchObject({
        _tag: "Dokploy.RolloutUnverifiable",
        operation: "docker.getConfig",
      });
    }),
  );
});

describe("Service reads and the upload", () => {
  it.effect("leave no field outside their projection in results, errors, logs or spans", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "application.one": serviceApp(),
        "docker.getConfig": inspectReply(containerBody()),
        "docker.getContainersByAppLabel": {
          status: 200,
          body: [
            {
              containerId: "43f61a1f35f9",
              name: "app.1.x",
              state: "running",
              status: CANARY,
              ports: CANARY,
            },
          ],
        },
        "application.dropDeployment": {
          status: 500,
          body: { message: CANARY, code: "INTERNAL_SERVER_ERROR" },
        },
      });
      const trail = yield* secretTrail(fake.layer, [
        ApplicationApi.serviceDetail(APPLICATION_ID),
        DockerApi.inspectServiceContainer("43f61a1f35f9", DockerApi.LOCAL),
        DockerApi.listRunningSwarmContainers("app", DockerApi.LOCAL),
        drop(),
      ]);
      expect(trail.exits).toEqual(["Success", "Success", "Success", "Failure"]);
      expect(trail.text).toContain(BUNDLE);
      expect(trail.text).not.toContain(CANARY);

      const broken = fakeDokploy({
        "application.one": serviceApp((body) => {
          delete body.createEnvFile;
        }),
        "docker.getConfig": inspectReply(
          containerBody((body) => {
            body.Image = CANARY;
          }),
        ),
      });
      const failed = yield* secretTrail(broken.layer, [
        ApplicationApi.serviceDetail(APPLICATION_ID),
        DockerApi.inspectServiceContainer("43f61a1f35f9", DockerApi.LOCAL),
      ]);
      expect(failed.exits).toEqual(["Failure", "Failure"]);
      expect(failed.text).not.toContain(CANARY);
    }),
  );
});
