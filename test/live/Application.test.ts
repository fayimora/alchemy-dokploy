import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { renamedFrom } from "alchemy/Rename";
import * as State from "alchemy/State";
import { parse } from "dotenv";
import { Duration, Effect, Redacted, Schedule } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as EnvironmentApi from "../../src/api/environment.ts";
import * as PortApi from "../../src/api/port.ts";
import * as ProjectApi from "../../src/api/project.ts";
import {
  Application,
  Project,
  Tag,
  type ApplicationAttributes,
  type ApplicationProps,
} from "../../src/index.ts";
import { envKeys } from "../../src/internal/Env.ts";
import { MARKER_LABEL } from "../../src/internal/WorkloadMarker.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  liveTest,
  stateKey,
  TEST_PREFIX,
  type StackName,
} from "./helpers.ts";

const { test } = liveTest();

// Every deploy here takes a few seconds of Swarm time, so the deadlines are
// short and the settle interval is the shortest that still proves a stable task.
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const WHOAMI = "traefik/whoami:v1.10";
const LIVE_TIMEOUT = { timeout: 600_000 };

const findApplication = (applicationId: string) =>
  ApplicationApi.one(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

const deploymentCount = (applicationId: string) =>
  Effect.map(DeploymentApi.all(applicationId), (rows) => rows.length);

/** The body `http://127.0.0.1:<port>/` answers with once it holds `text`, within a minute. */
const answers = (port: number, text: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.text();
  }).pipe(
    Effect.flatMap((body) => (body.includes(text) ? Effect.succeed(body) : Effect.fail(body))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );

/**
 * Whether Swarm lists a service named `appName`. Dokploy's own service is
 * always listed, so an empty list is an error, not an answer.
 */
const serviceListed = (appName: string) =>
  Effect.flatMap(DockerApi.listServices(DockerApi.LOCAL), (lines) =>
    lines.length === 0
      ? Effect.fail("unlisted")
      : Effect.succeed(lines.some((line) => line.Name === appName)),
  );

/** Wait until Swarm has no service named `appName`, within a minute. */
const serviceGone = (appName: string) =>
  serviceListed(appName).pipe(
    Effect.flatMap((listed) => (listed ? Effect.fail("running") : Effect.void)),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );

/** What the live port rows of an application are, as sorted `id published:target/protocol`. */
const livePorts = (applicationId: string) =>
  Effect.map(ApplicationApi.one(applicationId), (live) =>
    live.ports
      .map((row) => `${row.portId} ${row.publishedPort}:${row.targetPort}/${row.protocol}`)
      .toSorted(),
  );

/** A project and its default environment, made outside the stack. */
const scratchProject = (suffix: string) =>
  Effect.map(ProjectApi.create({ name: `${TEST_PREFIX}${suffix}` }), (created) => ({
    projectId: created.project.projectId,
    environmentId: created.environment.environmentId,
  }));

/** The application `Web` in the default environment of the stack's project `WebProject`. */
const web = (change: Partial<ApplicationProps> = {}) => {
  const props: Omit<ApplicationProps, "environmentId"> = {
    name: `${TEST_PREFIX}app-web`,
    description: "first",
    source: { type: "docker", image: WHOAMI },
    env: { WHOAMI_NAME: `${TEST_PREFIX}web`, SECRET: Redacted.make("app-secret") },
    ports: [{ published: 30080, target: 80 }],
    rollout,
    ...change,
  };
  return Effect.gen(function* () {
    const project = yield* Project("WebProject", { name: `${TEST_PREFIX}app-project` });
    return yield* Application("Web", { ...props, environmentId: project.defaultEnvironmentId });
  });
};

test.provider(
  "leaves the Docker image and deployments to CI while updating the application",
  (stack) =>
    Effect.gen(function* () {
      const external = (replicas: number) =>
        web({
          source: { type: "docker", deployment: "external", repository: "traefik/whoami" },
          replicas,
        });
      const created = yield* stack.deploy(external(1));
      const { applicationId } = created;
      expect(yield* ApplicationApi.one(applicationId)).toMatchObject({
        sourceType: "docker",
        dockerImage: null,
        autoDeploy: false,
      });
      expect(yield* deploymentCount(applicationId)).toBe(0);

      // CI selects an image. A later configuration change must not overwrite it.
      yield* ApplicationApi.update({ applicationId, dockerImage: WHOAMI });
      expect((yield* stack.plan(external(1))).resources.Web?.action).toBe("noop");
      const updated = yield* stack.deploy(external(2));
      expect(updated.applicationId).toBe(applicationId);
      expect(updated.deploymentId).toBeUndefined();
      expect(yield* ApplicationApi.one(applicationId)).toMatchObject({
        dockerImage: WHOAMI,
        replicas: 2,
      });
      expect(
        (yield* DeploymentApi.queue()).some((job) => job.data.applicationId === applicationId),
      ).toBe(false);
      expect(yield* deploymentCount(applicationId)).toBe(0);
      expect(yield* serviceListed(created.appName)).toBe(false);
      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBeUndefined();
    }),
  LIVE_TIMEOUT,
);

const WHOAMI_GIT = "https://github.com/traefik/whoami.git";
// A Git build clones and builds on the server, so it takes longer than a pull.
const buildRollout = { ...rollout, timeout: "8 minutes" } as const;

test.provider(
  "builds from Git, redeploys on a branch change, builds a static site and switches back",
  (stack) =>
    Effect.gen(function* () {
      const git = (branch: string) =>
        web({
          source: { type: "git", url: WHOAMI_GIT, branch, build: { type: "dockerfile" } },
          rollout: buildRollout,
        });
      const built = yield* stack.deploy(git("master"));
      const { applicationId, appName } = built;
      expect(built).toMatchObject({
        source: { type: "git", url: WHOAMI_GIT, branch: "master" },
        envFile: false,
        image: null,
      });
      expect(built.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");
      expect(yield* deploymentCount(applicationId)).toBe(1);
      expect((yield* stack.plan(git("master"))).resources.Web?.action).toBe("noop");

      // A tag is cloned the same way a branch is.
      const tagged = git("v1.11.0");
      expect((yield* stack.plan(tagged)).resources.Web?.action).toBe("update");
      const retagged = yield* stack.deploy(tagged);
      expect(retagged.source).toMatchObject({ branch: "v1.11.0" });
      expect(yield* deploymentCount(applicationId)).toBe(2);
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");

      const site = yield* stack.deploy(
        web({
          source: {
            type: "git",
            url: "https://github.com/mdn/beginner-html-site.git",
            branch: "main",
            build: { type: "static" },
          },
          rollout: buildRollout,
        }),
      );
      expect(site.source).toMatchObject({ type: "git", build: { buildType: "static" } });
      expect(yield* answers(30080, "Mozilla is cool")).toContain("My test page");
      expect(yield* deploymentCount(applicationId)).toBe(3);

      const image = yield* stack.deploy(web());
      expect(image).toMatchObject({ source: { type: "docker" }, image: WHOAMI });
      expect(image.commit).toBe(undefined);
      expect((yield* findApplication(applicationId))!.sourceType).toBe("docker");
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");
      expect(yield* deploymentCount(applicationId)).toBe(4);

      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(appName);
      expect(yield* failureTag(ProjectApi.one(built.projectId))).toBe("Dokploy.ProjectNotFound");
    }),
  { timeout: 1_800_000 },
);

test.provider(
  "deploys, updates in place, moves a port, recovers from a bad image and deletes",
  (stack) =>
    Effect.gen(function* () {
      const created = yield* stack.deploy(web());
      const { applicationId, appName } = created;
      expect(created).toMatchObject({ adopted: false, claimed: true, replicas: 1 });
      expect(created.deploymentId).toEqual(expect.any(String));
      expect(created.ports).toMatchObject([{ published: 30080, target: 80, protocol: "tcp" }]);
      expect(JSON.stringify(created)).not.toContain("app-secret");
      const live = (yield* findApplication(applicationId))!;
      expect(live.labelsSwarm?.[MARKER_LABEL]).toBe(created.markerValue);
      expect(live.sourceType).toBe("docker");
      expect(envKeys(live.env!)).toEqual(["WHOAMI_NAME", "SECRET"].toSorted());
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");
      expect(yield* deploymentCount(applicationId)).toBe(1);
      const ports = yield* livePorts(applicationId);

      expect((yield* stack.plan(web())).resources.Web?.action).toBe("noop");

      // A description is config: one write, the same port rows, no deploy.
      const described = web({ description: "second" });
      expect((yield* stack.plan(described)).resources.Web?.action).toBe("update");
      const second = yield* stack.deploy(described);
      expect(second.description).toBe("second");
      expect(second.ports).toEqual(created.ports);
      expect(yield* livePorts(applicationId)).toEqual(ports);
      expect(yield* deploymentCount(applicationId)).toBe(1);

      // Leaving env out stops managing it: nothing written, nothing deployed.
      const unmanaged = web({ description: "second", env: undefined });
      const third = yield* stack.deploy(unmanaged);
      expect(third.envRevision).toBe(undefined);
      expect(envKeys((yield* findApplication(applicationId))!.env!)).toHaveLength(2);
      expect(yield* deploymentCount(applicationId)).toBe(1);

      // A moved published port deploys twice, and the new port answers.
      const moved = web({
        description: "second",
        env: undefined,
        ports: [{ published: 30081, target: 80 }],
      });
      expect((yield* stack.plan(moved)).resources.Web?.action).toBe("update");
      const fourth = yield* stack.deploy(moved);
      expect(fourth.ports).toMatchObject([{ published: 30081, target: 80 }]);
      // Another published port is another key: the old row goes and a new one is made.
      expect(fourth.ports[0]!.portId).not.toBe(created.ports[0]!.portId);
      expect(yield* deploymentCount(applicationId)).toBe(3);
      expect(yield* answers(30081, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");

      // A port someone adds on a key the props then declare is never taken over.
      const foreign = yield* PortApi.create({
        applicationId,
        publishedPort: 30080,
        targetPort: 80,
        protocol: "tcp",
        publishMode: "ingress",
      });
      const before = yield* livePorts(applicationId);
      const both = web({
        description: "third",
        env: undefined,
        ports: [
          { published: 30081, target: 80 },
          { published: 30080, target: 80 },
        ],
      });
      expect(yield* failure(stack.deploy(both))).toMatchObject({
        _tag: "Dokploy.PortConflict",
        portId: foreign.portId,
        published: 30080,
      });
      expect(yield* livePorts(applicationId)).toEqual(before);
      expect((yield* findApplication(applicationId))!.description).toBe("second");
      yield* PortApi.remove(foreign.portId);

      // A missing image fails the rollout; the next run deploys again.
      const broken = web({
        description: "second",
        env: undefined,
        ports: [{ published: 30081, target: 80 }],
        source: { type: "docker", image: "traefik/whoami:no-such-tag" },
      });
      expect(yield* failure(stack.deploy(broken))).toMatchObject({
        _tag: "Dokploy.DeploymentFailed",
      });
      expect(yield* deploymentCount(applicationId)).toBe(4);
      expect(yield* failureTag(stack.deploy(broken))).toBe("Dokploy.DeploymentFailed");
      expect(yield* deploymentCount(applicationId)).toBe(5);
      const restored = yield* stack.deploy(moved);
      expect(restored.image).toBe(WHOAMI);
      expect(yield* deploymentCount(applicationId)).toBe(6);
      expect(yield* answers(30081, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");

      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(appName);
      expect(yield* failureTag(ProjectApi.one(created.projectId))).toBe("Dokploy.ProjectNotFound");
    }),
  LIVE_TIMEOUT,
);

/** The application's Swarm service, found by its recorded id. */
const service = (app: ApplicationAttributes) =>
  DockerApi.resolveService(
    {
      applicationId: app.applicationId,
      appName: app.appName,
      serviceId: app.serviceId,
      neverDeployed: false,
    },
    DockerApi.LOCAL,
  ).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Found" ? Effect.succeed(resolved.service) : Effect.fail(resolved),
    ),
  );

test.provider(
  "deploys Swarm settings and a label, redeploys on a change and removes the label",
  (stack) =>
    Effect.gen(function* () {
      const SECOND = 1_000_000_000;
      const LABEL = "alchemy-test.tier";
      const app = (change: Partial<ApplicationProps> = {}) =>
        web({
          // whoami is one static binary, which exits 0 on -h.
          healthCheck: { test: ["CMD", "/whoami", "-h"], interval: "2 seconds", retries: 3 },
          restartPolicy: { condition: "on-failure", delay: "1 second", maxAttempts: 3 },
          updateConfig: { parallelism: 1, order: "start-first", monitor: "2 seconds" },
          placement: { constraints: ["node.role==manager"] },
          stopGracePeriod: "5 seconds",
          labels: { [LABEL]: "web" },
          ...change,
        });
      const created = yield* stack.deploy(app());
      const { applicationId, appName } = created;
      expect(created).toMatchObject({
        swarm: {
          healthCheck: { Test: ["CMD", "/whoami", "-h"], Interval: 2 * SECOND, Retries: 3 },
          placement: { Constraints: ["node.role==manager"] },
          stopGracePeriod: 5 * SECOND,
        },
        labels: { [LABEL]: "web" },
        labelKeys: [LABEL],
      });
      const running = yield* service(created);
      expect(running.settings).toMatchObject({
        healthCheck: { Test: ["CMD", "/whoami", "-h"], Interval: 2 * SECOND, Retries: 3 },
        restartPolicy: { Condition: "on-failure", Delay: SECOND, MaxAttempts: 3 },
        updateConfig: { Parallelism: 1, Order: "start-first", Monitor: 2 * SECOND },
        placement: { Constraints: ["node.role==manager"] },
        stopGracePeriod: 5 * SECOND,
      });
      expect(running.labels[LABEL]).toBe("web");
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");
      expect(yield* deploymentCount(applicationId)).toBe(1);
      expect((yield* stack.plan(app())).resources.Web?.action).toBe("noop");

      // A changed update config is written whole, deployed and checked.
      const stopFirst = app({ updateConfig: { parallelism: 1, order: "stop-first" } });
      expect((yield* stack.plan(stopFirst)).resources.Web?.action).toBe("update");
      const changed = yield* stack.deploy(stopFirst);
      expect(changed.swarm.updateConfig).toEqual({ Parallelism: 1, Order: "stop-first" });
      expect((yield* service(changed)).settings.updateConfig).toMatchObject({
        Order: "stop-first",
        Monitor: 5 * SECOND,
      });
      expect(yield* deploymentCount(applicationId)).toBe(2);

      // Listing no labels removes the one this resource set, and keeps the marker.
      const cleared = yield* stack.deploy(
        app({ updateConfig: { parallelism: 1, order: "stop-first" }, labels: {} }),
      );
      expect(cleared.labels).toEqual({});
      expect(cleared.labelKeys).toBe(undefined);
      const live = (yield* findApplication(applicationId))!;
      expect(live.labelsSwarm).toEqual({ [MARKER_LABEL]: created.markerValue });
      expect(LABEL in (yield* service(cleared)).labels).toBe(false);
      expect(yield* deploymentCount(applicationId)).toBe(3);
      expect(yield* answers(30080, `Name: ${TEST_PREFIX}web`)).toContain("Hostname");

      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(appName);
      expect(yield* failureTag(ProjectApi.one(created.projectId))).toBe("Dokploy.ProjectNotFound");
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "deploys twice to restore a port moved outside the stack and to finish a reverted move",
  (stack) =>
    Effect.gen(function* () {
      const app = (
        published: number,
        timeout: Duration.Input = rollout.timeout,
        description = "first",
      ) =>
        web({
          description,
          env: undefined,
          ports: [{ published, target: 80 }],
          rollout: { ...rollout, timeout },
        });
      const created = yield* stack.deploy(app(30080));
      const { applicationId } = created;
      expect(yield* deploymentCount(applicationId)).toBe(1);

      // A port row moved in the dashboard is put back, by the next update,
      // with two deploys, though the declared ports are those of the last
      // rollout. Plans compare the props with state, so only another change
      // runs that update.
      yield* PortApi.update({
        portId: created.ports[0]!.portId,
        publishedPort: 30081,
        targetPort: 80,
        protocol: "tcp",
        publishMode: "ingress",
      });
      const restored = yield* stack.deploy(app(30080, rollout.timeout, "second"));
      expect(restored.portsPending).toBe(undefined);
      expect(yield* deploymentCount(applicationId)).toBe(3);
      expect(yield* answers(30080, "Hostname")).toContain("Hostname");

      // A move whose first deploy times out, then a revert whose first
      // deploy times out: the rows match the props once more, but Swarm
      // has been updated once for each, so the next run deploys twice.
      expect(yield* failureTag(stack.deploy(app(30081, "1 second", "second")))).toBe(
        "Dokploy.DeploymentTimedOut",
      );
      expect(yield* failureTag(stack.deploy(app(30080, "1 second", "second")))).toBe(
        "Dokploy.DeploymentTimedOut",
      );
      expect(yield* deploymentCount(applicationId)).toBe(5);
      const finished = yield* stack.deploy(app(30080, rollout.timeout, "second"));
      expect(finished.portsPending).toBe(undefined);
      expect(yield* deploymentCount(applicationId)).toBe(7);
      expect(yield* answers(30080, "Hostname")).toContain("Hostname");

      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(created.appName);
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "sends no second port deploy once the label changes after the first",
  (stack) =>
    Effect.gen(function* () {
      const app = (published: number) =>
        web({ env: undefined, ports: [{ published, target: 80 }] });
      const created = yield* stack.deploy(app(30085));
      const { applicationId } = created;
      expect(yield* deploymentCount(applicationId)).toBe(1);

      // Once the first deploy of the port move is done, the label changes
      // while the waiter settles; the second deploy is never sent.
      const changed = `${created.markerValue}-changed`;
      const relabel = Effect.gen(function* () {
        while (true) {
          const rows = yield* DeploymentApi.all(applicationId);
          if (rows.length === 2 && rows[0]!.status === "done") break;
          yield* Effect.sleep("200 millis");
        }
        const live = (yield* findApplication(applicationId))!;
        yield* ApplicationApi.update({
          applicationId,
          labelsSwarm: { ...live.labelsSwarm, [MARKER_LABEL]: changed },
        });
      });
      const [error] = yield* Effect.all([failure(stack.deploy(app(30086))), relabel], {
        concurrency: 2,
      });
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged", applicationId });
      expect(yield* deploymentCount(applicationId)).toBe(2);

      const live = (yield* findApplication(applicationId))!;
      yield* ApplicationApi.update({
        applicationId,
        labelsSwarm: { ...live.labelsSwarm, [MARKER_LABEL]: created.markerValue! },
      });
      yield* stack.destroy();
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(created.appName);
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "waits on destroy for a deploy sent outside the stack",
  (stack) =>
    Effect.gen(function* () {
      const created = yield* stack.deploy(web({ env: undefined, ports: [] }));
      const { applicationId, appName } = created;
      yield* ApplicationApi.deploy({
        applicationId,
        title: `${TEST_PREFIX}outside`,
        description: "a deploy from the dashboard",
      });
      yield* stack.destroy();
      // The deploy ended before the delete, so nothing can bring the service back.
      const jobs = yield* DeploymentApi.queue();
      expect(jobs.filter((job) => job.data.applicationId === applicationId)).toEqual([]);
      expect(yield* findApplication(applicationId)).toBe(undefined);
      yield* serviceGone(appName);
      yield* Effect.sleep("5 seconds");
      expect(yield* serviceListed(appName)).toBe(false);
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "adopts by id with only the marker, refuses a move, and keeps the app on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { projectId, environmentId } = yield* scratchProject("app-adopt");
      const other = yield* EnvironmentApi.create({ projectId, name: `${TEST_PREFIX}app-other` });
      const made = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}app-adopted`,
        appName: `${TEST_PREFIX}app-adopted`,
        environmentId,
      });
      const { applicationId } = made;
      yield* ApplicationApi.saveDockerProvider({ applicationId, dockerImage: WHOAMI });
      yield* ApplicationApi.update({
        applicationId,
        env: Redacted.make("KEEP=1"),
        labelsSwarm: { team: "web" },
      });
      // An app built from another source is refused before anything is written.
      const unsupported = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}app-unsupported`,
        appName: `${TEST_PREFIX}app-unsupported`,
        environmentId,
      });

      const props: ApplicationProps = {
        environmentId,
        applicationId,
        name: `${TEST_PREFIX}app-adopted`,
        source: { type: "docker", image: WHOAMI },
        env: { KEEP: "1" },
        rollout,
      };
      const adopted = yield* stack.deploy(Application("Adopted", props).pipe(adopt(true)));
      expect(adopted).toMatchObject({ applicationId, adopted: true, claimed: true, ports: [] });
      const live = (yield* findApplication(applicationId))!;
      expect(live.labelsSwarm).toEqual({ team: "web", [MARKER_LABEL]: adopted.markerValue });
      expect(yield* deploymentCount(applicationId)).toBe(0);

      // A move to another environment is refused, then the old value deploys again.
      const moved = Application("Adopted", { ...props, environmentId: other.environmentId });
      expect(yield* failure(stack.deploy(moved))).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        reason: "environment",
      });
      expect((yield* findApplication(applicationId))!.environmentId).toBe(environmentId);
      yield* stack.deploy(Application("Adopted", props));
      expect(yield* deploymentCount(applicationId)).toBe(0);

      const refused = yield* failure(
        stack.deploy(
          Application("Unsupported", {
            ...props,
            applicationId: unsupported.applicationId,
            name: `${TEST_PREFIX}app-unsupported`,
          }).pipe(adopt(true)),
        ),
      );
      expect(refused).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        field: "sourceType",
      });
      expect((yield* findApplication(unsupported.applicationId))!.labelsSwarm).toBe(null);

      yield* stack.destroy();
      const kept = (yield* findApplication(applicationId))!;
      expect(kept.labelsSwarm).toEqual({ team: "web" });
      expect(envKeys(kept.env!)).toEqual(["KEEP"]);
      expect(yield* deploymentCount(applicationId)).toBe(0);
      yield* ApplicationApi.remove(applicationId);
      yield* ApplicationApi.remove(unsupported.applicationId);
      yield* ProjectApi.remove(projectId);
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "applies a declared env that differs from the adopted one on the next deploy",
  (stack) =>
    Effect.gen(function* () {
      const { projectId, environmentId } = yield* scratchProject("app-env");
      const { applicationId, appName } = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}app-env`,
        appName: `${TEST_PREFIX}app-env`,
        environmentId,
      });
      yield* ApplicationApi.saveDockerProvider({ applicationId, dockerImage: WHOAMI });
      yield* ApplicationApi.update({ applicationId, env: Redacted.make("MODE=old") });
      // Never deployed: the service listing shows there is no service yet.
      const props: ApplicationProps = {
        environmentId,
        applicationId,
        source: { type: "docker", image: WHOAMI },
        command: ["/whoami"],
        args: ["--port", "80"],
        resources: { memoryLimitBytes: 268_435_456, cpuReservation: 0.25 },
        env: { MODE: "new" },
        rollout,
      };
      const liveMode = Effect.map(
        findApplication(applicationId),
        (live) => parse(Redacted.value(live!.env!)).MODE,
      );

      // The claim writes only the label; the next deploy applies the env.
      const adopted = yield* stack.deploy(Application("Adopted", props).pipe(adopt(true)));
      expect(adopted.envRevision).toBe(undefined);
      expect(yield* liveMode).toBe("old");
      expect((yield* stack.plan(Application("Adopted", props))).resources.Adopted?.action).toBe(
        "update",
      );
      const applied = yield* stack.deploy(Application("Adopted", props));
      expect(applied.envRevision).toEqual(expect.any(String));
      expect(yield* liveMode).toBe("new");
      expect(yield* deploymentCount(applicationId)).toBe(1);
      expect((yield* stack.plan(Application("Adopted", props))).resources.Adopted?.action).toBe(
        "noop",
      );

      yield* stack.destroy();
      yield* ApplicationApi.remove(applicationId);
      yield* serviceGone(appName);
      yield* ProjectApi.remove(projectId);
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "claims an application for only one of two declarations that adopt it in one deploy",
  (stack) =>
    Effect.gen(function* () {
      const { projectId, environmentId } = yield* scratchProject("app-twins");
      const { applicationId } = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}app-twins`,
        appName: `${TEST_PREFIX}app-twins`,
        environmentId,
      });
      yield* ApplicationApi.saveDockerProvider({ applicationId, dockerImage: WHOAMI });
      const props: ApplicationProps = {
        environmentId,
        applicationId,
        source: { type: "docker", image: WHOAMI },
        rollout,
      };
      const twins = Effect.gen(function* () {
        yield* Application("First", props).pipe(adopt(true));
        yield* Application("Second", props).pipe(adopt(true));
      });
      // The second claim finds the first one's label, or its reservation.
      expect([
        "Dokploy.ApplicationOwnedElsewhere",
        "Dokploy.ApplicationManagedElsewhere",
      ]).toContain(yield* failureTag(stack.deploy(twins)));
      const state = yield* yield* State.State;
      const attrs = yield* Effect.forEach(["First", "Second"], (fqn) =>
        Effect.map(
          state.get(stateKey(stack, fqn)),
          (row) => (row as { readonly attr?: ApplicationAttributes } | undefined)?.attr,
        ),
      );
      const claimed = attrs.filter((attr) => attr?.claimed === true);
      expect(claimed).toHaveLength(1);
      const live = (yield* findApplication(applicationId))!;
      expect(live.labelsSwarm?.[MARKER_LABEL]).toBe(claimed[0]!.markerValue);
      expect(yield* deploymentCount(applicationId)).toBe(0);

      yield* stack.destroy();
      expect((yield* findApplication(applicationId))!.labelsSwarm?.[MARKER_LABEL]).toBe(undefined);
      yield* ApplicationApi.remove(applicationId);
      yield* ProjectApi.remove(projectId);
    }),
  LIVE_TIMEOUT,
);

/** Every state row of the stack, as one string. */
const stateRows = (stack: StackName) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const fqns = (yield* state.list({ stack: stack.name, stage: stack.stage })).toSorted();
    const rows = yield* Effect.forEach(fqns, (fqn) => state.get(stateKey(stack, fqn)));
    return JSON.stringify(rows);
  });

