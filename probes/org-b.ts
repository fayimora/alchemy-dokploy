/**
 * Probe Dokploy's AI providers and their allowlist, DNS providers and
 * records, vault providers, and telemetry providers with their server
 * binding. Writes fixtures under `probes/fixtures/org-b/<part>/` and the
 * AI, DNS, vault and telemetry part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:org-b`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Everything it creates is named `alchemy-test-org-b-*` and
 * holds made-up `canary-` credentials only. Every endpoint it stores points
 * at a closed port on the Dokploy host or at a documentation address, so no
 * request leaves for a real AI, DNS, vault or telemetry service.
 *
 * Each part runs on its own: pass part names (`ai`, `dns`, `vault`,
 * `telemetry`) to run only those. A part saves its findings in `notes.json`
 * beside its fixtures, and every run rebuilds this script's part of
 * `RESULTS.md` from the notes of all parts.
 *
 * Organization scope is probed through a second organization the part
 * creates, with an API key of its own; both are removed at the end of the
 * part. The probe client reads the ids of the admin user, its organizations,
 * memberships and API keys first and refuses any write that names one.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  type Client,
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  ORG_B_HEADING,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  field,
  joinResults,
  makeCanary,
  makeClient,
  readResults,
  registerPublic,
  registerSecret,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";

type Verdict = "confirmed" | "refuted" | "partly";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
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

const PARTS = ["ai", "dns", "vault", "telemetry"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-org-b-";
const DIR = join(FIXTURES_DIR, "org-b");
/** What Dokploy shows in place of a stored secret, and accepts back as "keep it". */
const MASK = "********";
/** Nothing listens on port 1 of the Dokploy host, so a connection there is refused at once. */
const REFUSED_URL = "http://127.0.0.1:1";
/** Documentation address (RFC 5737): nothing answers, so a connection there waits for a timeout. */
const UNREACHABLE_IP = "192.0.2.10";
const MISSING_ID = `${PREFIX}missing-id`;
/** The image of the vault probe's application; its deploys fail before any pull. */
const IMAGE = "busybox:1.37";
/** Calls that may wait on an unreachable host. */
const LONG = { timeoutMs: 180_000 } as const;
const FINAL = new Set(["done", "error", "cancelled"]);

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
registerPublic(MASK);

// ---------------------------------------------------------------------------
// The guarded client.

type As = "admin" | "second";
const clients: { admin: Client; second: Client | undefined } = {
  admin: makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? ""),
  second: undefined,
};

/**
 * Ids no write may name: the admin user, its membership, every organization
 * and membership that existed before the run, and every API key not named
 * with the prefix (the suite's own key among them).
 */
let protectedIds: ReadonlySet<string> = new Set();
const createdOrganizations = new Set<string>();
const createdKeys = new Set<string>();
const trackedServers = new Set<string>();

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

/** Writes on users and organizations this script may send; every other one is refused. */
const ACCOUNT_WRITES = new Set([
  "organization.create",
  "organization.delete",
  "user.createApiKey",
  "user.deleteApiKey",
]);

/** Why a write must not be sent, or undefined when it may. */
const refusal = (as: As, operation: string, input: Record<string, unknown>): string | undefined => {
  const text = JSON.stringify(input);
  if ([...protectedIds].some((id) => text.includes(id))) {
    return "it names the admin user, one of its organizations, memberships or API keys";
  }
  if (
    (operation.startsWith("user.") || operation.startsWith("organization.")) &&
    !ACCOUNT_WRITES.has(operation)
  ) {
    return "it writes a user or an organization";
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
  if (operation === "ai.saveCustomProviders" && as === "admin") {
    return "it writes the admin organization's allowlist";
  }
  if (
    (operation === "telemetryProvider.deployOnServer" ||
      operation === "telemetryProvider.removeOnServer") &&
    !trackedServers.has(String(input.serverId))
  ) {
    return "it changes the Vector agent on the Dokploy host or on a server this script did not make";
  }
  return undefined;
};

/** Values to look for in every answer, by kind: the made-up credentials. */
const watched = new Map<string, string>();
/** For each kind of watched value, the operations whose answer held it. */
const plainAnswers = new Map<string, Set<string>>();
/** Every operation this part called. */
const called = new Set<string>();

/** A made-up credential, watched in every answer under its kind. */
const canary = (kind: string): string => {
  const value = makeCanary();
  watched.set(kind, value);
  return value;
};

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  options: { readonly as?: As; readonly timeoutMs?: number } = {},
): Promise<Exchange> => {
  const as = options.as ?? "admin";
  if (method === "POST") {
    const reason = refusal(as, operation, input);
    if (reason !== undefined) throw new Error(`refusing to send ${operation}: ${reason}.`);
  }
  const client = clients[as];
  if (client === undefined) throw new Error(`there is no ${as} key for ${operation}.`);
  called.add(operation);
  const exchange = await client.call(method, operation, input, { timeoutMs: options.timeoutMs });
  const text = exchange.body === undefined ? "" : JSON.stringify(exchange.body);
  for (const [kind, value] of watched) {
    if (text.includes(value)) {
      const set = plainAnswers.get(kind) ?? new Set<string>();
      set.add(`\`${operation}\``);
      plainAnswers.set(kind, set);
    }
  }
  return exchange;
};

interface Timed {
  /** The answer, or undefined when none came before the probe's timeout. */
  readonly exchange: Exchange | undefined;
  readonly ms: number;
}

const timed = async (work: () => Promise<Exchange>): Promise<Timed> => {
  const started = Date.now();
  try {
    const exchange = await work();
    return { exchange, ms: Date.now() - started };
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return { exchange: undefined, ms: Date.now() - started };
    }
    throw error;
  }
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
// Fixtures and notes.

let currentPart: Part = "ai";
/** Write a fixture under the current part and name it in backticks for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(exchange, keep, variant, join(DIR, currentPart));
  return `\`${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json\``;
};
/** The same, for an answer that may not have come. */
const fxTimed = (result: Timed, keep: ReadonlyArray<string>, variant?: string): string =>
  result.exchange === undefined ? "no fixture" : fx(result.exchange, keep, variant);
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
/** A list answer reduced to the rows this script made. */
const ours = (exchange: Exchange, name: string): Exchange =>
  withBody(
    exchange,
    asArray(exchange.body).filter((item) => String(field(item, name)).startsWith(PREFIX)),
  );
