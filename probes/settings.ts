/**
 * Probe Dokploy's instance and host settings: the panel settings row, the
 * cleanup schedules, monitoring, Traefik's files and the server security
 * router. Writes fixtures under `probes/fixtures/settings/<part>/` and the
 * settings part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:settings`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY.
 *
 * These settings belong to the test instance itself, so the probe client
 * sends only the writes on an allowlist: three stored values that read back
 * exactly (`buildsConcurrency`, `logCleanupCron`, `enableDockerCleanup`), each
 * written back in `finally` and compared, and one Traefik file of its own
 * under `dynamic/`, named after an `alchemy-test-` application whose delete
 * removes it, with one router for an `.invalid` host. Everything else in
 * probes/settings-operations.ts that is not a read is answered from source.
 *
 * Each part runs on its own: pass part names (`reads`, `panel`, `scope`,
 * `traefik`) to run only those. A part saves its findings in `notes.json`
 * beside its fixtures, and every run rebuilds this script's part of
 * `RESULTS.md` from the notes of all parts.
 *
 * Before its first write the script keeps the settings row, the monitoring
 * token replaced by its hash, in a file outside the repository. Later runs
 * keep that first copy, and every run compares the row with it at the end.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { assertTestTarget } from "../test/guard.ts";
import {
  type Client,
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  RESULTS_PATH,
  SETTINGS_HEADING,
  asArray,
  field,
  joinResults,
  jsonEqual,
  makeClient,
  readResults,
  registerSecret,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";
import { SETTINGS_OPERATIONS, classificationTable, sdkOperations } from "./settings-operations.ts";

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
  /** Every operation the part called, for the comparison with the SDK. */
  readonly operations: ReadonlyArray<string>;
  readonly cleanup: string;
}

const PARTS = ["reads", "panel", "scope", "traefik"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-settings-";
const DIR = join(FIXTURES_DIR, "settings");
const TRAEFIK_HOST = "127.0.0.1";
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** The settings row before this script's first write, outside the repository. */
const BEFORE_PATH = join(tmpdir(), "alchemy-dokploy-settings-before.json");
const MISSING_SERVER_ID = `${PREFIX}missing-server`;
/** Dokploy's own Swarm task container: `dokploy.<slot>.<task id>`. */
const DOKPLOY_TASK = /^dokploy\.\d+\.[a-z0-9]{25}$/;
/** Nothing listens on port 1 inside the Traefik container, so the route answers 502. */
const REFUSED_URL = "http://127.0.0.1:1";
/** The daily Docker prune runs at 23:50 on the host's clock (`CLEANUP_CRON_JOB`). */
const PRUNE_MINUTE = 23 * 60 + 50;
const LONG = { timeoutMs: 180_000 } as const;

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});

// ---------------------------------------------------------------------------
// The guarded client.

type As = "admin" | "second";
const clients: { admin: Client; second: Client | undefined } = {
  admin: makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? ""),
  second: undefined,
};

/** Ids no write may name: the admin user, its organizations, memberships and API keys. */
let protectedIds: ReadonlySet<string> = new Set();
const createdOrganizations = new Set<string>();
const createdKeys = new Set<string>();
const trackedProjects = new Set<string>();
const trackedApps = new Set<string>();
/** Traefik files this run may write: a new file per application it made. */
const traefikPaths = new Set<string>();
/** Set once the settings row before any write is on disk. */
let beforeKept = false;
/** Set once the host's clock is known to be well away from the daily prune. */
let pruneClear = false;

const readProtected = async (): Promise<ReadonlySet<string>> => {
  const ids = new Set<string>([record.organizationId]);
  const add = (value: unknown) => {
    if (typeof value === "string" && value !== "") ids.add(value);
  };
  const me = await clients.admin.call("GET", "user.get");
  if (me.status !== 200) throw new Error(`user.get answered ${me.status}.`);
  for (const path of [["id"], ["userId"], ["organizationId"], ["user", "id"]]) {
    add(field(me.body, ...path));
  }
  for (const key of asArray(field(me.body, "user", "apiKeys"))) {
    if (!String(field(key, "name")).startsWith(PREFIX)) add(field(key, "id"));
  }
  const organizations = await clients.admin.call("GET", "organization.all");
  if (organizations.status !== 200) {
    throw new Error(`organization.all answered ${organizations.status}.`);
  }
  for (const organization of asArray(organizations.body)) {
    const id = field(organization, "id");
    if (!String(field(organization, "name")).startsWith(PREFIX) || id === record.organizationId) {
      add(id);
      for (const member of asArray(field(organization, "members"))) add(field(member, "id"));
    }
  }
  return ids;
};

/** The only writes this script sends. `settings.getUpdateData` is a read sent as a POST. */
const WRITES = new Set([
  "settings.getUpdateData",
  "settings.updateBuildsConcurrency",
  "settings.updateLogCleanup",
  "settings.updateDockerCleanup",
  "settings.updateTraefikFile",
  "project.create",
  "project.remove",
  "application.create",
  "application.delete",
  "organization.create",
  "organization.delete",
  "user.createApiKey",
  "user.deleteApiKey",
]);
const SETTING_WRITES = new Set([
  "settings.updateBuildsConcurrency",
  "settings.updateLogCleanup",
  "settings.updateDockerCleanup",
]);

/** A rule matching one made-up `.invalid` host and nothing else. */
const INVALID_HOST_RULE = /^Host\(`[a-z0-9-]+(\.[a-z0-9-]+)*\.invalid`\)$/;

/**
 * Whether a Traefik file holds only HTTP routers for `.invalid` hosts and
 * their services: no TCP or UDP, no middleware, no TLS, no other key.
 */
const onlyInvalidRoutes = (text: string): boolean => {
  if (text === "") return true;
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
  if (!WRITES.has(operation)) return "it is not on this script's list of writes";
  const text = JSON.stringify(input);
  if ([...protectedIds].some((id) => text.includes(id))) {
    return "it names the admin user, one of its organizations, memberships or API keys";
  }
  if (SETTING_WRITES.has(operation) && !beforeKept) {
    return "the settings row before any write is not kept yet";
  }
  if (operation === "settings.updateDockerCleanup") {
    if ("serverId" in input) return "it names a server";
    if (!pruneClear) return "the host's clock is near the daily prune, or unknown";
  }
  if (operation === "settings.updateTraefikFile") {
    if ("serverId" in input) return "it names a server";
    if (!traefikPaths.has(String(input.path))) return "the path is not a file this run made";
    if (!onlyInvalidRoutes(String(input.traefikConfig))) {
      return "the file would route something other than an .invalid host";
    }
  }
  if (operation === "project.remove" && !trackedProjects.has(String(input.projectId))) {
    return "the project was not made by this script";
  }
  if (operation === "application.delete" && !trackedApps.has(String(input.applicationId))) {
    return "the application was not made by this script";
  }
  if (
    operation === "organization.delete" &&
    !createdOrganizations.has(String(input.organizationId))
  ) {
    return "the organization was not made by this script";
  }
  if (operation === "user.deleteApiKey" && !createdKeys.has(String(input.apiKeyId))) {
    return "the API key was not made by this script";
  }
  if (
    operation === "user.createApiKey" &&
    !createdOrganizations.has(String(field(input, "metadata", "organizationId")))
  ) {
    return "the key would act in an organization this script did not make";
  }
  return undefined;
};

/** Every operation this part called. */
const called = new Set<string>();
/** The last request sent, to report if the instance stops answering. */
let lastSent = "nothing yet";

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  options: { readonly as?: As; readonly timeoutMs?: number; readonly apiKey?: string } = {},
): Promise<Exchange> => {
  const as = options.as ?? "admin";
  if (method === "POST") {
    const reason = refusal(operation, input);
    if (reason !== undefined) throw new Error(`refusing to send ${operation}: ${reason}.`);
  }
  const client = clients[as];
  if (client === undefined) throw new Error(`there is no ${as} key for ${operation}.`);
  called.add(operation);
  lastSent = `${method} ${operation} as ${as} with ${printable(JSON.stringify(input)).slice(0, 400)}`;
  return client.call(method, operation, input, {
    timeoutMs: options.timeoutMs,
    apiKey: options.apiKey,
  });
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

let currentPart: Part = "reads";
/** Write a fixture under the current part and name it in backticks for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(exchange, keep, variant, join(DIR, currentPart));
  return `\`${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json\``;
};
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });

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

const code = (value: unknown): string =>
  value === undefined
    ? "(absent)"
    : `\`${typeof value === "string" && value !== "" ? value : JSON.stringify(value)}\``;
const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);
const printable = (text: string): string => {
  try {
    return safeText(text, "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};
/** The first line of a message, cut to 160 characters. */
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
const failedFields = (exchange: Exchange): string => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  return typeof errors === "object" && errors !== null ? keysOf(errors) : "none";
};
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;
const VALUE_KEEP = [...ERROR_KEEP, "$"] as const;

// ---------------------------------------------------------------------------
// The settings row, before and after.

/** Fields of the settings row that a fixture may hold; the rest are recorded by type only. */
const SETTINGS_KEEP = [
  ...ERROR_KEEP,
  "$.certificateType",
  "$.https",
  "$.enableDockerCleanup",
  "$.logCleanupCron",
  "$.buildsConcurrency",
  "$.remoteServersOnly",
  "$.enforceSSO",
  "$.cleanupCacheApplications",
  "$.cleanupCacheOnPreviews",
  "$.cleanupCacheOnCompose",
  "$.telemetryProviderIds",
  "$.metricsConfig.server.type",
  "$.metricsConfig.server.refreshRate",
  "$.metricsConfig.server.port",
  "$.metricsConfig.server.retentionDays",
  "$.metricsConfig.server.cronJob",
  "$.metricsConfig.server.thresholds",
  "$.metricsConfig.containers",
] as const;

