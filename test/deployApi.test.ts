import { credentials } from "@distilled.cloud/dokploy/Credentials";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ApplicationApi from "../src/api/application.ts";
import * as DeploymentApi from "../src/api/deployment.ts";
import * as DockerApi from "../src/api/docker.ts";
import * as EnvironmentApi from "../src/api/environment.ts";
import { isDokployRefusal } from "../src/api/operation.ts";
import * as PatchApi from "../src/api/patch.ts";
import * as PortApi from "../src/api/port.ts";
import {
  against,
  DOCKER_APP_COLUMNS,
  failAgainst,
  fakeDokploy,
  fixtureReply,
  type Reply,
} from "./fakeDokploy.ts";

const withBody = (name: string, change: (body: any) => void): Reply => {
  const reply = fixtureReply(name);
  const body = structuredClone(reply.body) as any;
  change(body);
  return { ...reply, body };
};

/**
 * `application.one` as recorded with a port. The fixture leaves out `env`
 * and `password`, whose values are secret; Dokploy always sends both.
 */
const applicationReply = (change: (body: any) => void = () => {}): Reply =>
  withBody("deploy/application.one.with-port", (body) => {
    Object.assign(body, DOCKER_APP_COLUMNS);
    body.env = "";
    body.password = "";
    change(body);
  });

const EMPTY: Reply = { status: 200, body: "", contentType: "application/json" };