/** The keep list for a list of rows, from the keep list of one row. */
const listKeep = (keep: ReadonlyArray<string>): ReadonlyArray<string> =>
  keep
    .filter((path) => !(ERROR_KEEP as ReadonlyArray<string>).includes(path))
    .map((path) => path.replace(/^\$\./, "$[]."));

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
/** Record a claim; it is confirmed when every check holds and refuted when none does. */
const row = (id: string, claim: string, checks: ReadonlyArray<boolean>, evidence: string) => {
  const passed = checks.filter(Boolean).length;
  const verdict: Verdict =
    passed === checks.length ? "confirmed" : passed === 0 ? "refuted" : "partly";
  rows.push({ id, claim, verdict, evidence });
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
/** What a call answered, in a few words; canaries in a message are replaced. */
const answer = (exchange: Exchange | undefined): string => {
  if (exchange === undefined) return "no answer before the probe's timeout";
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
const timedAnswer = (result: Timed): string =>
  `${answer(result.exchange)} after ${seconds(result.ms)}`;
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
const findBy = (items: unknown, name: string, value: unknown): unknown =>
  asArray(items).find((item) => field(item, name) === value);
const has = (items: unknown, name: string, value: unknown): boolean =>
  findBy(items, name, value) !== undefined;
/** The operations whose answers held a watched value, or "none". */
const heldBy = (kind: string): string => list([...(plainAnswers.get(kind) ?? [])]);
/** Whether an answer of `operation` held the watched value of `kind`. */
const heldIn = (kind: string, operation: string): boolean =>
  plainAnswers.get(kind)?.has(`\`${operation}\``) ?? false;
/** Whether this one answer holds the watched value of `kind`. */
const holds = (exchange: Exchange, kind: string): boolean =>
  JSON.stringify(exchange.body ?? null).includes(watched.get(kind) ?? "\u0000");

const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;

const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<T> => {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const value = await input.read();
    if (input.done(value) || Date.now() > deadline) return value;
    await sleep(input.intervalMs ?? 1_000);
  }
};

// ---------------------------------------------------------------------------
// The second organization.

interface SecondOrg {
  readonly organizationId: string;
  readonly keyId: string;
}

const ORG_KEEP = [...ERROR_KEEP, "$.id", "$.name", "$.createdAt", "$.metadata"] as const;
const KEY_KEEP = [
  ...ERROR_KEEP,
  "$.id",
  "$.name",
  "$.enabled",
  "$.rateLimitEnabled",
  "$.expiresAt",
] as const;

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
      name: `${PREFIX}key-${suffix()}`,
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

/** Delete the second organization, then its key. Answers the organization delete. */
const closeSecondOrg = async (second: SecondOrg): Promise<Exchange> => {
  clients.second = undefined;
  const removed = await call(
    "POST",
    "organization.delete",
    { organizationId: second.organizationId },
    LONG,
  );
  fx(removed, ERROR_KEEP, "second");
  fx(await call("POST", "user.deleteApiKey", { apiKeyId: second.keyId }), ERROR_KEEP, "second");
  return removed;
};

// ---------------------------------------------------------------------------
// Projects, applications and deploys.

const trackedProjects = new Set<string>();
const trackedApps = new Set<string>();
const trackedAi = new Set<string>();
const trackedDns = new Set<string>();
const trackedVault = new Set<string>();
const trackedTelemetry = new Set<string>();
const trackedSshKeys = new Set<string>();

const createProject = async (): Promise<{ projectId: string; environmentId: string }> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${currentPart}-${suffix()}`,
      description: "org-b probes",
    }),
  );
  const projectId = stringField(project.body, "project", "projectId");
  trackedProjects.add(projectId);
  return { projectId, environmentId: stringField(project.body, "environment", "environmentId") };
};

interface Deployed {
  readonly status: string;
  readonly errorMessage: unknown;
  readonly log: ReadonlyArray<string>;
}

/** The log lines of a deployment, ids replaced. */
const readLog = async (deploymentId: unknown): Promise<ReadonlyArray<string>> => {
  if (typeof deploymentId !== "string") return [];
  const exchange = await call("GET", "deployment.readLogs", { deploymentId });
  const text = typeof exchange.body === "string" ? exchange.body : "";
  return text
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replaceAll(/\b[0-9a-f]{12,64}\b/g, "<id>")
        .replace(/^\[[^\]]+\]\s*/, "")
        .slice(0, 200),
    )
    .filter((line) => line !== "")
    .map(printable);
};

/** Deploy an application and wait for the new deployment row to be final. */
const deployApp = async (applicationId: string): Promise<Deployed> => {
  const rowsOf = async () =>
    asArray(ok(await call("GET", "deployment.all", { applicationId })).body);
  const known = new Set((await rowsOf()).map((item) => field(item, "deploymentId")));
  ok(
    await call("POST", "application.deploy", {
      applicationId,
      title: `${PREFIX}deploy`,
      description: "",
    }),
  );
  const last = await pollUntil({
    read: rowsOf,
    done: (listed) =>
      listed.some(
        (item) =>
          !known.has(field(item, "deploymentId")) && FINAL.has(String(field(item, "status"))),
      ),
    timeoutMs: 120_000,
  });
  const found = last.find((item) => !known.has(field(item, "deploymentId")));
  return {
    status: String(field(found, "status")),
    errorMessage: field(found, "errorMessage"),
    log: await readLog(field(found, "deploymentId")),
  };
};

const deployedText = (deployed: Deployed): string =>
  `went ${code(deployed.status)}, \`errorMessage\` ${code(deployed.errorMessage)}, log ends ${list(
    deployed.log.slice(-3).map((line) => code(line)),
  )}`;

// ---------------------------------------------------------------------------
// Clean-up.

/** Ids of the rows in a list answer that carry the prefix, plus the ones this run tracked. */
const sweepIds = async (
  operation: string,
  idName: string,
  tracked: ReadonlySet<string>,
): Promise<Set<string>> => {
  const ids = new Set(tracked);
  for (const item of asArray((await call("GET", operation)).body)) {
    const id = field(item, idName);
    if (String(field(item, "name")).startsWith(PREFIX) && typeof id === "string") ids.add(id);
  }
  return ids;
};

/**
 * Remove everything this run made and every leftover named with the prefix:
 * applications and projects, AI, DNS, vault and telemetry providers, servers,
 * SSH keys, then the second organizations and their keys.
 */
const sweep = async (): Promise<Record<string, number>> => {
  const removed: Record<string, number> = {};
  const count = (what: string, exchange: Exchange) => {
    if (exchange.status === 200) removed[what] = (removed[what] ?? 0) + 1;
  };
  const projects = await sweepIds("project.all", "projectId", trackedProjects);
  for (const projectId of projects) {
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
  for (const aiId of await sweepIds("ai.getAll", "aiId", trackedAi)) {
    count("AI provider", await call("POST", "ai.delete", { aiId }));
  }
  for (const dnsProviderId of await sweepIds("dnsProvider.all", "dnsProviderId", trackedDns)) {
    count("DNS provider", await call("POST", "dnsProvider.remove", { dnsProviderId }));
  }
  for (const vaultProviderId of await sweepIds(
    "vaultProvider.all",
    "vaultProviderId",
    trackedVault,
  )) {
    count("vault provider", await call("POST", "vaultProvider.remove", { vaultProviderId }));
  }
  for (const telemetryProviderId of await sweepIds(
    "telemetryProvider.all",
    "telemetryProviderId",
    trackedTelemetry,
  )) {
    count(
      "telemetry provider",
      await call("POST", "telemetryProvider.remove", { telemetryProviderId }, LONG),
    );
  }
  for (const serverId of await sweepIds("server.all", "serverId", trackedServers)) {
    trackedServers.add(serverId);
    count("server", await call("POST", "server.remove", { serverId }, LONG));
  }
  for (const sshKeyId of await sweepIds("sshKey.all", "sshKeyId", trackedSshKeys)) {
    count("SSH key", await call("POST", "sshKey.remove", { sshKeyId }));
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
  for (const tracked of [
    trackedProjects,
    trackedApps,
    trackedAi,
    trackedDns,
    trackedVault,
    trackedTelemetry,
    trackedServers,
    trackedSshKeys,
  ]) {
    tracked.clear();
  }
  return removed;
};

/** Rows named with the prefix in each list this script touches, and whether the admin key still works. */
const leftovers = async (): Promise<{ counts: Record<string, number>; adminKey: boolean }> => {
  const counts: Record<string, number> = {};
  for (const operation of [
    "project.all",
    "tag.all",
    "ai.getAll",
    "dnsProvider.all",
    "vaultProvider.all",
    "telemetryProvider.all",
    "server.all",
    "sshKey.all",
    "organization.all",
  ]) {
    const filtered = ours(await call("GET", operation), "name");
    fx(filtered, ["$[].name"], "after-cleanup");
    counts[operation] = asArray(filtered.body).length;
  }
  const me = await call("GET", "user.get");
  const keys = withBody(
    me,
    asArray(field(me.body, "user", "apiKeys")).filter((key) =>
      String(field(key, "name")).startsWith(PREFIX),
    ),
  );
  fx(keys, ["$[].name"], "after-cleanup");
  counts["user.get apiKeys"] = asArray(keys.body).length;
  return {
    counts,
    adminKey: me.status === 200 && field(me.body, "organizationId") === record.organizationId,
  };
};

// ---------------------------------------------------------------------------
// Part: AI providers and the allowlist.

const AI_KEEP = [
  ...ERROR_KEEP,
  "$.aiId",
  "$.name",
  "$.apiUrl",
  "$.apiKey",
  "$.model",
  "$.isEnabled",
  "$.organizationId",
  "$.createdAt",
] as const;
const ALLOWLIST_KEEP = [...ERROR_KEEP, "$[].name", "$[].apiUrl"] as const;
const AI_MODEL = "alchemy-test-model";

const aiPart = async (): Promise<void> => {
  const apiUrl = `${REFUSED_URL}/v1`;
  const unreachableUrl = `http://${UNREACHABLE_IP}/v1`;
  const missing = await call("POST", "ai.create", {});
  const missingFx = fx(missing, VALIDATION_KEEP, "missing-fields");
  const adminAllowlist = ok(await call("GET", "ai.getCustomProviders"));
  const adminAllowlistFx = fx(adminAllowlist, ALLOWLIST_KEEP, "admin");

  // Create.
  const name = `${PREFIX}ai-${suffix()}`;
  const created = await timed(() =>
    call("POST", "ai.create", {
      name,
      apiUrl,
      apiKey: canary("AI API key"),
      model: AI_MODEL,
      isEnabled: true,
    }),
  );
  const createdFx = fxTimed(created, ERROR_KEEP);
  const listed = ok(await call("GET", "ai.getAll"));
  const listedFx = fx(ours(listed, "name"), listKeep(AI_KEEP));
  const aiId = String(field(findBy(listed.body, "name", name), "aiId"));
  trackedAi.add(aiId);
  const listedHasKey = asArray(ours(listed, "name").body).some((item) =>
    Object.hasOwn(item as object, "apiKey"),
  );
  const one = ok(await call("GET", "ai.one", { aiId }));
  const oneFx = fx(one, AI_KEEP);
  const enabled = ok(await call("GET", "ai.getEnabledProviders"));
  const enabledOurs = withBody(
    enabled,
    asArray(enabled.body).filter((item) => field(item, "aiId") === aiId),
  );
  const enabledFx = fx(enabledOurs, ["$[].aiId", "$[].name", "$[].model"], "created");
  const duplicate = await call("POST", "ai.create", {
    name,
    apiUrl,
    apiKey: "",
    model: AI_MODEL,
    isEnabled: true,
  });
  const duplicateFx = fx(duplicate, ERROR_KEEP, "duplicate-name-empty-key");
  const sameName = asArray((await call("GET", "ai.getAll")).body).filter(
    (item) => field(item, "name") === name,
  );
  for (const item of sameName) trackedAi.add(String(field(item, "aiId")));
  const otherId = String(
    field(
      sameName.find((item) => field(item, "aiId") !== aiId),
      "aiId",
    ),
  );
  row(
    "AI-1",
    "AI providers (router `ai`) exist in v0.31.4 and answer an owner key without a license.",
    [created.exchange?.status === 200, one.status === 200, listed.status === 200],
    `\`ai.create\` ${answer(created.exchange)} (${createdFx}), \`ai.getAll\` ${answer(listed)} (${listedFx}), \`ai.one\` ${answer(one)} (${oneFx}), \`ai.getEnabledProviders\` ${answer(enabled)} (${enabledFx}), \`ai.getCustomProviders\` ${answer(adminAllowlist)} (${adminAllowlistFx}). No license is installed on the instance. From source every operation checks the \`ai\` permission, which owners and admins hold on every instance; \`saveCustomProviders\` needs the owner or admin role.`,
  );
  row(
    "AI-2",
    "`ai.create` requires `name`, `apiUrl`, `apiKey` (may be empty), `model` and `isEnabled` and answers no id; the row is found by name in `ai.getAll`; names are not unique and there is no field for a marker besides `name`.",
    [
      missing.status === 400,
      created.exchange?.status === 200 && field(created.exchange.body, "aiId") === undefined,
      aiId !== "undefined",
      duplicate.status === 200 && sameName.length === 2,
    ],
    `With no fields: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}). With all five: ${timedAnswer(created)}, body keys ${keysOf(created.exchange?.body)}, an \`aiId\` in it: ${yesNo(field(created.exchange?.body, "aiId") !== undefined)} (${createdFx}). \`ai.getAll\` listed the row by its name with keys ${keysOf(findBy(listed.body, "name", name))} (${listedFx}). A second create with the same name and an empty \`apiKey\`: ${answer(duplicate)} (${duplicateFx}); rows with that name afterwards: ${sameName.length}. The row has no description or label; \`name\`, \`model\` and \`apiUrl\` are the strings the caller chooses.`,
  );
  row(
    "AI-3",
    "No AI read returns the API key: `ai.one` masks it as `********`, `ai.getAll` and `ai.getEnabledProviders` leave it out.",
    [field(one.body, "apiKey") === MASK, !listedHasKey, heldBy("AI API key") === "none"],
    `\`ai.one\` \`apiKey\`: ${code(field(one.body, "apiKey"))} (${oneFx}); \`ai.getAll\` rows have an \`apiKey\` key: ${yesNo(listedHasKey)} (${listedFx}); \`ai.getEnabledProviders\` keys ${keysOf(asArray(enabledOurs.body)[0])} (${enabledFx}); answers that held the made-up key: ${heldBy("AI API key")}. From source the key column is plain text, not encrypted.`,
  );

  // Update.
  const nameOnly = await call("POST", "ai.update", { aiId, name: `${name}-renamed` });
  const nameOnlyFx = fx(nameOnly, ERROR_KEEP, "name-only");
  const afterNameOnly = ok(await call("GET", "ai.one", { aiId }));
  const noKey = await call("POST", "ai.update", {
    aiId,
    name,
    apiUrl,
    model: AI_MODEL,
    isEnabled: true,
  });
  const noKeyFx = fx(noKey, ERROR_KEEP, "no-api-key");
  const masked = await timed(() =>
    call("POST", "ai.update", {
      aiId,
      name,
      apiUrl,
      apiKey: MASK,
      model: `${AI_MODEL}-2`,
      isEnabled: true,
    }),
  );
  const maskedFx = fxTimed(masked, ERROR_KEEP, "mask");
  const afterMask = ok(await call("GET", "ai.one", { aiId }));
  const urlWithMask = await call("POST", "ai.update", {
    aiId,
    name,
    apiUrl: `${REFUSED_URL}/v2`,
    apiKey: MASK,
    model: AI_MODEL,
    isEnabled: true,
  });
  const urlWithMaskFx = fx(urlWithMask, ERROR_KEEP, "url-with-mask");
  const replaced = await call("POST", "ai.update", {
    aiId,
    name,
    apiUrl,
    apiKey: canary("AI API key, replaced"),
    model: AI_MODEL,
    isEnabled: false,
  });
  const replacedFx = fx(replaced, ERROR_KEEP, "new-key-disabled");
  const afterReplace = ok(await call("GET", "ai.one", { aiId }));
  const afterReplaceFx = fx(afterReplace, AI_KEEP, "after-update");
  const enabledAfter = ok(await call("GET", "ai.getEnabledProviders"));
  const notFound = await call("POST", "ai.update", { aiId: MISSING_ID, name });
  const notFoundFx = fx(notFound, ERROR_KEEP, "not-found");
  row(
    "AI-4",
    "`ai.update` is a full write: a call without `apiKey` fails with a database error (500), `********` keeps the stored key unless `apiUrl` changes, the answer is not the row, and nothing contacts the provider.",
    [
      nameOnly.status !== 200,
      noKey.status !== 200,
      masked.exchange?.status === 200 && field(afterMask.body, "model") === `${AI_MODEL}-2`,
      urlWithMask.status === 400,
      replaced.status === 200,
      notFound.status === 404,
    ],
    `With \`name\` only: ${answer(nameOnly)} (${nameOnlyFx}); read back, name ${code(field(afterNameOnly.body, "name"))}. With every field but \`apiKey\`: ${answer(noKey)} (${noKeyFx}). With \`apiKey\` \`********\` and a new model: ${timedAnswer(masked)}, body keys ${keysOf(masked.exchange?.body)} (${maskedFx}); model read back ${code(field(afterMask.body, "model"))}. A new \`apiUrl\` with \`********\`: ${answer(urlWithMask)} (${urlWithMaskFx}). A new key and \`isEnabled\` false: ${answer(replaced)} (${replacedFx}); \`ai.one\` then \`isEnabled\` ${code(field(afterReplace.body, "isEnabled"))}, \`apiKey\` ${code(field(afterReplace.body, "apiKey"))} (${afterReplaceFx}); still listed by \`ai.getEnabledProviders\`: ${yesNo(has(enabledAfter.body, "aiId", aiId))}. An id that does not exist: ${answer(notFound)} (${notFoundFx}). From source, update runs an insert with \`on conflict do update\`, so every NOT NULL column of the insert must be sent, and a missing \`apiKey\` becomes undefined.`,
  );

  // Calls that reach the provider.
  const refused = await timed(() =>
    call(
      "POST",
      "ai.testConnection",
      { apiUrl, apiKey: watched.get("AI API key"), model: AI_MODEL },
      LONG,
    ),
  );
  const refusedFx = fxTimed(refused, ERROR_KEEP, "refused");
  const unreachable = await timed(() =>
    call(
      "POST",
      "ai.testConnection",
      { apiUrl: unreachableUrl, apiKey: watched.get("AI API key"), model: AI_MODEL },
      LONG,
    ),
  );
  const unreachableFx = fxTimed(unreachable, ERROR_KEEP, "unreachable");
  const storedKey = await timed(() =>
    call("GET", "ai.getModels", { apiUrl, apiKey: MASK, aiId }, LONG),
  );
  const storedKeyFx = fxTimed(storedKey, ERROR_KEEP, "stored-key");
  const modelsUnreachable = await timed(() =>
    call(
      "GET",
      "ai.getModels",
      { apiUrl: unreachableUrl, apiKey: watched.get("AI API key") ?? "" },
      LONG,
    ),
  );
  const modelsUnreachableFx = fxTimed(modelsUnreachable, ERROR_KEEP, "unreachable");
  const disabledAnalyze = await call("POST", "ai.analyzeLogs", {
    aiId,
    logs: "alchemy-test log line",
    context: "build",
  });
  const disabledAnalyzeFx = fx(disabledAnalyze, ERROR_KEEP, "disabled");
  row(
    "AI-7",
    "Create and update store the URL and key without contacting the provider; `testConnection` and `getModels` call it and, with an unreachable URL, fail with the connection error rather than hang.",
    [
      created.ms < 2_000 && masked.ms < 2_000,
      refused.exchange?.status === 400,
      unreachable.exchange !== undefined && unreachable.exchange.status !== 200,
      storedKey.exchange?.status === 400,
      modelsUnreachable.exchange !== undefined && modelsUnreachable.exchange.status !== 200,
    ],
    `\`ai.create\` answered after ${seconds(created.ms)} and the masked \`ai.update\` after ${seconds(masked.ms)}, both with \`apiUrl\` on a closed port. \`ai.testConnection\` to the closed port: ${timedAnswer(refused)} (${refusedFx}); to \`${UNREACHABLE_IP}\`: ${timedAnswer(unreachable)} (${unreachableFx}). \`ai.getModels\` with \`aiId\` and \`apiKey\` \`********\`, which sends the stored key: ${timedAnswer(storedKey)} (${storedKeyFx}); with a made-up key to \`${UNREACHABLE_IP}\`: ${timedAnswer(modelsUnreachable)} (${modelsUnreachableFx}). \`ai.analyzeLogs\` on the disabled row: ${answer(disabledAnalyze)} (${disabledAnalyzeFx}). Answers that held the first made-up key: ${heldBy("AI API key")}; the second: ${heldBy("AI API key, replaced")}. From source, \`getModels\` goes through Dokploy's \`providerFetch\` (a 15 s timeout, though the connection gives up first, after 10 s; private addresses are blocked only on Cloud) and \`testConnection\`, \`analyzeLogs\` and \`suggest\` through the AI SDK's \`generateText\`.`,
  );

  // Delete.
  const removed = await call("POST", "ai.delete", { aiId });
  const removedFx = fx(removed, ERROR_KEEP);
  const gone = await call("GET", "ai.one", { aiId });
  const goneFx = fx(gone, ERROR_KEEP, "after-delete");
  const again = await call("POST", "ai.delete", { aiId });
  const againFx = fx(again, ERROR_KEEP, "not-found");
  row(
    "AI-5",
    "`ai.delete` answers `true`; nothing references an AI provider, so nothing refuses or cascades; a second delete is a 404.",
    [removed.status === 200 && removed.body === true, gone.status === 404, again.status === 404],
    `\`ai.delete\`: ${answer(removed)} (${removedFx}); \`ai.one\` then ${answer(gone)} (${goneFx}); again: ${answer(again)} (${againFx}). From source no table has a foreign key to \`ai\`, and \`ai.deploy\` turns a suggestion into a Compose service without a link to the provider.`,
  );

  // Organization scope and the allowlist, in a second organization.
  const second = await openSecondOrg();
  let cascade: Exchange | undefined;
  try {
    const secondList = ok(await call("GET", "ai.getAll", {}, { as: "second" }));
    const secondListFx = fx(secondList, listKeep(AI_KEEP), "second");
    const crossRead = await call("GET", "ai.one", { aiId: otherId }, { as: "second" });
    const crossReadFx = fx(crossRead, ERROR_KEEP, "other-organization");
    const blockedUrl = `${REFUSED_URL}/blocked`;
    const secondName = `${PREFIX}ai-second-${suffix()}`;
    const aiInput = (rowName: string, url: string) => ({
      name: rowName,
      apiUrl: url,
      apiKey: "",
      model: AI_MODEL,
      isEnabled: true,
    });
    ok(await call("POST", "ai.create", aiInput(secondName, blockedUrl), { as: "second" }));
    const secondRowId = String(
      field(
        findBy((await call("GET", "ai.getAll", {}, { as: "second" })).body, "name", secondName),
        "aiId",
      ),
    );
    const adminList = ok(await call("GET", "ai.getAll"));
    const crossWrite = await call(
      "POST",
      "ai.update",
      { aiId: otherId, ...aiInput(secondName, apiUrl) },
      { as: "second" },
    );
    const crossWriteFx = fx(crossWrite, ERROR_KEEP, "other-organization");
    row(
      "AI-6",
      "AI providers belong to one organization: another organization's key neither lists, reads nor updates them.",
      [
        !has(secondList.body, "aiId", otherId),
        crossRead.status === 404,
        !has(adminList.body, "aiId", secondRowId),
        crossWrite.status === 404,
      ],
      `A key for a second organization: \`ai.getAll\` listed the first organization's row: ${yesNo(has(secondList.body, "aiId", otherId))} (${secondListFx}); \`ai.one\` on it ${answer(crossRead)} (${crossReadFx}); \`ai.update\` on it ${answer(crossWrite)} (${crossWriteFx}). The admin key's \`ai.getAll\` listed the second organization's row: ${yesNo(has(adminList.body, "aiId", secondRowId))}. A row in another organization answers 404, the same as a missing one. From source each row carries \`organizationId\` with a foreign key that cascades on organization delete.`,
    );

    // The allowlist.
    const before = ok(await call("GET", "ai.getCustomProviders", {}, { as: "second" }));
    const beforeFx = fx(before, ALLOWLIST_KEEP, "second-before");
    const saved = await call(
      "POST",
      "ai.saveCustomProviders",
      { providers: [{ name: `${PREFIX}allowed`, apiUrl }] },
      { as: "second" },
    );
    const savedFx = fx(saved, ALLOWLIST_KEEP, "second");
    const after = ok(await call("GET", "ai.getCustomProviders", {}, { as: "second" }));
    const afterFx = fx(after, ALLOWLIST_KEEP, "second-after");
    const adminAfter = ok(await call("GET", "ai.getCustomProviders"));
    const organizationRow = ok(
      await call(
        "GET",
        "organization.one",
        { organizationId: second.organizationId },
        { as: "second" },
      ),
    );
    const organizationRowFx = fx(organizationRow, ORG_KEEP, "second-with-allowlist");
    const metadata = String(field(organizationRow.body, "metadata"));
    const denied = await call("POST", "ai.create", aiInput(`${secondName}-denied`, blockedUrl), {
      as: "second",
    });
    const deniedFx = fx(denied, ERROR_KEEP, "not-allowed");
    const slash = await call("POST", "ai.create", aiInput(`${secondName}-slash`, `${apiUrl}/`), {
      as: "second",
    });
    const slashFx = fx(slash, ERROR_KEEP, "allowed-trailing-slash");
    const oldRow = await call("GET", "ai.one", { aiId: secondRowId }, { as: "second" });
    const oldRowUpdate = await call(
      "POST",
      "ai.update",
      { aiId: secondRowId, ...aiInput(secondName, blockedUrl), apiKey: MASK },
      { as: "second" },
    );
    const oldRowUpdateFx = fx(oldRowUpdate, ERROR_KEEP, "not-allowed-existing-row");
    const oldRowTest = await timed(() =>
      call(
        "POST",
        "ai.testConnection",
        { apiUrl: blockedUrl, apiKey: "", model: AI_MODEL },
        { as: "second", ...LONG },
      ),
    );
    const oldRowTestFx = fxTimed(oldRowTest, ERROR_KEEP, "not-allowed");
    ok(
      await call(
        "POST",
        "ai.saveCustomProviders",
        { providers: [{ name: `${PREFIX}other`, apiUrl: `${REFUSED_URL}/v3` }] },
        { as: "second" },
      ),
    );
    const afterReplaceList = ok(await call("GET", "ai.getCustomProviders", {}, { as: "second" }));
    const afterReplaceListFx = fx(afterReplaceList, ALLOWLIST_KEEP, "second-replaced");
    const badUrl = await call(
      "POST",
      "ai.saveCustomProviders",
      { providers: [{ name: `${PREFIX}bad`, apiUrl: "not a url" }] },
      { as: "second" },
    );
    const badUrlFx = fx(badUrl, VALIDATION_KEEP, "bad-url");
    const cleared = await call(
      "POST",
      "ai.saveCustomProviders",
      { providers: [] },
      { as: "second" },
    );
    const clearedFx = fx(cleared, ALLOWLIST_KEEP, "empty");
    const afterClear = ok(await call("GET", "ai.getCustomProviders", {}, { as: "second" }));
    const open = await call("POST", "ai.create", aiInput(`${secondName}-open`, blockedUrl), {
      as: "second",
    });
    const openFx = fx(open, ERROR_KEEP, "after-allowlist-cleared");
    const unchanged = JSON.stringify(adminAfter.body) === JSON.stringify(adminAllowlist.body);
    row(
      "ALLOW-1",
      "The AI provider allowlist is one list per organization, kept in the organization row's `metadata`: `ai.getCustomProviders` reads it, `ai.saveCustomProviders` replaces it whole and answers the list, and `[]` empties it; no license is needed.",
      [
        saved.status === 200,
        asArray(after.body).length === 1,
        metadata.includes("aiProviders") && metadata.includes(apiUrl),
        asArray(afterReplaceList.body).length === 1 &&
          field(asArray(afterReplaceList.body)[0], "apiUrl") === `${REFUSED_URL}/v3`,
        cleared.status === 200 && asArray(afterClear.body).length === 0,
        badUrl.status === 400,
        unchanged,
      ],
      `The admin organization's list before: ${answer(adminAllowlist)} (${adminAllowlistFx}). The second organization's list before: ${answer(before)} (${beforeFx}). \`ai.saveCustomProviders\` with one entry: ${answer(saved)} (${savedFx}); read back as a list of ${asArray(after.body).length} (${afterFx}). The admin organization's list after it is unchanged: ${yesNo(unchanged)}. \`organization.one\` for the second organization: \`metadata\` is a ${typeof field(organizationRow.body, "metadata")} holding \`aiProviders\` and the URL: ${yesNo(metadata.includes("aiProviders") && metadata.includes(apiUrl))} (${organizationRowFx}). Saving another one-entry list left a list of ${asArray(afterReplaceList.body).length}, the new entry (${afterReplaceListFx}). An entry whose \`apiUrl\` is not a URL: ${answer(badUrl)}, failing ${failedFields(badUrl)} (${badUrlFx}). \`[]\`: ${answer(cleared)} (${clearedFx}); read back as a list of ${asArray(afterClear.body).length}. There is no delete operation; \`[]\` is the empty state, and an empty list allows every URL.`,
    );
    row(
      "ALLOW-2",
      "A non-empty allowlist refuses `ai.create` and `ai.update` with an `apiUrl` not on it (a trailing slash is ignored), including an unchanged URL on an older row; rows made before it stay, and `testConnection` is not checked against it.",
      [
        denied.status === 403,
        slash.status === 200,
        oldRow.status === 200,
        oldRowUpdate.status === 403,
        oldRowTest.exchange !== undefined && oldRowTest.exchange.status !== 403,
        open.status === 200,
      ],
      `With \`${apiUrl}\` allowed: a create with another URL ${answer(denied)} (${deniedFx}); with the allowed URL and a trailing slash ${answer(slash)} (${slashFx}). A row made before the list, on the other URL: \`ai.one\` ${answer(oldRow)}; \`ai.update\` sending its own URL again ${answer(oldRowUpdate)} (${oldRowUpdateFx}); \`ai.testConnection\` on that URL ${timedAnswer(oldRowTest)} (${oldRowTestFx}). After \`[]\`, a create on that URL: ${answer(open)} (${openFx}). The admin organization's list was never written: the probe client refuses \`ai.saveCustomProviders\` with the admin key.`,
    );
  } finally {
    cascade = await closeSecondOrg(second);
  }
  note(
    "AI providers",
    "Organization delete",
    `\`organization.delete\` of the second organization: ${answer(cascade)}. No key can read its AI rows afterwards, so the cascade is from source (\`organizationId\` references \`organization.id\` on delete cascade); the allowlist goes with the organization row.`,
  );
  note(
    "AI providers",
    "The API key in a query string",
    `\`ai.getModels\` is a GET, in Dokploy and in the SDK, so the API key it takes travels in the URL's query string (${storedKeyFx}, ${modelsUnreachableFx}), where proxies and access logs keep it. Sending \`********\` with \`aiId\` avoids that: Dokploy then uses the stored key.`,
  );
  note(
    "AI providers",
    "Operations not called",
    "`ai.suggest` and `ai.analyzeLogs` on an enabled row call the model; `ai.deploy` creates a Compose service from a suggestion and does not call the provider. They need a model endpoint and were left out.",
  );
};

// ---------------------------------------------------------------------------
// Part: DNS providers and records.

const DNS_KEEP = [
  ...ERROR_KEEP,
  "$.dnsProviderId",
  "$.name",
  "$.providerType",
  "$.config",
  "$.organizationId",
  "$.createdAt",
] as const;

const dnsPart = async (): Promise<void> => {
  const missing = await call("POST", "dnsProvider.create", {});
  const missingFx = fx(missing, VALIDATION_KEEP, "missing-fields");
  const badName = await call("POST", "dnsProvider.create", {
    name: "alchemy test with spaces",
    config: { providerType: "cloudflare", apiToken: canary("refused cloudflare apiToken") },
  });
  const badNameFx = fx(badName, VALIDATION_KEEP, "bad-name");
  const configs: Record<string, Record<string, unknown>> = {
    cloudflare: { providerType: "cloudflare", apiToken: canary("cloudflare apiToken") },
    route53: {
      providerType: "route53",
      accessKeyId: canary("route53 accessKeyId"),
      secretAccessKey: canary("route53 secretAccessKey"),
    },
    porkbun: {
      providerType: "porkbun",
      apiKey: canary("porkbun apiKey"),
      secretApiKey: canary("porkbun secretApiKey"),
    },
    infomaniak: { providerType: "infomaniak", apiToken: canary("infomaniak apiToken") },
    ovh: {
      providerType: "ovh",
      endpoint: "ovh-eu",
      applicationKey: canary("ovh applicationKey"),
      applicationSecret: canary("ovh applicationSecret"),
      consumerKey: canary("ovh consumerKey"),
      zone: "alchemy-test.invalid",
    },
  };
  const ids = new Map<string, string>();
  const names = new Map<string, string>();
  const createdText: Array<string> = [];
  let slowest = 0;
  for (const [type, config] of Object.entries(configs)) {
    const name = `${PREFIX}dns-${type}-${suffix()}`;
    names.set(type, name);
    const created = await timed(() => call("POST", "dnsProvider.create", { name, config }));
    slowest = Math.max(slowest, created.ms);
    const id = field(created.exchange?.body, "dnsProviderId");
    if (typeof id === "string") {
      ids.set(type, id);
      trackedDns.add(id);
    }
    createdText.push(`${type} ${timedAnswer(created)} (${fxTimed(created, DNS_KEEP, type)})`);
  }
  const cloudflareId = ids.get("cloudflare") ?? "";
  const cloudflareName = names.get("cloudflare") ?? "";
  const marker = await call("POST", "dnsProvider.create", {
    name: `${PREFIX}dns-marker-${suffix()}`,
    config: { providerType: "cloudflare", apiToken: MASK, note: `${PREFIX}marker` },
  });
  const markerFx = fx(marker, DNS_KEEP, "extra-config-field");
  const markerId = field(marker.body, "dnsProviderId");
  if (typeof markerId === "string") trackedDns.add(markerId);
  const duplicate = await call("POST", "dnsProvider.create", {
    name: cloudflareName,
    config: configs.cloudflare,
  });
  const duplicateFx = fx(duplicate, ERROR_KEEP, "duplicate-name");
  const all = ok(await call("GET", "dnsProvider.all"));
  const allFx = fx(ours(all, "name"), listKeep(DNS_KEEP));
  const one = ok(await call("GET", "dnsProvider.one", { dnsProviderId: cloudflareId }));
  const oneFx = fx(one, DNS_KEEP);
  for (const type of ["route53", "porkbun", "infomaniak", "ovh"]) {
    fx(
      await call("GET", "dnsProvider.one", { dnsProviderId: ids.get(type) ?? "" }),
      DNS_KEEP,
      type,
    );
  }
  const secretKinds = [
    "cloudflare apiToken",
    "route53 secretAccessKey",
    "porkbun secretApiKey",
    "infomaniak apiToken",
    "ovh applicationSecret",
    "ovh consumerKey",
  ];
  const plainKinds = ["route53 accessKeyId", "porkbun apiKey", "ovh applicationKey"];
  row(
    "DNS-1",
    "DNS providers (router `dnsProvider`, five types) exist in v0.31.4 and answer an owner key without a license.",
    [ids.size === 5, all.status === 200, one.status === 200],
    `Creates: ${createdText.join("; ")}. \`dnsProvider.all\` ${answer(all)} (${allFx}); \`dnsProvider.one\` ${answer(one)} (${oneFx}). No license is installed; from source the router checks the \`dnsProvider\` permission, which owners and admins hold.`,
  );
  row(
    "DNS-2",
    "`dnsProvider.create` needs `name` (letters, digits, `-` and `_`, unique per organization) and a typed `config`, and answers the row with its id and a masked config; a duplicate name is a 500 quoting the failed SQL, not the 409 the code means to send; unknown config keys are dropped, so only `name` can hold a marker.",
    [
      missing.status === 400,
      badName.status === 400,
      ids.has("cloudflare"),
      duplicate.status === 500,
      marker.status === 200 && field(marker.body, "config", "note") === undefined,
    ],
    `With no fields: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}). A name with spaces: ${answer(badName)}, failing ${failedFields(badName)} (${badNameFx}). Each create answered the row, keys ${keysOf(one.body)}. A config with an extra \`note\` key: ${answer(marker)}, \`note\` kept: ${yesNo(field(marker.body, "config", "note") !== undefined)} (${markerFx}); the \`apiToken\` sent there was \`********\` and was stored as is, since a new row has nothing to merge it with. The same name again: ${answer(duplicate)} (${duplicateFx}).`,
  );
  row(
    "DNS-3",
    "DNS reads mask the secret config fields as `********` and return the other credential fields in plain text: Route 53's access key id, Porkbun's API key and OVH's application key. A create that fails on the unique name answers a 500 whose message lists the query parameters, the secret included.",
    [
      secretKinds.every(
        (kind) => !heldIn(kind, "dnsProvider.one") && !heldIn(kind, "dnsProvider.all"),
      ),
      plainKinds.every((kind) => heldIn(kind, "dnsProvider.one")),
      holds(duplicate, "cloudflare apiToken"),
    ],
    `Answers that held each made-up value: ${[...secretKinds, ...plainKinds].map((kind) => `${kind}: ${heldBy(kind)}`).join("; ")}. The Cloudflare token reached a \`dnsProvider.create\` answer through the duplicate-name 500 (${duplicateFx}): its message holds the token: ${yesNo(holds(duplicate, "cloudflare apiToken"))}. \`dnsProvider.one\` config for Cloudflare: ${code(printable(JSON.stringify(field(one.body, "config"))))} (${oneFx}). From source the masked fields are \`apiToken\` (Cloudflare, Infomaniak), \`secretAccessKey\` (Route 53), \`secretApiKey\` (Porkbun), \`applicationSecret\` and \`consumerKey\` (OVH); the config column is plain \`jsonb\`, not encrypted.`,
  );

  // Update.
  const renamed = `${cloudflareName}-renamed`;
  const nameOnly = await call("POST", "dnsProvider.update", {
    dnsProviderId: cloudflareId,
    name: renamed,
  });
  const nameOnlyFx = fx(nameOnly, VALIDATION_KEEP, "name-only");
  const masked = await timed(() =>
    call("POST", "dnsProvider.update", {
      dnsProviderId: cloudflareId,
      name: renamed,
      config: { providerType: "cloudflare", apiToken: MASK },
    }),
  );
  const maskedFx = fxTimed(masked, DNS_KEEP, "mask");
  const typeChange = await call("POST", "dnsProvider.update", {
    dnsProviderId: cloudflareId,
    name: renamed,
    config: { providerType: "route53", accessKeyId: "alchemy-test-id", secretAccessKey: MASK },
  });
  const typeChangeFx = fx(typeChange, ERROR_KEEP, "type-change-with-mask");
  const replaced = await timed(() =>
    call("POST", "dnsProvider.update", {
      dnsProviderId: cloudflareId,
      name: renamed,
      config: { providerType: "cloudflare", apiToken: canary("cloudflare apiToken, replaced") },
    }),
  );
  const replacedFx = fxTimed(replaced, DNS_KEEP, "new-token");
  const clash = await call("POST", "dnsProvider.update", {
    dnsProviderId: cloudflareId,
    name: names.get("route53") ?? "",
    config: { providerType: "cloudflare", apiToken: MASK },
  });
  const clashFx = fx(clash, ERROR_KEEP, "duplicate-name");
  const notFound = await call("POST", "dnsProvider.update", {
    dnsProviderId: MISSING_ID,
    name: renamed,
    config: { providerType: "cloudflare", apiToken: MASK },
  });
  const notFoundFx = fx(notFound, ERROR_KEEP, "not-found");
  row(
    "DNS-4",
    "`dnsProvider.update` is a full write of `name` and `config` that answers the masked row; `********` keeps a stored secret of the same type and is refused with a new type; made-up credentials are stored without contacting the provider; an update that fails on the unique name answers a 500 that quotes the stored secret, even when the caller sent `********`.",
    [
      nameOnly.status === 400,
      masked.exchange?.status === 200,
      typeChange.status === 400,
      replaced.exchange?.status === 200,
      clash.status === 500,
      holds(clash, "cloudflare apiToken, replaced"),
      notFound.status === 404,
      masked.ms < 2_000 && replaced.ms < 2_000,
    ],
    `With \`name\` only: ${answer(nameOnly)}, failing ${failedFields(nameOnly)} (${nameOnlyFx}). With \`apiToken\` \`********\`: ${timedAnswer(masked)}, name now ${code(field(masked.exchange?.body, "name"))} (${maskedFx}). Another type with \`********\`: ${answer(typeChange)} (${typeChangeFx}). A new made-up token: ${timedAnswer(replaced)} (${replacedFx}). Another row's name: ${answer(clash)} (${clashFx}). An id that does not exist: ${answer(notFound)} (${notFoundFx}). Creates took at most ${seconds(slowest)}. A read cannot show whether \`********\` kept the old token, since it is masked either way, but the name clash does: it sent \`********\`, and its 500 message holds the token stored by the previous update: ${yesNo(holds(clash, "cloudflare apiToken, replaced"))}.`,
  );

  // Records, without any call to a DNS provider.
  const dnsRecord = { type: "A", name: "alchemy-test", content: UNREACHABLE_IP, ttl: 60 };
  const zone = { dnsProviderId: MISSING_ID, zoneId: "alchemy-test-zone" };
  const testEmpty = await call("POST", "dnsProvider.testConnection", {});
  const testEmptyFx = fx(testEmpty, ERROR_KEEP, "empty");
  const recordMissing = await call("POST", "dnsProvider.createRecord", {});
  const recordMissingFx = fx(recordMissing, VALIDATION_KEEP, "missing-fields");
  const recordType = await call("POST", "dnsProvider.createRecord", {
    ...dnsRecord,
    ...zone,
    type: "BOGUS",
  });
  const recordTypeFx = fx(recordType, VALIDATION_KEEP, "bad-type");
  const recordNoProvider = await call("POST", "dnsProvider.createRecord", {
    ...dnsRecord,
    ...zone,
  });
  const recordNoProviderFx = fx(recordNoProvider, ERROR_KEEP, "not-found");
  const updateNoProvider = await call("POST", "dnsProvider.updateRecord", {
    ...dnsRecord,
    ...zone,
    recordId: "alchemy-test-record",
  });
  const updateNoProviderFx = fx(updateNoProvider, ERROR_KEEP, "not-found");
  const deleteNoProvider = await call("POST", "dnsProvider.deleteRecord", {
    ...zone,
    recordId: "alchemy-test-record",
  });
  const deleteNoProviderFx = fx(deleteNoProvider, ERROR_KEEP, "not-found");
  const zonesNoProvider = await call("GET", "dnsProvider.listZones", { dnsProviderId: MISSING_ID });
  const zonesNoProviderFx = fx(zonesNoProvider, ERROR_KEEP, "not-found");
  const recordsNoProvider = await call("GET", "dnsProvider.listRecords", zone);
  const recordsNoProviderFx = fx(recordsNoProvider, ERROR_KEEP, "not-found");
  row(
    "DNS-5",
    "DNS records are not Dokploy rows: `createRecord`, `updateRecord`, `deleteRecord`, `listZones` and `listRecords` validate the input, refuse a missing provider row, then call the provider's API.",
    [
      recordMissing.status === 400,
      recordType.status === 400,
      recordNoProvider.status === 404,
      updateNoProvider.status === 404,
      deleteNoProvider.status === 404,
      zonesNoProvider.status === 404,
      recordsNoProvider.status === 404,
      testEmpty.status === 400,
    ],
    `\`createRecord\` with no fields: ${answer(recordMissing)}, failing ${failedFields(recordMissing)} (${recordMissingFx}); with type \`BOGUS\`: ${answer(recordType)}, failing ${failedFields(recordType)} (${recordTypeFx}); for a provider id that does not exist: ${answer(recordNoProvider)} (${recordNoProviderFx}); \`updateRecord\` ${answer(updateNoProvider)} (${updateNoProviderFx}); \`deleteRecord\` ${answer(deleteNoProvider)} (${deleteNoProviderFx}); \`listZones\` ${answer(zonesNoProvider)} (${zonesNoProviderFx}); \`listRecords\` ${answer(recordsNoProvider)} (${recordsNoProviderFx}); \`testConnection\` with neither config nor id: ${answer(testEmpty)} (${testEmptyFx}). From source: record types are A, AAAA, CNAME, MX, TXT, NS, SRV, CAA and PTR; a record answer is the provider's record mapped to \`{id, type, name, content, ttl, proxied}\`; \`deleteRecord\` answers \`true\`. Each provider's API host is fixed in Dokploy's code, so a call through a stored row would send the made-up credentials to the real service; the probe makes none. No Dokploy table references a DNS provider or record (a domain does not name one), so nothing blocks a delete and nothing cascades from a record.`,
  );

  // Delete.
  const route53Id = ids.get("route53") ?? "";
  const removed = await call("POST", "dnsProvider.remove", { dnsProviderId: route53Id });
  const removedFx = fx(removed, ERROR_KEEP);
  const gone = await call("GET", "dnsProvider.one", { dnsProviderId: route53Id });
  const goneFx = fx(gone, ERROR_KEEP, "after-remove");
  const again = await call("POST", "dnsProvider.remove", { dnsProviderId: route53Id });
  const againFx = fx(again, ERROR_KEEP, "not-found");
  row(
    "DNS-6",
    "`dnsProvider.remove` answers `true` and contacts nothing; a second remove is a 404.",
    [removed.status === 200 && removed.body === true, gone.status === 404, again.status === 404],
    `\`dnsProvider.remove\`: ${answer(removed)} (${removedFx}); \`dnsProvider.one\` then ${answer(gone)} (${goneFx}); again: ${answer(again)} (${againFx}). From source the handler deletes the row only, so records made through it stay in the provider's zone.`,
  );

  // Organization scope.
  const second = await openSecondOrg();
  try {
    const secondList = ok(await call("GET", "dnsProvider.all", {}, { as: "second" }));
    const secondListFx = fx(secondList, listKeep(DNS_KEEP), "second");
    const crossRead = await call(
      "GET",
      "dnsProvider.one",
      { dnsProviderId: cloudflareId },
      { as: "second" },
    );
    const crossReadFx = fx(crossRead, ERROR_KEEP, "other-organization");
    const crossRecord = await call(
      "POST",
      "dnsProvider.createRecord",
      { ...dnsRecord, dnsProviderId: cloudflareId, zoneId: "alchemy-test-zone" },
      { as: "second" },
    );
    const crossRecordFx = fx(crossRecord, ERROR_KEEP, "other-organization");
    const crossZones = await call(
      "GET",
      "dnsProvider.listZones",
      { dnsProviderId: cloudflareId },
      { as: "second" },
    );
    const crossZonesFx = fx(crossZones, ERROR_KEEP, "other-organization");
    const sameName = await call(
      "POST",
      "dnsProvider.create",
      {
        name: names.get("porkbun") ?? "",
        config: { providerType: "cloudflare", apiToken: canary("second cloudflare apiToken") },
      },
      { as: "second" },
    );
    const sameNameFx = fx(sameName, DNS_KEEP, "second-same-name");
    const secondId = String(field(sameName.body, "dnsProviderId"));
    const adminRead = await call("GET", "dnsProvider.one", { dnsProviderId: secondId });
    const adminReadFx = fx(adminRead, ERROR_KEEP, "admin-on-second-organization");
    const cascade = await closeSecondOrg(second);
    const afterCascade = await call("GET", "dnsProvider.one", { dnsProviderId: secondId });
    const afterCascadeFx = fx(afterCascade, ERROR_KEEP, "after-organization-delete");
    row(
      "DNS-7",
      "DNS providers belong to one organization: names are unique per organization only, another organization's key cannot read or use them (refused before any provider call), and deleting the organization deletes them.",
      [
        !has(secondList.body, "dnsProviderId", cloudflareId),
        crossRead.status === 401,
        crossRecord.status === 401,
        crossZones.status === 401,
        sameName.status === 200,
        adminRead.status === 401,
        afterCascade.status === 404,
      ],
      `A key for a second organization: \`dnsProvider.all\` listed the first organization's row: ${yesNo(has(secondList.body, "dnsProviderId", cloudflareId))} (${secondListFx}); \`dnsProvider.one\` on it ${answer(crossRead)} (${crossReadFx}); \`createRecord\` through it ${answer(crossRecord)} (${crossRecordFx}); \`listZones\` ${answer(crossZones)} (${crossZonesFx}). A row there with the name of a first-organization row: ${answer(sameName)} (${sameNameFx}). The admin key's \`dnsProvider.one\` on that row: ${answer(adminRead)} (${adminReadFx}). After \`organization.delete\` (${answer(cascade)}): ${answer(afterCascade)} (${afterCascadeFx}). A row in another organization answers 401, a missing one 404, so the status tells a caller the id exists.`,
    );
  } finally {
    if (clients.second !== undefined) await closeSecondOrg(second);
  }
  note(
    "DNS providers and records",
    "Calls that reach the DNS provider",
    "From source: `testConnection`, `listZones`, `listRecords`, `createRecord`, `updateRecord` and `deleteRecord`. Create, update, remove and the reads do not. Their behaviour with made-up credentials (the provider's refusal, the error text Dokploy passes on) was not checked live, because the provider hosts cannot be pointed at a local address.",
  );
};

// ---------------------------------------------------------------------------
// Part: vault providers.

const VAULT_KEEP = [
  ...ERROR_KEEP,
  "$.vaultProviderId",
  "$.name",
  "$.providerType",
  "$.config",
  "$.assignments",
  "$.organizationId",
  "$.createdAt",
] as const;

const hashicorp = (token: string, url = REFUSED_URL) => ({
  providerType: "hashicorp",
  url,
  token,
  namespace: "alchemy-test-namespace",
});

const vaultPart = async (): Promise<void> => {
  const { projectId, environmentId } = await createProject();
  const missing = await call("POST", "vaultProvider.create", {});
  const missingFx = fx(missing, VALIDATION_KEEP, "missing-fields");
  const name = `${PREFIX}vault-${suffix()}`;
  const created = await timed(() =>
    call("POST", "vaultProvider.create", {
      name,
      config: hashicorp(canary("hashicorp token")),
      assignments: [],
    }),
  );
  const createdFx = fxTimed(created, VAULT_KEEP);
  const vaultProviderId = String(field(created.exchange?.body, "vaultProviderId"));
  trackedVault.add(vaultProviderId);
  const awsName = `${PREFIX}vault-aws-${suffix()}`;
  const aws = await call("POST", "vaultProvider.create", {
    name: awsName,
    config: {
      providerType: "aws",
      region: "us-east-1",
      accessKeyId: canary("aws accessKeyId"),
      secretAccessKey: canary("aws secretAccessKey"),
      endpoint: REFUSED_URL,
      note: `${PREFIX}marker`,
    },
    assignments: [{ projectId }],
  });
  const awsFx = fx(aws, VAULT_KEEP, "aws");
  const awsId = String(field(aws.body, "vaultProviderId"));
  trackedVault.add(awsId);
  const badProject = await call("POST", "vaultProvider.create", {
    name: `${PREFIX}vault-bad-${suffix()}`,
    config: hashicorp(MASK),
    assignments: [{ projectId: MISSING_ID }],
  });
  const badProjectFx = fx(badProject, ERROR_KEEP, "unknown-project");
  const badEnvironment = await call("POST", "vaultProvider.create", {
    name: `${PREFIX}vault-bad-${suffix()}`,
    config: hashicorp(MASK),
    assignments: [{ projectId, environmentIds: [MISSING_ID] }],
  });
  const badEnvironmentFx = fx(badEnvironment, ERROR_KEEP, "unknown-environment");
  const duplicate = await call("POST", "vaultProvider.create", {
    name,
    config: hashicorp(canary("hashicorp token, duplicate")),
    assignments: [],
  });
  const duplicateFx = fx(duplicate, ERROR_KEEP, "duplicate-name");
  const all = ok(await call("GET", "vaultProvider.all"));
  const allFx = fx(ours(all, "name"), listKeep(VAULT_KEEP));
  const one = ok(await call("GET", "vaultProvider.one", { vaultProviderId }));
  const oneFx = fx(one, VAULT_KEEP);
  fx(ok(await call("GET", "vaultProvider.one", { vaultProviderId: awsId })), VAULT_KEEP, "aws");
  row(
    "VAULT-1",
    "Vault providers (router `vaultProvider`, eight types) exist in v0.31.4 and answer an owner key without a license.",
    [created.exchange?.status === 200, aws.status === 200, all.status === 200, one.status === 200],
    `\`vaultProvider.create\` (HashiCorp) ${timedAnswer(created)} (${createdFx}); (AWS Secrets Manager) ${answer(aws)} (${awsFx}); \`vaultProvider.all\` ${answer(all)} (${allFx}); \`vaultProvider.one\` ${answer(one)} (${oneFx}). No license is installed; from source the router checks the \`vaultProvider\` permission, which owners and admins hold. The eight types are HashiCorp, Infisical, AWS Secrets Manager, AWS Parameter Store, Doppler, Azure Key Vault, Scaleway and Phase.`,
  );
  row(
    "VAULT-2",
    "`vaultProvider.create` needs `name` (unique per organization), a typed `config` and `assignments` (projects and environments of the caller's organization), answers the masked row with its id and fills config defaults; a duplicate name is a 500 whose message quotes the query parameters, secret included; unknown config keys are dropped, so only `name` can hold a marker.",
    [
      missing.status === 400,
      created.exchange?.status === 200 && vaultProviderId !== "undefined",
      field(created.exchange?.body, "config", "mount") === "secret",
      badProject.status === 400,
      badEnvironment.status === 400,
      duplicate.status === 500 && holds(duplicate, "hashicorp token, duplicate"),
      aws.status === 200 && field(aws.body, "config", "note") === undefined,
    ],
    `With no fields: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}). The created row has keys ${keysOf(created.exchange?.body)}; HashiCorp's \`mount\`, not sent, came back ${code(field(created.exchange?.body, "config", "mount"))}. An assignment to a project id that does not exist: ${answer(badProject)} (${badProjectFx}); to an environment outside the project: ${answer(badEnvironment)} (${badEnvironmentFx}). The same name again, with another made-up token: ${answer(duplicate)} (${duplicateFx}); the message holds that token: ${yesNo(holds(duplicate, "hashicorp token, duplicate"))}. An extra \`note\` in the AWS config kept: ${yesNo(field(aws.body, "config", "note") !== undefined)} (${awsFx}). Assignments came back as ${code(field(aws.body, "assignments"))}: \`environmentIds\` defaults to \`[]\`, which means every environment of the project.`,
  );
  row(
    "VAULT-3",
    "Vault reads mask the secret config field as `********` and return the rest in plain text, AWS's access key id included.",
    [
      heldBy("hashicorp token") === "none",
      heldBy("aws secretAccessKey") === "none",
      heldBy("aws accessKeyId") !== "none",
      field(one.body, "config", "token") === MASK,
    ],
    `\`vaultProvider.one\` config ${code(printable(JSON.stringify(field(one.body, "config"))))} (${oneFx}). Answers that held the made-up HashiCorp token: ${heldBy("hashicorp token")}; the AWS secret access key: ${heldBy("aws secretAccessKey")}; the AWS access key id: ${heldBy("aws accessKeyId")}. From source the masked field per type is \`token\` (HashiCorp, Phase), \`clientSecret\` (Infisical, Azure), \`secretAccessKey\` (both AWS types), \`serviceToken\` (Doppler) and \`secretKey\` (Scaleway); the column is plain \`jsonb\`.`,
  );

  // Update.
  const nameOnly = await call("POST", "vaultProvider.update", { vaultProviderId, name });
  const nameOnlyFx = fx(nameOnly, VALIDATION_KEEP, "name-only");
  const assigned = await timed(() =>
    call("POST", "vaultProvider.update", {
      vaultProviderId,
      name,
      config: hashicorp(MASK),
      assignments: [{ projectId, environmentIds: [environmentId] }],
    }),
  );
  const assignedFx = fxTimed(assigned, VAULT_KEEP, "mask-assign");
  const urlWithMask = await call("POST", "vaultProvider.update", {
    vaultProviderId,
    name,
    config: hashicorp(MASK, `http://${UNREACHABLE_IP}:8200`),
    assignments: [{ projectId }],
  });
  const urlWithMaskFx = fx(urlWithMask, ERROR_KEEP, "url-with-mask");
  const replaced = await timed(() =>
    call("POST", "vaultProvider.update", {
      vaultProviderId,
      name,
      config: hashicorp(canary("hashicorp token, replaced")),
      assignments: [{ projectId, environmentIds: [environmentId] }],
    }),
  );
  const replacedFx = fxTimed(replaced, VAULT_KEEP, "new-token");
  const notFound = await call("POST", "vaultProvider.update", {
    vaultProviderId: MISSING_ID,
    name,
    config: hashicorp(MASK),
    assignments: [],
  });
  const notFoundFx = fx(notFound, ERROR_KEEP, "not-found");
  row(
    "VAULT-4",
    "`vaultProvider.update` is a full write of `name`, `config` and `assignments` that answers the masked row; `********` keeps the stored secret only while every other connection setting is unchanged; nothing contacts the vault.",
    [
      nameOnly.status === 400,
      assigned.exchange?.status === 200,
      urlWithMask.status === 400,
      replaced.exchange?.status === 200,
      notFound.status === 404,
      assigned.ms < 2_000 && replaced.ms < 2_000,
    ],
    `With \`name\` only: ${answer(nameOnly)}, failing ${failedFields(nameOnly)} (${nameOnlyFx}). With \`********\` and an assignment: ${timedAnswer(assigned)}, assignments now ${code(field(assigned.exchange?.body, "assignments"))} (${assignedFx}). \`********\` with a new URL: ${answer(urlWithMask)} (${urlWithMaskFx}). A new made-up token: ${timedAnswer(replaced)} (${replacedFx}). An id that does not exist: ${answer(notFound)} (${notFoundFx}).`,
  );

  // Calls that reach the vault.
  const testEmpty = await call("POST", "vaultProvider.testConnection", {});
  const testEmptyFx = fx(testEmpty, ERROR_KEEP, "empty");
  const testStored = await timed(() =>
    call("POST", "vaultProvider.testConnection", { vaultProviderId }, LONG),
  );
  const testStoredFx = fxTimed(testStored, ERROR_KEEP, "refused");
  const testUnreachable = await timed(() =>
    call(
      "POST",
      "vaultProvider.testConnection",
      { config: hashicorp(canary("hashicorp token, test"), `http://${UNREACHABLE_IP}:8200`) },
      LONG,
    ),
  );
  const testUnreachableFx = fxTimed(testUnreachable, ERROR_KEEP, "unreachable");
  const secretNames = await timed(() =>
    call(
      "GET",
      "vaultProvider.listSecretNames",
      { vaultProviderId, projectId, environmentId },
      LONG,
    ),
  );
  const secretNamesFx = fxTimed(secretNames, ERROR_KEEP, "assigned");
  const otherProject = await createProject();
  const unassignedNames = await call("GET", "vaultProvider.listSecretNames", {
    vaultProviderId,
    projectId: otherProject.projectId,
  });
  const unassignedNamesFx = fx(unassignedNames, ERROR_KEEP, "not-assigned");

  // In use by an application's environment.
  const appName = `${PREFIX}vault-app-${suffix()}`;
  const app = ok(
    await call("POST", "application.create", {
      environmentId,
      name: appName,
      appName,
      description: "org-b probes",
    }),
  );
  const applicationId = stringField(app.body, "applicationId");
  trackedApps.add(applicationId);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: IMAGE,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  const reference = `\${{vault.${name}.alchemy-test/app:TOKEN}}`;
  ok(
    await call("POST", "application.saveEnvironment", {
      applicationId,
      env: `ALCHEMY_TEST_SECRET=${reference}`,
      buildArgs: "",
      buildSecrets: "",
      createEnvFile: true,
    }),
  );
  const unreachableDeploy = await deployApp(applicationId);
  ok(
    await call("POST", "vaultProvider.update", {
      vaultProviderId,
      name,
      config: hashicorp(MASK),
      assignments: [],
    }),
  );
  const unassignedDeploy = await deployApp(applicationId);
  const inUse = await call("POST", "vaultProvider.remove", { vaultProviderId });
  const inUseFx = fx(inUse, ERROR_KEEP, "in-use");
  const appAfter = ok(await call("GET", "application.one", { applicationId }));
  const appAfterFx = fx(
    appAfter,
    [...ERROR_KEEP, "$.applicationId", "$.env", "$.applicationStatus"],
    "after-vault-remove",
  );
  const goneDeploy = await deployApp(applicationId);
  const gone = await call("GET", "vaultProvider.one", { vaultProviderId });
  const goneFx = fx(gone, ERROR_KEEP, "after-remove");
  const again = await call("POST", "vaultProvider.remove", { vaultProviderId });
  const againFx = fx(again, ERROR_KEEP, "not-found");
  const envKept = String(field(appAfter.body, "env")).includes(reference);
  row(
    "VAULT-5",
    "`vaultProvider.remove` does not refuse a provider that an environment references: it answers `true`, the reference stays in the env, and the next deploy fails.",
    [
      inUse.status === 200 && inUse.body === true,
      envKept,
      goneDeploy.status === "error",
      gone.status === 404,
      again.status === 404,
    ],
    `An application's env held \`ALCHEMY_TEST_SECRET=${reference}\`. Deploy with the provider assigned and its URL on a closed port: ${deployedText(unreachableDeploy)}. Deploy after \`assignments\` was emptied: ${deployedText(unassignedDeploy)}. \`vaultProvider.remove\`: ${answer(inUse)} (${inUseFx}); the env afterwards still holds the reference: ${yesNo(envKept)} (${appAfterFx}). Deploy after the remove: ${deployedText(goneDeploy)}. \`vaultProvider.one\` then ${answer(gone)} (${goneFx}); a second remove ${answer(again)} (${againFx}). References name the provider by \`name\` (\`\${{vault.<name>.<ref>}}\`), not by id, so from source a rename breaks them the same way. Answers that held the second made-up token: ${heldBy("hashicorp token, replaced")}.`,
  );
  row(
    "VAULT-7",
    "Create and update store the config without contacting the vault; `testConnection`, `listSecretNames` and every deploy that resolves a reference call it; `listSecretNames` answers `[]` for any failure.",
    [
      testEmpty.status === 400,
      testStored.exchange?.status === 400,
      testUnreachable.exchange?.status === 400,
      secretNames.exchange?.status === 200 && asArray(secretNames.exchange.body).length === 0,
      unassignedNames.status === 403,
      unreachableDeploy.status === "error",
    ],
    `\`testConnection\` with neither id nor config: ${answer(testEmpty)} (${testEmptyFx}); with the stored row (URL on a closed port): ${timedAnswer(testStored)} (${testStoredFx}); with a config on \`${UNREACHABLE_IP}\`: ${timedAnswer(testUnreachable)} (${testUnreachableFx}). \`listSecretNames\` for the assigned project: ${timedAnswer(secretNames)} (${secretNamesFx}); for a project the provider is not assigned to: ${answer(unassignedNames)} (${unassignedNamesFx}). The deploys in VAULT-5 show the deploy-time call. Dokploy gives each vault request 15 s (from source), but a connection to a silent host gives up after 10 s first. Answers that held the first made-up token: ${heldBy("hashicorp token")}; the one sent to the test: ${heldBy("hashicorp token, test")}.`,
  );

  // Organization scope.
  const second = await openSecondOrg();
  try {
    const secondList = ok(await call("GET", "vaultProvider.all", {}, { as: "second" }));
    const secondListFx = fx(secondList, listKeep(VAULT_KEEP), "second");
    const crossRead = await call(
      "GET",
      "vaultProvider.one",
      { vaultProviderId: awsId },
      { as: "second" },
    );
    const crossReadFx = fx(crossRead, ERROR_KEEP, "other-organization");
    const crossAssign = await call(
      "POST",
      "vaultProvider.create",
      {
        name: `${PREFIX}vault-second-${suffix()}`,
        config: hashicorp(MASK),
        assignments: [{ projectId }],
      },
      { as: "second" },
    );
    const crossAssignFx = fx(crossAssign, ERROR_KEEP, "other-organization-project");
    const sameName = await call(
      "POST",
      "vaultProvider.create",
      { name: awsName, config: hashicorp(MASK), assignments: [] },
      { as: "second" },
    );
    const sameNameFx = fx(sameName, VAULT_KEEP, "second-same-name");
    const secondId = String(field(sameName.body, "vaultProviderId"));
    const adminRead = await call("GET", "vaultProvider.one", { vaultProviderId: secondId });
    const adminReadFx = fx(adminRead, ERROR_KEEP, "admin-on-second-organization");
    const cascade = await closeSecondOrg(second);
    const afterCascade = await call("GET", "vaultProvider.one", { vaultProviderId: secondId });
    const afterCascadeFx = fx(afterCascade, ERROR_KEEP, "after-organization-delete");
    row(
      "VAULT-6",
      "Vault providers belong to one organization: names are unique per organization only, another organization's key cannot read them or assign its provider to this organization's projects, and deleting the organization deletes them.",
      [
        !has(secondList.body, "vaultProviderId", awsId),
        crossRead.status === 401,
        crossAssign.status === 400,
        sameName.status === 200,
        adminRead.status === 401,
        afterCascade.status === 404,
      ],
      `A key for a second organization: \`vaultProvider.all\` listed the first organization's row: ${yesNo(has(secondList.body, "vaultProviderId", awsId))} (${secondListFx}); \`vaultProvider.one\` on it ${answer(crossRead)} (${crossReadFx}); a create assigned to the first organization's project ${answer(crossAssign)} (${crossAssignFx}); a create with the name of a first-organization row ${answer(sameName)} (${sameNameFx}). The admin key's \`vaultProvider.one\` on that row: ${answer(adminRead)} (${adminReadFx}). After \`organization.delete\` (${answer(cascade)}): ${answer(afterCascade)} (${afterCascadeFx}). From source a deploy looks references up among the providers of the project's organization only.`,
    );
  } finally {
    if (clients.second !== undefined) await closeSecondOrg(second);
  }
  note(
    "Vault providers",
    "Where resolved secrets go",
    "From source: a deploy of an application, Compose service or database resolves `${{vault.<name>.<ref>}}` in the service, environment and project env (and build args and build secrets) just before it builds the container spec, so the resolved value lands in the Swarm service's env or the Compose `.env` file, not in Dokploy's database.",
  );
};

// ---------------------------------------------------------------------------
// Part: telemetry providers and their server binding.

const TELEMETRY_KEEP = [
  ...ERROR_KEEP,
  "$.telemetryProviderId",
  "$.name",
  "$.providerType",
  "$.signals",
  "$.endpoint",
  "$.apiKey",
  "$.apiSecret",
  "$.extraConfig",
  "$.enabled",
  "$.organizationId",
  "$.createdAt",
  "$.warning",
  "$.reapplied",
  "$.success",
  "$.installed",
] as const;
const SERVER_KEEP = [...ERROR_KEEP, "$.serverId", "$.name", "$.telemetryProviderIds"] as const;
const STATUS_KEEP = ["$[].serverId", "$[].name", "$[].telemetryProviderIds", "$[].status"] as const;

const sshString = (data: Buffer): Buffer => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  return Buffer.concat([length, data]);
};
/** An SSH mpint: big-endian, with a zero byte in front when the top bit is set. */
const mpint = (data: Buffer): Buffer =>
  sshString((data[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), data]) : data);

/** A fresh RSA pair: the private key as PKCS#1 PEM, the public key as an OpenSSH line. */
const rsaKey = (comment: string): { privatePem: string; publicLine: string } => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" });
  const blob = Buffer.concat([
    sshString(Buffer.from("ssh-rsa")),
    mpint(Buffer.from(jwk.e ?? "", "base64url")),
    mpint(Buffer.from(jwk.n ?? "", "base64url")),
  ]);
  return {
    privatePem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
    publicLine: `ssh-rsa ${blob.toString("base64")} ${comment}`,
  };
};

