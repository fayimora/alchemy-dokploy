import { unzipFiles } from "alchemy/Util/zip";
import { Clock, Effect, Redacted } from "effect";
import type { DeploymentRow } from "../src/api/deployment.ts";
import {
  LOCAL,
  RolloutUnverifiable,
  type Placement,
  type Service,
  type ServiceContainer,
  type Task,
  type TaskSpec,
} from "../src/api/docker.ts";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import { ServiceUploadRefused, type ServiceReads } from "../src/internal/ServiceDeploy.ts";
import type { Intercept } from "./fakeDatabase.ts";
import {
  type Asked,
  type Daemon,
  dockerRoutes,
  HOST,
  hostDaemon,
  serverDaemon,
} from "./fakeDocker.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy } from "./recordingDokploy.ts";

// A fake Dokploy for generated Services: application rows and domains over
// HTTP, as `application.one` and `domain.*` answer, and the rollout reads
// and upload a Service uses, in memory. An upload first replaces the
// stored code, then its job builds whatever is stored when it runs, at once
// unless the test says otherwise: its row is `done`, the Swarm service gets
// the next `ForceUpdate` and the row's env as it was then, and one healthy
// container runs the built bundle. The row env and what runs stay apart, so
// an env saved without a deploy does not reach the container.

/** The title Dokploy gives every upload's job and row, as the probes saw it. */
const UPLOAD_TITLE = "Manual deployment";

export const ENVIRONMENT_ID = "e1";

/** The remote server a test may put a Service on, and its Swarm node. */
export const SERVER = "srv-1";
export const NODE = "node-remote";

/** `server.one` for {@link SERVER}: a deploy server with a key, marked active. */
const serverRow = () => ({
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
});

/** The procedures a Docker read of a server goes through. */
const DOCKER_READS = [
  "docker.getConfig",
  "docker.getServiceContainersByAppName",
  "docker.getContainersByAppNameMatch",
  "docker.getContainersByAppLabel",
  "swarm.getNodeApps",
  "swarm.getNodes",
  "cluster.getNodes",
];

const missing = (procedure: string, message: string) => refusal(procedure, 404, message);

/** The columns `application.one` holds for a row `application.create` just made. */
export const blankRow = (change: Record<string, unknown>) => ({
  description: null,
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  serverId: null,
  buildServerId: null,
  applicationStatus: "idle",
  sourceType: "github",
  dropBuildPath: null,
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
  buildType: "nixpacks",
  dockerfile: null,
  dockerContextPath: null,
  dockerBuildStage: null,
  publishDirectory: null,
  createEnvFile: true,
  cleanCache: false,
  buildArgs: null,
  buildSecrets: null,
  env: null,
  command: null,
  args: null,
  autoDeploy: true,
  triggerType: "push",
  triggerTags: null,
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
  customGitSSHKeyId: null,
  ...change,
});

type Row = Record<string, any> & {
  applicationId: string;
  name: string;
  appName: string;
  environmentId: string;
};

interface Domain {
  domainId: string;
  applicationId: string;
  host: string;
  path: string | null;
  port: number | null;
  https: boolean;
  certificateType: string;
}

/** What one Swarm service of an application runs. */
interface Running {
  readonly serviceId: string;
  forceUpdate: number;
  readonly task: string;
  readonly createdAt: number;
  readonly bundle: string;
  readonly image: string;
  /** The env the service was given when it was built, as Dokploy stores it. */
  readonly env: string;
  restartCount: number;
}

/**
 * How the next upload goes: answered, its answer lost, its build failed,
 * or refused before Dokploy extracted it, with no job or row.
 */
export type UploadOutcome = "sent" | "unknown" | "build-fails" | "refused";

