import { describe, expect, it } from "@effect/vitest";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import type {
  Application,
  ApplicationAttributes,
  ApplicationGitSource,
  ApplicationProps,
} from "../src/Application.ts";
import { appNameBase, fingerprintOf, swarmComponent } from "../src/Application.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import { createApplication, intentName } from "../src/internal/ServiceApplication.ts";
import { MARKER_LABEL, serviceMarker, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import {
  dockerRoutes,
  HOST,
  hostDaemon,
  serverDaemon,
  serviceBody,
  TRAEFIK,
  type Asked,
  type Daemon,
} from "./fakeDocker.ts";
import {
  DEFAULT_SWARM,
  DOCKER_APP_COLUMNS,
  refusal,
  type Reply,
  type Route,
} from "./fakeDokploy.ts";
import {
  diffArgs,
  instance,
  noteTaker,
  notFound,
  provide,
  providerOf,
  stamp,
} from "./providerHarness.ts";

const owner = { stack: "test-stack", stage: "test", logicalId: "Res" };
const created = workloadMarker(owner, "created", "a1");
const adopted = workloadMarker(owner, "adopted", "a1");

const port = {
  portId: "p1",
  publishedPort: 30080,
  targetPort: 80,
  protocol: "tcp",
  publishMode: "ingress",
};

/** The application `a1` as `application.one` returns it, with `change` applied. */
const detail = (change: Record<string, unknown> = {}) => ({
  applicationId: "a1",
  appName: "res-instance-abc123",
  name: "web",
  description: "old",
  environmentId: "e1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  applicationStatus: "done",
  sourceType: "docker",
  dockerImage: "traefik/whoami:v1.10",
  username: null,
  registryUrl: null,
  password: null,
  env: "",
  command: null,
  args: null,
  replicas: 1,
  memoryLimit: null,
  memoryReservation: null,
  cpuLimit: null,
  cpuReservation: null,
  labelsSwarm: { team: "web", [MARKER_LABEL]: created },
  modeSwarm: null,
  endpointSpecSwarm: null,
  shmSize: null,
  logDriverSwarm: null,
  serverId: null,
  ports: [port],
  ...DOCKER_APP_COLUMNS,
  // This resource made the app, and turned the env file and deploy on
  // push off.
  createEnvFile: false,
  autoDeploy: false,
  ...change,
});

const props: ApplicationProps = {
  environmentId: "e1",
  name: "web",
  description: "old",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
  ports: [{ published: 30080, target: 80 }],
};

const limits = { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null };

/** What state records for `a1` after a successful deploy of {@link props}. */
const output: ApplicationAttributes = {
  applicationId: "a1",
  appName: "res-instance-abc123",
  name: "web",
  description: "old",
  environmentId: "e1",
  projectId: "p1",
  image: "traefik/whoami:v1.10",
  source: { type: "docker" },
  envFile: false,
  command: null,
  args: null,
  replicas: 1,
  resources: limits,
  swarm: {},
  labels: {},
  ports: [{ portId: "p1", published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" }],
  rollout: fingerprintOf(
    { image: "traefik/whoami:v1.10", command: null, args: null, replicas: 1, resources: limits },
    "unmanaged",
    ["30080:80/tcp/ingress"],
  ),
  deploymentId: "d1",
  markerValue: created,
  target: stamp,
  adopted: false,
  claimed: true,
};

const ok = (body: unknown): Reply => ({ status: 200, body });

/** The state row the engine keeps for `Res` while a reconcile runs. */
const engineRow = (attr: ApplicationAttributes) => ({
  status: "updating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType: "Dokploy.Application",
  props,
  attr,
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

const SERVICE_ID = "svc-a1";
const OWNER = { "dokploy.application.id": "a1" };

/**
 * `a1`'s Swarm service as `docker.getConfig` answers for its id or name,
 * at `forceUpdate`, publishing `ports`, with `labels` on its containers.
 */
const swarmService = (
  forceUpdate: number,
  ports: ReadonlyArray<{ readonly PublishedPort: number }> = [],
  labels: Record<string, string> | null = OWNER,
) => ({
  ID: SERVICE_ID,
  Spec: {
    Name: output.appName,
    Mode: { Replicated: { Replicas: 1 } },
    TaskTemplate: {
      ForceUpdate: forceUpdate,
      ContainerSpec: { Image: "traefik/whoami:v1.10", ...(labels !== null && { Labels: labels }) },
    },
    EndpointSpec: {
      Ports: ports.map((item) => ({ Protocol: "tcp", TargetPort: 80, ...item })),
    },
  },
});

/** `docker.getConfig` answering `service` for `a1`'s id and name, and nothing for anything else. */
const inspects =
  (service: unknown) =>
  (url: URL): Reply =>
    [SERVICE_ID, output.appName].includes(url.searchParams.get("containerId") ?? "")
      ? ok(service)
      : ok({});

/** Routes for a healthy `a1` with nothing queued. */
const routes = (live: unknown = detail()): Record<string, Route> => ({
  "application.one": ok(live),
  "application.update": ok(true),
  "application.saveDockerProvider": ok(true),
  "application.deploy": ok(true),
  "application.delete": ok({ applicationId: "a1", name: "web" }),
  "port.create": ok({ ...port, portId: "p2" }),
  "port.update": ok(port),
  "port.delete": ok(port),
  "deployment.all": ok([]),
  "deployment.queueList": ok([]),
  "docker.getConfig": inspects(swarmService(0)),
  "docker.getServiceContainersByAppName": ok([]),
  // Dokploy runs as a Swarm service itself, so the listing is never empty.
  "swarm.getNodeApps": ok([{ ID: "dokploy00000", Name: "dokploy" }]),
});

/** Every write a reconcile or delete can send. */
const writes = [
  "application.create",
  "application.update",
  "application.saveDockerProvider",
  "application.deploy",
  "application.delete",
  "port.create",
  "port.update",
  "port.delete",
];

const written = (calls: Record<string, number>) =>
  Object.fromEntries(writes.flatMap((write) => (calls[write] ? [[write, calls[write]]] : [])));

const reconcile = (
  current: ApplicationAttributes | undefined,
  news: ApplicationProps,
  session = noteTaker().session,
) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds: props,
      output: current,
      session,
      bindings: [],
    }),
  );

/**
 * Reconcile `current` to `news` as the engine resumes a generation whose
 * destroy was refused: as a create, with no olds.
 */
const resume = (current: ApplicationAttributes, news: ApplicationProps) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds: undefined,
      output: current,
      session: noteTaker().session,
      bindings: [],
    }),
  );

const destroy = (current: ApplicationAttributes, force?: boolean) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.delete({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      olds: props,
      output: current,
      session: noteTaker().session,
      bindings: [],
      force,
    }),
  );

const diff = (current: ApplicationAttributes, news: object, olds: object = props) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.diff!({ ...diffArgs(current, olds), news: news as never }),
  );

