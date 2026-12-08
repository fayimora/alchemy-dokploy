import { readFileSync } from "node:fs";
import { stringify } from "yaml";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { fakeServices, intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps certificates in memory, and answers as
// Dokploy v0.31.4 does (`probes/fixtures/deps-a/certificate/`,
// `routers/certificate.ts`). Every answer but `remove`'s carries the row
// with its private key; seeded rows hold {@link CERT_CANARY} there. Every
// request is recorded. A certificate on a remote server has its files on
// that server, which Dokploy writes and removes over SSH
// (`services/certificate.ts`), and reads by server and path
// (`settings.readTraefikFile`); `server.one` and `cluster.getNodes` answer
// for each server a test adds.

export const CERT_CANARY = "alchemy-test-cert-canary-a07d";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/deps-a/certificate/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

/** A certificate as Dokploy stores it, private key included. */
export type CertificateRecord = Record<string, any> & {
  certificateId: string;
  name: string;
  certificateData: string;
  privateKey: string;
};

const ROW = fixture("certificates.one");

/**
 * A remote server, as `server.one` answers it, its Swarm nodes as
 * `cluster.getNodes` lists them, and the files under its Traefik
 * directory. Tests change it between requests to cut or restore SSH or to
 * put another machine at its address.
 */
export interface CertificateServer {
  /** Whether Dokploy reaches it over SSH. */
  up: boolean;
  /** Its Swarm node ids; each is a ready, active manager. */
  nodes: Array<string>;
  /** Columns of its `server.one` row that differ from a usable deploy server's. */
  row: Record<string, unknown>;
  /** The files under its Traefik directory, by path in that directory. */
  readonly files: Map<string, string>;
  /**
   * The directories under its Traefik directory that stay once emptied,
   * by path in that directory: `dynamic/certificates` once a certificate
   * was written there, which Dokploy's delete of a certificate leaves.
   */
  readonly directories: Set<string>;
  /**
   * Whether writing the chain file fails while the rest of Dokploy's
   * script runs and ends well, as a script whose status is its last
   * command's does.
   */
  chainFails?: boolean;
  /** Whether its Traefik directory is empty, as on a machine Dokploy never set up. */
  bare?: boolean;
}

/** An entry of the tree `settings.readDirectories` answers, as Dokploy's script prints it. */
interface TreeEntry {
  id: string;
  name: string;
  type: "directory" | "file";
  children?: Array<TreeEntry>;
}

/**
 * The tree of the files and directories under a Traefik directory, as
 * Dokploy's listing prints it, with `dynamic` and the
 * `dynamic/middlewares.yml` Dokploy's server setup writes; empty when `bare`.
 */
const traefikTree = (
  files: ReadonlyMap<string, string>,
  directories: ReadonlySet<string>,
  bare: boolean,
) => {
  const root: Array<TreeEntry> = [];
  const place = (path: string, type: TreeEntry["type"]) => {
    let level = root;
    const parts = path.split("/");
    parts.forEach((name, index) => {
      const last = index === parts.length - 1;
      const id = `/etc/dokploy/traefik/${parts.slice(0, index + 1).join("/")}`;
      let entry = level.find((item) => item.name === name);
      if (entry === undefined) {
        entry =
          last && type === "file"
            ? { id, name, type: "file" }
            : { id, name, type: "directory", children: [] };
        level.push(entry);
      }
      level = entry.children ?? [];
    });
  };
  if (bare) return root;
  place("traefik.yml", "file");
  place("dynamic/middlewares.yml", "file");
  for (const path of directories) place(path, "directory");
  for (const path of files.keys()) place(path, "file");
  return root;
};

/** A usable deploy server's row, as Dokploy answers `server.one`. */
const SERVER_ROW = JSON.parse(
  readFileSync(
    new URL("../probes/fixtures/deps-a/server/server.create.json", import.meta.url),
    "utf8",
  ),
).sample;

/** The 500 Dokploy answers when its SSH connection to a server fails. */
const unreachable: Reply = {
  status: 500,
  body: { message: "SSH connection error: connect ETIMEDOUT", code: "INTERNAL_SERVER_ERROR" },
};

/** The 500 Dokploy answers when `cat` on a server exits 1. */
const catFailed: Reply = {
  status: 500,
  body: { message: "Remote command failed with exit code 1", code: "INTERNAL_SERVER_ERROR" },
};

/** The 401 Dokploy answers for a server the API key may not use (`assertServerAccess`). */
const serverRefused = (procedure: string): Reply => ({
  status: 401,
  body: {
    message: "UNAUTHORIZED",
    code: "UNAUTHORIZED",
    data: { httpStatus: 401, path: procedure },
  },
});

/** Where Dokploy keeps a certificate's files, by path in the Traefik directory. */
export const certificateFiles = (certificatePath: string) => ({
  chain: `dynamic/certificates/${certificatePath}/chain.crt`,
  key: `dynamic/certificates/${certificatePath}/privkey.key`,
  config: `dynamic/certificates/${certificatePath}/certificate.yml`,
});

/**
 * The Traefik config Dokploy writes last for a certificate on a remote
 * server, as its script's `echo` leaves it (`createCertificateFiles`).
 */
export const certificateConfig = (certificatePath: string) => {
  const folder = `/etc/dokploy/traefik/dynamic/certificates/${certificatePath}`;
  return `${stringify({
    tls: { certificates: [{ certFile: `${folder}/chain.crt`, keyFile: `${folder}/privkey.key` }] },
  })}\n`;
};

/** A chain made up for tests; Dokploy does not parse it. */
export const CHAIN = "-----BEGIN CERTIFICATE-----\nalchemy-test-chain\n-----END CERTIFICATE-----\n";

export const fakeCertificate = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const certificates = new Map<string, CertificateRecord>();
  const servers = new Map<string, CertificateServer>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0 };
  /** Each read of a server, as `<procedure> <serverId>`, with the path for a file read. */
  const asked: Array<string> = [];

  const missing = (procedure: string) => refusal(procedure, 404, "Certificate not found");

  /** A usable deploy server with one node, reachable, holding no file. */
  const addServer = (serverId: string, change: Partial<CertificateServer> = {}) => {
    const server: CertificateServer = {
      up: true,
      nodes: ["node-1"],
      row: {},
      files: new Map(),
      directories: new Set(),
      ...change,
    };
    servers.set(serverId, server);
    return server;
  };

  /**
   * Write the files of a remote row, as Dokploy's script does, or the 500
   * of a failed SSH connection, after the row was saved. `undefined` when
   * the files are written, or for a row on the Dokploy host.
   */
  const writeFiles = (row: CertificateRecord): Reply | undefined => {
    if (row.serverId === null) return undefined;
    const server = servers.get(row.serverId)!;
    if (!server.up) return unreachable;
    const files = certificateFiles(row.certificatePath);
    server.directories.add("dynamic/certificates");
    if (server.chainFails !== true) server.files.set(files.chain, row.certificateData);
    server.files.set(files.key, row.privateKey);
    server.files.set(files.config, certificateConfig(row.certificatePath));
    return undefined;
  };

  const add = (certificateId: string, change: Partial<CertificateRecord> = {}) => {
    const row = {
      ...ROW,
      certificateId,
      name: `alchemy-test-${certificateId}`,
      certificateData: CHAIN,
      privateKey: CERT_CANARY,
      certificatePath: `certificate-${certificateId}`,
      autoRenew: false,
      organizationId: "org-1",
      serverId: null,
      ...change,
    };
    certificates.set(certificateId, row);
    return row;
  };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "certificates.create": (body) => {
      if (
        ["name", "certificateData", "privateKey", "organizationId"].some(
          (field) => typeof body[field] !== "string",
        )
      ) {
        return refusal("certificates.create", 400, "Input validation failed");
      }
      if (body.serverId !== undefined && !servers.has(body.serverId)) {
        return serverRefused("certificates.create");
      }
      const row = add(`cert${++state.ids}`, body);
      return writeFiles(row) ?? ok({ ...row });
    },
    "certificates.one": (_body, url) => {
      const row = certificates.get(url.searchParams.get("certificateId") ?? "");
      return row === undefined ? missing("certificates.one") : ok({ ...row });
    },
    "certificates.all": () =>
      ok([...certificates.values()].map((row) => ({ ...row, server: null }))),
    "certificates.update": (body) => {
      const row = certificates.get(body.certificateId);
      if (row === undefined) return missing("certificates.update");
      Object.assign(row, body);
      const failed =
        body.certificateData !== undefined || body.privateKey !== undefined
          ? writeFiles(row)
          : undefined;
      return failed ?? ok({ ...row });
    },
    // The files go first, over SSH for a remote row; a failure keeps the row.
    "certificates.remove": (body) => {
      const row = certificates.get(body.certificateId);
      if (row === undefined) return missing("certificates.remove");
      if (row.serverId !== null) {
        const server = servers.get(row.serverId);
        if (server !== undefined) {
          if (!server.up) return unreachable;
          for (const path of Object.values(certificateFiles(row.certificatePath))) {
            server.files.delete(path);
          }
        }
      }
      certificates.delete(body.certificateId);
      return ok(true);
    },
    "settings.readTraefikFile": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      const path = url.searchParams.get("path") ?? "";
      asked.push(`settings.readTraefikFile ${serverId} ${path}`);
      const server = servers.get(serverId);
      if (server === undefined) return serverRefused("settings.readTraefikFile");
      if (!server.up) return unreachable;
      const text = server.files.get(path);
      if (text === undefined) return catFailed;
      return text === "" ? ok(null) : ok(text);
    },
    "settings.readDirectories": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      asked.push(`settings.readDirectories ${serverId}`);
      const server = servers.get(serverId);
      if (server === undefined) return serverRefused("settings.readDirectories");
      if (!server.up) return unreachable;
      return ok(traefikTree(server.files, server.directories, server.bare === true));
    },
    "server.one": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      asked.push(`server.one ${serverId}`);
      const server = servers.get(serverId);
      if (server === undefined) return refusal("server.one", 404, "Server not found");
      return ok({ ...SERVER_ROW, serverId, serverStatus: "active", ...server.row });
    },
    // Through Docker's API over SSH: a failed connection is a 500.
    "cluster.getNodes": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      asked.push(`cluster.getNodes ${serverId}`);
      const server = servers.get(serverId);
      if (server === undefined) return refusal("cluster.getNodes", 404, "Server not found");
      if (!server.up) return unreachable;
      return ok(
        server.nodes.map((ID) => ({
          ID,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        })),
      );
    },
  };

  const fake = recordingDokploy({ ...intercepted(real, intercepts), ...routes });
  /** Every request that changes a certificate, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) => /^certificates\.(create|update|remove)$/.test(call.procedure))
      .map((call) => call.procedure);
  const reset = () => {
    services.reset();
    certificates.clear();
    servers.clear();
    asked.length = 0;
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
  };
  return {
    ...fake,
    ...services,
    certificates,
    servers,
    asked,
    intercepts,
    writes,
    addCertificate: add,
    /** Write the files of a seeded row on its server, as Dokploy's create would have. */
    writeCertificateFiles: (certificateId: string) => writeFiles(certificates.get(certificateId)!),
    addCertificateServer: addServer,
    reset,
  };
};

export type FakeCertificate = ReturnType<typeof fakeCertificate>;
