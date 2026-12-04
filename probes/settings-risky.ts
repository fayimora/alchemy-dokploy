/**
 * Probe the disruptive instance settings of Dokploy live: the panel's host,
 * HTTPS, certificate and server IP, Traefik's files, restarts, environment,
 * ports, dashboard and access log, local monitoring, and the Docker prunes.
 * Writes fixtures under `probes/fixtures/settings-risky/<part>/` and the
 * part of `probes/RESULTS.md` from "Disruptive instance settings probes".
 *
 * Run with `mise exec -- pnpm probes:settings-risky [part ...]`, holding the
 * shared live lock, against a disposable test instance only: it refuses to
 * run unless test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY.
 *
 * The parts, from least to most disruptive: `reads`, `files` (dynamic
 * Traefik files), `panel` (host, HTTPS, certificate, server IP), `main`
 * (`traefik.yml`, the access log and restarts, a broken main file
 * included), `prunes`, `monitoring` and `recreate` (Traefik's
 * environment, ports and dashboard). Each runs on its own, saves its
 * findings in `notes.json` beside its fixtures, and every run rebuilds this
 * script's part of `RESULTS.md` from the notes of all parts.
 *
 * Before its first write the script keeps every value it may touch in
 * /tmp/w9r-before/snapshot.json (mode 600, outside the repository): the
 * settings row with the monitoring token as a hash, the three Traefik files,
 * the size and hash of `acme.json`, Traefik's environment, ports, dashboard,
 * access log and image, and the monitoring containers. Later runs keep that
 * first copy. Each part restores what it touched in `finally` and compares
 * everything with the copy. Three things cannot be put back through the
 * API, and the parts that change them say so: a panel host of `null`,
 * the monitoring configuration and service, and a Traefik image newer than
 * the one Dokploy pins. `recreate` refuses to run when the running Traefik
 * is not the pinned version unless ALCHEMY_PROBE_ALLOW_TRAEFIK_RECREATE=1.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import postgresClient from "postgres";
import { parse, stringify } from "yaml";
import { assertTestTarget } from "../test/guard.ts";
import {
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  RESULTS_PATH,
  SETTINGS_RISKY_HEADING,
  asArray,
  field,
  joinResults,
  jsonEqual,
  makeCanary,
  makeClient,
  readResults,
  registerSecret,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";

type Verdict = "confirmed" | "refuted" | "partly";
type Basis = "live" | "source" | "live and source";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly basis: Basis;
  readonly evidence: string;
}

interface Item {
  readonly topic: string;
  readonly evidence: string;
}

interface Notes {
  readonly part: Part;
  readonly date: string;
  readonly version: string;
  readonly rows: ReadonlyArray<Row>;
  readonly sections: ReadonlyArray<{ readonly name: string; readonly items: ReadonlyArray<Item> }>;
  readonly operations: ReadonlyArray<string>;
  readonly cleanup: string;
}

const PARTS = ["reads", "files", "panel", "main", "prunes", "monitoring", "recreate"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-risky-";
const DIR = join(FIXTURES_DIR, "settings-risky");
const TRAEFIK_HOST = "127.0.0.1";
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** The two published ports the tunnel reaches. */
const PG_PORT = 30080;
const EXTRA_PORT = 30081;
const BEFORE_DIR = "/tmp/w9r-before";
const BEFORE_PATH = join(BEFORE_DIR, "snapshot.json");
/** The panel's route in the fresh-install `dynamic/dokploy.yml`. */
const KNOWN_HOST = "dokploy.docker.localhost";
const MAIN_DIR = "/etc/dokploy/traefik";
const DYNAMIC_DIR = `${MAIN_DIR}/dynamic`;
const FILES = {
  main: `${MAIN_DIR}/traefik.yml`,
  dokploy: `${DYNAMIC_DIR}/dokploy.yml`,
  middlewares: `${DYNAMIC_DIR}/middlewares.yml`,
} as const;
type FileName = keyof typeof FILES;
const FILE_NAMES: ReadonlyArray<FileName> = ["main", "dokploy", "middlewares"];
const ACME_PATH = `${DYNAMIC_DIR}/acme.json`;
const ACCESS_LOG = `${DYNAMIC_DIR}/access.log`;
const PG_IMAGE = "postgres:17.5-alpine";
/** Nothing listens on port 1 inside the Traefik container, so a route there answers 502. */
const REFUSED_URL = "http://127.0.0.1:1";
const COMMENT = `# ${PREFIX}comment\n`;
/** A dynamic file Traefik cannot parse. */
const BROKEN_DYNAMIC = "http:\n  routers:\n    broken: [unclosed\n";
const RECREATE_FLAG = "ALCHEMY_PROBE_ALLOW_TRAEFIK_RECREATE";
const MONITORING_PORT = 4500;
/** A prune waits up to five minutes for Docker to be idle, then runs. */
const LONG = { timeoutMs: 900_000 } as const;
/** Environment names that look like credentials; their values are never kept. */
const CREDENTIAL_NAME = /TOKEN|SECRET|KEY|PASSWORD|PASS\b|CREDENTIAL/i;

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");

// ---------------------------------------------------------------------------
// The guarded client.

/** Ids no write may name: the admin user, its organizations, memberships and API keys. */
let protectedIds: ReadonlySet<string> = new Set();
const trackedProjects = new Set<string>();
const trackedApps = new Set<string>();
const trackedPostgres = new Set<string>();
/** Docker volumes of the databases this run made. */
const ownVolumes = new Set<string>();
/** Traefik files this run may write besides the three it restores: one per application it made. */
const ownTraefikPaths = new Set<string>();
/** Set once the values before any write are on disk. */
let snapshot: Snapshot | undefined;
/** Set by the recreate part once the Traefik version check passed or was waived. */
let recreateAllowed = false;
/** Set when Traefik restarted while `traefik.yml` differed from the kept copy. */
let mainRestartedChanged = false;
let currentPart: Part = "reads";

const readProtected = async (): Promise<ReadonlySet<string>> => {
  const ids = new Set<string>([record.organizationId]);
  const add = (value: unknown) => {
    if (typeof value === "string" && value !== "") ids.add(value);
  };
  const me = await client.call("GET", "user.get");
  if (me.status !== 200) throw new Error(`user.get answered ${me.status}.`);
  for (const path of [["id"], ["userId"], ["organizationId"], ["user", "id"]]) {
    add(field(me.body, ...path));
  }
  for (const key of asArray(field(me.body, "user", "apiKeys"))) add(field(key, "id"));
  const organizations = await client.call("GET", "organization.all");
  for (const organization of asArray(organizations.body)) {
    add(field(organization, "id"));
    for (const member of asArray(field(organization, "members"))) add(field(member, "id"));
  }
  return ids;
};

const SETTINGS_WRITES = new Set([
  "settings.updateServerIp",
  "settings.assignDomainServer",
  "settings.updateTraefikConfig",
  "settings.updateWebServerTraefikConfig",
  "settings.updateMiddlewareTraefikConfig",
  "settings.updateTraefikFile",
  "settings.toggleRequests",
  "settings.reloadTraefik",
  "settings.writeTraefikEnv",
  "settings.updateTraefikPorts",
  "settings.toggleDashboard",
  "settings.cleanUnusedImages",
  "settings.cleanUnusedVolumes",
  "settings.cleanStoppedContainers",
  "settings.cleanDockerBuilder",
  "settings.cleanDockerPrune",
  "settings.cleanAll",
  "settings.cleanAllDeploymentQueue",
  "settings.cleanMonitoring",
  "admin.setupMonitoring",
]);
const OTHER_WRITES = new Set([
  "project.create",
  "project.remove",
  "application.create",
  "application.delete",
  "postgres.create",
  "postgres.deploy",
  "postgres.saveExternalPort",
  "postgres.stop",
  "postgres.start",
  "postgres.remove",
  "dockerVolume.removeVolume",
]);
const PRUNES = [
  "settings.cleanStoppedContainers",
  "settings.cleanUnusedImages",
  "settings.cleanDockerBuilder",
  "settings.cleanUnusedVolumes",
  "settings.cleanDockerPrune",
  "settings.cleanAll",
  "settings.cleanAllDeploymentQueue",
] as const;
const RECREATES = new Set([
  "settings.writeTraefikEnv",
  "settings.updateTraefikPorts",
  "settings.toggleDashboard",
]);
/** An address from 192.0.2.0/24, kept for documentation. */
const MADE_UP_IP = /^192\.0\.2\.\d{1,3}$/;
const INVALID_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.invalid$/;
/** A rule matching one made-up `.invalid` host and nothing else. */
const INVALID_HOST_RULE = /^Host\(`[a-z0-9-]+(\.[a-z0-9-]+)*\.invalid`\)$/;

/** Whether a Traefik file holds only HTTP routers for `.invalid` hosts and their services. */
const onlyInvalidRoutes = (text: string): boolean => {
  let config: unknown;
  try {
    config = parse(text) as unknown;
  } catch {
    return false;
  }
  const keys = (value: unknown): ReadonlyArray<string> =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? Object.keys(value) : [];
  if (keys(config).join() !== "http") return false;
  const http = field(config, "http");
  if (keys(http).some((key) => key !== "routers" && key !== "services")) return false;
  const routers = field(http, "routers");
  return keys(routers).every((name) => {
    const router = field(routers, name);
    return (
      keys(router).every((key) => ["rule", "service", "entryPoints"].includes(key)) &&
      INVALID_HOST_RULE.test(String(field(router, "rule"))) &&
      jsonEqual(field(router, "entryPoints"), ["web"])
    );
  });
};

/** Why a write must not be sent, or undefined when it may. */
const refusal = (operation: string, input: Record<string, unknown>): string | undefined => {
  if (!SETTINGS_WRITES.has(operation) && !OTHER_WRITES.has(operation)) {
    return "it is not on this script's list of writes";
  }
  const text = JSON.stringify(input);
  if ([...protectedIds].some((id) => text.includes(id))) {
    return "it names the admin user, one of its organizations, memberships or API keys";
  }
  if ("serverId" in input) return "it names a server";
  if (SETTINGS_WRITES.has(operation) && snapshot === undefined) {
    return "the values before any write are not kept yet";
  }
  if ((PRUNES as ReadonlyArray<string>).includes(operation) && currentPart !== "prunes") {
    return "prunes run only in the prunes part";
  }
  if (RECREATES.has(operation) && !recreateAllowed) {
    return "it recreates Traefik, which only the recreate part may do";
  }
  const before = snapshot;
  switch (operation) {
    case "settings.updateServerIp": {
      const ip = String(input.serverIp);
      if (!MADE_UP_IP.test(ip) && ip !== before?.row.serverIp) {
        return "the address is neither a documentation address nor the one kept";
      }
      return undefined;
    }
    case "settings.assignDomainServer": {
      const host = input.host;
      if (host !== null && host !== "" && !(typeof host === "string" && INVALID_HOST.test(host))) {
        return "the host is not empty and does not end in .invalid";
      }
      const email = input.letsEncryptEmail;
      if (
        email !== undefined &&
        email !== null &&
        email !== "" &&
        !(typeof email === "string" && email.endsWith(".invalid"))
      ) {
        return "the email does not end in .invalid";
      }
      return undefined;
    }
    case "settings.updateTraefikFile": {
      const path = String(input.path);
      const own = ownTraefikPaths.has(path);
      if (!own && !(Object.values(FILES) as ReadonlyArray<string>).includes(path)) {
        return "the path is neither one of the three kept files nor a file this run made";
      }
      const content = String(input.traefikConfig);
      if (own && content !== BROKEN_DYNAMIC && !onlyInvalidRoutes(content)) {
        return "the file would route something other than an .invalid host";
      }
      return undefined;
    }
    case "settings.updateTraefikPorts": {
      const kept = asArray(before?.ports).map((port) => Number(field(port, "publishedPort")));
      const bad = asArray(input.additionalPorts).filter((port) => {
        const published = Number(field(port, "publishedPort"));
        return published !== EXTRA_PORT && published !== 80 && !kept.includes(published);
      });
      return bad.length > 0 ? "it would publish a port other than the test ports" : undefined;
    }
    case "settings.writeTraefikEnv": {
      const keptNames = new Set(envNames(before?.env ?? ""));
      const names = envNames(String(input.env));
      return names.every((name) => keptNames.has(name) || name.startsWith("ALCHEMY_TEST_"))
        ? undefined
        : "it would set a variable that is neither kept nor made up";
    }
    case "admin.setupMonitoring": {
      const server = field(input, "metricsConfig", "server");
      if (field(server, "port") !== MONITORING_PORT) return "the port is not 4500";
      const callback = String(field(server, "urlCallback"));
      if (callback === "") return undefined;
      try {
        return new URL(callback).hostname.endsWith(".invalid")
          ? undefined
          : "the callback host does not end in .invalid";
      } catch {
        return undefined;
      }
    }
    case "project.remove":
      return trackedProjects.has(String(input.projectId))
        ? undefined
        : "the project was not made by this script";
    case "application.delete":
      return trackedApps.has(String(input.applicationId))
        ? undefined
        : "the application was not made by this script";
    case "postgres.deploy":
    case "postgres.saveExternalPort":
    case "postgres.stop":
    case "postgres.start":
    case "postgres.remove":
      return trackedPostgres.has(String(input.postgresId))
        ? undefined
        : "the database was not made by this script";
    case "dockerVolume.removeVolume":
      return ownVolumes.has(String(input.volumeName))
        ? undefined
        : "the volume does not belong to a database this run made";
    default:
      return undefined;
  }
};

/** Every operation this part called. */
const called = new Set<string>();
/** The last request sent, to report if the instance stops answering. */
let lastSent = "nothing yet";

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  options: { readonly timeoutMs?: number } = {},
): Promise<Exchange> => {
  if (method === "POST") {
    const reason = refusal(operation, input);
    if (reason !== undefined) throw new Error(`refusing to send ${operation}: ${reason}.`);
  }
  called.add(operation);
  lastSent = `${method} ${operation} at ${new Date().toISOString()} with ${printable(JSON.stringify(input)).slice(0, 300)}`;
  return client.call(method, operation, input, { timeoutMs: options.timeoutMs ?? 60_000 });
};

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${printable(message.split("\n")[0] ?? "")}` : ""}.`,
    );
  }
  return exchange;
};

// ---------------------------------------------------------------------------
// Fixtures, notes and text.

/** Write a fixture under the current part and name it in backticks for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(exchange, keep, variant, join(DIR, currentPart));
  return `\`${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json\``;
};
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
const withRequest = (exchange: Exchange, request: Record<string, unknown>): Exchange => ({
  ...exchange,
  request,
});

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
/** Record a claim; it is confirmed when every check holds and refuted when none does. */
const row = (
  id: string,
  claim: string,
  basis: Basis,
  checks: ReadonlyArray<boolean>,
  evidence: string,
): void => {
  const passed = checks.filter(Boolean).length;
  const verdict: Verdict =
    passed === checks.length ? "confirmed" : passed === 0 ? "refuted" : "partly";
  rows.push({ id, claim, verdict, basis, evidence });
};
const note = (section: string, topic: string, evidence: string): void => {
  const items = sections.get(section) ?? [];
  items.push({ topic, evidence });
  sections.set(section, items);
};