/** The row with the monitoring token replaced by its hash, so it can be kept on disk. */
const redactRow = (body: unknown): Record<string, unknown> => {
  const row = structuredClone(body) as Record<string, unknown>;
  const server = field(row, "metricsConfig", "server");
  if (typeof server === "object" && server !== null) {
    const token = String(field(server, "token"));
    (server as Record<string, unknown>).token =
      token === "" ? "" : `sha256:${createHash("sha256").update(token).digest("hex")}`;
  }
  return row;
};

/** The row without `updatedAt`, which moves on every write. */
const withoutUpdatedAt = (row: Record<string, unknown>): Record<string, unknown> => {
  const { updatedAt: _updatedAt, ...rest } = row;
  return rest;
};

const readRow = async (
  as: As = "admin",
): Promise<{ exchange: Exchange; row: Record<string, unknown> }> => {
  const exchange = ok(await call("GET", "settings.getWebServerSettings", {}, { as }));
  return { exchange, row: redactRow(exchange.body) };
};

/** Keep the row before this script's first write, unless an earlier run already did. */
const keepBefore = async (): Promise<Record<string, unknown>> => {
  if (!existsSync(BEFORE_PATH)) {
    const { row: current } = await readRow();
    writeFileSync(BEFORE_PATH, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  }
  beforeKept = true;
  return JSON.parse(readFileSync(BEFORE_PATH, "utf8")) as Record<string, unknown>;
};

/** The fields of the row that differ from the kept copy, `updatedAt` aside. */
const differences = async (): Promise<ReadonlyArray<string>> => {
  if (!existsSync(BEFORE_PATH)) return [];
  const before = withoutUpdatedAt(
    JSON.parse(readFileSync(BEFORE_PATH, "utf8")) as Record<string, unknown>,
  );
  const now = withoutUpdatedAt((await readRow()).row);
  const names = new Set([...Object.keys(before), ...Object.keys(now)]);
  return [...names].filter((name) => !jsonEqual(before[name], now[name])).toSorted();
};

// ---------------------------------------------------------------------------
// Whether the panel and Traefik still answer, and whether either restarted.

/**
 * GET / through Traefik with the given `Host` header; the status, or -1 when
 * nothing answered. `fetch` does not let a caller set `Host`.
 */
const traefikGet = (host: string): Promise<number> =>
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
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(-1));
    req.end();
  });

interface Liveness {
  readonly panel: number;
  readonly traefik: number;
  readonly traefikStartedAt: unknown;
  readonly dokployTask: string;
}

/** The panel and Traefik answer, and which Dokploy task and Traefik start are current. */
const liveness = async (): Promise<Liveness> => {
  const panel = await clients.admin.call("GET", "user.get");
  const traefik = await traefikGet(`${PREFIX}liveness.invalid`);
  if (panel.status !== 200 || traefik !== 404) {
    throw new Error(
      `the instance stopped answering as before: user.get ${panel.status}, Traefik ${traefik}. The last request sent was ${lastSent}.`,
    );
  }
  const overview = await call("GET", "settings.getTraefikOverview");
  const containers = await call("GET", "docker.getContainersByAppNameMatch", { appName: "." });
  const task = asArray(containers.body).find((item) =>
    DOKPLOY_TASK.test(String(field(item, "name"))),
  );
  return {
    panel: panel.status,
    traefik,
    traefikStartedAt: field(overview.body, "startedAt"),
    dokployTask: String(field(task, "name")),
  };
};

const sameProcesses = (before: Liveness, after: Liveness): boolean =>
  before.dokployTask === after.dokployTask && before.traefikStartedAt === after.traefikStartedAt;

const livenessText = (before: Liveness, after: Liveness): string =>
  `the panel answered \`user.get\` ${after.panel} and Traefik ${after.traefik} for an unknown host; Dokploy's task was the same: ${yesNo(before.dokployTask === after.dokployTask)}; Traefik's start time was the same: ${yesNo(before.traefikStartedAt === after.traefikStartedAt)}`;

// ---------------------------------------------------------------------------
// The second organization.

interface SecondOrg {
  readonly organizationId: string;
  readonly keyId: string;
}

const ORG_KEEP = [...ERROR_KEEP, "$.id", "$.name"] as const;
const KEY_KEEP = [...ERROR_KEEP, "$.id", "$.name", "$.enabled"] as const;

/** Make an organization owned by the admin user, and an API key that acts in it. */
const openSecondOrg = async (): Promise<SecondOrg> => {
  const created = ok(
    await call("POST", "organization.create", { name: `${PREFIX}org-${suffix()}` }),
  );
  const organizationId = stringField(created.body, "id");
  createdOrganizations.add(organizationId);
  fx(created, ORG_KEEP, "second");
  const key = ok(
    await call("POST", "user.createApiKey", {
      // Dokploy caps key names at 32 characters.
      name: `${PREFIX}${suffix()}`,
      metadata: { organizationId },
      rateLimitEnabled: false,
    }),
  );
  const keyId = stringField(key.body, "id");
  createdKeys.add(keyId);
  const secret = stringField(key.body, "key");
  registerSecret(secret);
  fx(key, KEY_KEEP, "second");
  clients.second = makeClient(record.origin, secret);
  const who = ok(await call("GET", "user.get", {}, { as: "second" }));
  if (field(who.body, "organizationId") !== organizationId) {
    throw new Error("the second key does not act in the second organization.");
  }
  return { organizationId, keyId };
};

/** Delete the second organization, then its key. */
const closeSecondOrg = async (second: SecondOrg): Promise<void> => {
  clients.second = undefined;
  fx(
    await call("POST", "organization.delete", { organizationId: second.organizationId }, LONG),
    ERROR_KEEP,
    "second",
  );
  fx(await call("POST", "user.deleteApiKey", { apiKeyId: second.keyId }), ERROR_KEEP, "second");
};

// ---------------------------------------------------------------------------
// Clean-up.

/**
 * Remove everything this run made and every leftover named with the prefix:
 * applications, projects, then second organizations and their keys.
 */
const sweep = async (): Promise<Record<string, number>> => {
  const removed: Record<string, number> = {};
  const count = (what: string, exchange: Exchange) => {
    if (exchange.status === 200) removed[what] = (removed[what] ?? 0) + 1;
  };
  const projects = new Set(trackedProjects);
  for (const item of asArray((await call("GET", "project.all")).body)) {
    const id = field(item, "projectId");
    if (String(field(item, "name")).startsWith(PREFIX) && typeof id === "string") projects.add(id);
  }
  for (const projectId of projects) {
    trackedProjects.add(projectId);
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const item of asArray(field(environment, "applications"))) {
        const id = field(item, "applicationId");
        if (typeof id === "string") trackedApps.add(id);
      }
    }
  }
  for (const applicationId of trackedApps) {
    count("application", await call("POST", "application.delete", { applicationId }, LONG));
  }
  for (const projectId of projects) {
    count("project", await call("POST", "project.remove", { projectId }));
  }
  clients.second = undefined;
  for (const organization of asArray((await call("GET", "organization.all")).body)) {
    const id = field(organization, "id");
    if (
      typeof id === "string" &&
      id !== record.organizationId &&
      String(field(organization, "name")).startsWith(PREFIX)
    ) {
      createdOrganizations.add(id);
      count(
        "organization",
        await call("POST", "organization.delete", { organizationId: id }, LONG),
      );
    }
  }
  const me = await call("GET", "user.get");
  for (const key of asArray(field(me.body, "user", "apiKeys"))) {
    const id = field(key, "id");
    if (typeof id === "string" && String(field(key, "name")).startsWith(PREFIX)) {
      createdKeys.add(id);
      count("API key", await call("POST", "user.deleteApiKey", { apiKeyId: id }));
    }
  }
  trackedProjects.clear();
  trackedApps.clear();
  return removed;
};

interface Leftovers {
  readonly projects: number;
  readonly tags: number;
  readonly organizations: number;
  readonly keys: number;
  readonly adminKey: boolean;
  readonly changed: ReadonlyArray<string>;
}

/** What is left after a part: rows of this script, all projects and tags, and changed settings. */
const leftovers = async (): Promise<Leftovers> => {
  const projects = await call("GET", "project.all");
  fx(withBody(projects, asArray(projects.body).length), VALUE_KEEP, "after-cleanup");
  const tags = await call("GET", "tag.all");
  fx(withBody(tags, asArray(tags.body).length), VALUE_KEEP, "after-cleanup");
  const organizations = asArray((await call("GET", "organization.all")).body).filter((item) =>
    String(field(item, "name")).startsWith(PREFIX),
  );
  const me = await call("GET", "user.get");
  const keys = asArray(field(me.body, "user", "apiKeys")).filter((key) =>
    String(field(key, "name")).startsWith(PREFIX),
  );
  return {
    projects: asArray(projects.body).length,
    tags: asArray(tags.body).length,
    organizations: organizations.length,
    keys: keys.length,
    adminKey: me.status === 200 && field(me.body, "organizationId") === record.organizationId,
    changed: await differences(),
  };
};

// ---------------------------------------------------------------------------
// Part: reads.

/** Operations of these routers in the live OpenAPI document are compared with the table. */
const TABLE_ROUTERS = ["settings.", "admin.", "serverSecurity.", "whitelabeling."];
/** Environment names that look like credentials, counted and never recorded. */
const CREDENTIAL_NAME = /TOKEN|SECRET|KEY|PASSWORD|PASS\b|CREDENTIAL/i;

