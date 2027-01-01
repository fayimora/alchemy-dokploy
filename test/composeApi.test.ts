import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Redacted, References } from "effect";
import * as ComposeApi from "../src/api/compose.ts";
import * as DeploymentApi from "../src/api/deployment.ts";
import * as DockerApi from "../src/api/docker.ts";
import * as DomainApi from "../src/api/domain.ts";
import * as EnvironmentApi from "../src/api/environment.ts";
import { isDokployRefusal } from "../src/api/operation.ts";
import * as ScheduleApi from "../src/api/schedule.ts";
import {
  against,
  failAgainst,
  fakeDokploy,
  fixtureReply,
  refusal,
  type ApiCall,
  type Reply,
} from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Fixtures are under `probes/fixtures/compose/`, with every secret replaced.
// Each test plants made-up canaries where Dokploy sends secrets: the env,
// the Compose file, the webhook token, the nested project and environment
// env, a schedule's command and a patch's content.

const CANARY = "alchemy-test-compose-canary-9b2c";
const ID = "AQBv5bgUa7S19dOQtlEkQ";
const APP_NAME = "alchemy-test-compose-main-11naml";

const fixture = (name: string) => fixtureReply(`compose/${name}`);

const withBody = (reply: Reply, change: (body: any) => void): Reply => {
  const body = structuredClone(reply.body) as any;
  change(body);
  return { ...reply, body };
};

const FILE = `services:\n  web:\n    image: traefik/whoami:v1.11\n    environment:\n      INLINE: ${CANARY}\n`;

/**
 * `compose.one` as Dokploy answers it: the recorded row with the columns
 * the fixture records by type, its relations, and a secret in every place
 * Dokploy puts one.
 */
const detailReply = (change: (body: any) => void = () => {}): Reply =>
  withBody(fixture("deploy/compose.one.with-domain"), (body) => {
    Object.assign(body, {
      env: `SECRET=${CANARY}`,
      composeFile: FILE,
      refreshToken: CANARY,
      autoDeploy: true,
      enableSubmodules: false,
      triggerType: "push",
      triggerTags: null,
      environment: {
        environmentId: body.environmentId,
        name: "production",
        env: `ENVIRONMENT_SECRET=${CANARY}`,
        projectId: "KfVU40OugYHZ9iROoPcLD",
        isDefault: true,
        project: {
          projectId: "KfVU40OugYHZ9iROoPcLD",
          organizationId: "Q0rhyolKxNbedLPQkai8I",
          env: `PROJECT_SECRET=${CANARY}`,
        },
      },
      backups: [],
      server: null,
    });
    change(body);
  });

/** Run `call` against a fake Dokploy, and also return what it sent. */
const sending = <A, E>(routes: Record<string, Reply>, call: ApiCall<A, E>) => {
  const fake = fakeDokploy(routes);
  return Effect.map(Effect.exit(Effect.provide(call, fake.layer)), (exit) => ({
    exit,
    bodies: fake.bodies,
  }));
};

/** The recorded 404 of `compose.one`, as `procedure` would send it. */
const notFound = (procedure: string) =>
  withBody(fixture("deploy/compose.one.not-found"), (body) => {
    body.data.path = procedure;
  });