const code = (value: unknown): string => {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" && value !== "" ? value : JSON.stringify(value);
  // A value holding a backtick, such as a Traefik rule, needs a double-backtick span.
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
};
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);
const printable = (text: string): string => {
  try {
    return safeText(text, "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};
const firstLine = (value: unknown): string => {
  if (typeof value !== "string") return String(value);
  const line = value.split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
};
/** What a call answered, in a few words. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(printable(firstLine(message)))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? `an array of ${exchange.body.length}` : "an object"}`;
  }
  if (typeof exchange.body === "string" && exchange.body.length > 40) {
    return `${exchange.status} with a string of ${exchange.body.length} characters`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
const keysOf = (value: unknown): string =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.keys(value)
        .map((key) => `\`${key}\``)
        .join(", ")
    : "none";
const list = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "none" : items.join(", ");
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const failedFields = (exchange: Exchange): string => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  return typeof errors === "object" && errors !== null ? keysOf(errors) : "none";
};
const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;
const VALUE_KEEP = [...ERROR_KEEP, "$"] as const;
/** Fields of the settings row a fixture may hold; the rest are recorded by type only. */
const PANEL_KEEP = [
  ...ERROR_KEEP,
  "$.host",
  "$.https",
  "$.certificateType",
  "$.letsEncryptEmail",
  "$.enableDockerCleanup",
  "$.logCleanupCron",
  "$.buildsConcurrency",
] as const;
const TRAEFIK_CONTAINER_KEEP = [
  ...ERROR_KEEP,
  "$.Name",
  "$.Config.Image",
  "$.State.Status",
  "$.State.Running",
  "$.State.RestartCount",
  "$.RestartCount",
  "$.HostConfig.RestartPolicy",
  "$.HostConfig.PortBindings",
  "$.HostConfig.Binds",
] as const;
function envNames(text: string): ReadonlyArray<string> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split("=")[0] ?? "");
}

// ---------------------------------------------------------------------------
// The values before any write.

interface Snapshot {
  /** The settings row without \`updatedAt\`, the monitoring token as its hash. */
  readonly row: Record<string, unknown>;
  readonly files: Record<FileName, string | null>;
  /** \`acme.json\` by size and hash only: it holds private keys. */
  readonly acme: string | null;
  /** Traefik's environment, or its hash when a name looks like a credential. */
  readonly env: string;
  readonly envKept: boolean;
  readonly ports: unknown;
  readonly dashboard: unknown;
  readonly requests: unknown;
  readonly traefikImage: unknown;
  readonly monitoring: ReadonlyArray<string>;
}

const hashed = (text: string): string => (text === "" ? "" : `sha256:${sha(text)}`);

/** The row without \`updatedAt\`, with the monitoring token replaced by its hash. */
const redactRow = (body: unknown): Record<string, unknown> => {
  const { updatedAt: _updatedAt, ...rest } = structuredClone(body) as Record<string, unknown>;
  const server = field(rest, "metricsConfig", "server");
  if (typeof server === "object" && server !== null) {
    const token = field(server, "token");
    (server as Record<string, unknown>).token = hashed(typeof token === "string" ? token : "");
  }
  return rest;
};

const readFile = async (name: FileName): Promise<string | null> => {
  const read = ok(await call("GET", "settings.readTraefikFile", { path: FILES[name] }));
  return typeof read.body === "string" ? read.body : null;
};

const acmeState = async (): Promise<string | null> => {
  const read = ok(await call("GET", "settings.readTraefikFile", { path: ACME_PATH }));
  return typeof read.body === "string"
    ? `${Buffer.byteLength(read.body)} bytes, sha256 ${sha(read.body).slice(0, 16)}`
    : null;
};

/** What `acme.json` holds, by shape only: resolvers, account email and key type, certificate domains. */
const acmeShape = async (): Promise<string> => {
  const read = ok(await call("GET", "settings.readTraefikFile", { path: ACME_PATH }));
  if (typeof read.body !== "string") return "no file";
  if (read.body.trim() === "") return "empty";
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.body) as unknown;
  } catch {
    return "not JSON";
  }
  const resolvers = typeof parsed === "object" && parsed !== null ? Object.keys(parsed) : [];
  return resolvers
    .map((name) => {
      const account = field(parsed, name, "Account");
      const certificates = asArray(field(parsed, name, "Certificates")).map((item) =>
        String(field(item, "domain", "main")),
      );
      return `resolver ${code(name)}: account email ${code(field(account, "Email"))}, key type ${code(field(account, "KeyType"))}, a private key: ${yesNo(typeof field(account, "PrivateKey") === "string")}, certificates ${list(certificates.map(code))}`;
    })
    .join("; ");
};

const monitoringContainers = async (): Promise<ReadonlyArray<string>> =>
  asArray(
    (await call("GET", "docker.getContainersByAppNameMatch", { appName: "dokploy-monitoring" }))
      .body,
  )
    .map((item) => `${String(field(item, "name"))} ${String(field(item, "state"))}`)
    .filter((name) => name.startsWith("dokploy-monitoring"));

const readState = async (): Promise<Snapshot> => {
  const settings = ok(await call("GET", "settings.getWebServerSettings"));
  const files = {} as Record<FileName, string | null>;
  for (const name of FILE_NAMES) files[name] = await readFile(name);
  const env = ok(await call("GET", "settings.readTraefikEnv"));
  const envText = typeof env.body === "string" ? env.body : "";
  const envKept = !envNames(envText).some((name) => CREDENTIAL_NAME.test(name));
  const container = await traefikContainer();
  return {
    row: redactRow(settings.body),
    files,
    acme: await acmeState(),
    env: envKept ? envText : `sha256:${sha(envText)}`,
    envKept,
    ports: ok(await call("GET", "settings.getTraefikPorts")).body,
    dashboard: ok(await call("GET", "settings.haveTraefikDashboardPortEnabled")).body,
    requests: ok(await call("GET", "settings.haveActivateRequests")).body,
    traefikImage: container.image,
    monitoring: (await monitoringContainers()).map((item) => item.split(".")[0] ?? item),
  };
};

/** Keep the values before this script's first write, unless an earlier run already did. */
const keepSnapshot = async (): Promise<Snapshot> => {
  if (!existsSync(BEFORE_PATH)) {
    const current = await readState();
    mkdirSync(BEFORE_DIR, { recursive: true, mode: 0o700 });
    chmodSync(BEFORE_DIR, 0o700);
    writeFileSync(BEFORE_PATH, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
    chmodSync(BEFORE_PATH, 0o600);
  }
  const kept = JSON.parse(readFileSync(BEFORE_PATH, "utf8")) as Snapshot;
  const ip = kept.row.serverIp;
  // The server's address may be written back, and never into a fixture.
  if (typeof ip === "string" && ip !== "") registerSecret(ip);
  snapshot = kept;
  return kept;
};

/** What differs from the kept copy: row fields, files, and Traefik's and monitoring's state. */
const differences = (before: Snapshot, now: Snapshot): ReadonlyArray<string> => {
  const found: Array<string> = [];
  for (const name of new Set([...Object.keys(before.row), ...Object.keys(now.row)])) {
    if (!jsonEqual(before.row[name], now.row[name])) found.push(`row.${name}`);
  }
  for (const name of FILE_NAMES) {
    if (before.files[name] !== now.files[name]) found.push(`file ${FILES[name]}`);
  }
  if (before.acme !== now.acme) found.push("acme.json");
  if (before.env !== now.env) found.push("Traefik env");
  if (!jsonEqual(before.ports, now.ports)) found.push("Traefik ports");
  if (before.dashboard !== now.dashboard) found.push("Traefik dashboard");
  if (before.requests !== now.requests) found.push("Traefik access log");
  if (before.traefikImage !== now.traefikImage) {
    found.push(`Traefik image (${String(before.traefikImage)} became ${String(now.traefikImage)})`);
  }
  if (!jsonEqual(before.monitoring, now.monitoring)) found.push("monitoring containers");
  return found;
};

// ---------------------------------------------------------------------------
// Traefik and the panel, from outside.

interface RouteAnswer {
  readonly status: number;
  readonly location: string | undefined;
}

/**
 * GET / through Traefik with the given \`Host\` header; status -1 when nothing
 * answered. \`fetch\` does not let a caller set \`Host\`.
 */
const traefikAnswer = (host: string): Promise<RouteAnswer> =>
  new Promise((resolve) => {
    const req = request(
      {
        host: TRAEFIK_HOST,
        port: TRAEFIK_PORT,
        path: "/",
        headers: { host },
        agent: false,
        timeout: 5_000,
      },
      (response) => {
        response.resume();
        response.on("end", () =>
          resolve({ status: response.statusCode ?? 0, location: response.headers.location }),
        );
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: -1, location: undefined }));
    req.end();
  });
const traefikGet = async (host: string): Promise<number> => (await traefikAnswer(host)).status;

/** GET / on the panel's own port, past Traefik. */
const panelGet = async (): Promise<number> => {
  try {
    const response = await fetch(`${record.origin}/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await response.arrayBuffer();
    return response.status;
  } catch {
    return -1;
  }
};

/** The panel's answer through Traefik: anything but no answer, 404 or a gateway error. */
const panelThroughTraefik = (status: number): boolean =>
  status > 0 && status !== 404 && status < 500;

interface Container {
  readonly id: string;
  readonly startedAt: string;
  readonly running: boolean;
  readonly status: string;
  readonly image: string;
  readonly restarts: number;
  readonly exchange: Exchange;
}

const traefikContainer = async (): Promise<Container> => {
  const exchange = await client.call("GET", "docker.getConfig", { containerId: "dokploy-traefik" });
  return {
    id: String(field(exchange.body, "Id")),
    startedAt: String(field(exchange.body, "State", "StartedAt")),
    running: field(exchange.body, "State", "Running") === true,
    status: String(field(exchange.body, "State", "Status")),
    image: String(field(exchange.body, "Config", "Image")),
    restarts: Number(field(exchange.body, "RestartCount") ?? 0),
    exchange,
  };
};

interface Liveness {
  readonly user: number;
  readonly panel: number;
  readonly known: number;
  readonly unknown: number;
  readonly traefik: Container;
}

const probeLiveness = async (): Promise<Liveness> => ({
  user: (await client.call("GET", "user.get")).status,
  panel: await panelGet(),
  known: await traefikGet(KNOWN_HOST),
  unknown: await traefikGet(`${PREFIX}liveness.invalid`),
  traefik: await traefikContainer(),
});

const alive = (state: Liveness): boolean =>
  state.user === 200 &&
  state.panel > 0 &&
  state.panel < 500 &&
  panelThroughTraefik(state.known) &&
  state.unknown === 404;

/** An error marked as the instance no longer answering as it did; nothing more may be sent. */
const instanceDown = (message: string): Error =>
  Object.assign(new Error(message), { instanceDown: true });
const isInstanceDown = (error: unknown): boolean => field(error, "instanceDown") === true;

/**
 * The panel answers on its own port and \`user.get\`, and Traefik routes the
 * panel's fresh-install host. Waits up to \`graceMs\` for Traefik to come back
 * after a restart; then stops the run.
 */
const liveness = async (graceMs = 0): Promise<Liveness> => {
  const started = Date.now();
  for (;;) {
    const state = await probeLiveness();
    if (alive(state)) return state;
    if (Date.now() - started >= graceMs) {
      throw instanceDown(
        `the instance stopped answering as before: user.get ${state.user}, panel port ${state.panel}, Traefik ${state.known} for ${KNOWN_HOST} and ${state.unknown} for an unknown host. The last request sent was ${lastSent}.`,
      );
    }
    await sleep(2_000);
  }
};

const livenessText = (before: Liveness, after: Liveness): string =>
  `\`user.get\` ${after.user}, the panel port ${after.panel}, Traefik ${after.known} for ${code(KNOWN_HOST)} and ${after.unknown} for an unknown host; Traefik's container the same: ${yesNo(before.traefik.id === after.traefik.id)}, started at the same time: ${yesNo(before.traefik.startedAt === after.traefik.startedAt)}`;

/** Poll Traefik until \`test\` holds for the host's status; the time it took, or undefined. */
const waitRoute = async (
  host: string,
  test: (status: number) => boolean,
  timeoutMs = 30_000,
): Promise<number | undefined> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (test(await traefikGet(host))) return Date.now() - started;
    await sleep(250);
  }
  return undefined;
};
const waited = (ms: number | undefined, timeoutMs = 30_000): string =>
  ms === undefined ? `not within ${seconds(timeoutMs)}` : `after ${seconds(ms)}`;

interface Outage {
  /** When the panel's route first stopped answering, from the request. */
  readonly downAt: number | undefined;
  /** When it answered again after that. */
  readonly upAt: number | undefined;
  readonly seen: ReadonlyArray<string>;
  readonly container: Container;
}

/**
 * Follow the panel's route through Traefik from \`sentAt\` until Traefik's
 * container changed (another id, or another start) and the route answers
 * again, or \`timeoutMs\` passed.
 */
const followRestart = async (
  sentAt: number,
  before: Container,
  timeoutMs = 180_000,
): Promise<Outage> => {
  let downAt: number | undefined;
  let upAt: number | undefined;
  const seen: Array<string> = [];
  let container = before;
  let lastInspect = 0;
  while (Date.now() - sentAt < timeoutMs) {
    const status = await traefikGet(KNOWN_HOST);
    const now = Date.now() - sentAt;
    if (seen.at(-1)?.startsWith(`${status} `) !== true) seen.push(`${status} at ${seconds(now)}`);
    if (!panelThroughTraefik(status) && downAt === undefined) downAt = now;
    if (panelThroughTraefik(status) && downAt !== undefined && upAt === undefined) upAt = now;
    if (Date.now() - lastInspect > 1_000) {
      container = await traefikContainer();
      lastInspect = Date.now();
    }
    const changed = container.id !== before.id || container.startedAt !== before.startedAt;
    if (
      changed &&
      container.running &&
      panelThroughTraefik(status) &&
      Date.now() - sentAt > 3_000
    ) {
      if (downAt !== undefined && upAt === undefined) upAt = now;
      break;
    }
    await sleep(200);
  }
  return { downAt, upAt, seen, container: await traefikContainer() };
};

const outageText = (outage: Outage, before: Container): string =>
  `the panel's route stopped answering ${outage.downAt === undefined ? "at no poll (every 0.2 s)" : `${seconds(outage.downAt)} after the request`} and answered again ${outage.upAt === undefined ? "never within the wait" : `${seconds(outage.upAt)} after it`} (statuses ${outage.seen.join(", ")}); Traefik's container ${outage.container.id === before.id ? "kept its id" : "is a new one"}, started again: ${yesNo(outage.container.startedAt !== before.startedAt)}, image ${code(outage.container.image)}, running: ${yesNo(outage.container.running)}`;

// ---------------------------------------------------------------------------
// Restoring the kept values.

const PANEL_FIELDS = ["host", "https", "certificateType", "letsEncryptEmail"] as const;

/**
 * Write back every kept value that differs and can be written: the panel
 * fields, the server IP, the three Traefik files, then Traefik's ports and
 * environment when a recreate is allowed. Restarts Traefik when it ran with
 * a changed \`traefik.yml\`, and when it does not route after the restore.
 * Returns what it wrote.
 */
const restore = async (before: Snapshot): Promise<ReadonlyArray<string>> => {
  const done: Array<string> = [];
  let now = await readState();
  const panelDiffers = PANEL_FIELDS.filter((name) => !jsonEqual(before.row[name], now.row[name]));
  // A host of null cannot be sent: "" is the nearest, and it removes dokploy.yml.
  const onlyNullHost =
    panelDiffers.length === 1 &&
    panelDiffers[0] === "host" &&
    before.row.host === null &&
    now.row.host === "";
  if (panelDiffers.length > 0 && !onlyNullHost) {
    ok(
      await call("POST", "settings.assignDomainServer", {
        host: typeof before.row.host === "string" ? before.row.host : "",
        certificateType: before.row.certificateType,
        https: before.row.https,
        letsEncryptEmail: before.row.letsEncryptEmail ?? null,
      }),
    );
    done.push("the panel host, HTTPS, certificate type and email");
  }
  if (before.row.serverIp !== now.row.serverIp && typeof before.row.serverIp === "string") {
    ok(await call("POST", "settings.updateServerIp", { serverIp: before.row.serverIp }));
    done.push("the server IP");
  }
  now = await readState();
  const setters: Record<FileName, string> = {
    main: "settings.updateTraefikConfig",
    dokploy: "settings.updateWebServerTraefikConfig",
    middlewares: "settings.updateMiddlewareTraefikConfig",
  };
  for (const name of FILE_NAMES) {
    const text = before.files[name];
    if (text !== null && text !== now.files[name]) {
      ok(await call("POST", setters[name], { traefikConfig: text }));
      done.push(FILES[name]);
    }
  }
  if (recreateAllowed && before.envKept) {
    if (!jsonEqual(before.ports, now.ports)) {
      const container = await traefikContainer();
      const sent = Date.now();
      ok(await call("POST", "settings.updateTraefikPorts", { additionalPorts: before.ports }));
      await followRestart(sent, container);
      done.push("Traefik's ports");
    }
    if (before.env !== (await readState()).env) {
      const container = await traefikContainer();
      const sent = Date.now();
      ok(await call("POST", "settings.writeTraefikEnv", { env: before.env }));
      await followRestart(sent, container);
      done.push("Traefik's environment");
    }
  }
  const routing = panelThroughTraefik(await traefikGet(KNOWN_HOST));
  if (mainRestartedChanged || !routing) {
    const container = await traefikContainer();
    const sent = Date.now();
    ok(await call("POST", "settings.reloadTraefik"));
    await followRestart(sent, container);
    mainRestartedChanged = false;
    done.push("a Traefik restart");
  }
  return done;
};

// ---------------------------------------------------------------------------
// Clean-up of what the run made.

/** Remove this run's applications, databases and projects, and every leftover named with the prefix. */
const sweep = async (): Promise<Record<string, number>> => {
  const removed: Record<string, number> = {};
  const count = (what: string, exchange: Exchange) => {
    if (exchange.status === 200) removed[what] = (removed[what] ?? 0) + 1;
  };
  for (const item of asArray((await call("GET", "project.all")).body)) {
    const id = field(item, "projectId");
    if (String(field(item, "name")).startsWith(PREFIX) && typeof id === "string") {
      trackedProjects.add(id);
    }
  }
  for (const projectId of trackedProjects) {
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const item of asArray(field(environment, "applications"))) {
        const id = field(item, "applicationId");
        if (typeof id === "string") trackedApps.add(id);
      }
      for (const item of asArray(field(environment, "postgres"))) {
        const id = field(item, "postgresId");
        if (typeof id === "string") trackedPostgres.add(id);
        const appName = field(item, "appName");
        if (typeof appName === "string") ownVolumes.add(`${appName}-data`);
      }
    }
  }
  for (const applicationId of trackedApps) {
    count("application", await call("POST", "application.delete", { applicationId }, LONG));
  }
  for (const postgresId of trackedPostgres) {
    count("database", await call("POST", "postgres.remove", { postgresId }, LONG));
  }
  for (const projectId of trackedProjects) {
    count("project", await call("POST", "project.remove", { projectId }));
  }
  // A volume can be removed once the database's task containers are gone.
  const deadline = Date.now() + 120_000;
  while (ownVolumes.size > 0 && Date.now() < deadline) {
    const names = new Set(
      asArray((await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
        String(field(volume, "Name")),
      ),
    );
    const left = [...ownVolumes].filter((name) => names.has(name));
    if (left.length === 0) break;
    for (const volumeName of left) {
      const result = await call("POST", "dockerVolume.removeVolume", { volumeName });
      if (result.status === 200) count("volume", result);
    }
    await sleep(3_000);
  }
  trackedProjects.clear();
  trackedApps.clear();
  trackedPostgres.clear();
  ownVolumes.clear();
  return removed;
};