const readsPart = async (): Promise<void> => {
  const S = "Reads";
  const settings = await call("GET", "settings.getWebServerSettings");
  const settingsFx = fx(settings, SETTINGS_KEEP);
  const anonymous = await call("GET", "settings.getWebServerSettings", {}, { apiKey: "" });
  const anonymousFx = fx(anonymous, ERROR_KEEP, "no-key");
  const cloudAnonymous = await call("GET", "settings.isCloud", {}, { apiKey: "" });
  const cloudAnonymousFx = fx(cloudAnonymous, VALUE_KEEP, "no-key");
  const body = settings.body;
  const token = field(body, "metricsConfig", "server", "token");

  // The live OpenAPI document: which operations this instance has.
  const openApi = await call("GET", "settings.getOpenApiDocument", {}, LONG);
  const paths = Object.keys((field(openApi.body, "paths") ?? {}) as Record<string, unknown>).map(
    (path) => path.replace(/^\//, ""),
  );
  const tableNames = new Set(SETTINGS_OPERATIONS.map((item) => item.operation));
  const liveRouterOps = paths
    .filter((path) => TABLE_ROUTERS.some((prefix) => path.startsWith(prefix)))
    .toSorted();
  const liveSet = new Set(paths);
  const openApiFx = fx(withBody(openApi, liveRouterOps), ["$"], "settings-routers");
  const notLive = [...tableNames].filter((name) => !liveSet.has(name));
  const notInTable = liveRouterOps.filter((name) => !tableNames.has(name));
  row(
    "OPS",
    "The running instance's OpenAPI document has every operation of the table except the two the source leaves out of it (`settings.readStats`, `settings.readStatsLogs`), and no operation of these routers that the table lacks.",
    "live",
    [
      jsonEqual(notLive.toSorted(), ["settings.readStats", "settings.readStatsLogs"]),
      notInTable.length === 0,
    ],
    `\`settings.getOpenApiDocument\` lists ${liveRouterOps.length} operations under \`settings\`, \`admin\`, \`serverSecurity\` and \`whitelabeling\` (${openApiFx}). Table operations it lacks: ${list(notLive.map(code))}. Operations of those routers the table lacks: ${list(notInTable.map(code))}.`,
  );
  const stats = await call("GET", "settings.readStats");
  const statsFx = fx(stats, ERROR_KEEP);
  note(
    S,
    "Request statistics",
    `\`settings.readStats\` at \`/api/settings.readStats\`: ${answer(stats)} (${statsFx}). The source turns its OpenAPI route off, so an API key cannot reach it.`,
  );

  // Panel settings.
  const ip = await call("GET", "settings.getIp");
  const ipFx = fx(ip, ERROR_KEEP);
  const panelPort = await call("GET", "settings.getPanelPortStatus");
  const panelPortFx = fx(panelPort, [
    ...ERROR_KEEP,
    "$.enabled",
    "$.panelHost",
    "$.accessedViaPanelHost",
    "$.recoveryCommand",
  ]);
  const whitelabeling = await call("GET", "whitelabeling.get");
  const whitelabelingFx = fx(whitelabeling, VALUE_KEEP);
  const update = await call("POST", "settings.getUpdateData", {}, LONG);
  const updateFx = fx(update, [...ERROR_KEEP, "$.updateAvailable", "$.latestVersion"]);
  const simple: Array<readonly [string, string]> = [];
  for (const [operation, keep] of [
    ["settings.getDokployVersion", VALUE_KEEP],
    ["settings.getReleaseTag", VALUE_KEEP],
    ["settings.isCloud", VALUE_KEEP],
    ["settings.health", VALUE_KEEP],
    // The analytics key is public, but it sits under a field named `key`.
    ["settings.getPostHogConfig", [...ERROR_KEEP, "$.host"]],
    ["settings.isUserSubscribed", VALUE_KEEP],
    ["settings.getDokployCloudIps", VALUE_KEEP],
    ["settings.checkInfrastructureHealth", VALUE_KEEP],
    ["whitelabeling.getPublic", VALUE_KEEP],
  ] as const) {
    const exchange = await call("GET", operation, {}, LONG);
    simple.push([operation, `${answer(exchange)} (${fx(exchange, keep)})`]);
  }
  const gpu = await call("GET", "settings.checkGPUStatus", {}, LONG);
  const gpuFx = fx(gpu, [...ERROR_KEEP, "$.driverInstalled", "$.availableGPUs", "$.swarmEnabled"]);
  const disk = await call("GET", "settings.getDockerDiskUsage", {}, LONG);
  const diskFx = fx(disk, ERROR_KEEP);
  const time = await call("GET", "server.getServerTime");
  const timeFx = fx(time, [...ERROR_KEEP, "$.timezone"]);
  const publicIp = await call("GET", "server.publicIp", {}, LONG);
  const publicIpFx = fx(publicIp, ERROR_KEEP);
  note(
    S,
    "Other reads",
    [
      ...simple.map(([operation, text]) => `\`${operation}\`: ${text}`),
      `\`settings.checkGPUStatus\`: ${answer(gpu)} (${gpuFx})`,
      `\`settings.getDockerDiskUsage\`: ${answer(disk)} (${diskFx})`,
      `\`settings.getUpdateData\` (a POST that changes nothing): ${answer(update)} (${updateFx})`,
      `\`server.getServerTime\`: ${answer(time)} (${timeFx})`,
      `\`server.publicIp\`: ${publicIp.status} with a ${typeof publicIp.body}, value not recorded (${publicIpFx})`,
    ].join("; ") + ".",
  );

  const secretFields = ["sshPrivateKey", "password", "privateKey"].filter(
    (name) => typeof body === "object" && body !== null && name in body,
  );
  row(
    "PANEL-1",
    "The panel settings are one row per instance, read with `settings.getWebServerSettings` by any member's key; every write needs an owner or admin key, and `updateRemoteServersOnly` and `updateEnforceSSO` also need a license. Nothing else needs one. Through `/api` every call needs a key, the procedures the source marks public included.",
    "live and source",
    [settings.status === 200, anonymous.status === 401, cloudAnonymous.status === 401],
    `With the owner key \`getWebServerSettings\` ${answer(settings)}, one row with id field: ${yesNo(typeof field(body, "id") === "string")} (${settingsFx}); without a key ${answer(anonymous)} (${anonymousFx}), while the public \`settings.isCloud\` ${answer(cloudAnonymous)} (${cloudAnonymousFx}). \`getIp\` ${ip.status} with a ${typeof ip.body}, value not recorded (${ipFx}); \`getPanelPortStatus\` ${answer(panelPort)}, port 3000 published: ${code(field(panelPort.body, "enabled"))}, panel host ${code(field(panelPort.body, "panelHost"))} (${panelPortFx}); \`whitelabeling.get\` without a license ${answer(whitelabeling)} (${whitelabelingFx}). From source: reads are \`protectedProcedure\` (any member); setters are \`adminProcedure\` (role \`owner\` or \`admin\` in the key's organization); \`updateRemoteServersOnly\`, \`updateEnforceSSO\` and \`whitelabeling.update\`/\`reset\` are \`enterpriseProcedure\`, which answers \`FORBIDDEN\` without a license; a member's read gets \`metricsConfig.server.token\` blanked.`,
  );
  row(
    "PANEL-2",
    "`getWebServerSettings` leaves `sshPrivateKey` out and returns every other field in plain text; `assignDomainServer`, `updateServerIp` and `admin.setupMonitoring` answer the whole row, private key included.",
    "live and source",
    [settings.status === 200, secretFields.length === 0, typeof token === "string"],
    `Top-level fields: ${keysOf(body)} (${settingsFx}). Credential fields present: ${list(secretFields.map(code))}. \`metricsConfig.server.token\` is a string, set: ${yesNo(typeof token === "string" && token !== "")} (value not recorded). \`whitelabelingConfig\` live has the fields ${keysOf(field(body, "whitelabelingConfig"))}. From source the private key is stored in the same row and only this read drops it: \`updateWebServerSettings\` returns the updated row through \`.returning()\`, which \`assignDomainServer\` and \`updateServerIp\` answer as is, and \`admin.setupMonitoring\` answers \`getWebServerSettings()\` from the service, which keeps the key. None of the three was called.`,
  );

  // Maintenance.
  const logStatus = await call("GET", "settings.getLogCleanupStatus");
  const logStatusFx = fx(logStatus, [...ERROR_KEEP, "$.enabled", "$.cronExpression"]);
  const cron = field(body, "logCleanupCron");
  row(
    "MAINT-1",
    "The maintenance settings are `enableDockerCleanup` (a daily prune at 23:50 on the host's clock) and `logCleanupCron` (when Traefik's access log is trimmed), both on the panel settings row; their setters need an owner or admin key and no license, and the one-off prunes are separate actions.",
    "live and source",
    [
      logStatus.status === 200,
      typeof field(body, "enableDockerCleanup") === "boolean",
      cron === null || typeof cron === "string",
    ],
    `\`getWebServerSettings\`: \`enableDockerCleanup\` ${code(field(body, "enableDockerCleanup"))}, \`logCleanupCron\` ${code(cron)} (${settingsFx}); \`getLogCleanupStatus\` ${answer(logStatus)} (${logStatusFx}). From source: \`updateDockerCleanup\` and \`updateLogCleanup\` are \`adminProcedure\`; \`initCronJobs\` schedules both jobs from the row when Dokploy starts; the six \`clean*\` prunes run at once and store nothing. \`cleanupCacheApplications\`, \`cleanupCacheOnPreviews\` and \`cleanupCacheOnCompose\` are on the row (${code(field(body, "cleanupCacheApplications"))}, ${code(field(body, "cleanupCacheOnPreviews"))}, ${code(field(body, "cleanupCacheOnCompose"))}) but no v0.31.4 operation writes or reads them.`,
  );
  row(
    "MAINT-2",
    "`getLogCleanupStatus` answers `{enabled, cronExpression}` derived from the row alone (`enabled` is `cronExpression !== null`); the maintenance values hold no secret.",
    "live and source",
    [
      field(logStatus.body, "cronExpression") === (cron ?? null),
      field(logStatus.body, "enabled") === (cron !== null && cron !== undefined),
    ],
    `Status keys ${keysOf(logStatus.body)}: \`enabled\` ${code(field(logStatus.body, "enabled"))}, \`cronExpression\` ${code(field(logStatus.body, "cronExpression"))}, the row's \`logCleanupCron\` ${code(cron)} (${logStatusFx}). From source the status never looks at the scheduled job, so it cannot tell whether a job runs.`,
  );

  // Monitoring.
  const containers = await call("GET", "docker.getContainersByAppNameMatch", { appName: "." });
  const monitoringRunning = asArray(containers.body).some((item) =>
    String(field(item, "name")).startsWith("dokploy-monitoring"),
  );
  const metrics = field(body, "metricsConfig");
  const monitoringOps = liveRouterOps.filter((name) => /monitoring/i.test(name));
  row(
    "MON-1",
    "Monitoring is `metricsConfig` on the panel settings row (and on each remote server's row); `admin.setupMonitoring` (owner or admin, no license) writes it and starts the `dokploy-monitoring` service, and no operation removes the service.",
    "live and source",
    [
      typeof metrics === "object" && metrics !== null,
      !monitoringOps.some((name) => /remove|uninstall|disable/i.test(name)),
    ],
    `\`metricsConfig\` keys ${keysOf(metrics)}, \`server\` keys ${keysOf(field(metrics, "server"))} (${settingsFx}). Live operations naming monitoring: ${list(monitoringOps.map(code))}. A \`dokploy-monitoring\` container runs on the host: ${yesNo(monitoringRunning)}. From source \`cleanMonitoring\` empties the data directory and leaves the service running.`,
  );
  row(
    "MON-2",
    "The monitoring read is the row's `metricsConfig`: refresh rates, port, retention, thresholds, the container include and exclude lists, and the bearer token in plain text for an owner or admin.",
    "live and source",
    [typeof field(metrics, "server", "port") === "number", typeof token === "string"],
    `\`server.type\` ${code(field(metrics, "server", "type"))}, \`port\` ${code(field(metrics, "server", "port"))}, \`refreshRate\` ${code(field(metrics, "server", "refreshRate"))}, \`retentionDays\` ${code(field(metrics, "server", "retentionDays"))}, \`cronJob\` ${code(field(metrics, "server", "cronJob"))}, token set: ${yesNo(typeof token === "string" && token !== "")} (${settingsFx}). From source a member who is not owner or admin gets the token as an empty string.`,
  );
  row(
    "MON-3",
    "`admin.setupMonitoring` is a full write of `metricsConfig`: every field is required, `type` is forced to `Dokploy`, missing include and exclude lists become `[]`; it validates `refreshRate >= 2`, a URL `urlCallback` and a non-empty `cronJob`, then pulls the image and creates or updates the `dokploy-monitoring` service, and answers the row.",
    "source",
    [true],
    "Not called: it installs a service with the Docker socket mounted (risky). Source: `apps/dokploy/server/api/routers/admin.ts` (the handler), `apiUpdateWebServerMonitoring` in `packages/server/src/db/schema/web-server-settings.ts` (validation) and `setupWebMonitoring` in `packages/server/src/setup/monitoring-setup.ts` (the service, image `dokploy/monitoring:latest` or `canary`). A safe live test needs a spare host or a second instance, since there is no uninstall.",
  );
  row(
    "MON-5",
    "Monitoring has no reset: the configuration can only be overwritten, and the service, once started, can only be removed outside Dokploy.",
    "source",
    [true],
    "No operation in the table clears `metricsConfig` or removes `dokploy-monitoring`; `cleanMonitoring` deletes and recreates the data directory only. The column's default (port 4500, refresh 60 s, retention 2 days, empty token) is a database default no call writes back.",
  );
  row(
    "MON-6",
    "A provider can detect drift in the stored configuration by comparing `metricsConfig` from `getWebServerSettings`, after applying what the write itself changes (`type`, empty lists); whether the service runs with it is not in any settings read.",
    "live and source",
    [typeof metrics === "object" && metrics !== null],
    `The live read returns the whole object (${settingsFx}); the running service can only be seen through the Docker listing (\`docker.getContainersByAppNameMatch\` shows \`dokploy-monitoring\`: ${yesNo(monitoringRunning)}). From source the service gets the configuration as an environment variable when it is created, so a change to the row alone does not reach it.`,
  );

  // Traefik.
  const tree = await call("GET", "settings.readDirectories");
  const entries = asArray(tree.body);
  const top = entries.map(
    (item) => `${String(field(item, "name"))} (${String(field(item, "type"))})`,
  );
  const dynamic = entries.find((item) => field(item, "name") === "dynamic");
  const dynamicFiles = asArray(field(dynamic, "children"));
  /** Where the certificate store is, found by name anywhere in the tree. */
  const findAcme = (items: ReadonlyArray<unknown>): string | undefined => {
    for (const item of items) {
      if (field(item, "name") === "acme.json") return String(field(item, "id"));
      const found = findAcme(asArray(field(item, "children")));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const acme = findAcme(entries);
  const treeFx = fx(
    withBody(tree, {
      topLevel: top,
      dynamicDirectory: field(dynamic, "id") ?? null,
      dynamicEntries: dynamicFiles.length,
      acmeJson: acme ?? null,
    }),
    ["$"],
  );
  const ports = await call("GET", "settings.getTraefikPorts");
  const portsFx = fx(ports, [...ERROR_KEEP, "$[].targetPort", "$[].publishedPort", "$[].protocol"]);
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
    "$.isUpdating",
    "$.lastUpdateError",
  ]);
  const env = await call("GET", "settings.readTraefikEnv");
  const envText = typeof env.body === "string" ? env.body : "";
  const envLines = envText.split("\n").filter((line) => line.trim() !== "");
  const credentialNames = envLines.filter((line) => CREDENTIAL_NAME.test(line.split("=")[0] ?? ""));
  const envFx = fx(
    withBody(env, {
      type: typeof env.body,
      lines: envLines.length,
      credentialLooking: credentialNames.length,
    }),
    ["$"],
  );
  row(
    "TRAEFIK-1",
    "Traefik's settings are files under one directory and the `dokploy-traefik` container's ports and environment; the file reads and writes need the `traefikFiles` permission (owners and admins have it), the rest an owner or admin key, and none a license.",
    "live and source",
    [tree.status === 200, ports.status === 200, overview.status === 200, env.status === 200],
    `\`readDirectories\` ${answer(tree)}: top level ${list(top.map(code))}, the dynamic directory is ${code(field(dynamic, "id"))} with ${dynamicFiles.length} entries (${treeFx}). \`getTraefikPorts\` ${answer(ports)} (${portsFx}); \`haveTraefikDashboardPortEnabled\` ${answer(dashboard)} (${dashboardFx}); \`haveActivateRequests\` ${answer(requests)} (${requestsFx}); \`getTraefikOverview\` ${answer(overview)}: state ${code(field(overview.body, "state"))}, image ${code(field(overview.body, "image"))}, status ${code(field(overview.body, "versionStatus"))} (${overviewFx}). \`readTraefikConfig\`, \`readWebServerTraefikConfig\` and \`readMiddlewareTraefikConfig\` were not called.`,
  );
  row(
    "TRAEFIK-2",
    "Traefik reads return raw text: `readTraefikEnv` the container's environment with values, `readTraefikFile` any file under the directory, so the certificate store and custom certificate keys under it are readable with the `traefikFiles.read` permission.",
    "live and source",
    [env.status === 200, typeof env.body === "string"],
    `\`readTraefikEnv\` ${env.status}: a ${typeof env.body} of ${envLines.length} line(s), ${credentialNames.length} with a name that looks like a credential; names and values not recorded (${envFx}). From source \`readTraefikFile\` reads any path that resolves inside the Traefik directory, \`acme.json\` (listed by \`readDirectories\` at ${code(acme)}) and \`dynamic/certificates/*/key.key\` included; the probe read only its own file.`,
  );

  // Server security.
  const servers = await call("GET", "server.all");
  const serversFx = fx(withBody(servers, asArray(servers.body).length), VALUE_KEEP, "count");
  const ssh = await call("GET", "serverSecurity.sshSecurity", { serverId: MISSING_SERVER_ID });
  const sshFx = fx(ssh, ERROR_KEEP, "missing-server");
  const audit = await call("GET", "server.security", { serverId: MISSING_SERVER_ID });
  const auditFx = fx(audit, ERROR_KEEP, "missing-server");
  row(
    "SEC-1",
    "Server security exists only for remote servers: the twelve `serverSecurity` operations take a `serverId` of a server with an SSH key, need the `server.read` or `server.create` permission and no license, and cannot reach the Dokploy host itself.",
    "live and source",
    [ssh.status !== 200, audit.status !== 200],
    `The instance has ${asArray(servers.body).length} remote server(s) (${serversFx}). \`serverSecurity.sshSecurity\` on a made-up id: ${answer(ssh)} (${sshFx}); \`server.security\`: ${answer(audit)} (${auditFx}). From source every handler runs \`assertServerAccess\`: the server must be in the key's organization and among the member's accessible servers, and must have an SSH key (\`PRECONDITION_FAILED\` otherwise). The commands run over SSH as the server's user with \`sudo\`.`,
  );
  row(
    "SEC-2",
    "The security reads return observations, not stored settings: effective `sshd -T` values, authorized key fingerprints and comments (no key material) with the one Dokploy uses marked, fail2ban's jails, bans and the `DEFAULT` section of Dokploy's own jail file, listening ports, pending updates and recent logins.",
    "source",
    [true],
    "Not called: the instance has no remote server. Source: `getSshSecurity`, `getFail2banStatus`, `getExposedPorts`, `getPendingUpdates` and `getServerActivity` in `packages/server/src/services/server-security.ts`. `fail2banStatus` also answers `panelIps`, the addresses it suggests to keep out of bans.",
  );
  row(
    "SEC-3",
    "Security writes are full writes of a few fields, validated by the router, that answer `true`: `configureFail2ban` rewrites `/etc/fail2ban/jail.d/dokploy.local` (bantime, findtime, maxretry, ignoreip) and restarts fail2ban; `updateSshSettings` writes an sshd drop-in (password login, root login, max tries), checks `sshd -t` and the effective values, reloads sshd, and reverts by itself unless Dokploy connects again within a deadline.",
    "source",
    [true],
    "Not called (risky): they change SSH and the firewall of a host. A safe live test needs a spare server added to the test instance with a key the suite owns, a console or snapshot to recover it, and an allowlist for the tunnel's address before any ban. Source: the router `apps/dokploy/server/api/routers/server-security.ts` (zod limits: bantime -1 or 60 to 31,536,000 s, findtime 60 to 86,400 s, maxretry 1 to 100, at most 50 ignoreip entries; maxAuthTries 1 to 10) and `configureFail2ban` and `updateSshSettings` in the service.",
  );
  row(
    "SEC-4",
    "Server security is per server: a key from another organization is refused, and so is a member without access to that server.",
    "source",
    [true],
    "`assertServerAccess` in the router compares `server.organizationId` with the session's organization and checks `getAccessibleServerIds`. Not tested live: it needs a remote server.",
  );
  row(
    "SEC-5",
    "Server security has no reset: fail2ban can be stopped (`setFail2banEnabled false`), and its jail file and the sshd drop-in stay; `fail2banStatus` shows the built-in defaults (3600, 600, 5, no ignoreip) when Dokploy's file is absent.",
    "source",
    [true],
    "No operation deletes `dokploy.local` or the sshd drop-in; `DEFAULT_FAIL2BAN_CONFIG` is what the read reports when there is no file (`managedByDokploy: false`).",
  );
  row(
    "SEC-6",
    "A provider can detect drift from the reads: `sshSecurity.settings` gives the effective values of the three SSH fields and `managedByDokploy`, and `fail2banStatus.config` the four jail fields parsed from Dokploy's file.",
    "source",
    [true],
    "Both reads parse live command output on each call, so they see changes made outside Dokploy; an sshd setting overridden elsewhere is reported as the effective value, and a jail value Dokploy's parser does not know is invisible.",
  );
};

// ---------------------------------------------------------------------------
// Part: panel and maintenance values, written and written back.

interface Restored {
  readonly name: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly exchange: Exchange;
}

/**
 * Write the value read before back, then read the row and compare the field
 * with what it was, as JSON text.
 */
const restore = async (
  name: string,
  before: unknown,
  write: () => Promise<Exchange>,
): Promise<Restored> => {
  const exchange = await write();
  const { row: after } = await readRow();
  return { name, before, after: after[name], exchange };
};

const restoredText = (restored: Restored, fixture: string): string =>
  `writing back ${code(restored.before)} ${answer(restored.exchange)} (${fixture}) and the row then held ${code(restored.after)}: the same text: ${yesNo(JSON.stringify(restored.before) === JSON.stringify(restored.after))}`;

const sameText = (restored: Restored | undefined): boolean =>
  restored !== undefined && JSON.stringify(restored.before) === JSON.stringify(restored.after);

/** Fields other than `name` and `updatedAt` that differ between two rows. */
const othersChanged = (
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  name: string,
): ReadonlyArray<string> =>
  Object.keys({ ...left, ...right }).filter(
    (key) => key !== name && key !== "updatedAt" && !jsonEqual(left[key], right[key]),
  );

/** Minutes past midnight on the host's clock, in its time zone. */
const hostMinutes = (time: unknown, zone: unknown): number | undefined => {
  if (typeof time !== "string" || typeof zone !== "string") return undefined;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(time));
  const hour = Number(parts.find((item) => item.type === "hour")?.value);
  const minute = Number(parts.find((item) => item.type === "minute")?.value);
  return Number.isFinite(hour) && Number.isFinite(minute) ? hour * 60 + minute : undefined;
};