describe("one", () => {
  it.effect("reads the row, the env and the file into Redacted, and nothing else secret", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "compose.one",
        detailReply((body) => {
          body.mounts = [{ mountId: "m", type: "file", content: CANARY, mountPath: "/x" }];
          body.backups = [{ backupId: "b-1", database: CANARY }];
        }),
        ComposeApi.one(ID),
      );
      expect(read).toMatchObject({
        composeId: ID,
        name: "alchemy-test-compose-main",
        appName: APP_NAME,
        description: "alchemy-test-compose-owner-ccfff043",
        environmentId: "y3vo4RJJy7HbJ1Clfl-4f",
        environment: {
          projectId: "KfVU40OugYHZ9iROoPcLD",
          project: { organizationId: "Q0rhyolKxNbedLPQkai8I" },
        },
        serverId: null,
        sourceType: "raw",
        composeType: "docker-compose",
        createEnvFile: true,
        composePath: "./docker-compose.yml",
        command: "",
        autoDeploy: true,
        randomize: false,
        isolatedDeployment: false,
        serviceNetworkCount: 0,
        mountCount: 1,
        domainIds: ["hK6k_nRdgL7jcZpk35GIh"],
        backupIds: ["b-1"],
      });
      expect(Redacted.value(read.composeFile)).toBe(FILE);
      expect(read.env === null ? null : Redacted.value(read.env)).toBe(`SECRET=${CANARY}`);
      expect(JSON.stringify(read)).not.toContain(CANARY);
      expect(String(read.composeFile)).not.toContain(CANARY);
    }),
  );

  it.effect("reads a fresh row's null columns", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "compose.one",
        detailReply((body) => {
          Object.assign(body, fixture("deploy/compose.create.defaults").body);
          Object.assign(body, {
            autoDeploy: null,
            serviceNetworks: null,
            domains: [],
          });
        }),
        ComposeApi.one("KhfRtPX6M06NMzDAsZCj3"),
      );
      expect(read).toMatchObject({
        description: null,
        env: null,
        autoDeploy: null,
        sourceType: "github",
        serviceNetworkCount: 0,
        domainIds: [],
      });
      expect(Redacted.value(read.composeFile)).toBe("");
    }),
  );
});

describe("create", () => {
  it.effect("sends a raw docker-compose service with no file, and keeps only the ids", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        {
          "compose.create": withBody(fixture("deploy/compose.create.raw"), (body) => {
            body.env = `SECRET=${CANARY}`;
            body.composeFile = FILE;
            body.refreshToken = CANARY;
          }),
        },
        ComposeApi.create({
          name: "alchemy-test-compose-main",
          appName: "alchemy-test-compose-main",
          environmentId: "y3vo4RJJy7HbJ1Clfl-4f",
        }),
      );
      expect(exit).toMatchObject({
        _tag: "Success",
        value: { composeId: ID, appName: APP_NAME },
      });
      expect(JSON.stringify(exit)).not.toContain(CANARY);
      expect(bodies["compose.create"]).toEqual([
        {
          name: "alchemy-test-compose-main",
          appName: "alchemy-test-compose-main",
          environmentId: "y3vo4RJJy7HbJ1Clfl-4f",
          sourceType: "raw",
          composeType: "docker-compose",
        },
      ]);
    }),
  );

  it.effect("reads a missing environment as EnvironmentNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "compose.create",
        refusal("compose.create", 404, "Environment not found"),
        ComposeApi.create({ name: "n", appName: "n", environmentId: "e" }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.EnvironmentNotFound", environmentId: "e" });
    }),
  );
});