const describeSwept = (swept: Record<string, number>): string =>
  Object.keys(swept).length === 0
    ? "nothing"
    : Object.entries(swept)
        .map(([what, count]) => `${count} ${what}(s)`)
        .join(", ");

/** Make a project and return its id and its default environment's id. */
const makeProject = async (name: string): Promise<{ projectId: string; environmentId: string }> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${name}-${suffix()}`,
      description: "disruptive settings probes",
    }),
  );
  const projectId = stringField(project.body, "project", "projectId");
  trackedProjects.add(projectId);
  return { projectId, environmentId: stringField(project.body, "environment", "environmentId") };
};

/** Make an application whose delete removes \`dynamic/<appName>.yml\`; return its id and that path. */
const makeApp = async (
  environmentId: string,
  name: string,
): Promise<{ applicationId: string; appName: string; path: string }> => {
  const app = ok(
    await call("POST", "application.create", {
      environmentId,
      name: `${PREFIX}${name}`,
      appName: `${PREFIX}${name}`,
      description: "disruptive settings probes",
    }),
  );
  const applicationId = stringField(app.body, "applicationId");
  trackedApps.add(applicationId);
  const appName = stringField(app.body, "appName");
  if (!appName.startsWith(PREFIX)) throw new Error("the application's appName lost the prefix.");
  const path = `${DYNAMIC_DIR}/${appName}.yml`;
  const existing = await call("GET", "settings.readTraefikFile", { path });
  if (existing.body !== null) throw new Error(`${path} exists before this run wrote it.`);
  ownTraefikPaths.add(path);
  return { applicationId, appName, path };
};

/** One router for \`host\`, sent to a closed port. */
const routeFile = (name: string, host: string): string =>
  [
    "http:",
    "  routers:",
    `    ${name}-router:`,
    `      rule: Host(\`${host}\`)`,
    `      service: ${name}-service`,
    "      entryPoints:",
    "        - web",
    "  services:",
    `    ${name}-service:`,
    "      loadBalancer:",
    "        servers:",
    `          - url: ${REFUSED_URL}`,
    "",
  ].join("\n");

// ---------------------------------------------------------------------------
// Part: reads.