describe("Application reconcile", () => {
  it.effect("sends one config write, no port write and no deploy for a description change", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const result = yield* reconcile(output, { ...props, description: "new" }).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", description: "new" },
      ]);
      expect(result.ports).toEqual(output.ports);
      expect(result.rollout).toEqual(output.rollout);
    }),
  );

  it.effect("writes nothing and deploys nothing when the live app matches", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      yield* reconcile(output, props).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("stops managing env and ports, with no write, when the props omit them", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const managed = {
        ...output,
        envRevision: "rev-1",
        rollout: { ...output.rollout!, env: "rev-1" },
      };
      const { ports: _, ...rest } = props;
      const result = yield* reconcile(managed, rest).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(result.envRevision).toBe(undefined);
      expect(result.rollout).toEqual(managed.rollout);
    }),
  );

  it.live("deploys again after a reconcile that stopped part way, with nothing changed", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        reconcile(
          { ...output, rolloutPending: true },
          { ...props, rollout: { queueTimeout: "10 millis", timeout: "10 millis" } },
        ).pipe(provide(fake)),
      );
      // The fake never lists the deploy, so the rollout fails after sending it.
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
    }),
  );

  it.effect(
    "fails with PortConflict, before any write, on an unrecorded port with the same tuple",
    () =>
      Effect.gen(function* () {
        const fake = instance(routes());
        const error = yield* Effect.flip(
          reconcile({ ...output, ports: [] }, { ...props, description: "new" }).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.PortConflict",
          portId: "p1",
          published: 30080,
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect.each([
    ["a missing label", { labelsSwarm: { team: "web" } }],
    [
      "another id's copy",
      { labelsSwarm: { [MARKER_LABEL]: workloadMarker(owner, "created", "a0") } },
    ],
    ["an adopted marker", { labelsSwarm: { [MARKER_LABEL]: adopted } }],
  ] as const)("fails with ApplicationOwnershipChanged, before any write, on %s", ([, change]) =>
    Effect.gen(function* () {
      const fake = instance(routes(detail(change)));
      const error = yield* Effect.flip(
        reconcile(output, { ...props, description: "new" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("fails with ApplicationOwnedElsewhere on another owner's marker", () =>
    Effect.gen(function* () {
      const other = workloadMarker({ ...owner, stage: "prod" }, "created", "a1");
      const fake = instance(routes(detail({ labelsSwarm: { [MARKER_LABEL]: other } })));
      const error = yield* Effect.flip(reconcile(output, props).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationOwnedElsewhere",
        owner: "test-stack/prod/Res",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["sourceType", { sourceType: "gitlab" }],
    ["modeSwarm", { modeSwarm: { Global: {} } }],
    ["endpointSpecSwarm", { endpointSpecSwarm: { Mode: "vip" } }],
    ["registry", { username: "me" }],
  ] as const)("refuses a live app whose %s is unsupported before any write", ([field, change]) =>
    Effect.gen(function* () {
      const fake = instance(routes(detail(change)));
      const error = yield* Effect.flip(
        reconcile(output, { ...props, description: "new" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("updates a managed port in place with the full tuple and deploys", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        reconcile(output, {
          ...props,
          ports: [{ published: 30080, target: 8080 }],
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        }).pipe(provide(fake)),
      );
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(fake.bodies["port.update"]).toEqual([
        {
          portId: "p1",
          publishedPort: 30080,
          targetPort: 8080,
          protocol: "tcp",
          publishMode: "ingress",
        },
      ]);
      expect(written(fake.calls)).toEqual({ "port.update": 1, "application.deploy": 1 });
    }),
  );

  it.effect(
    "writes nothing for a port move when the service can be neither found nor shown absent",
    () =>
      Effect.gen(function* () {
        // A built Git image answers for the name, no task leads to the
        // service, and the listing shows nothing, not even Dokploy's own.
        const fake = instance({
          ...routes(),
          "docker.getConfig": ok({ RepoTags: [`${output.appName}:latest`] }),
          "swarm.getNodeApps": ok([]),
        });
        const error = yield* Effect.flip(
          reconcile(output, { ...props, ports: [{ published: 30080, target: 8080 }] }).pipe(
            provide(fake),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceUnverifiable",
          applicationId: "a1",
          reason: "absence-unproven",
          withheld: "writes",
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect.each([
    [
      "can be neither found nor shown absent",
      { RepoTags: [`${output.appName}:latest`] },
      "Dokploy.ServiceUnverifiable",
    ],
    ["is another application's", swarmService(0, [], null), "Dokploy.ServiceOwnershipUnclear"],
  ] as const)("writes nothing, not even a description, when the service %s", ([, answer, tag]) =>
    Effect.gen(function* () {
      // A listing that shows nothing, not even Dokploy's own, proves nothing.
      const fake = instance({
        ...routes(),
        "docker.getConfig": ok(answer),
        "swarm.getNodeApps": ok([]),
      });
      const error = yield* Effect.flip(
        reconcile(output, { ...props, description: "new" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: tag, applicationId: "a1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("verifies both deploys of a port move on the service id the one before found", () =>
    Effect.gen(function* () {
      // A built image answers for the name and no task is listed, so only
      // an id leads to the service.
      let deploys = 0;
      const time = "2026-11-30T02:46:27.570Z";
      const later = "2026-11-30T02:46:28.570Z";
      const moved = { ...port, portId: "p2", publishedPort: 30081 };
      let ports = [port];
      const fake = instance({
        ...routes(),
        "application.one": () => ok(detail({ ports })),
        "port.delete": () => {
          ports = [];
          return ok(port);
        },
        "port.create": () => {
          ports = [moved];
          return ok(moved);
        },
        "application.deploy": () => {
          deploys++;
          return ok(true);
        },
        "deployment.all": () => {
          const sent = (fake.bodies["application.deploy"] ?? []) as ReadonlyArray<{
            readonly title: string;
          }>;
          return ok(
            sent.map(({ title }, index) => ({
              deploymentId: `d${index + 2}`,
              title,
              status: "done",
              errorMessage: null,
              createdAt: time,
              startedAt: time,
              finishedAt: time,
            })),
          );
        },
        "docker.getServiceContainersByAppName": () =>
          ok(
            deploys === 0
              ? []
              : [
                  {
                    containerId: `t${deploys}`,
                    state: "Running",
                    currentState: "Running 1 second ago",
                    error: "",
                  },
                ],
          ),
        "docker.getConfig": (url) => {
          const asked = url.searchParams.get("containerId") ?? "";
          if (asked.startsWith("t")) {
            return ok({
              ServiceID: SERVICE_ID,
              CreatedAt: later,
              Spec: { ForceUpdate: deploys, ContainerSpec: { Image: "traefik/whoami:v1.10" } },
            });
          }
          return asked === SERVICE_ID
            ? ok(swarmService(deploys, [{ PublishedPort: 30081 }]))
            : ok({ RepoTags: [`${output.appName}:latest`] });
        },
      });
      const result = yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        {
          ...props,
          ports: [{ published: 30081, target: 80 }],
          rollout: { timeout: "10 seconds", settle: "1 millis" },
        },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({
        "port.delete": 1,
        "port.create": 1,
        "application.deploy": 2,
      });
      expect(result).toMatchObject({ serviceId: SERVICE_ID, deploymentId: "d3" });
    }),
  );

  it.live("deploys an app it made and never deployed while Swarm has no service for it", () =>
    Effect.gen(function* () {
      // A create that stopped before its first deploy; Swarm has nothing.
      const fresh: ApplicationAttributes = {
        ...output,
        rollout: undefined,
        deploymentId: undefined,
        rolloutPending: true,
        neverDeployed: true,
      };
      const quick: ApplicationProps = {
        ...props,
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      const nothing = { ...routes(), "docker.getConfig": ok({}) };
      const fake = instance(nothing);
      const attr = yield* Effect.gen(function* () {
        // The fake never lists the deploy, so it fails once sent.
        const error = yield* Effect.flip(reconcile(fresh, quick));
        expect(error._tag).toMatch(/^Dokploy\.Deployment/);
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(fake, { Res: engineRow(fresh) }));
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
      // Once a deploy is sent, a missing service no longer reads as absent
      // unless a listing that worked leaves it out.
      expect(attr.neverDeployed).toBeUndefined();

      const unknown = instance({ ...nothing, "swarm.getNodeApps": ok([]) });
      const error = yield* Effect.flip(
        reconcile({ ...fresh, neverDeployed: undefined }, quick).pipe(provide(unknown)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceUnverifiable", withheld: "writes" });
      expect(written(unknown.calls)).toEqual({});
    }),
  );

  it.effect("sends nothing more once the label changes after the first write", () =>
    Effect.gen(function* () {
      let label = created;
      const fake = instance({
        ...routes(),
        "application.one": () => ok(detail({ labelsSwarm: { [MARKER_LABEL]: label } })),
        "application.update": () => {
          label = `${created}-changed`;
          return ok(true);
        },
      });
      const error = yield* Effect.flip(
        reconcile(output, {
          ...props,
          description: "new",
          source: { type: "docker", image: "traefik/whoami:v1.11" },
        }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.live("checkpoints a new marker only once the row is seen to carry it", () =>
    Effect.gen(function* () {
      const base = yield* appNameBase("Res", "instance").pipe(
        Effect.provideService(ResourceContext, {
          logicalId: "Res",
          fqn: "Res",
          instanceId: "instance",
          type: "Dokploy.Application",
        }),
        provide(instance({})),
      );
      const appName = `${base}-abc123`;
      // A new image, so every attempt deploys. The fake never lists a
      // deploy, so a rollout fails at once.
      const quick: ApplicationProps = {
        ...props,
        source: { type: "docker", image: "traefik/whoami:v1.11" },
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      // The row an interrupted create leaves: no marker recorded, none live.
      const interrupted = { ...output, appName, markerValue: undefined };
      let label: string | undefined;
      let deleted = false;
      let step: "refuse" | "lose-read" | "accept" = "refuse";
      let lostRead = false;
      const fake = instance({
        ...routes(),
        "application.one": () => {
          if (deleted) return notFound("application.one", "Service not found");
          if (lostRead) {
            lostRead = false;
            return refusal("application.one", 400, "unavailable");
          }
          const labels =
            label === undefined ? { team: "web" } : { team: "web", [MARKER_LABEL]: label };
          return ok(detail({ appName, labelsSwarm: labels }));
        },
        "application.update": () => {
          if (step === "refuse") return refusal("application.update", 400, "unavailable");
          label = created;
          lostRead = step === "lose-read";
          return ok(true);
        },
        "application.delete": () => {
          deleted = true;
          return ok({ applicationId: "a1", name: "web" });
        },
      });
      // One reconcile under the engine's in-flight row; what the row holds after it.
      const attempt = (current: ApplicationAttributes) =>
        Effect.gen(function* () {
          const result = yield* Effect.result(reconcile(current, quick));
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return {
            result,
            attr: (row as unknown as { readonly attr: ApplicationAttributes }).attr,
          };
        }).pipe(provide(fake, { Res: engineRow(current) }));

      // The label write fails: the row still records no marker, so the
      // next run neither refuses the app nor loses it on destroy.
      const refused = yield* attempt(interrupted);
      expect(refused.result._tag).toBe("Failure");
      expect(refused.attr).toMatchObject({ markerValue: undefined, rolloutPending: true });
      yield* destroy(refused.attr).pipe(provide(fake));
      expect(deleted).toBe(true);
      deleted = false;

      // The write lands but the read after it fails: the row still records
      // no marker, and the label is this resource's.
      step = "lose-read";
      const lost = yield* attempt(refused.attr);
      expect(lost.result._tag).toBe("Failure");
      expect(lost.attr.markerValue).toBe(undefined);
      expect(label).toBe(created);

      // The next run finds the label and records it before it deploys.
      step = "accept";
      const found = yield* attempt(lost.attr);
      expect(found.result).toMatchObject({ _tag: "Failure" });
      expect(found.attr.markerValue).toBe(created);
      yield* destroy(lost.attr).pipe(provide(fake));
      expect(deleted).toBe(true);
    }),
  );

  it.live("deploys nothing for a description change, even after an interrupted attempt", () =>
    Effect.gen(function* () {
      let refuse = true;
      const fake = instance({
        ...routes(),
        "application.update": () =>
          refuse ? refusal("application.update", 400, "unavailable") : ok(true),
      });
      // Were a rollout due, the fake would fail it at once: it never lists a deploy.
      const news: ApplicationProps = {
        ...props,
        description: "new",
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      const attr = yield* Effect.gen(function* () {
        yield* Effect.flip(reconcile(output, news));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(fake, { Res: engineRow(output) }));
      expect(attr).toMatchObject({ markerValue: created, rolloutPending: undefined });

      refuse = false;
      const retried = yield* Effect.result(reconcile(attr, news).pipe(provide(fake)));
      expect(retried._tag).toBe("Success");
      expect(written(fake.calls)).toEqual({ "application.update": 2 });
    }),
  );

  it.effect.each([
    [
      "the claim of an adoption",
      candidate,
      { ...props, applicationId: "a1", ports: undefined },
      1,
      adopted,
    ],
    ["the first marker of a created app", { ...output, markerValue: undefined }, props, 2, created],
  ] as const)(
    "keeps a label added before the guard's read in %s",
    ([, current, news, firstReads, marker]) =>
      Effect.gen(function* () {
        // The reads the reconcile plans from see no sibling; the guard's
        // does, and every read after the write sees what it wrote.
        let reads = 0;
        const fake = instance({
          ...routes(),
          "application.one": () => {
            const sent = fake.bodies["application.update"] as
              | ReadonlyArray<{ readonly labelsSwarm: unknown }>
              | undefined;
            const labels =
              sent?.at(-1)?.labelsSwarm ??
              (++reads <= firstReads ? { team: "web" } : { team: "web", extra: "x" });
            return ok(detail({ labelsSwarm: labels }));
          },
        });
        yield* reconcile(current, news).pipe(provide(fake));
        expect(fake.bodies["application.update"]).toEqual([
          { applicationId: "a1", labelsSwarm: { team: "web", extra: "x", [MARKER_LABEL]: marker } },
        ]);
      }),
  );

  it.live("records a port move until both deploys succeed", () =>
    Effect.gen(function* () {
      // Someone moved the recorded port in the dashboard; the fingerprint
      // still names the declared one.
      const moved = detail({ ports: [{ ...port, publishedPort: 30090 }] });
      const fake = instance({
        ...routes(moved),
        "docker.getConfig": inspects(swarmService(0)),
      });
      const quick: ApplicationProps = {
        ...props,
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      const attr = yield* Effect.gen(function* () {
        // The fake never lists the deploy, so the first one fails.
        yield* Effect.flip(reconcile(output, quick));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(fake, { Res: engineRow(output) }));
      expect(written(fake.calls)).toEqual({ "port.update": 1, "application.deploy": 1 });
      expect(attr).toMatchObject({ rolloutPending: true, portsPending: true });
    }),
  );

  it.live("fails the rollout while the service still publishes a managed port the props drop", () =>
    Effect.gen(function* () {
      let deployed = false;
      const time = "2026-11-30T02:46:27.570Z";
      const fake = instance({
        ...routes(),
        "application.deploy": () => {
          deployed = true;
          return ok(true);
        },
        "deployment.all": () => {
          if (!deployed) return ok([]);
          const [{ title }] = fake.bodies["application.deploy"] as [{ readonly title: string }];
          const row = { deploymentId: "d2", title, status: "done", errorMessage: null };
          return ok([{ ...row, createdAt: time, startedAt: time, finishedAt: time }]);
        },
        // An endpoint override set in the dashboard keeps publishing the port.
        "docker.getConfig": (url) =>
          inspects(swarmService(deployed ? 1 : 0, [{ PublishedPort: 30080 }]))(url),
      });
      const error = yield* Effect.flip(
        reconcile(output, { ...props, ports: [], rollout: { timeout: "1 second" } }).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "config-changed" });
      expect(written(fake.calls)).toEqual({ "port.delete": 1, "application.deploy": 1 });
    }),
  );

  it.live("refuses a port an interrupted create may have made, after the props drop it", () =>
    Effect.gen(function* () {
      const added = { ...port, portId: "p2", publishedPort: 30081 };
      const ports = [port];
      const fake = instance({
        ...routes(),
        "application.one": () => ok(detail({ ports: [...ports] })),
        // Dokploy makes the row, but its answer never arrives.
        "port.create": () => {
          ports.push(added);
          return refusal("port.create", 400, "unavailable");
        },
      });
      const quick = { queueTimeout: "10 millis", timeout: "10 millis" } as const;
      const attr = yield* Effect.gen(function* () {
        yield* Effect.flip(
          reconcile(output, {
            ...props,
            ports: [...props.ports!, { published: 30081, target: 80 }],
            rollout: quick,
          }),
        );
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(fake, { Res: engineRow(output) }));
      expect(attr).toMatchObject({ ports: output.ports, rolloutPending: true });

      // The declaration goes back to the one port: the new row is not
      // recorded and no longer declared, yet it is refused, not deployed.
      const error = yield* Effect.flip(
        reconcile(attr, { ...props, rollout: quick }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.PortConflict",
        portId: "p2",
        published: 30081,
        protocol: "tcp",
      });
      expect(written(fake.calls)).toEqual({ "port.create": 1 });
    }),
  );

  it.live("records a port it made while resuming a refused destroy, so a retry owns it", () =>
    Effect.gen(function* () {
      const added = { ...port, portId: "p2", publishedPort: 30081 };
      const ports = [port];
      const fake = instance({
        ...routes(),
        "application.one": () => ok(detail({ ports: [...ports] })),
        "port.create": () => {
          ports.push(added);
          return ok(added);
        },
      });
      const news: ApplicationProps = {
        ...props,
        ports: [...props.ports!, { published: 30081, target: 80 }],
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      // A refused destroy leaves the row `deleting`; the next deploy
      // resumes it. The fake never lists the deploy, so each rollout fails
      // after the port is made.
      const { attr, retried } = yield* Effect.gen(function* () {
        yield* Effect.flip(resume(output, news));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        const attr = (row as unknown as { readonly attr: ApplicationAttributes }).attr;
        return { attr, retried: yield* Effect.flip(resume(attr, news)) };
      }).pipe(provide(fake, { Res: { ...engineRow(output), status: "deleting" } }));
      expect(attr.ports.map((item) => item.portId)).toEqual(["p1", "p2"]);
      expect(attr.rolloutPending).toBe(true);
      expect(retried._tag).toMatch(/^Dokploy\.Deployment/);
      expect(written(fake.calls)).toEqual({ "port.create": 1, "application.deploy": 2 });
    }),
  );

  it.live("keeps the env revision of an unchanged env when resuming a refused destroy", () =>
    Effect.gen(function* () {
      const managed = {
        ...output,
        envRevision: "rev-1",
        rollout: { ...output.rollout!, env: "rev-1" },
      };
      const withEnv: ApplicationProps = {
        ...props,
        env: { A: "1" },
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      const fake = instance(routes(detail({ env: "A='1'" })));
      // The row records the props the destroyed generation last applied.
      const result = yield* resume(managed, { ...withEnv, description: "new" }).pipe(
        provide(fake, { Res: { ...engineRow(managed), status: "deleting", props: withEnv } }),
      );
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(result.envRevision).toBe("rev-1");
      expect(result.rollout).toEqual(managed.rollout);
    }),
  );

  it.effect("makes no new app for a resumed destroy whose app is gone", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(),
        "application.one": notFound("application.one", "Service not found"),
      });
      const error = yield* Effect.flip(
        resume(output, props).pipe(
          provide(fake, { Res: { ...engineRow(output), status: "deleting" } }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "application",
        id: "a1",
      });
      expect(error.message).toContain("Finish the destroy first");
      expect(written(fake.calls)).toEqual({});
      expect(fake.calls["application.create"]).toBeUndefined();
    }),
  );

  it.live("still checks that a removed port is gone on the retry of a port move", () =>
    Effect.gen(function* () {
      const moved = { ...port, portId: "p2", publishedPort: 30081 };
      const news: ApplicationProps = {
        ...props,
        ports: [{ published: 30081, target: 80 }],
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      // The move removes p1 and makes p2; the fake never lists the deploy,
      // so the rollout fails after the port writes.
      let ports = [port];
      const first = instance({
        ...routes(),
        "application.one": () => ok(detail({ ports })),
        "port.delete": () => {
          ports = [];
          return ok(port);
        },
        "port.create": () => {
          ports = [moved];
          return ok(moved);
        },
      });
      const attr = yield* Effect.gen(function* () {
        yield* Effect.flip(reconcile(output, news));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(first, { Res: engineRow(output) }));
      expect(attr.ports).toEqual([{ ...output.ports[0], portId: "p2", published: 30081 }]);

      // On the retry an endpoint override set in the dashboard still
      // publishes the removed port, and the rollout must see that.
      let deployed = false;
      const time = "2026-11-30T02:46:27.570Z";
      const retry = instance({
        ...routes(detail({ ports: [moved] })),
        "application.deploy": () => {
          deployed = true;
          return ok(true);
        },
        "deployment.all": () => {
          if (!deployed) return ok([]);
          const [{ title }] = retry.bodies["application.deploy"] as [{ readonly title: string }];
          const row = { deploymentId: "d2", title, status: "done", errorMessage: null };
          return ok([{ ...row, createdAt: time, startedAt: time, finishedAt: time }]);
        },
        "docker.getConfig": (url) =>
          inspects(
            swarmService(deployed ? 1 : 0, [{ PublishedPort: 30080 }, { PublishedPort: 30081 }]),
          )(url),
      });
      const error = yield* Effect.flip(
        reconcile(attr, { ...news, rollout: { timeout: "1 second" } }).pipe(provide(retry)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "config-changed" });
      expect(written(retry.calls)).toEqual({ "application.deploy": 1 });
    }),
  );

  it.live("keeps a recorded port the props stop managing on the retry of its removal", () =>
    Effect.gen(function* () {
      // The removal stops after its intent is recorded, before the row goes.
      const first = instance({
        ...routes(),
        "port.delete": () => refusal("port.delete", 400, "unavailable"),
      });
      const attr = yield* Effect.gen(function* () {
        yield* Effect.flip(reconcile(output, { ...props, ports: [] }));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (row as unknown as { readonly attr: ApplicationAttributes }).attr;
      }).pipe(provide(first, { Res: engineRow(output) }));
      expect(attr).toMatchObject({
        ports: output.ports,
        rolloutPending: true,
        portsUnsettled: ["30080/tcp"],
      });

      // The retry leaves ports alone, so the port that still serves passes.
      // Each deploy runs one healthy task of its own.
      let deploys = 0;
      const time = "2026-11-30T02:46:27.570Z";
      const later = "2026-11-30T02:46:28.570Z";
      const retry = instance({
        ...routes(),
        "application.deploy": () => {
          deploys++;
          return ok(true);
        },
        "deployment.all": () => {
          const sent = (retry.bodies["application.deploy"] ?? []) as ReadonlyArray<{
            readonly title: string;
          }>;
          return ok(
            sent.map(({ title }, index) => ({
              deploymentId: `d${index + 2}`,
              title,
              status: "done",
              errorMessage: null,
              createdAt: time,
              startedAt: time,
              finishedAt: time,
            })),
          );
        },
        "docker.getServiceContainersByAppName": () =>
          ok(
            deploys === 0
              ? []
              : [
                  {
                    containerId: `t${deploys}`,
                    state: "Running",
                    currentState: "Running 1 second ago",
                    error: "",
                  },
                ],
          ),
        "docker.getConfig": (url) =>
          url.searchParams.get("containerId")?.startsWith("t") === true
            ? ok({
                ServiceID: SERVICE_ID,
                CreatedAt: later,
                Spec: {
                  ForceUpdate: deploys,
                  ContainerSpec: { Image: "traefik/whoami:v1.10" },
                },
              })
            : inspects(swarmService(deploys, [{ PublishedPort: 30080 }]))(url),
      });
      const result = yield* reconcile(attr, {
        ...props,
        ports: undefined,
        rollout: { timeout: "10 seconds", settle: "1 millis" },
      }).pipe(provide(retry));
      expect(result).toMatchObject({ ports: output.ports, portsUnsettled: undefined });
      expect(written(retry.calls)).toEqual({ "application.deploy": deploys });
      expect(deploys).toBeGreaterThan(0);
    }),
  );

  it.effect("fails with ApplicationIdChanged when the props name another id", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        reconcile(output, { ...props, applicationId: "a2" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationIdChanged", from: "a1", to: "a2" });
      expect(fake.calls["application.one"]).toBe(undefined);
    }),
  );
});

/** A candidate found by id, as `read` offers it for adoption. */
const candidate: ApplicationAttributes = {
  ...output,
  ports: [],
  rollout: undefined,
  deploymentId: undefined,
  markerValue: undefined,
  adopted: true,
  claimed: false,
};

const GIT_URL = "https://github.com/traefik/whoami.git";
const BUILT = `${output.appName}:latest`;
/** {@link BUILT} as Dokploy tags it for the registry `r1` of {@link sourceRoutes}. */
const PUSHED = `127.0.0.1:30081/alchemy-test-user/${BUILT}`;

/** The live columns of {@link GIT_URL} on `master`, built with its Dockerfile, env file off. */
const gitColumns = {
  sourceType: "git",
  dockerImage: null,
  customGitUrl: GIT_URL,
  customGitBranch: "master",
  customGitBuildPath: "/",
  enableSubmodules: false,
  buildType: "dockerfile",
  dockerfile: "Dockerfile",
  dockerContextPath: null,
  dockerBuildStage: null,
  herokuVersion: null,
  railpackVersion: null,
  publishDirectory: null,
  isStaticSpa: false,
  createEnvFile: false,
};

const gitProps: ApplicationProps = {
  ...props,
  source: { type: "git", url: GIT_URL, branch: "master", build: { type: "dockerfile" } },
};

/** What state records for `a1` after a deploy of {@link gitProps} at `commit`. */
const gitOutput: ApplicationAttributes = {
  ...output,
  image: null,
  source: {
    type: "git",
    url: GIT_URL,
    branch: "master",
    buildPath: "/",
    submodules: false,
    build: {
      buildType: "dockerfile",
      dockerfile: "Dockerfile",
      dockerContextPath: null,
      dockerBuildStage: null,
      herokuVersion: null,
      railpackVersion: null,
      publishDirectory: null,
      isStaticSpa: false,
    },
  },
  serviceId: SERVICE_ID,
  rollout: {
    ...output.rollout!,
    image: "",
    source: {
      url: GIT_URL,
      branch: "master",
      buildPath: "/",
      submodules: false,
      build: {
        buildType: "dockerfile",
        dockerfile: "Dockerfile",
        dockerContextPath: null,
        dockerBuildStage: null,
        herokuVersion: null,
        railpackVersion: null,
        publishDirectory: null,
        isStaticSpa: false,
      },
      envFile: false,
      revision: null,
    },
  },
};

/**
 * A one-node Dokploy whose `a1` row takes every `application.update`, and
 * whose `n`th deploy runs the row's image, or builds {@link BUILT} at
 * {@link commitOf} `n` for a Git source, with the row's Swarm settings and
 * labels as Dokploy applies them. `onSend` runs as each deploy is sent;
 * `apply` gives the row the service then runs, and the one it runs before
 * the first deploy. With `server`, that Docker is the server's: the row
 * runs there, the server reads as one Dokploy can use with the node
 * {@link NODE}, and every Docker read sent anywhere else is refused and
 * kept in `misplaced`.
 */
const gitDokploy = (
  start: Record<string, unknown>,
  extra: Record<string, Route> = {},
  onSend: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
  apply: (row: Record<string, unknown>) => Record<string, unknown> = (row) => row,
  server?: string,
) => {
  const misplaced: Array<string> = [];
  let row: Record<string, unknown> = detail(start);
  let applied = apply(row);
  let deploys = 0;
  const image = () =>
    row.sourceType === "docker" ? String(row.dockerImage) : row.registryId ? PUSHED : BUILT;
  const time = "2026-11-30T02:46:27.570Z";
  const later = "2026-11-30T02:46:28.570Z";
  const fake = instance(
    placed(server, misplaced, {
      ...routes(),
      ...(server === undefined
        ? {}
        : {
            "server.one": serverOne(),
            // A server runs none of the panel's own services.
            "swarm.getNodeApps": ok([]),
            "cluster.getNodes": ok([
              {
                ID: NODE,
                Spec: { Role: "manager", Availability: "active" },
                Status: { State: "ready" },
              },
            ]),
          }),
      "application.one": () => ok(row),
      "application.update": () => {
        const sent = fake.bodies["application.update"]!;
        const { applicationId: _, ...columns } = sent[sent.length - 1] as Record<string, unknown>;
        row = { ...row, ...columns };
        return ok(true);
      },
      "application.deploy": () => {
        deploys++;
        row = onSend(row);
        applied = apply(row);
        return ok(true);
      },
      "swarm.getNodes": ok([{ ID: "n1", Status: "Ready", Availability: "Active" }]),
      "patch.byEntityId": ok([]),
      "deployment.all": () => {
        const sent = (fake.bodies["application.deploy"] ?? []) as ReadonlyArray<{
          readonly title: string;
        }>;
        return ok(
          sent.map(({ title }, index) => ({
            deploymentId: `d${index + 2}`,
            title,
            description: `Commit: ${commitOf(index + 1)}`,
            status: "done",
            errorMessage: null,
            createdAt: time,
            startedAt: time,
            finishedAt: time,
          })),
        );
      },
      "docker.getServiceContainersByAppName": () =>
        ok(
          deploys === 0
            ? []
            : [
                {
                  containerId: `t${deploys}`,
                  state: "Running",
                  currentState: "Running 1 second ago",
                  error: "",
                },
              ],
        ),
      "docker.getConfig": (url) => {
        const asked = url.searchParams.get("containerId") ?? "";
        if (asked.startsWith("t")) {
          return ok({
            ServiceID: SERVICE_ID,
            CreatedAt: later,
            Spec: { ForceUpdate: deploys, ContainerSpec: { Image: image() } },
          });
        }
        if (asked !== SERVICE_ID) return ok({ RepoTags: [image()] });
        const service = swarmService(deploys, [{ PublishedPort: 30080 }]);
        const template = service.Spec.TaskTemplate;
        // What `generateConfigContainer` sends for the row, as Docker reports it.
        return ok({
          ...service,
          Spec: {
            ...service.Spec,
            TaskTemplate: {
              ...template,
              ContainerSpec: {
                ...template.ContainerSpec,
                Image: image(),
                ...(applied.env
                  ? { Env: Redacted.value(swarmEnv(Redacted.make(String(applied.env)))) }
                  : {}),
                Labels: { ...(applied.labelsSwarm as object), ...OWNER },
                ...(applied.healthCheckSwarm !== null && { Healthcheck: applied.healthCheckSwarm }),
                ...(applied.stopGracePeriodSwarm !== null && {
                  StopGracePeriod: applied.stopGracePeriodSwarm,
                }),
              },
              ...(applied.restartPolicySwarm !== null && {
                RestartPolicy: applied.restartPolicySwarm,
              }),
              Placement: applied.placementSwarm ?? {
                Constraints: (applied.mounts as []).length > 0 ? ["node.role==manager"] : [],
              },
            },
            UpdateConfig: applied.updateConfigSwarm ?? {
              Parallelism: 1,
              Order: "start-first",
              FailureAction: "rollback",
            },
            RollbackConfig: applied.rollbackConfigSwarm ?? { Parallelism: 1, Order: "start-first" },
          },
        });
      },
      ...extra,
    }),
  );
  return Object.assign(fake, { misplaced });
};

/**
 * `table` with each Docker read refused, and its procedure kept in
 * `misplaced`, unless it is sent to `server`. Without `server`, `table`.
 */
const placed = (
  server: string | undefined,
  misplaced: Array<string>,
  table: Record<string, Route>,
): Record<string, Route> =>
  server === undefined
    ? table
    : Object.fromEntries(
        Object.entries(table).map(([procedure, route]) => [
          procedure,
          /^(docker|swarm|cluster)\./.test(procedure)
            ? (url: URL) => {
                if (url.searchParams.get("serverId") !== server) {
                  misplaced.push(procedure);
                  return { status: 404, body: "<html>not this Docker</html>" };
                }
                return typeof route === "function" ? route(url) : route;
              }
            : route,
        ]),
      );

/** The full hash Dokploy records for the `n`th build. */
const commitOf = (n: number) => `${n}`.padStart(40, "c");

const quickly = { rollout: { timeout: "10 seconds", settle: "1 millis" } } as const;

describe("Application Git source", () => {
  it.live("writes a Git source, its build and the env-file setting in one update", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({});
      const result = yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        {
          ...gitProps,
          source: {
            type: "git",
            url: GIT_URL,
            branch: "master",
            buildPath: "/app",
            build: { type: "dockerfile", dockerfile: "build/Dockerfile", target: "prod" },
          },
          ...quickly,
        },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        {
          applicationId: "a1",
          sourceType: "git",
          customGitUrl: GIT_URL,
          customGitBranch: "master",
          customGitBuildPath: "/app",
          enableSubmodules: false,
          buildType: "dockerfile",
          dockerfile: "build/Dockerfile",
          dockerContextPath: null,
          dockerBuildStage: "prod",
          herokuVersion: null,
          railpackVersion: null,
          publishDirectory: null,
          isStaticSpa: false,
          createEnvFile: false,
          autoDeploy: false,
        },
      ]);
      expect(result).toMatchObject({
        source: { type: "git", url: GIT_URL, buildPath: "/app" },
        commit: commitOf(1),
        deploymentId: "d2",
      });
    }),
  );

  it.live("deploys again, writing nothing, when only the revision changes", () =>
    Effect.gen(function* () {
      const fake = gitDokploy(gitColumns);
      const result = yield* reconcile(gitOutput, {
        ...gitProps,
        source: { ...(gitProps.source as object), revision: "2" } as ApplicationProps["source"],
        ...quickly,
      }).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
      expect(result.rollout?.source?.revision).toBe("2");
    }),
  );

  it.live("turns the env file off on a Docker image with no deploy", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ createEnvFile: true })));
      yield* reconcile(output, props).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", createEnvFile: false },
      ]);
    }),
  );

  it.live("fails a Docker deploy whose env-file setting changes before it is sent", () =>
    Effect.gen(function* () {
      // The read right before the send is the fourth.
      let reads = 0;
      const fake = instance({
        ...routes(),
        "application.one": () => ok(detail(++reads >= 4 ? { createEnvFile: true } : {})),
      });
      const error = yield* Effect.flip(
        reconcile(output, { ...props, replicas: 2, ...quickly }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationSourceChanged", at: "send" });
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.live("fails a Docker deploy whose env-file setting changes while it runs", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, {}, (row) => ({ ...row, createEnvFile: true }));
      const error = yield* Effect.flip(
        reconcile(
          { ...output, serviceId: SERVICE_ID },
          { ...props, source: { type: "docker", image: "traefik/whoami:v1.11" }, ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationSourceChanged", at: "success" });
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
    }),
  );

  it.live("switches back to a Docker image in one update and clears the commit", () =>
    Effect.gen(function* () {
      const fake = gitDokploy(gitColumns);
      const result = yield* reconcile(
        { ...gitOutput, commit: commitOf(9) },
        { ...props, ...quickly },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", sourceType: "docker", dockerImage: "traefik/whoami:v1.10" },
      ]);
      expect(result).toMatchObject({ source: { type: "docker" }, image: "traefik/whoami:v1.10" });
      expect(result.commit).toBe(undefined);
    }),
  );

  it.live("plans nothing, and deploys nothing, when the Git source is unchanged", () =>
    Effect.gen(function* () {
      const fake = gitDokploy(gitColumns);
      expect(yield* diff(gitOutput, gitProps).pipe(provide(fake))).toBe(undefined);
      yield* reconcile(gitOutput, gitProps).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["the revision", { revision: "2" }],
    ["the branch", { branch: "feat-bench" }],
    ["the build type", { build: { type: "railpack" } }],
  ] as const)("plans an update when %s changes", ([, change]) =>
    Effect.gen(function* () {
      const news = { ...gitProps, source: { ...gitProps.source, ...change } } as ApplicationProps;
      const plan = yield* diff(gitOutput, news).pipe(provide(gitDokploy(gitColumns)));
      expect(plan).toEqual({ action: "update" });
    }),
  );

  it.live.each([
    [
      "Swarm lists two nodes",
      {
        "swarm.getNodes": ok([
          { ID: "n1", Status: "Ready", Availability: "Active" },
          { ID: "n2", Status: "Ready", Availability: "Active" },
        ]),
      },
      "Dokploy.ApplicationSingleNodeRequired",
    ],
    [
      "a patch is enabled",
      { "patch.byEntityId": ok([{ patchId: "x", enabled: true }]) },
      "Dokploy.ApplicationUnsupported",
    ],
  ] as const)("writes nothing when %s", ([, extra, tag]) =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, extra as Record<string, Route>);
      const error = yield* Effect.flip(
        reconcile({ ...output, serviceId: SERVICE_ID }, { ...gitProps, ...quickly }).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({ _tag: tag });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("creates no Git app on a Swarm of more than one node", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(),
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: null,
          projectId: "p1",
          isDefault: true,
          env: "",
        }),
        "project.one": ok({ environments: [{ environmentId: "e1", applications: [] }] }),
        "swarm.getNodes": ok([
          { ID: "n1", Status: "Ready", Availability: "Active" },
          { ID: "n2", Status: "Ready", Availability: "Active" },
        ]),
        "application.create": ok({ applicationId: "a1" }),
      });
      const error = yield* Effect.flip(reconcile(undefined, gitProps).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationSingleNodeRequired",
        applicationId: undefined,
        nodes: 2,
      });
      expect(error.message).toContain("so it was not created");
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("refuses an adopted app whose env file a static build would publish", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ ...gitColumns, createEnvFile: true });
      const error = yield* Effect.flip(
        reconcile(
          { ...gitOutput, adopted: true },
          {
            ...gitProps,
            source: { type: "git", url: GIT_URL, branch: "master", build: { type: "static" } },
            ...quickly,
          },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        field: "createEnvFile",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("fails when the branch changes while the deploy runs", () =>
    Effect.gen(function* () {
      // Someone else moves the branch as the build starts.
      const fake = gitDokploy(gitColumns, {}, (row) => ({ ...row, customGitBranch: "feat-bench" }));
      const error = yield* Effect.flip(
        reconcile(gitOutput, {
          ...gitProps,
          source: { ...(gitProps.source as object), revision: "2" } as ApplicationProps["source"],
          ...quickly,
        }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationSourceChanged", at: "success" });
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
    }),
  );
});

const CANARY = "alchemy-test-password-canary-27c4";
const PRIVATE = "127.0.0.1:30081/alchemy-test-seed/whoami:v1.11";
const pull = {
  registryUrl: "127.0.0.1:30081",
  username: "alchemy-test-user",
  password: Redacted.make(CANARY),
};
const SSH_URL = "git@gitea.invalid:alchemy-test/repo.git";
const sshProps: ApplicationProps = {
  ...props,
  source: {
    type: "git",
    url: SSH_URL,
    sshKeyId: "k1",
    branch: "main",
    build: { type: "dockerfile" },
  },
  ...quickly,
};

/** A connection as `gitProvider.getAll` lists it. */
const connection = (providerType: string, typed: Record<string, unknown>) => ({
  gitProviderId: `gp-${providerType}`,
  name: "alchemy-test-connection",
  providerType,
  userId: "u1",
  organizationId: "org-1",
  sharedWithOrganization: false,
  gitlab: null,
  bitbucket: null,
  gitea: null,
  github: null,
  [providerType]: typed,
});

/** `gitea.one` for `g1`, with a public https URL and no internal URL, and `change` applied. */
const giteaOne = (change: Record<string, unknown> = {}) => ({
  giteaId: "g1",
  giteaUrl: "https://gitea.invalid",
  giteaInternalUrl: null,
  clientId: null,
  gitProviderId: "gp-gitea",
  gitProvider: connection("gitea", {}),
  ...change,
});

/** `gitlab.one` for `l1`, with a public https URL and no internal URL, and `change` applied. */
const gitlabOne = (change: Record<string, unknown> = {}) => ({
  gitlabId: "l1",
  gitlabUrl: "https://gitlab.invalid",
  gitlabInternalUrl: null,
  applicationId: "app",
  redirectUri: "https://dokploy.invalid/api/providers/gitlab/callback",
  groupName: null,
  accessToken: "set",
  gitProviderId: "gp-gitlab",
  gitProvider: connection("gitlab", {}),
  ...change,
});

/** What the sources' admission reads: one key, one registry and a connection of each type. */
const sourceRoutes = (change: Record<string, Route> = {}): Record<string, Route> => ({
  "settings.getWebServerSettings": ok({ id: "instance-1", buildsConcurrency: 1 }),
  "sshKey.all": ok([
    { sshKeyId: "k1", name: "alchemy-test-k1", description: null, publicKey: "ssh-ed25519 AAAA" },
  ]),
  "gitProvider.getAll": ok([
    connection("gitea", { giteaId: "g1", giteaUrl: "https://gitea.invalid", isConfigured: false }),
    connection("gitlab", {
      gitlabId: "l1",
      gitlabUrl: "https://gitlab.invalid",
      isConfigured: false,
    }),
    connection("github", {
      githubId: "h1",
      githubAppName: null,
      githubInstallationId: "1",
      githubUrl: "https://github.com",
      isConfigured: true,
    }),
  ]),
  "gitea.testConnection": ok("Found 1 repositories"),
  "gitea.one": ok(giteaOne()),
  "gitlab.one": ok(gitlabOne()),
  "registry.one": ok({
    registryId: "r1",
    registryName: "alchemy-test-r1",
    imagePrefix: null,
    username: "alchemy-test-user",
    registryUrl: "127.0.0.1:30081",
    registryType: "cloud",
    organizationId: "org-1",
  }),
  ...change,
});

/** Reconcile `current` to `news`, as a deploy after one of `olds`. */
const reconcileFrom = (
  current: ApplicationAttributes,
  news: ApplicationProps,
  olds: ApplicationProps,
) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds,
      output: current,
      session: noteTaker().session,
      bindings: [],
    }),
  );

describe("Application sources", () => {
  const privateProps: ApplicationProps = {
    ...props,
    source: { type: "docker", image: PRIVATE, credentials: pull },
    ...quickly,
  };
  const onPrivate: ApplicationAttributes = {
    ...output,
    image: PRIVATE,
    serviceId: SERVICE_ID,
    rollout: { ...output.rollout!, image: PRIVATE },
  };

  it.live("writes pull credentials and deploys, which pulls with them, keeping no password", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ dockerImage: PRIVATE });
      const result = yield* reconcile(onPrivate, privateProps).pipe(provide(fake));
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", ...pull, password: CANARY },
      ]);
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(result.source).toEqual({
        type: "docker",
        credentials: { registryUrl: pull.registryUrl, username: pull.username, hasPassword: true },
      });
      expect(result.sourceRefs).toMatchObject([{ username: pull.username, password: true }]);
      expect(JSON.stringify(result)).not.toContain(CANARY);
    }),
  );

  it.live("writes a changed password alone and deploys, and nothing for the same one", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ dockerImage: PRIVATE });
      const first = yield* reconcile(onPrivate, privateProps).pipe(provide(fake));
      const rotated = { ...pull, password: Redacted.make(`${CANARY}-2`) };
      const news = {
        ...privateProps,
        source: { type: "docker", image: PRIVATE, credentials: rotated },
      };
      yield* reconcileFrom(first, news as ApplicationProps, privateProps).pipe(provide(fake));
      expect(fake.bodies["application.update"]?.[1]).toEqual({
        applicationId: "a1",
        ...pull,
        password: `${CANARY}-2`,
      });
      expect(written(fake.calls)).toEqual({ "application.update": 2, "application.deploy": 2 });
      const plan = yield* diff(first, news, news).pipe(provide(fake));
      expect(plan).toBeUndefined();
      expect(yield* diff(first, news, privateProps).pipe(provide(fake))).toEqual({
        action: "update",
      });
    }),
  );

  it.effect(
    "retries and destroys an app whose first push failed, which left its built image and no service",
    () =>
      Effect.gen(function* () {
        // The build tagged the image with the app name before the push was
        // refused, and the listing, which works, shows no service.
        let deleted = false;
        const fake = instance({
          ...routes(),
          "application.one": () =>
            deleted ? notFound("application.one", "Service not found") : ok(detail()),
          "application.delete": () => {
            deleted = true;
            return ok({ applicationId: "a1", name: "web" });
          },
          "docker.getConfig": ok({ RepoTags: [BUILT] }),
        });
        const pushFailed = { ...output, serviceId: undefined };
        yield* reconcile(pushFailed, { ...props, description: "new" }).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1 });
        yield* destroy(pushFailed).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1, "application.delete": 1 });
      }),
  );

  /**
   * A fake for a private image whose deploys pull with the row's password,
   * each one failing when `fails` holds for the row it was sent with, plus
   * `extra`.
   */
  const pulling = (
    fails: (row: Record<string, unknown>) => boolean,
    extra: Record<string, Route> = {},
  ) => {
    // The password each deploy was sent with, and whether it failed.
    const sentWith: Array<unknown> = [];
    const failed: Array<boolean> = [];
    const time = "2026-11-30T02:46:27.570Z";
    const fake = gitDokploy(
      { dockerImage: PRIVATE },
      {
        "deployment.all": () =>
          ok(
            ((fake.bodies["application.deploy"] ?? []) as ReadonlyArray<{ title: string }>).map(
              ({ title }, index) => ({
                deploymentId: `d${index + 2}`,
                title,
                description: null,
                status: failed[index] ? "error" : "done",
                errorMessage: null,
                createdAt: time,
                startedAt: time,
                finishedAt: time,
              }),
            ),
          ),
        ...extra,
      },
      (row) => {
        sentWith.push(row.password);
        failed.push(fails(row));
        return row;
      },
    );
    return { fake, sentWith };
  };

  it.live("writes the declared password again after a failed rotation is rolled back", () =>
    Effect.gen(function* () {
      const bad = `${CANARY}-bad`;
      const { fake, sentWith } = pulling((row) => row.password === bad);
      const first = yield* reconcile(onPrivate, privateProps).pipe(provide(fake));
      const rotated = {
        ...privateProps,
        source: {
          type: "docker",
          image: PRIVATE,
          credentials: { ...pull, password: Redacted.make(bad) },
        },
      } as ApplicationProps;
      const { result, attr } = yield* stateAfter(
        first,
        reconcileFrom(first, rotated, privateProps),
        fake,
      );
      expect(result).toMatchObject({ _tag: "Failure" });
      expect(attr.rolloutPending).toBe(true);
      // The last successful props, which Alchemy passes as olds, hold the
      // restored password too.
      yield* reconcileFrom(attr, privateProps, privateProps).pipe(provide(fake));
      expect(fake.bodies["application.update"]?.[2]).toEqual({
        applicationId: "a1",
        ...pull,
        password: CANARY,
      });
      expect(sentWith).toEqual([CANARY, bad, CANARY]);
    }),
  );

  it.live(
    "keeps a rollout pending in the row of a refused destroy, so dropped credentials are pulled without",
    () =>
      Effect.gen(function* () {
        // Pulling without credentials fails until the image is made public.
        let pullable = false;
        const { fake } = pulling((row) => row.password === null && !pullable);
        const first = yield* reconcile(onPrivate, privateProps).pipe(provide(fake));
        const publicProps = { ...privateProps, source: { type: "docker", image: PRIVATE } };
        // A refused destroy leaves the row `deleting`; the next deploy
        // resumes it as a create, and its first pull fails.
        const resumed = yield* Effect.gen(function* () {
          const result = yield* Effect.result(
            reconcileFrom(first, publicProps as ApplicationProps, privateProps),
          );
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return { result, attr: (row as unknown as { attr: ApplicationAttributes }).attr };
        }).pipe(provide(fake, { Res: { ...engineRow(first), status: "deleting" } }));
        expect(resumed.result).toMatchObject({ _tag: "Failure" });
        expect(resumed.attr.rolloutPending).toBe(true);
        expect(fake.bodies["application.update"]?.[1]).toMatchObject({ password: null });
        // The retry, with the credentials already cleared, still pulls.
        pullable = true;
        yield* reconcileFrom(resumed.attr, publicProps as ApplicationProps, privateProps).pipe(
          provide(fake),
        );
        expect(written(fake.calls)).toMatchObject({ "application.deploy": 3 });
      }),
  );

  // A refused destroy keeps the props the deploy before it had written into
  // state, applied or not, and the next deploy resumes the application.
  const resumeDeleting = (
    attr: ApplicationAttributes,
    news: ApplicationProps,
    fake: ReturnType<typeof instance>,
  ) =>
    resume(attr, news).pipe(
      provide(fake, { Res: { ...engineRow(attr), status: "deleting", props: news } }),
    );

  it.live(
    "writes and pulls with a rotated password when resuming a refused destroy after the rotation failed before any write",
    () =>
      Effect.gen(function* () {
        let reachable = true;
        const { fake, sentWith } = pulling(() => false, {
          "deployment.queueList": () =>
            reachable ? ok([]) : refusal("deployment.queueList", 400, "unavailable"),
        });
        const first = yield* reconcile(onPrivate, privateProps).pipe(provide(fake));
        const rotated = {
          ...privateProps,
          source: {
            type: "docker",
            image: PRIVATE,
            credentials: { ...pull, password: Redacted.make(`${CANARY}-2`) },
          },
        } as ApplicationProps;
        reachable = false;
        const failed = yield* stateAfter(first, reconcileFrom(first, rotated, privateProps), fake);
        reachable = true;
        expect(failed.result).toMatchObject({ _tag: "Failure" });
        expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
        yield* resumeDeleting(failed.attr, rotated, fake);
        expect(fake.bodies["application.update"]?.[1]).toEqual({
          applicationId: "a1",
          ...pull,
          password: `${CANARY}-2`,
        });
        expect(sentWith).toEqual([CANARY, `${CANARY}-2`]);
      }),
  );

  it.live("gives an env whose deploy failed a new revision when resuming a refused destroy", () =>
    Effect.gen(function* () {
      let failing = false;
      const { fake } = pulling(() => failing);
      const withEnv: ApplicationProps = { ...privateProps, env: { A: "1" } };
      const first = yield* reconcile(onPrivate, withEnv).pipe(provide(fake));
      const changed: ApplicationProps = { ...withEnv, env: { A: "2" } };
      failing = true;
      const failed = yield* stateAfter(first, reconcileFrom(first, changed, withEnv), fake);
      failing = false;
      expect(failed.result).toMatchObject({ _tag: "Failure" });
      const resumed = yield* resumeDeleting(failed.attr, changed, fake);
      expect(resumed.envRevision).toEqual(expect.any(String));
      expect(resumed.envRevision).not.toBe(first.envRevision);
    }),
  );

  it.live.each([
    ["is 2", { id: "instance-1", buildsConcurrency: 2 }, 2],
    ["cannot be read", { id: "instance-1" }, undefined],
  ] as const)(
    "refuses an SSH source while buildsConcurrency %s, writing nothing",
    ([, settings, value]) =>
      Effect.gen(function* () {
        const fake = gitDokploy(
          {},
          sourceRoutes({ "settings.getWebServerSettings": ok(settings) }),
        );
        const error = yield* Effect.flip(
          reconcile({ ...output, serviceId: SERVICE_ID }, sshProps).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationSshBuildsConcurrency",
          applicationId: "a1",
          buildsConcurrency: value,
        });
        expect(error.message).toContain("buildsConcurrency");
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.live("refuses an SSH key the organization does not hold, writing nothing", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, sourceRoutes({ "sshKey.all": ok([]) }));
      const error = yield* Effect.flip(
        reconcile({ ...output, serviceId: SERVICE_ID }, sshProps).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.SshKeyNotFound", sshKeyId: "k1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("switches to an SSH source and away again, clearing the key it wrote", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, sourceRoutes());
      const ssh = yield* reconcile({ ...output, serviceId: SERVICE_ID }, sshProps).pipe(
        provide(fake),
      );
      expect(fake.bodies["application.update"]?.[0]).toMatchObject({
        sourceType: "git",
        customGitUrl: SSH_URL,
        customGitSSHKeyId: "k1",
      });
      expect(ssh.source).toMatchObject({ type: "git", url: SSH_URL, sshKeyId: "k1" });
      expect(ssh.rollout?.source).toMatchObject({ url: SSH_URL, sshKeyId: "k1" });

      // A row holding a key this resource cannot show it wrote is refused.
      const unproven = yield* Effect.flip(
        reconcileFrom({ ...ssh, sourceRefs: undefined }, { ...props, ...quickly }, sshProps).pipe(
          provide(fake),
        ),
      );
      expect(unproven).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        field: "customGitSSHKeyId",
      });
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });

      const docker = yield* reconcileFrom(ssh, { ...props, ...quickly }, sshProps).pipe(
        provide(fake),
      );
      expect(fake.bodies["application.update"]?.[1]).toEqual({
        applicationId: "a1",
        sourceType: "docker",
        dockerImage: "traefik/whoami:v1.10",
        customGitSSHKeyId: null,
      });
      expect(docker.source).toEqual({ type: "docker" });
      expect(docker.sourceRefs).toMatchObject([{ sourceType: "docker", customGitSSHKeyId: null }]);
    }),
  );

  it.live("pushes a build to a registry and checks the service runs the pushed image", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, sourceRoutes());
      const result = yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        {
          ...gitProps,
          source: { ...(gitProps.source as ApplicationGitSource), push: { registryId: "r1" } },
          ...quickly,
        },
      ).pipe(provide(fake));
      expect(fake.bodies["application.update"]?.[0]).toMatchObject({ registryId: "r1" });
      expect(fake.calls["registry.one"]).toBeGreaterThan(0);
      expect(result.source).toMatchObject({ type: "git", registryId: "r1" });
      expect(result.rollout?.source).toMatchObject({ registryId: "r1" });
    }),
  );

  it.live("refuses a push registry of another organization, writing nothing", () =>
    Effect.gen(function* () {
      const elsewhere = sourceRoutes()["registry.one"] as { body: object };
      const fake = gitDokploy(
        {},
        sourceRoutes({ "registry.one": ok({ ...elsewhere.body, organizationId: "org-2" }) }),
      );
      const error = yield* Effect.flip(
        reconcile(
          { ...output, serviceId: SERVICE_ID },
          {
            ...gitProps,
            source: { ...(gitProps.source as ApplicationGitSource), push: { registryId: "r1" } },
            ...quickly,
          },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RegistryNotFound", registryId: "r1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("deploys a Gitea source once Gitea lists repositories with the connection", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, sourceRoutes());
      const source = {
        type: "gitea",
        giteaId: "g1",
        owner: "alchemy-test",
        repository: "repo",
        branch: "main",
        build: { type: "dockerfile" },
      } as const;
      const result = yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        { ...props, source, ...quickly },
      ).pipe(provide(fake));
      expect(fake.calls["gitea.testConnection"]).toBe(1);
      expect(fake.bodies["application.update"]?.[0]).toMatchObject({
        sourceType: "gitea",
        giteaId: "g1",
        giteaOwner: "alchemy-test",
        autoDeploy: false,
      });
      expect(result.source).toMatchObject({ type: "gitea", giteaId: "g1" });
      expect(result.rollout?.source).toMatchObject({ type: "gitea", giteaId: "g1" });
      // The row reads back with deploy on push off, so the next deploy
      // writes nothing.
      const declared = { ...props, source, ...quickly };
      yield* reconcileFrom(result, declared, declared).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
    }),
  );

  it.live.each([
    [
      "a GitLab connection before its OAuth step",
      {
        type: "gitlab",
        gitlabId: "l1",
        projectId: 7,
        pathNamespace: "o/r",
        owner: "o",
        repository: "r",
      },
      {},
      { _tag: "Dokploy.ApplicationConnectionNotConfigured", provider: "gitlab", id: "l1" },
    ],
    [
      "a Gitea connection whose token Gitea refuses",
      { type: "gitea", giteaId: "g1", owner: "o", repository: "r" },
      { "gitea.testConnection": refusal("gitea.testConnection", 400, "Gitea API error: 401") },
      { _tag: "Dokploy.GitConnectionFailed", giteaId: "g1", reason: "unauthorized" },
    ],
    [
      "a GitHub connection of another organization",
      { type: "github", githubId: "h1", owner: "o", repository: "r" },
      {
        "gitProvider.getAll": ok([
          {
            ...connection("github", {
              githubId: "h1",
              githubAppName: null,
              githubInstallationId: "1",
              githubUrl: "https://github.com",
              isConfigured: true,
            }),
            organizationId: "org-2",
          },
        ]),
      },
      { _tag: "Dokploy.GitConnectionNotFound", provider: "github", id: "h1" },
    ],
    [
      "a GitHub connection that does not exist",
      { type: "github", githubId: "h2", owner: "o", repository: "r" },
      {},
      { _tag: "Dokploy.GitConnectionNotFound", provider: "github", id: "h2" },
    ],
  ] as const)("refuses %s, writing nothing", ([, repo, extra, expected]) =>
    Effect.gen(function* () {
      const fake = gitDokploy({}, sourceRoutes(extra as Record<string, Route>));
      const source = { ...repo, branch: "main", build: { type: "dockerfile" } };
      const error = yield* Effect.flip(
        reconcile(
          { ...output, serviceId: SERVICE_ID },
          { ...props, source: source as ApplicationProps["source"], ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject(expected);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("adopts an app that pulls with the credentials the props declare, and no other", () =>
    Effect.gen(function* () {
      const live = detail({
        labelsSwarm: { team: "web" },
        ports: [],
        dockerImage: PRIVATE,
        username: pull.username,
        registryUrl: pull.registryUrl,
        password: CANARY,
      });
      const declared = {
        ...props,
        applicationId: "a1",
        ports: undefined,
        source: { type: "docker", image: PRIVATE, credentials: pull },
      } as ApplicationProps;
      const undeclared = { ...declared, source: { type: "docker", image: PRIVATE } } as const;

      const offered = yield* read(declared, {}, instance(routes(live)));
      expect(offered).toMatchObject({ applicationId: "a1" });
      const refused = yield* Effect.flip(read(undeclared, {}, instance(routes(live))));
      expect(refused).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "registry" });

      const claimed = yield* reconcile(candidate, declared).pipe(provide(instance(routes(live))));
      expect(claimed).toMatchObject({ claimed: true, image: PRIVATE });
      expect(JSON.stringify(claimed)).not.toContain(CANARY);
      const unclaimed = yield* Effect.flip(
        reconcile(candidate, undeclared).pipe(provide(instance(routes(live)))),
      );
      expect(unclaimed).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        field: "registry",
      });
    }),
  );

  it.effect.each([
    [
      "a pull password that is not Redacted",
      { type: "docker", image: PRIVATE, credentials: { ...pull, password: CANARY } },
      "source.credentials.password",
    ],
    [
      "a registry URL with a credential",
      {
        type: "docker",
        image: PRIVATE,
        credentials: { ...pull, registryUrl: `alchemy-test:${CANARY}@127.0.0.1:30081` },
      },
      "source.credentials.registryUrl",
    ],
    [
      "an SSH URL with a password",
      {
        ...sshProps.source,
        url: `ssh://git:${CANARY}@gitea.invalid/alchemy-test/repo.git`,
      },
      "source.url",
    ],
  ] as const)("refuses %s before a fresh create or an update is planned", ([, source, field]) =>
    Effect.gen(function* () {
      const news = { ...props, source };
      const read = yield* Effect.flip(
        Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: news as never,
            output: undefined,
            bindings: [],
          } as never),
        ).pipe(provide(instance(routes()))),
      );
      // An update whose environment is not known yet is checked no further.
      const updated = yield* Effect.flip(
        diff(output, { ...news, environmentId: Effect.succeed("e1") }).pipe(
          provide(instance(routes())),
        ),
      );
      for (const error of [read, updated]) {
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
        expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
      }
    }),
  );
});

/** Every Swarm setting, as props and as Dokploy stores them. */
const settings = {
  healthCheck: {
    test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1/ || exit 1"],
    interval: "2 seconds",
    retries: 2,
  },
  restartPolicy: { condition: "on-failure", delay: "1 second", maxAttempts: 3 },
  updateConfig: { parallelism: 1, order: "stop-first", monitor: "1 second" },
  rollbackConfig: { parallelism: 1, order: "stop-first", failureAction: "pause" },
  placement: { constraints: ["node.role==manager"] },
  stopGracePeriod: "5 seconds",
} as const satisfies Partial<ApplicationProps>;
const columns = {
  healthCheckSwarm: {
    Test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1/ || exit 1"],
    Interval: 2_000_000_000,
    Retries: 2,
  },
  restartPolicySwarm: { Condition: "on-failure", Delay: 1_000_000_000, MaxAttempts: 3 },
  updateConfigSwarm: { Parallelism: 1, Order: "stop-first", Monitor: 1_000_000_000 },
  rollbackConfigSwarm: { Parallelism: 1, Order: "stop-first", FailureAction: "pause" },
  placementSwarm: { Constraints: ["node.role==manager"] },
  stopGracePeriodSwarm: 5_000_000_000,
};
const attribute = {
  healthCheck: columns.healthCheckSwarm,
  restartPolicy: columns.restartPolicySwarm,
  updateConfig: columns.updateConfigSwarm,
  rollbackConfig: columns.rollbackConfigSwarm,
  placement: columns.placementSwarm,
  stopGracePeriod: columns.stopGracePeriodSwarm,
};

/** What state records after a deploy of {@link props} with every one of {@link settings}. */
const settled: ApplicationAttributes = {
  ...output,
  serviceId: SERVICE_ID,
  swarm: attribute,
  rollout: {
    ...output.rollout!,
    swarm: swarmComponent(attribute, undefined, undefined),
  },
};

describe("Application Swarm settings", () => {
  it.live("writes each managed setting whole in the one config update and deploys", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({});
      const result = yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        { ...props, ...settings, ...quickly },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(fake.bodies["application.update"]).toEqual([{ applicationId: "a1", ...columns }]);
      expect(result.swarm).toEqual(attribute);
      expect(result.rollout?.swarm).toEqual(settled.rollout?.swarm);
      expect(yield* diff(result, { ...props, ...settings }).pipe(provide(fake))).toBe(undefined);
    }),
  );

  it.live("leaves a setting the props omit alone: no write, no deploy, no check", () =>
    Effect.gen(function* () {
      // The row and the service run every setting; the props manage only one.
      const fake = gitDokploy(columns);
      const news = { ...props, stopGracePeriod: settings.stopGracePeriod };
      expect(yield* diff(settled, news).pipe(provide(fake))).toBe(undefined);
      const result = yield* reconcile(settled, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(result.rollout?.swarm).toEqual(settled.rollout?.swarm);

      // A change to it deploys, and only it is written.
      const longer = { ...news, stopGracePeriod: "6 seconds" as const, ...quickly };
      expect(yield* diff(settled, longer).pipe(provide(fake))).toEqual({ action: "update" });
      yield* reconcile(settled, longer).pipe(provide(fake));
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", stopGracePeriodSwarm: 6_000_000_000 },
      ]);
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
    }),
  );

  it.live("puts Dokploy's defaults back for null and checks the service runs them", () =>
    Effect.gen(function* () {
      const fake = gitDokploy(columns);
      const cleared = Object.fromEntries(Object.keys(settings).map((key) => [key, null]));
      const result = yield* reconcile(settled, { ...props, ...cleared, ...quickly }).pipe(
        provide(fake),
      );
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", ...Object.fromEntries(Object.keys(columns).map((k) => [k, null])) },
      ]);
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(result.swarm).toEqual(DEFAULT_SWARM);
    }),
  );

  it.live("fails the rollout while the service still runs a field the setting dropped", () =>
    Effect.gen(function* () {
      // The deploy leaves the old update config on the service.
      const fake = gitDokploy(columns, {}, undefined, (row) => ({
        ...row,
        updateConfigSwarm: columns.updateConfigSwarm,
      }));
      const error = yield* Effect.flip(
        reconcile(settled, {
          ...props,
          ...settings,
          updateConfig: { parallelism: 1, order: "stop-first" },
          ...quickly,
        }).pipe(provide(fake)),
      );
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", updateConfigSwarm: { Parallelism: 1, Order: "stop-first" } },
      ]);
      expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "config-changed" });
    }),
  );

  it.live.each([
    ["another constraint", { constraints: ["node.labels.zone==a"] }],
    ["a spread preference only", { preferences: [{ spread: "node.labels.zone" }] }],
    ["no constraint", {}],
  ] as const)("refuses to move an app with mounts to %s before any write", ([, placement]) =>
    Effect.gen(function* () {
      const fake = gitDokploy({ mounts: [{ mountId: "m1" }] });
      const error = yield* Effect.flip(
        reconcile({ ...output, serviceId: SERVICE_ID }, { ...props, placement, ...quickly }).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "placement" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live.each([
    ["the props omit", undefined],
    ["the props declare", { constraints: ["node.labels.zone==a"] }],
  ] as const)(
    "refuses to deploy an app with mounts under a saved placement %s that its service does not run",
    ([, placement]) =>
      Effect.gen(function* () {
        // The placement was saved in Dokploy and never deployed: the service
        // still runs Dokploy's default.
        const fake = gitDokploy(
          { mounts: [{ mountId: "m1" }], placementSwarm: { Constraints: ["node.labels.zone==a"] } },
          {},
          undefined,
          (row) => ({ ...row, placementSwarm: null }),
        );
        const error = yield* Effect.flip(
          reconcile(
            { ...output, serviceId: SERVICE_ID },
            {
              ...props,
              source: { type: "docker", image: "traefik/whoami:v1.11" },
              placement,
              ...quickly,
            },
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationUnsupported",
          field: "placement",
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.live("keeps an app with mounts where Dokploy's default placement puts it", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ mounts: [{ mountId: "m1" }] });
      // null is the default, and the default's own constraint is the same
      // placement. Starting to manage a setting deploys once.
      yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        { ...props, placement: null, ...quickly },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
      yield* reconcile(
        { ...output, serviceId: SERVICE_ID },
        { ...props, placement: settings.placement, ...quickly },
      ).pipe(provide(fake));
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", placementSwarm: columns.placementSwarm },
      ]);
    }),
  );

  it.effect("plans an update when the row holds another value of a managed setting", () =>
    Effect.gen(function* () {
      const news = { ...props, ...settings };
      const changed = { ...settled, swarm: { ...attribute, stopGracePeriod: 1 } };
      expect(yield* diff(changed, news).pipe(provide(gitDokploy(columns)))).toEqual({
        action: "update",
      });
    }),
  );

  it.effect("adopts the live settings as what runs, and deploys nothing for them", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ ...columns, labelsSwarm: { team: "web" } })));
      const news = { ...props, ...settings, applicationId: "a1", ports: undefined };
      const claimed = yield* reconcile(candidate, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(claimed.rollout?.swarm).toEqual(settled.rollout?.swarm);
      const again = instance(
        routes(detail({ ...columns, labelsSwarm: { [MARKER_LABEL]: adopted } })),
      );
      yield* reconcile(claimed, news).pipe(provide(again));
      expect(written(again.calls)).toEqual({});
    }),
  );
});

