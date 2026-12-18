/**
 * Probe Dokploy's notification channels and Git provider connections: what
 * create, read, update and remove answer, which reads return secrets, which
 * events reach a channel, and what happens to applications and Compose
 * services when the provider they use is removed. Writes fixtures under
 * `probes/fixtures/deps-b/<part>/` and the notification and Git provider
 * part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:deps-b`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Everything it creates is named `alchemy-test-depb-*` and
 * holds made-up `canary-` secrets only. Delivery is checked against an ntfy
 * server this script deploys as a raw Compose service and reads on port
 * 30080; the Gitea part deploys Gitea the same way and reaches it on 30081.
 *
 * Each part runs on its own: pass part names (`channels`, `payloads`,
 * `delivery`, `providers`, `references`, `gitea`, `sdk`) to run only those. A part
 * saves its findings in `notes.json` beside its fixtures, and every run
 * rebuilds this script's part of `RESULTS.md` from the notes of all parts.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import * as DokployBitbucket from "@distilled.cloud/dokploy/bitbucket";
import { CredentialsFromEnv } from "@distilled.cloud/dokploy/Credentials";
import * as DokployGitProvider from "@distilled.cloud/dokploy/git_provider";
import * as DokployNotification from "@distilled.cloud/dokploy/notification";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { assertTestTarget } from "../test/guard.ts";
import {
  CANARY_PLACEHOLDER,
  DEPS_B_HEADING,
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  field,
  joinResults,
  jsonEqual,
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
import { clearedEachField } from "./notification-clears.ts";

type Verdict = "confirmed" | "refuted" | "partly" | "open";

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

/** A non-200 answer seen live, for the comparison with the SDK's declared errors. */
interface Observed {
  readonly operation: string;
  readonly status: number;
  readonly code: string;
}

interface Notes {
  readonly part: Part;
  readonly date: string;
  readonly version: string;
  readonly rows: ReadonlyArray<Row>;
  readonly sections: ReadonlyArray<{ readonly name: string; readonly items: ReadonlyArray<Item> }>;
  readonly observed: ReadonlyArray<Observed>;
  readonly cleanup: string;
}

const PARTS = [
  "channels",
  "payloads",
  "delivery",
  "providers",
  "references",
  "gitea",
  "sdk",
] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-depb-";
const DIR = join(FIXTURES_DIR, "deps-b");
const NTFY_IMAGE =
  "binwiederhier/ntfy:v2.38.3@sha256:874299b207a9815e7a0cf551b3a094241db7604fa2d274bbd86f569154b6ea51";
const GITEA_IMAGE =
  "gitea/gitea:28.4.0@sha256:aa90e8f00b755b0d665214ab9c14447ea44d3190dbe6b6d0cb46cd9c4f55d309";
const PG_IMAGE = "postgres:17.5-alpine";
const WHOAMI = "traefik/whoami:v1.11";
const MISSING_IMAGE = "traefik/whoami:alchemy-test-no-such-tag";
/** ntfy's HTTP port, published on the server and reached through the tunnel. */
const NTFY_PORT = 30080;
const GITEA_PORT = 30081;
const HOST = "127.0.0.1";
const MISSING_ID = `${PREFIX}missing-id`;
/** A host that never resolves, so no request leaves the server. */
const NOWHERE = "alchemy-test-depb.invalid";
/** A database deploy holds the request through the pull. */
const LONG = { timeoutMs: 900_000 } as const;
const FINAL = new Set(["done", "error", "cancelled"]);

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");

// ---------------------------------------------------------------------------
// Calls, fixtures and notes.

/** Made-up secrets by kind; every answer is checked for each. */
const canaries = new Map<string, string>();
/** For each kind of canary, the operations whose answer held it. */
const plainAnswers = new Map<string, Set<string>>();
const canary = (kind: string): string => {
  const value = makeCanary();
  canaries.set(kind, value);
  return value;
};
let observed: Array<Observed> = [];

const call = async (
  method: Method,
  operation: string,
  input?: Record<string, unknown>,
  options?: { readonly timeoutMs?: number; readonly apiKey?: string },
): Promise<Exchange> => {
  const exchange = await client.call(method, operation, input, options);
  const text = exchange.body === undefined ? "" : JSON.stringify(exchange.body);
  for (const [kind, value] of canaries) {
    if (text.includes(value)) {
      const set = plainAnswers.get(kind) ?? new Set<string>();
      set.add(`\`${operation}\``);
      plainAnswers.set(kind, set);
    }
  }
  if (exchange.status !== 200) {
    observed.push({
      operation,
      status: exchange.status,
      code: textOf(field(exchange.body, "code") ?? field(exchange.body, "data", "code")),
    });
  }
  return exchange;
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

let currentPart: Part = "channels";
const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(exchange, keep, variant, join(DIR, currentPart));
  return `${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json`;
};
/** The same exchange with another body, for lists filtered to what this run made. */
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
/** Write a fixture that is not a Dokploy exchange, such as messages read from ntfy. */
/** Public IPv4 addresses, such as the server's in a build link, as a documentation address. */
const scrubPublicAddresses = (text: string): string =>
  text.replace(/\b(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, (address, a: string, b: string) => {
    const first = Number(a);
    const second = Number(b);
    const internal =
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168);
    return internal ? address : "192.0.2.1";
  });

const plainFixture = (name: string, value: unknown): string => {
  const path = `${currentPart}/${name}.json`;
  writeSafe(join(DIR, path), scrubPublicAddresses(`${JSON.stringify(value, null, 2)}\n`));
  return path;
};

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
const note = (section: string, topic: string, evidence: string): void => {
  const list = sections.get(section) ?? [];
  list.push({ topic, evidence });
  sections.set(section, list);
};

const fx = (name: string): string => `\`${name}\``;
const fxs = (names: ReadonlyArray<string>): string => names.map(fx).join(", ");
const code = (value: unknown): string =>
  value === undefined
    ? "(absent)"
    : `\`${typeof value === "string" && value !== "" ? value : JSON.stringify(value)}\``;
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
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
const firstLine = (value: unknown): string =>
  typeof value === "string" ? (value.split("\n")[0] ?? "").slice(0, 240) : String(value);
/** What a call answered, in a few words; canaries in a message are replaced. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(printable(firstLine(message)))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? `an array of ${exchange.body.length}` : "an object"}`;
  }
  return `${exchange.status} with ${code(printable(String(JSON.stringify(exchange.body))))}`;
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
/** A string field as text: absent or null is empty, anything else is JSON. */
const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value === undefined || value === null
      ? ""
      : JSON.stringify(value);
/** Whether a body holds a value anywhere; an empty body holds nothing. */
const holds = (body: unknown, value: string): boolean =>
  body !== undefined && JSON.stringify(body).includes(value);

const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly since: number;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<{ ms: number | undefined; last: T }> => {
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const value = await input.read();
    if (input.done(value)) return { ms: Date.now() - input.since, last: value };
    if (Date.now() > deadline) return { ms: undefined, last: value };
    await sleep(input.intervalMs ?? 1_000);
  }
};

/** Fields of a row that differ from what was sent, as `name` (sent → read). */
const mismatches = (sent: Record<string, unknown>, read: unknown): ReadonlyArray<string> =>
  Object.entries(sent)
    .filter(([key, value]) => !jsonEqual(value, field(read, key)))
    .map(([key, value]) =>
      printable(
        `\`${key}\` (sent ${JSON.stringify(value)}, read ${JSON.stringify(field(read, key))})`,
      ),
    );

// ---------------------------------------------------------------------------
// Services this script creates, and their clean-up.

const trackedProjects: Array<string> = [];
const trackedApps = new Set<string>();
const trackedComposes = new Set<string>();
const trackedPostgres = new Set<string>();
const trackedNotifications = new Set<string>();
const trackedGitProviders = new Set<string>();
const trackedDestinations = new Set<string>();

const createProject = async (part: Part): Promise<string> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${part}`,
      description: "notification and Git provider probes",
    }),
  );
  trackedProjects.push(stringField(project.body, "project", "projectId"));
  return stringField(project.body, "environment", "environmentId");
};

const createApplication = async (
  environmentId: string,
  role: string,
): Promise<{ applicationId: string; appName: string }> => {
  const created = ok(
    await call("POST", "application.create", {
      environmentId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      description: "notification and Git provider probes",
    }),
  );
  const app = {
    applicationId: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
  trackedApps.add(app.applicationId);
  return app;
};

const saveDockerImage = async (applicationId: string, dockerImage: string): Promise<void> => {
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
};

const deploymentRows = async (applicationId: string): Promise<ReadonlyArray<unknown>> =>
  asArray(ok(await call("GET", "deployment.all", { applicationId })).body);

const composeRows = async (composeId: string): Promise<ReadonlyArray<unknown>> =>
  asArray(ok(await call("GET", "deployment.allByCompose", { composeId })).body);

const readLog = async (deploymentId: unknown): Promise<ReadonlyArray<string>> => {
  if (typeof deploymentId !== "string") return [];
  const exchange = await call("GET", "deployment.readLogs", { deploymentId });
  const text = typeof exchange.body === "string" ? exchange.body : "";
  return text
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replaceAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
        .replaceAll(/\b[0-9a-f]{12,64}\b/g, "<id>")
        .replace(/^\[[^\]]+\]\s*/, "")
        .slice(0, 200),
    )
    .filter((line) => line !== "")
    .map(printable);
};

interface Deployed {
  readonly status: string;
  readonly row: unknown;
  readonly log: ReadonlyArray<string>;
  readonly ms: number | undefined;
}

/** Send a deploy and wait for its new row to be final. */
const deployAndWait = async (
  rowsOf: () => Promise<ReadonlyArray<unknown>>,
  send: () => Promise<Exchange>,
  timeoutMs = 300_000,
): Promise<Deployed> => {
  const known = new Set((await rowsOf()).map((row) => field(row, "deploymentId")));
  const since = Date.now();
  ok(await send());
  const waited = await pollUntil({
    read: rowsOf,
    done: (listed) =>
      listed.some(
        (row) => !known.has(field(row, "deploymentId")) && FINAL.has(String(field(row, "status"))),
      ),
    since,
    timeoutMs,
  });
  const row = waited.last.find((item) => !known.has(field(item, "deploymentId")));
  const log = await readLog(field(row, "deploymentId"));
  return { status: String(field(row, "status")), row, log, ms: waited.ms };
};

const deployApplication = (applicationId: string, title: string): Promise<Deployed> =>
  deployAndWait(
    () => deploymentRows(applicationId),
    () => call("POST", "application.deploy", { applicationId, title }),
  );

const createCompose = async (
  environmentId: string,
  role: string,
  composeFile: string,
): Promise<{ composeId: string; appName: string }> => {
  const created = ok(
    await call("POST", "compose.create", {
      environmentId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      composeType: "docker-compose",
      sourceType: "raw",
      composeFile,
    }),
  );
  const compose = {
    composeId: stringField(created.body, "composeId"),
    appName: stringField(created.body, "appName"),
  };
  trackedComposes.add(compose.composeId);
  return compose;
};

/** Deploy a raw Compose service and fail unless its new row ends `done`. */
const deployCompose = async (composeId: string, what: string): Promise<void> => {
  const deployed = await deployAndWait(
    () => composeRows(composeId),
    () => call("POST", "compose.deploy", { composeId, title: `${PREFIX}deploy-${suffix()}` }),
  );
  if (deployed.status !== "done") {
    throw new Error(
      `the ${what} deploy ended ${deployed.status}: ${deployed.log.slice(-6).join(" | ")}`,
    );
  }
};

/** Wait until a published port answers `path` with 200. */
const waitForPort = async (port: number, path: string, what: string): Promise<void> => {
  const live = await pollUntil({
    read: async () => {
      try {
        const response = await fetch(`http://${HOST}:${port}${path}`, {
          signal: AbortSignal.timeout(3_000),
        });
        return response.status;
      } catch {
        return -1;
      }
    },
    done: (value) => value === 200,
    since: Date.now(),
    timeoutMs: 180_000,
    intervalMs: 2_000,
  });
  if (live.ms === undefined) throw new Error(`${what} never answered on port ${port}.`);
};

/** Whether anything still answers on a published port. */
const portAnswers = async (port: number): Promise<boolean> => {
  const gone = await pollUntil({
    read: async () => {
      try {
        await fetch(`http://${HOST}:${port}/`, { signal: AbortSignal.timeout(2_000) });
        return false;
      } catch {
        return true;
      }
    },
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 30_000,
  });
  return gone.ms === undefined;
};

const volumeNames = async (): Promise<ReadonlyArray<string>> =>
  asArray((await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
    String(field(volume, "Name")),
  );

/** Remove volumes named with the prefix, once nothing uses them. */
const removeVolumes = async (timeoutMs = 60_000): Promise<ReadonlyArray<string>> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = (await volumeNames()).filter((name) => name.startsWith(PREFIX));
    if (left.length === 0 || Date.now() > deadline) return left;
    for (const volumeName of left) {
      await call("POST", "dockerVolume.removeVolume", { volumeName });
    }
    await sleep(2_000);
  }
};

const named = (value: unknown): boolean => String(field(value, "name")).startsWith(PREFIX);

interface Swept {
  notifications: number;
  gitProviders: number;
  services: number;
  destinations: number;
  projects: number;
}

/**
 * Remove everything this run made and every leftover named with the prefix:
 * notifications and Git providers first, then services, then destinations
 * and projects.
 */
const sweep = async (): Promise<Swept> => {
  const swept: Swept = {
    notifications: 0,
    gitProviders: 0,
    services: 0,
    destinations: 0,
    projects: 0,
  };
  const notifications = new Set(trackedNotifications);
  for (const item of asArray((await call("GET", "notification.all")).body)) {
    const id = field(item, "notificationId");
    if (named(item) && typeof id === "string") notifications.add(id);
  }
  for (const notificationId of notifications) {
    if ((await call("POST", "notification.remove", { notificationId })).status === 200) {
      swept.notifications++;
    }
  }
  const providers = new Set(trackedGitProviders);
  for (const item of asArray((await call("GET", "gitProvider.getAll")).body)) {
    const id = field(item, "gitProviderId");
    if (named(item) && typeof id === "string") providers.add(id);
  }
  for (const gitProviderId of providers) {
    if ((await call("POST", "gitProvider.remove", { gitProviderId })).status === 200) {
      swept.gitProviders++;
    }
  }
  const apps = new Set(trackedApps);
  const composes = new Set(trackedComposes);
  const postgres = new Set(trackedPostgres);
  const projects = new Set(trackedProjects);
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const projectId = field(project, "projectId");
    if (named(project) && typeof projectId === "string") projects.add(projectId);
  }
  for (const projectId of projects) {
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const item of asArray(field(environment, "applications"))) {
        const id = field(item, "applicationId");
        if (typeof id === "string") apps.add(id);
      }
      for (const item of asArray(field(environment, "compose"))) {
        const id = field(item, "composeId");
        if (typeof id === "string") composes.add(id);
      }
      for (const item of asArray(field(environment, "postgres"))) {
        const id = field(item, "postgresId");
        if (typeof id === "string") postgres.add(id);
      }
    }
  }
  for (const postgresId of postgres) {
    const one = await call("GET", "postgres.one", { postgresId });
    for (const item of asArray(field(one.body, "backups"))) {
      const backupId = field(item, "backupId");
      if (typeof backupId === "string") await call("POST", "backup.remove", { backupId });
    }
    if ((await call("POST", "postgres.remove", { postgresId }, LONG)).status === 200) {
      swept.services++;
    }
  }
  for (const applicationId of apps) {
    if ((await call("POST", "application.delete", { applicationId }, LONG)).status === 200) {
      swept.services++;
    }
  }
  for (const composeId of composes) {
    const removed = await call("POST", "compose.delete", { composeId, deleteVolumes: true }, LONG);
    if (removed.status === 200) swept.services++;
  }
  const destinations = new Set(trackedDestinations);
  for (const item of asArray((await call("GET", "destination.all")).body)) {
    const id = field(item, "destinationId");
    if (named(item) && typeof id === "string") destinations.add(id);
  }
  for (const destinationId of destinations) {
    if ((await call("POST", "destination.remove", { destinationId })).status === 200) {
      swept.destinations++;
    }
  }
  for (const projectId of projects) {
    if ((await call("POST", "project.remove", { projectId })).status === 200) swept.projects++;
  }
  trackedProjects.splice(0);
  for (const set of [
    trackedApps,
    trackedComposes,
    trackedPostgres,
    trackedNotifications,
    trackedGitProviders,
    trackedDestinations,
  ]) {
    set.clear();
  }
  return swept;
};