/** A server row on an address nothing answers at, with a made-up SSH key; it is never set up. */
const createServer = async (): Promise<string> => {
  const key = rsaKey(`${PREFIX}server`);
  registerSecret(key.privatePem);
  const keyName = `${PREFIX}ssh-${suffix()}`;
  ok(
    await call("POST", "sshKey.create", {
      name: keyName,
      description: "org-b probes",
      privateKey: key.privatePem,
      publicKey: key.publicLine,
      // Dokploy stores the caller's organization whatever is sent here.
      organizationId: `${PREFIX}ignored`,
    }),
  );
  const sshKeyId = stringField(
    findBy((await call("GET", "sshKey.all")).body, "name", keyName),
    "sshKeyId",
  );
  trackedSshKeys.add(sshKeyId);
  const created = ok(
    await call("POST", "server.create", {
      name: `${PREFIX}server-${suffix()}`,
      description: "org-b probes",
      ipAddress: UNREACHABLE_IP,
      port: 22,
      username: "root",
      sshKeyId,
      serverType: "deploy",
      enableDockerCleanup: false,
    }),
  );
  const serverId = stringField(created.body, "serverId");
  trackedServers.add(serverId);
  return serverId;
};

const telemetryPart = async (): Promise<void> => {
  const types = ok(await call("GET", "telemetryProvider.availableTypes"));
  const typesFx = fx(types, [
    "$[].type",
    "$[].label",
    "$[].signals",
    "$[].credentialFields[].key",
    "$[].credentialFields[].required",
  ]);
  const typeList = asArray(types.body).map(
    (item) => `${String(field(item, "type"))} (${asArray(field(item, "signals")).join(", ")})`,
  );
  const statusBefore = ok(await call("GET", "telemetryProvider.serverStatus"));
  const localBefore = asArray(statusBefore.body).find((item) => field(item, "serverId") === null);
  const statusBeforeFx = fx(
    withBody(statusBefore, localBefore === undefined ? [] : [localBefore]),
    STATUS_KEEP,
    "before",
  );

  // Create.
  const missing = await call("POST", "telemetryProvider.create", {});
  const missingFx = fx(missing, VALIDATION_KEEP, "missing-fields");
  const noEndpoint = await call("POST", "telemetryProvider.create", {
    name: `${PREFIX}telemetry-bad`,
    providerType: "loki",
    signals: ["logs"],
  });
  const noEndpointFx = fx(noEndpoint, ERROR_KEEP, "no-endpoint");
  const metrics = await call("POST", "telemetryProvider.create", {
    name: `${PREFIX}telemetry-bad`,
    providerType: "loki",
    signals: ["logs", "metrics"],
    endpoint: REFUSED_URL,
  });
  const metricsFx = fx(metrics, ERROR_KEEP, "unsupported-signal");
  const name = `${PREFIX}telemetry-${suffix()}`;
  const markerText = `${PREFIX}marker`;
  const created = await timed(() =>
    call("POST", "telemetryProvider.create", {
      name,
      providerType: "loki",
      signals: ["logs"],
      endpoint: REFUSED_URL,
      apiKey: canary("loki apiKey"),
      apiSecret: canary("loki apiSecret"),
      extraConfig: { username: "alchemy-test-user", note: markerText },
    }),
  );
  const createdFx = fxTimed(created, TELEMETRY_KEEP);
  const telemetryProviderId = String(field(created.exchange?.body, "telemetryProviderId"));
  trackedTelemetry.add(telemetryProviderId);
  const duplicate = await call("POST", "telemetryProvider.create", {
    name,
    providerType: "loki",
    signals: ["logs"],
    endpoint: REFUSED_URL,
    enabled: false,
  });
  const duplicateFx = fx(duplicate, TELEMETRY_KEEP, "duplicate-name-disabled");
  const disabledId = String(field(duplicate.body, "telemetryProviderId"));
  trackedTelemetry.add(disabledId);
  const all = ok(await call("GET", "telemetryProvider.all"));
  const allFx = fx(ours(all, "name"), listKeep(TELEMETRY_KEEP));
  const one = ok(await call("GET", "telemetryProvider.one", { telemetryProviderId }));
  const oneFx = fx(one, TELEMETRY_KEEP);
  const credentialKeys = ["endpoint", "apiKey", "apiSecret"];
  const readsHoldCredentials = [one.body, ...asArray(ours(all, "name").body)].some((item) =>
    credentialKeys.some((key) => Object.hasOwn((item ?? {}) as object, key)),
  );
  row(
    "TEL-1",
    "Telemetry providers (router `telemetryProvider`) exist in v0.31.4 and answer an owner key without a license.",
    [
      types.status === 200,
      created.exchange?.status === 200,
      all.status === 200,
      one.status === 200,
    ],
    `\`telemetryProvider.availableTypes\` lists ${list(typeList.map((item) => code(item)))} (${typesFx}). \`telemetryProvider.create\` ${timedAnswer(created)} (${createdFx}); \`all\` ${answer(all)} (${allFx}); \`one\` ${answer(one)} (${oneFx}). No license is installed; from source the router checks the \`telemetryProvider\` permission, which owners and admins hold. That permission has no \`update\` action: update and the server binding need \`create\`.`,
  );
  row(
    "TEL-2",
    "`telemetryProvider.create` needs `name`, `providerType`, `signals` the type supports and the type's required credentials; it answers the row without `endpoint`, `apiKey` and `apiSecret`, allows duplicate names, and keeps any key in `extraConfig`, which can hold a marker.",
    [
      missing.status === 400,
      noEndpoint.status === 400,
      metrics.status === 400,
      created.exchange?.status === 200 && telemetryProviderId !== "undefined",
      duplicate.status === 200,
      field(one.body, "extraConfig", "note") === markerText,
    ],
    `With no fields: ${answer(missing)}, failing ${failedFields(missing)} (${missingFx}). Loki without an endpoint: ${answer(noEndpoint)} (${noEndpointFx}); with the \`metrics\` signal: ${answer(metrics)} (${metricsFx}). The created row's keys: ${keysOf(created.exchange?.body)}. The same name again, disabled: ${answer(duplicate)} (${duplicateFx}). \`extraConfig\` read back: ${code(field(one.body, "extraConfig"))} (${oneFx}). The SDK's create request has no \`organizationId\`, and none is needed: the row takes the caller's organization.`,
  );
  row(
    "TEL-3",
    "No telemetry read returns `endpoint`, `apiKey` or `apiSecret`; `extraConfig` is returned whole.",
    [!readsHoldCredentials, heldBy("loki apiKey") === "none", heldBy("loki apiSecret") === "none"],
    `\`one\` and \`all\` rows have one of those keys: ${yesNo(readsHoldCredentials)}; answers that held the made-up key: ${heldBy("loki apiKey")}, the made-up secret: ${heldBy("loki apiSecret")}. From source the three columns are encrypted at rest and every read leaves them out; the adapters keep no secret in \`extraConfig\`, but a caller can put anything there and it is read back.`,
  );

  // Update.
  const nameOnly = await timed(() =>
    call("POST", "telemetryProvider.update", {
      telemetryProviderId,
      name: `${name}-renamed`,
    }),
  );
  const nameOnlyFx = fxTimed(nameOnly, TELEMETRY_KEEP, "name-only");
  const merged = ok(
    await call("POST", "telemetryProvider.update", {
      telemetryProviderId,
      extraConfig: { tenantId: "alchemy-test-tenant" },
    }),
  );
  const mergedFx = fx(merged, TELEMETRY_KEEP, "extra-config-merge");
  const typeChange = await call("POST", "telemetryProvider.update", {
    telemetryProviderId,
    providerType: "datadog",
  });
  const typeChangeFx = fx(typeChange, ERROR_KEEP, "type-change-without-credentials");
  const notFound = await call("POST", "telemetryProvider.update", {
    telemetryProviderId: MISSING_ID,
    name,
  });
  const notFoundFx = fx(notFound, ERROR_KEEP, "not-found");
  row(
    "TEL-4",
    "`telemetryProvider.update` is a partial write that answers the row with `reapplied` (and `warning` when a bound agent could not be rewritten); `extraConfig` is merged key by key; changing `providerType` clears the credentials; nothing contacts the endpoint.",
    [
      nameOnly.exchange?.status === 200 && field(nameOnly.exchange.body, "reapplied") === false,
      field(merged.body, "extraConfig", "note") === markerText &&
        field(merged.body, "extraConfig", "tenantId") === "alchemy-test-tenant",
      typeChange.status === 400,
      notFound.status === 404,
      nameOnly.ms < 2_000,
    ],
    `With \`name\` only: ${timedAnswer(nameOnly)}, keys ${keysOf(nameOnly.exchange?.body)}; \`reapplied\` is ${code(field(nameOnly.exchange?.body, "reapplied"))} (${nameOnlyFx}). \`extraConfig\` with only \`tenantId\`: ${answer(merged)}, now ${code(field(merged.body, "extraConfig"))} (${mergedFx}). \`providerType\` \`datadog\` without its API key: ${answer(typeChange)} (${typeChangeFx}). An id that does not exist: ${answer(notFound)} (${notFoundFx}). From source, an \`extraConfig\` of \`null\` replaces it, and an update that changes a shipping field (type, enabled, credentials, \`extraConfig\`, signals) rewrites the Vector agent on every target bound to the provider (BIND-2).`,
  );

  // Calls that reach the endpoint.
  const testRefused = await timed(() =>
    call(
      "POST",
      "telemetryProvider.testConnection",
      { providerType: "loki", signals: ["logs"], endpoint: REFUSED_URL },
      LONG,
    ),
  );
  const testRefusedFx = fxTimed(testRefused, ERROR_KEEP, "refused");
  const testById = await timed(() =>
    call("POST", "telemetryProvider.testConnectionById", { telemetryProviderId }, LONG),
  );
  const testByIdFx = fxTimed(testById, ERROR_KEEP, "refused");
  const testUnreachable = await timed(() =>
    call(
      "POST",
      "telemetryProvider.testConnection",
      {
        providerType: "loki",
        signals: ["logs"],
        endpoint: `http://${UNREACHABLE_IP}:3100`,
      },
      LONG,
    ),
  );
  const testUnreachableFx = fxTimed(testUnreachable, ERROR_KEEP, "unreachable");
  row(
    "TEL-7",
    "Create and update of an unbound provider store made-up values without contacting the endpoint; `testConnection` and `testConnectionById` call it and fail with a 400: at once on a refused port, after about 10 s on a silent host, where the connection gives up before Dokploy's 15 s timeout.",
    [
      created.ms < 2_000 && nameOnly.ms < 2_000,
      testRefused.exchange?.status === 400,
      testById.exchange?.status === 400,
      testUnreachable.exchange?.status === 400 && testUnreachable.ms >= 9_000,
    ],
    `\`create\` answered after ${seconds(created.ms)} and the name-only \`update\` after ${seconds(nameOnly.ms)}. \`testConnection\` to a closed port: ${timedAnswer(testRefused)} (${testRefusedFx}); \`testConnectionById\` on the stored row: ${timedAnswer(testById)} (${testByIdFx}); \`testConnection\` to \`${UNREACHABLE_IP}\`: ${timedAnswer(testUnreachable)} (${testUnreachableFx}). From source, Loki's test pushes one log line; Vector, not Dokploy, ships the data once a target is bound.`,
  );

  // The server binding.
  const serverId = await createServer();
  const disabledOnly = await call("POST", "telemetryProvider.deployOnServer", {
    serverId,
    providerIds: [disabledId],
  });
  const disabledOnlyFx = fx(disabledOnly, ERROR_KEEP, "disabled-provider");
  const emptyIds = await call("POST", "telemetryProvider.deployOnServer", {
    serverId,
    providerIds: [],
  });
  const emptyIdsFx = fx(emptyIds, VALIDATION_KEEP, "no-providers");
  const bound = await timed(() =>
    call(
      "POST",
      "telemetryProvider.deployOnServer",
      { serverId, providerIds: [telemetryProviderId] },
      LONG,
    ),
  );
  const boundFx = fxTimed(bound, TELEMETRY_KEEP, "unreachable");
  const serverBound = ok(await call("GET", "server.one", { serverId }));
  const serverBoundFx = fx(serverBound, SERVER_KEEP, "bound");
  const boundIds = asArray(field(serverBound.body, "telemetryProviderIds"));
  const statusBound = ok(await call("GET", "telemetryProvider.serverStatus"));
  const ourStatus = asArray(statusBound.body).find((item) => field(item, "serverId") === serverId);
  const statusBoundFx = fx(
    withBody(statusBound, ourStatus === undefined ? [] : [ourStatus]),
    STATUS_KEEP,
    "bound",
  );
  const shipping = await timed(() =>
    call(
      "POST",
      "telemetryProvider.update",
      { telemetryProviderId, endpoint: `${REFUSED_URL}/changed` },
      LONG,
    ),
  );
  const shippingFx = fxTimed(shipping, TELEMETRY_KEEP, "bound-shipping-change");
  const removedBound = await timed(() =>
    call("POST", "telemetryProvider.remove", { telemetryProviderId }, LONG),
  );
  const removedBoundFx = fxTimed(removedBound, TELEMETRY_KEEP, "bound");
  const serverAfterRemove = ok(await call("GET", "server.one", { serverId }));
  const serverAfterRemoveFx = fx(serverAfterRemove, SERVER_KEEP, "after-provider-remove");
  const gone = await call("GET", "telemetryProvider.one", { telemetryProviderId });
  const goneFx = fx(gone, ERROR_KEEP, "after-remove");
  const again = await call("POST", "telemetryProvider.remove", { telemetryProviderId });
  const againFx = fx(again, ERROR_KEEP, "not-found");
  // A second provider, bound and then unbound with removeOnServer.
  const otherProvider = ok(
    await call("POST", "telemetryProvider.create", {
      name: `${name}-other`,
      providerType: "loki",
      signals: ["logs"],
      endpoint: REFUSED_URL,
    }),
  );
  const otherProviderId = stringField(otherProvider.body, "telemetryProviderId");
  trackedTelemetry.add(otherProviderId);
  await timed(() =>
    call(
      "POST",
      "telemetryProvider.deployOnServer",
      { serverId, providerIds: [otherProviderId] },
      LONG,
    ),
  );
  const unbound = await timed(() =>
    call("POST", "telemetryProvider.removeOnServer", { serverId }, LONG),
  );
  const unboundFx = fxTimed(unbound, TELEMETRY_KEEP, "unreachable");
  const serverUnbound = ok(await call("GET", "server.one", { serverId }));
  const serverUnboundFx = fx(serverUnbound, SERVER_KEEP, "after-remove-on-server");
  row(
    "BIND-1",
    "The binding is the server row's `telemetryProviderIds`, replaced whole: `telemetryProvider.deployOnServer` needs at least one enabled provider of the organization, saves the set before it reaches the server over SSH, so with an unreachable server it fails and the set stays saved; `removeOnServer` saves an empty set the same way.",
    [
      disabledOnly.status === 400,
      emptyIds.status === 400,
      bound.exchange !== undefined && bound.exchange.status !== 200,
      boundIds.includes(telemetryProviderId),
      unbound.exchange !== undefined && unbound.exchange.status !== 200,
      asArray(field(serverUnbound.body, "telemetryProviderIds")).length === 0,
    ],
    `A server row on \`${UNREACHABLE_IP}\` with a made-up SSH key. With only a disabled provider: ${answer(disabledOnly)} (${disabledOnlyFx}). With no provider: ${answer(emptyIds)}, failing ${failedFields(emptyIds)} (${emptyIdsFx}). With the enabled provider: ${timedAnswer(bound)} (${boundFx}); \`server.one\` then \`telemetryProviderIds\` ${code(boundIds)}, the provider in it: ${yesNo(boundIds.includes(telemetryProviderId))} (${serverBoundFx}); \`serverStatus\` for the server: status ${code(field(ourStatus, "status"))}, ids ${code(field(ourStatus, "telemetryProviderIds"))} (${statusBoundFx}). With another provider bound, \`removeOnServer\`: ${timedAnswer(unbound)} (${unboundFx}); \`telemetryProviderIds\` then ${code(field(serverUnbound.body, "telemetryProviderIds"))} (${serverUnboundFx}). For the Dokploy host the set is \`telemetryProviderIds\` and \`vectorAgentOrganizationId\` on the instance's one settings row (from source).`,
  );
  row(
    "BIND-2",
    "`telemetryProvider.remove` does not refuse a provider bound to a server: it removes the id from every server and the Dokploy host, tries to rewrite their Vector agents and reports a failure in `warning`; a shipping change on a bound provider does the same and answers `reapplied: true`.",
    [
      shipping.exchange?.status === 200 && field(shipping.exchange.body, "reapplied") === true,
      typeof field(shipping.exchange?.body, "warning") === "string",
      removedBound.exchange?.status === 200,
      typeof field(removedBound.exchange?.body, "warning") === "string",
      !asArray(field(serverAfterRemove.body, "telemetryProviderIds")).includes(telemetryProviderId),
      gone.status === 404,
      again.status === 404,
    ],
    `A new \`endpoint\` on the bound provider: ${timedAnswer(shipping)}, \`reapplied\` ${code(field(shipping.exchange?.body, "reapplied"))}, \`warning\` ${code(printable(firstLine(field(shipping.exchange?.body, "warning"))))} (${shippingFx}). \`telemetryProvider.remove\` while bound: ${timedAnswer(removedBound)}, keys ${keysOf(removedBound.exchange?.body)}; its \`warning\`: ${code(printable(firstLine(field(removedBound.exchange?.body, "warning"))))} (${removedBoundFx}); the server's \`telemetryProviderIds\` then ${code(field(serverAfterRemove.body, "telemetryProviderIds"))} (${serverAfterRemoveFx}). \`telemetryProvider.one\` then ${answer(gone)} (${goneFx}); a second remove ${answer(again)} (${againFx}).`,
  );

  // Organization scope.
  const second = await openSecondOrg();
  try {
    const secondProvider = ok(
      await call(
        "POST",
        "telemetryProvider.create",
        { name, providerType: "loki", signals: ["logs"], endpoint: REFUSED_URL },
        { as: "second" },
      ),
    );
    const secondId = stringField(secondProvider.body, "telemetryProviderId");
    const secondList = ok(await call("GET", "telemetryProvider.all", {}, { as: "second" }));
    const secondListFx = fx(secondList, listKeep(TELEMETRY_KEEP), "second");
    const crossRead = await call(
      "GET",
      "telemetryProvider.one",
      { telemetryProviderId: otherProviderId },
      { as: "second" },
    );
    const crossReadFx = fx(crossRead, ERROR_KEEP, "other-organization");
    const crossBind = await call(
      "POST",
      "telemetryProvider.deployOnServer",
      { serverId, providerIds: [secondId] },
      { as: "second" },
    );
    const crossBindFx = fx(crossBind, ERROR_KEEP, "other-organization-server");
    const crossProvider = await call("POST", "telemetryProvider.deployOnServer", {
      serverId,
      providerIds: [secondId],
    });
    const crossProviderFx = fx(crossProvider, ERROR_KEEP, "other-organization-provider");
    const secondStatus = ok(
      await call("GET", "telemetryProvider.serverStatus", {}, { as: "second" }),
    );
    const secondStatusFx = fx(secondStatus, STATUS_KEEP, "second");
    const adminRead = await call("GET", "telemetryProvider.one", { telemetryProviderId: secondId });
    const adminReadFx = fx(adminRead, ERROR_KEEP, "admin-on-second-organization");
    const cascade = await closeSecondOrg(second);
    const afterCascade = await call("GET", "telemetryProvider.one", {
      telemetryProviderId: secondId,
    });
    const afterCascadeFx = fx(afterCascade, ERROR_KEEP, "after-organization-delete");
    const hostListed = asArray(secondStatus.body).some((item) => field(item, "serverId") === null);
    row(
      "TEL-6",
      "Telemetry providers belong to one organization: another organization's key cannot read them, bind its providers to this organization's servers or have them bound here; deleting the organization deletes its providers.",
      [
        !has(secondList.body, "telemetryProviderId", otherProviderId),
        crossRead.status === 401,
        crossBind.status === 401,
        crossProvider.status === 401,
        adminRead.status === 401,
        afterCascade.status === 404,
      ],
      `A key for a second organization: \`all\` listed the first organization's row: ${yesNo(has(secondList.body, "telemetryProviderId", otherProviderId))} (${secondListFx}); \`one\` on it ${answer(crossRead)} (${crossReadFx}); \`deployOnServer\` on the first organization's server ${answer(crossBind)} (${crossBindFx}). The admin key binding the second organization's provider to its own server: ${answer(crossProvider)} (${crossProviderFx}). The second organization's \`serverStatus\`: ${asArray(secondStatus.body).length} target(s), the Dokploy host among them: ${yesNo(hostListed)} (${secondStatusFx}). The admin key's \`one\` on the second organization's row: ${answer(adminRead)} (${adminReadFx}); after \`organization.delete\` (${answer(cascade)}): ${answer(afterCascade)} (${afterCascadeFx}).`,
    );
    note(
      "Telemetry providers",
      "The Dokploy host's agent",
      `Before the run the admin organization's \`serverStatus\` listed the Dokploy host: ${localBefore === undefined ? "no" : `yes, status ${code(field(localBefore, "status"))}, ids ${code(field(localBefore, "telemetryProviderIds"))}`} (${statusBeforeFx}); a fresh organization's listed it: ${yesNo(hostListed)}. From source the host has one agent per instance: the first organization to bind it claims it through \`vectorAgentOrganizationId\`, the host is then listed only to that organization, and another organization's bind is refused with \`CONFLICT\`. Deleting the claiming organization removes the agent and releases the claim. The probe client refuses \`deployOnServer\` and \`removeOnServer\` without one of its own servers, so the host was not bound: binding it would pull \`timberio/vector:0.58.0-alpine\` and start a \`dokploy-vector\` service with the Docker socket on the test server.`,
    );
  } finally {
    if (clients.second !== undefined) await closeSecondOrg(second);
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

/** Every operation path the published SDK defines, such as `ai.create`. */
const sdkOperations = (): ReadonlySet<string> => {
  const operations = new Set<string>();
  for (const file of readdirSync(SDK_DIR)) {
    const text = readFileSync(join(SDK_DIR, file), "utf8");
    for (const match of text.matchAll(/uri: "\/([^"]+)"/g)) operations.add(match[1] ?? "");
  }
  return operations;
};

/** The type the SDK declares for one field of one request interface, or `(absent)`. */
const sdkField = (file: string, name: string, fieldName: string): string => {
  const text = readFileSync(join(SDK_DIR, file), "utf8");
  const body = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(text)?.[1] ?? "";
  return new RegExp(`^\\s*${fieldName}\\??: (.*);$`, "m").exec(body)?.[1] ?? "(absent)";
};

/**
 * Credential fields of the create requests: file, interface, field, and
 * whether Dokploy keeps the value out of its answers.
 */
const SDK_FIELDS: ReadonlyArray<readonly [string, string, string, boolean]> = [
  ["ai.ts", "CreateAiRequest", "apiKey", true],
  ["ai.ts", "GetAiModelsRequest", "apiKey", true],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase0", "apiToken", true],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase1", "accessKeyId", false],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase1", "secretAccessKey", true],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase2", "apiKey", false],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase2", "secretApiKey", true],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase4", "applicationKey", false],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase4", "applicationSecret", true],
  ["dns_provider.ts", "CreateDnsProviderRequestConfigCase4", "consumerKey", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase0", "token", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase1", "clientSecret", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase2", "accessKeyId", false],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase2", "secretAccessKey", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase4", "serviceToken", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase6", "secretKey", true],
  ["vault_provider.ts", "CreateVaultProviderRequestConfigCase7", "token", true],
  ["telemetry_provider.ts", "CreateTelemetryProviderRequest", "apiKey", true],
  ["telemetry_provider.ts", "CreateTelemetryProviderRequest", "apiSecret", true],
];

