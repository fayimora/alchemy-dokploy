import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import * as ApplicationApi from "../src/api/application.ts";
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