interface Left {
  readonly projects: number;
  readonly tags: number;
  readonly notifications: number;
  readonly gitProviders: number;
  readonly destinations: number;
  readonly volumes: ReadonlyArray<string>;
  readonly published: ReadonlyArray<number>;
  readonly fixtures: ReadonlyArray<string>;
}

/** What the run may have left on the server, by kind, each list written as a fixture. */
const leftovers = async (): Promise<Left> => {
  const lists = [
    ["project.all", "projects"],
    ["tag.all", "tags"],
    ["notification.all", "notifications"],
    ["gitProvider.getAll", "gitProviders"],
    ["destination.all", "destinations"],
  ] as const;
  const counts: Record<string, number> = {};
  const fixtures: Array<string> = [];
  for (const [operation, kind] of lists) {
    const exchange = await call("GET", operation);
    const ours = asArray(exchange.body).filter(named);
    fixtures.push(fixture(withBody(exchange, ours), ["$[].name"], "after-cleanup"));
    counts[kind] = ours.length;
  }
  const volumes = await removeVolumes();
  const published: Array<number> = [];
  for (const port of [NTFY_PORT, GITEA_PORT]) {
    if (await portAnswers(port)) published.push(port);
  }
  return {
    projects: counts.projects ?? 0,
    tags: counts.tags ?? 0,
    notifications: counts.notifications ?? 0,
    gitProviders: counts.gitProviders ?? 0,
    destinations: counts.destinations ?? 0,
    volumes,
    published,
    fixtures,
  };
};

// ---------------------------------------------------------------------------
// Notification channels.

interface ChannelSpec {
  readonly type: string;
  /** The suffix of the channel's operations: `createSlack`, `updateSlack`, `testSlackConnection`. */
  readonly op: string;
  readonly idKey: string;
  /** The channel's own fields for a create, with canaries for secrets. */
  readonly fields: () => Record<string, unknown>;
  /** One channel field with a new value, for a partial update. */
  readonly change: () => Record<string, unknown>;
  /** Why the probe never sends the channel's test call, when it would reach a real service. */
  readonly external?: string;
}

const nowhere = (path: string): string => `https://${NOWHERE}/${path}`;
const MAIL = "alchemy-test@example.invalid";

const CHANNELS: ReadonlyArray<ChannelSpec> = [
  {
    type: "slack",
    op: "Slack",
    idKey: "slackId",
    fields: () => ({
      webhookUrl: nowhere(`slack/${canary("slack-webhook")}`),
      channel: "#alchemy-test",
    }),
    change: () => ({ channel: "#alchemy-test-changed" }),
  },
  {
    type: "telegram",
    op: "Telegram",
    idKey: "telegramId",
    fields: () => ({
      botToken: canary("telegram-bot-token"),
      chatId: "-1000000000001",
      messageThreadId: "",
    }),
    change: () => ({ chatId: "-1000000000002" }),
    external: "it calls api.telegram.org with the bot token",
  },
  {
    type: "discord",
    op: "Discord",
    idKey: "discordId",
    fields: () => ({
      webhookUrl: nowhere(`discord/${canary("discord-webhook")}`),
      decoration: true,
    }),
    change: () => ({ decoration: false }),
  },
  {
    type: "email",
    op: "Email",
    idKey: "emailId",
    fields: () => ({
      smtpServer: `smtp.${NOWHERE}`,
      smtpPort: 2525,
      username: "alchemy-test",
      password: canary("email-password"),
      fromAddress: MAIL,
      toAddresses: [MAIL],
    }),
    change: () => ({ smtpPort: 2526 }),
  },
  {
    type: "resend",
    op: "Resend",
    idKey: "resendId",
    fields: () => ({ apiKey: canary("resend-api-key"), fromAddress: MAIL, toAddresses: [MAIL] }),
    change: () => ({ fromAddress: "alchemy-test-changed@example.invalid" }),
    external: "it calls the Resend API with the key",
  },
  {
    type: "gotify",
    op: "Gotify",
    idKey: "gotifyId",
    fields: () => ({
      serverUrl: `https://gotify.${NOWHERE}`,
      appToken: canary("gotify-app-token"),
      priority: 5,
      decoration: true,
    }),
    change: () => ({ priority: 6 }),
  },
  {
    type: "ntfy",
    op: "Ntfy",
    idKey: "ntfyId",
    fields: () => ({
      serverUrl: `https://ntfy.${NOWHERE}`,
      topic: "alchemy-test",
      accessToken: canary("ntfy-access-token"),
      priority: 3,
    }),
    change: () => ({ topic: "alchemy-test-changed" }),
  },
  {
    type: "mattermost",
    op: "Mattermost",
    idKey: "mattermostId",
    fields: () => ({
      webhookUrl: nowhere(`hooks/${canary("mattermost-webhook")}`),
      channel: "alchemy-test",
      username: "alchemy-test",
    }),
    change: () => ({ username: "alchemy-test-changed" }),
  },
  {
    type: "pushover",
    op: "Pushover",
    idKey: "pushoverId",
    fields: () => ({
      userKey: canary("pushover-user-key"),
      apiToken: canary("pushover-api-token"),
      priority: 0,
      retry: null,
      expire: null,
    }),
    change: () => ({ priority: 1 }),
    external: "it calls api.pushover.net with the token",
  },
  {
    type: "custom",
    op: "Custom",
    idKey: "customId",
    fields: () => ({
      endpoint: nowhere("custom"),
      headers: { "X-Alchemy-Test": canary("custom-header") },
    }),
    change: () => ({ endpoint: nowhere("custom-changed") }),
  },
  {
    type: "lark",
    op: "Lark",
    idKey: "larkId",
    fields: () => ({ webhookUrl: nowhere(`lark/${canary("lark-webhook")}`) }),
    change: () => ({ webhookUrl: nowhere(`lark/${canary("lark-webhook-changed")}`) }),
  },
  {
    type: "teams",
    op: "Teams",
    idKey: "teamsId",
    fields: () => ({ webhookUrl: nowhere(`teams/${canary("teams-webhook")}`) }),
    change: () => ({ webhookUrl: nowhere(`teams/${canary("teams-webhook-changed")}`) }),
  },
];

const EVENTS = [
  "appDeploy",
  "appBuildError",
  "databaseBackup",
  "volumeBackup",
  "dokployRestart",
  "dokployBackup",
  "dockerCleanup",
  "serverThreshold",
] as const;
type Events = Record<(typeof EVENTS)[number], boolean>;
const events = (on: ReadonlyArray<(typeof EVENTS)[number]>): Events =>
  Object.fromEntries(EVENTS.map((event) => [event, on.includes(event)])) as Events;

const NOTIFICATION_KEEP = [
  ...ERROR_KEEP,
  "$.notificationId",
  "$.name",
  "$.notificationType",
  "$.createdAt",
  "$.organizationId",
  ...EVENTS.map((event) => `$.${event}`),
] as const;
const notificationKeep = (type: string): ReadonlyArray<string> => [
  ...NOTIFICATION_KEEP,
  ...CHANNELS.map((spec) => `$.${spec.idKey}`),
  `$.${type}`,
];

interface Made {
  readonly spec: ChannelSpec;
  readonly notificationId: string;
  readonly channelId: string;
  readonly name: string;
}

/** Create a channel and find its row in `notification.all` by its unique name. */
const createChannel = async (
  spec: ChannelSpec,
  name: string,
  input: Record<string, unknown>,
): Promise<{ made: Made; exchange: Exchange }> => {
  const exchange = ok(await call("POST", `notification.create${spec.op}`, { name, ...input }));
  const row = asArray(ok(await call("GET", "notification.all")).body).find(
    (item) => field(item, "name") === name,
  );
  const notificationId = stringField(row, "notificationId");
  trackedNotifications.add(notificationId);
  return {
    made: { spec, notificationId, channelId: stringField(row, spec.idKey), name },
    exchange,
  };
};

const readNotification = async (notificationId: string): Promise<Exchange> =>
  ok(await call("GET", "notification.one", { notificationId }));

const channelsPart = async (): Promise<void> => {
  const baseline = events(["appDeploy", "databaseBackup", "dockerCleanup"]);
  const flipped = events(EVENTS.filter((event) => !baseline[event]));
  const made: Array<Made> = [];
  const createFixtures: Array<string> = [];
  const oneFixtures: Array<string> = [];
  const createAnswers = new Map<string, string>();
  const roundTrip: Array<string> = [];
  const rowKeys = new Map<string, string>();
  const partial: Array<string> = [];
  const nameOnly: Array<string> = [];
  const full: Array<string> = [];
  const tests: Array<string> = [];
  const updateAnswers = new Set<string>();
  const partialFixtures: Array<string> = [];
  const nameOnlyFixtures: Array<string> = [];
  const fullFixtures: Array<string> = [];
  const testFixtures: Array<string> = [];

  for (const spec of CHANNELS) {
    const name = `${PREFIX}${spec.type}-${suffix()}`;
    const sent = spec.fields();
    const { made: row, exchange } = await createChannel(spec, name, { ...baseline, ...sent });
    made.push(row);
    createFixtures.push(fixture(exchange, NOTIFICATION_KEEP, spec.type));
    createAnswers.set(spec.type, answer(exchange));
    const one = await readNotification(row.notificationId);
    oneFixtures.push(fixture(one, notificationKeep(spec.type), spec.type));
    const channel = field(one.body, spec.type);
    rowKeys.set(spec.type, keysOf(channel));
    const off = [...mismatches(sent, channel), ...mismatches({ name, ...baseline }, one.body)];
    if (off.length > 0) roundTrip.push(`${spec.type}: ${off.join(", ")}`);

    // An update with the name and one channel field only.
    const change = spec.change();
    const partialUpdate = await call("POST", `notification.update${spec.op}`, {
      notificationId: row.notificationId,
      [spec.idKey]: row.channelId,
      name: `${name}-partial`,
      ...change,
    });
    partialFixtures.push(fixture(partialUpdate, NOTIFICATION_KEEP, `${spec.type}.partial`));
    updateAnswers.add(answer(partialUpdate));
    const afterPartial = await readNotification(row.notificationId);
    const partialOff = [
      ...mismatches({ ...sent, ...change }, field(afterPartial.body, spec.type)),
      ...mismatches({ name: `${name}-partial`, ...baseline }, afterPartial.body),
    ];
    partial.push(
      `${spec.type} ${answer(partialUpdate)}${partialOff.length === 0 ? ", rest kept" : `, differs: ${partialOff.join(", ")}`}`,
    );

    // An update with the name only.
    const nameUpdate = await call("POST", `notification.update${spec.op}`, {
      notificationId: row.notificationId,
      [spec.idKey]: row.channelId,
      name: `${name}-name`,
    });
    nameOnlyFixtures.push(fixture(nameUpdate, NOTIFICATION_KEEP, `${spec.type}.name-only`));
    const afterName = await readNotification(row.notificationId);
    nameOnly.push(
      `${spec.type} ${answer(nameUpdate)}, name then ${field(afterName.body, "name") === `${name}-name` ? "changed" : "unchanged"}`,
    );

    // An update with every field.
    const fullFields = spec.fields();
    const fullUpdate = await call("POST", `notification.update${spec.op}`, {
      notificationId: row.notificationId,
      [spec.idKey]: row.channelId,
      name: `${name}-full`,
      ...flipped,
      ...fullFields,
    });
    fullFixtures.push(fixture(fullUpdate, NOTIFICATION_KEEP, `${spec.type}.full`));
    updateAnswers.add(answer(fullUpdate));
    const afterFull = await readNotification(row.notificationId);
    const fullOff = [
      ...mismatches(fullFields, field(afterFull.body, spec.type)),
      ...mismatches({ name: `${name}-full`, ...flipped }, afterFull.body),
    ];
    full.push(
      `${spec.type} ${answer(fullUpdate)}${fullOff.length === 0 ? ", all as sent" : `, differs: ${fullOff.join(", ")}`}`,
    );
    made[made.length - 1] = { ...row, name: `${name}-full` };

    if (spec.external === undefined) {
      const test = await call("POST", `notification.test${spec.op}Connection`, fullFields);
      testFixtures.push(fixture(test, ERROR_KEEP, `${spec.type}.unreachable`));
      tests.push(`${spec.type} ${answer(test)}`);
    } else {
      tests.push(`${spec.type} not sent: ${spec.external}`);
    }
  }

  const all = ok(await call("GET", "notification.all"));
  const ours = asArray(all.body).filter(named);
  const allFixture = fixture(withBody(all, ours), [
    "$[].notificationId",
    "$[].name",
    "$[].notificationType",
    "$[].createdAt",
    ...CHANNELS.map((spec) => `$[].${spec.idKey}`),
  ]);
  const order = ours.map((item) => String(field(item, "createdAt")));
  const newestFirst = order.every((value, index) => index === 0 || order[index - 1]! >= value);
  const emailProviders = await call("GET", "notification.getEmailProviders");
  const emailFixture = fixture(
    withBody(emailProviders, asArray(emailProviders.body).filter(named)),
    ["$[].notificationId", "$[].name", "$[].notificationType", "$[].email", "$[].resend"],
  );

  const byType = (type: string): Made => made.find((item) => item.spec.type === type)!;
  const ntfy = byType("ntfy");
  const gotifyInput = {
    notificationId: ntfy.notificationId,
    gotifyId: ntfy.channelId,
    name: `${ntfy.name}-as-gotify`,
    serverUrl: `https://gotify.${NOWHERE}`,
    appToken: canary("gotify-app-token-switch"),
    priority: 5,
    decoration: false,
  };
  const switchType = await call("POST", "notification.updateGotify", gotifyInput);
  const switchFixture = fixture(switchType, ERROR_KEEP, "type-change");
  const afterSwitch = await readNotification(ntfy.notificationId);
  const otherId = await call("POST", "notification.updateNtfy", {
    notificationId: ntfy.notificationId,
    ntfyId: byType("slack").channelId,
    name: `${ntfy.name}-other-id`,
  });
  const otherIdFixture = fixture(otherId, ERROR_KEEP, "other-channel-id");
  const missingUpdates: Array<string> = [];
  for (const spec of CHANNELS) {
    const missing = await call("POST", `notification.update${spec.op}`, {
      notificationId: MISSING_ID,
      [spec.idKey]: MISSING_ID,
      name: `${PREFIX}missing`,
    });
    fixture(missing, ERROR_KEEP, `${spec.type}.not-found`);
    missingUpdates.push(`${spec.op} ${answer(missing)}`);
  }
  const oneMissing = await call("GET", "notification.one", { notificationId: MISSING_ID });
  const oneMissingFixture = fixture(oneMissing, ERROR_KEEP, "not-found");

  // Two channels with one name, and a name holding a marker.
  const duplicate = `${PREFIX}duplicate-${suffix()}`;
  const slack = CHANNELS.find((spec) => spec.type === "slack")!;
  ok(
    await call("POST", "notification.createSlack", {
      name: duplicate,
      ...baseline,
      ...slack.fields(),
    }),
  );
  const second = await call("POST", "notification.createSlack", {
    name: duplicate,
    ...baseline,
    ...slack.fields(),
  });
  const duplicateFixture = fixture(second, NOTIFICATION_KEEP, "duplicate-name");
  const sameName = asArray(ok(await call("GET", "notification.all")).body).filter(
    (item) => field(item, "name") === duplicate,
  );
  for (const item of sameName) trackedNotifications.add(String(field(item, "notificationId")));
  const marker = `${PREFIX}marker-${suffix()} stack=dev/app:Notify#1 ü ${"m".repeat(300)}`;
  const { made: markerRow } = await createChannel(slack, marker, {
    ...baseline,
    ...slack.fields(),
  });
  const markerRead = await readNotification(markerRow.notificationId);
  const markerFixture = fixture(markerRead, notificationKeep("slack"), "marker");
  const markerKept = field(markerRead.body, "name") === marker;

  // Remove.
  const removeAnswers = new Set<string>();
  let removeFixture = "";
  let removedKeys = "";
  for (const row of made) {
    const removed = await call("POST", "notification.remove", {
      notificationId: row.notificationId,
    });
    if (removeFixture === "") {
      removeFixture = fixture(removed, notificationKeep(row.spec.type), row.spec.type);
      removedKeys = keysOf(removed.body);
    }
    removeAnswers.add(answer(removed));
    if (removed.status === 200) trackedNotifications.delete(row.notificationId);
  }
  const goneOne = await call("GET", "notification.one", {
    notificationId: made[0]!.notificationId,
  });
  const goneFixture = fixture(goneOne, ERROR_KEEP, "after-remove");
  const removeMissing = await call("POST", "notification.remove", { notificationId: MISSING_ID });
  const removeMissingFixture = fixture(removeMissing, ERROR_KEEP, "not-found");

  const types = CHANNELS.map((spec) => spec.type);
  const creates = [...new Set(createAnswers.values())];
  rows.push({
    id: "Q1",
    claim:
      "Dokploy has twelve channel types, each with its own create; create answers nothing, update answers nothing, the new row is found by name in `notification.all`, and `name` holds a marker.",
    verdict:
      creates.length === 1 && creates[0] === "200 with an empty body" && markerKept
        ? "confirmed"
        : "partly",
    evidence: `${types.length} creates (${types.map((type) => `\`notification.create${CHANNELS.find((spec) => spec.type === type)!.op}\``).join(", ")}) each answered ${list(creates)} (${fxs(createFixtures)}). The row is found in \`notification.all\` by name; it lists the organization's rows ${newestFirst ? "newest first" : "not newest first"}, each with its channel's id column (${fx(allFixture)}). Each type's row has the eight event switches (${EVENTS.map((event) => `\`${event}\``).join(", ")}) and the channel under its own key; the channel keys are: ${types.map((type) => `${type}: ${rowKeys.get(type)}`).join("; ")} (${fxs(oneFixtures)}). Every field sent came back as sent${roundTrip.length === 0 ? "" : `, except ${roundTrip.join("; ")}`}. Updates answered ${list([...updateAnswers])}. Two creates with one name both answered (${answer(second)}, ${fx(duplicateFixture)}) and ${sameName.length} rows then had that name, so a name is not unique. A ${marker.length}-character name with spaces, \`=\`, \`/\`, \`:\`, \`#\` and \`ü\` came back ${markerKept ? "exactly" : "changed"} (${fx(markerFixture)}).`,
  });

  const secretKinds = [...canaries.keys()].filter((kind) => !kind.endsWith("-switch"));
  const exposed = secretKinds.filter((kind) => plainAnswers.has(kind));
  rows.push({
    id: "Q2",
    claim:
      "Reads return channel secrets (tokens, webhook URLs, SMTP passwords, header values) in plain text.",
    verdict:
      exposed.length === secretKinds.length
        ? "confirmed"
        : exposed.length > 0
          ? "partly"
          : "refuted",
    evidence: `Of ${secretKinds.length} made-up secrets, ${exposed.length} came back in plain text: ${secretKinds.map((kind) => `${kind} in ${list([...(plainAnswers.get(kind) ?? [])])}`).join("; ")}. \`notification.one\` and \`notification.all\` return the whole channel row (${fx(oneFixtures[0]!)}, ${fx(allFixture)}); \`notification.getEmailProviders\` returns every row of the organization with its \`email\` and \`resend\` rows, password and API key included (${fx(emailFixture)}). \`notification.remove\` answers ${list([...removeAnswers])}, with keys ${removedKeys} (${fx(removeFixture)}).`,
  });

  rows.push({
    id: "Q4",
    claim:
      "Update is partial for every type: omitted fields keep their values; the channel type cannot change in place; remove answers the deleted row.",
    verdict: partial.every((item) => item.endsWith("rest kept")) ? "confirmed" : "partly",
    evidence: `Name plus one channel field: ${partial.join("; ")} (${fxs(partialFixtures)}). Name only: ${nameOnly.join("; ")} (${fxs(nameOnlyFixtures)}). Every field with new values and every event switch flipped: ${full.join("; ")} (${fxs(fullFixtures)}). \`notification.updateGotify\` on the ntfy row, with its ntfy channel id as \`gotifyId\`, answered ${answer(switchType)} (${fx(switchFixture)}); the row then had type ${code(field(afterSwitch.body, "notificationType"))} and \`gotify\` ${code(field(afterSwitch.body, "gotify"))}. \`notification.updateNtfy\` with the slack row's channel id answered ${answer(otherId)} (${fx(otherIdFixture)}). An id that names nothing: \`notification.one\` ${answer(oneMissing)} (${fx(oneMissingFixture)}); updates ${missingUpdates.join(", ")}; \`notification.remove\` ${answer(removeMissing)} (${fx(removeMissingFixture)}). Remove answered ${list([...removeAnswers])} for all ${made.length} rows; \`notification.one\` then answered ${answer(goneOne)} (${fx(goneFixture)}). From source: \`updateNtfy\` always writes \`accessToken\` as \`input.accessToken ?? null\`, so an ntfy update that leaves the token out clears it, and a name-only ntfy update succeeds because that write always has a value to set; the other channels write only the fields sent, and a name-only update has nothing to write to the channel row. Remove deletes the \`notification\` row only, and the foreign key runs from it to the channel row, so the channel row (secrets included) stays in the database with nothing pointing at it; no operation reads or removes it.`,
  });

  note(
    "Notification channels",
    "Test calls to unreachable hosts",
    `Each test call takes the channel fields, not a row id, so it tests values before any row exists: ${tests.join("; ")} (${fxs(testFixtures)}).`,
  );
};