const readsPart = async (): Promise<void> => {
  const S = "Before any write";
  const before = await keepSnapshot();
  const start = await liveness();
  const settings = await call("GET", "settings.getWebServerSettings");
  const settingsFx = fx(settings, PANEL_KEEP);
  const dedicated: Record<FileName, Exchange> = {
    main: await call("GET", "settings.readTraefikConfig"),
    dokploy: await call("GET", "settings.readWebServerTraefikConfig"),
    middlewares: await call("GET", "settings.readMiddlewareTraefikConfig"),
  };
  const raw: Record<FileName, Exchange> = {
    main: await call("GET", "settings.readTraefikFile", { path: FILES.main }),
    dokploy: await call("GET", "settings.readTraefikFile", { path: FILES.dokploy }),
    middlewares: await call("GET", "settings.readTraefikFile", { path: FILES.middlewares }),
  };
  const dedicatedFx = FILE_NAMES.map((name) => fx(dedicated[name], VALUE_KEEP));
  const rawFx = FILE_NAMES.map((name) => fx(raw[name], VALUE_KEEP, name));
  const same = FILE_NAMES.map(
    (name) => typeof dedicated[name].body === "string" && dedicated[name].body === raw[name].body,
  );
  row(
    "READ-1",
    "The dedicated reads `readTraefikConfig`, `readWebServerTraefikConfig` and `readMiddlewareTraefikConfig` return the text of `traefik.yml`, `dynamic/dokploy.yml` and `dynamic/middlewares.yml`, byte for byte what `readTraefikFile` reads at those paths.",
    "live and source",
    same,
    `Each pair equal: ${FILE_NAMES.map((name, index) => `${name} ${yesNo(same[index] ?? false)}`).join(", ")} (${dedicatedFx.join(", ")}; ${rawFx.join(", ")}). From source the dedicated reads call \`readMainConfig\` and \`readConfig(name)\`, which read \`/etc/dokploy/traefik/traefik.yml\` and \`dynamic/<name>.yml\` with \`readFileSync\` and answer \`null\` for a missing file (\`packages/server/src/utils/traefik/web-server.ts\`, \`application.ts\` \`readConfig\`).`,
  );

  const env = await call("GET", "settings.readTraefikEnv");
  const envText = typeof env.body === "string" ? env.body : "";
  const envFx = fx(withBody(env, { names: envNames(envText) }), ["$"]);
  const ports = await call("GET", "settings.getTraefikPorts");
  const portsFx = fx(ports, VALUE_KEEP);
  const dashboard = await call("GET", "settings.haveTraefikDashboardPortEnabled");
  const dashboardFx = fx(dashboard, VALUE_KEEP);
  const requests = await call("GET", "settings.haveActivateRequests");
  const requestsFx = fx(requests, VALUE_KEEP);
  const overview = await call("GET", "settings.getTraefikOverview", {}, LONG);
  const overviewFx = fx(overview, [
    ...ERROR_KEEP,
    "$.state",
    "$.image",
    "$.currentVersion",
    "$.recommendedVersion",
    "$.versionStatus",
  ]);
  const containerFx = fx(start.traefik.exchange, TRAEFIK_CONTAINER_KEEP, "traefik");
  const current = field(overview.body, "currentVersion");
  const pinned = field(overview.body, "recommendedVersion");
  row(
    "READ-2",
    "Traefik runs as a standalone container (`restart: always`) with `traefik.yml` and the dynamic directory bind-mounted from the host; the environment and published ports are read from the container, without 80 and 443.",
    "live and source",
    [
      start.traefik.exchange.status === 200,
      field(start.traefik.exchange.body, "HostConfig", "RestartPolicy", "Name") === "always",
      env.status === 200,
      ports.status === 200,
    ],
    `\`docker.getConfig\` on \`dokploy-traefik\`: image ${code(start.traefik.image)}, restart policy ${code(field(start.traefik.exchange.body, "HostConfig", "RestartPolicy", "Name"))}, binds ${code(field(start.traefik.exchange.body, "HostConfig", "Binds"))} (${containerFx}). \`readTraefikEnv\` ${env.status}: names ${list(envNames(envText).map(code))} (${envFx}); \`getTraefikPorts\` ${code(ports.body)} (${portsFx}); \`haveTraefikDashboardPortEnabled\` ${code(dashboard.body)} (${dashboardFx}); \`haveActivateRequests\` ${code(requests.body)} (${requestsFx}). From source \`readPorts\` drops ports 80 and 443 and \`readEnvironmentVariables\` joins \`Config.Env\` with newlines (\`packages/server/src/services/settings.ts\`).`,
  );
  row(
    "READ-3",
    "The running Traefik is not the version Dokploy v0.31.4 pins: every setter that recreates the container (`writeTraefikEnv`, `updateTraefikPorts`, `toggleDashboard`) starts `traefik:v<TRAEFIK_VERSION>`, so on this instance it changes Traefik's version.",
    "live and source",
    [typeof current === "string" && typeof pinned === "string" && current !== pinned],
    `\`getTraefikOverview\`: image ${code(field(overview.body, "image"))}, current ${code(current)}, pinned ${code(pinned)}, status ${code(field(overview.body, "versionStatus"))} (${overviewFx}). From source \`TRAEFIK_VERSION = process.env.TRAEFIK_VERSION || "3.7.19"\` and \`recreateStandaloneTraefik\` creates \`traefik:v\${TRAEFIK_VERSION}\` whatever image runs (\`packages/server/src/setup/traefik-setup.ts\` lines 28 and 68); the installer started a newer Traefik than the code pins.`,
  );

  const panelPort = await call("GET", "settings.getPanelPortStatus");
  const panelPortFx = fx(panelPort, [
    ...ERROR_KEEP,
    "$.enabled",
    "$.panelHost",
    "$.accessedViaPanelHost",
  ]);
  const ip = await call("GET", "settings.getIp");
  const ipFx = fx(withBody(ip, typeof ip.body), VALUE_KEEP, "type");
  const body = settings.body;
  row(
    "READ-4",
    "A fresh install has no panel host: `host` and `letsEncryptEmail` null, `https` false, `certificateType` `none`, port 3000 published, and `serverIp` set to the server's address at sign-up; `dynamic/dokploy.yml` routes only `dokploy.docker.localhost`.",
    "live and source",
    [
      field(body, "host") === null,
      field(body, "https") === false,
      field(body, "certificateType") === "none",
      field(panelPort.body, "enabled") === true,
      ip.body === field(body, "serverIp"),
      typeof before.files.dokploy === "string" && before.files.dokploy.includes(KNOWN_HOST),
    ],
    `Row: host ${code(field(body, "host"))}, https ${code(field(body, "https"))}, certificate ${code(field(body, "certificateType"))}, email ${code(field(body, "letsEncryptEmail"))} (${settingsFx}); \`getPanelPortStatus\` ${code(field(panelPort.body, "enabled"))}, panel host ${code(field(panelPort.body, "panelHost"))} (${panelPortFx}); \`getIp\` equals the row's \`serverIp\`: ${yesNo(ip.body === field(body, "serverIp"))}, value not recorded (${ipFx}). Traefik answered ${start.known} for ${code(KNOWN_HOST)}, the same route as the panel port's ${start.panel}. From source \`serverIp\` is set from \`getPublicIpWithFallback()\` when the first user signs up (\`packages/server/src/lib/auth.ts\`), and \`createDefaultServerTraefikConfig\` writes \`dokploy.yml\` only when it is missing.`,
  );

  const metrics = await call("GET", "user.getMetricsToken");
  const metricsFx = fx(withBody(metrics, { keys: Object.keys((metrics.body ?? {}) as object) }), [
    "$",
  ]);
  const server = field(body, "metricsConfig", "server");
  row(
    "READ-5",
    "Fresh monitoring is the column default: no token, no cron job, no callback, no `dokploy-monitoring` container; `getWebServerSettings` (owner or admin) and `user.getMetricsToken` (`monitoring.read`) both return `metricsConfig` with the token in it.",
    "live and source",
    [
      field(server, "token") === "",
      field(server, "cronJob") === "",
      field(server, "urlCallback") === "",
      before.monitoring.length === 0,
      metrics.status === 200 && field(metrics.body, "metricsConfig") !== undefined,
    ],
    `Row \`metricsConfig.server\`: port ${code(field(server, "port"))}, refresh ${code(field(server, "refreshRate"))}, retention ${code(field(server, "retentionDays"))}, cron ${code(field(server, "cronJob"))}, callback ${code(field(server, "urlCallback"))}, token empty: ${yesNo(field(server, "token") === "")} (${settingsFx}). Monitoring containers: ${list(before.monitoring.map(code))}. \`user.getMetricsToken\` ${answer(metrics)} with keys ${keysOf(metrics.body)} (${metricsFx}): it adds \`serverIp\`. From source a member who is not owner or admin gets the token blanked from \`getWebServerSettings\` but not from \`getMetricsToken\`, which needs only \`monitoring.read\` (\`apps/dokploy/server/api/routers/user.ts\`).`,
  );
  note(
    S,
    "The kept copy",
    `Kept in ${code(BEFORE_PATH)}, mode 600: the settings row (\`updatedAt\` aside, monitoring token as a hash), the three files (${FILE_NAMES.map((name) => `${name} ${before.files[name] === null ? "missing" : `${Buffer.byteLength(before.files[name] ?? "")} bytes`}`).join(", ")}), \`acme.json\` as ${code(before.acme)}, Traefik's environment (${before.envKept ? "kept" : "a hash: a name looks like a credential"}), ports ${code(before.ports)}, dashboard ${code(before.dashboard)}, access log ${code(before.requests)}, image ${code(before.traefikImage)}, monitoring containers ${list(before.monitoring.map(code))}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: the dynamic files.

/** \`text\` with one more router, for \`host\`, to the panel's own service. */
const withPanelRouter = (text: string, name: string, host: string): string => {
  const config = parse(text) as Record<string, Record<string, Record<string, unknown>>>;
  const routers = config.http?.routers;
  if (routers === undefined) throw new Error("dokploy.yml has no routers.");
  routers[name] = {
    rule: `Host(\`${host}\`)`,
    service: "dokploy-service-app",
    entryPoints: ["web"],
  };
  return stringify(config);
};

const filesPart = async (): Promise<void> => {
  const S = "Dynamic files";
  const before = await keepSnapshot();
  const start = await liveness();
  const d0 = before.files.dokploy;
  const m0 = before.files.middlewares;
  if (d0 === null || m0 === null) throw new Error("dokploy.yml or middlewares.yml is missing.");
  try {
    // The panel's file, by its setter, then by the raw file write.
    const extraHost = `${PREFIX}web.invalid`;
    const withExtra = withPanelRouter(d0, `${PREFIX}router`, extraHost);
    const hostBefore = await traefikGet(extraHost);
    const written = await call("POST", "settings.updateWebServerTraefikConfig", {
      traefikConfig: withExtra,
    });
    const writtenFx = fx(written, VALUE_KEEP, "extra-router");
    const readBack = await call("GET", "settings.readWebServerTraefikConfig");
    const readBackFx = fx(readBack, VALUE_KEEP, "extra-router");
    const rawRead = await call("GET", "settings.readTraefikFile", { path: FILES.dokploy });
    const served = await waitRoute(extraHost, panelThroughTraefik);
    const afterWrite = await liveness();
    const rawBack = await call("POST", "settings.updateTraefikFile", {
      path: FILES.dokploy,
      traefikConfig: d0,
    });
    const rawBackFx = fx(rawBack, VALUE_KEEP, "dokploy-back");
    const readAfterRaw = await call("GET", "settings.readWebServerTraefikConfig");
    const readAfterRawFx = fx(readAfterRaw, VALUE_KEEP, "after-raw-write");
    const gone = await waitRoute(extraHost, (status) => status === 404);
    const afterRaw = await liveness();
    row(
      "FILE-1",
      "`updateWebServerTraefikConfig` writes `dynamic/dokploy.yml` whole, as sent, and answers `true`; Traefik applies it within seconds without a restart; `updateTraefikFile` on the same path writes the same file, so the last writer wins and each read shows the other's bytes.",
      "live and source",
      [
        written.status === 200 && written.body === true,
        readBack.body === withExtra && rawRead.body === withExtra,
        served !== undefined,
        rawBack.status === 200 && readAfterRaw.body === d0,
        gone !== undefined,
        afterRaw.traefik.startedAt === start.traefik.startedAt,
      ],
      `Before the write Traefik answered ${hostBefore} for ${code(extraHost)}. The file with one more router for it, to the panel's service: ${answer(written)} (${writtenFx}); \`readWebServerTraefikConfig\` returned the bytes sent: ${yesNo(readBack.body === withExtra)} (${readBackFx}), and so did \`readTraefikFile\`: ${yesNo(rawRead.body === withExtra)}; the host reached the panel ${waited(served)}; ${livenessText(start, afterWrite)}. \`updateTraefikFile\` with the kept bytes: ${answer(rawBack)} (${rawBackFx}); the dedicated read then returned them: ${yesNo(readAfterRaw.body === d0)} (${readAfterRawFx}); the host answered 404 ${waited(gone)}; ${livenessText(start, afterRaw)}. From source both setters end in \`fs.writeFileSync\` on \`dynamic/dokploy.yml\`, and Traefik's file provider watches the directory.`,
    );

    const midText = `${m0}${COMMENT}`;
    const midWritten = await call("POST", "settings.updateMiddlewareTraefikConfig", {
      traefikConfig: midText,
    });
    const midWrittenFx = fx(midWritten, VALUE_KEEP, "comment");
    const midRead = await call("GET", "settings.readMiddlewareTraefikConfig");
    const midReadFx = fx(midRead, VALUE_KEEP, "comment");
    const midRaw = await call("GET", "settings.readTraefikFile", { path: FILES.middlewares });
    const midBack = await call("POST", "settings.updateMiddlewareTraefikConfig", {
      traefikConfig: m0,
    });
    const midBackFx = fx(midBack, VALUE_KEEP, "restore");
    const midReadBack = await call("GET", "settings.readMiddlewareTraefikConfig");
    const empty = await call("POST", "settings.updateWebServerTraefikConfig", {
      traefikConfig: "",
    });
    const emptyFx = fx(empty, VALIDATION_KEEP, "empty");
    const afterEmpty = await call("GET", "settings.readWebServerTraefikConfig");
    row(
      "FILE-2",
      "`updateMiddlewareTraefikConfig` writes `dynamic/middlewares.yml` the same way, comments and all; the dedicated setters refuse an empty text and have no other check, and no operation removes or resets either file.",
      "live and source",
      [
        midWritten.status === 200 && midRead.body === midText && midRaw.body === midText,
        midBack.status === 200 && midReadBack.body === m0,
        empty.status === 400 && afterEmpty.body === d0,
      ],
      `With a comment line appended: ${answer(midWritten)} (${midWrittenFx}); both reads returned the bytes sent: ${yesNo(midRead.body === midText)}, ${yesNo(midRaw.body === midText)} (${midReadFx}). The kept bytes written back: ${answer(midBack)} (${midBackFx}), read back equal: ${yesNo(midReadBack.body === m0)}. An empty \`dokploy.yml\`: ${answer(empty)}, failing ${failedFields(empty)} (${emptyFx}); the file kept its bytes: ${yesNo(afterEmpty.body === d0)}. From source \`apiTraefikConfig\` is \`{ traefikConfig: z.string().min(1) }\`; \`writeConfig\` logs and swallows a failed write and the handler answers \`true\`.`,
    );

    // A broken file of the probe's own beside a good one.
    const { environmentId } = await makeProject("files");
    const bad = await makeApp(environmentId, "broken");
    const good = await makeApp(environmentId, "good");
    const goodOne = `${good.appName}-one.invalid`;
    const goodTwo = `${good.appName}-two.invalid`;
    const badHost = `${bad.appName}.invalid`;
    ok(
      await call("POST", "settings.updateTraefikFile", {
        path: good.path,
        traefikConfig: routeFile(good.appName, goodOne),
      }),
    );
    const firstServed = await waitRoute(goodOne, (status) => status === 502);
    const broken = await call("POST", "settings.updateTraefikFile", {
      path: bad.path,
      traefikConfig: BROKEN_DYNAMIC,
    });
    const brokenFx = fx(broken, VALUE_KEEP, "broken");
    const brokenRead = await call("GET", "settings.readTraefikFile", { path: bad.path });
    await sleep(5_000);
    const knownWhileBroken = await traefikGet(KNOWN_HOST);
    const oneWhileBroken = await traefikGet(goodOne);
    ok(
      await call("POST", "settings.updateTraefikFile", {
        path: good.path,
        traefikConfig: routeFile(good.appName, goodTwo),
      }),
    );
    const twoWhileBroken = await waitRoute(goodTwo, (status) => status === 502, 20_000);
    const oneAfterMove = await traefikGet(goodOne);
    ok(
      await call("POST", "settings.updateTraefikFile", {
        path: bad.path,
        traefikConfig: routeFile(bad.appName, badHost),
      }),
    );
    const twoAfterFix = await waitRoute(goodTwo, (status) => status === 502);
    const badAfterFix = await waitRoute(badHost, (status) => status === 502);
    const oneAfterFix = await waitRoute(goodOne, (status) => status === 404);
    const afterBroken = await liveness();
    row(
      "FILE-3",
      "A dynamic file Traefik cannot parse is accepted with `true` and freezes the whole file provider: routes already loaded keep working, but no change to any other dynamic file applies until the broken file is fixed.",
      "live",
      [
        broken.status === 200 && broken.body === true && brokenRead.body === BROKEN_DYNAMIC,
        panelThroughTraefik(knownWhileBroken) && oneWhileBroken === 502,
        twoWhileBroken === undefined,
        twoAfterFix !== undefined,
      ],
      `The probe's file for ${code(goodOne)} was served (502, a closed port) ${waited(firstServed)}. A second file of its own with YAML that does not parse: ${answer(broken)} (${brokenFx}), read back as sent: ${yesNo(brokenRead.body === BROKEN_DYNAMIC)}. Five seconds later Traefik answered ${knownWhileBroken} for the panel's host and ${oneWhileBroken} for ${code(goodOne)}. The good file moved to ${code(goodTwo)}: that host answered 502 ${waited(twoWhileBroken, 20_000)}, and the old host then answered ${oneAfterMove}. Once the broken file held a valid route, ${code(goodTwo)} answered 502 ${waited(twoAfterFix)}, the fixed file's host ${waited(badAfterFix)}, and ${code(goodOne)} 404 ${waited(oneAfterFix)}; ${livenessText(start, afterBroken)}.`,
    );
    const deleted = await call(
      "POST",
      "application.delete",
      { applicationId: bad.applicationId },
      LONG,
    );
    trackedApps.delete(bad.applicationId);
    const deletedGood = await call(
      "POST",
      "application.delete",
      { applicationId: good.applicationId },
      LONG,
    );
    trackedApps.delete(good.applicationId);
    const leftBad = await call("GET", "settings.readTraefikFile", { path: bad.path });
    const leftGood = await call("GET", "settings.readTraefikFile", { path: good.path });
    note(
      S,
      "The probe's files",
      `\`application.delete\` ${answer(deleted)} and ${answer(deletedGood)}; the two files then read ${code(leftBad.body)} and ${code(leftGood.body)}.`,
    );
  } finally {
    ownTraefikPaths.clear();
    const restored = await restore(before);
    if (restored.length > 0) note(S, "Written back in finally", list(restored.map(code)));
  }
  const end = await liveness(60_000);
  note(S, "After the part", `${livenessText(start, end)}.`);
};

// ---------------------------------------------------------------------------
// Part: the panel's host, HTTPS, certificate and server IP.

const PANEL_HOST = `${PREFIX}panel.invalid`;
const PANEL_HOST_MOVED = `${PREFIX}panel-moved.invalid`;
const PANEL_EMAIL = `${PREFIX}acme@example.invalid`;
const MADE_UP_SERVER_IP = "192.0.2.10";

interface DokployFile {
  readonly text: string | null;
  readonly routers: ReadonlyArray<string>;
  readonly rules: ReadonlyArray<string>;
  readonly webMiddlewares: unknown;
  readonly secureTls: unknown;
}

const readDokployFile = async (): Promise<{ exchange: Exchange; file: DokployFile }> => {
  const exchange = await call("GET", "settings.readWebServerTraefikConfig");
  const text = typeof exchange.body === "string" ? exchange.body : null;
  const config = text === null ? undefined : (parse(text) as unknown);
  const routers = (field(config, "http", "routers") ?? {}) as Record<string, unknown>;
  return {
    exchange,
    file: {
      text,
      routers: Object.keys(routers),
      rules: Object.values(routers).map((router) => String(field(router, "rule"))),
      webMiddlewares: field(routers, "dokploy-router-app", "middlewares"),
      secureTls: field(routers, "dokploy-router-app-secure", "tls"),
    },
  };
};

const dokployText = (file: DokployFile): string =>
  file.text === null
    ? "no file"
    : `routers ${list(file.routers.map(code))} with rules ${list(file.rules.map(code))}, web middlewares ${code(file.webMiddlewares)}, secure TLS ${code(file.secureTls)}`;

/** \`traefik.yml\` parsed: the ACME email and whether the text is what \`yaml\` would write. */
/** A parsed YAML object without one top-level key. */
const without = (text: string, key: string): unknown => {
  const { [key]: _dropped, ...rest } = (parse(text) ?? {}) as Record<string, unknown>;
  return rest;
};

const mainText = (text: string | null, kept: string | null): string => {
  if (text === null) return "no file";
  const email = field(parse(text), "certificatesResolvers", "letsencrypt", "acme", "email");
  return `email ${code(email)}, the kept bytes: ${yesNo(text === kept)}, equal to the kept file once both are parsed apart from the email: ${yesNo(
    jsonEqual(without(text, "certificatesResolvers"), without(kept ?? "", "certificatesResolvers")),
  )}`;
};

const panelPart = async (): Promise<void> => {
  const S = "Panel identity";
  const before = await keepSnapshot();
  const start = await liveness();
  const keptIp = before.row.serverIp;
  try {
    // The server IP.
    const ipSet = await call("POST", "settings.updateServerIp", { serverIp: MADE_UP_SERVER_IP });
    const ipSetFx = fx(ipSet, [...PANEL_KEEP, "$.serverIp"], "made-up");
    const ipRead = await call("GET", "settings.getIp");
    const ipReadFx = fx(ipRead, VALUE_KEEP, "made-up");
    const afterIp = await liveness();
    const ipBack = await call("POST", "settings.updateServerIp", {
      serverIp: typeof keptIp === "string" ? keptIp : "",
    });
    const ipBackFx = fx(
      withRequest(ipBack, { serverIp: "<the kept address>" }),
      PANEL_KEEP,
      "restore",
    );
    const ipReadBack = await call("GET", "settings.getIp");
    row(
      "PANEL-1",
      "`updateServerIp` stores any string as `serverIp` and answers the whole settings row, `sshPrivateKey` and the monitoring token included; it touches no file and restarts nothing, and writing the kept value back restores it exactly.",
      "live and source",
      [
        ipSet.status === 200 && field(ipSet.body, "serverIp") === MADE_UP_SERVER_IP,
        ipRead.body === MADE_UP_SERVER_IP,
        "sshPrivateKey" in ((ipSet.body ?? {}) as object),
        ipBack.status === 200 && ipReadBack.body === keptIp,
        afterIp.traefik.startedAt === start.traefik.startedAt,
      ],
      `A documentation address: ${answer(ipSet)} with keys ${keysOf(ipSet.body)} (${ipSetFx}); \`getIp\` then ${code(ipRead.body)} (${ipReadFx}); ${livenessText(start, afterIp)}. The kept address written back: ${answer(ipBack)} (${ipBackFx}); \`getIp\` equal to it: ${yesNo(ipReadBack.body === keptIp)}. From source the input is \`z.object({ serverIp: z.string() })\`, the handler answers \`updateWebServerSettings\`'s returned row, and \`serverIp\` feeds Better Auth's trusted origin \`http://<ip>:3000\`, the canonical origin when no host is set, template and preview domains, and the monitoring callback (\`packages/server/src/lib/auth.ts\`, \`services/domain.ts\`, \`services/admin.ts\`).`,
    );

    // A host of null.
    const nullHost = await call("POST", "settings.assignDomainServer", {
      host: null,
      certificateType: "none",
    });
    const nullHostFx = fx(nullHost, VALIDATION_KEEP, "null-host");

    // A host, HTTP only.
    const acmeBefore = await acmeState();
    const sent = Date.now();
    const assigned = await call("POST", "settings.assignDomainServer", {
      host: PANEL_HOST,
      certificateType: "none",
      https: false,
    });
    const assignedMs = Date.now() - sent;
    const assignedFx = fx(assigned, PANEL_KEEP, "http");
    const { exchange: fileHttp, file: httpFile } = await readDokployFile();
    const fileHttpFx = fx(fileHttp, VALUE_KEEP, "http");
    const hostServed = await waitRoute(PANEL_HOST, panelThroughTraefik);
    const knownGone = await waitRoute(KNOWN_HOST, (status) => status === 404);
    const panelHttp = await panelGet();
    const userHttp = (await client.call("GET", "user.get")).status;
    const mainHttp = await readFile("main");
    const portStatus = await call("GET", "settings.getPanelPortStatus");
    const portStatusFx = fx(portStatus, [...ERROR_KEEP, "$.enabled", "$.panelHost"], "http");
    const httpContainer = await traefikContainer();
    row(
      "PANEL-2",
      "`assignDomainServer` with a host writes the row, then loads `dynamic/dokploy.yml`, sets the panel's routers from the row and writes it back through `yaml`, keeping other routers: the panel router's rule becomes `Host(<host>)` in place of `dokploy.docker.localhost`, so the fresh-install route stops; Traefik routes the new host to the panel within seconds without a restart, and the panel's own port keeps answering.",
      "live and source",
      [
        assigned.status === 200 && field(assigned.body, "host") === PANEL_HOST,
        httpFile.rules.some((rule) => rule.includes(PANEL_HOST)) &&
          !httpFile.rules.some((rule) => rule.includes(KNOWN_HOST)),
        hostServed !== undefined,
        knownGone !== undefined,
        panelHttp > 0 && panelHttp < 500 && userHttp === 200,
        mainHttp === before.files.main,
        httpContainer.startedAt === start.traefik.startedAt,
      ],
      `\`host: null\`: ${answer(nullHost)}, failing ${failedFields(nullHost)} (${nullHostFx}). Host ${code(PANEL_HOST)}, certificate \`none\`, HTTPS off: ${answer(assigned)} after ${seconds(assignedMs)}, the whole row (${assignedFx}). \`dokploy.yml\` then has ${dokployText(httpFile)} (${fileHttpFx}). Traefik routed the new host to the panel ${waited(hostServed)} and answered 404 for ${code(KNOWN_HOST)} ${waited(knownGone)}; the panel port answered ${panelHttp} and \`user.get\` ${userHttp}; \`traefik.yml\` unchanged: ${yesNo(mainHttp === before.files.main)}; Traefik restarted: ${yesNo(httpContainer.startedAt !== start.traefik.startedAt)}. \`getPanelPortStatus\` panel host ${code(field(portStatus.body, "panelHost"))} (${portStatusFx}). \`acme.json\` ${acmeBefore === (await acmeState()) ? "unchanged" : "changed"}. From source the handler refuses a changed host while port 3000 is not published, writes the row, then runs \`updateServerTraefik\` before it answers; that logs and swallows a failed write, removes the file in the background when the host is empty, and throws on a \`dokploy.yml\` that does not parse. With an email \`updateLetsEncryptEmail\` rewrites \`traefik.yml\` and throws on failure, after the row is written (\`apps/dokploy/server/api/routers/settings.ts\` \`assignDomainServer\`, \`packages/server/src/utils/traefik/web-server.ts\`).`,
    );

    // HTTPS with no certificate resolver of its own.
    const https = await call("POST", "settings.assignDomainServer", {
      host: PANEL_HOST,
      certificateType: "none",
      https: true,
    });
    const httpsFx = fx(https, PANEL_KEEP, "https-none");
    const { exchange: fileHttps, file: httpsFile } = await readDokployFile();
    const fileHttpsFx = fx(fileHttps, VALUE_KEEP, "https-none");
    const redirected = await waitRoute(PANEL_HOST, (status) => status === 301 || status === 308);
    const redirect = await traefikAnswer(PANEL_HOST);
    await sleep(3_000);
    const acmeHttps = await acmeState();
    const acmeHttpsShape = await acmeShape();

    // Let's Encrypt and an email.
    const encrypt = await call("POST", "settings.assignDomainServer", {
      host: PANEL_HOST,
      certificateType: "letsencrypt",
      https: true,
      letsEncryptEmail: PANEL_EMAIL,
    });
    const encryptFx = fx(encrypt, PANEL_KEEP, "letsencrypt");
    const { exchange: fileEncrypt, file: encryptFile } = await readDokployFile();
    const fileEncryptFx = fx(fileEncrypt, VALUE_KEEP, "letsencrypt");
    const mainEncrypt = await call("GET", "settings.readTraefikConfig");
    const mainEncryptFx = fx(mainEncrypt, VALUE_KEEP, "letsencrypt");
    const mainEncryptText = typeof mainEncrypt.body === "string" ? mainEncrypt.body : null;
    const encryptContainer = await traefikContainer();
    row(
      "PANEL-3",
      "With HTTPS on, the file gains `dokploy-router-app-secure` on `websecure` and the web router redirects to HTTPS; certificate `letsencrypt` adds `tls.certResolver: letsencrypt` to that router; an email rewrites `traefik.yml` through `yaml`, which applies only when Traefik restarts.",
      "live and source",
      [
        httpsFile.routers.includes("dokploy-router-app-secure"),
        jsonEqual(httpsFile.webMiddlewares, ["redirect-to-https"]),
        redirected !== undefined,
        jsonEqual(encryptFile.secureTls, { certResolver: "letsencrypt" }),
        field(
          parse(mainEncryptText ?? ""),
          "certificatesResolvers",
          "letsencrypt",
          "acme",
          "email",
        ) === PANEL_EMAIL,
        encryptContainer.startedAt === start.traefik.startedAt,
      ],
      `HTTPS on, certificate \`none\`: ${answer(https)} (${httpsFx}); \`dokploy.yml\` has ${dokployText(httpsFile)} (${fileHttpsFx}); plain HTTP to the host answered ${redirect.status} to ${code(redirect.location)} ${waited(redirected)}. \`acme.json\` before ${code(acmeBefore)}, after ${code(acmeHttps)}: the entry point \`websecure\` in the kept \`traefik.yml\` sets \`certResolver: letsencrypt\` for every router on it, so a router without TLS of its own still asks Let's Encrypt for a certificate, which it cannot get for \`.invalid\`. Certificate \`letsencrypt\` with an \`.invalid\` email: ${answer(encrypt)} (${encryptFx}); \`dokploy.yml\` has ${dokployText(encryptFile)} (${fileEncryptFx}); \`traefik.yml\` has ${mainText(mainEncryptText, before.files.main)} (${mainEncryptFx}); Traefik restarted: ${yesNo(encryptContainer.startedAt !== start.traefik.startedAt)}. From source \`updateLetsEncryptEmail\` parses and \`stringify\`s the whole file, and Traefik reads \`traefik.yml\` only when it starts.`,
    );

    note(
      S,
      "What Traefik asked Let's Encrypt for",
      `With HTTPS on and certificate \`none\`, \`acme.json\` held ${acmeHttpsShape}: Traefik registered an account with the email in the running \`traefik.yml\` and kept no certificate, since Let's Encrypt refuses \`.invalid\` names. From source \`apiTraefikConfig\` needs at least one character, so no setter writes the empty file back, and the kept copy holds only its size and hash.`,
    );

    // Another host while HTTPS is on.
    const moved = await call("POST", "settings.assignDomainServer", {
      host: PANEL_HOST_MOVED,
      certificateType: "letsencrypt",
      https: true,
      letsEncryptEmail: PANEL_EMAIL,
    });
    const movedFx = fx(moved, PANEL_KEEP, "moved");
    const { file: movedFile } = await readDokployFile();
    const movedServed = await waitRoute(
      PANEL_HOST_MOVED,
      (status) => status === 301 || status === 308,
    );
    const oldGone = await waitRoute(PANEL_HOST, (status) => status === 404);
    note(
      S,
      "Another host",
      `${answer(moved)} (${movedFx}); \`dokploy.yml\` has ${dokployText(movedFile)}; the new host redirected ${waited(movedServed)} and the old one answered 404 ${waited(oldGone)}. Both routers are rewritten in place.`,
    );

    // The way back.
    const back = await call("POST", "settings.assignDomainServer", {
      host: "",
      certificateType: "none",
      https: false,
      letsEncryptEmail: null,
    });
    const backFx = fx(back, PANEL_KEEP, "empty-host");
    const { exchange: fileBack, file: backFile } = await readDokployFile();
    const fileBackFx = fx(fileBack, VALUE_KEEP, "empty-host");
    const knownAfterBack = await traefikGet(KNOWN_HOST);
    const movedAfterBack = await waitRoute(PANEL_HOST_MOVED, (status) => status === 404);
    const panelBack = await panelGet();
    const fileWritten = await call("POST", "settings.updateWebServerTraefikConfig", {
      traefikConfig: before.files.dokploy ?? "",
    });
    const fileWrittenFx = fx(fileWritten, VALUE_KEEP, "restore");
    const mainWritten = await call("POST", "settings.updateTraefikConfig", {
      traefikConfig: before.files.main ?? "",
    });
    const mainWrittenFx = fx(mainWritten, VALUE_KEEP, "restore");
    const knownBack = await waitRoute(KNOWN_HOST, panelThroughTraefik);
    const rowBack = ok(await call("GET", "settings.getWebServerSettings"));
    const rowBackFx = fx(rowBack, PANEL_KEEP, "restored");
    const stateBack = await readState();
    const left = differences(before, stateBack);
    row(
      "PANEL-4",
      'There is no way back to a host of `null`: the nearest is `assignDomainServer` with host `""`, HTTPS off, certificate `none` and email `null`, which deletes `dynamic/dokploy.yml` (so the fresh-install route goes too), after which `updateWebServerTraefikConfig` and `updateTraefikConfig` put the kept files back; the row keeps `host: ""`, which every reader treats like `null`. `acme.json` cannot be emptied again: the setters refuse an empty text.',
      "live and source",
      [
        nullHost.status === 400,
        back.status === 200 && field(back.body, "host") === "",
        backFile.text === null,
        fileWritten.status === 200 && mainWritten.status === 200,
        knownBack !== undefined,
        // Only what this part writes: the panel fields, the server IP and the files.
        jsonEqual(
          left.filter(
            (name) =>
              PANEL_FIELDS.some((field) => name === `row.${field}`) ||
              name === "row.serverIp" ||
              name.startsWith("file "),
          ),
          ["row.host"],
        ),
      ],
      `Host \`""\`: ${answer(back)}, host ${code(field(back.body, "host"))}, HTTPS ${code(field(back.body, "https"))}, email ${code(field(back.body, "letsEncryptEmail"))} (${backFx}); \`readWebServerTraefikConfig\` then ${dokployText(backFile)} (${fileBackFx}); Traefik answered ${knownAfterBack} for ${code(KNOWN_HOST)}, 404 for the moved host ${waited(movedAfterBack)}, and the panel port ${panelBack}. The kept \`dokploy.yml\`: ${answer(fileWritten)} (${fileWrittenFx}); the kept \`traefik.yml\`: ${answer(mainWritten)} (${mainWrittenFx}); the fresh-install route answered again ${waited(knownBack)}. The row then read host ${code(field(rowBack.body, "host"))}, HTTPS ${code(field(rowBack.body, "https"))}, certificate ${code(field(rowBack.body, "certificateType"))}, email ${code(field(rowBack.body, "letsEncryptEmail"))} (${rowBackFx}). What still differs from the kept copy: ${list(left.map(code))}. From source the input is \`host: z.string()\` and \`updateServerTraefik\` calls \`removeTraefikConfig("dokploy")\` when the host is empty; Better Auth and \`getPanelPortStatus\` test the host for truth, so \`""\` acts as \`null\`.`,
    );
  } finally {
    const restored = await restore(before);
    if (restored.length > 0) {
      note(S, "Written back in finally", list(restored.map(code)));
    }
  }
  const end = await liveness(60_000);
  note(S, "After the part", `${livenessText(start, end)}.`);
};

// ---------------------------------------------------------------------------
// Part: traefik.yml, the access log and restarts.

const mainPart = async (): Promise<void> => {
  const S = "Main file and restarts";
  const before = await keepSnapshot();
  const start = await liveness();
  const t0 = before.files.main;
  if (t0 === null) throw new Error("traefik.yml is missing.");
  try {
    // A raw edit by the dedicated setter.
    const commented = `${t0}${COMMENT}`;
    const written = await call("POST", "settings.updateTraefikConfig", {
      traefikConfig: commented,
    });
    const writtenFx = fx(written, VALUE_KEEP, "comment");
    const readBack = await call("GET", "settings.readTraefikConfig");
    const readBackFx = fx(readBack, VALUE_KEEP, "comment");
    const afterWrite = await liveness();

    // The access log toggle on top of it.
    const requestsOn = await call("POST", "settings.toggleRequests", { enable: true });
    const requestsOnFx = fx(requestsOn, VALUE_KEEP, "on");
    const mainOn = await readFile("main");
    const haveOn = await call("GET", "settings.haveActivateRequests");
    const haveOnFx = fx(haveOn, VALUE_KEEP, "on");
    const logBefore = await call("GET", "settings.readTraefikFile", { path: ACCESS_LOG });
    row(
      "MAIN-1",
      "`updateTraefikConfig` writes `traefik.yml` whole, as sent, and answers `true` without restarting Traefik; `toggleRequests` parses the file and writes it back through `yaml`, so it drops comments and formatting and adds or removes only `accessLog`; neither applies until Traefik restarts.",
      "live and source",
      [
        written.status === 200 && written.body === true && readBack.body === commented,
        afterWrite.traefik.startedAt === start.traefik.startedAt,
        requestsOn.status === 200 && haveOn.body === true,
        mainOn !== null && !mainOn.includes(COMMENT.trim()),
        jsonEqual(field(parse(mainOn ?? ""), "accessLog", "filePath"), ACCESS_LOG),
      ],
      `The kept file with a comment line: ${answer(written)} (${writtenFx}); read back as sent: ${yesNo(readBack.body === commented)} (${readBackFx}); ${livenessText(start, afterWrite)}. \`toggleRequests\` on: ${answer(requestsOn)} (${requestsOnFx}); \`haveActivateRequests\` ${code(haveOn.body)} (${haveOnFx}); the comment survived: ${yesNo(mainOn?.includes(COMMENT.trim()) === true)}; \`accessLog\` ${code(field(parse(mainOn ?? ""), "accessLog"))}; the file equals the kept one once both are parsed, \`accessLog\` aside: ${yesNo(jsonEqual(without(mainOn ?? "", "accessLog"), parse(t0)))}; \`access.log\` existed before a restart: ${yesNo(typeof logBefore.body === "string")}. From source \`writeMainConfig\` logs and swallows a failed write, and \`toggleRequests\` answers \`false\` when the file is missing.`,
    );

    // A restart with the access log on.
    const restartFrom = await traefikContainer();
    const sentAt = Date.now();
    const reload = await call("POST", "settings.reloadTraefik");
    const reloadMs = Date.now() - sentAt;
    mainRestartedChanged = true;
    const reloadFx = fx(reload, VALUE_KEEP);
    const restarted = await followRestart(sentAt, restartFrom);
    await traefikGet(KNOWN_HOST);
    await sleep(2_000);
    const logAfter = await call("GET", "settings.readTraefikFile", { path: ACCESS_LOG });
    const logFx = fx(
      withBody(logAfter, typeof logAfter.body === "string" ? "a string" : logAfter.body),
      VALUE_KEEP,
      "access-log",
    );
    const afterRestart = await liveness(30_000);
    row(
      "MAIN-2",
      "`reloadTraefik` answers `true` at once and restarts the same container in the background (`docker restart`); every route stops for a few seconds; the restart is what applies `traefik.yml`, as the access log appearing shows.",
      "live and source",
      [
        reload.status === 200 && reload.body === true,
        reloadMs < 5_000,
        restarted.container.id === restartFrom.id &&
          restarted.container.startedAt !== restartFrom.startedAt,
        restarted.upAt !== undefined || restarted.downAt === undefined,
        typeof logAfter.body === "string",
      ],
      `${answer(reload)} after ${seconds(reloadMs)} (${reloadFx}); ${outageText(restarted, restartFrom)}. \`dynamic/access.log\` after the restart: ${answer(logAfter)} (${logFx}); ${livenessText(start, afterRestart)}. From source the handler calls \`reloadDockerResource("dokploy-traefik")\` without awaiting it, which runs \`docker restart\` for a standalone container and \`docker service update --force\` for a service; a failure is only logged.`,
    );

    // Access log off, then the kept bytes by the raw file write.
    const requestsOff = await call("POST", "settings.toggleRequests", { enable: false });
    const requestsOffFx = fx(requestsOff, VALUE_KEEP, "off");
    const mainOff = await readFile("main");
    const haveOff = await call("GET", "settings.haveActivateRequests");
    const rawBack = await call("POST", "settings.updateTraefikFile", {
      path: FILES.main,
      traefikConfig: t0,
    });
    const rawBackFx = fx(rawBack, VALUE_KEEP, "main-back");
    const readAfterRaw = await call("GET", "settings.readTraefikConfig");
    note(
      S,
      "Access log off and the raw write",
      `\`toggleRequests\` off: ${answer(requestsOff)} (${requestsOffFx}); \`haveActivateRequests\` ${code(haveOff.body)}; the file then equals the kept bytes: ${yesNo(mainOff === t0)}, and the kept file is what \`yaml\` writes from its own parse: ${yesNo(stringify(parse(t0)) === t0)}. \`updateTraefikFile\` on \`traefik.yml\` with the kept bytes: ${answer(rawBack)} (${rawBackFx}); \`readTraefikConfig\` then returned them: ${yesNo(readAfterRaw.body === t0)}. The raw write and the dedicated setter write the same file.`,
    );

    // A main file Traefik cannot read.
    const broken = `${t0}${PREFIX}broken: [unclosed\n`;
    const brokenWritten = await call("POST", "settings.updateTraefikConfig", {
      traefikConfig: broken,
    });
    const brokenFx = fx(brokenWritten, VALUE_KEEP, "broken");
    const brokenRead = await call("GET", "settings.readTraefikConfig");
    const haveBroken = await call("GET", "settings.haveActivateRequests");
    const haveBrokenFx = fx(haveBroken, ERROR_KEEP, "broken");
    const toggleBroken = await call("POST", "settings.toggleRequests", { enable: true });
    const toggleBrokenFx = fx(toggleBroken, ERROR_KEEP, "broken");
    const afterToggleBroken = await readFile("main");
    const knownBeforeRestart = await traefikGet(KNOWN_HOST);
    const brokenSent = Date.now();
    ok(await call("POST", "settings.reloadTraefik"));
    const down = await waitRoute(KNOWN_HOST, (status) => !panelThroughTraefik(status), 60_000);
    // Twenty more seconds: does Traefik stay down?
    const samples: Array<number> = [];
    for (let index = 0; index < 20; index++) {
      samples.push(await traefikGet(KNOWN_HOST));
      await sleep(1_000);
    }
    const whileBroken = await traefikContainer();
    const containerFx = fx(whileBroken.exchange, TRAEFIK_CONTAINER_KEEP, "broken");
    const panelWhileBroken = await panelGet();
    const userWhileBroken = (await client.call("GET", "user.get")).status;
    // Put the kept file back and see whether Traefik's restart policy picks it up.
    const fixedSent = Date.now();
    const fixed = await call("POST", "settings.updateTraefikConfig", { traefikConfig: t0 });
    const fixedFx = fx(fixed, VALUE_KEEP, "fixed");
    const backByPolicy = await waitRoute(KNOWN_HOST, panelThroughTraefik, 90_000);
    let backByReload: number | undefined;
    if (backByPolicy === undefined) {
      const from = await traefikContainer();
      const sent = Date.now();
      ok(await call("POST", "settings.reloadTraefik"));
      const outage = await followRestart(sent, from);
      backByReload =
        outage.upAt ??
        (panelThroughTraefik(await traefikGet(KNOWN_HOST)) ? Date.now() - sent : undefined);
    }
    mainRestartedChanged = false;
    const afterFix = await liveness(60_000);
    row(
      "MAIN-3",
      "A `traefik.yml` Traefik cannot parse is accepted with `true`; nothing happens until the next restart, and then Traefik does not start, so every route on the instance is down while the panel's own port and the API still answer; writing a good file back brings Traefik up on the restart policy's next attempt.",
      "live",
      [
        brokenWritten.status === 200 && brokenWritten.body === true && brokenRead.body === broken,
        panelThroughTraefik(knownBeforeRestart),
        down !== undefined && samples.every((status) => !panelThroughTraefik(status)),
        panelWhileBroken > 0 && panelWhileBroken < 500 && userWhileBroken === 200,
        backByPolicy !== undefined || backByReload !== undefined,
      ],
      `The kept file with a line that does not parse: ${answer(brokenWritten)} (${brokenFx}); read back as sent: ${yesNo(brokenRead.body === broken)}. \`haveActivateRequests\` then ${answer(haveBroken)} (${haveBrokenFx}) and \`toggleRequests\` ${answer(toggleBroken)} (${toggleBrokenFx}), leaving the file as it was: ${yesNo(afterToggleBroken === broken)}. Before a restart Traefik still answered ${knownBeforeRestart}. After \`reloadTraefik\` the panel's route failed ${waited(down, 60_000)} and for the next 20 s answered ${list([...new Set(samples)].map(String))}; the container read status ${code(whileBroken.status)}, restarts ${whileBroken.restarts} (${containerFx}); the panel port answered ${panelWhileBroken} and \`user.get\` ${userWhileBroken}. The kept file written back ${seconds(fixedSent - brokenSent)} after the restart: ${answer(fixed)} (${fixedFx}); the route answered again ${backByPolicy === undefined ? `not within 90 s by itself; after another \`reloadTraefik\` ${waited(backByReload, 180_000)}` : `by the restart policy ${waited(backByPolicy, 90_000)}`}; ${livenessText(start, afterFix)}.`,
    );
  } finally {
    const restored = await restore(before);
    if (restored.length > 0) note(S, "Written back in finally", list(restored.map(code)));
  }
  const end = await liveness(60_000);
  const log = await call("GET", "settings.readTraefikFile", { path: ACCESS_LOG });
  note(
    S,
    "After the part",
    `${livenessText(start, end)}. \`dynamic/access.log\` is still there with the access log off: ${yesNo(typeof log.body === "string")}; no operation removes it, and \`readTraefikFile\` serves it.`,
  );
};

// ---------------------------------------------------------------------------
// Part: the Docker prunes.

interface DockerView {
  readonly images: ReadonlyArray<string>;
  readonly volumes: ReadonlyArray<string>;
  readonly containers: ReadonlyArray<string>;
  readonly usage: string;
}

const dockerView = async (): Promise<DockerView> => {
  const images = asArray(ok(await call("GET", "dockerImage.getImages")).body).map(
    (image) => `${String(field(image, "Repository"))}:${String(field(image, "Tag"))}`,
  );
  const volumes = asArray(ok(await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
    String(field(volume, "Name")),
  );
  const containers = asArray(
    ok(await call("GET", "docker.getContainersByAppNameMatch", { appName: "." })).body,
  ).map((item) => `${String(field(item, "name"))} ${String(field(item, "state"))}`);
  const usage = asArray(ok(await call("GET", "settings.getDockerDiskUsage")).body)
    .map(
      (item) =>
        `${String(field(item, "type"))} ${String(field(item, "totalCount"))} (${String(field(item, "size"))})`,
    )
    .join(", ");
  return { images, volumes, containers, usage };
};

const gone = (before: ReadonlyArray<string>, after: ReadonlyArray<string>): ReadonlyArray<string> =>
  before.filter((item) => !after.includes(item));

interface PgLogin {
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

/** Run `query` on a database of the probe's through the tunnel; the result, or the error's first line. */
const pg = async (
  login: PgLogin,
  query: (sql: postgresClient.Sql) => Promise<string>,
): Promise<{ ok: boolean; detail: string }> => {
  const sql = postgresClient({
    host: "127.0.0.1",
    port: login.port,
    user: login.user,
    password: login.password,
    database: login.database,
    max: 1,
    connect_timeout: 3,
    idle_timeout: 1,
    ssl: false,
    onnotice: () => undefined,
  });
  try {
    return { ok: true, detail: await query(sql) };
  } catch (error) {
    return { ok: false, detail: firstLine(printable(errorText(error))) };
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
};

const readMarker = (sql: postgresClient.Sql): Promise<string> =>
  sql`select value from alchemy_test_marker`.then((result) => String(result[0]?.value));

const waitPg = async (login: PgLogin, timeoutMs = 180_000): Promise<number | undefined> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await pg(login, async (sql) => String((await sql`select 1 as one`)[0]?.one))).ok) {
      return Date.now() - started;
    }
    await sleep(1_000);
  }
  return undefined;
};