describe("writes", () => {
  it.effect("update sends only the given fields, the file unwrapped, and keeps nothing", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        {
          "compose.update": withBody(fixture("deploy/compose.update"), (body) => {
            body.env = `SECRET=${CANARY}`;
            body.composeFile = FILE;
          }),
        },
        ComposeApi.update({
          composeId: ID,
          description: "marker",
          composeFile: Redacted.make(FILE),
          sourceType: "raw",
          composeType: "docker-compose",
          autoDeploy: false,
        }),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: undefined });
      expect(bodies["compose.update"]).toEqual([
        {
          composeId: ID,
          description: "marker",
          composeFile: FILE,
          sourceType: "raw",
          composeType: "docker-compose",
          autoDeploy: false,
        },
      ]);
    }),
  );

  it.effect("saveEnvironment sends the env unwrapped and the env-file flag", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        { "compose.saveEnvironment": fixture("deploy/compose.saveEnvironment") },
        ComposeApi.saveEnvironment({
          composeId: ID,
          env: Redacted.make(`SECRET=${CANARY}`),
          createEnvFile: true,
        }),
      );
      expect(exit._tag).toBe("Success");
      expect(bodies["compose.saveEnvironment"]).toEqual([
        { composeId: ID, env: `SECRET=${CANARY}`, createEnvFile: true },
      ]);
    }),
  );

  it.effect("deploy sends the title and description once, and never fresh volumes", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        { "compose.deploy": fixture("deploy/compose.deploy.first") },
        ComposeApi.deploy({ composeId: ID, title: "alchemy-1", description: "alchemy-dokploy W" }),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: undefined });
      expect(bodies["compose.deploy"]).toEqual([
        { composeId: ID, title: "alchemy-1", description: "alchemy-dokploy W" },
      ]);
    }),
  );

  it.effect("remove always keeps the volumes, and keeps nothing of the deleted row", () =>
    Effect.gen(function* () {
      const { exit, bodies } = yield* sending(
        {
          "compose.delete": withBody(fixture("remove/compose.delete.dc-keep"), (body) => {
            body.env = `SECRET=${CANARY}`;
            body.composeFile = FILE;
          }),
        },
        ComposeApi.remove(ID),
      );
      expect(exit).toMatchObject({ _tag: "Success", value: undefined });
      expect(bodies["compose.delete"]).toEqual([{ composeId: ID, deleteVolumes: false }]);
    }),
  );
});

describe("absence", () => {
  it.effect("reads Service not found as ComposeNotFound on every call", () =>
    Effect.gen(function* () {
      const missing = "alchemy-test-compose-missing-id";
      const cases: ReadonlyArray<readonly [string, Reply, ApiCall]> = [
        ["compose.one", fixture("deploy/compose.one.not-found"), ComposeApi.one(missing)],
        // Deleted between Dokploy's access check and its read of the row.
        ["compose.one", refusal("compose.one", 404, "Compose not found"), ComposeApi.one(missing)],
        [
          "compose.update",
          fixture("deploy/compose.update.not-found"),
          ComposeApi.update({ composeId: missing, description: "x" }),
        ],
        [
          "compose.deploy",
          fixture("deploy/compose.deploy.not-found"),
          ComposeApi.deploy({ composeId: missing, title: "t", description: "d" }),
        ],
        ["compose.delete", fixture("deploy/compose.delete.not-found"), ComposeApi.remove(missing)],
        [
          "deployment.allByCompose",
          fixture("deploy/deployment.allByCompose.not-found"),
          DeploymentApi.allByCompose(missing),
        ],
        [
          "compose.saveEnvironment",
          notFound("compose.saveEnvironment"),
          ComposeApi.saveEnvironment({
            composeId: missing,
            env: Redacted.make(""),
            createEnvFile: true,
          }),
        ],
        ["volumeBackups.list", notFound("volumeBackups.list"), ComposeApi.volumeBackupIds(missing)],
        ["schedule.list", notFound("schedule.list"), ScheduleApi.idsOf("compose", missing)],
        ["patch.byEntityId", notFound("patch.byEntityId"), ComposeApi.patchIds(missing)],
      ];
      for (const [procedure, reply, call] of cases) {
        const error = yield* failAgainst(procedure, reply, call);
        expect(error).toMatchObject({ _tag: "Dokploy.ComposeNotFound", composeId: missing });
      }
    }),
  );

  it.effect.each([
    "deploy/compose.one.not-found",
    "deploy/compose.update.not-found",
    "deploy/compose.deploy.not-found",
    "deploy/compose.delete.not-found",
    "deploy/deployment.allByCompose.not-found",
  ])("reads the recorded refusal %s as Dokploy's", (name) =>
    Effect.sync(() => {
      const reply = fixture(name);
      const operation = name.split("/")[1]!.split(".").slice(0, 2).join(".");
      expect(isDokployRefusal(reply.status, operation, JSON.stringify(reply.body))).toBe(true);
    }),
  );
});