// ---------------------------------------------------------------------------
// Minimal creates, clear values and placeholder scrubs.

/** What overwrites a URL that is a credential, before a notification is removed. */
const PLACEHOLDER_URL = "https://alchemy-removed.invalid/";
/** What overwrites a token or password, before a notification is removed. */
const PLACEHOLDER_TOKEN = "alchemy-removed";
registerPublic(PLACEHOLDER_URL);
registerPublic(PLACEHOLDER_TOKEN);

interface PayloadSpec {
  /** The secret fields with the placeholders a scrub writes over them. */
  readonly placeholders: Record<string, unknown>;
  /** The optional fields with the value that clears each one. */
  readonly clears: Record<string, unknown>;
  /** Values other than the clear ones, set before the clear, for fields `fields` leaves clear. */
  readonly seeds?: Record<string, unknown>;
  /** Optional fields an update clears when they are left out. */
  readonly omitted?: ReadonlyArray<string>;
}

const PAYLOADS: Record<string, PayloadSpec> = {
  slack: { placeholders: { webhookUrl: PLACEHOLDER_URL }, clears: { channel: "" } },
  telegram: {
    placeholders: { botToken: PLACEHOLDER_TOKEN },
    clears: { messageThreadId: "" },
    seeds: { messageThreadId: "7" },
  },
  discord: { placeholders: { webhookUrl: PLACEHOLDER_URL }, clears: {} },
  email: { placeholders: { password: PLACEHOLDER_TOKEN }, clears: {} },
  resend: { placeholders: { apiKey: PLACEHOLDER_TOKEN }, clears: {} },
  gotify: { placeholders: { appToken: PLACEHOLDER_TOKEN }, clears: {} },
  ntfy: { placeholders: {}, clears: {}, omitted: ["accessToken"] },
  mattermost: {
    placeholders: { webhookUrl: PLACEHOLDER_URL },
    clears: { channel: "", username: "" },
  },
  pushover: {
    placeholders: { userKey: PLACEHOLDER_TOKEN, apiToken: PLACEHOLDER_TOKEN },
    clears: { retry: null, expire: null },
    seeds: { retry: 60, expire: 600 },
  },
  custom: { placeholders: { endpoint: PLACEHOLDER_URL, headers: {} }, clears: { headers: {} } },
  lark: { placeholders: { webhookUrl: PLACEHOLDER_URL }, clears: {} },
  teams: { placeholders: { webhookUrl: PLACEHOLDER_URL }, clears: {} },
};

const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;

/** The fields a validation error names, or none. */
const failingFields = (exchange: Exchange): ReadonlyArray<string> => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  return typeof errors === "object" && errors !== null ? Object.keys(errors) : [];
};

const without = (fields: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(fields).filter(([key]) => !keys.includes(key)));

const payloadsPart = async (): Promise<void> => {
  const required: Array<string> = [];
  const minimal: Array<string> = [];
  const minimalFixtures: Array<string> = [];
  const cleared: Array<string> = [];
  const seedFixtures: Array<string> = [];
  const clearFixtures: Array<string> = [];
  const scrubbed: Array<string> = [];
  const scrubFixtures: Array<string> = [];
  const refusedScrubs: Array<string> = [];
  const unclearedTypes: Array<string> = [];
  const removed: Array<string> = [];

  for (const spec of CHANNELS) {
    const payload = PAYLOADS[spec.type]!;
    const omitted = payload.omitted ?? [];
    // A create with no fields names every field the type requires.
    const empty = await call("POST", `notification.create${spec.op}`, {});
    fixture(empty, VALIDATION_KEEP, `${spec.type}.empty`);
    const needed = failingFields(empty);
    required.push(`${spec.type}: ${list(needed.map(fx))}`);

    // A create with only those fields.
    const name = `${PREFIX}payload-${spec.type}-${suffix()}`;
    const values: Record<string, unknown> = { name, ...events([]), ...spec.fields() };
    const smallest = Object.fromEntries(needed.map((key) => [key, values[key]]));
    const { made, exchange } = await createChannel(spec, name, without(smallest, ["name"]));
    minimalFixtures.push(fixture(exchange, NOTIFICATION_KEEP, `${spec.type}.minimal`));
    const afterCreate = await readNotification(made.notificationId);
    fixture(afterCreate, notificationKeep(spec.type), `${spec.type}.minimal`);
    const channel = field(afterCreate.body, spec.type);
    const unsent = Object.keys(typeof channel === "object" && channel !== null ? channel : {})
      .filter((key) => key !== spec.idKey && !(key in smallest))
      .map((key) => `${fx(key)} ${code(field(channel, key))}`);
    minimal.push(
      `${spec.type} ${answer(exchange)}, ${unsent.length === 0 ? "every field sent" : `fields not sent read ${unsent.join(", ")}`}`,
    );

    // Every field set, each optional one to a value other than its clear
    // value and read back, then a full update with each at its clear value.
    const full = spec.fields();
    const head = {
      notificationId: made.notificationId,
      [spec.idKey]: made.channelId,
      name,
    };
    const seeded = { ...full, ...payload.seeds };
    const seed = await call("POST", `notification.update${spec.op}`, {
      ...head,
      ...events(["appDeploy"]),
      ...seeded,
    });
    seedFixtures.push(fixture(seed, ERROR_KEEP, `${spec.type}.seed`));
    const afterSeed = await readNotification(made.notificationId);
    fixture(afterSeed, notificationKeep(spec.type), `${spec.type}.seed`);
    const clear = await call("POST", `notification.update${spec.op}`, {
      ...head,
      ...events(["appDeploy"]),
      ...without(full, omitted),
      ...payload.clears,
    });
    clearFixtures.push(fixture(clear, ERROR_KEEP, `${spec.type}.clear`));
    const afterClear = await readNotification(made.notificationId);
    fixture(afterClear, notificationKeep(spec.type), `${spec.type}.clear`);
    const clearedAsSent = clearedEachField({
      seeded,
      clears: payload.clears,
      omitted,
      seed: { status: seed.status, channel: field(afterSeed.body, spec.type) },
      clear: { status: clear.status, channel: field(afterClear.body, spec.type) },
    });
    if (!clearedAsSent) unclearedTypes.push(spec.type);
    const clearedFields = [...Object.keys(payload.clears), ...omitted];
    // Whether the seeded value read back, never the value: it may be a secret.
    const clearedText = clearedFields
      .map(
        (key) =>
          `${fx(key)} read back as seeded: ${yesNo(jsonEqual(field(afterSeed.body, spec.type, key), seeded[key]))}, ${key in payload.clears ? `sent ${code(payload.clears[key])}` : "left out"}, read ${code(field(afterClear.body, spec.type, key))}`,
      )
      .join(", ");
    cleared.push(
      clearedFields.length === 0
        ? `${spec.type} has no optional field to clear (seed ${answer(seed)}, clear ${answer(clear)})`
        : `${spec.type} seed ${answer(seed)}, clear ${answer(clear)}, ${clearedText}`,
    );

    // Every switch off and each secret replaced by a placeholder, the rest as it is.
    const scrub = await call("POST", `notification.update${spec.op}`, {
      ...head,
      ...events([]),
      ...without(full, omitted),
      ...payload.placeholders,
    });
    scrubFixtures.push(fixture(scrub, ERROR_KEEP, `${spec.type}.placeholders`));
    const afterScrub = await readNotification(made.notificationId);
    fixture(afterScrub, notificationKeep(spec.type), `${spec.type}.placeholders`);
    const kept = without(full, [...Object.keys(payload.placeholders), ...omitted]);
    const off = [
      ...mismatches({ ...kept, ...payload.placeholders }, field(afterScrub.body, spec.type)),
      ...mismatches(events([]), afterScrub.body),
    ];
    const leftOut = omitted.map(
      (key) => `${fx(key)} left out, read ${code(field(afterScrub.body, spec.type, key))}`,
    );
    const secretLeft = [...canaries.values()].some((value) => holds(afterScrub.body, value));
    if (scrub.status !== 200 || off.length > 0 || secretLeft) refusedScrubs.push(spec.type);
    const readBack = off.length === 0 ? ", read back as sent" : `, differs: ${off.join(", ")}`;
    scrubbed.push(
      `${spec.type} ${answer(scrub)}${readBack}${leftOut.length === 0 ? "" : `, ${leftOut.join(", ")}`}, a made-up secret left: ${yesNo(secretLeft)}`,
    );

    const remove = await call("POST", "notification.remove", {
      notificationId: made.notificationId,
    });
    if (remove.status === 200) trackedNotifications.delete(made.notificationId);
    const gone = await call("GET", "notification.one", { notificationId: made.notificationId });
    removed.push(`${spec.type} ${answer(remove)}, then ${answer(gone)}`);
  }

  rows.push({
    id: "Q11",
    claim:
      "Each type's create needs only its name, the switches its schema requires and its required channel fields; a field left out reads back as null or as the column's default.",
    verdict: "confirmed",
    evidence: `A create with no fields names the required ones: ${required.join("; ")}. A create with only those: ${minimal.join("; ")} (${fxs(minimalFixtures)}).`,
  });
  rows.push({
    id: "Q12",
    claim:
      "A full update clears each optional channel field with an explicit value: an empty string for text, null for pushover's retry and expire, an empty map for custom headers; ntfy's token is cleared by leaving it out.",
    verdict: unclearedTypes.length === 0 ? "confirmed" : "partly",
    evidence: `After an update that set each optional field to a value other than its clear value, then a clear: ${cleared.join("; ")} (${fxs(seedFixtures)}; ${fxs(clearFixtures)}). ${unclearedTypes.length === 0 ? "Every type answered 200 to both, read each seeded value back, then read each field back cleared." : `Refused the seed or the clear, or read a field back not seeded or not cleared: ${unclearedTypes.join(", ")}.`}`,
  });
  rows.push({
    id: "Q13",
    claim: `Every type accepts an update that turns every switch off and overwrites each secret field with a placeholder (${code(PLACEHOLDER_URL)} for URLs, ${code(PLACEHOLDER_TOKEN)} for tokens, \`{}\` for custom headers, ntfy's token left out), and reads it back.`,
    verdict: refusedScrubs.length === 0 ? "confirmed" : "partly",
    evidence: `${scrubbed.join("; ")} (${fxs(scrubFixtures)}). ${refusedScrubs.length === 0 ? "No type refused the placeholders or kept a made-up secret." : `Refused the placeholders or kept a made-up secret: ${refusedScrubs.join(", ")}.`} Remove: ${removed.join("; ")}.`,
  });
};