describe("application", () => {
  it.effect("creates and keeps the generated appName", () =>
    Effect.gen(function* () {
      const created = yield* against(
        "application.create",
        withBody("application.create", (body) => {
          body.appName = "probe-app-x1y2z3";
        }),
        ApplicationApi.create({ name: "probe-app", appName: "probe-app", environmentId: "e" }),
      );
      expect(created).toEqual({
        applicationId: "cdV9HQqcO6GgE5_Pud4Kk",
        appName: "probe-app-x1y2z3",
        name: "probe-app",
        description: "probe",
        environmentId: "eCHDx2ufpvDhciW3OXvEO",
      });
    }),
  );

  it.effect("reads an application with its ports and only what the provider reads", () =>
    Effect.gen(function* () {
      const canary = "alchemy-test-app-canary-3c9d";
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          body.env = `TOKEN=${canary}`;
          body.password = canary;
          body.refreshToken = canary;
          body.environment.env = `ENV=${canary}`;
          body.environment.project.env = `PROJECT=${canary}`;
          body.buildSecrets = canary;
        }),
        ApplicationApi.one("74tu-WLF6cxs8l9VxsZUb"),
      );
      expect(application).toMatchObject({
        applicationId: "74tu-WLF6cxs8l9VxsZUb",
        appName: "alchemy-test-inspect-hdvif7",
        environment: { projectId: "ZlBqODgKuAm_w0DbCxBlb" },
        sourceType: "docker",
        dockerImage: "traefik/whoami:v1.10",
        replicas: 1,
        hasPassword: true,
        modeSwarm: null,
        hasEndpointSpec: false,
        serverId: null,
        ports: [
          {
            portId: "bqFk_KSBDMbp9KKQ6IUY6",
            publishedPort: 30080,
            targetPort: 80,
            protocol: "tcp",
            publishMode: "ingress",
          },
        ],
      });
      expect(Redacted.isRedacted(application.env)).toBe(true);
      expect(application.env === null ? null : Redacted.value(application.env)).toBe(
        `TOKEN=${canary}`,
      );
      expect(JSON.stringify(application)).not.toContain(canary);
      expect(String(application.env)).not.toContain(canary);
    }),
  );

  it.effect("reads no registry password and an unset env as such", () =>
    Effect.gen(function* () {
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          body.password = null;
          body.env = null;
        }),
        ApplicationApi.one("a"),
      );
      expect(application).toMatchObject({ hasPassword: false, env: null });
    }),
  );

  it.effect.each([
    [{ Replicated: { Replicas: 2 } }, "replicated"],
    [{ Global: {} }, "global"],
    [{ ReplicatedJob: {} }, "other"],
  ] as const)("keeps only the kind of modeSwarm %o", ([mode, kind]) =>
    Effect.gen(function* () {
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          body.modeSwarm = mode;
          body.endpointSpecSwarm = { Mode: "vip" };
        }),
        ApplicationApi.one("a"),
      );
      expect(application).toMatchObject({ modeSwarm: kind, hasEndpointSpec: true });
    }),
  );

  it.effect("reads a built Git app's source, build, relations and mount count", () =>
    Effect.gen(function* () {
      const application = yield* against(
        "application.one",
        withBody("service/application.one.git-built", (body) => {
          body.env = "";
          body.password = "";
        }),
        ApplicationApi.one("a"),
      );
      expect(application).toMatchObject({
        sourceType: "git",
        customGitUrl: { _tag: "Accepted", url: "https://github.com/traefik/whoami.git" },
        customGitBranch: "master",
        customGitBuildPath: "/",
        customGitSSHKeyId: null,
        enableSubmodules: false,
        buildType: "dockerfile",
        dockerfile: "Dockerfile",
        isStaticSpa: false,
        createEnvFile: true,
        registryId: null,
        buildRegistryId: null,
        rollbackRegistryId: null,
        buildServerId: null,
        healthCheckSwarm: null,
        stopGracePeriodSwarm: null,
        mountCount: 0,
      });
    }),
  );

  it.effect("reads the Swarm columns as stored, and only the number of mounts", () =>
    Effect.gen(function* () {
      const swarm = fixtureReply("extras/application.one.swarm-set").body as any;
      const mounts = fixtureReply("extras/application.one.with-mounts").body as any;
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          Object.assign(body, swarm);
          body.mounts = mounts.mounts;
        }),
        ApplicationApi.one("a"),
      );
      expect(application).toMatchObject({
        healthCheckSwarm: swarm.healthCheckSwarm,
        restartPolicySwarm: swarm.restartPolicySwarm,
        updateConfigSwarm: swarm.updateConfigSwarm,
        rollbackConfigSwarm: swarm.rollbackConfigSwarm,
        placementSwarm: swarm.placementSwarm,
        stopGracePeriodSwarm: 5_000_000_000,
        mountCount: 1,
      });
      expect(JSON.stringify(application)).not.toContain(mounts.mounts[0].content);
    }),
  );

  it.effect.each([
    "https://user:token-canary@github.com/o/r.git",
    "https://token-canary@github.com/o/r.git",
    "https://github.com/o/r.git?token-canary",
    "https://github.com/o/r.git#token-canary",
    "http://github.com/o/token-canary.git",
    "git@github.com:o/token-canary.git",
    "https://github.com/o/token canary.git",
  ])("rejects the live Git URL %s and keeps none of its text", (url) =>
    Effect.gen(function* () {
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          body.customGitUrl = url;
        }),
        ApplicationApi.one("a"),
      );
      expect(application.customGitUrl).toEqual({ _tag: "Rejected" });
      expect(JSON.stringify(application)).not.toMatch(/token.canary/);
      expect(ApplicationApi.isAcceptedGitUrl(url)).toBe(false);
    }),
  );

  it.effect("reads an empty Git URL as none", () =>
    Effect.gen(function* () {
      const application = yield* against(
        "application.one",
        applicationReply((body) => {
          body.customGitUrl = "";
        }),
        ApplicationApi.one("a"),
      );
      expect(application.customGitUrl).toBe(null);
    }),
  );

  it.effect("reads Service not found as ApplicationNotFound on every call", () =>
    Effect.gen(function* () {
      const id = "alchemy-test-missing-id";
      const cases = [
        ["application.one", "application.one.not-found", ApplicationApi.one(id)],
        [
          "application.update",
          "deploy/application.update.not-found",
          ApplicationApi.update({ applicationId: id, description: "x" }),
        ],
        [
          "application.saveDockerProvider",
          "deploy/application.saveDockerProvider.not-found",
          ApplicationApi.saveDockerProvider({ applicationId: id, dockerImage: "i" }),
        ],
        [
          "application.deploy",
          "deploy/application.deploy.not-found",
          ApplicationApi.deploy({ applicationId: id, title: "t", description: "d" }),
        ],
        ["application.delete", "deploy/application.delete.not-found", ApplicationApi.remove(id)],
        ["deployment.all", "deploy/deployment.all.not-found", DeploymentApi.all(id)],
      ] as const;
      for (const [procedure, fixture, call] of cases) {
        const error = yield* failAgainst(procedure, fixtureReply(fixture), call);
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotFound", applicationId: id });
      }
    }),
  );

  it.effect("reads a missing environment on create as EnvironmentNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "application.create",
        fixtureReply("deploy/application.create.not-found"),
        ApplicationApi.create({
          name: "n",
          appName: "n",
          environmentId: "alchemy-test-missing-id",
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.EnvironmentNotFound" });
    }),
  );

  it.effect("sends env unwrapped and only the fields given", () =>
    Effect.gen(function* () {
      const sent: Array<unknown> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag === "Uint8Array") {
            sent.push(JSON.parse(new TextDecoder().decode(request.body.body)));
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response("true", { status: 200, headers: { "content-type": "application/json" } }),
          );
        }),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(HttpClient.HttpClient, client),
        credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
      );
      const result = yield* ApplicationApi.update({
        applicationId: "a",
        env: Redacted.make("A=1"),
        args: ["-c", "x"],
        labelsSwarm: { "com.example": "x" },
      }).pipe(Effect.provide(layer));
      expect(result).toBe(true);
      expect(sent).toEqual([
        { applicationId: "a", env: "A=1", args: ["-c", "x"], labelsSwarm: { "com.example": "x" } },
      ]);
    }),
  );

  it.effect("deploys once, reading the empty answer as done", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({ "application.deploy": fixtureReply("deploy/application.deploy") });
      yield* ApplicationApi.deploy({ applicationId: "a", title: "t", description: "d" }).pipe(
        Effect.provide(fake.layer),
      );
      const busy = fakeDokploy({
        "application.deploy": { status: 503, body: { message: "busy" } },
      });
      const error = yield* Effect.flip(
        ApplicationApi.deploy({ applicationId: "a", title: "t", description: "d" }).pipe(
          Effect.provide(busy.layer),
        ),
      );
      expect(error._tag).toBe("Dokploy.RequestFailed");
      expect(busy.calls["application.deploy"]).toBe(1);
    }),
  );

  it.effect("deletes and keeps the id and name", () =>
    Effect.gen(function* () {
      const deleted = yield* against(
        "application.delete",
        fixtureReply("application.delete"),
        ApplicationApi.remove("cdV9HQqcO6GgE5_Pud4Kk"),
      );
      expect(deleted).toEqual({ applicationId: "cdV9HQqcO6GgE5_Pud4Kk", name: "probe-app" });
    }),
  );
});