describe("deployments", () => {
  it.effect("lists a Compose service's rows", () =>
    Effect.gen(function* () {
      const rows = yield* against(
        "deployment.allByCompose",
        fixture("deploy/deployment.allByCompose.first-final"),
        DeploymentApi.allByCompose(ID),
      );
      expect(rows).toEqual([
        {
          deploymentId: "LfAQXg4zOvRrIjprm-ESz",
          title: "alchemy-test-compose-first-89a228c1",
          status: "done",
          createdAt: Date.parse("2026-11-30T15:11:41.934Z"),
          startedAt: Date.parse("2026-11-30T15:11:41.934Z"),
          finishedAt: Date.parse("2026-11-30T15:11:42.387Z"),
          hasErrorMessage: false,
        },
      ]);
    }),
  );

  it.effect("reads the Compose id of a queued job", () =>
    Effect.gen(function* () {
      const jobs = yield* against(
        "deployment.queueList",
        fixture("deploy/deployment.queueList.first-first-sighting"),
        DeploymentApi.queue(),
      );
      expect(jobs.length).toBeGreaterThan(0);
      expect(jobs[0]!.data).toMatchObject({ composeId: ID });
      expect(jobs[0]!.data.applicationId).toBeUndefined();
    }),
  );
});

describe("dependents", () => {
  it.effect("reads only the ids of schedules, volume backups and patches", () =>
    Effect.gen(function* () {
      const queries: Record<string, Record<string, string>> = {};
      const recorded =
        (procedure: string, reply: Reply) =>
        (url: URL): Reply => {
          queries[procedure] = Object.fromEntries(url.searchParams);
          return reply;
        };
      const read = yield* Effect.provide(
        Effect.all([
          ScheduleApi.idsOf("compose", ID),
          ComposeApi.volumeBackupIds(ID),
          ComposeApi.patchIds(ID),
        ]),
        fakeDokploy({
          "schedule.list": recorded(
            "schedule.list",
            withBody(fixture("schedules/schedule.list.compose"), (body) => {
              Object.assign(body[0], { command: CANARY, compose: { env: CANARY } });
            }),
          ),
          "patch.byEntityId": recorded(
            "patch.byEntityId",
            withBody(fixture("git/patch.byEntityId.compose"), (body) => {
              body[0].content = CANARY;
            }),
          ),
          "volumeBackups.list": recorded("volumeBackups.list", {
            status: 200,
            body: [{ volumeBackupId: "vb-1", volumeName: CANARY, compose: { appName: APP_NAME } }],
          }),
        }).layer,
      );
      expect(read).toEqual([["VpMd0_6nPxup7U68Ad3jA"], ["vb-1"], ["FpBlrlNCIn3upya7gWUX-"]]);
      expect(queries).toEqual({
        "schedule.list": { id: ID, scheduleType: "compose" },
        "volumeBackups.list": { id: ID, volumeBackupType: "compose" },
        "patch.byEntityId": { id: ID, type: "compose" },
      });
    }),
  );
});