// ---------------------------------------------------------------------------
// Delivery to an ntfy server.

interface Ntfy {
  readonly composeId: string;
  /** The server as Dokploy reaches it, over `dokploy-network`. */
  readonly url: string;
}

interface Message {
  readonly topic: string;
  readonly title: string;
  readonly tags: ReadonlyArray<string>;
  readonly priority: number;
  /** The message text, or the attachment's text when the body was too long for a message. */
  readonly body: string;
  readonly attachment: boolean;
}

const ntfyFile = (alias: string): string =>
  [
    "services:",
    "  ntfy:",
    `    image: ${NTFY_IMAGE}`,
    '    command: ["serve"]',
    "    environment:",
    `      NTFY_BASE_URL: http://${alias}`,
    "      NTFY_ATTACHMENT_CACHE_DIR: /tmp/attachments",
    "    ports:",
    `      - "${NTFY_PORT}:80"`,
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "",
  ].join("\n");

const startNtfy = async (environmentId: string): Promise<Ntfy> => {
  const alias = `${PREFIX}ntfy-${suffix()}`;
  const compose = await createCompose(environmentId, "ntfy", ntfyFile(alias));
  await deployCompose(compose.composeId, "ntfy");
  await waitForPort(NTFY_PORT, "/v1/health", "ntfy");
  return { composeId: compose.composeId, url: `http://${alias}` };
};

/** Every message on a topic so far, read from the published port. */
const readTopic = async (topic: string): Promise<ReadonlyArray<Message>> => {
  const response = await fetch(`http://${HOST}:${NTFY_PORT}/${topic}/json?poll=1&since=all`, {
    signal: AbortSignal.timeout(10_000),
  });
  const lines = (await response.text()).split("\n").filter((line) => line.trim() !== "");
  const messages: Array<Message> = [];
  for (const line of lines) {
    const item = JSON.parse(line) as unknown;
    if (field(item, "event") !== "message") continue;
    const url = field(item, "attachment", "url");
    let body = textOf(field(item, "message"));
    if (typeof url === "string") {
      const attached = await fetch(`http://${HOST}:${NTFY_PORT}${new URL(url).pathname}`, {
        signal: AbortSignal.timeout(10_000),
      });
      body = await attached.text();
    }
    messages.push({
      topic,
      title: textOf(field(item, "title")),
      tags: asArray(field(item, "tags")).map(String),
      priority: Number(field(item, "priority") ?? 3),
      body,
      attachment: typeof url === "string",
    });
  }
  return messages;
};

/** Wait until a topic holds more than `count` messages, or 30 s pass. */
const waitForMessages = async (
  topic: string,
  count: number,
): Promise<{ messages: ReadonlyArray<Message>; ms: number | undefined }> => {
  const waited = await pollUntil({
    read: () => readTopic(topic),
    done: (messages) => messages.length > count,
    since: Date.now(),
    timeoutMs: 30_000,
  });
  return { messages: waited.last, ms: waited.ms };
};

/** A message as a fixture records it: the body cut short, secrets replaced on write. */
const sampleMessage = (message: Message): Record<string, unknown> => ({
  title: message.title,
  tags: message.tags,
  priority: message.priority,
  attachment: message.attachment,
  body: message.body.length > 800 ? `${message.body.slice(0, 800)}…` : message.body,
  bodyLength: message.body.length,
});

/** What a message says in a few words: its title, or the first line of its body. */
const gist = (message: Message): string =>
  printable(
    (message.title !== "" ? message.title : (message.body.split("\n")[0] ?? "")).slice(0, 120),
  );

const waitPostgresReady = async (postgresId: string): Promise<void> => {
  const ready = await pollUntil({
    read: async () => {
      const logs = await call("GET", "postgres.readLogs", { postgresId });
      const text = typeof logs.body === "string" ? logs.body : "";
      const end = text.indexOf("init process complete");
      return end !== -1 && text.slice(end).includes("ready to accept connections");
    },
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 180_000,
    intervalMs: 2_000,
  });
  if (ready.ms === undefined) throw new Error("postgres never logged that it was ready.");
  await sleep(2_000);
};

const deliveryPart = async (environmentId: string): Promise<void> => {
  const ntfy = await startNtfy(environmentId);
  const topic = (role: string): string => `${PREFIX}${role}-${suffix()}`;
  const spec = (type: string): ChannelSpec => CHANNELS.find((item) => item.type === type)!;

  // Test calls against a server that answers.
  const testTopic = topic("test");
  const goodNtfy = await call("POST", "notification.testNtfyConnection", {
    serverUrl: ntfy.url,
    topic: testTopic,
    accessToken: "",
    priority: 3,
  });
  const goodNtfyFixture = fixture(goodNtfy, ERROR_KEEP, "good");
  const afterGoodNtfy = await waitForMessages(testTopic, 0);
  const unknownToken = await call("POST", "notification.testNtfyConnection", {
    serverUrl: ntfy.url,
    topic: testTopic,
    accessToken: canary("ntfy-wrong-token"),
    priority: 3,
  });
  const unknownTokenFixture = fixture(unknownToken, ERROR_KEEP, "unknown-token");
  const badNtfy = await call("POST", "notification.testNtfyConnection", {
    serverUrl: ntfy.url,
    topic: "alchemy-test/not-a-topic",
    accessToken: "",
    priority: 3,
  });
  const badNtfyFixture = fixture(badNtfy, ERROR_KEEP, "bad-topic");
  const customTopic = topic("test-custom");
  const goodCustom = await call("POST", "notification.testCustomConnection", {
    endpoint: `${ntfy.url}/${customTopic}`,
    headers: { "X-Title": "alchemy-test custom header", "X-Alchemy-Test": canary("custom-header") },
  });
  const goodCustomFixture = fixture(goodCustom, ERROR_KEEP, "good");
  const afterGoodCustom = await waitForMessages(customTopic, 0);
  const badCustom = await call("POST", "notification.testCustomConnection", {
    endpoint: `${ntfy.url}/`,
  });
  const badCustomFixture = fixture(badCustom, ERROR_KEEP, "rejected");
  const slackTopic = topic("test-slack");
  const goodSlack = await call("POST", "notification.testSlackConnection", {
    webhookUrl: `${ntfy.url}/${slackTopic}`,
    channel: "",
  });
  const goodSlackFixture = fixture(goodSlack, ERROR_KEEP, "good");
  const afterGoodSlack = await waitForMessages(slackTopic, 0);
  const gotifyTopic = topic("test-gotify");
  const notGotify = await call("POST", "notification.testGotifyConnection", {
    serverUrl: `${ntfy.url}/${gotifyTopic}`,
    appToken: canary("gotify-app-token"),
    priority: 5,
  });
  const notGotifyFixture = fixture(notGotify, ERROR_KEEP, "ntfy-not-gotify");
  const testMessages = plainFixture("ntfy.test-messages", {
    ntfy: afterGoodNtfy.messages.map(sampleMessage),
    custom: afterGoodCustom.messages.map(sampleMessage),
    slack: afterGoodSlack.messages.map(sampleMessage),
  });
  note(
    "Delivery",
    "Test calls against a live server",
    `\`notification.testNtfyConnection\` answered ${answer(goodNtfy)} (${fx(goodNtfyFixture)}) and the topic then held ${afterGoodNtfy.messages.length} message(s): ${list(afterGoodNtfy.messages.map(gist).map(code))}. With an access token ntfy does not know it answered ${answer(unknownToken)} (${fx(unknownTokenFixture)}): this ntfy server has no access control, so it ignores the token. A topic with a \`/\` in it, not a valid ntfy topic name, also answered ${answer(badNtfy)} (${fx(badNtfyFixture)}). \`notification.testCustomConnection\` answered ${answer(goodCustom)} (${fx(goodCustomFixture)}); ntfy received ${afterGoodCustom.messages.length} message(s), the JSON body ${list(afterGoodCustom.messages.map((message) => code(printable(message.body.slice(0, 160)))))} with the title from the configured \`X-Title\` header: ${list(afterGoodCustom.messages.map((message) => code(message.title)))}. A custom endpoint that answers 400 gave ${answer(badCustom)} (${fx(badCustomFixture)}). \`notification.testSlackConnection\` to an ntfy topic answered ${answer(goodSlack)} (${fx(goodSlackFixture)}), body ${list(afterGoodSlack.messages.map((message) => code(printable(message.body.slice(0, 160)))))}. \`notification.testGotifyConnection\` pointed at ntfy, which is not Gotify, answered ${answer(notGotify)} (${fx(notGotifyFixture)}): a test only checks for a 2xx answer. Messages: ${fx(testMessages)}.`,
  );

  // Channels that listen for deploys and backups, one that listens for nothing, one that cannot be reached.
  const listening = events(["appDeploy", "appBuildError", "databaseBackup", "volumeBackup"]);
  const topics = {
    ntfy: topic("ntfy"),
    custom: topic("custom"),
    slack: topic("slack"),
    silent: topic("silent"),
  };
  await createChannel(spec("ntfy"), `${PREFIX}deliver-ntfy-${suffix()}`, {
    ...listening,
    serverUrl: ntfy.url,
    topic: topics.ntfy,
    accessToken: "",
    priority: 3,
  });
  await createChannel(spec("custom"), `${PREFIX}deliver-custom-${suffix()}`, {
    ...listening,
    endpoint: `${ntfy.url}/${topics.custom}`,
    headers: { "X-Alchemy-Test": canary("custom-header") },
  });
  await createChannel(spec("slack"), `${PREFIX}deliver-slack-${suffix()}`, {
    ...listening,
    webhookUrl: `${ntfy.url}/${topics.slack}`,
    channel: "",
  });
  await createChannel(spec("ntfy"), `${PREFIX}deliver-silent-${suffix()}`, {
    ...events([]),
    serverUrl: ntfy.url,
    topic: topics.silent,
    accessToken: "",
    priority: 3,
  });
  await createChannel(spec("custom"), `${PREFIX}deliver-unreachable-${suffix()}`, {
    ...listening,
    endpoint: nowhere("unreachable"),
  });
  const counts = async (): Promise<Record<keyof typeof topics, ReadonlyArray<Message>>> => ({
    ntfy: await readTopic(topics.ntfy),
    custom: await readTopic(topics.custom),
    slack: await readTopic(topics.slack),
    silent: await readTopic(topics.silent),
  });
  const describeNew = (
    before: Record<keyof typeof topics, ReadonlyArray<Message>>,
    after: Record<keyof typeof topics, ReadonlyArray<Message>>,
  ): string =>
    (Object.keys(topics) as Array<keyof typeof topics>)
      .map((key) => {
        const fresh = after[key].slice(before[key].length);
        return `${key} ${fresh.length}${fresh.length > 0 ? ` (${fresh.map(gist).map(code).join(", ")})` : ""}`;
      })
      .join(", ");
  const freshOf = (
    before: Record<keyof typeof topics, ReadonlyArray<Message>>,
    after: Record<keyof typeof topics, ReadonlyArray<Message>>,
  ): Record<string, ReadonlyArray<Record<string, unknown>>> =>
    Object.fromEntries(
      (Object.keys(topics) as Array<keyof typeof topics>).map((key) => [
        key,
        after[key].slice(before[key].length).map(sampleMessage),
      ]),
    );

  // A deploy that succeeds.
  const app = await createApplication(environmentId, "app");
  await saveDockerImage(app.applicationId, WHOAMI);
  const beforeDeploy = await counts();
  const deployed = await deployApplication(app.applicationId, `${PREFIX}deploy`);
  const deployWait = await waitForMessages(topics.ntfy, beforeDeploy.ntfy.length);
  await sleep(3_000);
  const afterDeploy = await counts();
  const deployFixture = plainFixture("ntfy.app-deploy", freshOf(beforeDeploy, afterDeploy));

  // A deploy that fails.
  await saveDockerImage(app.applicationId, MISSING_IMAGE);
  const failed = await deployApplication(app.applicationId, `${PREFIX}deploy-missing-image`);
  const failWait = await waitForMessages(topics.ntfy, afterDeploy.ntfy.length);
  await sleep(3_000);
  const afterFail = await counts();
  const failFixture = plainFixture("ntfy.app-build-error", freshOf(afterDeploy, afterFail));

  // A database backup that fails, to an S3 endpoint that does not resolve.
  const destinationName = `${PREFIX}dest-${suffix()}`;
  const accessKey = canary("destination-access-key");
  const secretKey = canary("destination-secret-key");
  ok(
    await call("POST", "destination.create", {
      name: destinationName,
      provider: "Minio",
      accessKey,
      secretAccessKey: secretKey,
      bucket: `${PREFIX}bucket`,
      region: "us-east-1",
      endpoint: `http://s3.${NOWHERE}:9000`,
      additionalFlags: [],
    }),
  );
  const destinationId = stringField(
    asArray(ok(await call("GET", "destination.all")).body).find(
      (item) => field(item, "name") === destinationName,
    ),
    "destinationId",
  );
  trackedDestinations.add(destinationId);
  const created = ok(
    await call("POST", "postgres.create", {
      environmentId,
      name: `${PREFIX}pg`,
      appName: `${PREFIX}pg`,
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: canary("postgres-password"),
      dockerImage: PG_IMAGE,
    }),
  );
  const postgresId = stringField(created.body, "postgresId");
  trackedPostgres.add(postgresId);
  ok(await call("POST", "postgres.deploy", { postgresId }, LONG));
  await waitPostgresReady(postgresId);
  const backupPrefix = `${PREFIX}pg-${suffix()}`;
  ok(
    await call("POST", "backup.create", {
      postgresId,
      databaseType: "postgres",
      database: "alchemy_test",
      destinationId,
      prefix: backupPrefix,
      schedule: "0 0 1 1 *",
      enabled: false,
    }),
  );
  const backupId = stringField(
    asArray(field(ok(await call("GET", "postgres.one", { postgresId })).body, "backups")).find(
      (item) => field(item, "prefix") === backupPrefix,
    ),
    "backupId",
  );
  const beforeBackup = await counts();
  const manual = await call("POST", "backup.manualBackupPostgres", { backupId }, LONG);
  const manualFixture = fixture(manual, ERROR_KEEP, "unreachable-destination");
  const backupWait = await waitForMessages(topics.ntfy, beforeBackup.ntfy.length);
  await sleep(3_000);
  const afterBackup = await counts();
  const backupFixture = plainFixture("ntfy.database-backup", freshOf(beforeBackup, afterBackup));
  const backupBodies = (Object.keys(topics) as Array<keyof typeof topics>)
    .flatMap((key) => afterBackup[key].slice(beforeBackup[key].length))
    .map((message) => `${message.title}\n${message.body}`)
    .join("\n");
  const leaked = [
    ["the destination's access key", accessKey],
    ["the destination's secret key", secretKey],
    ["the database password", canaries.get("postgres-password") ?? ""],
  ].filter(([, value]) => value !== "" && backupBodies.includes(value!));

  // The threshold hook, with a token that matches nothing, with and without a valid key.
  const thresholdInput = {
    ServerType: "Dokploy",
    Type: "CPU",
    Value: 99,
    Threshold: 1,
    Message: "alchemy-test",
    Timestamp: new Date().toISOString(),
    Token: canary("threshold-token"),
  };
  const threshold = await call("POST", "notification.receiveNotification", thresholdInput);
  const thresholdFixture = fixture(threshold, ERROR_KEEP, "wrong-token");
  const thresholdNoKey = await call("POST", "notification.receiveNotification", thresholdInput, {
    apiKey: "alchemy-test-not-a-key",
  });
  const thresholdNoKeyFixture = fixture(thresholdNoKey, ERROR_KEEP, "wrong-token-invalid-key");

  const deployRow = `the deploy ended ${code(deployed.status)}`;
  const failRow = `the deploy ended ${code(failed.status)}`;
  const sent = (
    key: keyof typeof topics,
    before: Record<keyof typeof topics, ReadonlyArray<Message>>,
    after: Record<keyof typeof topics, ReadonlyArray<Message>>,
  ) => after[key].length > before[key].length;
  const appDeploySent = sent("ntfy", beforeDeploy, afterDeploy);
  const buildErrorSent = sent("ntfy", afterDeploy, afterFail);
  const backupSent = sent("ntfy", beforeBackup, afterBackup);
  const silentQuiet = afterBackup.silent.length === 0;
  rows.push({
    id: "Q3",
    claim:
      "Against a local ntfy server, a successful deploy sends `appDeploy`, a failed one `appBuildError` and a failed backup `databaseBackup`, only to channels with that switch on, and an unreachable channel does not fail the deploy.",
    verdict:
      appDeploySent && buildErrorSent && backupSent && silentQuiet && deployed.status === "done"
        ? "confirmed"
        : "partly",
    evidence: `Five channels: ntfy, custom and slack (pointed at ntfy topics) with \`appDeploy\`, \`appBuildError\`, \`databaseBackup\` and \`volumeBackup\` on, an ntfy channel with every switch off, and a custom channel to an unreachable host with the same switches on. Deploying ${code(WHOAMI)}: ${deployRow} and new messages were ntfy/custom/slack/silent: ${describeNew(beforeDeploy, afterDeploy)}, the first ${seconds(deployWait.ms)} after the row was final (${fx(deployFixture)}). Deploying ${code(MISSING_IMAGE)}: ${failRow}, then ${describeNew(afterDeploy, afterFail)} (${seconds(failWait.ms)}; ${fx(failFixture)}). A manual backup to an endpoint that does not resolve answered ${answer(manual)} (${fx(manualFixture)}), then ${describeNew(beforeBackup, afterBackup)} (${seconds(backupWait.ms)}; ${fx(backupFixture)}); the messages hold ${leaked.length === 0 ? "none of the destination's keys or the database password" : leaked.map(([what]) => what).join(", ")}. The silent channel received ${afterBackup.silent.length} message(s) in all. \`notification.receiveNotification\`, the server threshold hook, answered ${answer(threshold)} to a token that matches nothing (${fx(thresholdFixture)}) and ${answer(thresholdNoKey)} with an invalid API key as well (${fx(thresholdNoKeyFixture)}); from source it is a public procedure that checks only its token, ${thresholdNoKey.status === 401 ? "yet an invalid key is refused before it runs" : "and it runs without a valid key"}. From source: \`dokployRestart\` is sent once when Dokploy starts, to every organization's channels; \`dockerCleanup\` only from the daily cleanup job (${code("50 23 * * *")}) when docker cleanup is enabled, to the organization of the first \`owner\` member found; \`volumeBackup\` after each volume backup run; \`dokployBackup\` after a backup of Dokploy's own database; \`serverThreshold\` when the metrics agent posts to \`receiveNotification\` with the server's metrics token, but for the Dokploy server itself it looks channels up with \`organizationId\` \`""\`, so no channel ever matches. A Compose deploy sends the same \`appDeploy\` and \`appBuildError\` messages as an application. Channels are organization-wide: a channel hears every service of the organization, and nothing scopes it to a project.`,
  });
};