interface ProbeDatabase {
  readonly postgresId: string;
  readonly appName: string;
  readonly volume: string;
  readonly image: string;
  readonly login: PgLogin;
  readonly marker: string;
}

/** A Postgres of the probe's own, published on `port`, with a marker row written through it. */
const makeDatabase = async (
  environmentId: string,
  name: string,
  image: string,
  port: number,
): Promise<ProbeDatabase> => {
  const login: PgLogin = {
    port,
    user: "alchemy_test",
    password: makeCanary(),
    database: "alchemy_test",
  };
  const created = ok(
    await call(
      "POST",
      "postgres.create",
      {
        environmentId,
        name: `${PREFIX}${name}`,
        appName: `${PREFIX}${name}`,
        databaseName: login.database,
        databaseUser: login.user,
        databasePassword: login.password,
        dockerImage: image,
        description: "disruptive settings probes",
      },
      LONG,
    ),
  );
  const postgresId = stringField(created.body, "postgresId");
  const appName = stringField(created.body, "appName");
  trackedPostgres.add(postgresId);
  const volume = `${appName}-data`;
  ownVolumes.add(volume);
  ok(await call("POST", "postgres.deploy", { postgresId }, LONG));
  ok(await call("POST", "postgres.saveExternalPort", { postgresId, externalPort: port }, LONG));
  if ((await waitPg(login)) === undefined) {
    throw new Error(`the probe's database ${name} did not answer on port ${port}.`);
  }
  const marker = `${PREFIX}${suffix()}`;
  const wrote = await pg(login, async (sql) => {
    await sql`create table alchemy_test_marker (value text)`;
    await sql`insert into alchemy_test_marker (value) values (${marker})`;
    return "written";
  });
  if (!wrote.ok) throw new Error(`the marker was not written: ${wrote.detail}`);
  return { postgresId, appName, volume, image, login, marker };
};