export const fakeService = () => {
  const rows = new Map<string, Row>();
  const domains = new Map<string, Domain>();
  const deployments = new Map<string, Array<DeploymentRow>>();
  /** Whether each file patch of an application is enabled. */
  const patches = new Map<string, Array<boolean>>();
  const running = new Map<string, Running>();
  /** The bundle each application's stored code builds, which the next job builds. */
  const stored = new Map<string, string>();
  /** The bundle hash and the archive of each upload, in order. */
  const uploads: Array<{
    readonly applicationId: string;
    readonly bundle: string;
    readonly archive: Uint8Array;
  }> = [];
  const state = {
    ids: 0,
    suffix: "k2m9xq",
    /** How the next upload goes. */
    next: "sent" as UploadOutcome,
    /** The key may not list containers. */
    refuseContainers: false,
    /** How many of the next container listings find none running, as while a task restarts. */
    hiddenContainers: 0,
    /** Runs on each read of the deployment rows. */
    onRows: undefined as (() => void) | undefined,
    /** Runs once an upload stored its code, before its job builds what is stored. */
    beforeJob: undefined as ((applicationId: string) => void) | undefined,
    /** The organization the API key belongs to. */
    organizationId: "org-1",
    /** The Dokploy release the instance reports. */
    version: "v0.32.1",
    /** The Swarm nodes, as `swarm.getNodes` lists them. */
    nodes: [{ Status: "Ready", Availability: "Active" }] as Array<{
      Status: string;
      Availability: string;
    }>,
    /** What `server.one` answers for {@link SERVER} besides its row, or `undefined` when the key may not see it. */
    server: {} as Record<string, unknown> | undefined,
    /** Runs inside each reading of the containers, between its two node reads. */
    duringObserve: undefined as (() => void) | undefined,
    /** Runs as each reading of the containers on a server starts, before its first node read. */
    beforeObserve: undefined as (() => void) | undefined,
  };
  /** The Docker of {@link SERVER}: Dokploy's Traefik on node {@link NODE}. Tests cut it with `up`. */
  const remote: Daemon = serverDaemon({ nodes: [NODE] });
  /** The Docker reads sent with a `serverId`, over HTTP. */
  const asked: Array<Asked> = [];
  /** Where each set of rollout reads was asked for, in order. */
  const placements: Array<Placement> = [];
  const serverRoutes = dockerRoutes({ [HOST]: hostDaemon(), [SERVER]: remote }, asked);
  /** Answers that replace the real one for requests to a procedure, until removed. */
  const intercepts: Record<string, Intercept> = {};

  const entries = () =>
    [...rows.values()].map((row) => ({
      applicationId: row.applicationId,
      appName: row.appName,
      name: row.name,
    }));

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "application.create": (body) => {
      const applicationId = `app${++state.ids}`;
      const row = blankRow({
        applicationId,
        name: body.name,
        appName: `${body.appName}-${state.suffix}`,
        environmentId: body.environmentId,
        serverId: body.serverId ?? null,
      }) as unknown as Row;
      rows.set(applicationId, row);
      return ok({
        applicationId,
        name: row.name,
        appName: row.appName,
        description: null,
        environmentId: row.environmentId,
      });
    },
    "application.one": (_body, url) => {
      const row = rows.get(url.searchParams.get("applicationId") ?? "");
      if (row === undefined) return missing("application.one", "Service not found");
      const routes = [...domains.values()].filter(
        (domain) => domain.applicationId === row.applicationId,
      );
      return ok({
        ...structuredClone(row),
        domains: routes.map(({ domainId, host, https, certificateType }) => ({
          domainId,
          host,
          https,
          certificateType,
        })),
      });
    },
    "application.update": (body) => {
      const { applicationId, ...fields } = body;
      const row = rows.get(applicationId);
      if (row === undefined) return missing("application.update", "Service not found");
      Object.assign(row, fields);
      return ok(true);
    },
    "application.delete": (body) => {
      const row = rows.get(body.applicationId);
      if (row === undefined) return missing("application.delete", "Service not found");
      rows.delete(body.applicationId);
      running.delete(body.applicationId);
      for (const domain of domains.values()) {
        if (domain.applicationId === body.applicationId) domains.delete(domain.domainId);
      }
      return ok({ applicationId: row.applicationId, name: row.name });
    },
    "environment.one": (_body, url) =>
      url.searchParams.get("environmentId") === ENVIRONMENT_ID
        ? ok({
            environmentId: ENVIRONMENT_ID,
            name: "production",
            description: null,
            projectId: "p1",
            isDefault: true,
            env: "",
          })
        : missing("environment.one", "Environment not found"),
    "project.one": () =>
      ok({ environments: [{ environmentId: ENVIRONMENT_ID, applications: entries() }] }),
    "project.all": () =>
      ok([
        {
          projectId: "p1",
          name: "app",
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: ENVIRONMENT_ID,
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
              applications: entries(),
            },
          ],
        },
      ]),
    "patch.byEntityId": (_body, url) =>
      ok(
        (patches.get(url.searchParams.get("id") ?? "") ?? []).map((enabled, index) => ({
          patchId: `patch${index}`,
          enabled,
        })),
      ),
    "server.one": (_body, url) =>
      url.searchParams.get("serverId") === SERVER && state.server !== undefined
        ? ok({ ...serverRow(), ...state.server })
        : missing("server.one", "Server not found"),
    "user.get": () => ok({ organizationId: state.organizationId, role: "owner" }),
    "settings.getDokployVersion": () => ok(state.version),
    "swarm.getNodes": () => ok(state.nodes.map((node, index) => ({ ID: `node${index}`, ...node }))),
    "deployment.all": () => ok([]),
    "deployment.queueList": () => ok([]),
    "docker.getConfig": () => ok({}),
    "docker.getServiceContainersByAppName": () => ok([]),
    "swarm.getNodeApps": () => ok([{ ID: "dokploy00000", Name: "dokploy" }]),
    "domain.create": (body) => {
      if (!rows.has(body.applicationId)) {
        return refusal("domain.create", 400, "Service not found");
      }
      const domain: Domain = {
        domainId: `dom${++state.ids}`,
        applicationId: body.applicationId,
        host: body.host,
        path: body.path ?? "/",
        port: body.port,
        https: body.https,
        certificateType: body.certificateType,
      };
      domains.set(domain.domainId, domain);
      return ok({ ...domain, domainType: "application", enabled: true });
    },
    "domain.one": (_body, url) => {
      const domain = domains.get(url.searchParams.get("domainId") ?? "");
      return domain === undefined
        ? missing("domain.one", "Domain not found")
        : ok({ ...domain, domainType: "application", enabled: true });
    },
    "domain.byApplicationId": (_body, url) => {
      const applicationId = url.searchParams.get("applicationId") ?? "";
      if (!rows.has(applicationId)) return missing("domain.byApplicationId", "Service not found");
      return ok([...domains.values()].filter((domain) => domain.applicationId === applicationId));
    },
    "domain.update": (body) => {
      const domain = domains.get(body.domainId);
      if (domain === undefined) return missing("domain.update", "Domain not found");
      const { domainId: _, ...fields } = body;
      Object.assign(domain, fields);
      return ok({ ...domain, domainType: "application", enabled: true });
    },
    "domain.delete": (body) => {
      const domain = domains.get(body.domainId);
      if (domain === undefined) return missing("domain.delete", "Domain not found");
      domains.delete(body.domainId);
      return ok({ ...domain, domainType: "application", enabled: true });
    },
  };

  // A Docker read with a `serverId` goes to that server's Docker.
  for (const procedure of DOCKER_READS) {
    const local = real[procedure];
    const onServer = serverRoutes[procedure] as (url: URL) => Reply;
    real[procedure] = (body, url) =>
      url.searchParams.has("serverId") || local === undefined ? onServer(url) : local(body, url);
  }

  const log: Array<string> = [];
  const WRITE = /^(application|domain)\.(create|update|delete)$/;
  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        if (WRITE.test(procedure)) log.push(procedure);
        const intercept = intercepts[procedure];
        if (intercept === undefined) return answer(body, url);
        return intercept(body, url, () => answer(body, url));
      },
    ]),
  );
  const http = recordingDokploy(wired);

  const appOf = (appName: string) => [...rows.values()].find((row) => row.appName === appName);
  const serviceOf = (row: Row, run: Running): Service => ({
    id: run.serviceId,
    forceUpdate: run.forceUpdate,
    image: `${row.appName}:latest`,
    replicas: 1,
    updateState: "completed",
    command: null,
    args: Redacted.make([]),
    resources: { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null },
    env: swarmEnv(Redacted.make(run.env)),
    ports: [],
    networks: [],
    labels: { "dokploy.application.id": row.applicationId },
    mounts: [],
    settings: {
      healthCheck: undefined,
      restartPolicy: undefined,
      updateConfig: undefined,
      rollbackConfig: undefined,
      placement: undefined,
      stopGracePeriod: undefined,
    },
  });
  const containerOf = (row: Row, run: Running): ServiceContainer => ({
    id: run.task.padEnd(64, "0"),
    image: run.image,
    status: "running",
    health: "healthy",
    startedAt: run.createdAt,
    restartCount: run.restartCount,
    bundle: run.bundle,
    applicationId: row.applicationId,
    serviceId: run.serviceId,
    serviceName: row.appName,
    taskId: run.task,
  });

  /** The bundle label the Dockerfile in `zip` sets. */
  const bundleOf = (zip: Uint8Array) =>
    Effect.map(unzipFiles(zip), (files) => {
      const dockerfile = new TextDecoder().decode(files.Dockerfile!);
      return /run\.alchemy\.service\.bundle="([0-9a-f]{64})"/.exec(dockerfile)![1]!;
    });

  /**
   * Run a job of an upload to `row` now, as Dokploy would, with the row's
   * env: of `given`, stored first as a dashboard upload stores it, or of the
   * code already stored.
   */
  const deploy = (
    row: Row,
    given: string | undefined,
    at: number,
    status: DeploymentRow["status"],
  ) => {
    if (given !== undefined) stored.set(row.applicationId, given);
    const bundle = stored.get(row.applicationId)!;
    const list = deployments.get(row.applicationId) ?? [];
    const deploymentId = `dep${++state.ids}`;
    list.push({
      deploymentId,
      title: UPLOAD_TITLE,
      status,
      createdAt: at,
      startedAt: at,
      finishedAt: at + 1000,
      hasErrorMessage: status === "error",
      commit: undefined,
    } as DeploymentRow);
    deployments.set(row.applicationId, list);
    row.sourceType = "drop";
    row.dropBuildPath = "";
    if (status !== "done") return;
    const before = running.get(row.applicationId);
    running.set(row.applicationId, {
      serviceId: before?.serviceId ?? `svc-${row.applicationId}`,
      forceUpdate: before === undefined ? 0 : before.forceUpdate + 1,
      task: `task${++state.ids}`,
      createdAt: at,
      bundle,
      image: `sha256:${bundle.split("").reverse().join("")}`,
      env: typeof row.env === "string" ? row.env : "",
      restartCount: 0,
    });
  };

  /**
   * The rollout reads of a Service, with the Docker reads sent to
   * `placement`: an application is seen only on the Docker it runs on, and
   * {@link SERVER}'s Docker answers nothing while it is cut, as Dokploy
   * answers a failed SSH read. A reading of the containers there counts
   * only while the server lists {@link NODE} before and after it.
   */
  const readsOn = (placement: Placement): ServiceReads<RolloutUnverifiable> => {
    placements.push(placement);
    const here = placement._tag === "Local" ? null : placement.serverId;
    const cut = () => placement._tag === "Server" && !remote.up;
    const visible = (row: Row | undefined): row is Row =>
      row !== undefined && (row.serverId ?? null) === here && !cut();
    const nodeListed = () =>
      placement._tag === "Server" &&
      remote.up &&
      remote.nodes.length === 1 &&
      remote.nodes[0] === placement.nodeId;
    return {
      rows: (applicationId) =>
        Effect.sync(() => {
          state.onRows?.();
          return [...(deployments.get(applicationId) ?? [])];
        }),
      queue: () => Effect.succeed([]),
      service: ({ applicationId }) =>
        Effect.sync(() => {
          if (cut()) return { _tag: "Unverifiable", reason: "absence-unproven" } as const;
          const row = rows.get(applicationId);
          const run = running.get(applicationId);
          return !visible(row) || run === undefined
            ? ({ _tag: "Absent" } as const)
            : ({ _tag: "Found", service: serviceOf(row, run) } as const);
        }),
      tasks: (appName) =>
        Effect.sync(() => {
          const row = appOf(appName);
          const run = visible(row) ? running.get(row.applicationId) : undefined;
          return run === undefined
            ? []
            : [{ taskId: run.task, desired: "running", state: "running", hasError: false } as Task];
        }),
      taskSpec: (taskId) =>
        Effect.sync(() => {
          const row = [...rows.values()].find(
            (item) => running.get(item.applicationId)?.task === taskId,
          );
          const run = visible(row) ? running.get(row.applicationId) : undefined;
          return run === undefined
            ? undefined
            : ({
                taskId,
                serviceId: run.serviceId,
                createdAt: run.createdAt,
                forceUpdate: run.forceUpdate,
                image: `${row!.appName}:latest`,
              } as TaskSpec);
        }),
      containers: (appName) =>
        state.refuseContainers
          ? Effect.fail(new RolloutUnverifiable({ operation: "docker.getContainersByAppLabel" }))
          : Effect.sync(() => {
              if (state.hiddenContainers > 0) {
                state.hiddenContainers -= 1;
                return [];
              }
              const row = appOf(appName);
              const run = visible(row) ? running.get(row.applicationId) : undefined;
              return run === undefined ? [] : [run.task];
            }),
      inspect: (containerId) =>
        Effect.sync(() => {
          for (const row of rows.values()) {
            const run = running.get(row.applicationId);
            if (visible(row) && run?.task === containerId) return containerOf(row, run);
          }
          return undefined;
        }),
      observe: (observed) =>
        placement._tag === "Local"
          ? observed
          : Effect.gen(function* () {
              state.beforeObserve?.();
              if (!nodeListed()) return undefined;
              state.duringObserve?.();
              const result = yield* observed;
              return nodeListed() ? result : undefined;
            }),
      upload: ({ applicationId, zip }) =>
        Effect.gen(function* () {
          const bundle = yield* bundleOf(zip).pipe(Effect.orDie);
          const at = yield* Clock.currentTimeMillis;
          uploads.push({ applicationId, bundle, archive: zip });
          log.push("upload");
          const outcome = state.next;
          state.next = "sent";
          if (outcome === "refused") {
            // Dokploy sets the drop source and empties the code folder before
            // it opens the archive, so a refused one leaves no code stored.
            const row = rows.get(applicationId)!;
            row.sourceType = "drop";
            row.dropBuildPath = "";
            stored.delete(applicationId);
            return yield* new ServiceUploadRefused({ applicationId, reason: "extraction failed" });
          }
          stored.set(applicationId, bundle);
          state.beforeJob?.(applicationId);
          const row = rows.get(applicationId)!;
          deploy(row, undefined, at, outcome === "build-fails" ? "error" : "done");
          return outcome === "unknown" ? ("unknown" as const) : ("sent" as const);
        }),
    };
  };

  /** The rollout reads of an application on the Dokploy host. */
  const reads = readsOn(LOCAL);
  placements.length = 0;

  /** Requests that changed something in Dokploy, uploads included, in order. */
  const writes = () => [...log];

  const reset = () => {
    rows.clear();
    domains.clear();
    deployments.clear();
    patches.clear();
    running.clear();
    stored.clear();
    uploads.length = 0;
    log.length = 0;
    asked.length = 0;
    placements.length = 0;
    Object.assign(remote, serverDaemon({ nodes: [NODE] }));
    http.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, {
      ids: 0,
      suffix: "k2m9xq",
      next: "sent",
      refuseContainers: false,
      hiddenContainers: 0,
      onRows: undefined,
      beforeJob: undefined,
      organizationId: "org-1",
      version: "v0.32.1",
      nodes: [{ Status: "Ready", Availability: "Active" }],
      server: {},
      duringObserve: undefined,
      beforeObserve: undefined,
    });
  };

  return {
    ...http,
    rows,
    domains,
    deployments,
    patches,
    running,
    stored,
    uploads,
    intercepts,
    state,
    reads,
    readsOn,
    placements,
    remote,
    asked,
    writes,
    reset,
    deploy,
  };
};

export type FakeService = ReturnType<typeof fakeService>;