/** The state row of `Res` after `run` under the engine's in-flight row for `current`. */
const stateAfter = (
  current: ApplicationAttributes,
  run: ReturnType<typeof reconcile>,
  fake: ReturnType<typeof instance>,
) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(run);
    const state = yield* yield* State.State;
    const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
    return { result, attr: (row as unknown as { readonly attr: ApplicationAttributes }).attr };
  }).pipe(provide(fake, { Res: engineRow(current) }));

describe("Application labels", () => {
  const labelled = { team: "web", [MARKER_LABEL]: created };

  it.live(
    "sets the listed labels, keeps the others and the marker, and checks the containers",
    () =>
      Effect.gen(function* () {
        const fake = gitDokploy({});
        const news = { ...props, labels: { tier: "1" } };
        const result = yield* reconcile(
          { ...output, serviceId: SERVICE_ID },
          { ...news, ...quickly },
        ).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
        expect(fake.bodies["application.update"]).toEqual([
          { applicationId: "a1", labelsSwarm: { ...labelled, tier: "1" } },
        ]);
        expect(result).toMatchObject({ labels: { tier: "1" }, labelKeys: ["tier"] });
        expect(result.labelsUnsettled).toBe(undefined);
        expect(yield* diff(result, news).pipe(provide(fake))).toBe(undefined);

        // Containers that miss the label fail the rollout.
        const unlabelled = gitDokploy({}, {}, undefined, (row) => ({
          ...row,
          labelsSwarm: labelled,
        }));
        const error = yield* Effect.flip(
          reconcile({ ...output, serviceId: SERVICE_ID }, { ...news, ...quickly }).pipe(
            provide(unlabelled),
          ),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "config-changed" });
      }),
  );

  it.effect.each([
    ["the same value", "web"],
    ["another value", "api"],
  ])("refuses a live label it did not set, with %s, before any write", ([, value]) =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        reconcile(output, { ...props, labels: { team: value } }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationLabelConflict", key: "team" });
      expect(error.message).not.toContain(value);
      expect(written(fake.calls)).toEqual({});

      // Adoption records no labels, so it refuses before the marker too.
      const adopting = instance(routes(detail({ labelsSwarm: { team: "web" } })));
      const claimed = yield* Effect.flip(
        reconcile(candidate, {
          ...props,
          applicationId: "a1",
          ports: undefined,
          labels: { team: value },
        }).pipe(provide(adopting)),
      );
      expect(claimed).toMatchObject({ _tag: "Dokploy.ApplicationLabelConflict", key: "team" });
      expect(written(adopting.calls)).toEqual({});
    }),
  );

  it.live("refuses a label first seen on the guard's read, and records no intent for it", () =>
    Effect.gen(function* () {
      // The reads the reconcile plans from do not show the label; the guard's does.
      let reads = 0;
      const fake = instance({
        ...routes(),
        "application.one": () =>
          ok(detail({ labelsSwarm: ++reads <= 2 ? labelled : { ...labelled, tier: "1" } })),
      });
      const { result, attr } = yield* stateAfter(
        output,
        reconcile(output, { ...props, labels: { tier: "1" }, ...quickly }),
        fake,
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.ApplicationLabelConflict", key: "tier" },
      });
      expect(written(fake.calls)).toEqual({});
      expect(attr.labelKeys).toBe(undefined);
    }),
  );

  it.live("refuses to change or remove a label an interrupted write may have set", () =>
    Effect.gen(function* () {
      // The label write lands, but its answer never arrives.
      let labels: Record<string, string> = labelled;
      const first = instance({
        ...routes(),
        "application.one": () => ok(detail({ labelsSwarm: labels })),
        "application.update": () => {
          labels = (first.bodies["application.update"]!.at(-1) as { labelsSwarm: typeof labels })
            .labelsSwarm;
          return refusal("application.update", 400, "unavailable");
        },
      });
      const { attr } = yield* stateAfter(
        output,
        reconcile(output, { ...props, labels: { tier: "1" }, ...quickly }),
        first,
      );
      expect(labels).toEqual({ ...labelled, tier: "1" });
      expect(attr).toMatchObject({ labelsPending: ["tier"], rolloutPending: true });
      expect(attr.labelKeys).toBe(undefined);

      // Nothing shows who set it, so it is neither removed nor taken over.
      for (const listed of [{}, { tier: "1" }] as ReadonlyArray<Record<string, string>>) {
        const next = gitDokploy({ labelsSwarm: labels });
        const error = yield* Effect.flip(
          reconcile(
            { ...attr, serviceId: SERVICE_ID },
            { ...props, labels: listed, ...quickly },
          ).pipe(provide(next)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationLabelConflict", key: "tier" });
        expect(written(next.calls)).toEqual({});
      }

      // Left alone, it stays pending.
      const omitted = gitDokploy({ labelsSwarm: labels });
      const kept = yield* reconcile(
        { ...attr, serviceId: SERVICE_ID },
        { ...props, ...quickly },
      ).pipe(provide(omitted));
      expect(kept).toMatchObject({ labelsPending: ["tier"], labels: {} });
      expect(kept.labelKeys).toBe(undefined);
    }),
  );

  it.live("manages a label once a read shows the write set it, before the rollout ends", () =>
    Effect.gen(function* () {
      // The containers miss the label, so the rollout fails after the write.
      const fake = gitDokploy({}, {}, undefined, (row) => ({ ...row, labelsSwarm: labelled }));
      const current = { ...output, serviceId: SERVICE_ID };
      const { result, attr } = yield* stateAfter(
        current,
        reconcile(current, { ...props, labels: { tier: "1" }, ...quickly }),
        fake,
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.DeploymentFailed", reason: "config-changed" },
      });
      expect(attr).toMatchObject({ labelKeys: ["tier"], labels: { tier: "1" } });
      expect(attr.labelsPending).toBe(undefined);
    }),
  );

  it.live("drops a pending label the write never set, and leaves a later one alone", () =>
    Effect.gen(function* () {
      // The deploy stops after it records the key and before the write lands.
      const first = instance({
        ...routes(),
        "application.update": refusal("application.update", 400, "unavailable"),
      });
      const { attr } = yield* stateAfter(
        output,
        reconcile(output, { ...props, labels: { tier: "1" }, ...quickly }),
        first,
      );
      expect(attr).toMatchObject({ labelsPending: ["tier"], rolloutPending: true });

      // The retry leaves labels out, and the row never got the key.
      const retry = gitDokploy({});
      const retried = yield* reconcile(
        { ...attr, serviceId: SERVICE_ID },
        { ...props, ...quickly },
      ).pipe(provide(retry));
      expect(retried.labelKeys).toBe(undefined);
      expect(retried.labelsPending).toBe(undefined);

      // A label someone then adds on that key is theirs.
      const dashboard = gitDokploy({ labelsSwarm: { ...labelled, tier: "theirs" } });
      const result = yield* reconcile(retried, { ...props, labels: {}, ...quickly }).pipe(
        provide(dashboard),
      );
      expect(written(dashboard.calls)).toEqual({});
      expect(dashboard.bodies["application.update"]).toBe(undefined);
      expect(result.labelKeys).toBe(undefined);
    }),
  );

  it.live("records a removed key until the rollout shows it gone", () =>
    Effect.gen(function* () {
      const managed = { ...output, serviceId: SERVICE_ID, labelKeys: ["tier"] };
      // The containers keep the label the write removed.
      const fake = gitDokploy(
        { labelsSwarm: { ...labelled, tier: "1" } },
        {},
        undefined,
        (row) => ({
          ...row,
          labelsSwarm: { ...labelled, tier: "1" },
        }),
      );
      const { result, attr } = yield* stateAfter(
        managed,
        reconcile(managed, { ...props, labels: {}, ...quickly }),
        fake,
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.DeploymentFailed", reason: "config-changed" },
      });
      expect(attr).toMatchObject({ labelKeys: ["tier"], labelsUnsettled: ["tier"] });
    }),
  );

  it.live.each([
    ["a removed key the row holds again", { tier: "1" }, undefined, ["tier"]],
    ["a removed key the row no longer holds", {}, undefined, undefined],
  ] as const)(
    "with labels left out, checks only that %s is gone when it is not there",
    ([, held, _, keys]) =>
      Effect.gen(function* () {
        const settling = {
          ...output,
          serviceId: SERVICE_ID,
          rolloutPending: true,
          labelKeys: ["tier"],
          labelsUnsettled: ["tier"],
        };
        const fake = gitDokploy({ labelsSwarm: { ...labelled, ...held } });
        const result = yield* reconcile(settling, { ...props, ...quickly }).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
        expect(result.labelKeys).toEqual(keys);
        expect(result.labelsUnsettled).toBe(undefined);

        // The containers still carry it: only a key the row no longer holds is checked.
        const stale = gitDokploy(
          { labelsSwarm: { ...labelled, ...held } },
          {},
          undefined,
          (row) => ({
            ...row,
            labelsSwarm: { ...labelled, tier: "1" },
          }),
        );
        const checked = yield* Effect.result(
          reconcile(settling, { ...props, ...quickly }).pipe(provide(stale)),
        );
        expect(checked._tag).toBe(keys === undefined ? "Failure" : "Success");
      }),
  );

  it.effect.each([
    ["a listed label differs in the row", { tier: "2" }, ["tier"], { action: "update" }],
    ["the row still holds a dropped key", {}, ["tier"], { action: "update" }],
    ["the row holds the listed labels", { tier: "1" }, ["tier"], undefined],
  ] as const)("plans accordingly when %s", ([, listed, labelKeys, plan]) =>
    Effect.gen(function* () {
      const current: ApplicationAttributes = {
        ...output,
        labels: { tier: "1" },
        labelKeys,
        rollout: {
          ...output.rollout!,
          swarm: swarmComponent({}, listed, undefined),
        },
      };
      const news = { ...props, labels: listed };
      expect(yield* diff(current, news).pipe(provide(instance(routes())))).toEqual(plan);
    }),
  );
});