describe("domains", () => {
  const domainReply = (name: string) =>
    withBody(fixture(name), (body) => {
      for (const row of Array.isArray(body) ? body : [body]) {
        Object.assign(row, { path: "/", port: 80, https: false, certificateType: "none" });
        Object.assign(row, { uniqueConfigKey: 529, composeId: ID, enabled: true });
      }
    });

  it.effect("creates a domain on a Compose service and keeps its router key", () =>
    Effect.gen(function* () {
      const input = {
        host: "alchemy-test-compose-web-5c03b950.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none" as const,
        composeId: ID,
        serviceName: "web",
      };
      const { exit, bodies } = yield* sending(
        { "domain.create": domainReply("deploy/domain.create.compose") },
        DomainApi.createForCompose(input),
      );
      expect(exit).toMatchObject({
        _tag: "Success",
        value: {
          domainId: "hK6k_nRdgL7jcZpk35GIh",
          composeId: ID,
          serviceName: "web",
          uniqueConfigKey: 529,
          enabled: true,
        },
      });
      expect(bodies["domain.create"]).toEqual([
        { ...input, domainType: "compose", stripPath: false, internalPath: "/" },
      ]);
    }),
  );

  it.effect("reads a missing Compose on create as ComposeNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "domain.create",
        refusal("domain.create", 400, "Service not found"),
        DomainApi.createForCompose({
          host: "x.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
          composeId: "missing",
          serviceName: "web",
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeNotFound", composeId: "missing" });
    }),
  );

  it.effect("lists a Compose's domain rows, and reads a missing Compose", () =>
    Effect.gen(function* () {
      const rows = yield* against(
        "domain.byComposeId",
        domainReply("deploy/domain.byComposeId"),
        DomainApi.byComposeId(ID),
      );
      expect(rows.map((row) => [row.domainId, row.serviceName, row.uniqueConfigKey])).toEqual([
        ["hK6k_nRdgL7jcZpk35GIh", "web", 529],
      ]);
      const error = yield* failAgainst(
        "domain.byComposeId",
        notFound("domain.byComposeId"),
        DomainApi.byComposeId("missing"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ComposeNotFound", composeId: "missing" });
    }),
  );
});

describe("environment", () => {
  it.effect("lists an environment's Compose services with their description", () =>
    Effect.gen(function* () {
      const listed = yield* Effect.provide(
        EnvironmentApi.composes("env-1"),
        fakeDokploy({
          "environment.one": withBody(fixtureReply("environment.one"), (body) => {
            body.projectId = "p-1";
          }),
          "project.one": {
            status: 200,
            body: {
              environments: [
                {
                  environmentId: "env-1",
                  compose: [
                    {
                      composeId: ID,
                      appName: APP_NAME,
                      name: "alchemy-test-compose-main",
                      description: null,
                      composeStatus: "done",
                    },
                  ],
                },
              ],
            },
          },
        }).layer,
      );
      expect(listed).toEqual([
        { composeId: ID, appName: APP_NAME, name: "alchemy-test-compose-main", description: null },
      ]);
    }),
  );
});

/** `docker inspect` of a container as recorded, with the fields the fixtures keep by type only. */
const inspectReply = (name: string, change: (body: any) => void = () => {}): Reply =>
  withBody(fixture(name), (body) => {
    body.Created = "2026-11-30T15:11:42.123456789Z";
    body.Mounts ??= [];
    body.Config.Env = [`SECRET=${CANARY}`];
    body.Config.Cmd = ["--secret", CANARY];
    body.Config.Labels["com.example.secret"] = CANARY;
    change(body);
  });

describe("containers", () => {
  it.effect("lists a project's containers by its label", () =>
    Effect.gen(function* () {
      const { exit } = yield* sending(
        {
          "docker.getContainersByAppNameMatch": fixture(
            "deploy/docker.getContainersByAppNameMatch.docker-compose",
          ),
        },
        DockerApi.projectContainers(APP_NAME, DockerApi.LOCAL),
      );
      expect(exit).toMatchObject({
        _tag: "Success",
        value: [{ containerId: "1232a1870199", name: `${APP_NAME}-box-1`, state: "running" }],
      });
      const empty = yield* against(
        "docker.getContainersByAppNameMatch",
        { status: 200, body: [] },
        DockerApi.projectContainers(APP_NAME, DockerApi.LOCAL),
      );
      expect(empty).toEqual([]);
    }),
  );

  it.effect("asks for the project label, not a name match", () =>
    Effect.gen(function* () {
      const urls: Array<URL> = [];
      yield* Effect.provide(
        DockerApi.projectContainers(APP_NAME, DockerApi.LOCAL),
        fakeDokploy({
          "docker.getContainersByAppNameMatch": (url) => {
            urls.push(url);
            return { status: 200, body: [] };
          },
        }).layer,
      );
      expect(Object.fromEntries(urls[0]!.searchParams)).toMatchObject({
        appName: APP_NAME,
        appType: "docker-compose",
      });
    }),
  );

  it.effect(
    "lists every container through a name match on any name, Dokploy's own among them",
    () =>
      Effect.gen(function* () {
        const urls: Array<URL> = [];
        const listed = yield* Effect.provide(
          DockerApi.serverContainers(DockerApi.LOCAL),
          fakeDokploy({
            "docker.getContainersByAppNameMatch": (url) => {
              urls.push(url);
              return fixtureReply(
                "compose/absence/docker.getContainersByAppNameMatch.all-absence-failed",
              );
            },
          }).layer,
        );
        expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ appName: "." });
        expect(listed).toEqual([
          {
            containerId: "d8d15747e5f7",
            name: "dokploy.1.j8jyg0gkp3iihy5moszg1kqc8",
            state: "running",
          },
        ]);
        expect(listed.every(DockerApi.isDokployContainer)).toBe(true);
        for (const name of [
          "dokploy-traefik",
          "dokploy-postgres.1.vp794zj2ya2m08z0asw2eeoqh",
          "dokploy.1.short",
          "alchemy-test-compose-absence-wajnpx-web-1",
        ]) {
          expect(DockerApi.isDokployContainer({ containerId: "x", name, state: "running" })).toBe(
            false,
          );
        }
      }),
  );

  it.effect("inspects a container, keeping only the labels a rollout reads", () =>
    Effect.gen(function* () {
      const web = yield* against(
        "docker.getConfig",
        inspectReply("deploy/docker.getConfig.web-with-domain", (body) => {
          body.Config.Labels["traefik.http.routers.other-app-1-web.rule"] = "Host(`x.invalid`)";
          body.Config.Labels["traefik.http.middlewares.x.basicauth.users"] = CANARY;
          body.Config.Labels["run.alchemy.owner"] = "marker";
          body.Config.Labels["run.alchemy.revision"] = "0123456789abcdef";
        }),
        DockerApi.projectContainer("70a3df258216", APP_NAME, DockerApi.LOCAL),
      );
      const router = `${APP_NAME}-529-web`;
      expect(web).toEqual({
        id: "70a3df258216e49537da6f855335cfdb1761961da6fba28df25827cef605fa25",
        createdAt: Date.parse("2026-11-30T15:11:42.123Z"),
        status: "running",
        exitCode: 0,
        health: undefined,
        restartCount: 0,
        mounts: [],
        labels: {
          "com.docker.compose.container-number": "1",
          "com.docker.compose.oneoff": "False",
          "com.docker.compose.project": APP_NAME,
          "com.docker.compose.service": "web",
          "dokploy.application.id": ID,
          "run.alchemy.owner": "marker",
          "run.alchemy.revision": "0123456789abcdef",
          "traefik.docker.network": "dokploy-network",
          "traefik.enable": "true",
          [`traefik.http.routers.${router}.entrypoints`]: "web",
          [`traefik.http.routers.${router}.rule`]:
            "Host(`alchemy-test-compose-web-5c03b950.invalid`)",
          [`traefik.http.routers.${router}.service`]: router,
          [`traefik.http.services.${router}.loadbalancer.server.port`]: "80",
        },
      });
      expect(JSON.stringify(web)).not.toContain(CANARY);
    }),
  );

  it.effect("reads health, restarts, the exit code and mounts", () =>
    Effect.gen(function* () {
      const read = (name: string) =>
        against(
          "docker.getConfig",
          inspectReply(name),
          DockerApi.projectContainer("", "alchemy-test-compose-x", DockerApi.LOCAL),
        );
      expect(yield* read("deploy/docker.getConfig.box")).toMatchObject({
        status: "running",
        health: "healthy",
        mounts: [
          {
            type: "bind",
            source: `/etc/dokploy/compose/${APP_NAME}/code/data`,
            name: undefined,
            destination: "/data",
          },
        ],
      });
      expect(yield* read("failures/docker.getConfig.crash")).toMatchObject({
        status: "restarting",
        exitCode: 3,
        restartCount: 5,
        health: undefined,
      });
      expect(yield* read("failures/docker.getConfig.unhealthy")).toMatchObject({
        status: "running",
        health: "unhealthy",
      });
    }),
  );

  it.effect("reads no container from an empty answer, a service or another id", () =>
    Effect.gen(function* () {
      const read = (reply: Reply, containerId = "70a3df258216") =>
        against(
          "docker.getConfig",
          reply,
          DockerApi.projectContainer(containerId, APP_NAME, DockerApi.LOCAL),
        );
      expect(yield* read(fixtureReply("deploy/docker.getConfig.service-missing"))).toBeUndefined();
      expect(yield* read(fixtureReply("deploy/docker.getConfig.service-fresh"))).toBeUndefined();
      expect(
        yield* read(inspectReply("deploy/docker.getConfig.web-with-domain"), "0123456789ab"),
      ).toBeUndefined();
    }),
  );

  it.effect("fails without the env when a container's shape is not Docker's", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "docker.getConfig",
        inspectReply("deploy/docker.getConfig.box", (body) => {
          body.RestartCount = CANARY;
        }),
        DockerApi.projectContainer("", APP_NAME, DockerApi.LOCAL),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.UnexpectedResponse",
        operation: "docker.getConfig",
        path: "$.RestartCount",
      });
      expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
    }),
  );
});