const panelPart = async (): Promise<void> => {
  const S = "Writes";
  const start = await liveness();
  const before = await keepBefore();
  const { exchange: firstRead, row: first } = await readRow();
  const firstFx = fx(firstRead, SETTINGS_KEEP, "before");
  const kept = othersChanged(before, first, "");
  note(
    S,
    "Values before the first write",
    `The row read at the start (${firstFx}) matched the copy kept before this script's first write, \`updatedAt\` aside: ${yesNo(kept.length === 0)}${kept.length === 0 ? "" : ` (differs in ${list(kept.map(code))})`}. The copy is outside the repository and holds the monitoring token as a hash.`,
  );

  // buildsConcurrency.
  const concurrency = first.buildsConcurrency;
  const madeConcurrency = concurrency === 7 ? 6 : 7;
  let concurrencyBack: Restored | undefined;
  let concurrencyBackFx = "no fixture";
  try {
    const written = await call("POST", "settings.updateBuildsConcurrency", {
      buildsConcurrency: madeConcurrency,
    });
    const writtenFx = fx(written, VALUE_KEEP);
    const { exchange: readBack, row: afterWrite } = await readRow();
    const readBackFx = fx(readBack, SETTINGS_KEEP, "builds-concurrency-written");
    const others = othersChanged(first, afterWrite, "buildsConcurrency");
    const invalid: Array<string> = [];
    for (const [variant, value] of [
      ["zero", 0],
      ["above-limit", 101],
      ["fraction", 2.5],
    ] as const) {
      const refused = await call("POST", "settings.updateBuildsConcurrency", {
        buildsConcurrency: value,
      });
      invalid.push(
        `${code(value)}: ${answer(refused)}, failing ${failedFields(refused)} (${fx(refused, VALIDATION_KEEP, variant)})`,
      );
    }
    const missing = await call("POST", "settings.updateBuildsConcurrency", {});
    const missingFx = fx(missing, VALIDATION_KEEP, "missing-field");
    const { row: afterInvalid } = await readRow();
    const numericText = await call("POST", "settings.updateBuildsConcurrency", {
      buildsConcurrency: "3",
    });
    const numericTextFx = fx(numericText, VALIDATION_KEEP, "string");
    const { row: afterText } = await readRow();
    concurrencyBack = await restore("buildsConcurrency", concurrency, () =>
      call("POST", "settings.updateBuildsConcurrency", { buildsConcurrency: concurrency }),
    );
    concurrencyBackFx = fx(concurrencyBack.exchange, VALUE_KEEP, "restore");
    const { row: afterRestore } = await readRow();
    row(
      "PANEL-3",
      "A panel setter writes one field: `updateBuildsConcurrency` answers `true`, not the row, changes `buildsConcurrency` and `updatedAt` only, refuses a number outside the integers 1 to 100 with a 400 and stores a numeric string as its number.",
      "live",
      [
        written.status === 200 && written.body === true,
        afterWrite.buildsConcurrency === madeConcurrency,
        others.length === 0,
        afterWrite.updatedAt !== first.updatedAt,
        afterInvalid.buildsConcurrency === madeConcurrency,
        numericText.status === 200 && afterText.buildsConcurrency === 3,
      ],
      `From ${code(concurrency)} to ${code(madeConcurrency)}: ${answer(written)} (${writtenFx}); the row then held ${code(afterWrite.buildsConcurrency)} (${readBackFx}); other fields changed, \`updatedAt\` aside: ${list(others.map(code))}; \`updatedAt\` moved: ${yesNo(afterWrite.updatedAt !== first.updatedAt)}. Refused values: ${invalid.join("; ")}; with no field: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}); the row still held ${code(afterInvalid.buildsConcurrency)}. The string \`"3"\`: ${answer(numericText)} (${numericTextFx}), the row then held ${code(afterText.buildsConcurrency)}. Then ${restoredText(concurrencyBack, concurrencyBackFx)}. From source the value is read from the row each time the local build queue starts a job.`,
    );
    row(
      "PANEL-6",
      "A provider can detect drift on a panel value by reading the field back from `getWebServerSettings`; `updatedAt` moves on every write, a write of the same value included, so it says nothing about drift.",
      "live",
      [
        afterWrite.buildsConcurrency === madeConcurrency,
        sameText(concurrencyBack),
        afterRestore.updatedAt !== afterWrite.updatedAt,
      ],
      `The written value read back as sent (${code(afterWrite.buildsConcurrency)}) and the value written back as it was before (${code(concurrencyBack.after)}); \`updatedAt\` moved again on the write back: ${yesNo(afterRestore.updatedAt !== afterWrite.updatedAt)}.`,
    );
  } finally {
    if (concurrencyBack === undefined) {
      concurrencyBack = await restore("buildsConcurrency", concurrency, () =>
        call("POST", "settings.updateBuildsConcurrency", { buildsConcurrency: concurrency }),
      );
      concurrencyBackFx = fx(concurrencyBack.exchange, VALUE_KEEP, "restore");
    }
  }
  row(
    "PANEL-5",
    "Panel values have no reset of their own: `buildsConcurrency` can only be overwritten (its default is 1); the explicit clears are `cleanSSHPrivateKey` (the private key to null) and the licensed `whitelabeling.reset`.",
    "live and source",
    [sameText(concurrencyBack)],
    `The probe restored \`buildsConcurrency\` by writing the old value: ${restoredText(concurrencyBack, concurrencyBackFx)}. No v0.31.4 operation writes \`host\`, \`letsEncryptEmail\` or \`serverIp\` back to null except \`assignDomainServer\`, which takes the host as a string and rewrites the panel's Traefik file; it was not called.`,
  );

  // logCleanupCron.
  const logBefore = first.logCleanupCron ?? null;
  const madeCron = logBefore === "17 3 * * 1" ? "18 3 * * 1" : "17 3 * * 1";
  let logBack: Restored | undefined;
  let logBackFx = "no fixture";
  const writeLog = (cronExpression: unknown) =>
    call("POST", "settings.updateLogCleanup", { cronExpression });
  const status = async (variant: string): Promise<{ exchange: Exchange; text: string }> => {
    const exchange = await call("GET", "settings.getLogCleanupStatus");
    const fixture = fx(exchange, [...ERROR_KEEP, "$.enabled", "$.cronExpression"], variant);
    return {
      exchange,
      text: `status ${code(field(exchange.body, "enabled"))}, ${code(field(exchange.body, "cronExpression"))} (${fixture})`,
    };
  };
  try {
    const written = await writeLog(madeCron);
    const writtenFx = fx(written, VALUE_KEEP);
    const { row: afterWrite } = await readRow();
    const afterWriteStatus = await status("written");
    const others = othersChanged(first, afterWrite, "logCleanupCron");
    const cleared = await writeLog(null);
    const clearedFx = fx(cleared, VALUE_KEEP, "null");
    const { row: afterNull } = await readRow();
    const nullStatus = await status("null");
    const empty = await writeLog("");
    const emptyFx = fx(empty, VALUE_KEEP, "empty");
    const { row: afterEmpty } = await readRow();
    const invalidCron = await writeLog("not a cron");
    const invalidCronFx = fx(invalidCron, VALUE_KEEP, "invalid-cron");
    const { row: afterInvalid } = await readRow();
    const invalidStatus = await status("invalid-cron");
    const wrongType = await writeLog(5);
    const wrongTypeFx = fx(wrongType, VALUE_KEEP, "number");
    const missing = await call("POST", "settings.updateLogCleanup", {});
    const missingFx = fx(missing, VALIDATION_KEEP, "missing-field");
    logBack = await restore("logCleanupCron", logBefore, () => writeLog(logBefore));
    logBackFx = fx(logBack.exchange, VALUE_KEEP, "restore");
    const backStatus = await status("restored");
    row(
      "MAINT-3",
      "`updateLogCleanup` writes `logCleanupCron` only and answers `true`; it does not check the expression: an invalid one is stored and reported as enabled while no job runs.",
      "live",
      [
        written.status === 200 && written.body === true,
        afterWrite.logCleanupCron === madeCron,
        others.length === 0,
        invalidCron.status === 200,
        afterInvalid.logCleanupCron === "not a cron",
      ],
      `${code(madeCron)}: ${answer(written)} (${writtenFx}); the row held ${code(afterWrite.logCleanupCron)}, ${afterWriteStatus.text}; other fields changed, \`updatedAt\` aside: ${list(others.map(code))}. \`"not a cron"\`: ${answer(invalidCron)} (${invalidCronFx}); the row held ${code(afterInvalid.logCleanupCron)}, ${invalidStatus.text}. A number: ${answer(wrongType)} (${wrongTypeFx}); no field: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}). From source the handler cancels the running job, calls \`scheduleJob\`, which returns null for an expression it cannot parse instead of throwing, then stores the text anyway.`,
    );
    row(
      "MAINT-5",
      "The log cleanup has an explicit clear: `null` and the empty string both stop the job and store `null`, which the status reports as disabled.",
      "live",
      [
        cleared.status === 200,
        afterNull.logCleanupCron === null,
        field(nullStatus.exchange.body, "enabled") === false,
        empty.status === 200,
        afterEmpty.logCleanupCron === null,
      ],
      `\`null\`: ${answer(cleared)} (${clearedFx}), the row held ${code(afterNull.logCleanupCron)}, ${nullStatus.text}. \`""\`: ${answer(empty)} (${emptyFx}), the row held ${code(afterEmpty.logCleanupCron)}. \`enableDockerCleanup\` has no clear: it is a boolean with a database default of \`true\`.`,
    );
    note(
      S,
      "Log cleanup written back",
      `${restoredText(logBack, logBackFx)}; ${backStatus.text}. From source writing an expression back schedules the job again, as Dokploy does from the row when it starts.`,
    );
  } finally {
    if (logBack === undefined) {
      logBack = await restore("logCleanupCron", logBefore, () => writeLog(logBefore));
      logBackFx = fx(logBack.exchange, VALUE_KEEP, "restore");
    }
  }

  // enableDockerCleanup, away from the daily prune.
  const time = await call("GET", "server.getServerTime");
  const minutes = hostMinutes(field(time.body, "time"), field(time.body, "timezone"));
  pruneClear = minutes !== undefined && (minutes < PRUNE_MINUTE - 30 || minutes > PRUNE_MINUTE + 5);
  const cleanupBefore = first.enableDockerCleanup;
  let cleanupBack: Restored | undefined;
  let cleanupBackFx = "no fixture";
  if (!pruneClear || typeof cleanupBefore !== "boolean") {
    note(
      S,
      "Docker cleanup",
      "Not written: the host's clock was within 30 minutes of the daily prune, or unknown.",
    );
  } else {
    try {
      const written = await call("POST", "settings.updateDockerCleanup", {
        enableDockerCleanup: !cleanupBefore,
      });
      const writtenFx = fx(written, VALUE_KEEP);
      const { row: afterWrite } = await readRow();
      const others = othersChanged(first, afterWrite, "enableDockerCleanup");
      // A boolean field sent as text: what the API stores is read back after each.
      const strings: Array<string> = [];
      let falseText: unknown;
      for (const [variant, value] of [
        ["string-yes", "yes"],
        ["string-false", "false"],
      ] as const) {
        const sent = await call("POST", "settings.updateDockerCleanup", {
          enableDockerCleanup: value,
        });
        const { row: afterString } = await readRow();
        if (value === "false") falseText = afterString.enableDockerCleanup;
        strings.push(
          `${code(value)}: ${answer(sent)}, failing ${failedFields(sent)} (${fx(sent, VALIDATION_KEEP, variant)}), the row then held ${code(afterString.enableDockerCleanup)}`,
        );
      }
      note(
        S,
        "A boolean sent as text",
        `${strings.join("; ")}. Sent as text, the API turns any non-empty string into \`true\`, \`"false"\` included: ${yesNo(falseText === true)}. A provider must send JSON booleans.`,
      );
      cleanupBack = await restore("enableDockerCleanup", cleanupBefore, () =>
        call("POST", "settings.updateDockerCleanup", { enableDockerCleanup: cleanupBefore }),
      );
      cleanupBackFx = fx(cleanupBack.exchange, VALUE_KEEP, "restore");
      row(
        "MAINT-6",
        "A provider can detect drift on both maintenance values by reading the row: each write read back exactly, and each value written back read as it was; whether the in-memory jobs match the row is not readable.",
        "live and source",
        [
          afterWrite.enableDockerCleanup === !cleanupBefore,
          others.length === 0,
          sameText(cleanupBack),
          sameText(logBack),
        ],
        `\`updateDockerCleanup\` from ${code(cleanupBefore)} to ${code(!cleanupBefore)} at ${minutes === undefined ? "an unknown time" : `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`} on the host's clock: ${answer(written)} (${writtenFx}); the row held ${code(afterWrite.enableDockerCleanup)}; other fields changed, \`updatedAt\` aside: ${list(others.map(code))}. Then ${restoredText(cleanupBack, cleanupBackFx)}. Log cleanup: ${restoredText(logBack, logBackFx)}. From source enabling it schedules \`cleanupAll\` for 23:50 and disabling cancels that job; nothing is pruned by the write, and no read reports the job.`,
      );
    } finally {
      if (cleanupBack === undefined) {
        cleanupBack = await restore("enableDockerCleanup", cleanupBefore, () =>
          call("POST", "settings.updateDockerCleanup", { enableDockerCleanup: cleanupBefore }),
        );
        cleanupBackFx = fx(cleanupBack.exchange, VALUE_KEEP, "restore");
      }
      pruneClear = false;
    }
  }
  const end = await liveness();
  const changed = await differences();
  row(
    "RESTORE",
    "Every value this part wrote reads back as it was before the script's first write, and no write restarted Dokploy or Traefik.",
    "live",
    [
      sameText(concurrencyBack),
      sameText(logBack),
      cleanupBack === undefined || sameText(cleanupBack),
      changed.length === 0,
      sameProcesses(start, end),
    ],
    `\`buildsConcurrency\`: ${restoredText(concurrencyBack, concurrencyBackFx)}. \`logCleanupCron\`: ${restoredText(logBack, logBackFx)}. \`enableDockerCleanup\`: ${cleanupBack === undefined ? "not written" : restoredText(cleanupBack, cleanupBackFx)}. Fields of the row that differ from the copy kept before the first write, \`updatedAt\` aside: ${list(changed.map(code))}. After the part ${livenessText(start, end)}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: what another organization sees and changes.

const scopePart = async (): Promise<void> => {
  const start = await liveness();
  await keepBefore();
  const second = await openSecondOrg();
  const { exchange: adminRead, row: adminRow } = await readRow();
  const concurrency = adminRow.buildsConcurrency;
  const made = concurrency === 7 ? 6 : 7;
  let back: Restored | undefined;
  let backFx = "no fixture";
  try {
    const { exchange: secondRead, row: secondRow } = await readRow("second");
    const secondReadFx = fx(secondRead, [...SETTINGS_KEEP, "$.id"], "second");
    fx(adminRead, [...SETTINGS_KEEP, "$.id"], "admin");
    const sameRow =
      secondRow.id === adminRow.id &&
      jsonEqual(withoutUpdatedAt(secondRow), withoutUpdatedAt(adminRow));
    const secondStatus = await call("GET", "settings.getLogCleanupStatus", {}, { as: "second" });
    const adminStatus = await call("GET", "settings.getLogCleanupStatus");
    const secondStatusFx = fx(
      secondStatus,
      [...ERROR_KEEP, "$.enabled", "$.cronExpression"],
      "second",
    );
    const secondTree = await call("GET", "settings.readDirectories", {}, { as: "second" });
    const adminTree = await call("GET", "settings.readDirectories");
    const secondTreeFx = fx(
      withBody(secondTree, { entries: asArray(secondTree.body).length }),
      ["$"],
      "second",
    );
    const sameTree = jsonEqual(secondTree.body, adminTree.body);
    const written = await call(
      "POST",
      "settings.updateBuildsConcurrency",
      { buildsConcurrency: made },
      { as: "second" },
    );
    const writtenFx = fx(written, VALUE_KEEP, "second");
    const { exchange: seen, row: seenRow } = await readRow();
    const seenFx = fx(seen, SETTINGS_KEEP, "admin-after-second-write");
    back = await restore("buildsConcurrency", concurrency, () =>
      call("POST", "settings.updateBuildsConcurrency", { buildsConcurrency: concurrency }),
    );
    backFx = fx(back.exchange, VALUE_KEEP, "restore");
    row(
      "PANEL-4",
      "The panel settings are instance-wide: a key for another organization reads the same row and its write changes what the first organization reads.",
      "live and source",
      [sameRow, written.status === 200, seenRow.buildsConcurrency === made, sameText(back)],
      `A second organization, made by the probe and owned by the admin user, with its own key: \`getWebServerSettings\` ${answer(secondRead)}, the same row id and the same values as the admin organization's read: ${yesNo(sameRow)} (${secondReadFx}). Its \`updateBuildsConcurrency\` to ${code(made)}: ${answer(written)} (${writtenFx}); the admin organization then read ${code(seenRow.buildsConcurrency)} (${seenFx}). Then ${restoredText(back, backFx)}. From source \`getWebServerSettings\` takes the oldest row of \`webServerSettings\`, a table with no organization column, and \`adminProcedure\` checks only the role in the caller's own organization, so the owner or an admin of any organization changes the instance's settings.`,
    );
    row(
      "MAINT-4",
      "The cleanup schedules are instance-wide too, except the per-server Docker cleanup, which belongs to the server's organization; `updateDockerCleanup` with a `serverId` writes the server's row before it checks that organization.",
      "live and source",
      [jsonEqual(secondStatus.body, adminStatus.body)],
      `The second organization's \`getLogCleanupStatus\` matched the admin organization's: ${yesNo(jsonEqual(secondStatus.body, adminStatus.body))} (${secondStatusFx}). From source, with \`serverId\` the handler calls \`updateServerById\` and only then compares the server's \`organizationId\` with the session's, so a key from another organization changes \`enableDockerCleanup\` on a server it cannot see before it is refused. Not tested live: the instance has no remote server.`,
    );
    row(
      "MON-4",
      "The local monitoring configuration is instance-wide: another organization reads the same `metricsConfig`; a remote server's belongs to that server's organization.",
      "live and source",
      [jsonEqual(secondRow.metricsConfig, adminRow.metricsConfig)],
      `The second organization's \`metricsConfig\` matched the admin organization's: ${yesNo(jsonEqual(secondRow.metricsConfig, adminRow.metricsConfig))} (${secondReadFx}). From source \`admin.setupMonitoring\` is \`adminProcedure\` on the one row, and \`server.setupMonitoring\` refuses a server of another organization before it writes.`,
    );
    row(
      "TRAEFIK-4",
      "Traefik's files are instance-wide: another organization's key lists the same tree, and with `traefikFiles.write` it can write any file in it, routes of other organizations included.",
      "live and source",
      [secondTree.status === 200, sameTree],
      `The second organization's \`readDirectories\` ${answer(secondTree)}, the same tree as the admin organization's: ${yesNo(sameTree)} (${secondTreeFx}). From source the read and write handlers check the permission and, only when a \`serverId\` is given, the server's organization; for the Dokploy host there is no organization check.`,
    );
  } finally {
    if (back === undefined) {
      back = await restore("buildsConcurrency", concurrency, () =>
        call("POST", "settings.updateBuildsConcurrency", { buildsConcurrency: concurrency }),
      );
      backFx = fx(back.exchange, VALUE_KEEP, "restore");
    }
    await closeSecondOrg(second);
  }
  const end = await liveness();
  note(
    "Writes",
    "Second organization written back",
    `${restoredText(back, backFx)}. After the part ${livenessText(start, end)}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: a Traefik file of the probe's own.

/** One router for `host`, sent to a closed port. */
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

/** Poll Traefik until the host answers `status`; the time it took, or undefined. */
const waitFor = async (
  host: string,
  status: number,
  timeoutMs = 30_000,
): Promise<number | undefined> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if ((await traefikGet(host)) === status) return Date.now() - started;
    await sleep(250);
  }
  return undefined;
};

const waited = (ms: number | undefined): string =>
  ms === undefined ? "not within 30 s" : `after ${seconds(ms)}`;

const traefikPart = async (): Promise<void> => {
  const S = "Traefik file";
  const start = await liveness();
  const tree = ok(await call("GET", "settings.readDirectories"));
  const dynamicDir = field(
    asArray(tree.body).find((item) => field(item, "name") === "dynamic"),
    "id",
  );
  if (typeof dynamicDir !== "string" || !dynamicDir.startsWith("/")) {
    throw new Error("readDirectories did not list the dynamic directory.");
  }
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}traefik-${suffix()}`,
      description: "settings probes",
    }),
  );
  const projectId = stringField(project.body, "project", "projectId");
  trackedProjects.add(projectId);
  const app = ok(
    await call("POST", "application.create", {
      environmentId: stringField(project.body, "environment", "environmentId"),
      name: `${PREFIX}traefik`,
      appName: `${PREFIX}traefik`,
      description: "settings probes",
    }),
  );
  const applicationId = stringField(app.body, "applicationId");
  trackedApps.add(applicationId);
  const appName = stringField(app.body, "appName");
  if (!appName.startsWith(PREFIX)) throw new Error("the application's appName lost the prefix.");
  const path = `${dynamicDir}/${appName}.yml`;
  // A path under the probe's own file: no write there can succeed or create anything.
  const underFilePath = `${path}/${appName}.yml`;
  const host = `${appName}.invalid`;
  const movedHost = `${appName}-moved.invalid`;
  const listed = (body: unknown): boolean =>
    asArray(
      field(
        asArray(body).find((item) => field(item, "name") === "dynamic"),
        "children",
      ),
    ).some((item) => field(item, "id") === path);
  const before = await call("GET", "settings.readTraefikFile", { path });
  const beforeFx = fx(before, VALUE_KEEP, "before");
  const beforeHost = await traefikGet(host);
  if (before.status !== 200 || before.body !== null || !dynamicDir.endsWith("/dynamic")) {
    throw new Error(`${path} is not a new file under the dynamic directory.`);
  }
  traefikPaths.add(path);
  traefikPaths.add(underFilePath);
  const first = routeFile(appName, host);
  const moved = routeFile(appName, movedHost);
  let removed: Exchange | undefined;
  try {
    const written = await call("POST", "settings.updateTraefikFile", {
      path,
      traefikConfig: first,
    });
    const writtenFx = fx(written, VALUE_KEEP, "new-file");
    const readBack = await call("GET", "settings.readTraefikFile", { path });
    const readBackFx = fx(readBack, VALUE_KEEP, "new-file");
    const served = await waitFor(host, 502);
    const afterFirst = await liveness();
    const listedTree = await call("GET", "settings.readDirectories");
    const rewritten = await call("POST", "settings.updateTraefikFile", {
      path,
      traefikConfig: moved,
    });
    const rewrittenFx = fx(rewritten, VALUE_KEEP, "rewrite");
    const rereadBack = await call("GET", "settings.readTraefikFile", { path });
    const rereadBackFx = fx(rereadBack, VALUE_KEEP, "rewrite");
    const movedServed = await waitFor(movedHost, 502);
    const oldGone = await waitFor(host, 404);
    const afterRewrite = await liveness();
    const emptied = await call("POST", "settings.updateTraefikFile", { path, traefikConfig: "" });
    const emptiedFx = fx(emptied, VALIDATION_KEEP, "empty");
    const afterEmpty = await call("GET", "settings.readTraefikFile", { path });
    const lost = await call("POST", "settings.updateTraefikFile", {
      path: underFilePath,
      traefikConfig: first,
    });
    const lostFx = fx(lost, VALUE_KEEP, "under-own-file");
    const lostRead = await call("GET", "settings.readTraefikFile", { path: underFilePath });
    const lostReadFx = fx(lostRead, VALUE_KEEP, "under-own-file");
    removed = await call("POST", "application.delete", { applicationId }, LONG);
    trackedApps.delete(applicationId);
    const removedFx = fx(removed, [...ERROR_KEEP, "$.appName"]);
    const afterDelete = await call("GET", "settings.readTraefikFile", { path });
    const afterDeleteFx = fx(afterDelete, VALUE_KEEP, "after-application-delete");
    const movedGone = await waitFor(movedHost, 404);
    const afterDeleteTree = await call("GET", "settings.readDirectories");
    const end = await liveness();
    row(
      "TRAEFIK-3",
      "`updateTraefikFile` writes the whole file as sent and answers `true`; it does not check the content, refuses only an empty one, answers `true` when the write fails, and Traefik applies a new or changed file under `dynamic/` within seconds without a restart.",
      "live",
      [
        written.status === 200 && written.body === true,
        readBack.body === first,
        served !== undefined,
        rereadBack.body === moved,
        movedServed !== undefined && oldGone !== undefined,
        emptied.status === 400,
        lost.status === 200 && lostRead.body === null,
        sameProcesses(start, afterRewrite),
      ],
      `Before the write \`readTraefikFile\` ${answer(before)} (${beforeFx}) and Traefik answered ${beforeHost} for the made-up host. A new file \`dynamic/${appName}.yml\` with one router: ${answer(written)} (${writtenFx}); Traefik answered 502 (the route to a closed port) ${waited(served)}; ${livenessText(start, afterFirst)}; listed by \`readDirectories\`: ${yesNo(listed(listedTree.body))}. Rewritten for another host: ${answer(rewritten)} (${rewrittenFx}); the new host answered 502 ${waited(movedServed)} and the old one 404 ${waited(oldGone)}; ${livenessText(start, afterRewrite)}. An empty file: ${answer(emptied)}, failing ${failedFields(emptied)} (${emptiedFx}); the file still held the rewrite: ${yesNo(afterEmpty.body === moved)}. A file under the probe's file, as if it were a directory: ${answer(lost)} (${lostFx}), and reading it ${answer(lostRead)} (${lostReadFx}). From source \`writeTraefikConfigInPath\` logs and swallows a failed write. Traefik's file provider watches \`dynamic/\`; a dedicated setter such as \`updateTraefikConfig\` writes \`traefik.yml\`, which Traefik reads only when it starts.`,
    );
    row(
      "TRAEFIK-5",
      "There is no operation that removes a Traefik file or resets one: a file can only be overwritten with non-empty text, and the probe's file went away only because `application.delete` removes `dynamic/<appName>.yml`.",
      "live and source",
      [
        removed.status === 200,
        afterDelete.status === 200 && afterDelete.body === null,
        movedGone !== undefined,
        !listed(afterDeleteTree.body),
      ],
      `\`application.delete\` ${answer(removed)} (${removedFx}); then \`readTraefikFile\` ${answer(afterDelete)} (${afterDeleteFx}), the host answered 404 ${waited(movedGone)}, and \`readDirectories\` listed the file: ${yesNo(listed(afterDeleteTree.body))}; ${livenessText(start, end)}. From source the application's delete runs \`rm -f\` on \`<appName>.yml\` in the dynamic directory whether or not the application had domains. The dedicated setters for \`traefik.yml\`, \`dokploy.yml\` and \`middlewares.yml\` have no reset either, and \`updateTraefikPorts\` with \`[]\` removes extra ports by recreating the container.`,
    );
    row(
      "TRAEFIK-6",
      "A provider can detect drift on a Traefik file by comparing `readTraefikFile` with what it wrote: the read returns the bytes written, and `null` with a 200 for a file that does not exist.",
      "live",
      [
        readBack.body === first,
        rereadBack.body === moved,
        before.body === null,
        afterDelete.body === null,
      ],
      `Both writes read back byte for byte: ${yesNo(readBack.body === first)}, ${yesNo(rereadBack.body === moved)} (${readBackFx}, ${rereadBackFx}); a missing file read as ${code(before.body)} with status ${before.status}. From source the dedicated setters store text as sent too, but their reads (\`readTraefikConfig\` and the like) return \`null\` for a missing file and the probe did not call them.`,
    );
    note(S, "After the file was gone", `${livenessText(start, end)}.`);
  } finally {
    if (removed === undefined && trackedApps.has(applicationId)) {
      await call("POST", "application.delete", { applicationId }, LONG);
      trackedApps.delete(applicationId);
    }
    traefikPaths.clear();
    const left = await call("GET", "settings.readTraefikFile", { path });
    if (left.body !== null) {
      console.error(`settings probes: ${path} is still there after the application's delete.`);
    }
  }
};

