import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps Compose rows, their domains, deployments
// and containers in memory and answers as Dokploy v0.31.4 does
// (`probes/fixtures/compose/`). With `state.queued`, a deploy is queued as
// a waiting job, then runs as an active job with a `running` row, then
// ends, one step at each read of the queue, as Q2 saw; each step costs the
// waiter a poll of a second, so other tests run a deploy at once. A deploy
// parses the row's file, fills in
// `${VAR}` from the row's env as `docker compose --env-file .env` does, and
// like `docker compose up -d --remove-orphans` recreates only the services
// whose resulting config changed, giving each container the project,
// service and owner labels and the Traefik labels the HTTPS probe saw for
// the enabled domains. Every request is recorded.
//
// A row with a `serverId` runs on that server, which a test adds with
// `addServer`: its deploys run there and its Docker reads answer from
// there, as Dokploy reads a server's Docker over SSH. A server that is
// `up: false` answers every Docker read as Dokploy answers one it cannot
// reach, empty, and `cluster.getNodes` with a 500; a deploy there ends
// `error`, and a delete removes the row and leaves the containers
// (`probes/fixtures/remote/main/compose.delete.ssh-cut.json`).

export const ENVIRONMENT_ID = "e1";
export const PROJECT_ID = "p1";

/** A Compose row as `compose.one` answers it, without its nested lists. */
export type ComposeRow = Record<string, any> & {
  composeId: string;
  appName: string;
  composeFile: string;
  env: string | null;
  description: string | null;
};

export interface DomainRecord {
  domainId: string;
  composeId: string;
  serviceName: string;
  host: string;
  path: string | null;
  port: number | null;
  https: boolean;
  certificateType: string;
  uniqueConfigKey: number;
  enabled: boolean;
}

/** A container as the fake runs it. */
export interface FakeContainer {
  id: string;
  name: string;
  service: string;
  status: string;
  exitCode: number;
  health: string | undefined;
  restartCount: number;
  labels: Record<string, string>;
  mounts: Array<{ Type: string; Source?: string; Name?: string; Destination: string }>;
  /** What the container was made from: its service node, the env and its routes. */
  config: unknown;
  /** The remote server it runs on, or `null` on the Dokploy server. */
  serverId: string | null;
}

/** A remote server: what `server.one` answers, and its Docker. */
export interface FakeServer {
  /** Whether Dokploy reaches it over SSH. */
  up: boolean;
  /** Its Swarm nodes by id; each is a ready, active manager. */
  nodes: Array<string>;
  serverStatus: string;
  serverType: string;
  sshKeyId: string | null;
  /** Whether its Docker lists the `dokploy-traefik` container Dokploy's setup starts. */
  traefik: boolean;
}

export interface DeploymentRecord {
  deploymentId: string;
  composeId: string;
  title: string;
  status: "running" | "done" | "error" | "cancelled";
}

/** A deploy job in the queue: `waiting`, then `active` with its `running` row. */
export interface QueuedJob {
  id: string;
  composeId: string;
  title: string;
  description: string;
  state: "waiting" | "active";
  deployment?: DeploymentRecord;
}