test.provider(
  "finds a create interrupted before its state, and refuses a rename or a type change",
  (stack) =>
    Effect.gen(function* () {
      const { projectId, environmentId } = yield* scratchProject("app-crashed");
      const props: ApplicationProps = {
        environmentId,
        name: `${TEST_PREFIX}app-crashed`,
        source: { type: "docker", image: WHOAMI },
        rollout,
      };
      const created = yield* stack.deploy(Application("Crashed", props));

      // The closest the harness gets to a crash between `application.create`
      // and the state write: the row goes back to creating, with no attributes.
      yield* forgetAttributes(stack, "Crashed");
      const recovered = yield* stack.deploy(Application("Crashed", props));
      expect(recovered.applicationId).toBe(created.applicationId);
      expect(recovered.markerValue).toBe(created.markerValue);
      const listed = yield* EnvironmentApi.applications(environmentId);
      expect(listed.map((entry) => entry.applicationId)).toEqual([created.applicationId]);

      const rows = yield* stateRows(stack);
      const renamed = Application("Renamed", props).pipe(renamedFrom("Crashed"));
      expect(yield* failure(stack.plan(renamed))).toMatchObject({
        _tag: "Dokploy.ApplicationRenameUnsupported",
        formerFqns: ["Crashed"],
      });
      expect(yield* stateRows(stack)).toBe(rows);

      yield* stack.deploy(
        Effect.gen(function* () {
          yield* Application("Crashed", props);
          return yield* Tag("Typed", { name: `${TEST_PREFIX}app-typed` });
        }),
      );
      const retyped = Effect.gen(function* () {
        yield* Application("Crashed", props);
        return yield* Application("Typed", props);
      });
      expect(yield* failure(stack.plan(retyped))).toMatchObject({
        _tag: "Dokploy.ApplicationTypeChanged",
        fqn: "Typed",
        recordedType: "Dokploy.Tag",
      });

      yield* stack.destroy();
      expect(yield* findApplication(created.applicationId)).toBe(undefined);
      yield* serviceGone(created.appName);
      yield* ProjectApi.remove(projectId);
    }),
  LIVE_TIMEOUT,
);