describe("secrets in logs and spans", () => {
  it.effect("neither logs nor traces the env or the file, with debug logging on", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const debug = Layer.mergeAll(
        fakeDokploy({
          "compose.one": detailReply(),
          "compose.create": refusal(
            "compose.create",
            400,
            `Failed query: insert into "compose" params: ${CANARY}`,
          ),
          "compose.update": withBody(fixture("deploy/compose.update"), (body) => {
            body.env = `SECRET=${CANARY}`;
          }),
          "compose.saveEnvironment": fixture("deploy/compose.saveEnvironment"),
          "compose.delete": withBody(fixture("remove/compose.delete.dc-keep"), (body) => {
            body.env = `SECRET=${CANARY}`;
          }),
          "docker.getConfig": inspectReply("deploy/docker.getConfig.box"),
        }).layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const traced = recordingTracer();
      const run = <A, E>(call: ApiCall<A, E>) =>
        Effect.exit(call.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug)));

      const results = [
        yield* run(ComposeApi.one(ID)),
        yield* run(ComposeApi.create({ name: "n", appName: "n", environmentId: "e" })),
        yield* run(ComposeApi.update({ composeId: ID, composeFile: Redacted.make(FILE) })),
        yield* run(
          ComposeApi.saveEnvironment({
            composeId: ID,
            env: Redacted.make(`SECRET=${CANARY}`),
            createEnvFile: true,
          }),
        ),
        yield* run(ComposeApi.remove(ID)),
        yield* run(DockerApi.projectContainer("", APP_NAME, DockerApi.LOCAL)),
      ];
      expect(results.map((exit) => exit._tag)).toEqual([
        "Success",
        "Failure",
        "Success",
        "Success",
        "Success",
        "Success",
      ]);
      expect(JSON.stringify(results)).not.toContain(CANARY);
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exportedWithValue(span).includes(CANARY))).toBe(false);
      expect(traced.spans.map((span) => span.name)).toEqual(
        expect.arrayContaining([
          "Dokploy.compose.one",
          "Dokploy.compose.create",
          "Dokploy.compose.update",
          "Dokploy.compose.saveEnvironment",
          "Dokploy.compose.delete",
          "Dokploy.docker.getConfig",
        ]),
      );
    }),
  );
});