// ---------------------------------------------------------------------------
// Git provider connections.

type ProviderType = "gitlab" | "bitbucket" | "gitea";

interface Provider {
  readonly type: ProviderType;
  readonly id: string;
  readonly gitProviderId: string;
  readonly name: string;
}

const PROVIDER_ID: Record<ProviderType, string> = {
  gitlab: "gitlabId",
  bitbucket: "bitbucketId",
  gitea: "giteaId",
};

const PROVIDER_KEEP: Record<ProviderType, ReadonlyArray<string>> = {
  gitlab: [
    "$.gitlabId",
    "$.gitlabUrl",
    "$.gitlabInternalUrl",
    "$.applicationId",
    "$.redirectUri",
    "$.secret",
    "$.accessToken",
    "$.refreshToken",
    "$.groupName",
    "$.expiresAt",
    "$.gitProviderId",
  ],
  bitbucket: [
    "$.bitbucketId",
    "$.bitbucketUsername",
    "$.bitbucketEmail",
    "$.appPassword",
    "$.apiToken",
    "$.bitbucketWorkspaceName",
    "$.gitProviderId",
  ],
  gitea: [
    "$.giteaId",
    "$.giteaUrl",
    "$.giteaInternalUrl",
    "$.redirectUri",
    "$.clientId",
    "$.clientSecret",
    "$.accessToken",
    "$.refreshToken",
    "$.expiresAt",
    "$.scopes",
    "$.lastAuthenticatedAt",
    "$.gitProviderId",
  ],
};
const providerKeep = (type: ProviderType): ReadonlyArray<string> => [
  ...ERROR_KEEP,
  ...PROVIDER_KEEP[type],
  "$.gitProvider.gitProviderId",
  "$.gitProvider.name",
  "$.gitProvider.providerType",
  "$.gitProvider.userId",
  "$.gitProvider.organizationId",
  "$.gitProvider.sharedWithOrganization",
  "$.gitProvider.createdAt",
];

const GET_ALL_KEEP = [
  "$[].gitProviderId",
  "$[].name",
  "$[].providerType",
  "$[].createdAt",
  "$[].organizationId",
  "$[].userId",
  "$[].sharedWithOrganization",
  "$[].isOwner",
  "$[].gitlab",
  "$[].bitbucket",
  "$[].gitea",
  "$[].github",
] as const;

const gitlabInput = (name: string): Record<string, unknown> => ({
  name,
  authId: "alchemy-test-auth-id",
  gitlabUrl: `https://gitlab.${NOWHERE}`,
  gitlabInternalUrl: null,
  applicationId: "alchemy-test-oauth-application",
  secret: canary("gitlab-secret"),
  redirectUri: `https://dokploy.${NOWHERE}/api/providers/gitlab/callback`,
  groupName: "alchemy-test-group",
});

const bitbucketInput = (name: string): Record<string, unknown> => ({
  name,
  authId: "alchemy-test-auth-id",
  bitbucketUsername: "alchemy-test",
  bitbucketEmail: "alchemy-test@example.invalid",
  appPassword: canary("bitbucket-app-password"),
  apiToken: canary("bitbucket-api-token"),
  bitbucketWorkspaceName: "alchemy-test",
});

const giteaInput = (name: string, url = `https://gitea.${NOWHERE}`): Record<string, unknown> => ({
  name,
  giteaUrl: url,
  giteaInternalUrl: null,
  redirectUri: `https://dokploy.${NOWHERE}/api/providers/gitea/callback`,
  clientId: "alchemy-test-client-id",
  clientSecret: canary("gitea-client-secret"),
  accessToken: canary("gitea-access-token"),
  refreshToken: canary("gitea-refresh-token"),
  expiresAt: 2_000_000_000,
  scopes: "repo",
});

/** Create a provider and find it in `gitProvider.getAll` by its unique name. */
const createProvider = async (
  type: ProviderType,
  input: Record<string, unknown>,
): Promise<{ provider: Provider; exchange: Exchange; listed: unknown }> => {
  const exchange = ok(await call("POST", `${type}.create`, input));
  const listed = asArray(ok(await call("GET", "gitProvider.getAll")).body).find(
    (item) => field(item, "name") === input.name,
  );
  const gitProviderId = stringField(listed, "gitProviderId");
  trackedGitProviders.add(gitProviderId);
  return {
    provider: {
      type,
      id: stringField(listed, type, PROVIDER_ID[type]),
      gitProviderId,
      name: String(input.name),
    },
    exchange,
    listed,
  };
};

const readProvider = async (provider: Provider): Promise<Exchange> =>
  call("GET", `${provider.type}.one`, { [PROVIDER_ID[provider.type]]: provider.id });

/** Fields sent that a read of the provider does not return as sent; `name` is on the shared row. */
const providerMismatches = (
  sent: Record<string, unknown>,
  read: unknown,
): ReadonlyArray<string> => {
  const { name, authId: _authId, giteaUsername: _user, organizationName: _org, ...own } = sent;
  return [
    ...mismatches(own, read),
    ...(name === undefined ? [] : mismatches({ name }, field(read, "gitProvider"))),
  ];
};