/** A domain as Dokploy writes it into the file at deploy. */
export interface ProbedRoute {
  readonly uniqueConfigKey: number;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly https: boolean;
  readonly certificateType: string;
}

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../probes/fixtures/compose/${name}.json`, import.meta.url), "utf8"),
  ).sample;

// The HTTPS probe's web container ran two domains: an HTTP one on `/` and
// an HTTPS one with a path, the one `domain.create.https` made.
const PROBED = fixture("https/docker.getConfig.https").Config.Labels as Record<string, string>;
const PROBED_APP = PROBED["com.docker.compose.project"]!;
const PROBED_SECURE = fixture("https/domain.create.https") as ProbedRoute;
const PROBED_PLAIN_KEY = 619;

/** The labels of one probed router, `<app>-<key>-<entrypoint>`, with the router named. */
const probedRouter = (key: number, entrypoint: string) => {
  const router = `${PROBED_APP}-${key}-${entrypoint}`;
  return {
    router,
    labels: Object.entries(PROBED).filter(([label]) => label.includes(`.${router}.`)),
  };
};

/**
 * The Traefik labels Dokploy writes on a service for its domains, made from
 * the HTTPS probe's labels: each domain's routers take the probed labels of
 * the domain like it, with the router name, host, path and port put in.
 */
export const probedLabels = (
  appName: string,
  routes: ReadonlyArray<ProbedRoute>,
): Record<string, string> => {
  if (routes.length === 0) return {};
  const labels: Record<string, string> = {
    "traefik.enable": PROBED["traefik.enable"]!,
    "traefik.docker.network": PROBED["traefik.docker.network"]!,
  };
  const plainRule = probedRouter(PROBED_PLAIN_KEY, "web").labels.find(([label]) =>
    label.endsWith(".rule"),
  )![1];
  const pathRule = probedRouter(PROBED_SECURE.uniqueConfigKey, "web").labels.find(([label]) =>
    label.endsWith(".rule"),
  )![1];
  for (const route of routes) {
    // Let's Encrypt was not probed: it would ask for a certificate for a `.invalid` host.
    if (route.certificateType !== "none") throw new Error("Only certificateType none was probed.");
    const probed = route.https
      ? [
          probedRouter(PROBED_SECURE.uniqueConfigKey, "web"),
          probedRouter(PROBED_SECURE.uniqueConfigKey, "websecure"),
        ]
      : [probedRouter(PROBED_PLAIN_KEY, "web")];
    const rule =
      route.path === "/"
        ? plainRule.replace(/Host\(`[^`]*`\)/, `Host(\`${route.host}\`)`)
        : pathRule
            .replace(PROBED_SECURE.host, route.host)
            .replace(`PathPrefix(\`${PROBED_SECURE.path}\`)`, `PathPrefix(\`${route.path}\`)`);
    for (const { router, labels: probedLabels } of probed) {
      const named = router.replace(
        /-\d+-(web|websecure)$/,
        (_, entrypoint) => `-${route.uniqueConfigKey}-${entrypoint}`,
      );
      const ours = named.replace(PROBED_APP, appName);
      for (const [label, value] of probedLabels) {
        const key = label.replace(router, ours);
        labels[key] = label.endsWith(".rule")
          ? rule
          : label.endsWith(".loadbalancer.server.port")
            ? String(route.port)
            : value.replace(router, ours);
      }
    }
  }
  return labels;
};

/** The variables of an env text as `dotenv` reads the lines the provider writes. */
const envVariables = (env: string | null): Record<string, string> =>
  Object.fromEntries(
    (env ?? "").split("\n").flatMap((line) => {
      const equals = line.indexOf("=");
      if (equals < 1) return [];
      const value = line.slice(equals + 1);
      const quoted = /^(['"]).*\1$/.test(value);
      return [[line.slice(0, equals), quoted ? value.slice(1, -1) : value]];
    }),
  );

/** A value of the file with `$$`, `$VAR`, `${VAR}` and `${VAR:-default}` filled in, as Compose does. */
const interpolate = (value: unknown, variables: Record<string, string>): unknown => {
  if (typeof value === "string") {
    return value.replace(
      /\$\$|\$\{(\w+)(?::?-([^}]*))?\}|\$(\w+)/g,
      (match, braced?: string, fallback?: string, bare?: string) =>
        match === "$$" ? "$" : (variables[braced ?? bare ?? ""] ?? fallback ?? ""),
    );
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, variables));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolate(item, variables)]),
    );
  }
  return value;
};