/** A Postgres image no other part of the instance uses, so the image prune can show what it does. */
const STOPPED_PG_IMAGE = "postgres:16-alpine";

const prunesPart = async (): Promise<void> => {
  const S = "Prunes";
  await keepSnapshot();
  const start = await liveness();
  const { environmentId } = await makeProject("prunes");
  const running = await makeDatabase(environmentId, "pg", PG_IMAGE, PG_PORT);
  const stopped = await makeDatabase(environmentId, "pg-stopped", STOPPED_PG_IMAGE, EXTRA_PORT);
  const stop = await call("POST", "postgres.stop", { postgresId: stopped.postgresId }, LONG);
  const stopFx = fx(stop, ERROR_KEEP, "stopped");
  await sleep(5_000);
  const first = await dockerView();
  const ownContainers = (view: DockerView, appName: string) =>
    view.containers.filter((item) => item.startsWith(appName));
  note(
    S,
    "Before the prunes",
    `Two databases of the probe's own, each with a marker row and the volume \`<appName>-data\`: one running (\`${PG_IMAGE}\`), one stopped with \`postgres.stop\` (\`${STOPPED_PG_IMAGE}\`, no other user of that image): ${answer(stop)} (${stopFx}), its containers then ${list(ownContainers(first, stopped.appName).map(code))}. Docker: ${first.usage}; ${first.images.length} images, ${first.volumes.length} volumes, containers ${list(first.containers.map(code))}.`,
  );
  let previous = first;
  let index = 0;
  let stoppedImageGone: string | undefined;
  let stoppedVolumeGone: string | undefined;
  for (const operation of PRUNES) {
    index++;
    const from = await traefikContainer();
    const sent = Date.now();
    const exchange = await call("POST", operation, {}, LONG);
    const ms = Date.now() - sent;
    const exchangeFx = fx(exchange, [...VALUE_KEEP]);
    if (operation === "settings.cleanAll") {
      // It answers before the work is done: wait until two reads ten seconds apart agree.
      let last = "";
      const deadline = Date.now() + 600_000;
      while (Date.now() < deadline) {
        const usage = (await dockerView()).usage;
        if (usage === last) break;
        last = usage;
        await sleep(10_000);
      }
    }
    const view = await dockerView();
    const data = await pg(running.login, readMarker);
    const traefik = await traefikContainer();
    const known = await traefikGet(KNOWN_HOST);
    const removedImages = gone(previous.images, view.images);
    const removedVolumes = gone(previous.volumes, view.volumes);
    const removedContainers = gone(
      previous.containers.map((item) => item.split(" ")[0] ?? item),
      view.containers.map((item) => item.split(" ")[0] ?? item),
    );
    if (stoppedImageGone === undefined && !view.images.includes(stopped.image)) {
      stoppedImageGone = operation;
    }
    if (stoppedVolumeGone === undefined && !view.volumes.includes(stopped.volume)) {
      stoppedVolumeGone = operation;
    }
    row(
      `PRUNE-${index}`,
      `\`${operation}\` beside a running database: what it removed, how long it took, and whether the running database, its volume and Traefik survive.`,
      "live and source",
      [
        exchange.status === 200,
        data.ok && data.detail === running.marker,
        view.volumes.includes(running.volume),
        panelThroughTraefik(known) && traefik.id === from.id,
      ],
      `${answer(exchange)} after ${seconds(ms)} (${exchangeFx}). Removed images: ${removedImages.length === 0 ? "none" : list(removedImages.slice(0, 12).map(code)) + (removedImages.length > 12 ? `, and ${removedImages.length - 12} more` : "")}; volumes: ${list(removedVolumes.map(code))}; containers: ${list(removedContainers.map(code))}. Docker then: ${view.usage}. The running database's marker read back: ${data.ok ? yesNo(data.detail === running.marker) : `no, ${code(data.detail)}`}; its volume is there: ${yesNo(view.volumes.includes(running.volume))}; the stopped database's image is there: ${yesNo(view.images.includes(stopped.image))}, its volume: ${yesNo(view.volumes.includes(stopped.volume))}; Traefik answered ${known}, same container: ${yesNo(traefik.id === from.id)}.`,
    );
    previous = view;
  }

  // The stopped database again.
  const startSent = Date.now();
  const startedAgain = await call(
    "POST",
    "postgres.start",
    { postgresId: stopped.postgresId },
    LONG,
  );
  const startMs = Date.now() - startSent;
  const startedFx = fx(startedAgain, ERROR_KEEP, "after-prune");
  const reachedAgain = await waitPg(stopped.login);
  const dataAgain = await pg(stopped.login, readMarker);
  const afterStart = await dockerView();
  row(
    "PRUNE-8",
    "A stopped database loses its data to the prunes: `postgres.stop` leaves no running container (an exited task container goes with `cleanStoppedContainers`, or Swarm already removed it), so `cleanUnusedImages` removes its image and `cleanUnusedVolumes` (`docker volume prune --all`) its named volume; `postgres.start` pulls the image again and starts on a new, empty volume. `cleanAll` and the nightly cleanup leave volumes alone.",
    "live and source",
    [
      stop.status === 200 &&
        ownContainers(first, stopped.appName).every((item) => !item.endsWith(" running")),
      stoppedImageGone === "settings.cleanUnusedImages",
      stoppedVolumeGone === "settings.cleanUnusedVolumes",
      startedAgain.status === 200 && reachedAgain !== undefined,
      dataAgain.ok === false && dataAgain.detail.includes("alchemy_test_marker"),
    ],
    `Its image went with ${stoppedImageGone === undefined ? "no prune" : code(stoppedImageGone)}, its volume with ${stoppedVolumeGone === undefined ? "no prune" : code(stoppedVolumeGone)}. \`postgres.start\` ${answer(startedAgain)} after ${seconds(startMs)} (${startedFx}); the image is back: ${yesNo(afterStart.images.includes(stopped.image))}, the volume: ${yesNo(afterStart.volumes.includes(stopped.volume))}; the database answered ${waited(reachedAgain, 180_000)}, and the marker read ${dataAgain.ok ? code(dataAgain.detail) : `failed: ${code(dataAgain.detail)}`}. From source \`cleanupAll\` and \`cleanupAllBackground\` skip \`volumes\` (\`excludedCleanupAllCommands\`), and the container and system prunes are skipped while \`dokploy-traefik\` is stopped (\`packages/server/src/utils/docker/utils.ts\`).`,
  );
  note(
    S,
    "How the prunes run",
    'From source every prune but `cleanAll` awaits `execAsync(dockerSafeExec(command))`, which first waits up to five minutes for no `docker` process and no image pull on the host, then runs: containers `docker container prune --force`, images `docker image prune --all --force`, volumes `docker volume prune --all --force`, builder `docker builder prune --all --force`, `cleanDockerPrune` `docker system prune --all --force` then the builder prune. A failed command answers 500. `cleanAll` starts all but the volume prune without awaiting them and answers `{status: "scheduled"}`. `cleanAllDeploymentQueue` calls BullMQ `clearWaiting()`: queued deployments go, the running one stays. `cleanDockerBuilder` has no `return`, so it answers an empty result. All take an optional `serverId`.',
  );
  const end = await liveness(60_000);
  note(S, "After the part", `${livenessText(start, end)}.`);
};