describe("port", () => {
  it.effect("creates, updates and deletes a port row", () =>
    Effect.gen(function* () {
      const tuple = {
        publishedPort: 30080,
        targetPort: 80,
        protocol: "tcp",
        publishMode: "ingress",
      } as const;
      const created = yield* against(
        "port.create",
        fixtureReply("deploy/port.create"),
        PortApi.create({ applicationId: "a", ...tuple }),
      );
      expect(created).toEqual({ portId: "bqFk_KSBDMbp9KKQ6IUY6", ...tuple });
      const updated = yield* against(
        "port.update",
        fixtureReply("deploy/port.update"),
        PortApi.update({ portId: created.portId, ...tuple, publishedPort: 30081 }),
      );
      expect(updated.publishedPort).toBe(30081);
      const deleted = yield* against(
        "port.delete",
        fixtureReply("deploy/port.delete"),
        PortApi.remove(created.portId),
      );
      expect(deleted.portId).toBe(created.portId);
    }),
  );

  it.effect("reads every create refusal as PortCreateFailed, never as absence", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "port.create",
        fixtureReply("deploy/port.create.missing-application"),
        PortApi.create({
          applicationId: "alchemy-test-missing-id",
          publishedPort: 30080,
          targetPort: 80,
          protocol: "tcp",
          publishMode: "ingress",
        }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.PortCreateFailed",
        publishedPort: 30080,
        protocol: "tcp",
      });
    }),
  );

  it.effect("reads Port not found as PortNotFound on update and delete", () =>
    Effect.gen(function* () {
      const update = yield* failAgainst(
        "port.update",
        fixtureReply("deploy/port.update.not-found"),
        PortApi.update({
          portId: "p",
          publishedPort: 30080,
          targetPort: 80,
          protocol: "tcp",
          publishMode: "ingress",
        }),
      );
      const remove = yield* failAgainst(
        "port.delete",
        fixtureReply("deploy/port.delete.not-found"),
        PortApi.remove("p"),
      );
      expect(update).toMatchObject({ _tag: "Dokploy.PortNotFound", portId: "p" });
      expect(remove).toMatchObject({ _tag: "Dokploy.PortNotFound", portId: "p" });
    }),
  );
});