describe("Application adoption", () => {
  const unmarked = detail({ labelsSwarm: { team: "web" }, ports: [] });
  const byId = { ...props, applicationId: "a1", ports: undefined };

  it.effect("writes only the marker, keeps the other labels and deploys nothing", () =>
    Effect.gen(function* () {
      const fake = instance(routes(unmarked));
      const result = yield* reconcile(candidate, { ...byId, description: "new" }).pipe(
        provide(fake),
      );
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", labelsSwarm: { team: "web", [MARKER_LABEL]: adopted } },
      ]);
      expect(result).toMatchObject({
        claimed: true,
        adopted: true,
        markerValue: adopted,
        ports: [],
      });
      expect(result.rollout?.image).toBe("traefik/whoami:v1.10");
    }),
  );

  it.effect.each([
    ["a Service's marker", serviceMarker(owner, "a1"), "test-stack/test/Res"],
    ["a malformed Service marker", "alchemy-service/v9/anything", "a Dokploy Service"],
  ] as const)("refuses to adopt by id an application with %s, before any write", ([, value, by]) =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: { [MARKER_LABEL]: value }, ports: [] })));
      const error = yield* Effect.flip(reconcile(candidate, byId).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnedElsewhere", owner: by });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses to adopt the unmarked row of a Service create whose answer was lost", () =>
    Effect.gen(function* () {
      const intent = {
        token: "5f0c9e2a7b1d4c3e8a6f0b2d9c7e1a34",
        environmentId: "e1",
        base: "alchemy-test-api-x1",
        target: stamp,
      };
      const listed = {
        applicationId: "a1",
        name: intentName(intent),
        appName: `${intent.base}-k2m9xq`,
      };
      // The create reached Dokploy and its answer was lost; the Service finds
      // its row by the name and has not marked it yet.
      const service = instance({
        "application.create": { status: 502, body: "<html>Bad Gateway</html>" },
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: null,
          projectId: "p1",
          isDefault: true,
          env: "",
        }),
        "project.one": () =>
          ok({
            environments: [
              {
                environmentId: "e1",
                applications: service.calls["application.create"] === undefined ? [] : [listed],
              },
            ],
          }),
      });
      const made = yield* createApplication(intent, Effect.void).pipe(provide(service));
      expect(made.applicationId).toBe("a1");
      // Whatever its source, an Application adopting it by id is refused.
      const fake = instance(
        routes(
          detail({ name: listed.name, appName: listed.appName, labelsSwarm: null, ports: [] }),
        ),
      );
      const error = yield* Effect.flip(reconcile(candidate, byId).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationOwnedElsewhere",
        applicationId: "a1",
        owner: "a Dokploy Service whose create was interrupted",
      });
      expect(written(fake.calls)).toEqual({});
      // The plan offers it to no one.
      const attempt = detail({
        name: listed.name,
        appName: listed.appName,
        labelsSwarm: null,
        ports: [],
      });
      expect(yield* Effect.flip(read(byId, {}, instance(routes(attempt))))).toMatchObject({
        _tag: "Dokploy.ApplicationOwnedElsewhere",
        applicationId: "a1",
      });
      // Nor does the last read under the lock, when only it shows the row so.
      const turned = instance({
        ...routes(),
        "application.one": () =>
          ok(
            (turned.calls["application.one"] ?? 0) > 1
              ? attempt
              : detail({ labelsSwarm: null, ports: [] }),
          ),
      });
      expect(yield* Effect.flip(reconcile(candidate, byId).pipe(provide(turned)))).toMatchObject({
        _tag: "Dokploy.ApplicationOwnedElsewhere",
        applicationId: "a1",
      });
      expect(written(turned.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["another name", { name: "api alchemy-attempt-5f0c9e2a7b1d4c3e8a6f0b2d9c7e1a34x" }],
    [
      "a token that is no version 4 UUID",
      { name: "web alchemy-attempt-5f0c9e2a7b1d0c3e8a6f0b2d9c7e1a34" },
    ],
    // A name of the form, and an appName its base did not make.
    ["an unrelated appName", { name: "web alchemy-attempt-5f0c9e2a7b1d4c3e8a6f0b2d9c7e1a34" }],
  ] as const)("adopts an unmarked row with a name like a Service create's and %s", ([, change]) =>
    Effect.gen(function* () {
      const live = detail({ ...change, labelsSwarm: null, ports: [] });
      expect(yield* read(byId, {}, instance(routes(live)))).toMatchObject({ applicationId: "a1" });
      const fake = instance(routes(live));
      yield* reconcile(candidate, byId).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.effect(
    "keeps a health check, labels and args it does not manage out of state and lookups",
    () =>
      Effect.gen(function* () {
        const canary = "canary-3f9a1c";
        const command = `curl -H 'Authorization: Bearer ${canary}' http://127.0.0.1/`;
        const live = detail({
          ports: [],
          healthCheckSwarm: { Test: ["CMD-SHELL", command] },
          labelsSwarm: { token: canary },
          command: `run-${canary}`,
          args: ["--token", canary],
        });
        const serialized = (value: unknown) => JSON.stringify(State.encodeState(value));

        const fake = instance(routes(live));
        const offered = yield* read(byId, {}, fake);
        const claimed = yield* reconcile(candidate, byId).pipe(provide(fake));
        const found = yield* Effect.flatMap(
          providerOf<Application>("Dokploy.Application"),
          (provider) => provider.lookup!({ applicationId: "a1" }),
        ).pipe(provide(fake));
        expect(claimed).toMatchObject({
          claimed: true,
          swarm: {},
          labels: {},
          command: { revision: expect.any(String) },
          args: { revision: expect.any(String) },
        });
        for (const value of [offered, claimed, found]) {
          expect(serialized(value)).not.toContain(canary);
        }

        // A managed health check is in the fingerprint only as a revision.
        const managed = yield* reconcile(candidate, {
          ...byId,
          healthCheck: { test: ["CMD-SHELL", command] },
        }).pipe(provide(instance(routes(live))));
        expect(managed.swarm).toEqual({ healthCheck: { Test: ["CMD-SHELL", command] } });
        expect(serialized(managed.rollout)).not.toContain(canary);
        expect(serialized(managed.labels)).not.toContain(canary);
      }),
  );

  it.effect("records a managed health check the declaration replaces only as a revision", () =>
    Effect.gen(function* () {
      const canary = "canary-7d2e40";
      const live = detail({
        ports: [],
        healthCheckSwarm: { Test: ["CMD-SHELL", `curl -H 'Authorization: Bearer ${canary}'`] },
        labelsSwarm: { team: "web" },
        args: ["--token", canary],
      });
      const news = { ...byId, healthCheck: null, args: ["--port", "80"] };
      const fake = instance(routes(live));
      const claimed = yield* reconcile(candidate, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(claimed.swarm).toEqual({ healthCheck: { revision: expect.any(String) } });
      expect(claimed.args).toEqual({ revision: expect.any(String) });
      expect(claimed.rollout?.args).toEqual(claimed.args);
      expect(JSON.stringify(State.encodeState(claimed))).not.toContain(canary);
      expect(yield* diff(claimed, news).pipe(provide(fake))).toEqual({ action: "update" });

      // A later read of the row records it the same way.
      const reread = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: news,
            output: claimed,
          }),
      ).pipe(provide(instance(routes(live))));
      expect(JSON.stringify(State.encodeState(reread))).not.toContain(canary);
    }),
  );

  it.live("rolls out args a claim found as a revision once the row holds the declared ones", () =>
    Effect.gen(function* () {
      const declared: ApplicationProps = {
        ...byId,
        command: ["/whoami"],
        args: ["--port", "80"],
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      const row = (labelsSwarm: Record<string, string>, args: ReadonlyArray<string>) =>
        detail({ ports: [], labelsSwarm, command: "/whoami", args });
      const claimed = yield* reconcile(candidate, declared).pipe(
        provide(instance(routes(row({ team: "web" }, ["--token", "canary-5b8e17"])))),
      );
      expect(claimed.command).toBe("/whoami");
      expect(claimed.rollout?.args).toEqual({ revision: expect.any(String) });

      // Someone set the declared args in the dashboard; the service still
      // runs the old ones, so the next reconcile writes nothing but deploys.
      const settled = row({ team: "web", [MARKER_LABEL]: adopted }, ["--port", "80"]);
      const fake = instance(routes(settled));
      const error = yield* Effect.flip(reconcile(claimed, declared).pipe(provide(fake)));
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });

      // A claim that finds the declared args records them, and deploys nothing after.
      const matched = yield* reconcile(candidate, declared).pipe(
        provide(instance(routes(row({ team: "web" }, ["--port", "80"])))),
      );
      expect(matched).toMatchObject({ command: "/whoami", args: ["--port", "80"] });
      expect(matched.rollout).toMatchObject({ command: "/whoami", args: ["--port", "80"] });
      const steady = instance(routes(settled));
      const again = yield* reconcile(matched, declared).pipe(provide(steady));
      expect(written(steady.calls)).toEqual({});
      // Reread, the declared args stay as they are, so nothing is planned.
      const reread = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: declared,
            output: again,
          }),
      ).pipe(provide(steady));
      for (const value of [again, reread]) {
        expect(value).toMatchObject({ command: "/whoami", args: ["--port", "80"] });
      }
      expect(yield* diff(reread!, declared, declared).pipe(provide(steady))).toBe(undefined);
    }),
  );

  it.live.each([
    ["a health check it starts to manage", { healthCheck: null }, {}],
    ["a managed label", { labels: { tier: "1" } }, { tier: "canary-c51b08" }],
  ] as const)(
    "checkpoints %s the row holds with another value only as a revision",
    ([, declared, labels]) =>
      Effect.gen(function* () {
        const canary = "canary-c51b08";
        const current = { ...output, labels: { tier: "1" }, labelKeys: ["tier"] };
        // The props leave args to Dokploy's default, so the write clears them.
        // The first write fails, so the state row is the one recorded before it.
        const fake = instance({
          ...routes(
            detail({
              healthCheckSwarm: {
                Test: ["CMD-SHELL", `curl -H 'Authorization: Bearer ${canary}'`],
              },
              labelsSwarm: { [MARKER_LABEL]: created, tier: "1", ...labels },
              args: ["--token", canary],
            }),
          ),
          "application.update": refusal("application.update", 400, "unavailable"),
        });
        const { result, attr } = yield* stateAfter(
          current,
          reconcile(current, { ...props, ...declared, ...quickly }),
          fake,
        );
        expect(result._tag).toBe("Failure");
        expect(fake.calls["application.update"]).toBe(1);
        expect(JSON.stringify(State.encodeState(attr))).not.toContain(canary);
      }),
  );

  it.effect.each([
    [
      "Swarm lists two nodes",
      {
        "swarm.getNodes": ok([
          { ID: "n1", Status: "Ready", Availability: "Active" },
          { ID: "n2", Status: "Ready", Availability: "Active" },
        ]),
      },
      { _tag: "Dokploy.ApplicationSingleNodeRequired", nodes: 2 },
    ],
    [
      "a patch is enabled",
      { "patch.byEntityId": ok([{ patchId: "x", enabled: true }]) },
      { _tag: "Dokploy.ApplicationUnsupported", field: "patches" },
    ],
    [
      "its service is another application's",
      { "docker.getConfig": inspects(swarmService(0, [], { "dokploy.application.id": "a2" })) },
      { _tag: "Dokploy.ServiceOwnershipUnclear" },
    ],
    [
      // The name reads the built image, no task names the service, and the
      // listing shows nothing, not even Dokploy's own.
      "its service can be neither found nor shown absent",
      { "docker.getConfig": ok({ RepoTags: [BUILT] }), "swarm.getNodeApps": ok([]) },
      { _tag: "Dokploy.ServiceUnverifiable", withheld: "writes" },
    ],
  ] as const)(
    "refuses the first adoption of a Git app, declared as Git or Docker, before the marker when %s",
    ([, extra, tag]) =>
      Effect.gen(function* () {
        // The claim leaves the live source in place, so a Docker declaration
        // does not lift the Git checks.
        for (const declared of [gitProps, props]) {
          const fake = gitDokploy(
            { ...gitColumns, labelsSwarm: { team: "web" }, ports: [] },
            { "docker.getConfig": inspects(swarmService(0)), ...extra },
          );
          const error = yield* Effect.flip(
            reconcile(candidate, { ...declared, applicationId: "a1", ports: undefined }).pipe(
              provide(fake),
            ),
          );
          expect(error).toMatchObject(tag);
          expect(written(fake.calls)).toEqual({});
        }
      }),
  );

  it.effect.each([
    ["the props omit", undefined],
    ["the props declare", { constraints: ["node.labels.zone==a"] }],
  ] as const)(
    "refuses the first adoption of an app with mounts under a placement %s that its service does not run",
    ([, placement]) =>
      Effect.gen(function* () {
        const zoned = { Constraints: ["node.labels.zone==a"] };
        const live = detail({
          ports: [],
          labelsSwarm: { team: "web" },
          mounts: [{ mountId: "m1" }],
          placementSwarm: zoned,
        });
        // The placement was saved in Dokploy and never deployed.
        const fake = instance(routes(live));
        const error = yield* Effect.flip(
          reconcile(candidate, { ...byId, placement }).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "placement" });
        expect(written(fake.calls)).toEqual({});

        // Once the service runs it, the claim goes ahead.
        const deployed = swarmService(0);
        const running = instance({
          ...routes(live),
          "docker.getConfig": inspects({
            ...deployed,
            Spec: {
              ...deployed.Spec,
              TaskTemplate: { ...deployed.Spec.TaskTemplate, Placement: zoned },
            },
          }),
        });
        yield* reconcile(candidate, { ...byId, placement }).pipe(provide(running));
        expect(written(running.calls)).toEqual({ "application.update": 1 });
      }),
  );

  it.effect.each([
    ["its service runs", true],
    ["the row holds with no service", false],
  ] as const)(
    "claims an app with mounts whose declared placement lists the constraints %s in reverse",
    ([, deployed]) =>
      Effect.gen(function* () {
        const constraints = ["node.role==manager", "node.labels.zone==a"];
        const service = swarmService(0);
        const fake = instance({
          ...routes(
            detail({
              ports: [],
              labelsSwarm: { team: "web" },
              mounts: [{ mountId: "m1" }],
              placementSwarm: { Constraints: constraints },
            }),
          ),
          "docker.getConfig": deployed
            ? inspects({
                ...service,
                Spec: {
                  ...service.Spec,
                  TaskTemplate: {
                    ...service.Spec.TaskTemplate,
                    Placement: { Constraints: constraints },
                  },
                },
              })
            : ok({}),
        });
        yield* reconcile(candidate, {
          ...byId,
          placement: { constraints: constraints.toReversed() },
        }).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1 });
      }),
  );

  it.effect("refuses a listed label first seen on the read before the marker", () =>
    Effect.gen(function* () {
      let reads = 0;
      const fake = instance({
        ...routes(),
        "application.one": () =>
          ok(
            detail({
              ports: [],
              labelsSwarm: ++reads === 1 ? { team: "web" } : { team: "web", tier: "1" },
            }),
          ),
      });
      const error = yield* Effect.flip(
        reconcile(candidate, { ...byId, labels: { tier: "1" } }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationLabelConflict", key: "tier" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses a live port on a declared key before the marker", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: null })));
      const error = yield* Effect.flip(
        reconcile(candidate, { ...byId, ports: props.ports }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.PortConflict", portId: "p1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses env that would drop live keys, naming only the keys", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: null, env: "KEEP=secret\nOLD=x" })));
      const error = yield* Effect.flip(
        reconcile(candidate, { ...byId, env: { KEEP: "secret" } }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationAdoptionWouldDropEnvKeys",
        keys: ["OLD"],
      });
      expect(error.message).not.toContain("secret");
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("leaves an adopted env that differs from the props to the next deploy", () =>
    Effect.gen(function* () {
      const live = detail({ labelsSwarm: null, ports: [], env: "MODE=old" });
      const differs = { ...byId, env: { MODE: "new" } };
      const fake = instance(routes(live));
      const claimed = yield* reconcile(candidate, differs).pipe(provide(fake));
      expect(claimed.envRevision).toBe(undefined);
      expect(yield* diff(claimed, differs, differs).pipe(provide(fake))).toEqual({
        action: "update",
      });

      const same = { ...byId, env: { MODE: "old" } };
      const kept = yield* reconcile(candidate, same).pipe(provide(instance(routes(live))));
      expect(kept.envRevision).toEqual(expect.any(String));
      expect(yield* diff(kept, same, same).pipe(provide(fake))).toBe(undefined);
    }),
  );

  it.effect("refuses an unsupported app before the marker", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: null, sourceType: "gitlab" })));
      const error = yield* Effect.flip(reconcile(candidate, byId).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "sourceType" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["ApplicationNotInEnvironment", { environmentId: "e9" }],
    [
      "ApplicationNotInOrganization",
      { environment: { projectId: "p1", project: { organizationId: "org-2" } } },
    ],
  ] as const)("fails with %s before the marker", ([error, change]) =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: null, ports: [], ...change })));
      const failed = yield* Effect.flip(reconcile(candidate, byId).pipe(provide(fake)));
      expect(failed).toMatchObject({ _tag: `Dokploy.${error}` });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("claims an application for only one of two declarations in one deploy", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(detail({ applicationId: "a5", labelsSwarm: null, ports: [] })),
        "docker.getConfig": inspects(swarmService(0, [], { "dokploy.application.id": "a5" })),
      });
      const claim = (fqn: string) =>
        Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
          provider.reconcile({
            id: fqn,
            fqn,
            instanceId: "instance",
            news: { ...byId, applicationId: "a5" },
            olds: undefined,
            output: { ...candidate, applicationId: "a5" },
            session: noteTaker().session,
            bindings: [],
          }),
        );
      const results = yield* Effect.all(
        [Effect.result(claim("One")), Effect.result(claim("Two"))],
        {
          concurrency: 2,
        },
      ).pipe(provide(fake));
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.filter((result) => result._tag === "Failure")).toMatchObject([
        { failure: { _tag: "Dokploy.ApplicationManagedElsewhere", applicationId: "a5" } },
      ]);
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.effect("refuses a candidate the props no longer name", () =>
    Effect.gen(function* () {
      const fake = instance(routes(unmarked));
      const error = yield* Effect.flip(reconcile(candidate, props).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationAdoptionWithdrawn" });
      expect(written(fake.calls)).toEqual({});
    }),
  );
});