// ---------------------------------------------------------------------------
// The SDK, notes and results.

const SDK_DIR = join(
  PROBES_DIR,
  "..",
  "node_modules",
  "@distilled.cloud",
  "dokploy",
  "src",
  "services",
);

/** The type the SDK declares for one field of one request interface, or `(absent)`. */
const sdkField = (file: string, name: string, fieldName: string): string => {
  const text = readFileSync(join(SDK_DIR, file), "utf8");
  const body = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1] ?? "";
  return new RegExp(`^\\s*${fieldName}\\??: (.*);$`, "m").exec(body)?.[1] ?? "(absent)";
};

const sdkRow = (): Row => {
  const defined = sdkOperations();
  const missing = SETTINGS_OPERATIONS.map((item) => item.operation).filter(
    (operation) => !defined.has(operation),
  );
  const secrets: ReadonlyArray<readonly [string, string, string]> = [
    ["settings.ts", "SaveSettingsSSHPrivateKeyRequest", "sshPrivateKey"],
    ["admin.ts", "SetupAdminMonitoringRequestMetricsConfigServer", "token"],
    ["settings.ts", "WriteSettingsTraefikEnvRequest", "env"],
  ];
  const plain = secrets
    .filter(([file, name, fieldName]) => !sdkField(file, name, fieldName).includes("Redacted"))
    .map(
      ([file, name, fieldName]) =>
        `\`${name}.${fieldName}\` (${code(sdkField(file, name, fieldName))})`,
    );
  return {
    id: "SDK",
    claim:
      "The published SDK has every operation of the table except the two left out of the OpenAPI document; it types the settings secrets as plain strings and every response as `unknown`.",
    verdict:
      jsonEqual(missing.toSorted(), ["settings.readStats", "settings.readStatsLogs"]) &&
      plain.length === secrets.length
        ? "confirmed"
        : "partly",
    basis: "live and source",
    evidence: `\`@distilled.cloud/dokploy\` lacks ${list(missing.map((operation) => code(operation)))} of the ${SETTINGS_OPERATIONS.length} operations in the table. Secret request fields typed without \`Redacted\`: ${list(plain)}. \`UpdateSettingsLogCleanupRequest.cronExpression\` is ${code(sdkField("settings.ts", "UpdateSettingsLogCleanupRequest", "cronExpression"))}, which matches the clear by \`null\` (MAINT-5). Every operation, mutations included, retries transient errors with core's \`makeDefault\` policy unless the caller provides \`Retry.none\` (\`src/retry.ts\`), so a provider must turn retries off for the risky ones (a retried \`reloadServer\` or \`cleanAll\` runs twice).`,
  };
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_NAMES: Record<Part, string> = {
  reads: "Reads and source answers",
  panel: "Panel and maintenance values written and written back",
  scope: "A second organization",
  traefik: "A Traefik file of the probe's own",
};
const ROW_GROUPS = ["OPS", "PANEL", "MAINT", "MON", "TRAEFIK", "SEC", "RESTORE", "SDK"];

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
  const allRows = [...notes.flatMap((item) => item.rows), sdkRow()].toSorted(
    (left, right) => order(left.id) - order(right.id),
  );
  const sectionNames = [...new Set(notes.flatMap((item) => item.sections.map((s) => s.name)))];
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    SETTINGS_HEADING,
    "",
    `Written by \`probes/settings.ts\` (\`mise exec -- pnpm probes:settings\`, or one part at a time with \`mise exec -- node probes/settings.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license. Parts run: ${runs === "" ? "none" : runs}. The operations are sorted from source into four classes before any was called. **read**: no side effect. **reversible**: a stored value that reads back exactly and can be written back, with no restart, no file under Traefik's main configuration and no effect on reaching the panel. **risky**: restarts or reloads Traefik or the panel, rewrites Traefik's main or panel configuration, changes the panel's host, port, HTTPS or certificate, changes SSH or the firewall, installs or removes containers, or prunes Docker objects. **forbidden**: could lock the API key or the tunnel out. The probe client sends only reads and an allowlist of writes: three reversible values, each written back in \`finally\` and compared, and one Traefik file of its own (\`dynamic/${PREFIX}*.yml\`, one router for an \`.invalid\` host, removed by deleting the application it is named after). Risky and forbidden operations are answered from source, marked as such. Row ids: OPS the operations of the running instance, PANEL the panel settings, MAINT the cleanup schedules, MON monitoring, TRAEFIK Traefik's configuration, SEC the server security policy. The number is the question: 1 operations, keys and license, 2 reads and secrets, 3 writes, 4 scope, 5 reset, 6 drift. Fixtures are under \`probes/fixtures/settings/<part>/\`.`,
    "",
    "### Operations by class",
    "",
    "The table lives in `probes/settings-operations.ts`.",
    "",
    ...classificationTable(),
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
    "### What a safe live test of the rest would need",
    "",
    "| Settings | Needs |",
    "|---|---|",
    "| Traefik restarts and recreations (`reloadTraefik`, `toggleDashboard`, `updateTraefikPorts`, `writeTraefikEnv`, `updateTraefik`) and `traefik.yml`, `dokploy.yml` and `middlewares.yml` | A second instance, or a snapshot of this one, with no other test running: each restart drops every route for a moment, and a bad main file keeps Traefik down until it is fixed by hand. |",
    "| Panel host, HTTPS, certificate and port 3000 (`assignDomainServer`, `togglePanelPort`), `updateServerIp`, `reloadServer`, `updateServer` | A second instance reached by another path than the tunnel, and a console on its host to publish port 3000 again. |",
    "| Prunes (`clean*`) and `cleanAllDeploymentQueue` | An instance with nothing on it but the test's own images, volumes and queue. |",
    "| Monitoring (`admin.setupMonitoring`, `server.setupMonitoring`, `cleanMonitoring`) | A spare host or instance: the service cannot be removed through the API. |",
    "| Server security (`serverSecurity.*`, `server.update`) | A spare remote server with a console or snapshot, the tunnel's address in fail2ban's `ignoreip` first. |",
    "| Licensed settings (`updateRemoteServersOnly`, `updateEnforceSSO`, `whitelabeling.update`/`reset`) | A license, and for SSO an instance whose sign-in nobody else needs. |",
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
  panel: panelPart,
  scope: scopePart,
  traefik: traefikPart,
};