describe("deployment", () => {
  it.effect("reads rows with their times and only whether an error message is set", () =>
    Effect.gen(function* () {
      const canary = "alchemy-test-row-canary-8e21";
      const rows = yield* against(
        "deployment.all",
        withBody("deploy/deployment.all.missing-image-finished", (body) => {
          body[0].errorMessage = `An error have occurred: ${canary}`;
          body[0].logPath = `/etc/dokploy/logs/${canary}`;
        }),
        DeploymentApi.all("a"),
      );
      expect(rows[0]).toMatchObject({ status: "error", hasErrorMessage: true });
      expect(typeof rows[0]?.startedAt).toBe("number");
      expect(JSON.stringify(rows)).not.toContain(canary);
    }),
  );

  it.effect("reads the commit a Git build recorded, and nothing from other descriptions", () =>
    Effect.gen(function* () {
      const [git] = yield* against(
        "deployment.all",
        fixtureReply("extras/deployment.all.git-finished"),
        DeploymentApi.all("a"),
      );
      const [redeploy] = yield* against(
        "deployment.all",
        fixtureReply("extras/deployment.all.git-redeploy-finished"),
        DeploymentApi.all("a"),
      );
      const [ours] = yield* against(
        "deployment.all",
        fixtureReply("deploy/deployment.all.deploy-finished"),
        DeploymentApi.all("a"),
      );
      const [short] = yield* against(
        "deployment.all",
        withBody("extras/deployment.all.git-finished", (body) => {
          body[0].description = "Commit: abc123";
        }),
        DeploymentApi.all("a"),
      );
      expect(git?.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(redeploy?.commit).toBeUndefined();
      expect(ours?.commit).toBeUndefined();
      expect(short?.commit).toBeUndefined();
      expect(JSON.stringify(ours)).not.toContain("alchemy-test-description");
    }),
  );

  it.effect("reads a row that has not started", () =>
    Effect.gen(function* () {
      const rows = yield* against(
        "deployment.all",
        withBody("deploy/deployment.all.queued-finished", (body) => {
          body[0].startedAt = null;
          body[0].finishedAt = null;
          body[0].status = "running";
        }),
        DeploymentApi.all("a"),
      );
      expect(rows[0]).toMatchObject({ startedAt: null, finishedAt: null, hasErrorMessage: false });
    }),
  );

  it.effect("refuses a time that does not parse", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "deployment.all",
        withBody("deploy/deployment.all.queued-finished", (body) => {
          body[0].createdAt = "yesterday";
        }),
        DeploymentApi.all("a"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.UnexpectedResponse", path: "$[0].createdAt" });
    }),
  );

  it.effect("reads queue jobs, including other services' jobs without an application id", () =>
    Effect.gen(function* () {
      const jobs = yield* against(
        "deployment.queueList",
        withBody("deploy/deployment.queueList.second-waiting", (body) => {
          body[0].data.descriptionLog = "alchemy-test-description";
          body.push({ id: "job-9", state: "active", data: { composeId: "c", titleLog: "x" } });
        }),
        DeploymentApi.queue(),
      );
      expect(jobs).toEqual([
        {
          id: "job-142",
          state: "waiting",
          data: { applicationId: "aPb-E9gBrVAVBjNmXSwYQ", titleLog: "alchemy-test-second" },
        },
        { id: "job-9", state: "active", data: { titleLog: "x" } },
      ]);
    }),
  );
});

