import { readFileSync } from "node:fs";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { EMPTY, intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { fakeSshKey } from "./fakeSshKey.ts";
import { ok } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps servers, and the SSH keys they use, in
// memory, and answers as Dokploy v0.31.4 does (`probes/fixtures/deps-a/server/`,
// `routers/server.ts`, `routers/cluster.ts`, `routers/docker.ts`,
// `setup/server-validate.ts`, `setup/server-setup.ts`). What
// `server.validate`, `cluster.getNodes`, the container listing and
// `server.setup` answer comes from the host at the row's address, which a
// test sets up. A test can hide a row from the API key, as
// Dokploy hides a server a member was not given. Every answer that holds a
// server row carries {@link SERVER_CANARY} as its metrics token, and the
// setup command the row holds, empty unless a test saves one. Every request
// is recorded.

export const SERVER_CANARY = "alchemy-test-server-canary-5e21";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../probes/fixtures/deps-a/server/${name}.json`, import.meta.url), "utf8"),
  ).sample;

const ROW = fixture("server.create");
const METRICS = fixture("server.all")[0].metricsConfig;

/** A server as Dokploy stores it. */
export type ServerRecord = Record<string, any> & {
  serverId: string;
  name: string;
  description: string | null;
  ipAddress: string;
  port: number;
  username: string;
  sshKeyId: string | null;
  serverType: string;
  serverStatus: string;
  enableDockerCleanup: boolean;
  organizationId: string;
};

/** A Swarm node as Docker lists it. */
export interface NodeRecord {
  ID: string;
  Spec: { Role: string; Availability: string };
  Status: { State: string };
}

/** A container as `docker ps -a` lists it. */
export interface ContainerRecord {
  name: string;
  state: string;
}

/** The machine at an address, as Dokploy finds it over SSH. */
export interface HostRecord {
  /** How SSH ends: it works, it cannot connect, or the key is refused. */
  ssh: "ok" | "connection" | "authentication";
  docker: boolean;
  swarm: boolean;
  network: boolean;
  directory: boolean;
  /** Whether a container or service named `dokploy-traefik` names an image, running or not. */
  traefik: boolean;
  nodes: Array<NodeRecord>;
  containers: Array<ContainerRecord>;
  /**
   * What Dokploy's install script does: `works` leaves a set-up host,
   * `stops` changes nothing, as for a user without passwordless sudo, and
   * the setup row still ends `done`. Default `works`.
   */
  install?: "works" | "stops";
}

/** A row on a server that its removal refuses or deletes with it. */
export interface HoldingRecord {
  /** A workload type as `server.getServices` names it, or `certificate`, `network`, `sandbox`, `schedule`. */
  kind: string;
  id: string;
  name: string;
}

/** A server's setup row, as `deployment.allByServer` lists it. */
export interface SetupRow {
  deploymentId: string;
  status: "running" | "done" | "error";
}

const ROW_KINDS = new Set(["certificate", "network", "sandbox", "schedule"]);

/** Traefik's container, as Dokploy's setup starts it. */
export const traefik = (state = "running"): ContainerRecord => ({ name: "dokploy-traefik", state });

/** A node as a set-up host's Swarm has one. */
export const node = (ID: string, change: Partial<NodeRecord> = {}): NodeRecord => ({
  ID,
  Spec: { Role: "manager", Availability: "active" },
  Status: { State: "ready" },
  ...change,
});

/** A host Dokploy's setup has run on, with one Swarm node. */
export const readyHost = (nodeId = "node-1"): HostRecord => ({
  ssh: "ok",
  docker: true,
  swarm: true,
  network: true,
  directory: true,
  traefik: true,
  nodes: [node(nodeId)],
  containers: [traefik()],
});

/** A bare host: SSH works, and nothing else is installed. */
export const bareHost = (): HostRecord => ({
  ssh: "ok",
  docker: false,
  swarm: false,
  network: false,
  directory: false,
  traefik: false,
  nodes: [],
  containers: [],
});

// `apiCreateServer` and `apiUpdateServer` in `db/schema/server.ts`: every
// field required, `sshKeyId` nullable, `enableDockerCleanup` defaulting to true.
const REQUIRED = { name: "string", description: "string", ipAddress: "string", username: "string" };

const invalidRegistration = (body: any) =>
  Object.entries(REQUIRED).some(([field, type]) => typeof body?.[field] !== type) ||
  body.name === "" ||
  typeof body.port !== "number" ||
  !(typeof body.sshKeyId === "string" || body.sshKeyId === null) ||
  !["deploy", "build"].includes(body.serverType) ||
  !["boolean", "undefined"].includes(typeof body.enableDockerCleanup);

/** A nightly cleanup job, as the scheduler holds it apart from the row's flag. */
export interface CleanupJob {
  readonly serverId: string;
  active: boolean;
}

export const fakeServer = () => {
  const servers = new Map<string, ServerRecord>();
  // Self-hosted Dokploy schedules the cleanup with `node-schedule` under the
  // server's id, and cancels the job that name holds
  // (`utils/docker-cleanup.ts`). Scheduling again under a name that holds a
  // job replaces the name's job without cancelling it, so the first job
  // keeps running and no cancel reaches it.
  const jobs: Array<CleanupJob> = [];
  const named = new Map<string, CleanupJob>();
  const scheduler = { down: false };
  const scheduleCleanup = (serverId: string) => {
    const job: CleanupJob = { serverId, active: true };
    jobs.push(job);
    named.set(serverId, job);
  };
  const cancelCleanup = (serverId: string) => {
    const job = named.get(serverId);
    if (job !== undefined) job.active = false;
    named.delete(serverId);
  };
  const hosts = new Map<string, HostRecord>();
  /** The servers `server.all` leaves out and `server.one` refuses, as for a member not given them. */
  const hidden = new Set<string>();
  /** The rows on each server, by its id, besides the applications of the references fake. */
  const holdings = new Map<string, Array<HoldingRecord>>();
  /** The setup rows of each server, by its id, newest first. */
  const setupRows = new Map<string, Array<SetupRow>>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0 };

  /** The row as an answer holds it, with the secrets Dokploy sends. */
  const answer = (row: ServerRecord) => ({
    ...row,
    command: row.command ?? "",
    metricsConfig: { ...METRICS, server: { ...METRICS.server, token: SERVER_CANARY } },
  });

  const one = (serverId: string | null) => (serverId === null ? undefined : servers.get(serverId));

  const visible = (row: ServerRecord) =>
    row.organizationId === "org-1" && !hidden.has(row.serverId);

  const hostOf = (row: ServerRecord) => hosts.get(row.ipAddress) ?? bareHost();

  const held = (serverId: string, kind: (kind: string) => boolean) =>
    (holdings.get(serverId) ?? []).filter((row) => kind(row.kind));

  /** The workload rows on the server, as `server.getServices` lists them. */
  const workloads = (serverId: string) => [
    ...[...fake.applications.entries()]
      .filter(([, app]) => app.serverId === serverId)
      .map(([id]) => ({ id, type: "application", name: id })),
    ...held(serverId, (kind) => !ROW_KINDS.has(kind)).map(({ kind, id, name }) => ({
      id,
      type: kind,
      name,
    })),
  ];

  const unauthorized = (procedure: string): Reply => ({
    status: 401,
    body: {
      message: "You are not authorized to access this server",
      code: "UNAUTHORIZED",
      data: { code: "UNAUTHORIZED", httpStatus: 401, path: procedure },
    },
  });

  const setupRow = (row: SetupRow) => ({
    deploymentId: row.deploymentId,
    title: "Setup Server",
    description: "Setup Server",
    status: row.status,
    logPath: "/etc/dokploy/logs/server/setup.log",
    createdAt: "2026-12-05T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    errorMessage: null,
  });

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "server.create": (body) => {
      if (invalidRegistration(body))
        return refusal("server.create", 400, "Input validation failed");
      if (body.sshKeyId !== null && !fake.keys.has(body.sshKeyId)) {
        return refusal("server.create", 404, "SSH Key not found");
      }
      const serverId = `server${++state.ids}`;
      const row: ServerRecord = {
        ...ROW,
        serverId,
        name: body.name,
        description: body.description,
        ipAddress: body.ipAddress,
        port: body.port,
        username: body.username,
        sshKeyId: body.sshKeyId,
        serverType: body.serverType,
        serverStatus: "active",
        enableDockerCleanup: body.enableDockerCleanup ?? true,
        organizationId: "org-1",
      };
      servers.set(serverId, row);
      if (row.enableDockerCleanup) scheduleCleanup(serverId);
      return ok(answer(row));
    },
    "server.all": () =>
      ok(
        [...servers.values()]
          .filter(visible)
          .reverse()
          .map((row) => ({ ...answer(row), totalSum: 0 })),
      ),
    "server.one": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("server.one", 404, "Server not found");
      if (!visible(row)) {
        const data = { code: "UNAUTHORIZED", httpStatus: 401, path: "server.one" };
        const message = "You are not authorized to access this server";
        return { status: 401, body: { message, code: "UNAUTHORIZED", data } };
      }
      return ok({ ...answer(row), sshKey: null, deployments: [] });
    },
    "server.update": (body) => {
      const row = one(body?.serverId ?? null);
      if (row === undefined) return refusal("server.update", 404, "Server not found");
      if (row.serverStatus === "inactive")
        return refusal("server.update", 404, "Server is inactive");
      if (invalidRegistration(body))
        return refusal("server.update", 400, "Input validation failed");
      const { serverId: _, command: __, ...fields } = body;
      Object.assign(row, fields, { enableDockerCleanup: body.enableDockerCleanup ?? true });
      // The row is written first; a scheduler that fails then fails the request.
      if (scheduler.down) {
        return { status: 500, body: { message: "scheduler down", code: "INTERNAL_SERVER_ERROR" } };
      }
      if (row.enableDockerCleanup) scheduleCleanup(row.serverId);
      else cancelCleanup(row.serverId);
      return ok(answer(row));
    },
    "server.remove": (body) => {
      const row = one(body?.serverId ?? null);
      if (row === undefined) return refusal("server.remove", 404, "Server not found");
      if (workloads(row.serverId).length > 0) {
        return refusal(
          "server.remove",
          400,
          "Server has active services, please delete them first",
        );
      }
      servers.delete(row.serverId);
      holdings.delete(row.serverId);
      setupRows.delete(row.serverId);
      return ok({ ...answer(row), deployments: [], vectorAgentRemovalWarning: undefined });
    },
    "server.validate": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("server.validate", 400, "Server not found");
      if (row.sshKeyId === null) return refusal("server.validate", 400, "No SSH Key found");
      const host = hostOf(row);
      if (host.ssh === "connection") {
        return refusal(
          "server.validate",
          400,
          `SSH connection error: getaddrinfo ENOTFOUND ${row.ipAddress}`,
        );
      }
      if (host.ssh === "authentication") {
        return refusal(
          "server.validate",
          400,
          "Authentication failed: Invalid SSH private key. ❌ Error: All configured authentication methods failed client-authentication",
        );
      }
      const version = (enabled: boolean, value: string) =>
        enabled ? { version: value, enabled } : { version: "0.0.0", enabled };
      return ok({
        docker: version(host.docker, "28.5.0"),
        rclone: version(host.directory, "1.68.2"),
        nixpacks: version(false, ""),
        buildpacks: version(false, ""),
        railpack: version(false, ""),
        traefik: version(host.traefik, "3.6.7"),
        isDokployNetworkInstalled: host.network,
        isSwarmInstalled: host.swarm,
        isMainDirectoryInstalled: host.directory,
        privilegeMode: "root",
        dockerGroupMember: false,
      });
    },
    // The install script over SSH. The request stays open until it ends,
    // and answers 200 with no body whatever it did.
    "server.setup": (body) => {
      const row = one(body?.serverId ?? null);
      if (row === undefined) return refusal("server.setup", 404, "Server not found");
      const host = hostOf(row);
      const ran = row.sshKeyId !== null && host.ssh === "ok";
      if (ran && host.install !== "stops") {
        hosts.set(row.ipAddress, {
          ...host,
          docker: true,
          swarm: true,
          network: true,
          directory: true,
          traefik: true,
          nodes: host.nodes.length === 0 ? [node("node-1")] : host.nodes,
          containers: host.containers.some((item) => item.name === "dokploy-traefik")
            ? host.containers
            : [...host.containers, traefik()],
        });
      }
      const rows = setupRows.get(row.serverId) ?? [];
      rows.unshift({
        deploymentId: `setup-${row.serverId}-${rows.length + 1}`,
        status: ran ? "done" : "error",
      });
      setupRows.set(row.serverId, rows.slice(0, 5));
      return EMPTY;
    },
    "deployment.allByServer": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("deployment.allByServer", 404, "Server not found");
      return ok((setupRows.get(row.serverId) ?? []).map(setupRow));
    },
    "server.getServices": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("server.getServices", 404, "Server not found");
      return ok(
        workloads(row.serverId).map((item) => ({
          ...item,
          projectId: "p1",
          environmentId: "e1",
          url: "/dashboard",
        })),
      );
    },
    "certificates.all": () =>
      ok(
        [...holdings.entries()].flatMap(([serverId, rows]) =>
          rows
            .filter((item) => item.kind === "certificate")
            .map((item) => ({
              certificateId: item.id,
              name: item.name,
              certificateData: "-----BEGIN CERTIFICATE-----",
              certificatePath: item.id,
              autoRenew: false,
              serverId,
            })),
        ),
      ),
    // Without a server id, the rows on the Dokploy host, as `R/network.ts` `all`.
    "network.all": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      return ok(
        serverId === null
          ? []
          : held(serverId, (kind) => kind === "network").map(({ id, name }) => ({
              networkId: id,
              name,
              dockerId: null,
              serverId,
            })),
      );
    },
    "sandbox.list": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      if (!servers.has(serverId)) return unauthorized("sandbox.list");
      return ok(
        held(serverId, (kind) => kind === "sandbox").map(({ id, name }) => ({
          sandboxId: id,
          name,
          serverId,
        })),
      );
    },
    "schedule.list": (_body, url) => {
      const row = one(url.searchParams.get("id"));
      if (row === undefined) return refusal("schedule.list", 404, "Server not found");
      return ok(
        held(row.serverId, (kind) => kind === "schedule").map(({ id, name }) => ({
          scheduleId: id,
          name,
        })),
      );
    },
    "cluster.getNodes": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("cluster.getNodes", 404, "Server not found");
      // Nothing catches the SSH error: tRPC answers a 500.
      if (row.sshKeyId === null || hostOf(row).ssh !== "ok") {
        return { status: 500, body: { message: "connect failed", code: "INTERNAL_SERVER_ERROR" } };
      }
      return ok(hostOf(row).nodes.map((item) => ({ ...item, Version: { Index: 1 } })));
    },
    // `docker ps -a | grep '^.*Name: <appName>'` over SSH; `[]` on any error.
    "docker.getContainersByAppNameMatch": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined)
        return refusal("docker.getContainersByAppNameMatch", 404, "Server not found");
      const host = hostOf(row);
      if (row.sshKeyId === null || host.ssh !== "ok") return ok([]);
      const appName = url.searchParams.get("appName") ?? "";
      return ok(
        host.containers
          .filter((container) => container.name.startsWith(appName))
          .map((container, index) => ({
            containerId: `c${index}`,
            ...container,
            status: container.state === "running" ? "Up 2 hours" : "Exited (0) 1 hour ago",
          })),
      );
    },
  };

  const fake = fakeSshKey(intercepted(real, intercepts));

  /** A server made in the dashboard, or by another stack. */
  const addServer = (serverId: string, change: Partial<ServerRecord> = {}) => {
    servers.set(serverId, {
      ...ROW,
      serverId,
      name: `alchemy-test-${serverId}`,
      description: null,
      ipAddress: "192.0.2.10",
      port: 22,
      username: "root",
      sshKeyId: "key1",
      serverType: "deploy",
      serverStatus: "active",
      enableDockerCleanup: false,
      organizationId: "org-1",
      ...change,
    });
  };

  /** The dashboard's Docker cleanup switch (`settings.updateDockerCleanup`). */
  const switchCleanup = (serverId: string, on: boolean) => {
    servers.get(serverId)!.enableDockerCleanup = on;
    if (on) scheduleCleanup(serverId);
    else cancelCleanup(serverId);
  };

  /** How many cleanup jobs run for the server. */
  const cleanupJobs = (serverId: string) =>
    jobs.filter((job) => job.serverId === serverId && job.active).length;

  /** Put a row on the server that its removal refuses or deletes with it. */
  const hold = (serverId: string, kind: string, id = `${kind}1`) => {
    holdings.set(serverId, [
      ...(holdings.get(serverId) ?? []),
      { kind, id, name: `alchemy-test-${id}` },
    ]);
  };

  /** Every request that changes a server, by procedure. */
  const serverWrites = () =>
    fake.sent
      .filter((call) => /^server\.(create|update|remove|setup)$/.test(call.procedure))
      .map((call) => call.procedure);

  const reset = () => {
    fake.reset();
    servers.clear();
    hosts.clear();
    hidden.clear();
    holdings.clear();
    setupRows.clear();
    jobs.length = 0;
    named.clear();
    scheduler.down = false;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
  };

  return {
    ...fake,
    servers,
    hosts,
    hidden,
    holdings,
    setupRows,
    hold,
    serverIntercepts: intercepts,
    addServer,
    serverWrites,
    scheduler,
    switchCleanup,
    cleanupJobs,
    reset,
  };
};

export type FakeServer = ReturnType<typeof fakeServer>;