// ---------------------------------------------------------------------------
// Part: monitoring.

const monitoringConfig = (token: string, refreshRate: number, retentionDays: number) => ({
  metricsConfig: {
    server: {
      refreshRate,
      port: MONITORING_PORT,
      token,
      urlCallback: `http://${PREFIX}monitoring.invalid/api/trpc/notification.receiveNotification`,
      retentionDays,
      cronJob: "0 0 * * *",
      thresholds: { cpu: 0, memory: 0 },
    },
    containers: { refreshRate, services: { include: [], exclude: [] } },
  },
});

interface MonitoringService {
  readonly exchange: Exchange;
  readonly id: unknown;
  readonly image: unknown;
  readonly forceUpdate: unknown;
  readonly mounts: string;
  readonly ports: string;
  readonly envNames: ReadonlyArray<string>;
  readonly metricsConfig: string;
}

const monitoringService = async (): Promise<MonitoringService> => {
  const exchange = await call("GET", "docker.getConfig", { containerId: "dokploy-monitoring" });
  const spec = field(exchange.body, "Spec", "TaskTemplate", "ContainerSpec");
  const env = asArray(field(spec, "Env")).map(String);
  return {
    exchange,
    id: field(exchange.body, "ID"),
    image: field(spec, "Image"),
    forceUpdate: field(exchange.body, "Spec", "TaskTemplate", "ForceUpdate"),
    mounts: asArray(field(spec, "Mounts"))
      .map(
        (mount) =>
          `${String(field(mount, "Source"))} on ${String(field(mount, "Target"))}${field(mount, "ReadOnly") === true ? " (read only)" : ""}`,
      )
      .join(", "),
    ports: asArray(field(exchange.body, "Spec", "EndpointSpec", "Ports"))
      .map(
        (port) =>
          `${String(field(port, "PublishedPort"))}->${String(field(port, "TargetPort"))}/${String(field(port, "PublishMode"))}`,
      )
      .join(", "),
    envNames: env.map((line) => line.split("=")[0] ?? ""),
    metricsConfig: env.find((line) => line.startsWith("METRICS_CONFIG="))?.slice(15) ?? "",
  };
};
const MONITORING_KEEP = [
  ...ERROR_KEEP,
  "$.ID",
  "$.Spec.Name",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  "$.Spec.TaskTemplate.ContainerSpec.Mounts",
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.Placement",
  "$.Spec.EndpointSpec.Ports",
] as const;
const ROW_METRICS_KEEP = [...ERROR_KEEP, "$.metricsConfig"] as const;

const waitMonitoringRunning = async (timeoutMs = 300_000): Promise<number | undefined> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await monitoringContainers()).some((item) => item.endsWith(" running"))) {
      return Date.now() - started;
    }
    await sleep(2_000);
  }
  return undefined;
};

interface TaskState {
  readonly state: string;
  readonly current: string;
  readonly error: string;
}

/** The monitoring service's tasks, newest first: desired state, current state without its age, error. */
const taskStates = async (): Promise<ReadonlyArray<TaskState>> =>
  asArray(
    (
      await call("GET", "docker.getServiceContainersByAppName", {
        appName: "dokploy-monitoring",
      })
    ).body,
  ).map((task) => ({
    state: String(field(task, "state")),
    current: String(field(task, "currentState")).replace(/ (about )?(an?|\d+) \w+ ago$/, ""),
    error: firstLine(field(task, "error") ?? ""),
  }));

/** Wait until exactly one task is meant to run and runs, then three seconds more. */
const waitSettled = async (timeoutMs = 120_000): Promise<number | undefined> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const meant = (await taskStates()).filter((task) => task.state === "running");
    const running = (await monitoringContainers()).filter((item) => item.endsWith(" running"));
    if (meant.length === 1 && meant[0]?.current.startsWith("Running") && running.length === 1) {
      await sleep(3_000);
      return Date.now() - started;
    }
    await sleep(2_000);
  }
  return undefined;
};

const monitoringPart = async (): Promise<void> => {
  const S = "Monitoring";
  const before = await keepSnapshot();
  const start = await liveness();
  const first = makeCanary();
  const second = makeCanary();
  const last = makeCanary();
  const containersBefore = await monitoringContainers();
  const sent = Date.now();
  const setup = await call("POST", "admin.setupMonitoring", monitoringConfig(first, 30, 1), LONG);
  const setupMs = Date.now() - sent;
  const setupFx = fx(setup, ROW_METRICS_KEEP, "first");
  const running = await waitMonitoringRunning();
  const service = await monitoringService();
  const serviceFx = fx(service.exchange, MONITORING_KEEP, "first");
  const settings = ok(await call("GET", "settings.getWebServerSettings"));
  const token = field(settings.body, "metricsConfig", "server", "token");
  const metrics = await call("GET", "user.getMetricsToken");
  const metricsToken = field(metrics.body, "metricsConfig", "server", "token");
  row(
    "MON-1",
    "`admin.setupMonitoring` stores the configuration on the settings row, then pulls the monitoring image and creates the Swarm service `dokploy-monitoring` (or updates it) before it answers with the whole row, token and `sshPrivateKey` included; the token is also in the service's `METRICS_CONFIG` environment variable, and both settings reads return it in plain text.",
    "live and source",
    [
      setup.status === 200,
      running !== undefined,
      service.exchange.status === 200,
      token === first && metricsToken === first,
      service.metricsConfig.includes(first),
      "sshPrivateKey" in ((setup.body ?? {}) as object),
    ],
    `Monitoring containers before: ${list(containersBefore.map(code))}. ${answer(setup)} after ${seconds(setupMs)} with keys ${keysOf(setup.body)} (${setupFx}); a task ran ${waited(running, 300_000)} later. The service: image ${code(service.image)}, mounts ${service.mounts}, ports ${code(service.ports)}, environment names ${list(service.envNames.map(code))} (${serviceFx}); \`METRICS_CONFIG\` holds the token: ${yesNo(service.metricsConfig.includes(first))}. \`getWebServerSettings\` returned the token sent: ${yesNo(token === first)}; \`user.getMetricsToken\`: ${yesNo(metricsToken === first)}. From source the image is \`dokploy/monitoring:latest\`, or \`:canary\` when \`RELEASE_TAG\` is not \`latest\`; the service publishes the configured port in host mode and mounts the Docker socket, \`/sys\`, \`/proc\`, \`/etc/os-release\` and \`/etc/dokploy/monitoring/monitoring.db\` (\`packages/server/src/setup/monitoring-setup.ts\` \`setupWebMonitoring\`).`,
  );

  const again = await call("POST", "admin.setupMonitoring", monitoringConfig(second, 45, 2), LONG);
  const againFx = fx(again, ROW_METRICS_KEEP, "second");
  await waitMonitoringRunning();
  const updated = await monitoringService();
  const updatedFx = fx(updated.exchange, MONITORING_KEEP, "second");
  const afterSecond = ok(await call("GET", "settings.getWebServerSettings"));
  row(
    "MON-2",
    "A second `setupMonitoring` with other values replaces the whole configuration and updates the same service in place (same id, `ForceUpdate` one higher, new `METRICS_CONFIG`).",
    "live and source",
    [
      again.status === 200,
      updated.id === service.id,
      Number(updated.forceUpdate) === Number(service.forceUpdate ?? 0) + 1,
      updated.metricsConfig.includes(second) && !updated.metricsConfig.includes(first),
      field(afterSecond.body, "metricsConfig", "server", "refreshRate") === 45,
    ],
    `${answer(again)} (${againFx}); service id the same: ${yesNo(updated.id === service.id)}, \`ForceUpdate\` ${code(service.forceUpdate)} then ${code(updated.forceUpdate)} (${updatedFx}); \`METRICS_CONFIG\` holds the new token and not the old: ${yesNo(updated.metricsConfig.includes(second) && !updated.metricsConfig.includes(first))}; the row's refresh rate ${code(field(afterSecond.body, "metricsConfig", "server", "refreshRate"))}. From source \`deployMonitoringService\` updates the service when it exists and creates it otherwise.`,
  );

  // A settled service: one task meant to run, and running.
  await waitSettled();
  const settledContainers = (await monitoringContainers()).filter((item) =>
    item.endsWith(" running"),
  );
  const cleaned = await call("POST", "settings.cleanMonitoring", {}, LONG);
  const cleanedFx = fx(cleaned, VALUE_KEEP);
  await sleep(20_000);
  const afterClean = await monitoringService();
  const runningAfterClean = (await monitoringContainers()).filter((item) =>
    item.endsWith(" running"),
  );
  // An update right before a clean: the new task starts after the file is gone.
  const third = makeCanary();
  const update = await call("POST", "admin.setupMonitoring", monitoringConfig(third, 60, 2), LONG);
  const cleanedAgain = await call("POST", "settings.cleanMonitoring", {}, LONG);
  const raceAt = Date.now();
  let runningAgain: number | undefined;
  while (Date.now() - raceAt < 60_000) {
    const tasks = await taskStates();
    if (tasks.some((task) => task.state === "running" && task.current.startsWith("Running"))) {
      runningAgain = Date.now() - raceAt;
      break;
    }
    await sleep(3_000);
  }
  const tasks = await call("GET", "docker.getServiceContainersByAppName", {
    appName: "dokploy-monitoring",
  });
  const taskLines = (await taskStates())
    .slice(0, 3)
    .map(
      (task) => `${task.state}, ${task.current}${task.error === "" ? "" : `, error ${task.error}`}`,
    );
  const tasksFx = fx(
    withBody(
      tasks,
      asArray(tasks.body).map((task) => ({
        state: field(task, "state"),
        error: field(task, "error"),
      })),
    ),
    ["$"],
    "after-clean",
  );
  row(
    "MON-3",
    "`cleanMonitoring` deletes the data directory, `monitoring.db` included, and leaves the service: a running task keeps running on the deleted file, but any task that starts afterwards is rejected (`bind source path does not exist`), so an update or restart after a clean leaves monitoring down until `setupMonitoring` runs again and recreates the file.",
    "live and source",
    [
      cleaned.status === 200 && afterClean.id === service.id,
      jsonEqual(runningAfterClean, settledContainers) && settledContainers.length === 1,
      update.status === 200 && cleanedAgain.status === 200,
      runningAgain === undefined,
      taskLines.some((line) => line.includes("bind source path does not exist")),
    ],
    `With one task running, \`cleanMonitoring\` ${answer(cleaned)} (${cleanedFx}); 20 s later the service had the same id: ${yesNo(afterClean.id === service.id)}, and the running container was the same: ${yesNo(jsonEqual(runningAfterClean, settledContainers))} (${list(runningAfterClean.map(code))}). \`setupMonitoring\` with another token ${answer(update)}, then at once \`cleanMonitoring\` ${answer(cleanedAgain)}: a task ran again ${waited(runningAgain, 60_000)}; the latest tasks ${list(taskLines.map(code))} (${tasksFx}). From source \`cleanMonitoring\` is \`recreateDirectory(MONITORING_PATH)\`, and \`setupWebMonitoring\` runs \`mkdir -p /etc/dokploy/monitoring && touch /etc/dokploy/monitoring/monitoring.db\` before it deploys.`,
  );

  const defaults = await call("POST", "admin.setupMonitoring", {
    metricsConfig: {
      server: {
        refreshRate: 60,
        port: MONITORING_PORT,
        token: "",
        urlCallback: "",
        retentionDays: 2,
        cronJob: "",
        thresholds: { cpu: 0, memory: 0 },
      },
      containers: { refreshRate: 60, services: { include: [], exclude: [] } },
    },
  });
  const defaultsFx = fx(defaults, VALIDATION_KEEP, "fresh-defaults");
  const surfaces = ["admin.setupMonitoring", "settings.cleanMonitoring", "server.setupMonitoring"];
  row(
    "MON-4",
    "Nothing removes local monitoring: no operation removes the `dokploy-monitoring` service, and the fresh defaults (empty callback and cron job) cannot be written back, so the configuration can only be overwritten with other values.",
    "live and source",
    [defaults.status === 400],
    `The fresh-install values: ${answer(defaults)}, failing ${failedFields(defaults)} (${defaultsFx}). Operations that name monitoring: ${list(surfaces.map(code))}; none removes the service, and \`server.setupMonitoring\` is for remote servers. From source \`apiUpdateWebServerMonitoring\` requires \`urlCallback\` to be a URL and \`cronJob\` non-empty.`,
  );

  // As near the fresh values as the API allows, with a token nobody knows.
  const nearest = await call("POST", "admin.setupMonitoring", monitoringConfig(last, 60, 2), LONG);
  const nearestFx = fx(nearest, ROW_METRICS_KEEP, "nearest");
  const back = await waitSettled(300_000);
  const now = await readState();
  const left = differences(before, now);
  note(
    S,
    "What is left",
    `The nearest writable configuration (refresh 60, retention 2, a random token, an \`.invalid\` callback, cron \`0 0 * * *\`): ${answer(nearest)} (${nearestFx}); a monitoring container ran again ${waited(back, 300_000)}. What differs from the kept copy: ${list(left.map(code))}. The \`dokploy-monitoring\` service stays until the instance is reinstalled or someone runs \`docker service rm dokploy-monitoring\` on the host.`,
  );
  const end = await liveness(60_000);
  note(S, "After the part", `${livenessText(start, end)}.`);
};