describe("docker", () => {
  const appName = "alchemy-test-inspect-hdvif7";

  it.effect("reads a new service, with ForceUpdate 0 when Docker leaves it out", () =>
    Effect.gen(function* () {
      const fresh = yield* against(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.service-fresh"),
        DockerApi.service(appName),
      );
      expect(fresh).toEqual({
        forceUpdate: 0,
        image: "traefik/whoami:v1.10",
        replicas: 1,
        updateState: undefined,
        command: null,
        args: null,
        resources: {
          memoryLimit: null,
          memoryReservation: null,
          cpuLimit: null,
          cpuReservation: null,
        },
        env: expect.anything(),
        ports: [{ published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" }],
      });
      expect(Redacted.value(fresh!.env)).toEqual([]);
    }),
  );

  it.effect("reads an update and a rollback", () =>
    Effect.gen(function* () {
      const update = yield* against(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.service-update"),
        DockerApi.service(appName),
      );
      const rollback = yield* against(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.service-rollback"),
        DockerApi.service(appName),
      );
      expect(update).toMatchObject({ forceUpdate: 1, updateState: "completed" });
      expect(rollback).toMatchObject({
        forceUpdate: 2,
        image: "traefik/whoami:v1.11",
        updateState: "rollback_completed",
      });
    }),
  );

  it.effect("reads global mode as no replica count", () =>
    Effect.gen(function* () {
      const service = yield* against(
        "docker.getConfig",
        withBody("deploy/docker.getConfig.service-fresh", (body) => {
          body.Spec.Mode = { Global: {} };
        }),
        DockerApi.service(appName),
      );
      expect(service?.replicas).toBeUndefined();
    }),
  );

  it.effect("reads an empty answer as no service and no task", () =>
    Effect.gen(function* () {
      expect(
        yield* against(
          "docker.getConfig",
          fixtureReply("deploy/docker.getConfig.service-missing"),
          DockerApi.service(appName),
        ),
      ).toBeUndefined();
      expect(yield* against("docker.getConfig", EMPTY, DockerApi.service(appName))).toBeUndefined();
      expect(yield* against("docker.getConfig", EMPTY, DockerApi.taskSpec("t"))).toBeUndefined();
      expect(
        yield* against("docker.getServiceContainersByAppName", EMPTY, DockerApi.tasks(appName)),
      ).toEqual([]);
    }),
  );

  it.effect("refuses an object that is not the service asked for", () =>
    Effect.gen(function* () {
      const other = yield* failAgainst(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.service-fresh"),
        DockerApi.service("alchemy-test-other"),
      );
      const task = yield* failAgainst(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.healthy"),
        DockerApi.service(appName),
      );
      expect(other).toMatchObject({ _tag: "Dokploy.UnexpectedResponse", path: "$.Spec.Name" });
      expect(task._tag).toBe("Dokploy.UnexpectedResponse");
    }),
  );

  it.effect("reads a task's spec", () =>
    Effect.gen(function* () {
      const healthy = yield* against(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.healthy"),
        DockerApi.taskSpec("t1"),
      );
      const failed = yield* against(
        "docker.getConfig",
        fixtureReply("deploy/docker.getConfig.rollback-failed"),
        DockerApi.taskSpec("t2"),
      );
      expect(healthy).toEqual({
        taskId: "t1",
        createdAt: Date.parse("2026-11-30T02:46:28.378Z"),
        forceUpdate: 0,
        image: "traefik/whoami:v1.10",
      });
      expect(failed).toMatchObject({ forceUpdate: 6, image: "busybox:1.37" });
    }),
  );

  it.effect("reads tasks without their text, and the last task's empty error", () =>
    Effect.gen(function* () {
      const canary = "alchemy-test-task-canary-61af";
      const healthy = yield* against(
        "docker.getServiceContainersByAppName",
        fixtureReply("deploy/docker.getServiceContainersByAppName.healthy"),
        DockerApi.tasks(appName),
      );
      expect(healthy).toEqual([
        {
          taskId: "vfsdninf2g4ofak47j7qqeef4",
          desired: "running",
          state: "running",
          hasError: false,
          exitCode: undefined,
        },
      ]);
      const failing = yield* against(
        "docker.getServiceContainersByAppName",
        withBody("deploy/docker.getServiceContainersByAppName.exit", (body) => {
          body.push({
            containerId: "t2",
            name: "x.1",
            state: "shutdown",
            currentState: `Failed 3 seconds ago ${canary}`,
            node: "n",
            error: `task: non-zero exit (137) ${canary}`,
          });
        }),
        DockerApi.tasks(appName),
      );
      expect(failing[0]).toMatchObject({ desired: "ready", state: "ready", hasError: false });
      expect(failing[1]).toEqual({
        taskId: "t2",
        desired: "shutdown",
        state: "failed",
        hasError: true,
        exitCode: 137,
      });
      expect(JSON.stringify(failing)).not.toContain(canary);
    }),
  );

  it.effect("reads 401 and 403 as RolloutUnverifiable", () =>
    Effect.gen(function* () {
      for (const status of [401, 403]) {
        const reply = { status, body: { message: "no", code: "FORBIDDEN" } };
        const service = yield* failAgainst("docker.getConfig", reply, DockerApi.service(appName));
        const tasks = yield* failAgainst(
          "docker.getServiceContainersByAppName",
          reply,
          DockerApi.tasks(appName),
        );
        expect(service).toMatchObject({ _tag: "Dokploy.RolloutUnverifiable" });
        expect(tasks).toMatchObject({ _tag: "Dokploy.RolloutUnverifiable" });
      }
    }),
  );
});

describe("patch", () => {
  it.effect("counts enabled patches and keeps none of their content", () =>
    Effect.gen(function* () {
      const count = (name: string, change: (body: any) => void = () => {}) =>
        against("patch.byEntityId", withBody(name, change), PatchApi.enabledCount("a"));
      expect(yield* count("service/patch.byEntityId.none")).toBe(0);
      expect(
        yield* count("service/patch.byEntityId.enabled", (body) => {
          body[0].content = "alchemy-test-patch-canary";
        }),
      ).toBe(1);
      expect(yield* count("service/patch.byEntityId.disabled")).toBe(0);
    }),
  );
});

describe("environment applications", () => {
  it.effect("lists the applications of an environment with their appName", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "environment.one": withBody("environment.one", (body) => {
          body.environmentId = "nHT0ZA294H-O0lJe3sHN3";
        }),
        "project.one": withBody("deploy/project.one.with-application", (body) => {
          body.environments.push({ environmentId: "other", applications: [] });
          body.environments[0].applications[0].env = "SECRET=alchemy-test-x";
        }),
      });
      const applications = yield* EnvironmentApi.applications("nHT0ZA294H-O0lJe3sHN3").pipe(
        Effect.provide(fake.layer),
      );
      expect(applications).toEqual([
        {
          applicationId: "aPb-E9gBrVAVBjNmXSwYQ",
          appName: "alchemy-test-whoami-hdtnzk",
          name: "alchemy-test-whoami",
        },
      ]);
    }),
  );

  it.effect("reads an environment its project no longer lists as gone", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "environment.one": fixtureReply("environment.one"),
        "project.one": fixtureReply("deploy/project.one.with-application"),
      });
      const error = yield* Effect.flip(
        EnvironmentApi.applications("eGEgR5UGcLvaJcVsWCHsv").pipe(Effect.provide(fake.layer)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.EnvironmentNotFound" });
    }),
  );
});

describe("recorded refusals", () => {
  it.effect.each([
    "deploy/application.create.not-found",
    "deploy/application.deploy.not-found",
    "deploy/application.delete.not-found",
    "deploy/application.saveDockerProvider.not-found",
    "deploy/application.update.not-found",
    "deploy/deployment.all.not-found",
    "deploy/port.create.missing-application",
    "deploy/port.delete.not-found",
    "deploy/port.update.not-found",
  ])("reads the recorded refusal %s as Dokploy's", (name) =>
    Effect.sync(() => {
      const reply = fixtureReply(name);
      const operation = name.split("/")[1]!.split(".").slice(0, 2).join(".");
      expect(isDokployRefusal(reply.status, operation, JSON.stringify(reply.body))).toBe(true);
    }),
  );
});
