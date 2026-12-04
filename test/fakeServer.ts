import { readFileSync } from "node:fs";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { fakeSshKey } from "./fakeSshKey.ts";
import { ok } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps servers, and the SSH keys they use, in
// memory, and answers as Dokploy v0.31.4 does (`probes/fixtures/deps-a/server/`,
// `routers/server.ts`, `routers/cluster.ts`, `setup/server-validate.ts`).
// What `server.validate` and `cluster.getNodes` answer comes from the host
// at the row's address, which a test sets up. Every answer that holds a
// server row carries {@link SERVER_CANARY} as its metrics token and setup
// command. Every request is recorded.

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

/** The machine at an address, as Dokploy finds it over SSH. */
export interface HostRecord {
  /** How SSH ends: it works, it cannot connect, or the key is refused. */
  ssh: "ok" | "connection" | "authentication";
  docker: boolean;
  swarm: boolean;
  network: boolean;
  directory: boolean;
  traefik: boolean;
  nodes: Array<NodeRecord>;
}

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

export const fakeServer = () => {
  const servers = new Map<string, ServerRecord>();
  const hosts = new Map<string, HostRecord>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0 };

  /** The row as an answer holds it, with the secrets Dokploy sends. */
  const answer = (row: ServerRecord) => ({
    ...row,
    command: SERVER_CANARY,
    metricsConfig: { ...METRICS, server: { ...METRICS.server, token: SERVER_CANARY } },
  });

  const one = (serverId: string | null) => (serverId === null ? undefined : servers.get(serverId));

  const hostOf = (row: ServerRecord) => hosts.get(row.ipAddress) ?? bareHost();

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
      return ok(answer(row));
    },
    "server.all": () =>
      ok(
        [...servers.values()]
          .filter((row) => row.organizationId === "org-1")
          .reverse()
          .map((row) => ({ ...answer(row), totalSum: 0 })),
      ),
    "server.update": (body) => {
      const row = one(body?.serverId ?? null);
      if (row === undefined) return refusal("server.update", 404, "Server not found");
      if (row.serverStatus === "inactive")
        return refusal("server.update", 404, "Server is inactive");
      if (invalidRegistration(body))
        return refusal("server.update", 400, "Input validation failed");
      const { serverId: _, command: __, ...fields } = body;
      Object.assign(row, fields, { enableDockerCleanup: body.enableDockerCleanup ?? true });
      return ok(answer(row));
    },
    "server.remove": (body) => {
      const row = one(body?.serverId ?? null);
      if (row === undefined) return refusal("server.remove", 404, "Server not found");
      if ([...fake.applications.values()].some((app) => app.serverId === row.serverId)) {
        return refusal(
          "server.remove",
          400,
          "Server has active services, please delete them first",
        );
      }
      servers.delete(row.serverId);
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
    "cluster.getNodes": (_body, url) => {
      const row = one(url.searchParams.get("serverId"));
      if (row === undefined) return refusal("cluster.getNodes", 404, "Server not found");
      // Nothing catches the SSH error: tRPC answers a 500.
      if (row.sshKeyId === null || hostOf(row).ssh !== "ok") {
        return { status: 500, body: { message: "connect failed", code: "INTERNAL_SERVER_ERROR" } };
      }
      return ok(hostOf(row).nodes.map((item) => ({ ...item, Version: { Index: 1 } })));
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

  /** Every request that changes a server, by procedure. */
  const serverWrites = () =>
    fake.sent
      .filter((call) => /^server\.(create|update|remove|setup)$/.test(call.procedure))
      .map((call) => call.procedure);

  const reset = () => {
    fake.reset();
    servers.clear();
    hosts.clear();
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
  };

  return { ...fake, servers, hosts, serverIntercepts: intercepts, addServer, serverWrites, reset };
};

export type FakeServer = ReturnType<typeof fakeServer>;