describe("Application diff", () => {
  it.effect("plans nothing when the props match", () =>
    Effect.gen(function* () {
      const plan = yield* diff(output, props).pipe(provide(instance(routes())));
      expect(plan).toBe(undefined);
    }),
  );

  it.effect.each([
    ["the description changed", { description: "new" }],
    ["a published port moved", { ports: [{ published: 30081, target: 80 }] }],
    ["the image changed", { source: { type: "docker", image: "traefik/whoami:v1.11" } }],
  ] as const)("plans an update when %s", ([, change]) =>
    Effect.gen(function* () {
      const plan = yield* diff(output, { ...props, ...change }).pipe(provide(instance(routes())));
      expect(plan).toEqual({ action: "update" });
    }),
  );

  it.effect("plans nothing when env and ports are left out", () =>
    Effect.gen(function* () {
      const { ports: _, ...rest } = props;
      const plan = yield* diff(output, rest).pipe(provide(instance(routes())));
      expect(plan).toBe(undefined);
    }),
  );

  it.effect("plans an update after a reconcile that stopped part way", () =>
    Effect.gen(function* () {
      const plan = yield* diff({ ...output, rolloutPending: true }, props).pipe(
        provide(instance(routes())),
      );
      expect(plan).toEqual({ action: "update" });
    }),
  );

  it.effect("replaces a created app that is gone, with nothing to delete first", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(),
        "application.one": notFound("application.one", "Service not found"),
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: null,
          projectId: "p1",
          isDefault: true,
          env: "",
        }),
        "project.one": ok({ environments: [{ environmentId: "e1", applications: [] }] }),
      });
      expect(yield* diff(output, props).pipe(provide(fake))).toEqual({ action: "replace" });
    }),
  );

  it.effect.each([
    ["a created app moved to another environment", output, { ...props, environmentId: "e2" }],
    [
      "a created app whose environment is not known yet",
      output,
      {
        ...props,
        environmentId: Effect.succeed("e1"),
      },
    ],
    [
      "an adopted app moved to another environment",
      { ...output, adopted: true },
      { ...props, environmentId: "e2" },
    ],
    [
      "an app named by id moved to another environment",
      output,
      { ...props, environmentId: "e2", applicationId: "a1" },
    ],
  ] as const)("refuses to replace %s", ([, current, news]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(diff(current, news).pipe(provide(instance(routes()))));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        reason: "environment",
      });
    }),
  );

  it.effect("refuses another applicationId", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        diff(output, { ...props, applicationId: "a2" }).pipe(provide(instance(routes()))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationIdChanged" });
    }),
  );
});