const providersPart = async (): Promise<void> => {
  const createFixtures: Array<string> = [];
  const oneFixtures: Array<string> = [];
  const creates: Array<string> = [];
  const roundTrip: Array<string> = [];
  const listedKeys: Array<string> = [];

  // GitLab: an access token sent with the create is not a create field.
  const gitlabSent = gitlabInput(`${PREFIX}gitlab-${suffix()}`);
  const gitlabCreated = await createProvider("gitlab", {
    ...gitlabSent,
    accessToken: canary("gitlab-access-token"),
  });
  const gitlab = gitlabCreated.provider;
  createFixtures.push(fixture(gitlabCreated.exchange, ["$", ...ERROR_KEEP], "gitlab"));
  creates.push(`\`gitlab.create\` ${answer(gitlabCreated.exchange)}`);
  const gitlabOne = ok(await readProvider(gitlab));
  oneFixtures.push(fixture(gitlabOne, providerKeep("gitlab"), "created"));
  const gitlabOff = providerMismatches(gitlabSent, gitlabOne.body);
  if (gitlabOff.length > 0) roundTrip.push(`gitlab: ${gitlabOff.join(", ")}`);
  listedKeys.push(`gitlab: ${keysOf(field(gitlabCreated.listed, "gitlab"))}`);
  const accessTokenStored = holds(gitlabOne.body, canaries.get("gitlab-access-token") ?? "-");

  const bitbucketSent = bitbucketInput(`${PREFIX}bitbucket-${suffix()}`);
  const bitbucketCreated = await createProvider("bitbucket", bitbucketSent);
  const bitbucket = bitbucketCreated.provider;
  createFixtures.push(fixture(bitbucketCreated.exchange, ["$", ...ERROR_KEEP], "bitbucket"));
  creates.push(`\`bitbucket.create\` ${answer(bitbucketCreated.exchange)}`);
  const bitbucketOne = ok(await readProvider(bitbucket));
  oneFixtures.push(fixture(bitbucketOne, providerKeep("bitbucket"), "created"));
  const bitbucketOff = providerMismatches(bitbucketSent, bitbucketOne.body);
  if (bitbucketOff.length > 0) roundTrip.push(`bitbucket: ${bitbucketOff.join(", ")}`);
  listedKeys.push(`bitbucket: ${keysOf(field(bitbucketCreated.listed, "bitbucket"))}`);

  // `expires_at` is a 32-bit integer column: a time after 2038 does not fit.
  const overflow = await call("POST", "gitea.create", {
    ...giteaInput(`${PREFIX}gitea-overflow-${suffix()}`),
    expiresAt: 4_102_444_800,
  });
  const overflowFixture = fixture(overflow, ["$", ...ERROR_KEEP], "expires-after-2038");
  const giteaSent = giteaInput(`${PREFIX}gitea-${suffix()}`);
  const giteaCreated = await createProvider("gitea", giteaSent);
  const gitea = giteaCreated.provider;
  createFixtures.push(
    fixture(
      giteaCreated.exchange,
      [...ERROR_KEEP, "$.giteaId", "$.clientId", "$.giteaUrl"],
      "gitea",
    ),
  );
  creates.push(
    `\`gitea.create\` ${answer(giteaCreated.exchange)} with keys ${keysOf(giteaCreated.exchange.body)}, its \`giteaId\` ${field(giteaCreated.exchange.body, "giteaId") === gitea.id ? "the one" : "not the one"} \`gitProvider.getAll\` lists`,
  );
  const giteaOne = ok(await readProvider(gitea));
  oneFixtures.push(fixture(giteaOne, providerKeep("gitea"), "created"));
  const giteaOff = providerMismatches(giteaSent, giteaOne.body);
  if (giteaOff.length > 0) roundTrip.push(`gitea: ${giteaOff.join(", ")}`);
  listedKeys.push(`gitea: ${keysOf(field(giteaCreated.listed, "gitea"))}`);

  const all = ok(await call("GET", "gitProvider.getAll"));
  const allFixture = fixture(withBody(all, asArray(all.body).filter(named)), GET_ALL_KEEP);
  const lists: Array<string> = [];
  for (const type of ["gitlab", "bitbucket", "gitea", "github"] as const) {
    const listed = await call("GET", `${type}.${type}Providers`);
    const ids = asArray(listed.body).map((item) => field(item, `${type}Id`));
    const ours = [gitlab, bitbucket, gitea].filter((item) => item.type === type);
    lists.push(
      `\`${type}.${type}Providers\` ${answer(listed)}${ours.length === 0 ? "" : `, ours ${ours.every((item) => ids.includes(item.id)) ? "included" : "left out"}`}, keys ${keysOf(asArray(listed.body)[0])} (${fx(
        fixture(
          withBody(
            listed,
            asArray(listed.body).filter((item) =>
              ours.some((own) => own.id === field(item, `${type}Id`)),
            ),
          ),
          [`$[].${type}Id`, "$[].gitlabUrl", "$[].githubUrl", "$[].gitProvider.name"],
        ),
      )})`,
    );
  }
  const giteaUrl = await call("GET", "gitea.getGiteaUrl", { giteaId: gitea.id });
  const giteaUrlFixture = fixture(giteaUrl, ["$", ...ERROR_KEEP]);

  rows.push({
    id: "Q5",
    claim:
      "`gitlab.create`, `bitbucket.create` and `gitea.create` accept made-up values; GitLab and Bitbucket answer nothing, so the row is recovered by name from `gitProvider.getAll`; fields round-trip; reads return the secrets.",
    verdict: roundTrip.length === 0 ? "confirmed" : "partly",
    evidence: `${creates.join("; ")} (${fxs(createFixtures)}). Each new row is found in \`gitProvider.getAll\` by \`name\`, which lives on the shared \`git_provider\` row with \`providerType\`, \`userId\`, \`organizationId\` and \`sharedWithOrganization\`; the typed row hangs under its type's key, cut down to ${listedKeys.join("; ")} (${fx(allFixture)}). The typed reads (${fxs(oneFixtures)}) return every field as sent${roundTrip.length === 0 ? "" : `, except ${roundTrip.join("; ")}`}, with the shared row under \`gitProvider\`. An \`accessToken\` sent with \`gitlab.create\` was ${accessTokenStored ? "stored" : "dropped: the row's `accessToken` and `refreshToken` stay null until the OAuth callback fills them"}. \`gitea.create\` takes \`accessToken\`, \`refreshToken\` and \`expiresAt\` directly; an \`expiresAt\` of ${code(4_102_444_800)} (2100) answered ${answer(overflow)} (${fx(overflowFixture)}), and ${code(2_000_000_000)} (2033) was stored, because \`expires_at\` is a 32-bit column. Lists for pickers: ${lists.join("; ")}. \`gitea.getGiteaUrl\` answered ${answer(giteaUrl)} (${fx(giteaUrlFixture)}). Secrets came back in plain text from: ${[
      ...plainAnswers,
    ]
      .filter(
        ([kind]) =>
          kind.startsWith("gitlab") || kind.startsWith("bitbucket") || kind.startsWith("gitea"),
      )
      .map(([kind, ops]) => `${kind} in ${[...ops].join(", ")}`)
      .join("; ")}; \`gitProvider.getAll\` returned none of them.`,
  });

  // Updates.
  const updates: Array<string> = [];
  const updateFixtures: Array<string> = [];
  const gitlabPartial = await call("POST", "gitlab.update", {
    gitlabId: gitlab.id,
    gitProviderId: gitlab.gitProviderId,
    name: `${gitlab.name}-renamed`,
    gitlabUrl: `https://gitlab.${NOWHERE}`,
  });
  updateFixtures.push(fixture(gitlabPartial, ["$", ...ERROR_KEEP], "required-only"));
  const gitlabAfter = ok(await readProvider(gitlab));
  updateFixtures.push(fixture(gitlabAfter, providerKeep("gitlab"), "after-required-only"));
  const gitlabKept = providerMismatches(
    { ...gitlabSent, name: `${gitlab.name}-renamed` },
    gitlabAfter.body,
  );
  updates.push(
    `\`gitlab.update\` with only its required fields (\`gitlabId\`, \`gitProviderId\`, \`name\`, \`gitlabUrl\`) answered ${answer(gitlabPartial)}; the rename reached the shared row and ${gitlabKept.length === 0 ? "every omitted field kept its value" : `these differ: ${gitlabKept.join(", ")}`}`,
  );
  const gitlabElsewhere = await call("POST", "gitlab.update", {
    gitlabId: gitlab.id,
    gitProviderId: MISSING_ID,
    name: `${gitlab.name}-renamed`,
    gitlabUrl: `https://gitlab-moved.${NOWHERE}`,
  });
  updateFixtures.push(fixture(gitlabElsewhere, ["$", ...ERROR_KEEP], "other-git-provider-id"));
  const gitlabMoved = ok(await readProvider(gitlab));
  updates.push(
    `with a \`gitProviderId\` that names nothing it answered ${answer(gitlabElsewhere)} and the row's \`gitProviderId\` stayed ${field(gitlabMoved.body, "gitProviderId") === gitlab.gitProviderId ? "the same" : "changed"}, \`gitlabUrl\` ${code(field(gitlabMoved.body, "gitlabUrl"))}: the input's \`gitProviderId\` is ignored`,
  );
  const gitlabFull = gitlabInput(`${gitlab.name}-full`);
  const gitlabFullUpdate = await call("POST", "gitlab.update", {
    ...gitlabFull,
    gitlabId: gitlab.id,
    gitProviderId: gitlab.gitProviderId,
  });
  updateFixtures.push(fixture(gitlabFullUpdate, ["$", ...ERROR_KEEP], "full"));
  const gitlabFullRead = ok(await readProvider(gitlab));
  const gitlabFullOff = providerMismatches(gitlabFull, gitlabFullRead.body);
  updates.push(
    `every field: ${answer(gitlabFullUpdate)}, ${gitlabFullOff.length === 0 ? "all as sent" : `differs: ${gitlabFullOff.join(", ")}`}`,
  );

  const bitbucketNameOnly = await call("POST", "bitbucket.update", {
    bitbucketId: bitbucket.id,
    gitProviderId: bitbucket.gitProviderId,
    name: `${bitbucket.name}-renamed`,
  });
  updateFixtures.push(fixture(bitbucketNameOnly, [...ERROR_KEEP, "$.bitbucketId"], "name-only"));
  const bitbucketAfterName = ok(await readProvider(bitbucket));
  const bitbucketPartial = await call("POST", "bitbucket.update", {
    bitbucketId: bitbucket.id,
    gitProviderId: bitbucket.gitProviderId,
    name: `${bitbucket.name}-renamed`,
    bitbucketUsername: "alchemy-test-changed",
  });
  updateFixtures.push(
    fixture(bitbucketPartial, [...ERROR_KEEP, ...PROVIDER_KEEP.bitbucket], "partial"),
  );
  const bitbucketAfter = ok(await readProvider(bitbucket));
  const bitbucketKept = providerMismatches(
    {
      ...bitbucketSent,
      name: `${bitbucket.name}-renamed`,
      bitbucketUsername: "alchemy-test-changed",
    },
    bitbucketAfter.body,
  );
  updates.push(
    `\`bitbucket.update\` with \`name\` only answered ${answer(bitbucketNameOnly)}, name then ${field(bitbucketAfterName.body, "gitProvider", "name") === `${bitbucket.name}-renamed` ? "changed" : "unchanged"}; with \`name\` and \`bitbucketUsername\` it answered ${answer(bitbucketPartial)}, the updated Bitbucket row with its secrets (holds the app password: ${yesNo(holds(bitbucketPartial.body, canaries.get("bitbucket-app-password") ?? "-"))}), and ${bitbucketKept.length === 0 ? "every omitted field kept its value" : `these differ: ${bitbucketKept.join(", ")}`}`,
  );

  const giteaPartial = await call("POST", "gitea.update", {
    giteaId: gitea.id,
    gitProviderId: gitea.gitProviderId,
    name: `${gitea.name}-renamed`,
    giteaUrl: `https://gitea.${NOWHERE}`,
  });
  updateFixtures.push(fixture(giteaPartial, ["$", ...ERROR_KEEP], "required-only"));
  const giteaAfter = ok(await readProvider(gitea));
  const giteaKept = providerMismatches(
    { ...giteaSent, name: `${gitea.name}-renamed` },
    giteaAfter.body,
  );
  updates.push(
    `\`gitea.update\` with only its required fields answered ${answer(giteaPartial)}, and ${giteaKept.length === 0 ? "every omitted field kept its value" : `these differ: ${giteaKept.join(", ")}`}`,
  );

  const tests: Array<string> = [];
  for (const provider of [gitlab, gitea]) {
    const test = await call("POST", `${provider.type}.testConnection`, {
      [PROVIDER_ID[provider.type]]: provider.id,
    });
    tests.push(
      `\`${provider.type}.testConnection\` ${answer(test)} (${fx(fixture(test, ["$", ...ERROR_KEEP], "unreachable"))})`,
    );
  }

  // The shared row: share, then remove.
  const shared = await call("POST", "gitProvider.toggleShare", {
    gitProviderId: gitlab.gitProviderId,
    sharedWithOrganization: true,
  });
  const sharedFixture = fixture(shared, [
    ...ERROR_KEEP,
    "$.gitProviderId",
    "$.name",
    "$.sharedWithOrganization",
  ]);
  const removes: Array<string> = [];
  const removeFixtures: Array<string> = [];
  for (const provider of [gitlab, bitbucket, gitea]) {
    const removed = await call("POST", "gitProvider.remove", {
      gitProviderId: provider.gitProviderId,
    });
    removeFixtures.push(
      fixture(
        removed,
        [...ERROR_KEEP, "$.gitProviderId", "$.name", "$.providerType"],
        provider.type,
      ),
    );
    if (removed.status === 200) trackedGitProviders.delete(provider.gitProviderId);
    const after = await readProvider(provider);
    removeFixtures.push(fixture(after, ERROR_KEEP, `after-remove.${provider.type}`));
    removes.push(
      `${provider.type}: ${answer(removed)} with keys ${keysOf(removed.body)}, then \`${provider.type}.one\` ${answer(after)}`,
    );
  }
  const removeMissing = await call("POST", "gitProvider.remove", { gitProviderId: MISSING_ID });
  const removeMissingFixture = fixture(removeMissing, ERROR_KEEP, "not-found");
  const missingReads: Array<string> = [];
  for (const type of ["gitlab", "bitbucket", "gitea"] as const) {
    const missing = await call("GET", `${type}.one`, { [PROVIDER_ID[type]]: MISSING_ID });
    fixture(missing, ERROR_KEEP, "not-found");
    missingReads.push(`\`${type}.one\` ${answer(missing)}`);
  }
  rows.push({
    id: "Q6",
    claim:
      "Provider updates are partial; `gitProvider.remove` deletes the shared row and its typed row goes with it by cascade, and nothing removes a typed row alone.",
    verdict: removes.every((item) => item.includes("then `") && !item.includes(".one` 200"))
      ? "confirmed"
      : "partly",
    evidence: `${updates.join("; ")} (${fxs(updateFixtures)}). Test calls: ${tests.join("; ")}. \`gitProvider.toggleShare\` answered ${answer(shared)}, the shared row with \`sharedWithOrganization\` ${code(field(shared.body, "sharedWithOrganization"))} (${fx(sharedFixture)}). \`gitProvider.remove\`: ${removes.join("; ")} (${fxs(removeFixtures)}). A missing id: \`gitProvider.remove\` ${answer(removeMissing)} (${fx(removeMissingFixture)}), ${missingReads.join(", ")}. From source: the typed tables reference \`git_provider\` with \`onDelete: cascade\`, and none of the four typed routers has a remove.`,
  });

  // GitHub: no create through the API.
  const githubOne = await call("GET", "github.one", { githubId: MISSING_ID });
  const githubUpdate = await call("POST", "github.update", {
    githubId: MISSING_ID,
    gitProviderId: MISSING_ID,
    name: `${PREFIX}github`,
    githubAppName: "alchemy-test",
  });
  const githubTest = await call("POST", "github.testConnection", { githubId: MISSING_ID });
  const githubCreate = await call("POST", "github.create", { name: `${PREFIX}github` });
  const githubFixtures = [
    fixture(githubOne, ERROR_KEEP, "not-found"),
    fixture(githubUpdate, ERROR_KEEP, "not-found"),
    fixture(githubTest, ERROR_KEEP, "not-found"),
    fixture(githubCreate, ERROR_KEEP, "no-such-operation"),
  ];
  rows.push({
    id: "Q7",
    claim:
      "A GitHub connection cannot be created through the API; it can only be looked up and renamed, and its secrets are readable once it exists.",
    verdict: githubCreate.status === 404 ? "confirmed" : "partly",
    evidence: `\`github.create\` answered ${answer(githubCreate)}: there is no such procedure. With an id that names nothing: \`github.one\` ${answer(githubOne)}, \`github.update\` ${answer(githubUpdate)}, \`github.testConnection\` ${answer(githubTest)} (${fxs(githubFixtures)}). From source: the only way a GitHub row is made is the GitHub App manifest flow, \`GET /api/providers/github/setup?code=…&state=gh_init\`, which exchanges the code with GitHub (\`POST /app-manifests/{code}/conversions\`) and stores the app's id, client id and secret, webhook secret and private key; the installation id arrives later on the same route with \`state=gh_setup:<githubId>\`. The route accepts an API key, but the code must come from GitHub, so a provider can only look a connection up. \`github.update\` requires \`githubId\`, \`gitProviderId\`, \`name\` and \`githubAppName\` and changes the shared row's \`name\` and the GitHub row's \`githubAppName\`. \`github.one\` returns \`githubClientSecret\`, \`githubPrivateKey\` and \`githubWebhookSecret\` to the connection's owner and to the organization's owners and admins (other members get them as null), and \`gitProvider.getAll\` cuts the row down to \`githubId\`, \`githubAppName\`, \`githubAppId\`, \`githubInstallationId\`, \`githubUrl\` and \`isConfigured\`. Not checked live: no GitHub account was used.`,
  });
};

// ---------------------------------------------------------------------------
// Removing a provider that services use.

/** The source fields that point an application at a provider's repository. */
const appSource = (
  provider: Provider,
  applicationId: string,
): [string, Record<string, unknown>] => {
  const common = { applicationId, enableSubmodules: false, watchPaths: [] };
  switch (provider.type) {
    case "gitlab":
      return [
        "application.saveGitlabProvider",
        {
          ...common,
          gitlabId: provider.id,
          gitlabProjectId: 1,
          gitlabOwner: "alchemy-test",
          gitlabRepository: "alchemy-test",
          gitlabPathNamespace: "alchemy-test/alchemy-test",
          gitlabBranch: "main",
          gitlabBuildPath: "/",
        },
      ];
    case "bitbucket":
      return [
        "application.saveBitbucketProvider",
        {
          ...common,
          bitbucketId: provider.id,
          bitbucketOwner: "alchemy-test",
          bitbucketRepository: "alchemy-test",
          bitbucketRepositorySlug: "alchemy-test",
          bitbucketBranch: "main",
          bitbucketBuildPath: "/",
        },
      ];
    case "gitea":
      return [
        "application.saveGiteaProvider",
        {
          ...common,
          giteaId: provider.id,
          giteaOwner: "alchemy-test",
          giteaRepository: "alchemy-test",
          giteaBranch: "main",
          giteaBuildPath: "/",
        },
      ];
  }
};

/** The same for a Compose service, through `compose.update`. */
const composeSource = (provider: Provider, composeId: string): Record<string, unknown> => {
  const common = { composeId, sourceType: provider.type, composePath: "./docker-compose.yml" };
  switch (provider.type) {
    case "gitlab":
      return {
        ...common,
        gitlabId: provider.id,
        gitlabProjectId: 1,
        gitlabOwner: "alchemy-test",
        gitlabRepository: "alchemy-test",
        gitlabPathNamespace: "alchemy-test/alchemy-test",
        gitlabBranch: "main",
      };
    case "bitbucket":
      return {
        ...common,
        bitbucketId: provider.id,
        bitbucketOwner: "alchemy-test",
        bitbucketRepository: "alchemy-test",
        bitbucketRepositorySlug: "alchemy-test",
        bitbucketBranch: "main",
      };
    case "gitea":
      return {
        ...common,
        giteaId: provider.id,
        giteaOwner: "alchemy-test",
        giteaRepository: "alchemy-test",
        giteaBranch: "main",
      };
  }
};

const SOURCE_KEEP = [
  ...ERROR_KEEP,
  "$.applicationId",
  "$.composeId",
  "$.sourceType",
  "$.gitlabId",
  "$.bitbucketId",
  "$.giteaId",
  "$.githubId",
  "$.gitlab",
  "$.bitbucket",
  "$.gitea",
] as const;

const referencesPart = async (environmentId: string): Promise<void> => {
  const providers = [
    (await createProvider("gitlab", gitlabInput(`${PREFIX}ref-gitlab-${suffix()}`))).provider,
    (await createProvider("bitbucket", bitbucketInput(`${PREFIX}ref-bitbucket-${suffix()}`)))
      .provider,
    (await createProvider("gitea", giteaInput(`${PREFIX}ref-gitea-${suffix()}`))).provider,
  ];
  const lines: Array<string> = [];
  const fixtures: Array<string> = [];
  let refused = 0;
  let nulled = 0;
  for (const provider of providers) {
    const app = await createApplication(environmentId, `${provider.type}-app`);
    const [operation, input] = appSource(provider, app.applicationId);
    ok(await call("POST", operation, input));
    const compose = await createCompose(
      environmentId,
      `${provider.type}-compose`,
      "services:\n  web:\n    image: traefik/whoami:v1.11\n",
    );
    ok(await call("POST", "compose.update", composeSource(provider, compose.composeId)));
    const appBefore = ok(
      await call("GET", "application.one", { applicationId: app.applicationId }),
    );
    fixtures.push(fixture(appBefore, SOURCE_KEEP, `${provider.type}.before`));
    const composeBefore = ok(await call("GET", "compose.one", { composeId: compose.composeId }));
    fixtures.push(fixture(composeBefore, SOURCE_KEEP, `${provider.type}.before`));
    const idKey = PROVIDER_ID[provider.type];

    const removed = await call("POST", "gitProvider.remove", {
      gitProviderId: provider.gitProviderId,
    });
    fixtures.push(
      fixture(
        removed,
        [...ERROR_KEEP, "$.gitProviderId", "$.providerType"],
        `${provider.type}.in-use`,
      ),
    );
    if (removed.status === 200) trackedGitProviders.delete(provider.gitProviderId);
    else refused++;
    const appAfter = ok(await call("GET", "application.one", { applicationId: app.applicationId }));
    fixtures.push(fixture(appAfter, SOURCE_KEEP, `${provider.type}.after-remove`));
    const composeAfter = ok(await call("GET", "compose.one", { composeId: compose.composeId }));
    fixtures.push(fixture(composeAfter, SOURCE_KEEP, `${provider.type}.after-remove`));
    if (field(appAfter.body, idKey) === null && field(composeAfter.body, idKey) === null) nulled++;

    const appDeploy = await deployApplication(
      app.applicationId,
      `${PREFIX}${provider.type}-dangling`,
    );
    const composeDeploy = await deployAndWait(
      () => composeRows(compose.composeId),
      () =>
        call("POST", "compose.deploy", {
          composeId: compose.composeId,
          title: `${PREFIX}${provider.type}-dangling`,
        }),
    );
    lines.push(
      `${provider.type}: before, the application had \`sourceType\` ${code(field(appBefore.body, "sourceType"))}, \`${idKey}\` set and the provider row under \`${provider.type}\` with keys ${keysOf(field(appBefore.body, provider.type))}; \`gitProvider.remove\` answered ${answer(removed)}; after it the application had \`sourceType\` ${code(field(appAfter.body, "sourceType"))}, \`${idKey}\` ${code(field(appAfter.body, idKey))}, \`${provider.type}\` ${code(field(appAfter.body, provider.type))}, and the Compose service \`sourceType\` ${code(field(composeAfter.body, "sourceType"))}, \`${idKey}\` ${code(field(composeAfter.body, idKey))}. A deploy of each then ended ${code(appDeploy.status)} (log: ${list(appDeploy.log.slice(-3).map((line) => code(line)))}) and ${code(composeDeploy.status)} (log: ${list(composeDeploy.log.slice(-3).map((line) => code(line)))})`,
    );
  }
  rows.push({
    id: "Q8",
    claim:
      "Removing a provider that an application or a Compose service uses is not refused: the reference is set to null, the service keeps its source type, and its next deploy fails.",
    verdict: refused === 0 && nulled === providers.length ? "confirmed" : "partly",
    evidence: `${lines.join(". ")} (${fxs(fixtures)}). From source: \`application\` and \`compose\` reference \`gitlab\`, \`bitbucket\`, \`gitea\` and \`github\` with \`onDelete: set null\`, and \`gitProvider.remove\` checks only that the caller may delete it. The application and Compose reads omit the provider's secret columns.`,
  });
};