const describeSwept = (swept: Record<string, number>): string =>
  Object.keys(swept).length === 0
    ? "nothing"
    : Object.entries(swept)
        .map(([what, count]) => `${count} ${what}(s)`)
        .join(", ");

/** Run one part between two sweeps; true when it finished and left nothing behind. */
const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  called.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (Object.keys(swept).length > 0) {
    console.log(`settings probes: removed ${describeSwept(swept)} left by an earlier run.`);
  }
  let failure: unknown;
  try {
    await RUNNERS[part]();
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const cleanup = `\`project.all\` ${left.projects}, \`tag.all\` ${left.tags} (\`${part}/*.after-cleanup.json\`); organizations and API keys named \`${PREFIX}*\`: ${left.organizations} and ${left.keys}. The final sweep removed ${describeSwept(final)}. The admin key still reads \`user.get\` in its organization: ${yesNo(left.adminKey)}. Settings fields that differ from the copy kept before the first write, \`updatedAt\` aside: ${list(left.changed.map(code))}.`;
  const dirty =
    left.projects + left.tags + left.organizations + left.keys > 0 ||
    !left.adminKey ||
    left.changed.length > 0;
  console.log(`settings probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`settings probes: ${part} failed: ${printable(errorText(failure))}`);
    if (failure instanceof Error && failure.stack !== undefined) {
      console.error(printable(failure.stack));
    }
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
  for (const item of rows) console.log(`settings probes: ${item.id} ${item.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `settings probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  protectedIds = await readProtected();
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) {
    const finished = await runPart(part);
    clean = finished && clean;
    // A part that failed may have found the instance not answering; stop rather than go on.
    if (!finished) break;
  }
  writeSafe(RESULTS_PATH, joinResults({ ...readResults(), settings: resultText() }));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `settings probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets in ${scan.withSecret} file(s)`}.`,
  );
  return clean && scan.withSecret === 0 ? 0 : 1;
};

process.exitCode = await main();