describe("Application delete", () => {
  it.effect("deletes a created app whose label is the recorded one", () =>
    Effect.gen(function* () {
      let deleted = false;
      const fake = instance({
        ...routes(),
        "application.one": () =>
          deleted ? notFound("application.one", "Service not found") : ok(detail()),
        "application.delete": () => {
          deleted = true;
          return ok({ applicationId: "a1", name: "web" });
        },
      });
      yield* destroy(output).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );

  it.effect("fails clearly when a deploy starts right before the delete, and deletes nothing", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(),
        "application.delete": refusal(
          "application.delete",
          400,
          "The application is being deployed. Wait for it to finish or kill the build before deleting it.",
        ),
      });
      const error = yield* Effect.flip(destroy(output).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationStillDeploying",
        applicationId: "a1",
      });
      expect((error as { readonly message?: string }).message).toContain("Nothing was deleted");
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );

  it.effect(
    "waits for a queued deploy before it deletes, and keeps the app when it does not end",
    () =>
      Effect.gen(function* () {
        const job = { id: "j1", state: "waiting", data: { applicationId: "a1" } };
        let polls = 0;
        let deleted = false;
        const fake = instance({
          ...routes(),
          "application.one": () =>
            deleted ? notFound("application.one", "Service not found") : ok(detail()),
          // The job runs for two polls, then the queue is empty.
          "deployment.queueList": () => ok(++polls <= 2 ? [job] : []),
          "application.delete": () => {
            deleted = true;
            return ok({ applicationId: "a1", name: "web" });
          },
        });
        const drained = yield* Effect.forkChild(destroy(output).pipe(provide(fake)));
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(drained);
        expect(polls).toBe(3);
        expect(written(fake.calls)).toEqual({ "application.delete": 1 });

        const stuck = instance({ ...routes(), "deployment.queueList": ok([job]) });
        const waiting = yield* Effect.forkChild(Effect.flip(destroy(output).pipe(provide(stuck))));
        yield* TestClock.adjust("6 minutes");
        expect(yield* Fiber.join(waiting)).toMatchObject({
          _tag: "Dokploy.DeploymentTimedOut",
          phase: "draining",
        });
        expect(written(stuck.calls)).toEqual({});
      }),
  );

  it.effect("deletes nothing when the label changes while a deploy drains", () =>
    Effect.gen(function* () {
      let reads = 0;
      const fake = instance({
        ...routes(),
        // The first read finds the label; the read after the drain does not.
        "application.one": () =>
          ok(detail(++reads === 1 ? {} : { labelsSwarm: { [MARKER_LABEL]: `${created}-x` } })),
      });
      const error = yield* Effect.flip(destroy(output).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("deletes nothing when a service of its name is another application's", () =>
    Effect.gen(function* () {
      const foreign = swarmService(0, [], { "dokploy.application.id": "a2" });
      for (const service of [foreign, swarmService(0, [], null)]) {
        const fake = instance({ ...routes(), "docker.getConfig": inspects(service) });
        const error = yield* Effect.flip(destroy(output).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipUnclear",
          applicationId: "a1",
          serviceId: SERVICE_ID,
        });
        expect(written(fake.calls)).toEqual({});
      }
    }),
  );

  it.effect.each([
    ["destroy", false],
    ["nuke", true],
  ] as const)(
    "deletes nothing in a %s when the service can be neither found nor shown absent",
    ([, force]) =>
      Effect.gen(function* () {
        // No read finds the service, and the listing shows nothing.
        const unseen = {
          ...routes(),
          "docker.getConfig": ok({}),
          "swarm.getNodeApps": ok([]),
        };
        const fake = instance(unseen);
        const error = yield* Effect.flip(destroy(output, force).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceUnverifiable",
          applicationId: "a1",
          withheld: "delete",
        });
        expect(error.message).toContain("Nothing was deleted.");
        expect(written(fake.calls)).toEqual({});

        // An app this resource made and never deployed has no service to find.
        let deleted = false;
        const fresh = instance({
          ...unseen,
          "application.one": () =>
            deleted ? notFound("application.one", "Service not found") : ok(detail()),
          "application.delete": () => {
            deleted = true;
            return ok({ applicationId: "a1", name: "web" });
          },
        });
        yield* destroy({ ...output, neverDeployed: true }, force).pipe(provide(fresh));
        expect(written(fresh.calls)).toEqual({ "application.delete": 1 });
      }),
  );

  it.effect("fails with ApplicationDeleteUnconfirmed when the app is still there", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(destroy(output).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationDeleteUnconfirmed" });
    }),
  );

  it.effect("keeps an adopted app and removes only the marker", () =>
    Effect.gen(function* () {
      const fake = instance(
        routes(detail({ labelsSwarm: { team: "web", [MARKER_LABEL]: adopted } })),
      );
      yield* destroy({ ...output, adopted: true, markerValue: adopted }).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", labelsSwarm: { team: "web" } },
      ]);
    }),
  );

  it.effect.each([
    ["a created app", output],
    ["an adopted app", { ...output, adopted: true, markerValue: adopted }],
  ] as const)("refuses %s whose label changed", ([, current]) =>
    Effect.gen(function* () {
      const other = workloadMarker({ ...owner, stage: "prod" }, "created", "a1");
      const fake = instance(routes(detail({ labelsSwarm: { [MARKER_LABEL]: other } })));
      const error = yield* Effect.flip(destroy(current).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["no label", { team: "web" }],
    [
      "another owner's label",
      { [MARKER_LABEL]: workloadMarker({ ...owner, stage: "prod" }, "adopted", "a1") },
    ],
    ["this resource's created marker", { [MARKER_LABEL]: created }],
    ["the marker for another id", { [MARKER_LABEL]: workloadMarker(owner, "adopted", "a0") }],
  ] as const)("leaves a candidate with %s untouched", ([, labels]) =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: labels })));
      yield* destroy(candidate).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("removes only the label an interrupted adoption of a candidate wrote", () =>
    Effect.gen(function* () {
      const fake = instance(
        routes(detail({ labelsSwarm: { team: "web", [MARKER_LABEL]: adopted } })),
      );
      yield* destroy(candidate).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", labelsSwarm: { team: "web" } },
      ]);
    }),
  );

  it.effect("deletes an unlabelled app only when its appName is this resource's exactly", () =>
    Effect.gen(function* () {
      const base = yield* appNameBase("Res", "instance").pipe(
        Effect.provideService(ResourceContext, {
          logicalId: "Res",
          fqn: "Res",
          instanceId: "instance",
          type: "Dokploy.Application",
        }),
        provide(instance({})),
      );
      const interrupted = { ...output, markerValue: undefined, rollout: undefined };
      const foreign = instance(routes(detail({ labelsSwarm: null, appName: `${base}-abc12` })));
      const error = yield* Effect.flip(destroy(interrupted).pipe(provide(foreign)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(foreign.calls)).toEqual({});

      let deleted = false;
      const own = instance({
        ...routes(),
        "application.one": () =>
          deleted
            ? notFound("application.one", "Service not found")
            : ok(detail({ labelsSwarm: null, appName: `${base}-abc123` })),
        "application.delete": () => {
          deleted = true;
          return ok({ applicationId: "a1", name: "web" });
        },
      });
      yield* destroy(interrupted).pipe(provide(own));
      expect(written(own.calls)).toEqual({ "application.delete": 1 });
    }),
  );

  it.effect("deletes in a nuke only what the listed created marker still proves", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ labelsSwarm: { [MARKER_LABEL]: adopted } })));
      const error = yield* Effect.flip(
        destroy({ ...output, markerValue: adopted }, true).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
      expect(written(fake.calls)).toEqual({});
    }),
  );
});

describe("Application list", () => {
  it.effect("refuses unless DOKPLOY_NUKE_ORIGIN names the target", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
          provider.list!(),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NukeOriginMismatch" });
      expect(fake.calls["project.all"]).toBe(undefined);
    }),
  );

  it.effect("lists a created app with its command and args only as revisions", () =>
    Effect.gen(function* () {
      const canary = "canary-e92f61";
      const entry = { applicationId: "a1", appName: output.appName, name: "web" };
      const fake = instance({
        ...routes(detail({ command: `run-${canary}`, args: ["--token", canary] })),
        "project.all": ok([
          {
            projectId: "p1",
            name: "app",
            description: null,
            organizationId: "org-1",
            env: "",
            projectTags: [],
            environments: [
              {
                environmentId: "e1",
                name: "production",
                isDefault: true,
                ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
                applications: [entry],
              },
            ],
          },
        ]),
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: null,
          projectId: "p1",
          isDefault: true,
          env: "",
        }),
        "project.one": ok({ environments: [{ environmentId: "e1", applications: [entry] }] }),
      });
      const listed = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) => provider.list!(),
      ).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide(fake),
      );
      expect(listed).toMatchObject([
        {
          applicationId: "a1",
          command: { revision: expect.any(String) },
          args: { revision: expect.any(String) },
        },
      ]);
      expect(JSON.stringify(State.encodeState(listed))).not.toContain(canary);
    }),
  );
});

const read = (olds: object, rows: Record<string, unknown> = {}, fake = instance(routes())) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.read!({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      olds: olds as never,
      output: undefined,
    }),
  ).pipe(provide(fake, rows));

describe("Application read", () => {
  it.effect("refuses an id another resource in the stack records", () =>
    Effect.gen(function* () {
      const other = {
        status: "created",
        fqn: "Other",
        logicalId: "Other",
        instanceId: "other",
        resourceType: "Dokploy.Application",
        props: {},
        attr: output,
        providerVersion: 0,
        bindings: [],
        downstream: [],
      };
      const error = yield* Effect.flip(read({ ...props, applicationId: "a1" }, { Other: other }));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationManagedElsewhere", fqn: "Other" });
    }),
  );

  it.effect("takes back an app named by id whose marker is this resource's", () =>
    Effect.gen(function* () {
      const found = yield* read({ ...props, applicationId: "a1" });
      // With no command or args to hide, they read as unset, not as revisions.
      expect(found).toMatchObject({
        applicationId: "a1",
        claimed: true,
        markerValue: created,
        command: null,
        args: null,
      });
    }),
  );

  it.effect("takes back its own app only on the declared server, else offers a candidate", () =>
    Effect.gen(function* () {
      const fake = instance(routes(detail({ serverId: "srv-1" })));
      const own = yield* read({ ...props, applicationId: "a1", serverId: "srv-1" }, {}, fake);
      expect(own).toMatchObject({ serverId: "srv-1", claimed: true, markerValue: created });
      const elsewhere = yield* read({ ...props, applicationId: "a1" }, {}, fake);
      expect(elsewhere).toMatchObject({ serverId: "srv-1", claimed: false });
    }),
  );

  it.effect("offers no app whose Git URL it does not accept, and names only the field", () =>
    Effect.gen(function* () {
      const url = "https://user:secret@github.com/a/b.git";
      const live = detail({ labelsSwarm: null, sourceType: "git", customGitUrl: url });
      const error = yield* Effect.flip(
        read({ ...props, applicationId: "a1" }, {}, instance(routes(live))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        field: "customGitUrl",
      });
      expect(JSON.stringify(error)).not.toContain("secret");
      expect(error.message).not.toContain("secret");
    }),
  );

  it.effect(
    "fails with ApplicationOwnershipAmbiguous when two apps match an interrupted create",
    () =>
      Effect.gen(function* () {
        const base = yield* appNameBase("Res", "instance").pipe(
          Effect.provideService(ResourceContext, {
            logicalId: "Res",
            fqn: "Res",
            instanceId: "instance",
            type: "Dokploy.Application",
          }),
          provide(instance({})),
        );
        const entries = ["a1", "a2"].map((applicationId, i) => ({
          applicationId,
          appName: `${base}-abc12${i}`,
          name: "web",
        }));
        let reads = 0;
        const fake = instance({
          ...routes(),
          "environment.one": ok({
            environmentId: "e1",
            name: "production",
            description: null,
            projectId: "p1",
            isDefault: true,
            env: "",
          }),
          "project.one": ok({ environments: [{ environmentId: "e1", applications: entries }] }),
          "application.one": () => {
            const entry = entries[reads++ % 2]!;
            return ok(detail({ ...entry, labelsSwarm: null }));
          },
        });
        const error = yield* Effect.flip(read(props, {}, fake));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationOwnershipAmbiguous",
          applicationIds: ["a1", "a2"],
        });
      }),
  );
});

const SERVER = "srv-1";
const NODE = "node-remote";
const remoteProps: ApplicationProps = { ...props, serverId: SERVER };
const remoteOutput: ApplicationAttributes = { ...output, serverId: SERVER, nodeId: NODE };

/** `server.one` for {@link SERVER}, a deploy server Dokploy can reach, with `change` applied. */
const serverOne = (change: Record<string, unknown> = {}) =>
  ok({
    serverId: SERVER,
    name: "alchemy-test-server",
    description: null,
    ipAddress: "192.0.2.10",
    port: 22,
    username: "root",
    sshKeyId: "k1",
    serverType: "deploy",
    serverStatus: "active",
    enableDockerCleanup: false,
    command: "",
    buildsConcurrency: 1,
    ...change,
  });

/** The server's Docker, running `a1`'s service as its only service, with one task container. */
const remoteDaemon = (): Daemon =>
  serverDaemon({
    objects: { [SERVICE_ID]: swarmService(0), [output.appName]: swarmService(0) },
    services: [{ ID: SERVICE_ID, Name: output.appName }],
    containers: [
      TRAEFIK,
      {
        containerId: "cccccccccccc",
        name: `${output.appName}.1.k2m4p6r8t0v2x4z6b8d0f2h4j`,
        state: "running",
        service: output.appName,
      },
    ],
  });

/**
 * A fake Dokploy where `a1` runs on {@link SERVER}: its Docker reads go to
 * `server`, or to the Dokploy host's Docker without a `serverId`, and
 * each is kept in `asked`.
 */
const remoteDokploy = (
  live: unknown = detail({ serverId: SERVER }),
  server: Daemon = remoteDaemon(),
  extra: Record<string, Route> = {},
) => {
  const asked: Array<Asked> = [];
  const fake = instance({
    ...routes(live),
    ...dockerRoutes({ [HOST]: hostDaemon(), [SERVER]: server }, asked),
    "server.one": serverOne(),
    ...extra,
  });
  return { ...fake, asked, server };
};

/** The Docker reads that went anywhere but {@link SERVER}. */
const elsewhere = (asked: ReadonlyArray<Asked>) => asked.filter((call) => call.serverId !== SERVER);

/** What `environment.one` answers for `e1` before anything is created in it. */
const emptyEnvironment = {
  "environment.one": ok({
    environmentId: "e1",
    name: "production",
    description: null,
    projectId: "p1",
    isDefault: true,
    env: "",
  }),
  "project.one": ok({ environments: [{ environmentId: "e1", applications: [] }] }),
};