// ---------------------------------------------------------------------------
// Deploying from a self-hosted Gitea.

const APP_PORT = 30080;
const GITEA_USER = "alchemy-test-depb";
const GITEA_REPO = "alchemy-test-depb-app";

interface Gitea {
  readonly composeId: string;
  /** The server as Dokploy reaches it, over `dokploy-network`. */
  readonly internalUrl: string;
  readonly password: string;
}

/** Gitea with a one-shot service that makes the admin user once the server is up. */
const giteaFile = (alias: string): string =>
  [
    "services:",
    "  gitea:",
    `    image: ${GITEA_IMAGE}`,
    "    environment:",
    '      GITEA__security__INSTALL_LOCK: "true"',
    "      GITEA__database__DB_TYPE: sqlite3",
    `      GITEA__server__ROOT_URL: http://${alias}:3000/`,
    '      GITEA__server__DISABLE_SSH: "true"',
    '      GITEA__service__DISABLE_REGISTRATION: "true"',
    "      GITEA__repository__DEFAULT_BRANCH: main",
    "    volumes:",
    "      - data:/data",
    "    ports:",
    `      - "${GITEA_PORT}:3000"`,
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "  admin:",
    `    image: ${GITEA_IMAGE}`,
    "    user: git",
    '    entrypoint: ["/bin/sh", "-c"]',
    "    command:",
    "      - >-",
    `        until wget -q -O /dev/null http://${alias}:3000/api/healthz; do sleep 1; done;`,
    `        gitea admin user create --admin --username ${GITEA_USER} --password "$$ADMIN_PASSWORD"`,
    "        --email alchemy-test@example.invalid --must-change-password=false",
    "    environment:",
    `      ADMIN_PASSWORD: ${canary("gitea-admin-password")}`,
    "    volumes:",
    "      - data:/data",
    "    networks:",
    "      - dokploy-network",
    "volumes:",
    "  data: {}",
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "",
  ].join("\n");

const startGitea = async (environmentId: string): Promise<Gitea> => {
  const alias = `${PREFIX}gitea-${suffix()}`;
  const compose = await createCompose(environmentId, "gitea", giteaFile(alias));
  await deployCompose(compose.composeId, "Gitea");
  await waitForPort(GITEA_PORT, "/api/healthz", "Gitea");
  return {
    composeId: compose.composeId,
    internalUrl: `http://${alias}:3000`,
    password: canaries.get("gitea-admin-password") ?? "",
  };
};

/** Call Gitea's own API on the published port, as the admin user. */
const giteaApi = async (
  gitea: Gitea,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(`http://${HOST}:${GITEA_PORT}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`${GITEA_USER}:${gitea.password}`).toString("base64")}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as unknown) };
};

const giteaOk = async (
  gitea: Gitea,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> => {
  const answered = await giteaApi(gitea, method, path, body);
  if (answered.status >= 300)
    throw new Error(`Gitea ${method} ${path} answered ${answered.status}.`);
  return answered.body;
};

/** A private repository whose Dockerfile builds whoami under a name to look for. */
const seedRepository = async (gitea: Gitea, marker: string): Promise<void> => {
  const ready = await pollUntil({
    read: async () => (await giteaApi(gitea, "GET", "/user")).status,
    done: (status) => status === 200,
    since: Date.now(),
    timeoutMs: 120_000,
    intervalMs: 2_000,
  });
  if (ready.ms === undefined) throw new Error("the Gitea admin user never appeared.");
  await giteaOk(gitea, "POST", "/user/repos", {
    name: GITEA_REPO,
    private: true,
    auto_init: true,
    default_branch: "main",
    readme: "Default",
  });
  await giteaOk(gitea, "POST", `/repos/${GITEA_USER}/${GITEA_REPO}/contents/Dockerfile`, {
    branch: "main",
    message: "alchemy-test",
    content: Buffer.from(`FROM ${WHOAMI}\nENV WHOAMI_NAME=${marker}\n`).toString("base64"),
  });
};

const servedText = async (port: number): Promise<string> => {
  try {
    const response = await fetch(`http://${HOST}:${port}/`, { signal: AbortSignal.timeout(5_000) });
    return await response.text();
  } catch {
    return "";
  }
};

const GITEA_APP_KEEP = [
  ...ERROR_KEEP,
  "$.applicationId",
  "$.sourceType",
  "$.buildType",
  "$.giteaId",
  "$.giteaOwner",
  "$.giteaRepository",
  "$.giteaBranch",
  "$.giteaBuildPath",
  "$.gitea",
] as const;

const giteaPart = async (environmentId: string): Promise<void> => {
  const gitea = await startGitea(environmentId);
  const marker = `${PREFIX}from-gitea-${suffix()}`;
  await seedRepository(gitea, marker);
  const tokenBody = await giteaOk(gitea, "POST", `/users/${GITEA_USER}/tokens`, {
    name: `${PREFIX}token`,
    scopes: ["write:repository", "read:user", "read:organization"],
  });
  const token = stringField(tokenBody, "sha1");
  registerSecret(token);
  registerSecret(Buffer.from(`oauth2:${token}`).toString("base64"));

  // The public URL leads nowhere; only the internal one reaches the server.
  const created = await createProvider("gitea", {
    ...giteaInput(`${PREFIX}gitea-live-${suffix()}`),
    giteaInternalUrl: gitea.internalUrl,
    accessToken: token,
  });
  const provider = created.provider;
  const fixtures: Array<string> = [];
  const test = await call("POST", "gitea.testConnection", { giteaId: provider.id });
  fixtures.push(fixture(test, ["$", ...ERROR_KEEP], "live"));
  const repositories = await call("GET", "gitea.getGiteaRepositories", { giteaId: provider.id });
  fixtures.push(
    fixture(repositories, [...ERROR_KEEP, "$[].id", "$[].name", "$[].url", "$[].owner"], "live"),
  );
  const branches = await call("GET", "gitea.getGiteaBranches", {
    giteaId: provider.id,
    owner: GITEA_USER,
    repositoryName: GITEA_REPO,
  });
  fixtures.push(fixture(branches, [...ERROR_KEEP, "$[].name", "$[].commit.id"], "live"));

  const app = await createApplication(environmentId, "gitea-app");
  const saved = await call("POST", "application.saveGiteaProvider", {
    applicationId: app.applicationId,
    giteaId: provider.id,
    giteaOwner: GITEA_USER,
    giteaRepository: GITEA_REPO,
    giteaBranch: "main",
    giteaBuildPath: "/",
    enableSubmodules: false,
    watchPaths: [],
  });
  fixtures.push(fixture(ok(saved), ["$", ...ERROR_KEEP]));
  ok(
    await call("POST", "application.saveBuildType", {
      applicationId: app.applicationId,
      buildType: "dockerfile",
      dockerfile: "Dockerfile",
      dockerContextPath: null,
      dockerBuildStage: null,
      herokuVersion: null,
      railpackVersion: null,
      publishDirectory: null,
      isStaticSpa: false,
    }),
  );
  ok(
    await call("POST", "port.create", {
      applicationId: app.applicationId,
      publishedPort: APP_PORT,
      targetPort: 80,
      protocol: "tcp",
      publishMode: "ingress",
    }),
  );
  const one = ok(await call("GET", "application.one", { applicationId: app.applicationId }));
  fixtures.push(fixture(one, GITEA_APP_KEEP, "gitea"));
  const tokenInRead = holds(one.body, token);

  const deployed = await deployApplication(app.applicationId, `${PREFIX}from-gitea`);
  fixtures.push(
    fixture(
      withBody(ok(await call("GET", "deployment.all", { applicationId: app.applicationId })), [
        deployed.row,
      ]),
      ["$[].status", "$[].title"],
      "gitea",
    ),
  );
  let served = "";
  if (deployed.status === "done") {
    await pollUntil({
      read: async () => (served = await servedText(APP_PORT)),
      done: (text) => text.includes(marker),
      since: Date.now(),
      timeoutMs: 90_000,
      intervalMs: 2_000,
    });
  }
  const servedName = /^Name: (.*)$/m.exec(served)?.[1];
  fixtures.push(plainFixture("served.gitea", { name: servedName ?? null }));
  const withheld = deployed.log.filter((line) => line.startsWith("(withheld")).length;
  const cloneLines = deployed.log.filter((line) => /clon|gitea/i.test(line)).slice(0, 4);

  // The same application after the token is replaced by one Gitea does not know.
  const update = await call("POST", "gitea.update", {
    giteaId: provider.id,
    gitProviderId: provider.gitProviderId,
    name: provider.name,
    giteaUrl: `https://gitea.${NOWHERE}`,
    accessToken: canary("gitea-wrong-token"),
  });
  fixtures.push(fixture(update, ["$", ...ERROR_KEEP], "wrong-token"));
  const badTest = await call("POST", "gitea.testConnection", { giteaId: provider.id });
  fixtures.push(fixture(badTest, ["$", ...ERROR_KEEP], "wrong-token"));
  const failed = await deployApplication(app.applicationId, `${PREFIX}wrong-token`);
  const stillServed = /^Name: (.*)$/m.exec(await servedText(APP_PORT))?.[1];

  rows.push({
    id: "Q9",
    claim:
      "An application deploys from a self-hosted Gitea through `giteaId` with a token set directly on the provider, reached at `giteaInternalUrl`; a token Gitea refuses fails the deploy and leaves the running version.",
    verdict:
      deployed.status === "done" && servedName === marker && failed.status === "error"
        ? "confirmed"
        : "partly",
    evidence: `${code(GITEA_IMAGE)} ran as a raw Compose service with SQLite and a one-shot service that made the admin user; the probe made a private repository with a Dockerfile (\`FROM ${WHOAMI}\`, \`WHOAMI_NAME\` set to a marker) and a token through Gitea's API. \`gitea.create\` with \`giteaUrl\` on a host ending in \`.invalid\`, \`giteaInternalUrl\` ${code("http://<alias>:3000")} on \`dokploy-network\` and the token as \`accessToken\` answered ${answer(created.exchange)}. \`gitea.testConnection\` answered ${answer(test)}, \`gitea.getGiteaRepositories\` ${answer(repositories)}, \`gitea.getGiteaBranches\` ${answer(branches)} with branches ${list(asArray(branches.body).map((item) => code(field(item, "name"))))}: all three went to the internal URL. \`application.saveGiteaProvider\` answered ${answer(saved)}; \`application.one\` then had \`sourceType\` ${code(field(one.body, "sourceType"))} and the provider under \`gitea\` without the token: ${yesNo(!tokenInRead)}. The deploy ended ${code(deployed.status)} in ${seconds(deployed.ms)}; clone lines in its log: ${list(cloneLines.map((line) => code(line)))}; log lines withheld because they held the token: ${withheld}. Port ${APP_PORT} then answered \`Name:\` ${servedName === marker ? "with the marker from the repository" : code(servedName ?? "nothing")}. After \`gitea.update\` put a token Gitea does not know in place (${answer(update)}), \`gitea.testConnection\` answered ${answer(badTest)} and the next deploy ended ${code(failed.status)} (log: ${list(failed.log.slice(-3).map((line) => code(line)))}); the port still answered ${stillServed === marker ? "the marker: the running version stayed" : code(stillServed ?? "nothing")} (${fxs(fixtures)}). From source: the clone runs \`git -c 'http.<origin>/.extraHeader=Authorization: Basic <base64 of oauth2:token>' clone --branch <branch> --depth 1 <giteaInternalUrl or giteaUrl>/<owner>/<repo>.git\`, and the token is refreshed first only when \`clientId\`, \`clientSecret\` and \`refreshToken\` are set and \`expiresAt\` is within 5 minutes.`,
  });
};
// ---------------------------------------------------------------------------
// The SDK against the live answers.

const SDK_DIR = new URL("../node_modules/@distilled.cloud/dokploy/src/services/", import.meta.url);
const SDK_FILES = [
  "notification",
  "gitlab",
  "bitbucket",
  "gitea",
  "github",
  "git_provider",
  "application",
];
/** Routers whose operations this script asks about; application only for its provider setters. */
const ASKED =
  /^(notification|gitlab|bitbucket|gitea|github|gitProvider)\.|^application\.save(Gitlab|Bitbucket|Gitea|Github)Provider$/;
const STATUS_OF: Record<string, number> = { BadRequest: 400, Forbidden: 403, NotFound: 404 };

interface SdkField {
  readonly required: boolean;
  readonly sensitive: boolean;
}

interface SdkOperation {
  readonly name: string;
  readonly method: string;
  readonly errors: ReadonlyArray<string>;
  readonly fields: ReadonlyMap<string, SdkField>;
}

/** Every operation in the SDK's generated modules, by procedure, read from its source. */
const readSdk = (): ReadonlyMap<string, SdkOperation> => {
  const operations = new Map<string, SdkOperation>();
  for (const file of SDK_FILES) {
    const text = readFileSync(new URL(`${file}.ts`, SDK_DIR), "utf8");
    const spans = new Map<string, { name: string; errors: ReadonlyArray<string> }>();
    for (const match of text.matchAll(
      /export const (\w+): API\.OperationMethod<[\s\S]*?errors: \[([^\]]*)\][\s\S]*?span: "(\w+)"/g,
    )) {
      spans.set(match[3] ?? "", {
        name: match[1] ?? "",
        errors: (match[2] ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item !== ""),
      });
    }
    for (const match of text.matchAll(
      /S\.Struct\(\{([\s\S]*?)\}\)\.pipe\(\s*T\.Http\(\{\s*method: "(\w+)",\s*uri: "([^"]+)"[\s\S]*?\.annotate\(\{\s*identifier: "(\w+)Request",?\s*\}\)/g,
    )) {
      const lines = (match[1] ?? "").split("\n").filter((line) => /^\s*\w+: /.test(line));
      const indent = Math.min(...lines.map((line) => line.search(/\S/)));
      const fields = new Map<string, SdkField>();
      for (const line of lines.filter((item) => item.search(/\S/) === indent)) {
        const [, key = "", rest = ""] = /^\s*(\w+): (.*)$/.exec(line) ?? [];
        fields.set(key, {
          required: !rest.startsWith("S.optional("),
          sensitive: rest.includes("SensitiveValue"),
        });
      }
      const span = spans.get(match[4] ?? "");
      operations.set((match[3] ?? "").slice(1), {
        name: span?.name ?? "(no export)",
        method: match[2] ?? "",
        errors: span?.errors ?? [],
        fields,
      });
    }
  }
  return operations;
};

interface Sent {
  readonly operation: string;
  readonly method: string;
  readonly status: number;
  readonly message: string;
  readonly request: Record<string, unknown>;
}

