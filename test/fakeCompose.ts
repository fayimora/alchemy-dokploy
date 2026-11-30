import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { routeLabels } from "../src/internal/ComposeDeploy.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { lost, type Intercept } from "./fakePostgres.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps Compose rows, their domains, deployments
// and containers in memory and answers as Dokploy v0.31.4 does
// (`probes/fixtures/compose/`): a deploy parses the row's file and, like
// `docker compose up -d --remove-orphans`, recreates only the services
// whose config changed, giving each container the project, service and
// owner labels and the Traefik labels of the enabled domains. Every
// request is recorded.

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
  mounts: Array<{ Type: string; Source?: string; Destination: string }>;
  /** What the container was made from: its service node, the env and its routes. */
  config: unknown;
}

export interface DeploymentRecord {
  deploymentId: string;
  composeId: string;
  title: string;
  status: "running" | "done" | "error" | "cancelled";
}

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

export const fakeCompose = (routes: Record<string, Route> = {}) => {
  const rows = new Map<string, ComposeRow>();
  const domains = new Map<string, DomainRecord>();
  const deployments: Array<DeploymentRecord> = [];
  const containers = new Map<string, FakeContainer>();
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
    containers: 0,
    domainKeys: 500,
    suffix: "x1y2z3",
    /** Images whose pull fails: a deploy that needs one ends `error`. */
    missingImages: new Set<string>(),
    /** Whether a deploy leaves its containers exited with code 3 instead of running. */
    crash: false,
    /** Whether the server listings answer `[]`, as Dokploy does on any Docker error. */
    dockerFails: false,
  };

  const missing = (procedure: string) => refusal(procedure, 404, "Service not found");

  const projectOf = (row: ComposeRow) =>
    [...containers.values()].filter(
      (container) => container.labels["com.docker.compose.project"] === row.appName,
    );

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

  /** Run the row's file as `docker compose up -d --remove-orphans` would. */
  const up = (row: ComposeRow, title: string) => {
    const deployment: DeploymentRecord = {
      deploymentId: `dep${deployments.length + 1}`,
      composeId: row.composeId,
      title,
      status: "done",
    };
    deployments.unshift(deployment);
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
    for (const [service, node] of Object.entries(services)) {
      const own = enabled.filter((domain) => domain.serviceName === service);
      const config = structuredClone({ node, env: row.env, routes: own });
      const running = projectOf(row).filter((container) => container.service === service);
      if (running.length > 0 && running.every((item) => isDeepStrictEqual(item.config, config))) {
        continue;
      }
      for (const container of running) containers.delete(container.id);
      const declared: Record<string, string> = Array.isArray(node.labels)
        ? Object.fromEntries(
            node.labels.map((label: string) => {
              const equals = label.indexOf("=");
              return [label.slice(0, equals), label.slice(equals + 1)];
            }),
          )
        : { ...node.labels };
      const labels = Object.fromEntries(
        Object.entries(declared).map(([key, value]) => [key, String(value).replaceAll("$$", "$")]),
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
        mounts: (node.volumes ?? []).map((entry: string) => {
          const [source, destination] = entry.split(":");
          return source!.startsWith("/")
            ? { Type: "bind", Source: source, Destination: destination! }
            : { Type: "volume", Destination: destination! };
        }),
        labels: {
          ...labels,
          ...routeLabels(
            row.appName,
            own.map((domain) => ({
              service,
              uniqueConfigKey: domain.uniqueConfigKey,
              host: domain.host,
              path: domain.path ?? "/",
              port: domain.port ?? 80,
              https: domain.https,
              certificateType: domain.certificateType as "none" | "letsencrypt",
            })),
          ),
          "com.docker.compose.project": row.appName,
          "com.docker.compose.service": service,
          "com.docker.compose.oneoff": "False",
          "dokploy.application.id": row.composeId,
        },
        config,
      });
    }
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
    "compose.create": (body) => {
      const composeId = `cmp${++state.ids}`;
      const row = composeRow({
        composeId,
        appName: `${body.appName}-${state.suffix}`,
        name: body.name,
        environmentId: body.environmentId,
        sourceType: body.sourceType,
        composeType: body.composeType,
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
      up(row, body.title);
      return ok({ success: true, message: "Deployment queued", composeId: row.composeId });
    },
    "compose.delete": (body) => {
      const row = rows.get(body.composeId);
      if (row === undefined) return missing("compose.delete");
      rows.delete(body.composeId);
      for (const domain of domains.values()) {
        if (domain.composeId === body.composeId) domains.delete(domain.domainId);
      }
      for (const container of projectOf(row)) containers.delete(container.id);
      return ok(detail(row));
    },
    "deployment.allByCompose": (_body, url) => {
      const composeId = url.searchParams.get("composeId") ?? "";
      if (!rows.has(composeId)) return missing("deployment.allByCompose");
      return ok(
        deployments
          .filter((deployment) => deployment.composeId === composeId)
          .map((deployment) => ({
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
    "deployment.queueList": () => ok([]),
    "docker.getContainersByAppNameMatch": (_body, url) => {
      if (state.dockerFails) return ok([]);
      const appName = url.searchParams.get("appName") ?? "";
      if (appName === ".") return ok([DOKPLOY_CONTAINER, ...listing([...containers.values()])]);
      return ok(
        listing(
          [...containers.values()].filter(
            (container) => container.labels["com.docker.compose.project"] === appName,
          ),
        ),
      );
    },
    "docker.getConfig": (_body, url) => {
      const asked = url.searchParams.get("containerId") ?? "";
      const container = [...containers.values()].find((item) => item.id.startsWith(asked));
      if (container === undefined || state.dockerFails) return ok({});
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

  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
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
    for (const map of Object.values(dependents)) map.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, {
      nodes: 1,
      ids: 0,
      containers: 0,
      domainKeys: 500,
      suffix: "x1y2z3",
      missingImages: new Set<string>(),
      crash: false,
      dockerFails: false,
    });
  };
  /** The containers of a row's project. */
  const project = (row: { readonly appName: string }) =>
    [...containers.values()].filter(
      (container) => container.labels["com.docker.compose.project"] === row.appName,
    );
  return {
    ...fake,
    rows,
    domains,
    deployments,
    containers,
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