describe("Application on a remote server", () => {
  /** The engine's row while a create of {@link remoteProps} runs, before its answer. */
  const creatingRow = {
    Res: { ...engineRow(output), status: "creating", props: remoteProps, attr: undefined },
  };

  it.effect("writes nothing for an unchanged app, and records the server's node", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy();
      const result = yield* reconcile(remoteOutput, remoteProps).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(result).toMatchObject({ serverId: SERVER, nodeId: NODE });
      expect(fake.calls["cluster.getNodes"]).toBe(1);
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.live("sends every Docker read of a deploy to the app's server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy();
      const error = yield* Effect.flip(
        reconcile(remoteOutput, {
          ...remoteProps,
          ports: [{ published: 30080, target: 8080 }],
          ...quickly,
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        }).pipe(provide(fake)),
      );
      // The fake never lists the deploy, so the rollout fails after sending it.
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(written(fake.calls)).toEqual({ "port.update": 1, "application.deploy": 1 });
      expect(fake.asked.map((call) => call.procedure)).toEqual(
        expect.arrayContaining(["docker.getConfig", "docker.getServiceContainersByAppName"]),
      );
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.live("creates the app on the server after checking the server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: SERVER, ports: [] }), remoteDaemon(), {
        ...emptyEnvironment,
        "application.create": ok(detail({ serverId: SERVER, ports: [] })),
      });
      const error = yield* Effect.flip(
        reconcile(undefined, {
          ...remoteProps,
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        }).pipe(provide(fake, creatingRow)),
      );
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(fake.bodies["application.create"]).toEqual([
        {
          name: "web",
          appName: "test-stack-res-test-",
          environmentId: "e1",
          description: "old",
          serverId: SERVER,
        },
      ]);
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.live("sends no serverId when it creates an app on the Dokploy host", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...routes(detail({ ports: [] })),
        ...emptyEnvironment,
        "application.create": ok(detail({ ports: [] })),
      });
      const error = yield* Effect.flip(
        reconcile(undefined, {
          ...props,
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        }).pipe(provide(fake)),
      );
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(fake.bodies["application.create"]).toEqual([
        { name: "web", appName: "test-stack-res-test-", environmentId: "e1", description: "old" },
      ]);
      expect(fake.calls["server.one"]).toBeUndefined();
    }),
  );

  it.effect.each([
    ["inactive", { serverStatus: "inactive" }],
    ["build", { serverType: "build" }],
    ["keyless", { sshKeyId: null }],
  ] as const)("creates nothing on a server that is %s", ([reason, change]) =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: SERVER }), remoteDaemon(), {
        ...emptyEnvironment,
        "server.one": serverOne(change),
      });
      const error = yield* Effect.flip(reconcile(undefined, remoteProps).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: SERVER,
        reason,
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("creates nothing on a server whose Swarm has more than one node", () =>
    Effect.gen(function* () {
      const server = remoteDaemon();
      server.nodes.push("node-second");
      const fake = remoteDokploy(detail({ serverId: SERVER }), server, emptyEnvironment);
      const error = yield* Effect.flip(reconcile(undefined, remoteProps).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.WorkloadServerUnusable", reason: "nodes" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("creates nothing on a server Dokploy cannot reach", () =>
    Effect.gen(function* () {
      const server = remoteDaemon();
      server.up = false;
      const fake = remoteDokploy(detail({ serverId: SERVER }), server, emptyEnvironment);
      // Dokploy's 500 is retried as any failed read is, then fails the create.
      const run = yield* Effect.forkChild(
        Effect.flip(reconcile(undefined, remoteProps).pipe(provide(fake))),
      );
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(run);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("claims nothing when the read before the label shows a source it does not manage", () =>
    Effect.gen(function* () {
      let reads = 0;
      const initial = { serverId: SERVER, labelsSwarm: null };
      const fake = remoteDokploy(detail(initial), remoteDaemon(), {
        "application.one": () =>
          ok(
            detail(
              reads++ === 0 ? initial : { ...initial, sourceType: "bitbucket", bitbucketId: "bb1" },
            ),
          ),
      });
      const error = yield* Effect.flip(
        reconcile(
          { ...candidate, serverId: SERVER },
          { ...remoteProps, applicationId: "a1", ports: undefined },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", applicationId: "a1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect(
    "writes nothing when the read before the config write shows an undeclared connection",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const fake = remoteDokploy(detail({ serverId: SERVER }), remoteDaemon(), {
          "application.one": () =>
            ok(detail({ serverId: SERVER, ...(reads++ < 2 ? {} : { giteaId: "g9" }) })),
        });
        const error = yield* Effect.flip(
          reconcile(remoteOutput, { ...remoteProps, description: "new" }).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationUnsupported",
          field: "gitConnection",
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.live.each([
    ["before the config write", "patch.byEntityId", {}],
    [
      "after the config write, before the deploy",
      "application.update",
      { "application.update": 1 },
    ],
  ] as const)(
    "writes and deploys nothing more once another node joins the server's Swarm %s",
    ([, joinsAt, sent]) =>
      Effect.gen(function* () {
        let patched = false;
        const manager = {
          ID: NODE,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        };
        const fake: ReturnType<typeof gitDokploy> = gitDokploy(
          { serverId: SERVER },
          sourceRoutes({
            "cluster.getNodes": () => {
              const joined =
                joinsAt === "patch.byEntityId"
                  ? patched
                  : (fake.bodies["application.update"] ?? []).length > 0;
              return ok(joined ? [manager, { ...manager, ID: "second" }] : [manager]);
            },
            "patch.byEntityId": () => {
              patched = true;
              return ok([]);
            },
          }),
          undefined,
          undefined,
          SERVER,
        );
        const error = yield* Effect.flip(
          reconcile(
            { ...remoteOutput, serviceId: SERVICE_ID },
            { ...gitProps, serverId: SERVER, ...quickly },
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason: "nodes",
        });
        expect(written(fake.calls)).toEqual(sent);
      }),
  );

  it.live("builds a Git source on the server, reading only the server's Docker", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ serverId: SERVER }, sourceRoutes(), undefined, undefined, SERVER);
      const result = yield* reconcile(
        { ...remoteOutput, serviceId: SERVICE_ID },
        { ...gitProps, serverId: SERVER, ...quickly },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        expect.objectContaining({ sourceType: "git", customGitUrl: GIT_URL }),
      ]);
      expect(result).toMatchObject({
        serverId: SERVER,
        nodeId: NODE,
        source: { type: "git", url: GIT_URL },
        commit: commitOf(1),
        serviceId: SERVICE_ID,
      });
      // The server's one node is the one its placement checked, so the
      // Dokploy host's Swarm is never asked.
      expect(fake.misplaced).toEqual([]);
      expect(fake.calls["swarm.getNodes"]).toBeUndefined();
    }),
  );

  const giteaSource = {
    type: "gitea",
    giteaId: "g1",
    owner: "alchemy-test",
    repository: "repo",
    branch: "main",
    build: { type: "dockerfile" },
  } as const;
  const gitlabSource = {
    type: "gitlab",
    gitlabId: "l1",
    projectId: 7,
    pathNamespace: "o/r",
    owner: "o",
    repository: "r",
    branch: "main",
    build: { type: "dockerfile" },
  } as const;
  const githubSource = {
    type: "github",
    githubId: "h1",
    owner: "o",
    repository: "r",
    branch: "main",
    build: { type: "dockerfile" },
  } as const;
  /** A GitHub row whose connection was removed: Dokploy sets the id to null and keeps the rest. */
  const detached = {
    serverId: SERVER,
    sourceType: "github",
    dockerImage: null,
    owner: "o",
    repository: "r",
    branch: "main",
    githubId: null,
  };

  it.effect("claims nothing when the read before the label shows the connection removed", () =>
    Effect.gen(function* () {
      const start = { ...detached, labelsSwarm: null, ports: [], githubId: "h1" };
      let reads = 0;
      const fake = remoteDokploy(detail(start), remoteDaemon(), {
        ...sourceRoutes(),
        "patch.byEntityId": ok([]),
        "application.one": () => ok(detail(reads++ === 0 ? start : { ...start, githubId: null })),
      });
      const error = yield* Effect.flip(
        reconcile(
          { ...candidate, serverId: SERVER },
          { ...remoteProps, ports: undefined, applicationId: "a1", source: githubSource },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationUnsupported",
        applicationId: "a1",
        field: "gitConnection",
      });
      expect(reads).toBeGreaterThan(1);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    [
      "claims nothing",
      { ...candidate, serverId: SERVER },
      { applicationId: "a1", ports: undefined },
      { labelsSwarm: null },
    ],
    [
      "writes nothing to its own new app",
      { ...remoteOutput, rollout: undefined, deploymentId: undefined },
      {},
      {},
    ],
  ] as const)(
    "%s whose GitHub source lost its connection, though the props name GitHub",
    ([, current, change, label]) =>
      Effect.gen(function* () {
        const fake = remoteDokploy(detail({ ...detached, ...label, ports: [] }), remoteDaemon(), {
          ...sourceRoutes(),
          "patch.byEntityId": ok([]),
        });
        const error = yield* Effect.flip(
          reconcile(current, { ...remoteProps, ...change, source: githubSource, ...quickly }).pipe(
            provide(fake),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationUnsupported",
          field: "gitConnection",
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  const pushing = {
    ...gitProps,
    source: { ...(gitProps.source as ApplicationGitSource), push: { registryId: "r1" } },
  };
  const registry = (registryUrl: string) => {
    const row = sourceRoutes()["registry.one"] as { body: object };
    return { "registry.one": ok({ ...row.body, registryUrl }) };
  };

  it.live("builds a Gitea source on the server through a public https connection", () =>
    Effect.gen(function* () {
      const fake = gitDokploy({ serverId: SERVER }, sourceRoutes(), undefined, undefined, SERVER);
      const result = yield* reconcile(
        { ...remoteOutput, serviceId: SERVICE_ID },
        { ...remoteProps, source: giteaSource, ...quickly },
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
      expect(fake.calls["gitea.one"]).toBe(1);
      expect(result.source).toMatchObject({ type: "gitea", giteaId: "g1" });
    }),
  );

  it.live.each([
    [
      "a Gitea connection with an internal URL",
      giteaSource,
      { "gitea.one": ok(giteaOne({ giteaInternalUrl: "http://gitea:3000" })) },
      { source: "gitea", id: "g1", reason: "internal-url" },
    ],
    [
      "a Gitea connection over http",
      giteaSource,
      { "gitea.one": ok(giteaOne({ giteaUrl: "http://gitea.invalid" })) },
      { source: "gitea", id: "g1", reason: "not-https" },
    ],
    [
      "a Gitea connection on a private address",
      giteaSource,
      { "gitea.one": ok(giteaOne({ giteaUrl: "https://10.0.0.5:3000" })) },
      { source: "gitea", id: "g1", reason: "host-relative" },
    ],
    [
      "a GitLab connection with an internal URL",
      gitlabSource,
      { "gitlab.one": ok(gitlabOne({ gitlabInternalUrl: "http://127.0.0.1:8929" })) },
      { source: "gitlab", id: "l1", reason: "internal-url" },
    ],
    [
      "a GitLab connection with no scheme, which Dokploy clones over http",
      gitlabSource,
      { "gitlab.one": ok(gitlabOne({ gitlabUrl: "gitlab.invalid" })) },
      { source: "gitlab", id: "l1", reason: "not-https" },
    ],
    [
      "a push registry on loopback",
      pushing.source,
      registry("127.0.0.1:30081"),
      { source: "registry", id: "r1", reason: "host-relative" },
    ],
    [
      "a push registry with a single-label name",
      pushing.source,
      registry("registry:5000"),
      { source: "registry", id: "r1", reason: "host-relative" },
    ],
  ] as const)("refuses %s on the server, writing nothing", ([, source, change, refusal]) =>
    Effect.gen(function* () {
      const fake = gitDokploy(
        { serverId: SERVER },
        sourceRoutes(change),
        undefined,
        undefined,
        SERVER,
      );
      const error = yield* Effect.flip(
        reconcile(
          { ...remoteOutput, serviceId: SERVICE_ID },
          { ...remoteProps, source, ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationRemoteCredentialRefused",
        applicationId: "a1",
        serverId: SERVER,
        ...refusal,
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("creates no app on the server for a push registry on loopback", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: SERVER }), remoteDaemon(), {
        ...emptyEnvironment,
        ...sourceRoutes(),
      });
      const error = yield* Effect.flip(
        reconcile(undefined, { ...pushing, serverId: SERVER }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationRemoteCredentialRefused",
        applicationId: undefined,
        source: "registry",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    [
      "a Gitea connection with an internal URL",
      giteaSource,
      { "gitea.one": ok(giteaOne({ giteaInternalUrl: "https://forge.internal" })) },
      { source: "gitea", id: "g1", reason: "internal-url" },
    ],
    [
      "a push registry on loopback",
      pushing.source,
      {},
      { source: "registry", id: "r1", reason: "host-relative" },
    ],
  ] as const)("claims nothing on the server for %s", ([, source, change, refusal]) =>
    Effect.gen(function* () {
      const fake = remoteDokploy(
        detail({ serverId: SERVER, ports: [], labelsSwarm: null }),
        remoteDaemon(),
        { "patch.byEntityId": ok([]), ...sourceRoutes(change) },
      );
      const error = yield* Effect.flip(
        reconcile(
          { ...candidate, serverId: SERVER },
          { ...remoteProps, ports: undefined, applicationId: "a1", source },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationRemoteCredentialRefused",
        applicationId: "a1",
        serverId: SERVER,
        ...refusal,
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("creates a Git app on the server, reading no Docker of the Dokploy host", () =>
    Effect.gen(function* () {
      // The row takes every update.
      let row: Record<string, unknown> = detail({ serverId: SERVER, ports: [] });
      const fake: ReturnType<typeof remoteDokploy> = remoteDokploy(row, remoteDaemon(), {
        ...emptyEnvironment,
        ...sourceRoutes(),
        "patch.byEntityId": ok([]),
        "application.create": ok(row),
        "application.one": () => ok(row),
        "application.update": () => {
          const sent = fake.bodies["application.update"]!;
          const { applicationId: _, ...columns } = sent.at(-1) as Record<string, unknown>;
          row = { ...row, ...columns };
          return ok(true);
        },
      });
      const error = yield* Effect.flip(
        reconcile(undefined, {
          ...gitProps,
          serverId: SERVER,
          rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
        }).pipe(provide(fake, creatingRow)),
      );
      // The fake never lists the deploy, so the rollout fails after sending it.
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(fake.bodies["application.create"]).toEqual([
        expect.objectContaining({ serverId: SERVER }),
      ]);
      expect(fake.bodies["application.update"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ sourceType: "git" })]),
      );
      expect(fake.calls["application.deploy"]).toBe(1);
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.live.each([
    ["the server's is 2", { buildsConcurrency: 2 }, 1, 2],
    ["the server's cannot be read", {}, 1, undefined],
  ] as const)(
    "refuses an SSH source on the server while %s, writing nothing",
    ([, change, web, value]) =>
      Effect.gen(function* () {
        const fake = gitDokploy(
          { serverId: SERVER },
          sourceRoutes({
            "settings.getWebServerSettings": ok({ id: "instance-1", buildsConcurrency: web }),
            "server.one": serverOne({ buildsConcurrency: undefined, ...change }),
          }),
          undefined,
          undefined,
          SERVER,
        );
        const error = yield* Effect.flip(
          reconcile(
            { ...remoteOutput, serviceId: SERVICE_ID },
            { ...sshProps, serverId: SERVER },
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationSshBuildsConcurrency",
          applicationId: "a1",
          buildsConcurrency: value,
          serverId: SERVER,
        });
        expect(error.message).toContain(`server ${SERVER}`);
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.live(
    "builds an SSH source on the server by the server's buildsConcurrency, not the web server's",
    () =>
      Effect.gen(function* () {
        const fake = gitDokploy(
          { serverId: SERVER },
          sourceRoutes({
            "settings.getWebServerSettings": ok({ id: "instance-1", buildsConcurrency: 2 }),
          }),
          undefined,
          undefined,
          SERVER,
        );
        const result = yield* reconcile(
          { ...remoteOutput, serviceId: SERVICE_ID },
          { ...sshProps, serverId: SERVER },
        ).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1, "application.deploy": 1 });
        expect(result).toMatchObject({ source: { type: "git", sshKeyId: "k1" } });
        expect(fake.calls["settings.getWebServerSettings"] ?? 0).toBeLessThanOrEqual(1);
      }),
  );

  /**
   * {@link gitDokploy} on {@link SERVER}, or the Dokploy host without
   * \`server\`, whose every deploy fails and whose deployment log answers
   * \`log\`; no \`log\` leaves \`deployment.readLogs\` unanswered.
   */
  const failedBuild = (
    server: string | undefined,
    log?: string,
    change: Record<string, Route> = {},
    onSend?: (row: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    const time = "2026-11-30T02:46:27.570Z";
    const fake: ReturnType<typeof gitDokploy> = gitDokploy(
      server === undefined ? {} : { serverId: server },
      {
        ...sourceRoutes(),
        "deployment.all": () =>
          ok(
            ((fake.bodies["application.deploy"] ?? []) as ReadonlyArray<{ title: string }>).map(
              ({ title }, index) => ({
                deploymentId: `d${index + 2}`,
                title,
                description: null,
                status: "error",
                errorMessage: "set",
                createdAt: time,
                startedAt: time,
                finishedAt: time,
              }),
            ),
          ),
        ...(log === undefined ? {} : { "deployment.readLogs": ok(log) }),
        ...change,
      },
      onSend,
      undefined,
      server,
    );
    return fake;
  };

  /** The end of a build log BuildKit leaves when the kernel kills a step for memory. */
  const killedLog = [
    "#9 [build 4/5] RUN npm run build",
    `#9 12.3 TOKEN=${CANARY}`,
    '#9 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 137',
    "❌ Docker build failed",
  ].join("\n");

  it.live.each([
    ["on the server", SERVER],
    ["on the Dokploy host", undefined],
  ] as const)(
    "marks a failed Git build whose log shows a memory kill %s as likely out of memory, without its log",
    ([, server]) =>
      Effect.gen(function* () {
        const fake = failedBuild(server, killedLog);
        const current = server === undefined ? output : remoteOutput;
        const error = yield* Effect.flip(
          reconcile(
            { ...current, serviceId: SERVICE_ID },
            { ...gitProps, ...(server === undefined ? {} : { serverId: server }), ...quickly },
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DeploymentFailed",
          applicationId: "a1",
          deploymentId: "d2",
          reason: "deployment-error",
          likelyOutOfMemory: true,
        });
        expect(error.message).toContain("The build log suggests it ran out of memory");
        for (const text of [JSON.stringify(error), error.message, String(error)]) {
          expect(text).not.toContain(CANARY);
          expect(text).not.toContain("npm");
        }
        expect(fake.calls["deployment.readLogs"]).toBe(1);
        expect(fake.misplaced).toEqual([]);
      }),
  );

  it.live.each([
    ["shows no memory kill", "#9 ERROR: failed to solve: failed to read dockerfile"],
    [
      "shows a kill only before a later stage failed",
      ["PASS: handles out of memory", "✅ Docker build completed.", "❌ Error pushing image"].join(
        "\n",
      ),
    ],
    ["cannot be read", undefined],
  ] as const)("fails a Git build whose log %s with DeploymentFailed", ([, log]) =>
    Effect.gen(function* () {
      const fake = failedBuild(SERVER, log);
      const error = yield* Effect.flip(
        reconcile(
          { ...remoteOutput, serviceId: SERVICE_ID },
          { ...gitProps, serverId: SERVER, ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DeploymentFailed",
        reason: "deployment-error",
        deploymentId: "d2",
      });
      expect(error).not.toHaveProperty("likelyOutOfMemory");
      expect(error.message).not.toContain("memory");
      expect(fake.calls["deployment.readLogs"]).toBe(1);
    }),
  );

  it.effect(
    "leaves a failed Git build unmarked when its log does not answer within 10 seconds",
    () =>
      Effect.gen(function* () {
        const fake = failedBuild(SERVER, undefined, {
          "deployment.readLogs": { status: 200, body: killedLog, stalls: true },
        });
        const run = yield* Effect.forkChild(
          Effect.flip(
            reconcile(
              { ...remoteOutput, serviceId: SERVICE_ID },
              {
                ...gitProps,
                serverId: SERVER,
                rollout: { timeout: "10 minutes", settle: "1 millis" },
              },
            ).pipe(provide(fake)),
          ),
        );
        // Well short of the rollout's timeout, and past the log's budget.
        for (let second = 0; second < 30; second++) yield* TestClock.adjust("1 second");
        const error = yield* Fiber.join(run);
        expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", deploymentId: "d2" });
        expect(error).not.toHaveProperty("likelyOutOfMemory");
        expect(fake.calls["deployment.readLogs"]).toBe(1);
      }),
  );

  it.live("reads no build log once the app runs on another server", () =>
    Effect.gen(function* () {
      const fake = failedBuild(SERVER, killedLog, {}, (row) => ({ ...row, serverId: "srv-2" }));
      const error = yield* Effect.flip(
        reconcile(
          { ...remoteOutput, serviceId: SERVICE_ID },
          { ...gitProps, serverId: SERVER, ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", deploymentId: "d2" });
      expect(error).not.toHaveProperty("likelyOutOfMemory");
      expect(fake.calls["deployment.readLogs"]).toBeUndefined();
    }),
  );

  it.live(
    "leaves a failed Git build unmarked when the server's node changes around its log read",
    () =>
      Effect.gen(function* () {
        const manager = {
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        };
        const fake: ReturnType<typeof failedBuild> = failedBuild(SERVER, killedLog, {
          "cluster.getNodes": () =>
            ok([{ ...manager, ID: fake.calls["deployment.readLogs"] ? "node-other" : NODE }]),
        });
        const error = yield* Effect.flip(
          reconcile(
            { ...remoteOutput, serviceId: SERVICE_ID },
            { ...gitProps, serverId: SERVER, ...quickly },
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", deploymentId: "d2" });
        expect(error).not.toHaveProperty("likelyOutOfMemory");
        expect(fake.calls["deployment.readLogs"]).toBe(1);
      }),
  );

  it.live("reads no build log for a failed deploy of a Docker image", () =>
    Effect.gen(function* () {
      const fake = failedBuild(SERVER, killedLog);
      const error = yield* Effect.flip(
        reconcile(
          { ...remoteOutput, serviceId: SERVICE_ID },
          { ...remoteProps, replicas: 2, ...quickly },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DeploymentFailed", reason: "deployment-error" });
      expect(fake.calls["deployment.readLogs"]).toBeUndefined();
    }),
  );

  it.effect("writes nothing when the server's Swarm node is not the one recorded", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy();
      const error = yield* Effect.flip(
        reconcile(
          { ...remoteOutput, nodeId: "node-old" },
          { ...remoteProps, description: "new" },
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["from the Dokploy host to a server", output, remoteProps],
    ["from a server to another", remoteOutput, { ...remoteProps, serverId: "srv-2" }],
    ["from a server to the Dokploy host", remoteOutput, props],
  ] as const)("fails the plan for a move %s", ([, current, news]) =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(diff(current, news).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        applicationId: "a1",
        reason: "server",
      });
      expect(error.message).toContain("Set serverId back");
      const refused = yield* Effect.flip(reconcile(current, news).pipe(provide(fake)));
      expect(refused).toMatchObject({
        _tag: "Dokploy.ApplicationReplacementRefused",
        reason: "server",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("plans nothing for an unchanged server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy();
      expect(
        yield* diff(remoteOutput, remoteProps, remoteProps).pipe(provide(fake)),
      ).toBeUndefined();
    }),
  );

  it.effect.each([
    ["on another server", detail({ labelsSwarm: null, serverId: "srv-2" }), remoteProps],
    [
      "on a server, declared for the Dokploy host",
      detail({ labelsSwarm: null, serverId: SERVER }),
      props,
    ],
    ["on the Dokploy host, declared for a server", detail({ labelsSwarm: null }), remoteProps],
  ] as const)("refuses to adopt an app %s before any write", ([, live, news]) =>
    Effect.gen(function* () {
      const fake = remoteDokploy(live);
      const error = yield* Effect.flip(
        reconcile(candidate, { ...news, applicationId: "a1", ports: undefined }).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", applicationId: "a1" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses in the plan a candidate on another server", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const error = yield* Effect.flip(
        diff({ ...candidate, serverId: "srv-2" }, { ...remoteProps, applicationId: "a1" }).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationNotOnServer",
        serverId: SERVER,
        live: "srv-2",
      });
    }),
  );

  it.effect("adopts an app on its declared server, reading only that server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ labelsSwarm: { team: "web" }, serverId: SERVER }));
      const result = yield* reconcile(candidate, {
        ...remoteProps,
        applicationId: "a1",
        ports: undefined,
      }).pipe(provide(fake));
      expect(result).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  /** Delete `a1`, keeping the notes the delete writes. */
  const destroyNoting = (current: ApplicationAttributes) => {
    const { notes, session } = noteTaker();
    return Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
      provider.delete({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: remoteProps,
        output: current,
        session,
        bindings: [],
      }),
    ).pipe(Effect.as(notes));
  };

  /**
   * {@link remoteDokploy} where `application.delete` removes the row and,
   * unless `leave` is set, the service and its task from the server.
   */
  /** Empty the server's Docker but for its Traefik, as once the service is removed there. */
  const clear = (server: Daemon) => {
    for (const key of Object.keys(server.objects)) delete server.objects[key];
    server.services.length = 0;
    server.containers.splice(0, server.containers.length, TRAEFIK);
  };

  /**
   * {@link remoteDokploy} serving `live` until `application.delete`,
   * which removes the service from the server unless told to `leave` it.
   */
  const deletable = (leave = false, live = detail({ serverId: SERVER }), extra = {}) => {
    let deleted = false;
    const server = remoteDaemon();
    return remoteDokploy(live, server, {
      ...extra,
      "application.one": () =>
        deleted ? notFound("application.one", "Service not found") : ok(live),
      "application.delete": () => {
        deleted = true;
        if (!leave) clear(server);
        return ok({ applicationId: "a1", name: "web" });
      },
    });
  };

  it.effect("deletes the app and proves its only service gone from the server", () =>
    Effect.gen(function* () {
      const fake = deletable();
      const notes = yield* destroyNoting(remoteOutput).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
      expect(notes).toEqual([]);
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  /** Destroy `current` while the clock runs past the 30 seconds the absence proof may take. */
  const destroyTimed = (current: ApplicationAttributes, fake: ReturnType<typeof remoteDokploy>) =>
    Effect.gen(function* () {
      const run = yield* Effect.forkChild(
        Effect.result(destroyNoting(current).pipe(provide(fake))),
      );
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(run);
    });

  it.effect(
    "fails the destroy while the server still runs the service after Dokploy deleted the row",
    () =>
      Effect.gen(function* () {
        // Dokploy answers the delete even when it could not reach the server.
        const fake = deletable(true);
        const result = yield* destroyTimed({ ...remoteOutput, serviceId: SERVICE_ID }, fake);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed",
            applicationId: "a1",
            appName: output.appName,
            serverId: SERVER,
            nodeId: NODE,
            serviceId: SERVICE_ID,
          },
        });
        // By hand, only the service on the recorded node with the exact
        // name, id and label goes, never one matched by name alone.
        const message = result._tag === "Failure" ? result.failure.message : "";
        expect(message).toContain(`prints ${NODE}`);
        expect(message).toContain(`the id ${SERVICE_ID}, the name ${output.appName} and a1`);
        expect(message).toContain('ContainerSpec.Labels "dokploy.application.id"');
        expect(message).toContain("Never remove a service by its name alone");
        expect(message).not.toContain("--filter name=");
        expect(written(fake.calls)).toEqual({ "application.delete": 1 });
      }),
  );

  it.effect(
    "fails with its own error, never advising removal, for another's service under the name",
    () =>
      Effect.gen(function* () {
        // The row is gone, and a service with the app's name carries another id.
        const server = remoteDaemon();
        const foreign = swarmService(0, [], { "dokploy.application.id": "a9" });
        Object.assign(server.objects, { [SERVICE_ID]: foreign, [output.appName]: foreign });
        const fake = remoteDokploy(detail({ serverId: SERVER }), server, {
          "application.one": notFound("application.one", "Service not found"),
        });
        const result = yield* destroyTimed(remoteOutput, fake);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "Dokploy.ApplicationServiceNotOwned",
            applicationId: "a1",
            appName: output.appName,
            serverId: SERVER,
            serviceId: SERVICE_ID,
          },
        });
        const message = result._tag === "Failure" ? result.failure.message : "";
        expect(message).toContain("do not remove it");
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect("proves the service gone on the next destroy after a lost delete answer", () =>
    Effect.gen(function* () {
      let deleted = false;
      const server = remoteDaemon();
      const fake = remoteDokploy(detail({ serverId: SERVER }), server, {
        "application.one": () =>
          deleted
            ? notFound("application.one", "Service not found")
            : ok(detail({ serverId: SERVER })),
        // Dokploy deleted the row and left the service, and the answer was lost.
        "application.delete": () => {
          deleted = true;
          return {
            status: 500,
            body: { message: "Internal error", code: "INTERNAL_SERVER_ERROR" },
          };
        },
      });
      expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.RequestFailed" },
      });
      // The row is gone and the service is not.
      expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed" },
      });
      clear(server);
      expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({ _tag: "Success" });
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.effect(
    "takes no proof from a listing of another service unless the node is listed before and after it",
    () =>
      Effect.gen(function* () {
        // The row is gone, and the server runs only another application's service.
        const server = remoteDaemon();
        clear(server);
        server.objects["othersvc0000"] = serviceBody("othersvc0000000000000000", "other-app", "a9");
        server.services.push({ ID: "othersvc0000", Name: "other-app" });
        // Every node read before a listing fails, and every one after it answers.
        const flapping = Array.from({ length: 200 }, (_, index) =>
          index % 2 === 0 ? undefined : [NODE],
        );
        Object.assign(server, { cluster: flapping });
        const fake = remoteDokploy(detail({ serverId: SERVER }), server, {
          "application.one": notFound("application.one", "Service not found"),
        });
        expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed" },
        });
        // Listed both times, the same listing proves it.
        Object.assign(server, { cluster: [] });
        expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({ _tag: "Success" });
        expect(written(fake.calls)).toEqual({});
        expect(elsewhere(fake.asked)).toEqual([]);
      }),
  );

  it.effect(
    "takes no proof while the server's Swarm lists another manager on both node reads",
    () =>
      Effect.gen(function* () {
        // The row and the service are gone, and a manager joined the Swarm.
        const server = remoteDaemon();
        clear(server);
        server.nodes.push("node-second");
        const fake = remoteDokploy(detail({ serverId: SERVER }), server, {
          "application.one": notFound("application.one", "Service not found"),
        });
        expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed", nodeId: NODE },
        });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect("proves the service gone when the row vanishes during the drain", () =>
    Effect.gen(function* () {
      let reads = 0;
      const fake = remoteDokploy(detail({ serverId: SERVER }), remoteDaemon(), {
        "application.one": () =>
          reads++ === 0
            ? ok(detail({ serverId: SERVER }))
            : notFound("application.one", "Service not found"),
      });
      expect(yield* destroyTimed(remoteOutput, fake)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.ApplicationServiceRemovalUnconfirmed" },
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each([
    ["from its server to another", remoteOutput, remoteProps, "srv-2", SERVER],
    ["from the Dokploy host to a server", output, props, SERVER, null],
  ] as const)(
    "fails the plan, so no domain is written, for an app moved %s in the dashboard",
    ([, current, news, live, recorded]) =>
      Effect.gen(function* () {
        const fake = remoteDokploy(detail({ serverId: live }));
        const error = yield* Effect.flip(diff(current, news, news).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationNotOnServer",
          serverId: recorded,
          live,
        });
      }),
  );

  it.effect("refuses a read that finds the app on another server than state records", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: "srv-2" }));
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: remoteProps,
            output: remoteOutput,
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" });
    }),
  );

  /** {@link remoteDokploy} whose `application.one` answers `first` reads on {@link SERVER}, then on `srv-2`. */
  const movedAfter = (first: number) => {
    let reads = 0;
    return remoteDokploy(detail({ serverId: SERVER }), remoteDaemon(), {
      "application.one": () => ok(detail({ serverId: reads++ < first ? SERVER : "srv-2" })),
    });
  };

  it.effect("records nothing when the app moves to another server after its config write", () =>
    Effect.gen(function* () {
      const fake = movedAfter(3);
      const result = yield* Effect.result(
        reconcile(remoteOutput, { ...remoteProps, description: "new" }).pipe(provide(fake)),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" },
      });
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.effect("writes nothing when the app moves between two reads with its label unchanged", () =>
    Effect.gen(function* () {
      const fake = movedAfter(2);
      const error = yield* Effect.flip(
        reconcile(remoteOutput, { ...remoteProps, description: "new" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("deletes nothing when the app moves during the drain with its label unchanged", () =>
    Effect.gen(function* () {
      const fake = movedAfter(1);
      const error = yield* Effect.flip(destroyNoting(remoteOutput).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("keeps the label of an adopted app that moved to another server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(
        detail({ serverId: "srv-2", labelsSwarm: { team: "web", [MARKER_LABEL]: adopted } }),
      );
      const error = yield* Effect.flip(
        destroyNoting({ ...remoteOutput, adopted: true, markerValue: adopted }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  /**
   * {@link remoteDokploy} where the environment lists `a1` as an interrupted
   * create of this resource on `live`, unlabelled, once `listed()` says so.
   */
  const interrupted = (live: string, listed: () => boolean = () => true, extra = {}) =>
    Effect.gen(function* () {
      const base = yield* appNameBase("Res", "instance").pipe(
        Effect.provideService(ResourceContext, {
          logicalId: "Res",
          fqn: "Res",
          instanceId: "instance",
          type: "Dokploy.Application",
        }),
        provide(instance({})),
      );
      const appName = `${base}-abc123`;
      const row = detail({ appName, labelsSwarm: null, serverId: live, ports: [] });
      return deletable(false, row, {
        "environment.one": ok({
          environmentId: "e1",
          name: "production",
          description: null,
          projectId: "p1",
          isDefault: true,
          env: "",
        }),
        "project.one": () =>
          ok({
            environments: [
              {
                environmentId: "e1",
                applications: listed() ? [{ applicationId: "a1", appName, name: "web" }] : [],
              },
            ],
          }),
        ...extra,
      });
    });

  it.effect(
    "refuses an interrupted create found on another server, in a destroy and a deploy",
    () =>
      Effect.gen(function* () {
        const fake = yield* interrupted("srv-2");
        // A destroy recovers the attempt through read, with the props it was sent with.
        const error = yield* Effect.flip(read(remoteProps, {}, fake));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationNotOnServer",
          serverId: SERVER,
          live: "srv-2",
        });
        const refused = yield* Effect.flip(reconcile(undefined, remoteProps).pipe(provide(fake)));
        expect(refused).toMatchObject({ _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  /** The `creating` row of a create sent to {@link SERVER} with `nodeId` checked, before its answer. */
  const intentRow = (nodeId = NODE) => ({
    Res: {
      ...engineRow(output),
      status: "creating",
      props: remoteProps,
      attr: undefined,
      createIntent: { serverId: SERVER, nodeId },
    },
  });

  it.effect("destroys an interrupted create recovered on the server and node state records", () =>
    Effect.gen(function* () {
      const fake = yield* interrupted(SERVER);
      const recovered = yield* read(remoteProps, intentRow(), fake);
      expect(recovered).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      yield* destroyNoting(recovered as ApplicationAttributes).pipe(provide(fake, intentRow()));
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );

  it.effect("recovers an interrupted replacement on the server and node state records", () =>
    Effect.gen(function* () {
      const fake = yield* interrupted(SERVER);
      const replacing = {
        Res: { ...intentRow().Res, status: "replacing", old: engineRow(output) },
      };
      const recovered = yield* read(remoteProps, replacing, fake);
      expect(recovered).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      // Another generation's intent is not this one's.
      const other = { Res: { ...replacing.Res, instanceId: "other" } };
      expect(yield* Effect.flip(read(remoteProps, other, fake))).toMatchObject({
        _tag: "Dokploy.ApplicationCreateUnrecorded",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses an interrupted create on a server for which state records no create", () =>
    Effect.gen(function* () {
      const fake = yield* interrupted(SERVER);
      const creating = { Res: { ...intentRow().Res, createIntent: undefined } };
      for (const rows of [{}, creating]) {
        const error = yield* Effect.flip(read(remoteProps, rows, fake));
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationCreateUnrecorded",
          applicationId: "a1",
          serverId: SERVER,
        });
        const refused = yield* Effect.flip(
          reconcile(undefined, remoteProps).pipe(provide(fake, rows)),
        );
        expect(refused).toMatchObject({ _tag: "Dokploy.ApplicationCreateUnrecorded" });
      }
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses a create recovered on another server than state records it was sent to", () =>
    Effect.gen(function* () {
      const fake = yield* interrupted(SERVER);
      const rows = {
        Res: { ...intentRow().Res, createIntent: { serverId: "srv-2", nodeId: NODE } },
      };
      const error = yield* Effect.flip(read(remoteProps, rows, fake));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationNotOnServer",
        serverId: "srv-2",
        live: SERVER,
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.live("notes an earlier intent for another node that found no app, and creates", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: SERVER, ports: [] }), remoteDaemon(), {
        ...emptyEnvironment,
        "application.create": ok(detail({ serverId: SERVER, ports: [] })),
      });
      const { notes, session } = noteTaker();
      yield* Effect.flip(
        reconcile(
          undefined,
          { ...remoteProps, rollout: { queueTimeout: "10 millis", timeout: "10 millis" } },
          session,
        ).pipe(provide(fake, intentRow("node-old"))),
      );
      expect(written(fake.calls)).toMatchObject({ "application.create": 1 });
      expect(notes).toEqual([expect.stringContaining("node node-old")]);
      expect(notes[0]).toContain(`node ${NODE}`);
    }),
  );

  describe("a create whose answer is lost, recovered by a later process", () => {
    /**
     * Run a first process whose create on {@link SERVER} makes the app but
     * loses the answer before the environment lists it, then move the
     * server's address to another machine. Returns the fake and the state
     * row the first process left.
     */
    const lostCreate = Effect.gen(function* () {
      let created = false;
      let listed = false;
      const server = remoteDaemon();
      const fake = yield* interrupted(SERVER, () => listed, {
        ...dockerRoutes({ [HOST]: hostDaemon(), [SERVER]: server }, []),
        "application.create": () => {
          created = true;
          return {
            status: 500,
            body: { message: "Internal error", code: "INTERNAL_SERVER_ERROR" },
          };
        },
      });
      const first = { Res: { ...intentRow().Res, createIntent: undefined } };
      const { error, row } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile(undefined, remoteProps));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return { error, row };
      }).pipe(provide(fake, first));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      expect(row).toMatchObject({
        status: "creating",
        createIntent: { serverId: SERVER, nodeId: NODE },
      });
      expect(written(fake.calls)).toEqual({ "application.create": 1 });
      // Dokploy lists it now, and the server's address reaches another machine.
      listed = true;
      server.nodes.splice(0, server.nodes.length, "node-other");
      expect(created).toBe(true);
      return { fake, rows: { Res: row } };
    });

    it.effect("deletes nothing in a destroy once the server's node changed", () =>
      Effect.gen(function* () {
        const { fake, rows } = yield* lostCreate;
        // The engine recovers the attempt through read, then deletes it.
        const recovered = yield* read(remoteProps, rows, fake);
        expect(recovered).toMatchObject({ serverId: SERVER, nodeId: NODE });
        const error = yield* Effect.flip(
          destroyNoting(recovered as ApplicationAttributes).pipe(provide(fake, rows)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.WorkloadServerUnusable",
          serverId: SERVER,
          reason: "node-changed",
        });
        expect(written(fake.calls)).toEqual({ "application.create": 1 });
      }),
    );

    it.effect("writes nothing in a deploy once the server's node changed", () =>
      Effect.gen(function* () {
        const { fake, rows } = yield* lostCreate;
        const recovered = yield* read(remoteProps, rows, fake);
        // Recovered by the plan's read, or by reconcile when props were unresolved then.
        for (const current of [recovered as ApplicationAttributes, undefined]) {
          const error = yield* Effect.flip(
            reconcile(current, remoteProps).pipe(provide(fake, rows)),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.WorkloadServerUnusable",
            reason: "node-changed",
          });
        }
        expect(written(fake.calls)).toEqual({ "application.create": 1 });
      }),
    );
  });

  it.effect("keeps the node it checked before a create whose answer was lost", () =>
    Effect.gen(function* () {
      let created = false;
      const server = remoteDaemon();
      // The node the create was checked against, then another machine.
      Object.assign(server, { cluster: [[NODE], ["node-other"]] });
      server.nodes.splice(0, server.nodes.length, "node-other");
      const fake = yield* interrupted(SERVER, () => created, {
        ...dockerRoutes({ [HOST]: hostDaemon(), [SERVER]: server }, []),
        "application.create": () => {
          created = true;
          return {
            status: 500,
            body: { message: "Internal error", code: "INTERNAL_SERVER_ERROR" },
          };
        },
      });
      const error = yield* Effect.flip(
        reconcile(undefined, remoteProps).pipe(provide(fake, creatingRow)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(written(fake.calls)).toEqual({ "application.create": 1 });
    }),
  );

  describe("drift repair of an app gone from its server", () => {
    /** The engine's terminal row for {@link remoteOutput}, which drift repair leaves as it is. */
    const settled = { Res: { ...engineRow(remoteOutput), status: "created", props: remoteProps } };
    /** {@link remoteDokploy} with the app gone and the server reporting `node`. */
    const gone = (node: string) => {
      const server = remoteDaemon();
      server.nodes.splice(0, server.nodes.length, node);
      return remoteDokploy(detail({ serverId: SERVER }), server, {
        ...emptyEnvironment,
        "application.one": notFound("application.one", "Service not found"),
        "application.create": ok(detail({ serverId: SERVER, ports: [] })),
      });
    };

    it.effect("creates nothing once the server reports another node than state records", () =>
      Effect.gen(function* () {
        const fake = gone("node-other");
        const error = yield* Effect.flip(
          reconcile(undefined, remoteProps).pipe(provide(fake, settled)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationNodeChanged",
          applicationId: "a1",
          serverId: SERVER,
          recordedNodeId: NODE,
          nodeId: "node-other",
        });
        expect(error.message).toContain("ordinary deploy");
        expect(written(fake.calls)).toEqual({});
      }),
    );

    it.effect("creates nothing on the same node, where state cannot record the create first", () =>
      Effect.gen(function* () {
        for (const rows of [settled, {}]) {
          const fake = gone(NODE);
          const error = yield* Effect.flip(
            reconcile(undefined, remoteProps).pipe(provide(fake, rows)),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.ApplicationRepairNeedsDeploy",
            serverId: SERVER,
          });
          expect(written(fake.calls)).toEqual({});
        }
      }),
    );
  });

  it.effect("records no app whose create answered with a row on another server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: "srv-2", ports: [] }), remoteDaemon(), {
        ...emptyEnvironment,
        "application.create": ok(detail({ serverId: "srv-2", ports: [] })),
      });
      const rows = { Res: { ...engineRow(output), status: "creating", attr: undefined } };
      const { result, attr } = yield* Effect.gen(function* () {
        const result = yield* Effect.result(reconcile(undefined, remoteProps));
        const state = yield* yield* State.State;
        const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return { result, attr: (row as { attr?: unknown } | undefined)?.attr };
      }).pipe(provide(fake, rows));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "Dokploy.ApplicationNotOnServer", live: "srv-2" },
      });
      expect(attr).toBeUndefined();
    }),
  );

  it.effect("adopts a Git row on the server, reading only the server's Docker", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(
        detail({ ...gitColumns, labelsSwarm: { team: "web" }, serverId: SERVER }),
        remoteDaemon(),
        { "patch.byEntityId": ok([]) },
      );
      const result = yield* reconcile(candidate, {
        ...gitProps,
        serverId: SERVER,
        applicationId: "a1",
        ports: undefined,
      }).pipe(provide(fake));
      expect(result).toMatchObject({ serverId: SERVER, nodeId: NODE, claimed: true });
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(elsewhere(fake.asked)).toEqual([]);
    }),
  );

  it.effect("deletes nothing when the server's Swarm node is not the one recorded", () =>
    Effect.gen(function* () {
      const fake = deletable();
      const error = yield* Effect.flip(
        destroyNoting({ ...remoteOutput, nodeId: "node-old" }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("deletes nothing while the server cannot be reached", () =>
    Effect.gen(function* () {
      const fake = deletable();
      fake.server.up = false;
      const run = yield* Effect.forkChild(
        Effect.flip(destroyNoting(remoteOutput).pipe(provide(fake))),
      );
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(run);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("deletes nothing when the row moved to another server", () =>
    Effect.gen(function* () {
      const fake = remoteDokploy(detail({ serverId: "srv-2" }));
      const error = yield* Effect.flip(destroyNoting(remoteOutput).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationNotOnServer",
        serverId: SERVER,
        live: "srv-2",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );
});