/** The calls the other parts recorded as fixtures. */
const readSent = (): { sent: ReadonlyArray<Sent>; parts: ReadonlyArray<string> } => {
  const sent: Array<Sent> = [];
  const parts: Array<string> = [];
  for (const part of PARTS.filter((item) => item !== "sdk")) {
    const dir = join(DIR, part);
    if (!existsSync(dir)) continue;
    parts.push(part);
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
      const value = JSON.parse(readFileSync(join(dir, file), "utf8")) as unknown;
      const operation = field(value, "operation");
      if (typeof operation !== "string" || !ASKED.test(operation)) continue;
      const request = field(value, "request");
      sent.push({
        operation,
        method: textOf(field(value, "method")),
        status: Number(field(value, "status")),
        message: textOf(field(value, "sample", "message")),
        request:
          typeof request === "object" && request !== null
            ? (request as Record<string, unknown>)
            : {},
      });
    }
  }
  return { sent, parts };
};

const sdkLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
  CredentialsFromEnv,
);

interface SdkOutcome {
  readonly succeeded: boolean;
  readonly value: unknown;
  readonly tag: string | undefined;
  readonly ms: number;
}

const sdkRun = async <A, E>(effect: Effect.Effect<A, E>): Promise<SdkOutcome> => {
  const started = Date.now();
  const exit = await Effect.runPromiseExit(effect);
  const ms = Date.now() - started;
  if (Exit.isSuccess(exit)) return { succeeded: true, value: exit.value, tag: undefined, ms };
  const error = Cause.squash(exit.cause);
  return {
    succeeded: false,
    value: undefined,
    tag: textOf(field(error, "_tag")) || "(untagged)",
    ms,
  };
};

const outcome = (result: SdkOutcome): string =>
  result.succeeded
    ? `succeeded with ${result.value === undefined ? "`undefined`" : typeof result.value === "object" && result.value !== null ? (Object.keys(result.value).length === 0 ? "an empty object" : `an object with keys ${keysOf(result.value)}`) : code(result.value)}`
    : `failed with \`${result.tag}\``;

const sdkPart = async (): Promise<void> => {
  const sdk = readSdk();
  const { sent, parts } = readSent();
  const called = [...new Set(sent.map((item) => item.operation))].toSorted();
  const routers = [...sdk.keys()].filter((name) => ASKED.test(name)).toSorted();

  const missing = called.filter((name) => !sdk.has(name));
  const methods = called.filter((name) => {
    const op = sdk.get(name);
    const used = sent.find((item) => item.operation === name)?.method;
    return op !== undefined && used !== undefined && op.method !== used;
  });
  const stricter: Array<string> = [];
  const unknownFields: Array<string> = [];
  const notSensitive: Array<string> = [];
  const untyped: Array<string> = [];
  for (const name of called) {
    const op = sdk.get(name);
    if (op === undefined) continue;
    const calls = sent.filter((item) => item.operation === name);
    const omitted = new Set<string>();
    const extra = new Set<string>();
    const secret = new Set<string>();
    for (const item of calls) {
      for (const [key, value] of Object.entries(item.request)) {
        if (!op.fields.has(key)) extra.add(key);
        if (
          JSON.stringify(value).includes(CANARY_PLACEHOLDER) &&
          op.fields.get(key)?.sensitive !== true
        ) {
          secret.add(key);
        }
      }
      if (item.status !== 200) continue;
      for (const [key, spec] of op.fields) {
        if (spec.required && !(key in item.request)) omitted.add(key);
      }
    }
    if (omitted.size > 0)
      stricter.push(
        `\`${name}\` (\`${op.name}\`) answered 200 without ${[...omitted].map((key) => `\`${key}\``).join(", ")}`,
      );
    if (extra.size > 0)
      unknownFields.push(`\`${name}\`: ${[...extra].map((key) => `\`${key}\``).join(", ")}`);
    if (secret.size > 0)
      notSensitive.push(`\`${name}\`: ${[...secret].map((key) => `\`${key}\``).join(", ")}`);
    const statuses = [
      ...new Set(calls.map((item) => item.status).filter((status) => status !== 200)),
    ];
    const declared = op.errors
      .map((tag) => STATUS_OF[tag])
      .filter((status) => status !== undefined);
    for (const status of statuses
      .filter((item) => !declared.includes(item))
      .toSorted((left, right) => left - right)) {
      const message = calls.find((item) => item.status === status)?.message ?? "";
      untyped.push(
        `\`${name}\` ${status}${message === "" ? "" : ` ${code(printable(firstLine(message)))}`}`,
      );
    }
  }
  const notFoundAs400 = sent
    .filter((item) => item.status === 400 && /not found/i.test(item.message))
    .map((item) => `\`${item.operation}\``);
  const sensitiveDeclared = routers
    .map(
      (name) =>
        [
          name,
          [...(sdk.get(name)?.fields ?? new Map<string, SdkField>())]
            .filter(([, spec]) => spec.sensitive)
            .map(([key]) => key),
        ] as const,
    )
    .filter(([, keys]) => keys.length > 0)
    .map(([name, keys]) => `\`${name}\`: ${keys.map((key) => `\`${key}\``).join(", ")}`);
  const allUnknown = SDK_FILES.every((file) =>
    [
      ...readFileSync(new URL(`${file}.ts`, SDK_DIR), "utf8").matchAll(
        /export type (\w+)Response = ([^;]+);/g,
      ),
    ].every((match) => match[2] === "unknown"),
  );
  const githubCreate = sdk.has("github.create");
  const sdkCatalogue = plainFixture("sdk-operations", {
    routers: routers.map((name) => ({
      procedure: name,
      export: sdk.get(name)?.name,
      method: sdk.get(name)?.method,
      errors: sdk.get(name)?.errors,
      required: [...(sdk.get(name)?.fields ?? new Map<string, SdkField>())]
        .filter(([, spec]) => spec.required)
        .map(([key]) => key),
      sensitive: [...(sdk.get(name)?.fields ?? new Map<string, SdkField>())]
        .filter(([, spec]) => spec.sensitive)
        .map(([key]) => key),
    })),
  });

  // The SDK itself, on calls whose live answer is known.
  const name = `${PREFIX}sdk-slack-${suffix()}`;
  const webhookUrl = nowhere(`slack/${canary("sdk-slack-webhook")}`);
  const created = await sdkRun(
    DokployNotification.createNotificationSlack({
      name,
      webhookUrl,
      channel: "#alchemy-test",
      ...events([]),
    }).pipe(Retry.none, Effect.provide(sdkLayer)),
  );
  const listed = asArray(ok(await call("GET", "notification.all")).body).find(
    (item) => field(item, "name") === name,
  );
  const notificationId = textOf(field(listed, "notificationId"));
  if (notificationId !== "") trackedNotifications.add(notificationId);
  const read = await sdkRun(
    DokployNotification.getNotification({ notificationId }).pipe(Effect.provide(sdkLayer)),
  );
  const readHoldsSecret = holds(read.value, webhookUrl);
  const missingRead = await sdkRun(
    DokployNotification.getNotification({ notificationId: MISSING_ID }).pipe(
      Effect.provide(sdkLayer),
    ),
  );
  const removed = await sdkRun(
    DokployNotification.deleteNotification({ notificationId }).pipe(Effect.provide(sdkLayer)),
  );
  if (removed.succeeded) trackedNotifications.delete(notificationId);
  const missingRemove = await sdkRun(
    DokployGitProvider.deleteGitProvider({ gitProviderId: MISSING_ID }).pipe(
      Effect.provide(sdkLayer),
    ),
  );
  const bitbucket = (
    await createProvider("bitbucket", bitbucketInput(`${PREFIX}sdk-bitbucket-${suffix()}`))
  ).provider;
  const nameOnly = await sdkRun(
    DokployBitbucket.updateBitbucket({
      bitbucketId: bitbucket.id,
      gitProviderId: bitbucket.gitProviderId,
      name: `${bitbucket.name}-renamed`,
    }).pipe(Effect.provide(sdkLayer)),
  );
  const nameOnlyNoRetry = await sdkRun(
    DokployBitbucket.updateBitbucket({
      bitbucketId: bitbucket.id,
      gitProviderId: bitbucket.gitProviderId,
      name: `${bitbucket.name}-renamed`,
    }).pipe(Retry.none, Effect.provide(sdkLayer)),
  );
  const sdkLive = plainFixture("sdk-calls", {
    createNotificationSlack: {
      succeeded: created.succeeded,
      value: created.value ?? null,
      tag: created.tag ?? null,
    },
    getNotification: {
      succeeded: read.succeeded,
      keys: Object.keys((read.value as object | undefined) ?? {}),
      holdsWebhookUrl: readHoldsSecret,
    },
    getNotificationMissing: { succeeded: missingRead.succeeded, tag: missingRead.tag ?? null },
    deleteNotification: { succeeded: removed.succeeded, tag: removed.tag ?? null },
    deleteGitProviderMissing: {
      succeeded: missingRemove.succeeded,
      tag: missingRemove.tag ?? null,
    },
    updateBitbucketNameOnly: {
      succeeded: nameOnly.succeeded,
      tag: nameOnly.tag ?? null,
      ms: nameOnly.ms,
    },
    updateBitbucketNameOnlyNoRetry: {
      succeeded: nameOnlyNoRetry.succeeded,
      tag: nameOnlyNoRetry.tag ?? null,
      ms: nameOnlyNoRetry.ms,
    },
  });

  rows.push({
    id: "Q10",
    claim:
      "`@distilled.cloud/dokploy` has an operation for every notification and Git provider procedure the probes called, but no GitHub create; every response is `unknown`, several required fields and typed errors differ from the live answers, and some secrets are not marked sensitive.",
    verdict: missing.length === 0 && methods.length === 0 && !githubCreate ? "confirmed" : "partly",
    evidence: `Read from the SDK's generated modules (${fx(sdkCatalogue)}): ${routers.length} operations across these routers, every response type \`unknown\`: ${yesNo(allUnknown)}. Compared with ${called.length} procedures the ${list(parts.map((part) => `\`${part}\``))} parts called with a fixture: missing from the SDK: ${list(missing.map((item) => `\`${item}\``))} (\`github.create\` answered 404 live, and the SDK has none either; the GitHub App setup route is not a tRPC procedure, so it is not in the SDK); HTTP method differs: ${list(methods.map((item) => `\`${item}\``))}. Required in the SDK but left out of a call that answered 200: ${list(stricter)}. Sent but not in the SDK's request, and not stored by Dokploy either: ${list(unknownFields)}. Fields that carried a made-up secret but are not marked sensitive in the SDK: ${list(notSensitive)}; fields it does mark sensitive: ${list(sensitiveDeclared)}. Live statuses outside the operation's typed errors (\`BadRequest\` 400, \`Forbidden\` 403, \`NotFound\` 404 where declared): ${list(untyped)}; the SDK still maps these to its shared status classes, as the \`updateBitbucket\` call below shows; "not found" answered as 400, so typed \`BadRequest\` and not \`NotFound\`: ${list([...new Set(notFoundAs400)])}. Through the SDK (${fx(sdkLive)}): \`createNotificationSlack\` with \`Retry.none\` ${outcome(created)}, for a create that answers an empty body; \`getNotification\` ${outcome(read)}, holding the webhook URL in plain text: ${yesNo(readHoldsSecret)}; \`getNotification\` with a missing id ${outcome(missingRead)}; \`deleteNotification\` ${outcome(removed)}; \`deleteGitProvider\` with a missing id ${outcome(missingRemove)}; \`updateBitbucket\` with \`name\` only, which the server answers 500 \`No values to set\`, ${outcome(nameOnly)} after ${seconds(nameOnly.ms)} with the default retry and ${outcome(nameOnlyNoRetry)} after ${seconds(nameOnlyNoRetry.ms)} with \`Retry.none\`.`,
  });
};

// ---------------------------------------------------------------------------
// Notes and results.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const readNotes = (): ReadonlyArray<Notes> =>
  PARTS.map(notesPath)
    .filter((path) => existsSync(path))
    .map((path) => JSON.parse(readFileSync(path, "utf8")) as Notes);

const PART_INTRO: Record<Part, string> = {
  channels: "Channel create, read, update and remove",
  payloads: "Minimal creates, clear values and placeholder scrubs",
  delivery: "Delivery to an ntfy server",
  providers: "GitLab, Bitbucket, Gitea and GitHub connections",
  references: "Removing a provider that services use",
  gitea: "Deploying from a self-hosted Gitea",
  sdk: "The SDK against the live answers",
};

const resultText = (): string => {
  const notes = readNotes();
  const order = (id: string) => Number(id.replace(/^Q/, ""));
  const allRows = notes
    .flatMap((item) => item.rows)
    .toSorted((left, right) => order(left.id) - order(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    DEPS_B_HEADING,
    "",
    `Written by \`probes/deps-b.ts\` (\`mise exec -- pnpm probes:deps-b\`, or one part at a time with \`mise exec -- node probes/deps-b.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}. Parts run: ${runs || "none"}. Everything is named \`${PREFIX}*\` and holds made-up secrets, replaced with \`canary-<redacted>\` in fixtures; hosts that must not be reached end in \`.invalid\`. Delivery is read from ${code(NTFY_IMAGE)}, deployed as a raw Compose service, reached by Dokploy over \`dokploy-network\` and by the probe on port ${NTFY_PORT}. The Gitea part deploys ${code(GITEA_IMAGE)} the same way, on port ${GITEA_PORT}. Fixtures are under \`probes/fixtures/deps-b/<part>/\`.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...allRows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    ...Map.groupBy(
      notes.flatMap((item) => item.sections),
      (section) => section.name,
    )
      .entries()
      .flatMap(([name, groups]) => [
        "",
        `### ${name}`,
        "",
        "| Topic | Evidence |",
        "|---|---|",
        ...groups.flatMap((section) =>
          section.items.map((entry) => `| ${cell(entry.topic)} | ${cell(entry.evidence)} |`),
        ),
      ]),
    "",
    "### Clean-up",
    "",
    "| Part | After the run |",
    "|---|---|",
    ...notes.map(
      (item) => `| ${PART_INTRO[item.part]} (\`${item.part}\`) | ${cell(item.cleanup)} |`,
    ),
    "",
  ].join("\n");
};

/** What each part runs, in a project of its own. */
const RUNNERS: Record<Part, (environmentId: string) => Promise<void>> = {
  channels: channelsPart,
  payloads: payloadsPart,
  delivery: deliveryPart,
  providers: providersPart,
  references: referencesPart,
  gitea: giteaPart,
  sdk: sdkPart,
};

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  observed = [];
  canaries.clear();
  plainAnswers.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (Object.values(swept).some((count) => count > 0)) {
    console.log(`deps-b probes: removed leftovers of an earlier run: ${JSON.stringify(swept)}.`);
  }
  let failure: unknown;
  try {
    const environmentId = await createProject(part);
    await RUNNERS[part](environmentId);
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const answered = [...plainAnswers]
    .map(([kind, operations]) => `${kind}: ${[...operations].join(", ")}`)
    .join("; ");
  if (answered !== "") {
    note("Secrets in answers", `Made-up secrets seen in answers (\`${part}\`)`, answered);
  }
  const cleanup = `\`project.all\` returned ${left.projects}, \`tag.all\` ${left.tags}, \`notification.all\` ${left.notifications}, \`gitProvider.getAll\` ${left.gitProviders} and \`destination.all\` ${left.destinations} row(s) named \`${PREFIX}*\` (${fxs(left.fixtures)}). The final sweep removed ${final.notifications} notification(s), ${final.gitProviders} Git provider(s), ${final.services} service(s), ${final.destinations} destination(s) and ${final.projects} project(s). Volumes named \`${PREFIX}*\` left: ${list(left.volumes.map((name) => code(name)))}; ports still answering: ${list(left.published.map(String))}.`;
  const dirty =
    left.projects +
      left.tags +
      left.notifications +
      left.gitProviders +
      left.destinations +
      left.volumes.length +
      left.published.length >
    0;
  console.log(`deps-b probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`deps-b probes: ${part} failed: ${printable(errorText(failure))}`);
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
    observed,
    cleanup,
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const row of rows) console.log(`deps-b probes: ${row.id} ${row.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `deps-b probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  const text = joinResults({ ...readResults(), depsB: resultText() });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `deps-b probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