const sdkRow = (notes: ReadonlyArray<Notes>): Row => {
  const defined = sdkOperations();
  const used = [...new Set(notes.flatMap((item) => item.operations))].toSorted();
  const missing = used.filter((operation) => !defined.has(operation));
  const routers = ["ai.", "dnsProvider.", "vaultProvider.", "telemetryProvider."];
  const routerOperations = [...defined].filter((operation) =>
    routers.some((prefix) => operation.startsWith(prefix)),
  );
  const describe = ([file, name, fieldName]: readonly [string, string, string, boolean]) =>
    `\`${name}.${fieldName}\` (${code(sdkField(file, name, fieldName))})`;
  const plainSecrets = SDK_FIELDS.filter(
    ([file, name, fieldName, secret]) =>
      secret && !sdkField(file, name, fieldName).includes("Redacted"),
  ).map(describe);
  const redactedPlain = SDK_FIELDS.filter(
    ([file, name, fieldName, secret]) =>
      !secret && sdkField(file, name, fieldName).includes("Redacted"),
  ).map(describe);
  const providerType = sdkField(
    "dns_provider.ts",
    "CreateDnsProviderRequestConfigCase0",
    "providerType",
  );
  const apiKeyUpdate = sdkField("ai.ts", "UpdateAiRequest", "apiKey");
  return {
    id: "SDK",
    claim:
      "The published SDK has every operation of the four routers; it marks credentials as `Redacted` inconsistently, its DNS and vault config unions have no literal discriminant, and every response is typed `unknown`.",
    verdict: missing.length === 0 && plainSecrets.length > 0 ? "confirmed" : "partly",
    evidence: `\`@distilled.cloud/dokploy\` defines ${routerOperations.length} operations under \`ai\`, \`dnsProvider\`, \`vaultProvider\` and \`telemetryProvider\`. Of the ${used.length} operations the parts called, it lacks ${list(missing.map((operation) => code(operation)))}. Secrets typed without \`Redacted\`: ${list(plainSecrets)}. Values Dokploy returns in plain text but the SDK accepts as \`Redacted\`: ${list(redactedPlain)}. The DNS and vault config cases type \`providerType\` as ${code(providerType)} rather than a literal, so TypeScript cannot narrow the union; the DNS union lists its Cloudflare case twice and Infomaniak reuses it. \`UpdateAiRequest.apiKey\` is optional (${code(apiKeyUpdate)}), but AI-4 shows an update without it fails. Every response is \`unknown\`, including the reads that mask secrets with \`********\`.`,
  };
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_NAMES: Record<Part, string> = {
  ai: "AI providers and the allowlist",
  dns: "DNS providers and records",
  vault: "Vault providers",
  telemetry: "Telemetry providers and the server binding",
};
const ROW_GROUPS = ["AI", "ALLOW", "DNS", "VAULT", "TEL", "BIND", "SDK"];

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
  const allRows = [
    ...notes.flatMap((item) => item.rows),
    ...(notes.length > 0 ? [sdkRow(notes)] : []),
  ].toSorted((left, right) => order(left.id) - order(right.id));
  const sectionNames = [...new Set(notes.flatMap((item) => item.sections.map((s) => s.name)))];
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    ORG_B_HEADING,
    "",
    `Written by \`probes/org-b.ts\` (\`mise exec -- pnpm probes:org-b\`, or one part at a time with \`mise exec -- node probes/org-b.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license. Parts run: ${runs === "" ? "none" : runs}. Everything is named \`${PREFIX}*\`. Credentials are made-up \`canary-\` values, shown as \`canary-<redacted>\` in fixtures. Every stored endpoint is \`${REFUSED_URL}\` (a closed port on the Dokploy host) or \`${UNREACHABLE_IP}\` (a documentation address), so no call reaches a real AI, DNS, vault or telemetry service. Organization scope is checked with a second organization and an API key for it, both made and deleted by the part; the probe client refuses any write that names the admin user, its organizations, memberships or API keys. Row ids: AI is the AI provider, ALLOW its allowlist, DNS the DNS provider and records, VAULT the vault provider, TEL the telemetry provider and BIND its server binding. The number is the question: 1 existence and license, 2 create, 3 secrets in reads, 4 update, 5 delete, 6 organization scope, 7 calls to the outside service. Fixtures are under \`probes/fixtures/org-b/<part>/\`.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...allRows.map(
      (item) => `| ${item.id} | ${cell(item.claim)} | ${item.verdict} | ${cell(item.evidence)} |`,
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
  ai: aiPart,
  dns: dnsPart,
  vault: vaultPart,
  telemetry: telemetryPart,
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
  watched.clear();
  plainAnswers.clear();
  called.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (Object.keys(swept).length > 0) {
    console.log(`org-b probes: removed ${describeSwept(swept)} left by an earlier run.`);
  }
  let failure: unknown;
  try {
    await RUNNERS[part]();
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const counts = Object.entries(left.counts)
    .map(([operation, count]) => `\`${operation}\` ${count}`)
    .join(", ");
  const cleanup = `Rows named \`${PREFIX}*\` left: ${counts} (\`${part}/*.after-cleanup.json\`). The final sweep removed ${describeSwept(final)}. The admin key still reads \`user.get\` in its organization: ${yesNo(left.adminKey)}.`;
  const dirty = Object.values(left.counts).some((count) => count > 0) || !left.adminKey;
  console.log(`org-b probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`org-b probes: ${part} failed: ${printable(errorText(failure))}`);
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
  for (const item of rows) console.log(`org-b probes: ${item.id} ${item.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `org-b probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  protectedIds = await readProtected();
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  writeSafe(RESULTS_PATH, joinResults({ ...readResults(), orgB: resultText() }));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `org-b probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