/** A row as `compose.create` makes it; `change` overrides any column. */
export const composeRow = (
  change: Partial<ComposeRow> & { composeId: string; appName: string },
): ComposeRow => ({
  name: change.appName,
  description: null,
  environmentId: ENVIRONMENT_ID,
  serverId: null,
  sourceType: "raw",
  composeType: "docker-compose",
  composeFile: "",
  env: null,
  createEnvFile: true,
  composePath: "./docker-compose.yml",
  command: "",
  autoDeploy: true,
  triggerTags: null,
  randomize: false,
  isolatedDeployment: false,
  serviceNetworks: [],
  mounts: [],
  backups: [],
  ...change,
});

const TIME = "2026-11-30T09:00:00.000Z";

/** Dokploy's own container, which the listing of every container holds. */
const DOKPLOY_CONTAINER = {
  containerId: "d0d0d0d0d0d0",
  name: "dokploy.1.abcdefghijklmnopqrstuvwxy",
  state: "running",
};

/** The Traefik container Dokploy's setup starts on a remote server. */
const TRAEFIK_CONTAINER = {
  containerId: "7a7a7a7a7a7a",
  name: "dokploy-traefik",
  state: "running",
};

const EMPTY: Reply = { status: 200, body: "", contentType: "application/json" };

export const fakeCompose = (routes: Record<string, Route> = {}) => {
  const rows = new Map<string, ComposeRow>();
  const domains = new Map<string, DomainRecord>();
  const deployments: Array<DeploymentRecord> = [];
  const containers = new Map<string, FakeContainer>();
  const servers = new Map<string, FakeServer>();
  /** Deploy jobs not yet ended, oldest first. */
  const queue: Array<QueuedJob> = [];
  const intercepts: Record<string, Intercept> = {};
  /** Dependents by Compose id, as the lists answer them. */
  const dependents = {
    schedules: new Map<string, Array<string>>(),
    volumeBackups: new Map<string, Array<string>>(),
    patches: new Map<string, Array<string>>(),
  };
  const state = {
    nodes: 1 as number | undefined,
    ids: 0,
    jobs: 0,
    containers: 0,
    domainKeys: 500,
    suffix: "x1y2z3",
    /** Images whose pull fails: a deploy that needs one ends `error`. */
    missingImages: new Set<string>(),
    /** Whether a deploy leaves its containers exited with code 3 instead of running. */
    crash: false,
    /** Whether the server listings answer `[]`, as Dokploy does on any Docker error. */
    dockerFails: false,
    /** Whether a deploy waits in the queue and runs before it ends, rather than ending at once. */
    queued: false,
  };
  /** The job and row states the queue and row reads answered, in order. */
  const answered: Array<string> = [];

  const missing = (procedure: string) => refusal(procedure, 404, "Service not found");

  const projectOf = (row: ComposeRow) =>
    [...containers.values()].filter(
      (container) =>
        container.labels["com.docker.compose.project"] === row.appName &&
        container.serverId === (row.serverId ?? null),
    );

  /** Whether Dokploy reaches the Docker that `serverId` names: the host's for `null`. */
  const reachable = (serverId: string | null) =>
    serverId === null || servers.get(serverId)?.up === true;

  const detail = (row: ComposeRow) => ({
    ...structuredClone(row),
    environment: {
      environmentId: row.environmentId,
      projectId: PROJECT_ID,
      project: { projectId: PROJECT_ID, organizationId: "org-1" },
    },
    domains: [...domains.values()]
      .filter((domain) => domain.composeId === row.composeId)
      .map((domain) => ({ domainId: domain.domainId })),
    backups: row.backups.map((backupId: string) => ({ backupId })),
  });

  /** Run the row's file as `docker compose up -d --remove-orphans` would, ending `deployment`. */
  const run = (row: ComposeRow, deployment: DeploymentRecord) => {
    deployment.status = "done";
    if (!reachable(row.serverId ?? null)) {
      deployment.status = "error";
      return;
    }
    let file: any;
    try {
      file = parse(row.composeFile);
    } catch {
      deployment.status = "error";
      return;
    }
    const services: Record<string, any> = file?.services ?? {};
    if (Object.values(services).some((service) => state.missingImages.has(service.image))) {
      deployment.status = "error";
      return;
    }
    const enabled = [...domains.values()].filter(
      (domain) => domain.composeId === row.composeId && domain.enabled,
    );
    for (const container of projectOf(row)) {
      if (services[container.service] === undefined) containers.delete(container.id);
    }
    const variables = envVariables(row.env);
    for (const [service, declared] of Object.entries(services)) {
      const node = interpolate(declared, variables) as Record<string, any>;
      const traefik = probedLabels(
        row.appName,
        enabled
          .filter((domain) => domain.serviceName === service)
          .map((domain) => ({
            uniqueConfigKey: domain.uniqueConfigKey,
            host: domain.host,
            path: domain.path ?? "/",
            port: domain.port ?? 80,
            https: domain.https,
            certificateType: domain.certificateType,
          })),
      );
      // Compose hashes the service as it resolved, Dokploy's labels included;
      // the `.env` itself is no part of it.
      const config = structuredClone({ node, traefik });
      const running = projectOf(row).filter((container) => container.service === service);
      if (running.length > 0 && running.every((item) => isDeepStrictEqual(item.config, config))) {
        continue;
      }
      for (const container of running) containers.delete(container.id);
      const labels: Record<string, string> = Array.isArray(node.labels)
        ? Object.fromEntries(
            node.labels.map((label: string) => {
              const equals = label.indexOf("=");
              return [label.slice(0, equals), label.slice(equals + 1)];
            }),
          )
        : Object.fromEntries(
            Object.entries(node.labels ?? {}).map(([key, value]) => [key, String(value)]),
          );
      const id = `c${String(++state.containers).padStart(11, "0")}${"f".repeat(52)}`;
      containers.set(id, {
        id,
        name: `${row.appName}-${service}-1`,
        service,
        status: state.crash ? "exited" : "running",
        exitCode: state.crash ? 3 : 0,
        health: node.healthcheck === undefined ? undefined : "healthy",
        restartCount: 0,
        mounts: (node.volumes ?? []).map((entry: any) => {
          const [source, destination] =
            typeof entry === "string" ? entry.split(":") : [entry.source, entry.target];
          if (source!.startsWith("/")) {
            return { Type: "bind", Source: source, Destination: destination! };
          }
          // Compose names a named volume `<project>_<key>`, or as the file says.
          const declared = file?.volumes?.[source!];
          const name = declared?.external
            ? (declared.name ?? source)
            : (declared?.name ?? `${row.appName}_${source}`);
          return { Type: "volume", Name: name, Destination: destination! };
        }),
        labels: {
          ...labels,
          ...traefik,
          "com.docker.compose.project": row.appName,
          "com.docker.compose.service": service,
          "com.docker.compose.oneoff": "False",
          "dokploy.application.id": row.composeId,
        },
        config,
        serverId: row.serverId ?? null,
      });
    }
  };

  const record = (row: ComposeRow, title: string, status: DeploymentRecord["status"]) => {
    const deployment: DeploymentRecord = {
      deploymentId: `dep${deployments.length + 1}`,
      composeId: row.composeId,
      title,
      status,
    };
    deployments.unshift(deployment);
    return deployment;
  };

  /** Deploy the row at once, outside the queue. */
  const up = (row: ComposeRow, title: string) => run(row, record(row, title, "running"));

  /** Move the oldest job one step: `waiting` to `active` with a `running` row, then to its end. */
  const advance = () => {
    const job = queue[0];
    if (job === undefined) return;
    const row = rows.get(job.composeId);
    if (job.state === "waiting") {
      job.state = "active";
      if (row !== undefined) job.deployment = record(row, job.title, "running");
      return;
    }
    queue.shift();
    if (row !== undefined && job.deployment !== undefined) run(row, job.deployment);
    else if (job.deployment !== undefined) job.deployment.status = "error";
  };

  const entries = () =>
    [...rows.values()]
      .filter((row) => row.environmentId === ENVIRONMENT_ID)
      .map((row) => ({
        composeId: row.composeId,
        appName: row.appName,
        name: row.name,
        description: row.description,
      }));

  const listing = (list: ReadonlyArray<FakeContainer>) =>
    list.map((container) => ({
      containerId: container.id.slice(0, 12),
      name: container.name,
      state: container.status,
    }));

  const idsOf = (map: Map<string, Array<string>>, key: string) => (_body: unknown, url: URL) =>
    ok((map.get(url.searchParams.get("id") ?? "") ?? []).map((id) => ({ [key]: id })));

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "settings.getDokployVersion": () => ok("v0.32.1"),
    "registry.all": () => ok([]),
    "compose.create": (body) => {
      const composeId = `cmp${++state.ids}`;
      const row = composeRow({
        composeId,
        appName: `${body.appName}-${state.suffix}`,
        name: body.name,
        environmentId: body.environmentId,
        sourceType: body.sourceType,
        composeType: body.composeType,
        serverId: body.serverId ?? null,
      });
      rows.set(composeId, row);
      return ok(detail(row));
    },
    "compose.one": (_body, url) => {
      const row = rows.get(url.searchParams.get("composeId") ?? "");
      return row === undefined ? missing("compose.one") : ok(detail(row));
    },
    "compose.update": (body) => {
      const { composeId, ...fields } = body;
      const row = rows.get(composeId);
      if (row === undefined) return missing("compose.update");
      Object.assign(row, fields);
      return ok(detail(row));
    },
    "compose.saveEnvironment": (body) => {
      const row = rows.get(body.composeId);
      if (row === undefined) return missing("compose.saveEnvironment");
      row.env = body.env;
      row.createEnvFile = body.createEnvFile;
      return ok(true);
    },
    "compose.deploy": (body) => {
      const row = rows.get(body.composeId);
      if (row === undefined) return missing("compose.deploy");
      if (!state.queued) {
        up(row, body.title);
        return ok({ success: true, message: "Deployment queued", composeId: row.composeId });
      }
      queue.push({
        id: `job-${++state.jobs}`,
        composeId: row.composeId,
        title: body.title,
        description: body.description,
        state: "waiting",
      });
      return ok({ success: true, message: "Deployment queued", composeId: row.composeId });
    },
    "compose.delete": (body) => {
      const row = rows.get(body.composeId);
      if (row === undefined) return missing("compose.delete");
      rows.delete(body.composeId);
      for (const domain of domains.values()) {
        if (domain.composeId === body.composeId) domains.delete(domain.domainId);
      }
      // Dokploy deletes the row first and hides a failed take-down.
      if (reachable(row.serverId ?? null)) {
        for (const container of projectOf(row)) containers.delete(container.id);
      }
      return ok(detail(row));
    },
    "deployment.allByCompose": (_body, url) => {
      const composeId = url.searchParams.get("composeId") ?? "";
      if (!rows.has(composeId)) return missing("deployment.allByCompose");
      const listed = deployments.filter((deployment) => deployment.composeId === composeId);
      answered.push(...listed.slice(0, 1).map((deployment) => `row ${deployment.status}`));
      return ok(
        listed.map((deployment) => ({
          deploymentId: deployment.deploymentId,
          title: deployment.title,
          status: deployment.status,
          createdAt: TIME,
          startedAt: TIME,
          finishedAt: deployment.status === "running" ? null : TIME,
          errorMessage: deployment.status === "error" ? "An error have occurred" : null,
        })),
      );
    },
    "deployment.queueList": () => {
      const answer = queue.map((job) => ({
        id: job.id,
        name: "deployments",
        state: job.state,
        data: {
          composeId: job.composeId,
          applicationType: "compose",
          type: "deploy",
          titleLog: job.title,
          descriptionLog: job.description,
          server: false,
        },
      }));
      answered.push(...answer.map((job) => `job ${job.state}`));
      advance();
      return ok(answer);
    },
    "docker.getContainersByAppNameMatch": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      if (serverId !== null && !servers.has(serverId)) {
        return refusal("docker.getContainersByAppNameMatch", 404, "Server not found");
      }
      if (state.dockerFails || !reachable(serverId)) return ok([]);
      const here = [...containers.values()].filter((container) => container.serverId === serverId);
      const appName = url.searchParams.get("appName") ?? "";
      if (appName === ".") {
        const own =
          serverId === null
            ? [DOKPLOY_CONTAINER]
            : servers.get(serverId)!.traefik
              ? [TRAEFIK_CONTAINER]
              : [];
        return ok([...own, ...listing(here)]);
      }
      return ok(
        listing(
          here.filter((container) => container.labels["com.docker.compose.project"] === appName),
        ),
      );
    },
    "docker.getConfig": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      if (serverId !== null && !servers.has(serverId)) {
        return refusal("docker.getConfig", 404, "Server not found");
      }
      const asked = url.searchParams.get("containerId") ?? "";
      const container = [...containers.values()].find(
        (item) => item.id.startsWith(asked) && item.serverId === serverId,
      );
      if (!reachable(serverId)) return EMPTY;
      if (state.dockerFails) return ok({});
      // Dokploy's own containers, which every listing of the whole server holds.
      const own = serverId === null ? DOKPLOY_CONTAINER : TRAEFIK_CONTAINER;
      if (
        container === undefined &&
        own.containerId.startsWith(asked) &&
        (serverId === null || servers.get(serverId)!.traefik)
      ) {
        return ok({
          Id: own.containerId.padEnd(64, "0"),
          Created: TIME,
          State: { Status: "running", ExitCode: 0 },
          RestartCount: 0,
          Mounts: [],
          Config: { Labels: {} },
        });
      }
      if (container === undefined) return ok({});
      return ok({
        Id: container.id,
        Created: TIME,
        State: {
          Status: container.status,
          ExitCode: container.exitCode,
          ...(container.health === undefined ? {} : { Health: { Status: container.health } }),
        },
        RestartCount: container.restartCount,
        Mounts: container.mounts,
        Config: { Labels: container.labels, Env: ["CANARY=hidden"] },
      });
    },
    "domain.create": (body) => {
      if (!rows.has(body.composeId)) return refusal("domain.create", 400, "Service not found");
      const domain: DomainRecord = {
        domainId: `dom${++state.ids}`,
        composeId: body.composeId,
        serviceName: body.serviceName,
        host: body.host,
        path: body.path,
        port: body.port,
        https: body.https,
        certificateType: body.certificateType,
        uniqueConfigKey: ++state.domainKeys,
        enabled: true,
      };
      domains.set(domain.domainId, domain);
      return ok({ ...domain, domainType: "compose", applicationId: null });
    },
    "domain.byComposeId": (_body, url) => {
      const composeId = url.searchParams.get("composeId") ?? "";
      if (!rows.has(composeId)) return missing("domain.byComposeId");
      return ok([...domains.values()].filter((domain) => domain.composeId === composeId));
    },
    "domain.update": (body) => {
      const domain = domains.get(body.domainId);
      if (domain === undefined) return refusal("domain.update", 404, "Domain not found");
      const { domainId: _, ...fields } = body;
      Object.assign(domain, fields);
      return ok({ ...domain, domainType: "compose", applicationId: null });
    },
    "domain.delete": (body) => {
      const domain = domains.get(body.domainId);
      if (domain === undefined) return refusal("domain.delete", 404, "Domain not found");
      domains.delete(body.domainId);
      return ok({ ...domain, domainType: "compose", applicationId: null });
    },
    "schedule.list": idsOf(dependents.schedules, "scheduleId"),
    "volumeBackups.list": idsOf(dependents.volumeBackups, "volumeBackupId"),
    "patch.byEntityId": idsOf(dependents.patches, "patchId"),
    "server.one": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      const server = servers.get(serverId);
      if (server === undefined) return refusal("server.one", 404, "Server not found");
      return ok({
        serverId,
        name: `alchemy-test-${serverId}`,
        description: null,
        ipAddress: "192.0.2.10",
        port: 22,
        username: "root",
        sshKeyId: server.sshKeyId,
        serverType: server.serverType,
        serverStatus: server.serverStatus,
        enableDockerCleanup: false,
        command: "",
      });
    },
    "cluster.getNodes": (_body, url) => {
      const server = servers.get(url.searchParams.get("serverId") ?? "");
      if (server === undefined) return refusal("cluster.getNodes", 404, "Server not found");
      if (!server.up) {
        return {
          status: 500,
          body: { message: "Timed out while waiting for handshake", code: "INTERNAL_SERVER_ERROR" },
        };
      }
      return ok(
        server.nodes.map((ID) => ({
          ID,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        })),
      );
    },
    "swarm.getNodes": () =>
      ok(
        state.nodes === undefined
          ? {}
          : Array.from({ length: state.nodes }, (_, index) => ({
              ID: `node${index}`,
              Status: "Ready",
              Availability: "Active",
            })),
      ),
    "environment.one": (_body, url) =>
      url.searchParams.get("environmentId") === ENVIRONMENT_ID
        ? ok({
            environmentId: ENVIRONMENT_ID,
            name: "production",
            description: null,
            projectId: PROJECT_ID,
            isDefault: true,
            env: "",
          })
        : refusal("environment.one", 404, "Environment not found"),
    "project.one": () =>
      ok({ environments: [{ environmentId: ENVIRONMENT_ID, compose: entries() }] }),
    "project.all": () =>
      ok([
        {
          projectId: PROJECT_ID,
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
              compose: entries(),
            },
          ],
        },
      ]),
  };

  /** Every Docker and node read, with the server it asked, `null` for the Dokploy server. */
  const asked: Array<{ readonly procedure: string; readonly serverId: string | null }> = [];
  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        if (/^(docker|cluster|swarm)\./.test(procedure)) {
          asked.push({ procedure, serverId: url.searchParams.get("serverId") });
        }
        const intercept = intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );
  const fake = recordingDokploy({ ...wired, ...routes });
  /** Every request that changes something in Dokploy, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) =>
        /^(compose\.(create|update|saveEnvironment|deploy|delete)|domain\.(create|update|delete))$/.test(
          call.procedure,
        ),
      )
      .map((call) => call.procedure);
  /** Forget every row, container, request and intercept, as a fresh instance. */
  const reset = () => {
    rows.clear();
    domains.clear();
    deployments.length = 0;
    containers.clear();
    servers.clear();
    asked.length = 0;
    queue.length = 0;
    answered.length = 0;
    for (const map of Object.values(dependents)) map.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, {
      nodes: 1,
      ids: 0,
      jobs: 0,
      containers: 0,
      domainKeys: 500,
      suffix: "x1y2z3",
      missingImages: new Set<string>(),
      crash: false,
      dockerFails: false,
      queued: false,
    });
  };
  /** The containers of a row's project. */
  const project = (row: { readonly appName: string }) =>
    [...containers.values()].filter(
      (container) => container.labels["com.docker.compose.project"] === row.appName,
    );
  /** Add a reachable deploy server with one Swarm node, `change` applied. */
  const addServer = (serverId: string, change: Partial<FakeServer> = {}) => {
    const server: FakeServer = {
      up: true,
      nodes: ["node-remote"],
      serverStatus: "active",
      serverType: "deploy",
      sshKeyId: "k1",
      traefik: true,
      ...change,
    };
    servers.set(serverId, server);
    return server;
  };
  return {
    ...fake,
    rows,
    domains,
    deployments,
    containers,
    servers,
    addServer,
    asked,
    queue,
    answered,
    dependents,
    intercepts,
    state,
    writes,
    reset,
    project,
    up,
  };
};

export type FakeCompose = ReturnType<typeof fakeCompose>;