// ---------------------------------------------------------------------------
// Part: Traefik's environment, ports and dashboard.

const envMap = (text: string): Map<string, string> => {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values.set(line.slice(0, at), line.slice(at + 1));
  }
  return values;
};

const recreatePart = async (): Promise<void> => {
  const S = "Recreating Traefik";
  const before = await keepSnapshot();
  const start = await liveness();
  const overview = ok(await call("GET", "settings.getTraefikOverview", {}, LONG));
  const current = field(overview.body, "currentVersion");
  const pinned = field(overview.body, "recommendedVersion");
  if (current !== pinned && process.env[RECREATE_FLAG] !== "1") {
    throw new Error(
      `a recreate would change Traefik from ${String(current)} to ${String(pinned)}; set ${RECREATE_FLAG}=1 to accept that on a disposable instance.`,
    );
  }
  if (!before.envKept) throw new Error("Traefik's environment holds a credential-looking name.");
  recreateAllowed = true;
  try {
    // The environment.
    const e0 = before.env;
    const extra = [
      "ALCHEMY_TEST_RISKY_PLAIN=one",
      'ALCHEMY_TEST_RISKY_QUOTED="a b"',
      "ALCHEMY_TEST_RISKY_HASH=a #b",
    ].join("\n");
    const envText = `${e0}\n${extra}`;
    const envFrom = await traefikContainer();
    const envSent = Date.now();
    const envWritten = await call("POST", "settings.writeTraefikEnv", { env: envText });
    const envMs = Date.now() - envSent;
    const envWrittenFx = fx(
      withRequest(envWritten, { env: "<the kept environment and three made-up lines>" }),
      VALUE_KEEP,
    );
    const envOutage = await followRestart(envSent, envFrom);
    const envRead = await call("GET", "settings.readTraefikEnv");
    const envReadText = typeof envRead.body === "string" ? envRead.body : "";
    const envValues = envMap(envReadText);
    const madeUp = [...envValues].filter(([name]) => name.startsWith("ALCHEMY_TEST_"));
    const envReadFx = fx(
      withBody(envRead, { names: envNames(envReadText), madeUp: Object.fromEntries(madeUp) }),
      ["$"],
      "after-write",
    );
    const envContainerFx = fx(envOutage.container.exchange, TRAEFIK_CONTAINER_KEEP, "after-env");
    row(
      "RECREATE-1",
      "`writeTraefikEnv` answers `true` at once and recreates Traefik in the background with the environment parsed by dotenv and the current ports; every route stops for several seconds; the read afterwards is the container's environment, not the text sent.",
      "live and source",
      [
        envWritten.status === 200 && envWritten.body === true,
        envMs < 5_000,
        envOutage.container.id !== envFrom.id,
        envValues.get("ALCHEMY_TEST_RISKY_PLAIN") === "one",
        envReadText !== envText,
      ],
      `${answer(envWritten)} after ${seconds(envMs)} (${envWrittenFx}); ${outageText(envOutage, envFrom)} (${envContainerFx}). \`readTraefikEnv\` then had names ${list(envNames(envReadText).map(code))}, the made-up values ${code(Object.fromEntries(madeUp))}, equal to the text sent: ${yesNo(envReadText === envText)} (${envReadFx}). From source the handler reads the current ports, then calls \`writeTraefikSetup\` without awaiting it; \`recreateStandaloneTraefik\` creates \`dokploy-traefik-next\`, stops and renames the old one, waits 5 s, starts the new one and checks it stays up for 5 s, and puts the old one back if it does not, logging the error. The answer cannot report any of that.`,
    );

    // Ports.
    const portsFrom = await traefikContainer();
    const portsSent = Date.now();
    const ports = await call("POST", "settings.updateTraefikPorts", {
      additionalPorts: [{ targetPort: EXTRA_PORT, publishedPort: EXTRA_PORT, protocol: "tcp" }],
    });
    const portsFx = fx(ports, VALUE_KEEP, "extra");
    const portsOutage = await followRestart(portsSent, portsFrom);
    const portsRead = await call("GET", "settings.getTraefikPorts");
    const portsReadFx = fx(portsRead, VALUE_KEEP, "extra");
    const envAfterPorts = await call("GET", "settings.readTraefikEnv");
    const conflictFrom = await traefikContainer();
    const conflict = await call("POST", "settings.updateTraefikPorts", {
      additionalPorts: [{ targetPort: 80, publishedPort: 80, protocol: "tcp" }],
    });
    const conflictFx = fx(conflict, ERROR_KEEP, "in-use");
    await sleep(5_000);
    const afterConflict = await traefikContainer();
    row(
      "RECREATE-2",
      "`updateTraefikPorts` replaces the whole list of extra ports (80 and 443 are always there), keeps the environment, and recreates Traefik the same way; a published port already in use is refused with 400 before anything changes.",
      "live and source",
      [
        ports.status === 200 && ports.body === true,
        portsOutage.container.id !== portsFrom.id,
        jsonEqual(portsRead.body, [
          { targetPort: EXTRA_PORT, publishedPort: EXTRA_PORT, protocol: "tcp" },
        ]),
        envAfterPorts.body === envRead.body,
        conflict.status === 400 && afterConflict.id === conflictFrom.id,
      ],
      `Port ${EXTRA_PORT}: ${answer(ports)} (${portsFx}); ${outageText(portsOutage, portsFrom)}; \`getTraefikPorts\` ${code(portsRead.body)} (${portsReadFx}); the environment unchanged: ${yesNo(envAfterPorts.body === envRead.body)}. Port 80 again: ${answer(conflict)} (${conflictFx}); the container stayed: ${yesNo(afterConflict.id === conflictFrom.id)}. From source \`checkPortInUse\` asks Docker for another container publishing the port, then runs \`busybox\` with host networking and \`nc -z\`; when the check itself fails it reports the port free.`,
    );

    // The dashboard.
    const dashFrom = await traefikContainer();
    const dashSent = Date.now();
    const dashOn = await call("POST", "settings.toggleDashboard", { enableDashboard: true });
    const dashOnFx = fx(dashOn, VALUE_KEEP, "on");
    const dashOutage = await followRestart(dashSent, dashFrom);
    const dashRead = await call("GET", "settings.haveTraefikDashboardPortEnabled");
    const dashPorts = await call("GET", "settings.getTraefikPorts");
    const dashPortsFx = fx(dashPorts, VALUE_KEEP, "dashboard");
    const offFrom = await traefikContainer();
    const offSent = Date.now();
    const dashOff = await call("POST", "settings.toggleDashboard", { enableDashboard: false });
    const dashOffFx = fx(dashOff, VALUE_KEEP, "off");
    const offOutage = await followRestart(offSent, offFrom);
    const offPorts = await call("GET", "settings.getTraefikPorts");
    row(
      "RECREATE-3",
      "`toggleDashboard` adds or removes port 8080 in the extra ports (keeping the others) and recreates Traefik; `haveTraefikDashboardPortEnabled` is only whether 8080 is published, since `api.insecure: true` is already in the fresh `traefik.yml`.",
      "live and source",
      [
        dashOn.status === 200 && dashRead.body === true,
        dashOutage.container.id !== dashFrom.id,
        asArray(dashPorts.body).some((port) => field(port, "targetPort") === 8080) &&
          asArray(dashPorts.body).some((port) => field(port, "targetPort") === EXTRA_PORT),
        dashOff.status === 200 && offOutage.container.id !== offFrom.id,
        !asArray(offPorts.body).some((port) => field(port, "targetPort") === 8080),
      ],
      `On: ${answer(dashOn)} (${dashOnFx}); ${outageText(dashOutage, dashFrom)}; \`haveTraefikDashboardPortEnabled\` ${code(dashRead.body)}, ports ${code(dashPorts.body)} (${dashPortsFx}). Off: ${answer(dashOff)} (${dashOffFx}); ${outageText(offOutage, offFrom)}; ports ${code(offPorts.body)}. From source the handler checks port 8080 only when enabling.`,
    );
  } finally {
    const restored = await restore(before);
    if (restored.length > 0) note(S, "Written back in finally", list(restored.map(code)));
    recreateAllowed = false;
  }
  const now = await readState();
  const end = await liveness(60_000);
  note(
    S,
    "After the part",
    `${livenessText(start, end)}. Traefik's environment equals the kept text: ${yesNo(now.env === before.env)}; ports ${code(now.ports)}; dashboard ${code(now.dashboard)}; image ${code(now.traefikImage)}, kept ${code(before.traefikImage)}.`,
  );
};

// ---------------------------------------------------------------------------
// Notes and results.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_NAMES: Record<Part, string> = {
  reads: "Reads before any write",
  files: "Dynamic Traefik files",
  panel: "Panel host, HTTPS, certificate and server IP",
  main: "traefik.yml, access log and restarts",
  prunes: "Docker prunes",
  monitoring: "Local monitoring",
  recreate: "Traefik environment, ports and dashboard",
};
const ROW_GROUPS = ["READ", "FILE", "PANEL", "MAIN", "PRUNE", "MON", "RECREATE"];

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const order = (id: string): number => {
    const [group = "", number = "0"] = id.split("-");
    return ROW_GROUPS.indexOf(group) * 100 + Number(number);
  };
  const allRows = notes
    .flatMap((item) => item.rows)
    .toSorted((left, right) => order(left.id) - order(right.id));
  const sectionNames = [...new Set(notes.flatMap((item) => item.sections.map((s) => s.name)))];
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    SETTINGS_RISKY_HEADING,
    "",
    `Written by \`probes/settings-risky.ts\` (\`mise exec -- pnpm probes:settings-risky [part ...]\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license, on a test instance its owner allows to be broken and reinstalled. Parts run: ${runs === "" ? "none" : runs}. Where the instance and host settings probes answered the risky operations from source, these call them. Hosts end in \`.invalid\`; the only names made start with \`${PREFIX}\`. Before the first write the script keeps every value it may touch outside the repository; each part writes back what it changed and compares. Row ids: READ the reads, FILE the dynamic files, PANEL the panel's identity, MAIN \`traefik.yml\` and restarts, PRUNE the Docker prunes, MON monitoring, RECREATE Traefik's environment, ports and dashboard. Fixtures are under \`probes/fixtures/settings-risky/<part>/\`.`,
    "",
    "### Answers",
    "",
    "| # | Claim | Verdict | Basis | Evidence |",
    "|---|---|---|---|---|",
    ...allRows.map(
      (item) =>
        `| ${item.id} | ${cell(item.claim)} | ${item.verdict} | ${item.basis} | ${cell(item.evidence)} |`,
    ),
    ...sectionNames.flatMap((sectionName) => [
      "",
      `### ${sectionName}`,
      "",
      "| Topic | Evidence |",
      "|---|---|",
      ...notes
        .flatMap((item) => item.sections)
        .filter((section) => section.name === sectionName)
        .flatMap((section) =>
          section.items.map((entry) => `| ${cell(entry.topic)} | ${cell(entry.evidence)} |`),
        ),
    ]),
    "",
    "### Clean-up",
    "",
    "| Part | After the run |",
    "|---|---|",
    ...notes.map(
      (item) => `| ${PART_NAMES[item.part]} (\`${item.part}\`) | ${cell(item.cleanup)} |`,
    ),
    "",
  ].join("\n");
};

const RUNNERS: Record<Part, () => Promise<void>> = {
  reads: readsPart,
  files: filesPart,
  panel: panelPart,
  main: mainPart,
  prunes: prunesPart,
  monitoring: monitoringPart,
  recreate: recreatePart,
};

/** Run one part between two sweeps; true when it finished and the instance still answers. */
const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  called.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (Object.keys(swept).length > 0) {
    console.log(`settings-risky probes: removed ${describeSwept(swept)} left by an earlier run.`);
  }
  let failure: unknown;
  try {
    await RUNNERS[part]();
  } catch (error) {
    failure = error;
  }
  let down = isInstanceDown(failure);
  let cleanup: string;
  if (down) {
    cleanup = `Stopped: ${errorText(failure)}`;
  } else {
    const final = await sweep();
    const projects = asArray((await call("GET", "project.all")).body).length;
    const tags = asArray((await call("GET", "tag.all")).body).length;
    const before = snapshot;
    const left = before === undefined ? [] : differences(before, await readState());
    let state: Liveness | undefined;
    try {
      state = await liveness(60_000);
    } catch (error) {
      down = true;
      failure ??= error;
    }
    cleanup = `The final sweep removed ${describeSwept(final)}; \`project.all\` then listed ${projects} and \`tag.all\` ${tags}. What differs from the values kept before the first write: ${list(left.map(code))}. ${state === undefined ? "The instance did not answer as before." : `The panel port answered ${state.panel}, \`user.get\` ${state.user}, Traefik ${state.known} for ${code(KNOWN_HOST)}.`}`;
  }
  console.log(`settings-risky probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`settings-risky probes: ${part} failed: ${printable(errorText(failure))}`);
    if (failure instanceof Error && failure.stack !== undefined) {
      console.error(printable(failure.stack));
    }
    console.error(`settings-risky probes: the last request sent was ${lastSent}`);
    return false;
  }
  const notes: Notes = {
    part,
    date: new Date().toISOString().slice(0, 10),
    version: record.dokployVersion,
    rows,
    sections: [...sections].map(([name, items]) => ({ name, items })),
    operations: [...called].toSorted(),
    cleanup,
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const item of rows) console.log(`settings-risky probes: ${item.id} ${item.verdict}`);
  return !down;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `settings-risky probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  protectedIds = await readProtected();
  const parts = asked.length === 0 ? PARTS : PARTS.filter((part) => asked.includes(part));
  let clean = true;
  for (const part of parts) {
    const finished = await runPart(part);
    clean = finished && clean;
    // A part that failed may have found the instance not answering; stop rather than go on.
    if (!finished) break;
  }
  writeSafe(RESULTS_PATH, joinResults({ ...readResults(), settingsRisky: resultText() }));
  // RESULTS.md and the notes go through writeSafe; the fixtures are scanned here.
  const scan = scanForSecrets(DIR);
  console.log(
    `settings-risky probes: secret scan of ${scan.files} files under probes/fixtures/settings-risky/: ${scan.withSecret === 0 ? "no secret found" : `secrets in ${scan.withSecret} file(s)`}.`,
  );
  return clean && scan.withSecret === 0 ? 0 : 1;
};

process.exitCode = await main();
