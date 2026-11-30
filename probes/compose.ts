/**
 * Probe Dokploy's Compose services and the resources around them: create,
 * deploy and what runs, failing deploys, removal with and without
 * `deleteVolumes`, a Git source, schedules, networks, Docker volumes,
 * patches, HTTPS domains and the container listings that show a project
 * empty. Writes fixtures under `probes/fixtures/compose/<part>/` and the
 * Compose part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:compose`, holding the shared live
 * lock. It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. It deploys public images into Compose services and
 * applications named `alchemy-test-compose-*`, with made-up secrets,
 * reaches them only through Traefik with made-up `.invalid` hosts, and
 * removes everything it made, as well as leftovers of a run that crashed.
 *
 * Each part runs on its own: pass part names (`deploy`, `failures`,
 * `remove`, `git`, `schedules`, `docker`, `patch`, `https`, `absence`) to run only those. A part
 * saves its findings in `notes.json` beside its fixtures, and every run
 * rebuilds the Compose part of `RESULTS.md` from the notes of all parts.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  COMPOSE_HEADING,
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  RESULTS_PATH,
  asArray,
  field,
  joinResults,
  makeCanary,
  makeClient,
  readResults,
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
  readonly cleanup: string;
}

const PARTS = [
  "deploy",
  "failures",
  "remove",
  "git",
  "schedules",
  "docker",
  "patch",
  "https",
  "absence",
] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-compose-";
const DIR = join(FIXTURES_DIR, "compose");
const WHOAMI = "traefik/whoami:v1.11";
const BOX = "busybox:1.37";
const NGINX = "nginx:1.27-alpine";
const MISSING_IMAGE = "traefik/whoami:alchemy-test-no-such-tag";
const GIT_URL = "https://github.com/traefik/whoami.git";
const GIT_BRANCH = "master";
const STATIC_URL = "https://github.com/mdn/beginner-html-site.git";
const STATIC_BRANCH = "main";
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** Where Dokploy keeps Compose projects on the server. */
const COMPOSE_PATH = "/etc/dokploy/compose";
const MISSING_ID = `${PREFIX}missing-id`;
const LONG = { timeoutMs: 300_000 } as const;
/** A command that sleeps and stops at once on SIGTERM, so removals do not wait 10 s. */
const SLEEP = `["sh", "-c", "trap 'exit 0' TERM; sleep 86400 & wait"]`;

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

const call = async (
  method: Method,
  operation: string,
  input?: Record<string, unknown>,
  options?: { readonly timeoutMs?: number },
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
  return exchange;
};

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${message.split("\n")[0]}` : ""}.`,
    );
  }
  return exchange;
};

let currentPart: Part = "deploy";
const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  writeFixture(exchange, keep, variant, join(DIR, currentPart));
  return `${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json`;
};
/** The same exchange with another body, for lists filtered to what this run made. */
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
const note = (section: string, topic: string, evidence: string): void => {
  const list = sections.get(section) ?? [];
  list.push({ topic, evidence });
  sections.set(section, list);
};

const fx = (name: string): string => `\`${name}\``;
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
/** What a call answered, in a few words. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(firstLine(message))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? `an array of ${exchange.body.length}` : "an object"}`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
/** Whether a body holds a value anywhere; an empty body holds nothing. */
const holds = (body: unknown, value: string): boolean =>
  body !== undefined && JSON.stringify(body).includes(value);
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

const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly describe?: (value: T) => string;
  readonly since: number;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<{ ms: number | undefined; last: T; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const value = await input.read();
    const text = input.describe?.(value);
    if (text !== undefined && seen.at(-1) !== text) seen.push(text);
    if (input.done(value)) return { ms: Date.now() - input.since, last: value, seen };
    if (Date.now() > deadline) return { ms: undefined, last: value, seen };
    await sleep(input.intervalMs ?? 500);
  }
};

// ---------------------------------------------------------------------------
// HTTP through Traefik.

interface HttpAnswer {
  readonly status: number;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
  readonly body: string;
  /** The `Location` header of a redirect. */
  readonly location: string | undefined;
}

const httpGet = (host: string, path = "/"): Promise<HttpAnswer> =>
  new Promise((resolve) => {
    const req = request(
      // A new connection each time, so no answer comes over a connection opened before a deploy.
      {
        host: "127.0.0.1",
        port: TRAEFIK_PORT,
        path,
        headers: { host },
        agent: false,
        timeout: 5_000,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          const line = body.split("\n").find((item) => item.startsWith("Name: "));
          resolve({
            status: response.statusCode ?? 0,
            name: line?.slice("Name: ".length).trim(),
            body,
            location: response.headers.location,
          });
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: -1, name: undefined, body: "", location: undefined }));
    req.end();
  });

const describeHttp = (item: HttpAnswer): string =>
  item.status === 200 && item.name !== undefined ? `200 ${item.name}` : String(item.status);

const waitHttp = (
  host: string,
  done: (item: HttpAnswer) => boolean,
  since: number,
  timeoutMs = 60_000,
  path = "/",
) =>
  pollUntil({
    read: () => httpGet(host, path),
    done,
    describe: describeHttp,
    since,
    timeoutMs,
    intervalMs: 200,
  });

/** Ask Traefik for `ms` and return every distinct answer, to show that nothing changed. */
const watchHttp = async (host: string, ms: number): Promise<ReadonlyArray<string>> =>
  (
    await pollUntil({
      read: () => httpGet(host),
      done: () => false,
      describe: describeHttp,
      since: Date.now(),
      timeoutMs: ms,
      intervalMs: 250,
    })
  ).seen;

const newHost = (label: string): string => `${PREFIX}${label}-${suffix()}.invalid`;

// ---------------------------------------------------------------------------
// Compose services, deploys and rows.

interface ComposeRef {
  readonly id: string;
  readonly appName: string;
  readonly type: "docker-compose" | "stack";
}

const COMPOSE_KEEP = [
  "$.composeId",
  "$.name",
  "$.appName",
  "$.description",
  "$.composeType",
  "$.sourceType",
  "$.composeStatus",
  "$.composeFile",
  "$.env",
  "$.composePath",
  "$.createEnvFile",
  "$.command",
  "$.randomize",
  "$.isolatedDeployment",
  "$.suffix",
  "$.pullImages",
  "$.customGitUrl",
  "$.customGitBranch",
  "$.watchPaths",
  "$.serviceNetworks",
  "$.environmentId",
  "$.serverId",
  "$.deployments[].deploymentId",
  "$.deployments[].title",
  "$.deployments[].status",
  "$.domains[].domainId",
  "$.domains[].host",
  "$.domains[].serviceName",
  "$.domains[].port",
  "$.domains[].domainType",
  "$.mounts",
  "$.hasGitProviderAccess",
] as const;

const ROW_KEEP = [
  "$[].deploymentId",
  "$[].title",
  "$[].description",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].errorMessage",
  "$[].composeId",
  "$[].applicationId",
  "$[].scheduleId",
] as const;

const QUEUE_KEEP = [
  "$[].id",
  "$[].name",
  "$[].state",
  "$[].data.composeId",
  "$[].data.applicationId",
  "$[].data.applicationType",
  "$[].data.type",
  "$[].data.titleLog",
  "$[].data.descriptionLog",
  "$[].data.server",
  "$[].data.freshVolumes",
] as const;

const DOMAIN_KEEP = [
  "$.domainId",
  "$.host",
  "$.path",
  "$.port",
  "$.https",
  "$.certificateType",
  "$.serviceName",
  "$.domainType",
  "$.composeId",
  "$.applicationId",
  "$.uniqueConfigKey",
  "$.requiresRedeploy",
] as const;

const created: Array<ComposeRef> = [];
const createdApps: Array<{ applicationId: string; appName: string }> = [];
const appNames: Array<string> = [];

const track = (body: unknown, type: ComposeRef["type"]): ComposeRef => {
  const ref = {
    id: stringField(body, "composeId"),
    appName: stringField(body, "appName"),
    type,
  };
  created.push(ref);
  appNames.push(ref.appName);
  return ref;
};

const createCompose = async (
  environmentId: string,
  role: string,
  type: ComposeRef["type"],
  composeFile: string,
  extra: Record<string, unknown> = {},
): Promise<{ ref: ComposeRef; exchange: Exchange }> => {
  const exchange = ok(
    await call("POST", "compose.create", {
      environmentId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      composeType: type,
      sourceType: "raw",
      composeFile,
      ...extra,
    }),
  );
  return { ref: track(exchange.body, type), exchange };
};

const deleteCompose = async (ref: ComposeRef, deleteVolumes: boolean): Promise<Exchange> => {
  const exchange = await call("POST", "compose.delete", { composeId: ref.id, deleteVolumes }, LONG);
  const at = created.findIndex((item) => item.id === ref.id);
  if (at !== -1 && exchange.status === 200) created.splice(at, 1);
  return exchange;
};

const readRows = async (
  composeId: string,
): Promise<{ exchange: Exchange; rows: Array<unknown> }> => {
  const exchange = ok(await call("GET", "deployment.allByCompose", { composeId }));
  return { exchange, rows: [...asArray(exchange.body)] };
};

const readQueue = async (composeId: string) => {
  const exchange = ok(await call("GET", "deployment.queueList"));
  const jobs = asArray(exchange.body).filter(
    (job) => field(job, "data", "composeId") === composeId,
  );
  return { exchange: withBody(exchange, jobs), jobs };
};

interface Sent {
  readonly ref: ComposeRef;
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly sent: number;
  readonly exchange: Exchange;
  readonly answerMs: number;
  readonly baseline: ReadonlySet<string>;
  readonly fixture: string;
}

const sendDeploy = async (
  ref: ComposeRef,
  label: string,
  operation: "compose.deploy" | "compose.redeploy" = "compose.deploy",
  extra: Record<string, unknown> = {},
): Promise<Sent> => {
  const baseline = new Set(
    (await readRows(ref.id)).rows.map((row) => String(field(row, "deploymentId"))),
  );
  const title = `${PREFIX}${label}-${suffix()}`;
  const description = `${PREFIX}${label}-description-${suffix()}`;
  const sent = Date.now();
  const exchange = ok(
    await call("POST", operation, { composeId: ref.id, title, description, ...extra }),
  );
  const answerMs = Date.now() - sent;
  const name = fixture(exchange, ["$", ...ERROR_KEEP], label);
  return {
    ref,
    label,
    title,
    description,
    sent,
    exchange,
    answerMs,
    baseline,
    fixture: name,
  };
};

interface Followed extends Sent {
  readonly row: unknown;
  readonly status: string;
  readonly statuses: ReadonlyArray<string>;
  readonly titles: ReadonlyArray<string>;
  readonly descriptions: ReadonlyArray<string>;
  readonly firstSeenMs: number | undefined;
  readonly finalMs: number | undefined;
  readonly jobStates: ReadonlyArray<string>;
  readonly jobKeys: string;
  readonly fixtures: ReadonlyArray<string>;
}

const FINAL = new Set(["done", "error", "cancelled"]);

/** Follow sent deploys of one Compose service until each row is final. */
const follow = async (
  sent: ReadonlyArray<Sent>,
  timeoutMs = 240_000,
): Promise<ReadonlyArray<Followed>> => {
  const ref = sent[0]!.ref;
  const state = sent.map(() => ({
    rowId: undefined as string | undefined,
    statuses: [] as Array<string>,
    titles: [] as Array<string>,
    descriptions: [] as Array<string>,
    firstSeenMs: undefined as number | undefined,
    finalMs: undefined as number | undefined,
    jobStates: [] as Array<string>,
    jobKeys: "none",
    row: undefined as unknown,
    fixtures: [] as Array<string>,
  }));
  const push = (items: Array<string>, value: string) => {
    if (items.at(-1) !== value) items.push(value);
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { exchange, rows: listed } = await readRows(ref.id);
    const { exchange: queue, jobs } = await readQueue(ref.id);
    sent.forEach((item, index) => {
      const own = state[index]!;
      const job = jobs.find((entry) => field(entry, "data", "titleLog") === item.title);
      if (job !== undefined) {
        push(own.jobStates, String(field(job, "state")));
        own.jobKeys = keysOf(field(job, "data"));
      }
      const row = listed.find((entry) =>
        own.rowId === undefined
          ? !item.baseline.has(String(field(entry, "deploymentId"))) &&
            field(entry, "title") === item.title
          : field(entry, "deploymentId") === own.rowId,
      );
      if (row === undefined) return;
      const fresh = own.rowId === undefined;
      own.rowId = String(field(row, "deploymentId"));
      own.row = row;
      push(own.statuses, String(field(row, "status")));
      push(own.titles, String(field(row, "title")));
      push(own.descriptions, String(field(row, "description")));
      const newRows = listed.filter(
        (entry) => !item.baseline.has(String(field(entry, "deploymentId"))),
      );
      if (fresh) {
        own.firstSeenMs = Date.now() - item.sent;
        own.fixtures.push(
          fixture(withBody(exchange, newRows), ROW_KEEP, `${item.label}-first-sighting`),
        );
        if (jobs.length > 0) {
          own.fixtures.push(fixture(queue, QUEUE_KEEP, `${item.label}-first-sighting`));
        }
      }
      if (own.finalMs === undefined && FINAL.has(String(field(row, "status")))) {
        own.finalMs = Date.now() - item.sent;
        own.fixtures.push(fixture(withBody(exchange, newRows), ROW_KEEP, `${item.label}-final`));
      }
    });
    if (state.every((own) => own.finalMs !== undefined) || Date.now() > deadline) break;
    await sleep(250);
  }
  return sent.map((item, index) => {
    const own = state[index]!;
    return {
      ...item,
      row: own.row,
      status: String(field(own.row, "status")),
      statuses: own.statuses,
      titles: own.titles,
      descriptions: own.descriptions,
      firstSeenMs: own.firstSeenMs,
      finalMs: own.finalMs,
      jobStates: own.jobStates,
      jobKeys: own.jobKeys,
      fixtures: own.fixtures,
    };
  });
};

const deploy = async (ref: ComposeRef, label: string, timeoutMs?: number): Promise<Followed> =>
  (await follow([await sendDeploy(ref, label)], timeoutMs))[0]!;

const statusText = (item: Followed): string => item.statuses.map(code).join(" then ");

/** The log lines worth quoting: errors, the clone and the compose result. */
const readLog = async (
  deploymentId: string,
  pattern: RegExp,
): Promise<{ lines: ReadonlyArray<string>; total: number }> => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const text = typeof exchange.body === "string" ? exchange.body : "";
  const all = text.split("\n").map((line) => line.trim());
  const lines = all
    .filter((line) => pattern.test(line))
    .map((line) => line.replaceAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>").slice(0, 200));
  return { lines: [...new Set(lines)].slice(0, 8), total: all.filter(Boolean).length };
};
const ERROR_LINES = /error|failed|❌|not found|invalid|unknown/i;

// ---------------------------------------------------------------------------
// Containers, Swarm services and files.

interface Container {
  readonly id: string;
  readonly name: string;
  readonly state: string;
  readonly status: string;
}

const listContainers = async (appName: string, appType: ComposeRef["type"]) => {
  const exchange = ok(
    await call("GET", "docker.getContainersByAppNameMatch", { appName, appType }),
  );
  const containers: ReadonlyArray<Container> = asArray(exchange.body).map((item) => ({
    id: String(field(item, "containerId")),
    name: String(field(item, "name")),
    state: String(field(item, "state")),
    status: String(field(item, "status")),
  }));
  return { exchange, containers };
};
const CONTAINER_LIST_KEEP = [
  "$[].containerId",
  "$[].name",
  "$[].state",
  "$[].status",
  "$[].node",
  "$[].currentState",
  "$[].error",
] as const;

interface Inspected {
  readonly exchange: Exchange;
  readonly id: string;
  readonly name: string;
  readonly labels: Record<string, string>;
  readonly status: string | undefined;
  readonly health: string | undefined;
  readonly restarts: unknown;
  readonly exitCode: unknown;
  readonly image: unknown;
  readonly networks: ReadonlyArray<string>;
  readonly mounts: ReadonlyArray<string>;
  /** The keep list for this container: no label whose key looks like a secret. */
  readonly keep: ReadonlyArray<string>;
}

const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const inspectContainer = async (id: string): Promise<Inspected> => {
  const exchange = await call("GET", "docker.getConfig", { containerId: id });
  const body = exchange.body;
  const raw = field(body, "Config", "Labels");
  const labels =
    typeof raw === "object" && raw !== null
      ? (raw as Record<string, string>)
      : ({} as Record<string, string>);
  const networks = field(body, "NetworkSettings", "Networks");
  return {
    exchange,
    id: String(field(body, "Id")),
    name: String(field(body, "Name")).replace(/^\//, ""),
    labels,
    status: asText(field(body, "State", "Status")),
    health: asText(field(body, "State", "Health", "Status")),
    restarts: field(body, "RestartCount"),
    exitCode: field(body, "State", "ExitCode"),
    image: field(body, "Config", "Image"),
    networks:
      typeof networks === "object" && networks !== null ? Object.keys(networks).toSorted() : [],
    mounts: asArray(field(body, "Mounts")).map(
      (mount) =>
        `${String(field(mount, "Type"))} ${String(field(mount, "Name") ?? field(mount, "Source"))} on ${String(field(mount, "Destination"))}`,
    ),
    keep: [
      "$.Id",
      "$.Name",
      "$.Config.Image",
      "$.State.Status",
      "$.State.Health.Status",
      "$.State.ExitCode",
      "$.State.Restarting",
      "$.RestartCount",
      "$.HostConfig.RestartPolicy",
      "$.Mounts[].Type",
      "$.Mounts[].Name",
      "$.Mounts[].Source",
      "$.Mounts[].Destination",
      ...Object.keys(labels)
        .filter((key) => !/hash|secret|token|password/i.test(key))
        .toSorted()
        .map((key) => `$.Config.Labels["${key}"]`),
    ],
  };
};

const labelGroups = (labels: Record<string, string>): string => {
  const keys = Object.keys(labels).toSorted();
  const group = (prefix: string) => keys.filter((key) => key.startsWith(prefix));
  return [
    `Compose: ${list(group("com.docker.compose.").map(code))}`,
    `Dokploy: ${list(group("dokploy.").map(code))}`,
    `Swarm: ${list(group("com.docker.s").map(code))}`,
    `Traefik: ${list(group("traefik.").map(code))}`,
    `own: ${list(group("alchemy.").map(code))}`,
  ].join("; ");
};

/** Each container of a Compose project by service: state, health and restarts. */
const projectState = async (ref: ComposeRef) => {
  const { exchange, containers } = await listContainers(ref.appName, ref.type);
  const details: Array<Inspected & { service: string }> = [];
  for (const container of containers) {
    const inspected = await inspectContainer(container.id);
    // A container removed between the list and the inspect is left out.
    if (inspected.exchange.status !== 200 || inspected.status === undefined) continue;
    details.push({
      ...inspected,
      service:
        inspected.labels["com.docker.compose.service"] ??
        inspected.labels["com.docker.swarm.service.name"] ??
        container.name,
    });
  }
  return { exchange, containers, details };
};
const describeProject = (state: Awaited<ReturnType<typeof projectState>>): string =>
  state.details.length === 0
    ? "no containers"
    : state.details
        .map(
          (item) =>
            `${item.service}: ${item.status ?? "unknown"}${item.health === undefined ? "" : ` (${item.health})`}${typeof item.restarts === "number" && item.restarts > 0 ? `, ${item.restarts} restart(s)` : ""}`,
        )
        .join(", ");

const waitProject = (
  ref: ComposeRef,
  done: (state: Awaited<ReturnType<typeof projectState>>) => boolean,
  since: number,
  timeoutMs = 60_000,
) =>
  pollUntil({
    read: () => projectState(ref),
    done,
    describe: describeProject,
    since,
    timeoutMs,
    intervalMs: 1_000,
  });

const allRunning = (count: number) => (state: Awaited<ReturnType<typeof projectState>>) =>
  state.details.length === count &&
  state.details.every(
    (item) => item.status === "running" && (item.health === undefined || item.health === "healthy"),
  );

const containerOf = (state: Awaited<ReturnType<typeof projectState>>, service: string) =>
  state.details.find((item) => item.service === service && item.status === "running");

/** Read a file inside a container: its text, or why it could not be read. */
const readFile = async (containerId: string, path: string): Promise<string> => {
  const exchange = await call("GET", "docker.readContainerFile", { containerId, path });
  if (exchange.status !== 200) return `missing (${answer(exchange)})`;
  const content = field(exchange.body, "content");
  return typeof content === "string"
    ? `present (${code(Buffer.from(content, "base64").toString("utf8").trim())})`
    : `unreadable (${answer(exchange)})`;
};

const writeFile = async (containerId: string, path: string, content: string): Promise<Exchange> =>
  call("POST", "docker.writeContainerFile", { containerId, path, content });

const listFiles = async (containerId: string, path: string): Promise<ReadonlyArray<string>> => {
  const exchange = await call("GET", "docker.listContainerFiles", { containerId, path });
  if (exchange.status !== 200) return [];
  return asArray(exchange.body).map(
    (item) => `${String(field(item, "name"))}${field(item, "isDirectory") === true ? "/" : ""}`,
  );
};

const volumeNames = async (): Promise<ReadonlyArray<string>> =>
  asArray(ok(await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
    String(field(volume, "Name")),
  );

/** Remove volumes whose name starts with one of the prefixes, once nothing uses them. */
const removeVolumes = async (
  prefixes: ReadonlyArray<string>,
  timeoutMs = 90_000,
): Promise<ReadonlyArray<string>> => {
  const wanted = (name: string) => prefixes.some((prefix) => name.startsWith(prefix));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = (await volumeNames()).filter(wanted);
    if (left.length === 0 || Date.now() > deadline) return left;
    for (const volumeName of left) {
      await call("POST", "dockerVolume.removeVolume", { volumeName });
    }
    await sleep(2_000);
  }
};

// ---------------------------------------------------------------------------
// Compose files.

const webFile = (input: {
  readonly name: string;
  readonly marker?: string;
  readonly fileCanary?: string;
  readonly image?: string;
  readonly box?: boolean;
}): string =>
  [
    "services:",
    "  web:",
    `    image: ${input.image ?? WHOAMI}`,
    "    environment:",
    `      WHOAMI_NAME: ${input.name}`,
    "      ALCHEMY_TEST_SECRET: ${ALCHEMY_TEST_SECRET:-unset}",
    ...(input.fileCanary === undefined ? [] : [`      ALCHEMY_TEST_INLINE: ${input.fileCanary}`]),
    ...(input.marker === undefined
      ? []
      : ["    labels:", `      alchemy.test.owner: ${input.marker}`]),
    ...(input.box === true
      ? [
          "  box:",
          `    image: ${BOX}`,
          `    command: ${SLEEP}`,
          "    healthcheck:",
          '      test: ["CMD", "true"]',
          "      interval: 2s",
          "      timeout: 2s",
          "      retries: 2",
          "    volumes:",
          "      - data:/vol",
          "      - ./data:/data",
          "volumes:",
          "  data: {}",
        ]
      : []),
    "",
  ].join("\n");

const boxFile = (input: {
  readonly stack?: boolean;
  readonly health?: "pass" | "fail";
  readonly command?: string;
  readonly restart?: string;
  readonly volumes?: boolean;
  readonly extraVolume?: string;
}): string =>
  [
    "services:",
    "  box:",
    `    image: ${BOX}`,
    `    command: ${input.command ?? SLEEP}`,
    "    environment:",
    "      ALCHEMY_TEST_SECRET: ${ALCHEMY_TEST_SECRET:-unset}",
    ...(input.restart === undefined ? [] : [`    restart: ${input.restart}`]),
    ...(input.health === undefined
      ? []
      : [
          "    healthcheck:",
          `      test: ["CMD", "${input.health === "pass" ? "true" : "false"}"]`,
          "      interval: 1s",
          "      timeout: 1s",
          "      retries: 2",
        ]),
    ...(input.volumes === true || input.extraVolume !== undefined ? ["    volumes:"] : []),
    ...(input.volumes === true
      ? ["      - data:/vol", `      - ${input.stack === true ? ".:/project" : "./data:/data"}`]
      : []),
    ...(input.extraVolume === undefined ? [] : [`      - ${input.extraVolume}`]),
    ...(input.stack === true ? ["    deploy:", "      replicas: 1"] : []),
    ...(input.volumes === true ? ["volumes:", "  data: {}"] : []),
    "",
  ].join("\n");

// ---------------------------------------------------------------------------
// Set-up and clean-up.

const createProject = async (part: Part): Promise<{ projectId: string; environmentId: string }> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${part}`,
      description: "compose probes",
    }),
  );
  return {
    projectId: stringField(project.body, "project", "projectId"),
    environmentId: stringField(project.body, "environment", "environmentId"),
  };
};

const createdNetworks: Array<string> = [];
const createdSchedules: Array<string> = [];

/** Remove everything this run made and every leftover named with the prefix. */
const sweep = async (): Promise<{ projects: number; composes: number; applications: number }> => {
  let projects = 0;
  let composes = 0;
  let applications = 0;
  for (const scheduleId of createdSchedules.splice(0)) {
    await call("POST", "schedule.delete", { scheduleId });
  }
  for (const ref of created.splice(0)) {
    if (
      (await call("POST", "compose.delete", { composeId: ref.id, deleteVolumes: true }, LONG))
        .status === 200
    )
      composes++;
  }
  for (const app of createdApps.splice(0)) {
    if (
      (await call("POST", "application.delete", { applicationId: app.applicationId }, LONG))
        .status === 200
    )
      applications++;
  }
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name !== "string" || !name.startsWith(PREFIX) || typeof projectId !== "string") {
      continue;
    }
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const item of asArray(field(environment, "compose"))) {
        const composeId = field(item, "composeId");
        const appName = field(item, "appName");
        if (typeof appName === "string") appNames.push(appName);
        if (typeof composeId !== "string") continue;
        await call("POST", "compose.delete", { composeId, deleteVolumes: true }, LONG);
        composes++;
      }
      for (const item of asArray(field(environment, "applications"))) {
        const applicationId = field(item, "applicationId");
        if (typeof applicationId !== "string") continue;
        await call("POST", "application.delete", { applicationId }, LONG);
        applications++;
      }
    }
    await call("POST", "project.remove", { projectId });
    projects++;
  }
  for (const item of asArray(
    (await call("GET", "schedule.list", { id: "dokploy-server", scheduleType: "dokploy-server" }))
      .body,
  )) {
    const name = field(item, "name");
    if (typeof name === "string" && name.startsWith(PREFIX)) {
      await call("POST", "schedule.delete", { scheduleId: field(item, "scheduleId") });
    }
  }
  for (const item of asArray((await call("GET", "network.all")).body)) {
    const name = field(item, "name");
    if (typeof name === "string" && name.startsWith(PREFIX)) {
      await call("POST", "network.remove", { networkId: field(item, "networkId") });
    }
  }
  createdNetworks.splice(0);
  return { projects, composes, applications };
};

/** What this run may have left on the server, by kind. */
const leftovers = async (): Promise<{
  projects: number;
  tags: number;
  ownProjects: number;
  containers: ReadonlyArray<string>;
  volumes: ReadonlyArray<string>;
  networks: ReadonlyArray<string>;
  schedules: number;
}> => {
  const projects = await call("GET", "project.all");
  fixture(withBody(projects, asArray(projects.body)), ["$[].name"], "after-cleanup");
  const tags = await call("GET", "tag.all");
  fixture(tags, ["$[].name"], "after-cleanup");
  const containers: Array<string> = [];
  for (const appName of new Set(appNames)) {
    for (const appType of ["docker-compose", "stack"] as const) {
      const { containers: found } = await listContainers(appName, appType);
      containers.push(...found.map((item) => item.name));
    }
  }
  const volumes = await removeVolumes([PREFIX], 60_000);
  const networks = asArray((await call("GET", "network.all")).body)
    .map((item) => String(field(item, "name")))
    .filter((name) => name.startsWith(PREFIX));
  const schedules = asArray(
    (await call("GET", "schedule.list", { id: "dokploy-server", scheduleType: "dokploy-server" }))
      .body,
  ).filter((item) => String(field(item, "name")).startsWith(PREFIX)).length;
  return {
    projects: asArray(projects.body).length,
    tags: asArray(tags.body).length,
    ownProjects: asArray(projects.body).filter((item) =>
      String(field(item, "name")).startsWith(PREFIX),
    ).length,
    containers: [...new Set(containers)],
    volumes,
    networks,
    schedules,
  };
};

// ---------------------------------------------------------------------------
// Part: create, deploy, what runs, updates, domains, ownership and secrets.

const deployPart = async (environmentId: string, projectId: string): Promise<void> => {
  const CREATE = "Create and defaults";
  const RUN = "Deploys, rows and what runs";
  const DOMAINS = "Domains";
  const SECRETS = "Secrets in answers";

  // Q1: what is required, the defaults, and the file at create.
  const missing = await call("POST", "compose.create", { environmentId });
  const missingFixture = fixture(missing, ERROR_KEEP, "missing-fields");
  const bare = ok(
    await call("POST", "compose.create", { environmentId, name: `${PREFIX}defaults` }),
  );
  const bareFixture = fixture(bare, COMPOSE_KEEP, "defaults");
  const bareRef = track(bare.body, "docker-compose");
  const bareDeploy = await deploy(bareRef, "defaults", 60_000);
  const bareLog =
    bareDeploy.row === undefined
      ? { lines: [], total: 0 }
      : await readLog(String(field(bareDeploy.row, "deploymentId")), ERROR_LINES);
  const bareDelete = await deleteCompose(bareRef, false);
  const bareDeleteFixture = fixture(
    bareDelete,
    ["$.composeId", "$.appName", ...ERROR_KEEP],
    "defaults",
  );
  note(
    CREATE,
    "A deploy of the defaults",
    `With no \`sourceType\` the service is a GitHub source with no repository. \`compose.deploy\` answered ${answer(bareDeploy.exchange)} (${fx(bareDeploy.fixture)}); its row went ${statusText(bareDeploy)} (${bareDeploy.fixtures.map(fx).join(", ")}); log: ${list(bareLog.lines.map(code))}. \`compose.delete\` of a service that never ran answered ${answer(bareDelete)} (${fx(bareDeleteFixture)}).`,
  );

  const envCanary = canary("env");
  const fileCanary = canary("file");
  const marker = `${PREFIX}owner-${suffix()}`;
  const fileA = webFile({ name: "alchemy-test-a", marker, fileCanary, box: true });
  const { ref, exchange: createdExchange } = await createCompose(
    environmentId,
    "main",
    "docker-compose",
    fileA,
    {
      description: marker,
    },
  );
  const createdFixture = fixture(createdExchange, COMPOSE_KEEP, "raw");
  const one = ok(await call("GET", "compose.one", { composeId: ref.id }));
  const oneFixture = fixture(one, COMPOSE_KEEP, "after-create");
  const fileKept = field(one.body, "composeFile") === fileA;
  const saved = await call("POST", "compose.saveEnvironment", {
    composeId: ref.id,
    env: `ALCHEMY_TEST_SECRET=${envCanary}`,
  });
  const savedFixture = fixture(saved, ["$", ...ERROR_KEEP]);
  const b = bare.body;
  rows.push({
    id: "Q1",
    claim:
      "`compose.create` needs only `environmentId` and `name`, returns the whole row with an `appName` built from the one sent plus a random suffix, and accepts `composeFile` at create.",
    verdict:
      missing.status === 400 && ref.appName.startsWith(`${PREFIX}main-`) && fileKept
        ? "confirmed"
        : fileKept
          ? "partly"
          : "refuted",
    evidence: `With only \`environmentId\`: ${answer(missing)}, failing ${failedFields(missing)} (${fx(missingFixture)}). With \`environmentId\` and \`name\`: ${answer(bare)}, the whole row, keys ${keysOf(b)} (${fx(bareFixture)}); defaults \`composeType\` ${code(field(b, "composeType"))}, \`sourceType\` ${code(field(b, "sourceType"))}, \`composeStatus\` ${code(field(b, "composeStatus"))}, \`composePath\` ${code(field(b, "composePath"))}, \`createEnvFile\` ${code(field(b, "createEnvFile"))}, \`composeFile\` ${code(field(b, "composeFile"))}, and \`appName\` ${code(field(b, "appName"))} when none is sent. With \`appName\` ${code(`${PREFIX}main`)} the row got ${code(ref.appName)}. \`composeFile\`, \`description\`, \`sourceType\` \`raw\` and \`composeType\` sent at create came back from \`compose.one\` as sent: file ${fileKept}, description ${field(one.body, "description") === marker} (${fx(createdFixture)}, ${fx(oneFixture)}). \`compose.saveEnvironment\` answered ${answer(saved)} (${fx(savedFixture)}).`,
  });

  // Q2: the deploy, its row and the queue.
  const first = await deploy(ref, "first");
  const firstRunning = await waitProject(ref, allRunning(2), first.sent, 90_000);
  const firstFinal = field(first.row, "finishedAt");
  timingNote(RUN, "First deploy", first, firstRunning.ms);
  const running = firstRunning.last;
  const web = containerOf(running, "web");
  const box = containerOf(running, "box");
  if (web === undefined || box === undefined)
    throw new Error("the first deploy left no running web and box containers.");

  // A relative bind under the project's code directory, before any other deploy.
  const bindPath = `${COMPOSE_PATH}/${ref.appName}/code/data`;
  const wroteBind = await writeFile(box.id, "/data/alchemy-test.txt", "alchemy-test-bind");
  await writeFile(box.id, "/vol/alchemy-test.txt", "alchemy-test-volume");
  const bindBefore = await readFile(box.id, "/data/alchemy-test.txt");
  const fetched = await call("GET", "compose.loadServices", { composeId: ref.id, type: "fetch" });
  const fetchedFixture = fixture(fetched, ["$", ...ERROR_KEEP], "fetch");
  const bindAfterFetch = await readFile(box.id, "/data/alchemy-test.txt");
  const volumeAfterFetch = await readFile(box.id, "/vol/alchemy-test.txt");
  const rewroteBind = await writeFile(
    box.id,
    "/data/alchemy-test-again.txt",
    "alchemy-test-bind-again",
  );
  const bindRewritten = await readFile(box.id, "/data/alchemy-test-again.txt");
  const bindListed = await listFiles(box.id, "/data");

  // Back to back, then a redeploy.
  const pairA = await sendDeploy(ref, "back-to-back-a");
  const pairB = await sendDeploy(ref, "back-to-back-b");
  const queued = await readQueue(ref.id);
  const queuedFixture = fixture(queued.exchange, QUEUE_KEEP, "back-to-back");
  const pair = await follow([pairA, pairB]);
  const redeploy = (await follow([await sendDeploy(ref, "redeploy", "compose.redeploy")]))[0]!;
  const allRows = await readRows(ref.id);
  const allRowsFixture = fixture(allRows.exchange, ROW_KEEP, "after-deploys");
  const wrongList = await call("GET", "deployment.all", { applicationId: ref.id });
  const wrongListFixture = fixture(wrongList, ERROR_KEEP, "compose-id");
  const titled = [first, ...pair, redeploy].every(
    (item) => item.titles[0] === item.title && item.descriptions[0] === item.description,
  );
  rows.push({
    id: "Q2",
    claim:
      "`compose.deploy` queues a job and answers at once; the job makes a deployment row with the `title` and `description` sent, `running` then `done`, so the nonce-title correlation in `Deploy.ts` can attribute a Compose deploy once it reads `composeId` jobs and `deployment.allByCompose` rows.",
    verdict:
      titled && first.status === "done" && first.answerMs < 5_000
        ? "confirmed"
        : titled
          ? "partly"
          : "refuted",
    evidence: `\`compose.deploy\` answered ${answer(first.exchange)} after ${seconds(first.answerMs)}, body ${code(first.exchange.body)} (${fx(first.fixture)}): unlike \`application.deploy\` it is not empty, and it holds no deployment id. One new row appeared in \`deployment.allByCompose\` ${seconds(first.firstSeenMs)} after the request, with title and description as sent: ${titled}; it went ${statusText(first)} and was final after ${seconds(first.finalMs)} (${first.fixtures.map(fx).join(", ")}). The queue job's \`data\` has keys ${[first, ...pair].find((item) => item.jobKeys !== "none")?.jobKeys ?? "none"}, with \`composeId\` where an application job has \`applicationId\`, and \`titleLog\` holding the title. Two deploys sent back to back: \`deployment.queueList\` then showed ${list(queued.jobs.map((job) => `${code(field(job, "data", "titleLog"))}: ${code(field(job, "state"))}`))} (${fx(queuedFixture)}); their rows went ${statusText(pair[0]!)} and ${statusText(pair[1]!)}, the second first listed ${seconds(pair[1]!.firstSeenMs)} after it was sent. \`compose.redeploy\` with a title answered ${answer(redeploy.exchange)} (${fx(redeploy.fixture)}) and its row kept the title: ${redeploy.titles[0] === redeploy.title} (${redeploy.fixtures.map(fx).join(", ")}). \`deployment.all\` with the \`composeId\` as \`applicationId\` answered ${answer(wrongList)} (${fx(wrongListFixture)}); \`deployment.allByCompose\` listed ${allRows.rows.length} row(s) (${fx(allRowsFixture)}). First row: server time from \`startedAt\` to \`finishedAt\` ${typeof firstFinal === "string" ? seconds(Date.parse(firstFinal) - Date.parse(String(field(first.row, "startedAt")))) : "unknown"}.`,
  });

  // Q3: what runs and how to find it.
  const listed = running.exchange;
  const listedFixture = fixture(listed, CONTAINER_LIST_KEEP, "docker-compose");
  const webFixture = fixture(web.exchange, web.keep, "web");
  const boxFixture = fixture(box.exchange, box.keep, "box");
  const byName = await call("GET", "docker.getContainersByAppNameMatch", { appName: ref.appName });
  const byNameFixture = fixture(byName, CONTAINER_LIST_KEEP, "no-app-type");
  const swarm = await call("GET", "docker.getServiceContainersByAppName", { appName: ref.appName });
  const swarmFixture = fixture(swarm, ["$"], "docker-compose");
  const byLabel = await call("GET", "docker.getContainersByAppLabel", {
    appName: ref.appName,
    type: "standalone",
  });
  const byLabelFixture = fixture(byLabel, CONTAINER_LIST_KEEP, "standalone");
  const cached = await call("GET", "compose.loadServices", { composeId: ref.id, type: "cache" });
  const cachedFixture = fixture(cached, ["$", ...ERROR_KEEP], "cache");
  const mountsOf = await call("GET", "compose.loadMountsByService", {
    composeId: ref.id,
    serviceName: "box",
  });
  const mountsFixture = fixture(mountsOf, [
    "$[].Type",
    "$[].Name",
    "$[].Destination",
    ...ERROR_KEEP,
  ]);
  const expectedName = `${ref.appName}-web-1`;
  rows.push({
    id: "Q3",
    claim:
      "A `docker-compose` deploy runs plain containers named `<appName>-<service>-1`, labelled `com.docker.compose.project=<appName>` and with Dokploy's `dokploy.*` labels; `docker.getContainersByAppNameMatch` with `appType: docker-compose` lists them and `compose.loadServices` names the services.",
    verdict:
      web.name === expectedName &&
      web.labels["com.docker.compose.project"] === ref.appName &&
      web.labels["dokploy.application.id"] === ref.id
        ? "confirmed"
        : "partly",
    evidence: `\`docker.getContainersByAppNameMatch\` with \`appType\` \`docker-compose\` listed ${list(running.containers.map((item) => `${code(item.name)} (${item.state}, ${code(item.status)})`))} (${fx(listedFixture)}); it runs \`docker ps -a\` filtered by \`com.docker.compose.project\`. The web container's labels: ${labelGroups(web.labels)}; \`dokploy.application.id\` is the \`composeId\` (${ref.id === web.labels["dokploy.application.id"]}) and \`dokploy.service\` the service name ${code(web.labels["dokploy.service"])} (${fx(webFixture)}, ${fx(boxFixture)}). Networks: web ${list(web.networks.map(code))}, box ${list(box.networks.map(code))}. Without \`appType\` it greps \`docker ps -a\` by name and listed ${asArray(byName.body).length} (${fx(byNameFixture)}); \`docker.getContainersByAppLabel\` \`standalone\` listed ${asArray(byLabel.body).length} (${fx(byLabelFixture)}). \`docker.getServiceContainersByAppName\` answered ${answer(swarm)}: no Swarm service (${fx(swarmFixture)}). \`compose.loadServices\` \`cache\` answered ${code(cached.body)} (${fx(cachedFixture)}); \`compose.loadMountsByService\` for \`box\` answered ${answer(mountsOf)}, the named volumes only: ${list(asArray(mountsOf.body).map((item) => code(field(item, "Name"))))} (${fx(mountsFixture)}). Telling a healthy stack from a failed one is in the failing-deploy part.`,
  });
  note(
    RUN,
    "Health signals",
    `Right after the first row was final, the containers were ${firstRunning.seen[0] ?? "unknown"}; ${seconds(firstRunning.ms)} after the deploy was sent they were ${describeProject(running)}. \`docker.getConfig\` with a container id returns \`docker inspect\` of the container: \`State.Status\`, \`State.Health.Status\` when the service has a healthcheck, \`RestartCount\` and \`State.ExitCode\` (${fx(boxFixture)}).`,
  );

  // Q6 starts: a domain before any deploy.
  const host = newHost("web");
  const domainCreated = ok(
    await call("POST", "domain.create", {
      host,
      path: "/",
      port: 80,
      https: false,
      certificateType: "none",
      composeId: ref.id,
      serviceName: "web",
      domainType: "compose",
    }),
  );
  const domainFixture = fixture(domainCreated, DOMAIN_KEEP, "compose");
  const domainId = stringField(domainCreated.body, "domainId");
  const servedBeforeDeploy = await watchHttp(host, 5_000);
  const withDomain = ok(await call("GET", "compose.one", { composeId: ref.id }));
  const withDomainFixture = fixture(withDomain, COMPOSE_KEEP, "with-domain");
  const converted = ok(await call("GET", "compose.getConvertedCompose", { composeId: ref.id }));
  const convertedFixture = fixture(converted, ["$"]);
  const convertedText = typeof converted.body === "string" ? converted.body : "";
  const byCompose = ok(await call("GET", "domain.byComposeId", { composeId: ref.id }));
  const byComposeFixture = fixture(byCompose, ["$[].domainId", "$[].host", "$[].serviceName"]);
  const webBeforeDeploy = await inspectContainer(web.id);

  const second = await deploy(ref, "domain");
  const served = await waitHttp(host, (item) => item.name === "alchemy-test-a", second.sent);
  const afterDomain = await waitProject(ref, allRunning(2), second.sent);
  const webAfter = containerOf(afterDomain.last, "web");
  const boxAfter = containerOf(afterDomain.last, "box");
  const webAfterFixture =
    webAfter === undefined ? "none" : fixture(webAfter.exchange, webAfter.keep, "web-with-domain");
  const bindAfterDeploy =
    boxAfter === undefined ? "no box" : await readFile(boxAfter.id, "/data/alchemy-test.txt");
  const volumeAfterDeploy =
    boxAfter === undefined ? "no box" : await readFile(boxAfter.id, "/vol/alchemy-test.txt");
  note(
    RUN,
    "A relative bind mount under the code directory",
    `The box service mounts \`./data\`, which Docker resolves to ${code(bindPath)}: Dokploy writes a raw Compose file to \`${COMPOSE_PATH}/<appName>/code/docker-compose.yml\` and runs \`docker compose\` there. Right after the first deploy, a file written into \`/data\` through \`docker.writeContainerFile\` (${answer(wroteBind)}) read back ${bindBefore}. \`compose.loadServices\` with \`type\` \`fetch\` answered ${code(fetched.body)} (${fx(fetchedFixture)}); the file in \`/data\` then read ${bindAfterFetch}, while a file in the named volume read ${volumeAfterFetch}. Another file written into \`/data\` after that (${answer(rewroteBind)}) read ${bindRewritten}, and \`/data\` listed ${list(bindListed.map(code))}. After four more deploys, in the same box container (kept: ${boxAfter?.id === box.id}), the first file read ${bindAfterDeploy} and the volume's file ${volumeAfterDeploy}. From source: every deploy of a raw source, and \`loadServices\` with \`fetch\`, start with \`rm -rf <appName>/code\` before writing the file again, so whatever a relative bind keeps under \`code/\` is deleted then, and a container that is not recreated keeps a mount of the deleted directory; \`writeContainerFile\` runs \`docker cp\`, which can report success while writing to the host path the container no longer sees.`,
  );

  // Q5: an update without a deploy, then the deploy.
  const fileB = webFile({ name: "alchemy-test-b", marker, fileCanary, box: true });
  const updated = await call("POST", "compose.update", { composeId: ref.id, composeFile: fileB });
  const updatedFixture = fixture(updated, [
    "$.composeId",
    "$.description",
    "$.composeFile",
    ...ERROR_KEEP,
  ]);
  const afterUpdate = ok(await call("GET", "compose.one", { composeId: ref.id }));
  const afterUpdateFixture = fixture(afterUpdate, COMPOSE_KEEP, "after-update");
  const servedAfterUpdate = await watchHttp(host, 6_000);
  const stateAfterUpdate = await projectState(ref);
  const webAfterUpdate = containerOf(stateAfterUpdate, "web");
  const third = await deploy(ref, "update");
  const servedB = await waitHttp(host, (item) => item.name === "alchemy-test-b", third.sent);
  const afterThird = await waitProject(ref, allRunning(2), third.sent);
  const webThird = containerOf(afterThird.last, "web");
  const boxThird = containerOf(afterThird.last, "box");
  rows.push({
    id: "Q5",
    claim:
      "An update of `composeFile` changes nothing at runtime; the next deploy applies it and recreates only the services whose config changed.",
    verdict:
      servedAfterUpdate.every((item) => item === "200 alchemy-test-a") &&
      webAfterUpdate?.id === webAfter?.id &&
      servedB.ms !== undefined &&
      webThird?.id !== webAfter?.id &&
      boxThird?.id === boxAfter?.id
        ? "confirmed"
        : servedB.ms !== undefined
          ? "partly"
          : "refuted",
    evidence: `\`compose.update\` with a new \`composeFile\` answered ${answer(updated)}, the updated row (${fx(updatedFixture)}). Over the next 6 s Traefik answered ${list(servedAfterUpdate.map(code))}, and the web container kept its id: ${webAfterUpdate?.id === webAfter?.id} (${fx(afterUpdateFixture)}). The deploy that followed went ${statusText(third)} (${third.fixtures.map(fx).join(", ")}); Traefik answered ${list(servedB.seen.map(code))}, the new name ${seconds(servedB.ms)} after the deploy was sent. Web got a new container: ${webThird?.id !== webAfter?.id}; box, whose config did not change, kept its container: ${boxThird?.id === boxAfter?.id}. From source: the deploy runs \`docker compose -p <appName> -f docker-compose.yml up -d --build --remove-orphans\`, so Compose decides per service from its config hash.`,
  });

  // Q6 continues: a host change and a delete, then the deploy.
  const domainUpdated = await call("POST", "domain.update", {
    domainId,
    host: newHost("web-moved"),
    path: "/",
    port: 80,
    https: false,
    certificateType: "none",
    serviceName: "web",
    domainType: "compose",
  });
  const domainUpdatedFixture = fixture(domainUpdated, [...DOMAIN_KEEP, ...ERROR_KEEP], "compose");
  const movedHost = String(field(domainUpdated.body, "host"));
  const oldAfterUpdate = await watchHttp(host, 4_000);
  const newAfterUpdate = await watchHttp(movedHost, 2_000);
  const domainDeleted = await call("POST", "domain.delete", { domainId });
  const domainDeletedFixture = fixture(domainDeleted, [...DOMAIN_KEEP, ...ERROR_KEEP], "compose");
  const oldAfterDelete = await watchHttp(host, 4_000);
  const fourth = await deploy(ref, "domain-deleted");
  const goneAfterDeploy = await waitHttp(host, (item) => item.status === 404, fourth.sent, 30_000);
  const movedAfterDeploy = await httpGet(movedHost);
  const routerLabels = Object.keys(webAfter?.labels ?? {}).filter((key) =>
    key.startsWith("traefik."),
  );
  rows.push({
    id: "Q6",
    claim:
      "A Compose domain is a set of Traefik labels written into the Compose file at deploy: `domain.create`, `domain.update` and `domain.delete` change nothing served until the next deploy.",
    verdict:
      servedBeforeDeploy.every((item) => item === "404") &&
      served.ms !== undefined &&
      oldAfterUpdate.every((item) => item === "200 alchemy-test-b") &&
      oldAfterDelete.every((item) => item === "200 alchemy-test-b") &&
      goneAfterDeploy.ms !== undefined
        ? "confirmed"
        : "partly",
    evidence: `\`domain.create\` with \`composeId\`, \`serviceName\` \`web\` and \`domainType\` \`compose\` answered ${answer(domainCreated)}, the row (${fx(domainFixture)}); \`compose.one\` then lists it under \`domains\` (${fx(withDomainFixture)}) and \`domain.byComposeId\` returns it (${fx(byComposeFixture)}). Over the next 5 s Traefik answered ${list(servedBeforeDeploy.map(code))}, and the running web container had Traefik labels: ${list(
      Object.keys(webBeforeDeploy.labels)
        .filter((key) => key.startsWith("traefik."))
        .map(code),
    )}. \`compose.getConvertedCompose\` answered the file Dokploy would write, a YAML string (${fx(convertedFixture)}): it has \`traefik.http.routers.\` labels on web: ${convertedText.includes("traefik.http.routers.")}, \`dokploy-network\` added to web and declared external: ${convertedText.includes("dokploy-network")}, \`dokploy.*\` labels on each service: ${convertedText.includes("dokploy.application.id")}. After the next deploy (row ${statusText(second)}) Traefik answered ${list(served.seen.map(code))}, the name first ${seconds(served.ms)} after the deploy was sent; the web container's labels then include ${list(routerLabels.map(code))} (${fx(webAfterFixture)}). \`domain.update\` to a new host answered ${answer(domainUpdated)} with \`requiresRedeploy\` ${code(field(domainUpdated.body, "requiresRedeploy"))} (${fx(domainUpdatedFixture)}); over 4 s the old host answered ${list(oldAfterUpdate.map(code))} and the new one ${list(newAfterUpdate.map(code))}. \`domain.delete\` answered ${answer(domainDeleted)} (${fx(domainDeletedFixture)}); over 4 s the old host still answered ${list(oldAfterDelete.map(code))}. Only the deploy after it (${statusText(fourth)}) took the route away: the old host answered ${list(goneAfterDeploy.seen.map(code))} and the moved host ${describeHttp(movedAfterDeploy)}.`,
  });
  note(
    DOMAINS,
    "What the router labels look like",
    `Dokploy names the router \`<appName>-<uniqueConfigKey>-web\` and adds \`traefik.enable=true\` and \`traefik.docker.network=dokploy-network\`. The labels are part of the service's config, so a domain change recreates the service's container at the next deploy: web got a new container with the domain deploy (${webAfter?.id !== web.id}).`,
  );

  // Q7: ownership.
  const labelKept = webThird?.labels["alchemy.test.owner"] === marker;
  const descriptionKept = field(afterUpdate.body, "description") === marker;
  const cleared = await call("POST", "compose.update", { composeId: ref.id, description: "" });
  const afterClear = ok(await call("GET", "compose.one", { composeId: ref.id }));
  const afterClearFixture = fixture(afterClear, ["$.composeId", "$.description"], "after-clear");
  await call("POST", "compose.update", { composeId: ref.id, description: marker });
  rows.push({
    id: "Q7",
    claim:
      "A Compose row can carry an ownership marker that round-trips: `description` comes back as sent and an update that omits it keeps it; the row has no labels column, and labels written in the Compose file reach the containers next to Dokploy's.",
    verdict:
      descriptionKept && labelKept
        ? "confirmed"
        : descriptionKept || labelKept
          ? "partly"
          : "refuted",
    evidence: `\`description\` sent at create came back from \`compose.one\` as sent (${fx(oneFixture)}). The \`compose.update\` that sent only \`composeFile\` left it as it was: ${descriptionKept} (${fx(afterUpdateFixture)}). An update with \`description\` \`""\` answered ${answer(cleared)} and the row then had ${code(field(afterClear.body, "description"))} (${fx(afterClearFixture)}). The row has no \`labels\` field (${fx(oneFixture)}). The label \`alchemy.test.owner\` written in the Compose file was on the web container after each deploy: ${labelKept}, next to ${list(
      Object.keys(webThird?.labels ?? {})
        .filter((key) => key.startsWith("dokploy."))
        .map(code),
    )}. From source: \`updateCompose\` writes only the fields sent, and drops \`appName\`.`,
  });

  // Q9: reads that return the env or the file.
  const reads: Array<string> = [];
  for (const [operation, input] of [
    ["compose.one", { composeId: ref.id }],
    ["compose.getConvertedCompose", { composeId: ref.id }],
    ["compose.loadServices", { composeId: ref.id, type: "cache" }],
    ["project.one", { projectId }],
    ["project.all", {}],
    ["environment.one", { environmentId }],
    ["deployment.allByCompose", { composeId: ref.id }],
    ["deployment.queueList", {}],
    ["domain.byComposeId", { composeId: ref.id }],
    ["compose.search", { q: PREFIX }],
  ] as const) {
    const exchange = await call("GET", operation, input);
    reads.push(`\`${operation}\` ${exchange.status}`);
  }
  const webEnv = containerOf(await projectState(ref), "web");
  const removed = await deleteCompose(ref, true);
  const removedFixture = fixture(
    removed,
    ["$.composeId", "$.appName", "$.env", ...ERROR_KEEP],
    "main",
  );
  const afterRemove = await call("GET", "compose.one", { composeId: ref.id });
  const afterRemoveFixture = fixture(afterRemove, ERROR_KEEP, "after-delete");
  const missingCases: Array<string> = [];
  for (const [method, operation, input] of [
    ["GET", "compose.one", { composeId: MISSING_ID }],
    ["POST", "compose.update", { composeId: MISSING_ID, description: "x" }],
    ["POST", "compose.deploy", { composeId: MISSING_ID }],
    ["POST", "compose.delete", { composeId: MISSING_ID }],
    ["GET", "deployment.allByCompose", { composeId: MISSING_ID }],
  ] as const) {
    const exchange = await call(method, operation, input);
    missingCases.push(
      `\`${operation}\` ${answer(exchange)} (${fx(fixture(exchange, ERROR_KEEP, "not-found"))})`,
    );
  }
  note(CREATE, "Ids that name nothing", missingCases.join("; "));
  const envAnswers = [...(plainAnswers.get("env") ?? [])].toSorted();
  const fileAnswers = [...(plainAnswers.get("file") ?? [])].toSorted();
  rows.push({
    id: "Q9",
    claim: "Compose reads return the service's `env` and its Compose file in plain text.",
    verdict:
      envAnswers.includes("`compose.one`") && fileAnswers.includes("`compose.one`")
        ? "confirmed"
        : "partly",
    evidence: `A made-up secret was saved as the service's \`env\` with \`compose.saveEnvironment\`, and another written inline in the Compose file. These answered with the \`env\` secret in plain text: ${list(envAnswers)}. These answered with the inline one: ${list(fileAnswers)}. Reads sent: ${reads.join(", ")}. The web container's env holds the \`env\` value after interpolation: ${webEnv === undefined ? "unknown" : String(holds(webEnv.exchange.body, envCanary))} (\`docker.getConfig\`). \`compose.delete\` answered ${answer(removed)} with the deleted row, \`env\` included: ${holds(removed.body, envCanary)} (${fx(removedFixture)}); \`compose.one\` then answered ${answer(afterRemove)} (${fx(afterRemoveFixture)}). From source: \`env\` is an encrypted column, decrypted on every read.`,
  });
  note(
    SECRETS,
    "Who sees the secrets",
    `From source: every read above is open to any member who may read the service. The values in fixtures are replaced with \`canary-<redacted>\`.`,
  );
};

const timingNote = (
  section: string,
  label: string,
  item: Followed,
  runningMs: number | undefined,
): void => {
  const started = Date.parse(String(field(item.row, "startedAt")));
  const finished = Date.parse(String(field(item.row, "finishedAt")));
  note(
    section,
    `Timing: ${label}`,
    `Answer after ${seconds(item.answerMs)}; row first listed after ${seconds(item.firstSeenMs)} with status ${code(item.statuses[0])}, final (${code(item.status)}) after ${seconds(item.finalMs)}; server time from \`startedAt\` to \`finishedAt\` ${Number.isNaN(finished - started) ? "unknown" : seconds(finished - started)}; every container running and healthy after ${seconds(runningMs)}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: failing deploys and failing services.

const failuresPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Failing deploys and failing services";
  const { ref } = await createCompose(
    environmentId,
    "fail",
    "docker-compose",
    webFile({ name: "alchemy-test-before" }),
  );
  const host = newHost("fail");
  ok(
    await call("POST", "domain.create", {
      host,
      path: "/",
      port: 80,
      https: false,
      certificateType: "none",
      composeId: ref.id,
      serviceName: "web",
      domainType: "compose",
    }),
  );
  const good = await deploy(ref, "good");
  const goodServed = await waitHttp(host, (item) => item.name === "alchemy-test-before", good.sent);
  const before = await projectState(ref);

  ok(
    await call("POST", "compose.update", {
      composeId: ref.id,
      composeFile: webFile({ name: "alchemy-test-after", image: MISSING_IMAGE }),
    }),
  );
  const missingTag = await deploy(ref, "missing-image");
  const missingLog = await readLog(String(field(missingTag.row, "deploymentId")), ERROR_LINES);
  const servedAfterMissing = await watchHttp(host, 4_000);
  const afterMissing = await projectState(ref);
  const afterMissingFixture = fixture(
    afterMissing.exchange,
    CONTAINER_LIST_KEEP,
    "after-missing-image",
  );
  const statusAfterMissing = field(
    ok(await call("GET", "compose.one", { composeId: ref.id })).body,
    "composeStatus",
  );

  const invalid = "services:\n  web: [alchemy-test\n";
  const invalidUpdate = await call("POST", "compose.update", {
    composeId: ref.id,
    composeFile: invalid,
  });
  const invalidUpdateFixture = fixture(
    invalidUpdate,
    ["$.composeId", "$.composeFile", ...ERROR_KEEP],
    "invalid-yaml",
  );
  const invalidDeploy = await deploy(ref, "invalid-yaml");
  const invalidLog = await readLog(String(field(invalidDeploy.row, "deploymentId")), ERROR_LINES);
  const servedAfterInvalid = await watchHttp(host, 4_000);
  const afterInvalid = await projectState(ref);
  const sameContainers = (state: typeof before) =>
    state.details.map((item) => item.id).join() === before.details.map((item) => item.id).join();
  const converted = await call("GET", "compose.getConvertedCompose", { composeId: ref.id });
  const convertedFixture = fixture(converted, ["$", ...ERROR_KEEP], "invalid-yaml");

  // A fresh service whose image does not exist, one that exits, one that never gets healthy.
  const { ref: fresh } = await createCompose(
    environmentId,
    "fail-fresh",
    "docker-compose",
    webFile({ name: "alchemy-test-fresh", image: MISSING_IMAGE }),
  );
  const { ref: crash } = await createCompose(
    environmentId,
    "crash",
    "docker-compose",
    boxFile({ command: `["sh", "-c", "exit 3"]`, restart: "unless-stopped" }),
  );
  const { ref: unhealthy } = await createCompose(
    environmentId,
    "unhealthy",
    "docker-compose",
    boxFile({ health: "fail" }),
  );
  const sent = [
    await sendDeploy(fresh, "fresh-missing-image"),
    await sendDeploy(crash, "crash"),
    await sendDeploy(unhealthy, "unhealthy"),
  ];
  const [freshDeploy, crashDeploy, unhealthyDeploy] = [
    (await follow([sent[0]!]))[0]!,
    (await follow([sent[1]!]))[0]!,
    (await follow([sent[2]!]))[0]!,
  ];
  const freshState = await projectState(fresh);
  const freshFixture = fixture(freshState.exchange, CONTAINER_LIST_KEEP, "fresh-missing-image");
  const crashWatch = await waitProject(
    crash,
    (state) =>
      state.details.some(
        (item) =>
          typeof item.restarts === "number" && item.restarts >= 3 && item.status !== "running",
      ),
    crashDeploy.sent,
    45_000,
  );
  const crashBox = crashWatch.last.details[0];
  const crashFixture =
    crashBox === undefined ? "none" : fixture(crashBox.exchange, crashBox.keep, "crash");
  const unhealthyWatch = await waitProject(
    unhealthy,
    (state) => state.details.some((item) => item.health === "unhealthy"),
    unhealthyDeploy.sent,
    45_000,
  );
  const unhealthyBox = unhealthyWatch.last.details[0];
  const unhealthyFixture =
    unhealthyBox === undefined
      ? "none"
      : fixture(unhealthyBox.exchange, unhealthyBox.keep, "unhealthy");
  const crashStatus = field(
    ok(await call("GET", "compose.one", { composeId: crash.id })).body,
    "composeStatus",
  );

  rows.push({
    id: "Q4",
    claim:
      "A deploy with an image tag that does not exist, or with invalid YAML, is accepted like any deploy, its row ends `error`, and the containers of the last good deploy keep running.",
    verdict:
      missingTag.status === "error" &&
      invalidDeploy.status === "error" &&
      sameContainers(afterMissing) &&
      sameContainers(afterInvalid) &&
      servedAfterInvalid.every((item) => item === "200 alchemy-test-before")
        ? "confirmed"
        : missingTag.status === "error" || invalidDeploy.status === "error"
          ? "partly"
          : "refuted",
    evidence: `The good deploy went ${statusText(good)} and Traefik answered ${list(goodServed.seen.map(code))}. Then the image became ${code(MISSING_IMAGE)}: \`compose.deploy\` answered ${answer(missingTag.exchange)}, the row went ${statusText(missingTag)} with \`errorMessage\` ${code(field(missingTag.row, "errorMessage"))} (${missingTag.fixtures.map(fx).join(", ")}); \`composeStatus\` ${code(statusAfterMissing)}; log: ${list(missingLog.lines.map(code))}. Traefik answered ${list(servedAfterMissing.map(code))} and the containers were the same: ${sameContainers(afterMissing)} (${fx(afterMissingFixture)}). Invalid YAML: \`compose.update\` accepted it with ${answer(invalidUpdate)} (${fx(invalidUpdateFixture)}), and \`compose.getConvertedCompose\` then answered ${answer(converted)} (${fx(convertedFixture)}); the deploy answered ${answer(invalidDeploy.exchange)} and its row went ${statusText(invalidDeploy)} (${invalidDeploy.fixtures.map(fx).join(", ")}); log: ${list(invalidLog.lines.map(code))}. Traefik answered ${list(servedAfterInvalid.map(code))}, same containers: ${sameContainers(afterInvalid)}. A service that never ran, with the missing image: row ${statusText(freshDeploy)}, containers: ${describeProject(freshState)} (${freshDeploy.fixtures.map(fx).join(", ")}, ${fx(freshFixture)}).`,
  });
  rows.push({
    id: "Q3 (health)",
    claim:
      "The deployment row and `composeStatus` tell a running, healthy stack from one whose containers exit or never get healthy.",
    verdict:
      crashDeploy.status === "done" && unhealthyDeploy.status === "done" ? "refuted" : "partly",
    evidence: `A box that exits with code 3 under \`restart: unless-stopped\`: row ${statusText(crashDeploy)} (${crashDeploy.fixtures.map(fx).join(", ")}), \`composeStatus\` ${code(crashStatus)}; until ${seconds(crashWatch.ms ?? 45_000)} after the deploy was sent the container went ${list(crashWatch.seen.map(code))}, and \`docker.getContainersByAppNameMatch\` then gave \`status\` ${code(crashWatch.last.containers[0]?.status)} (${fx(crashFixture)}; exit code ${code(crashBox?.exitCode)}). A box whose healthcheck always fails: row ${statusText(unhealthyDeploy)} (${unhealthyDeploy.fixtures.map(fx).join(", ")}); the container went ${list(unhealthyWatch.seen.map(code))} (${fx(unhealthyFixture)}). So only the containers tell: \`State.Status\` \`restarting\` or \`exited\` with \`RestartCount\` and \`State.ExitCode\`, and \`State.Health.Status\` \`starting\` then \`unhealthy\`; \`docker.getContainersByAppNameMatch\` gives \`state\` and a \`status\` such as \`Up 5 seconds (unhealthy)\`. From source: the deploy runs \`docker compose up -d\` without \`--wait\`, so it ends once the containers are started.`,
  });
  note(
    SECTION,
    "What `compose.deploy` answers",
    `Every failing deploy above answered ${answer(missingTag.exchange)} with the same body as a good one: the failure shows only as the row's \`status\` \`error\`, \`composeStatus\` \`error\` and the log; \`errorMessage\` on the two rows was ${code(field(missingTag.row, "errorMessage"))} and ${code(field(invalidDeploy.row, "errorMessage"))}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: the stack type, and removal with and without `deleteVolumes`.

const removePart = async (environmentId: string): Promise<void> => {
  const SECTION = "Removal";
  const STACK = "The stack type";
  const { ref: inspector } = await createCompose(
    environmentId,
    "inspector",
    "docker-compose",
    boxFile({ extraVolume: `${COMPOSE_PATH}:/host:ro` }),
  );
  const envCanary = canary("env");
  const subjects: Array<{ ref: ComposeRef; deleteVolumes: boolean; bind: string }> = [];
  for (const [role, type, deleteVolumes] of [
    ["dc-keep", "docker-compose", false],
    ["dc-drop", "docker-compose", true],
    ["stack-keep", "stack", false],
    ["stack-drop", "stack", true],
  ] as const) {
    const stack = type === "stack";
    const { ref } = await createCompose(
      environmentId,
      role,
      type,
      boxFile({ stack, volumes: true }),
    );
    ok(
      await call("POST", "compose.saveEnvironment", {
        composeId: ref.id,
        env: `ALCHEMY_TEST_SECRET=${envCanary}`,
      }),
    );
    subjects.push({ ref, deleteVolumes, bind: stack ? "/project" : "/data" });
  }
  const deploys: Array<Followed> = [];
  for (const ref of [inspector, ...subjects.map((item) => item.ref)]) {
    deploys.push((await follow([await sendDeploy(ref, ref.appName.slice(PREFIX.length, -7))]))[0]!);
  }
  const inspectorState = await waitProject(inspector, allRunning(1), Date.now());
  const inspectorId = inspectorState.last.details[0]?.id;
  if (inspectorId === undefined) throw new Error("the inspector container does not run.");

  // The stack type: what runs and how to find it.
  const stack = subjects[2]!.ref;
  const stackRunning = await waitProject(
    stack,
    (state) => state.details.some((item) => item.status === "running"),
    Date.now(),
    90_000,
  );
  const stackTasks = await call("GET", "docker.getStackContainersByAppName", {
    appName: stack.appName,
  });
  const stackTasksFixture = fixture(stackTasks, CONTAINER_LIST_KEEP, "stack");
  const stackListFixture = fixture(stackRunning.last.exchange, CONTAINER_LIST_KEEP, "stack");
  const serviceTasks = await call("GET", "docker.getServiceContainersByAppName", {
    appName: `${stack.appName}_box`,
  });
  const serviceTasksFixture = fixture(serviceTasks, CONTAINER_LIST_KEEP, "stack-service");
  const service = ok(
    await call("GET", "docker.getConfig", { containerId: `${stack.appName}_box` }),
  );
  const serviceLabels = (field(service.body, "Spec", "Labels") ?? {}) as Record<string, string>;
  const serviceFixture = fixture(
    service,
    [
      "$.ID",
      "$.Spec.Name",
      "$.Spec.Mode",
      "$.Spec.TaskTemplate.ContainerSpec.Image",
      "$.Spec.TaskTemplate.ContainerSpec.Mounts",
      "$.Spec.TaskTemplate.Networks",
      "$.UpdateStatus.State",
      ...Object.keys(serviceLabels)
        .filter((key) => !/hash|secret|token|password/i.test(key))
        .map((key) => `$.Spec.Labels["${key}"]`),
    ],
    "stack-service",
  );
  const task = stackRunning.last.details.find((item) => item.status === "running");
  const taskFixture = task === undefined ? "none" : fixture(task.exchange, task.keep, "stack-task");
  const stackByName = await call("GET", "docker.getConfig", { containerId: stack.appName });
  note(
    STACK,
    "What runs",
    `A \`stack\` deploy (row ${statusText(deploys[3]!)}) runs Swarm services named \`<appName>_<service>\`: \`docker.getConfig\` with ${code(`${stack.appName}_box`)} returned the service (${fx(serviceFixture)}), labels: ${labelGroups(serviceLabels)}, networks ${code(field(service.body, "Spec", "TaskTemplate", "Networks"))}. \`docker.getConfig\` with the bare app name answered ${answer(stackByName)}. \`docker.getStackContainersByAppName\` (\`docker stack ps\`) answered ${answer(stackTasks)}: ${list(asArray(stackTasks.body).map((item) => `${code(field(item, "name"))} ${code(field(item, "state"))} ${code(field(item, "currentState"))}`))} (${fx(stackTasksFixture)}). \`docker.getContainersByAppNameMatch\` with \`appType\` \`stack\` lists running tasks with their container id: ${list(stackRunning.last.containers.map((item) => code(item.name)))} (${fx(stackListFixture)}). \`docker.getServiceContainersByAppName\` with the service name lists its tasks like an application's: ${answer(serviceTasks)} (${fx(serviceTasksFixture)}). The task's container has labels ${labelGroups(task?.labels ?? {})} (${fx(taskFixture)}). Health reads as for an application: the tasks' desired and current state, and the service's \`UpdateStatus\`.`,
  );

  // Files in the named volume and the relative bind, seen from inside and from the host.
  const before: Array<string> = [];
  for (const subject of subjects) {
    const state = await waitProject(
      subject.ref,
      (item) => item.details.some((detail) => detail.status === "running"),
      Date.now(),
      90_000,
    );
    const container = state.last.details.find((item) => item.status === "running");
    if (container === undefined)
      throw new Error(`${subject.ref.appName} has no running container.`);
    await writeFile(container.id, "/vol/alchemy-test.txt", "alchemy-test-volume");
    await writeFile(container.id, `${subject.bind}/alchemy-test.txt`, "alchemy-test-bind");
    const hostCode = await listFiles(
      inspectorId,
      `/host/${subject.ref.appName}/code${subject.ref.type === "stack" ? "" : "/data"}`,
    );
    before.push(
      `${code(subject.ref.appName.slice(0, -7))} (${subject.ref.type}): volume file ${await readFile(container.id, "/vol/alchemy-test.txt")}, bind file ${await readFile(container.id, `${subject.bind}/alchemy-test.txt`)}; on the host \`${COMPOSE_PATH}/<appName>/code${subject.ref.type === "stack" ? "" : "/data"}\` held ${list(hostCode.map(code))}`,
    );
  }
  const volumesBefore = (await volumeNames()).filter((name) =>
    subjects.some((item) => name.startsWith(item.ref.appName)),
  );
  note(
    SECTION,
    "Before the removals",
    `${before.join("; ")}. Named volumes: ${list(volumesBefore.map(code))}. The host side is read through a separate Compose service of this probe that mounts \`${COMPOSE_PATH}\` read-only, with \`docker.listContainerFiles\`.`,
  );

  const outcomes: Array<{
    subject: (typeof subjects)[number];
    text: string;
    containersGone: boolean;
    dirGone: boolean;
    volumeGone: boolean;
    notFound: boolean;
    env: boolean;
  }> = [];
  for (const subject of subjects) {
    const sentAt = Date.now();
    const removed = await deleteCompose(subject.ref, subject.deleteVolumes);
    const ms = Date.now() - sentAt;
    const removedFixture = fixture(
      removed,
      ["$.composeId", "$.appName", "$.composeType", "$.env", "$.composeFile", ...ERROR_KEEP],
      subject.ref.appName.slice(PREFIX.length, -7),
    );
    const gone = await pollUntil({
      read: async () =>
        (await listContainers(subject.ref.appName, subject.ref.type)).containers.length,
      done: (count) => count === 0,
      since: sentAt,
      timeoutMs: 60_000,
      intervalMs: 1_000,
    });
    const stackGone =
      subject.ref.type === "stack"
        ? await pollUntil({
            read: async () =>
              asArray(
                (
                  await call("GET", "docker.getStackContainersByAppName", {
                    appName: subject.ref.appName,
                  })
                ).body,
              ).length,
            done: (count) => count === 0,
            since: sentAt,
            timeoutMs: 60_000,
            intervalMs: 1_000,
          })
        : undefined;
    const one = await call("GET", "compose.one", { composeId: subject.ref.id });
    const oneFixture = fixture(
      one,
      ERROR_KEEP,
      `after-delete-${subject.ref.appName.slice(PREFIX.length, -7)}`,
    );
    const hostDirs = await listFiles(inspectorId, "/host");
    const dirGone = !hostDirs.some((name) => name.startsWith(subject.ref.appName));
    const volumes = (await volumeNames()).filter((name) => name.startsWith(subject.ref.appName));
    const env = holds(removed.body, envCanary);
    outcomes.push({
      subject,
      containersGone:
        gone.ms !== undefined && (stackGone === undefined || stackGone.ms !== undefined),
      dirGone,
      volumeGone: volumes.length === 0,
      notFound: one.status === 404,
      env,
      text: `${code(subject.ref.type)} with \`deleteVolumes\` ${subject.deleteVolumes}: answered ${answer(removed)} after ${seconds(ms)}, the deleted row with keys including \`env\` (${env ? "the made-up secret in plain text" : "without the secret"}) and \`composeFile\` (${fx(removedFixture)}); containers gone after ${seconds(gone.ms)}${stackGone === undefined ? "" : `, \`docker stack ps\` empty after ${seconds(stackGone.ms)}`}; \`compose.one\` then ${answer(one)} (${fx(oneFixture)}); the project directory ${dirGone ? "was gone" : "was still there"}; named volumes left: ${list(volumes.map(code))}`,
    });
  }
  const dc = outcomes.filter((item) => item.subject.ref.type === "docker-compose");
  const st = outcomes.filter((item) => item.subject.ref.type === "stack");
  const keepVolume = (item: (typeof outcomes)[number]) =>
    item.volumeGone === item.subject.deleteVolumes;
  rows.push({
    id: "Q8",
    claim:
      "`compose.delete` removes the containers and the project directory, files in a relative bind included, whatever `deleteVolumes` says; `deleteVolumes: true` removes named volumes for `docker-compose` only; `compose.one` then answers 404, and the answer is the deleted row with its `env`.",
    verdict:
      outcomes.every((item) => item.containersGone && item.dirGone && item.notFound) &&
      dc.every(keepVolume) &&
      st.every((item) => !item.volumeGone)
        ? "confirmed"
        : "partly",
    evidence: `${outcomes.map((item) => item.text).join(". ")}. From source: both types run \`rm -rf ${COMPOSE_PATH}/<appName>\` after \`docker compose -p <appName> down [--volumes]\` or \`docker stack rm <appName>\` (which never removes volumes, so \`deleteVolumes\` does nothing for a stack), and the router then runs \`removeComposeDirectory\` again; errors in these steps are swallowed, so the answer is the row whatever happened on the server.`,
  });
  const leftVolumes = await removeVolumes(subjects.map((item) => `${item.ref.appName}_`));
  note(
    SECTION,
    "Volumes kept",
    `This probe then removed the volumes that were kept with \`dockerVolume.removeVolume\`; left: ${list(leftVolumes.map(code))}.`,
  );
};

// ---------------------------------------------------------------------------
// Part: a Git source.

const gitPart = async (environmentId: string): Promise<void> => {
  const { ref } = await createCompose(environmentId, "git", "docker-compose", "");
  const saved = await call("POST", "compose.update", {
    composeId: ref.id,
    sourceType: "git",
    customGitUrl: GIT_URL,
    customGitBranch: GIT_BRANCH,
    composePath: "./docker-compose.yml",
  });
  const savedFixture = fixture(
    saved,
    [
      "$.composeId",
      "$.sourceType",
      "$.customGitUrl",
      "$.customGitBranch",
      "$.composePath",
      ...ERROR_KEEP,
    ],
    "git",
  );
  const one = ok(await call("GET", "compose.one", { composeId: ref.id }));
  const oneFixture = fixture(one, COMPOSE_KEEP, "git");
  const bare = await deploy(ref, "git-no-file", 120_000);
  const bareLog = await readLog(
    String(field(bare.row, "deploymentId")),
    /clon|compose file|not found|error|❌/i,
  );

  const content = webFile({ name: "alchemy-test-git" });
  const patched = ok(
    await call("POST", "patch.create", {
      composeId: ref.id,
      filePath: "docker-compose.yml",
      type: "create",
      content,
    }),
  );
  const patchedFixture = fixture(
    patched,
    ["$.patchId", "$.filePath", "$.type", "$.enabled", "$.composeId", "$.applicationId"],
    "compose",
  );
  const patchId = stringField(patched.body, "patchId");
  const listed = ok(await call("GET", "patch.byEntityId", { id: ref.id, type: "compose" }));
  const listedFixture = fixture(
    listed,
    ["$[].patchId", "$[].filePath", "$[].type", "$[].enabled"],
    "compose",
  );
  const built = await deploy(ref, "git", 180_000);
  const builtLog = await readLog(
    String(field(built.row, "deploymentId")),
    /clon|patch|Compose Deployed|error|❌/i,
  );
  const runningState = await waitProject(ref, allRunning(1), built.sent, 60_000);
  const description = String(field(built.row, "description"));
  const deletedPatch = await call("POST", "patch.delete", { patchId });
  const deletedPatchFixture = fixture(deletedPatch, ["$", ...ERROR_KEEP], "compose");
  rows.push({
    id: "Q10",
    claim:
      "`compose.update` with a public Git URL makes the next deploy clone it, and the row's `title` and `description` are replaced by the commit message and `Commit: <hash>`.",
    verdict:
      built.status === "done" &&
      description.startsWith("Commit: ") &&
      built.titles.at(-1) !== built.title
        ? "confirmed"
        : built.status === "done"
          ? "partly"
          : "refuted",
    evidence: `\`compose.update\` with \`sourceType\` \`git\`, \`customGitUrl\` ${code(GIT_URL)}, \`customGitBranch\` ${code(GIT_BRANCH)} and \`composePath\` answered ${answer(saved)} (${fx(savedFixture)}); no Git provider is needed (${fx(oneFixture)}). The repository has no Compose file: the deploy went ${statusText(bare)}, titles ${list(bare.titles.map(code))}, descriptions ${list(bare.descriptions.map((item) => code(item.startsWith("Commit: ") ? "Commit: <hash>" : item)))} (${bare.fixtures.map(fx).join(", ")}); log: ${list(bareLog.lines.map(code))}. \`patch.create\` with \`composeId\`, \`filePath\` \`docker-compose.yml\` and \`type\` \`create\` answered ${answer(patched)}, the row (${fx(patchedFixture)}; \`patch.byEntityId\` ${fx(listedFixture)}). The next deploy went ${statusText(built)}, title ${list(built.titles.map(code))}, description ${list(built.descriptions.map((item) => code(item.startsWith("Commit: ") ? "Commit: <hash>" : item)))} (${built.fixtures.map(fx).join(", ")}); log: ${list(builtLog.lines.map(code))}; containers: ${describeProject(runningState.last)}. \`patch.delete\` answered ${answer(deletedPatch)} (${fx(deletedPatchFixture)}). The row has no commit fields; the commit shows only in the overwritten \`title\` and \`description\`, as for applications. The row was first listed with the title sent and later with the commit message, so a waiter that first reads the rows after the clone finds no row with its title; it has to match by \`deploymentId\` once it has seen the row, or fall back to the newest row after its baseline.`,
  });
  note(
    "Patches",
    "Patches on a Compose service",
    `A \`create\` patch wrote the Compose file into the cloned code before \`docker compose\` ran. From source: patches apply to every non-raw Compose source after the clone, and never to \`raw\`.`,
  );
};

// ---------------------------------------------------------------------------
// Part: schedules.

const schedulesPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Schedules";
  const app = ok(
    await call("POST", "application.create", {
      name: `${PREFIX}sched-app`,
      appName: `${PREFIX}sched-app`,
      environmentId,
      description: "compose probes",
    }),
  );
  const applicationId = stringField(app.body, "applicationId");
  const appName = stringField(app.body, "appName");
  createdApps.push({ applicationId, appName });
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: NGINX,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  ok(
    await call("POST", "application.deploy", {
      applicationId,
      title: `${PREFIX}sched-app`,
      description: "",
    }),
  );
  const envCanary = canary("env");
  const { ref } = await createCompose(environmentId, "sched", "docker-compose", boxFile({}));
  ok(
    await call("POST", "compose.saveEnvironment", {
      composeId: ref.id,
      env: `ALCHEMY_TEST_SECRET=${envCanary}`,
    }),
  );
  const composeDeploy = await deploy(ref, "sched");
  const appRunning = await pollUntil({
    read: async () =>
      asArray((await call("GET", "docker.getServiceContainersByAppName", { appName })).body).some(
        (task) =>
          field(task, "state") === "running" &&
          String(field(task, "currentState")).startsWith("Running"),
      ),
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 90_000,
    intervalMs: 1_000,
  });
  await waitProject(ref, allRunning(1), composeDeploy.sent);

  const SCHEDULE_KEEP = [
    "$.scheduleId",
    "$.name",
    "$.cronExpression",
    "$.appName",
    "$.serviceName",
    "$.shellType",
    "$.scheduleType",
    "$.command",
    "$.script",
    "$.applicationId",
    "$.composeId",
    "$.serverId",
    "$.organizationId",
    "$.enabled",
    "$.timezone",
  ] as const;
  const inputs = {
    application: {
      name: `${PREFIX}sched-application`,
      cronExpression: "* * * * *",
      scheduleType: "application",
      shellType: "sh",
      command: "echo alchemy-test-application",
      applicationId,
    },
    compose: {
      name: `${PREFIX}sched-compose`,
      cronExpression: "* * * * *",
      scheduleType: "compose",
      shellType: "sh",
      command: "echo alchemy-test-compose",
      composeId: ref.id,
      serviceName: "box",
    },
    host: {
      name: `${PREFIX}sched-host`,
      cronExpression: "* * * * *",
      scheduleType: "dokploy-server",
      shellType: "bash",
      command: "",
      script: "echo alchemy-test-host",
    },
  } as const;
  const schedules: Array<{
    kind: string;
    id: string;
    input: Record<string, unknown>;
    createdFixture: string;
    createdKeys: string;
  }> = [];
  const createdAt = Date.now();
  for (const [kind, input] of Object.entries(inputs)) {
    const exchange = ok(await call("POST", "schedule.create", input));
    const id = stringField(exchange.body, "scheduleId");
    createdSchedules.push(id);
    schedules.push({
      kind,
      id,
      input,
      createdFixture: fixture(exchange, SCHEDULE_KEEP, kind),
      createdKeys: keysOf(exchange.body),
    });
  }
  const missingFields = await call("POST", "schedule.create", {
    name: `${PREFIX}sched-missing`,
    scheduleType: "application",
    applicationId,
  });
  const missingFieldsFixture = fixture(missingFields, ERROR_KEEP, "missing-fields");
  const reads: Array<string> = [];
  for (const schedule of schedules) {
    const one = ok(await call("GET", "schedule.one", { scheduleId: schedule.id }));
    const oneFixture = fixture(
      one,
      [
        ...SCHEDULE_KEEP,
        "$.application.appName",
        "$.compose.appName",
        "$.compose.env",
        "$.compose.composeFile",
      ],
      schedule.kind,
    );
    reads.push(
      `${schedule.kind}: \`schedule.one\` keys ${keysOf(one.body)}, \`appName\` ${code(field(one.body, "appName"))}, with the Compose \`env\` in plain text: ${holds(one.body, envCanary)} (${fx(oneFixture)})`,
    );
  }
  const listedCompose = ok(
    await call("GET", "schedule.list", { id: ref.id, scheduleType: "compose" }),
  );
  const listedFixture = fixture(
    listedCompose,
    ["$[].scheduleId", "$[].name", "$[].compose.appName", "$[].deployments"],
    "compose",
  );
  const partial = await call("POST", "schedule.update", {
    scheduleId: schedules[0]!.id,
    enabled: false,
  });
  const partialFixture = fixture(partial, ERROR_KEEP, "only-enabled");
  const changed = ok(
    await call("POST", "schedule.update", {
      ...schedules[0]!.input,
      scheduleId: schedules[0]!.id,
      command: "echo alchemy-test-application-changed",
    }),
  );
  const changedFixture = fixture(changed, SCHEDULE_KEEP, "command");

  // Manual runs, then the cron tick.
  const manual: Array<string> = [];
  for (const schedule of schedules) {
    const run = await call("POST", "schedule.runManually", { scheduleId: schedule.id }, LONG);
    const runFixture = fixture(run, ["$.status", "$.deploymentId", ...ERROR_KEEP], schedule.kind);
    const log =
      typeof field(run.body, "deploymentId") === "string"
        ? await readLog(String(field(run.body, "deploymentId")), /alchemy-test|✅|❌|PID|exec/i)
        : { lines: [], total: 0 };
    manual.push(
      `${schedule.kind}: ${answer(run)} with \`status\` ${code(field(run.body, "status"))} (${fx(runFixture)}); log ${list(log.lines.map((line) => code(line.replace(/PID: \d+/, "PID: <pid>"))))}`,
    );
  }
  const absent = ok(
    await call("POST", "schedule.create", {
      ...inputs.compose,
      name: `${PREFIX}sched-absent`,
      serviceName: "alchemy-test-no-such-service",
      enabled: false,
    }),
  );
  const absentId = stringField(absent.body, "scheduleId");
  createdSchedules.push(absentId);
  const absentRun = await call("POST", "schedule.runManually", { scheduleId: absentId });
  const absentFixture = fixture(
    absentRun,
    ["$.status", "$.deploymentId", ...ERROR_KEEP],
    "absent-service",
  );
  const absentLog =
    typeof field(absentRun.body, "deploymentId") === "string"
      ? await readLog(String(field(absentRun.body, "deploymentId")), /❌|not found/i)
      : { lines: [], total: 0 };

  const rowsOf = async (scheduleId: string) =>
    asArray(
      ok(await call("GET", "deployment.allByType", { id: scheduleId, type: "schedule" })).body,
    );
  const afterManual = await Promise.all(
    schedules.map(async (schedule) => (await rowsOf(schedule.id)).length),
  );
  const ticked = await pollUntil({
    read: async () =>
      Promise.all(schedules.map(async (schedule) => (await rowsOf(schedule.id)).length)),
    done: (counts) => counts.every((count, index) => count > afterManual[index]!),
    since: createdAt,
    timeoutMs: 80_000,
    intervalMs: 2_000,
  });
  const tickRows = await call("GET", "deployment.allByType", {
    id: schedules[1]!.id,
    type: "schedule",
  });
  const tickRowsFixture = fixture(tickRows, ROW_KEEP, "schedule-compose");
  const tickTimes = asArray(tickRows.body)
    .map((row) => String(field(row, "createdAt")))
    .toSorted()
    .map((value) => code(value.slice(11, 19)));

  // Disable, and check that the next minute does not run.
  for (const schedule of schedules) {
    ok(
      await call("POST", "schedule.update", {
        ...schedule.input,
        scheduleId: schedule.id,
        enabled: false,
      }),
    );
  }
  const countsBefore = await Promise.all(
    schedules.map(async (schedule) => (await rowsOf(schedule.id)).length),
  );
  const nextMinute = 60_000 - (Date.now() % 60_000) + 10_000;
  await sleep(nextMinute);
  const countsAfter = await Promise.all(
    schedules.map(async (schedule) => (await rowsOf(schedule.id)).length),
  );
  const quiet = countsAfter.every((count, index) => count === countsBefore[index]);

  const deleted: Array<string> = [];
  for (const schedule of [...schedules, { kind: "absent", id: absentId }]) {
    const removed = await call("POST", "schedule.delete", { scheduleId: schedule.id });
    const after = await call("GET", "schedule.one", { scheduleId: schedule.id });
    const rowsAfter = await call("GET", "deployment.allByType", {
      id: schedule.id,
      type: "schedule",
    });
    deleted.push(
      `${schedule.kind}: ${answer(removed)} (${fx(fixture(removed, ["$", ...ERROR_KEEP], schedule.kind))}); \`schedule.one\` then ${answer(after)}, \`deployment.allByType\` ${answer(rowsAfter)}`,
    );
    const at = createdSchedules.indexOf(schedule.id);
    if (at !== -1 && removed.status === 200) createdSchedules.splice(at, 1);
  }
  rows.push({
    id: "Q11",
    claim:
      "Schedules for an application, a Compose service and the Dokploy host are created, read, updated, disabled and deleted with an API key; an enabled one-minute schedule runs, and each run leaves a deployment row with a log; a disabled one does not run.",
    verdict: ticked.ms !== undefined && quiet ? "confirmed" : "partly",
    evidence: `\`schedule.create\` answered the row for each: ${schedules.map((item) => `${item.kind} (${fx(item.createdFixture)})`).join(", ")}, keys ${schedules[0]?.createdKeys}. Without \`cronExpression\` and \`command\`: ${answer(missingFields)}, failing ${failedFields(missingFields)} (${fx(missingFieldsFixture)}). Reads: ${reads.join("; ")}; \`schedule.list\` for the Compose service ${answer(listedCompose)} (${fx(listedFixture)}). \`schedule.update\` with only \`enabled\`: ${answer(partial)}, failing ${failedFields(partial)} (${fx(partialFixture)}): an update must send the whole schedule. With every field it answered the updated row (${fx(changedFixture)}). \`schedule.runManually\`: ${manual.join("; ")}. With a service name that runs nothing: ${answer(absentRun)} with \`status\` ${code(field(absentRun.body, "status"))} (${fx(absentFixture)}); log ${list(absentLog.lines.map(code))}. Cron runs: after the manual runs the schedules had ${code(afterManual)} row(s); every one had a new row ${seconds(ticked.ms)} after they were created (then ${code(ticked.last)}); the Compose schedule's rows were created at ${list(tickTimes)} UTC, the cron one at the start of a minute; rows are titled ${code(field(asArray(tickRows.body)[0], "title"))} (${fx(tickRowsFixture)}). After disabling all three with a full update, the next minute added rows: ${!quiet} (before ${code(countsBefore)}, after ${code(countsAfter)}). \`schedule.delete\`: ${deleted.join("; ")}.`,
  });
  note(
    SECTION,
    "Targets",
    `The application ran ${code(NGINX)} (task running after ${seconds(appRunning.ms)}); the Compose service ran ${code(BOX)}. From source: application and Compose schedules run \`docker exec <container> <shellType> -c <command>\` in a running container of the target, picked by the Swarm service name or the Compose service label; a \`dokploy-server\` schedule writes \`script\` to \`/etc/dokploy/schedules/<appName>/script.sh\` and runs it inside the Dokploy container, which is root on the host's Docker. A manual run against a Compose service name that runs nothing answered with \`status\` \`error\` and an \`error\` row (see Q11).`,
  );
};

// ---------------------------------------------------------------------------
// Part: networks and Docker volumes.

const dockerPart = async (environmentId: string): Promise<void> => {
  const NETWORK_KEEP = [
    "$.networkId",
    "$.name",
    "$.dockerId",
    "$.driver",
    "$.internal",
    "$.attachable",
    "$.enableIPv4",
    "$.enableIPv6",
    "$.mtu",
    "$.ipam",
    "$.serverId",
    "$.createdAt",
    ...ERROR_KEEP,
  ] as const;
  const name = `${PREFIX}net-${suffix()}`;
  const createdNet = ok(
    await call("POST", "network.create", { name, driver: "bridge", attachable: true }),
  );
  const createdFixture = fixture(createdNet, NETWORK_KEEP, "bridge");
  const networkId = stringField(createdNet.body, "networkId");
  createdNetworks.push(networkId);
  const one = ok(await call("GET", "network.one", { networkId }));
  const oneFixture = fixture(one, NETWORK_KEEP, "bridge");
  const inspected = ok(await call("GET", "network.inspect", { networkId }));
  const inspectedFixture = fixture(
    inspected,
    ["$.Name", "$.Id", "$.Driver", "$.Scope", "$.Attachable", "$.Internal"],
    "bridge",
  );
  const all = ok(await call("GET", "network.all"));
  const allFixture = fixture(
    withBody(
      all,
      asArray(all.body).filter((item) => String(field(item, "name")).startsWith(PREFIX)),
    ),
    ["$[].networkId", "$[].name", "$[].dockerId"],
  );
  const duplicate = await call("POST", "network.create", { name, driver: "bridge" });
  const duplicateFixture = fixture(duplicate, ERROR_KEEP, "duplicate");
  const rowsAfterDuplicate = asArray(ok(await call("GET", "network.all")).body).filter(
    (item) => field(item, "name") === name,
  ).length;
  const reserved = await call("POST", "network.create", {
    name: "dokploy-network",
    driver: "overlay",
  });
  const reservedFixture = fixture(reserved, ERROR_KEEP, "reserved");
  const update = await call("POST", "network.update", { networkId, attachable: false });
  const updateFixture = fixture(update, ERROR_KEEP, "no-such-procedure");
  const overlay = await call("POST", "network.create", {
    name: `${PREFIX}overlay-${suffix()}`,
    driver: "overlay",
    attachable: true,
  });
  const overlayFixture = fixture(overlay, NETWORK_KEEP, "overlay");
  if (overlay.status === 200) createdNetworks.push(String(field(overlay.body, "networkId")));
  const overlayOne =
    overlay.status === 200
      ? ok(await call("GET", "network.one", { networkId: field(overlay.body, "networkId") }))
      : undefined;

  const toSync = await call("GET", "network.networksToSync");
  const toSyncFixture = fixture(toSync, ["$", ...ERROR_KEEP]);
  const resynced = await call("POST", "network.resync", { networkId });
  const resyncedFixture = fixture(resynced, NETWORK_KEEP, "bridge");
  const afterResync = ok(await call("GET", "network.one", { networkId }));
  const afterResyncFixture = fixture(afterResync, NETWORK_KEEP, "after-resync");
  const resyncDockerId = field(afterResync.body, "dockerId");

  // A Compose service on that network, with a named volume.
  const { ref } = await createCompose(
    environmentId,
    "docker",
    "docker-compose",
    boxFile({ volumes: true }),
  );
  const attached = await call("POST", "compose.update", {
    composeId: ref.id,
    serviceNetworks: [{ serviceName: "box", networkIds: [networkId], detachDokployNetwork: false }],
  });
  const attachedFixture = fixture(
    attached,
    ["$.composeId", "$.serviceNetworks", ...ERROR_KEEP],
    "service-networks",
  );
  const deployed = await deploy(ref, "docker");
  const state = await waitProject(ref, allRunning(1), deployed.sent);
  const box = state.last.details[0];
  const inUse = await call("POST", "network.remove", { networkId });
  const inUseFixture = fixture(inUse, [...NETWORK_KEEP], "in-use");
  const stillThere = await call("GET", "network.one", { networkId });

  const volume = `${ref.appName}_data`;
  const volumes = ok(await call("GET", "dockerVolume.getVolumes"));
  const ownVolumes = asArray(volumes.body).filter((item) =>
    String(field(item, "Name")).startsWith(PREFIX),
  );
  const volumesFixture = fixture(withBody(volumes, ownVolumes), [
    "$[].Name",
    "$[].Driver",
    "$[].Scope",
    "$[].Mountpoint",
  ]);
  const config = ok(await call("GET", "dockerVolume.getVolumeConfig", { volumeName: volume }));
  const configFixture = fixture(config, [
    ...["$", "$[]"].flatMap((root) => [
      `${root}.Name`,
      `${root}.Driver`,
      `${root}.Scope`,
      `${root}.Mountpoint`,
      `${root}.Labels["com.docker.compose.project"]`,
      `${root}.Labels["com.docker.compose.volume"]`,
    ]),
    ...ERROR_KEEP,
  ]);
  const removeInUse = await call("POST", "dockerVolume.removeVolume", { volumeName: volume });
  const removeInUseFixture = fixture(removeInUse, ["$", ...ERROR_KEEP], "in-use");
  const removeMissing = await call("POST", "dockerVolume.removeVolume", {
    volumeName: `${PREFIX}no-such-volume`,
  });
  const removeMissingFixture = fixture(removeMissing, ["$", ...ERROR_KEEP], "missing");
  const configMissing = await call("GET", "dockerVolume.getVolumeConfig", {
    volumeName: `${PREFIX}no-such-volume`,
  });
  const configMissingFixture = fixture(configMissing, ["$", ...ERROR_KEEP], "missing");

  ok(await deleteCompose(ref, false));
  await pollUntil({
    read: async () => (await listContainers(ref.appName, "docker-compose")).containers.length,
    done: (count) => count === 0,
    since: Date.now(),
    timeoutMs: 60_000,
    intervalMs: 1_000,
  });
  const removeFree = await call("POST", "dockerVolume.removeVolume", { volumeName: volume });
  const removeFreeFixture = fixture(removeFree, ["$", ...ERROR_KEEP], "unused");
  const volumeGone = !(await volumeNames()).includes(volume);
  const removedNet = await call("POST", "network.remove", { networkId });
  const removedNetFixture = fixture(removedNet, NETWORK_KEEP, "unused");
  const afterRemove = await call("GET", "network.one", { networkId });
  const afterRemoveFixture = fixture(afterRemove, ERROR_KEEP, "after-remove");
  if (removedNet.status === 200) createdNetworks.splice(createdNetworks.indexOf(networkId), 1);
  if (overlay.status === 200)
    await call("POST", "network.remove", { networkId: field(overlay.body, "networkId") });

  const createDockerId = field(createdNet.body, "dockerId");
  const inspectedId = field(inspected.body, "Id");
  const idText = (value: unknown): string => (typeof value === "string" ? "set" : code(value));
  const oneDockerId = field(one.body, "dockerId");
  rows.push({
    id: "Q12 (probe 11)",
    claim:
      "`network.create` persists `dockerId`; a network has no update, so a change means a new network; removal refuses a network in use.",
    verdict:
      typeof oneDockerId === "string" && oneDockerId === inspectedId
        ? update.status === 404 && inUse.status !== 200
          ? "confirmed"
          : "partly"
        : "refuted",
    evidence: `\`network.create\` answered ${answer(createdNet)} with \`dockerId\` ${idText(createDockerId)} (${fx(createdFixture)}); \`network.one\` right after returned \`dockerId\` ${idText(oneDockerId)} (${fx(oneFixture)}); \`network.inspect\` returned the Docker network with its \`Id\` (${fx(inspectedFixture)}; \`network.all\` ${fx(allFixture)}). \`network.networksToSync\` then answered ${code(toSync.body)} (${fx(toSyncFixture)}). \`network.resync\` answered ${answer(resynced)} (${fx(resyncedFixture)}), after which \`network.one\` returned \`dockerId\` ${idText(resyncDockerId)}, equal to the inspected \`Id\`: ${resyncDockerId === inspectedId} (${fx(afterResyncFixture)}). From source: \`createNetwork\` inserts the row in a transaction and then writes \`dockerId\` through the outer connection, which cannot see the uncommitted row, so the update touches nothing. A second create with the same name: ${answer(duplicate)} (${fx(duplicateFixture)}), and ${rowsAfterDuplicate} row(s) with that name remained, so the failed Docker call rolled the row back. \`dokploy-network\`: ${answer(reserved)} (${fx(reservedFixture)}). An overlay network: ${answer(overlay)} with \`dockerId\` ${idText(field(overlay.body, "dockerId"))}, then ${idText(field(overlayOne?.body, "dockerId"))} on \`network.one\` (${fx(overlayFixture)}). \`network.update\`: ${answer(update)} (${fx(updateFixture)}): there is no update, only \`recreate\` (make the Docker network again from the row) and \`resync\` (copy Docker's settings into the row). A Compose service attached with \`serviceNetworks\` (${answer(attached)}, ${fx(attachedFixture)}; box on ${list((box?.networks ?? []).map(code))} after the deploy): \`network.remove\` answered ${answer(inUse)} and the row stayed: \`network.one\` ${answer(stillThere)} (${fx(inUseFixture)}). Once the service was deleted it answered ${answer(removedNet)}, the deleted row (${fx(removedNetFixture)}), and \`network.one\` then ${answer(afterRemove)} (${fx(afterRemoveFixture)}).`,
  });
  rows.push({
    id: "Q13",
    claim:
      "`dockerVolume.getVolumes` and `getVolumeConfig` read volumes by name; `removeVolume` needs only the name and refuses a volume in use.",
    verdict:
      removeInUse.status !== 200 && removeFree.status === 200 && volumeGone
        ? "confirmed"
        : "partly",
    evidence: `\`dockerVolume.getVolumes\` lists every volume on the server, ours ${list(ownVolumes.map((item) => code(field(item, "Name"))))}, with \`Labels\` as one comma-separated string that includes the Compose config hash, left out of the fixture (${fx(volumesFixture)}). \`getVolumeConfig\` answered ${answer(config)}, \`docker volume inspect\` (${fx(configFixture)}). \`removeVolume\` while the box used it: ${answer(removeInUse)} (${fx(removeInUseFixture)}); for a name that does not exist: ${answer(removeMissing)} (${fx(removeMissingFixture)}); \`getVolumeConfig\` for it: ${answer(configMissing)} (${fx(configMissingFixture)}). After \`compose.delete\` with \`deleteVolumes\` false the volume was still there, and \`removeVolume\` answered ${answer(removeFree)} (${fx(removeFreeFixture)}); gone: ${volumeGone}. From source: \`listVolumeFiles\`, \`readVolumeFile\` and \`writeVolumeFile\` run \`docker run -v <name>:...\`, which makes the volume when it does not exist, so they are no existence check.`,
  });
};

// ---------------------------------------------------------------------------
// Part: patches on an application.

const patchPart = async (environmentId: string): Promise<void> => {
  const PATCH_KEEP = [
    "$.patchId",
    "$.filePath",
    "$.type",
    "$.enabled",
    "$.content",
    "$.applicationId",
    "$.composeId",
    "$.createdAt",
    "$.updatedAt",
    ...ERROR_KEEP,
  ] as const;
  const app = ok(
    await call("POST", "application.create", {
      name: `${PREFIX}patch`,
      appName: `${PREFIX}patch`,
      environmentId,
      description: "compose probes",
    }),
  );
  const applicationId = stringField(app.body, "applicationId");
  createdApps.push({ applicationId, appName: stringField(app.body, "appName") });
  ok(
    await call("POST", "application.saveGitProvider", {
      applicationId,
      customGitUrl: STATIC_URL,
      customGitBranch: STATIC_BRANCH,
      customGitBuildPath: "/",
      watchPaths: [],
      enableSubmodules: false,
    }),
  );
  ok(
    await call("POST", "application.saveBuildType", {
      applicationId,
      buildType: "static",
      dockerfile: "Dockerfile",
      dockerContextPath: null,
      dockerBuildStage: null,
      herokuVersion: null,
      railpackVersion: null,
      publishDirectory: null,
      isStaticSpa: false,
    }),
  );
  const host = newHost("patch");
  ok(
    await call("POST", "domain.create", {
      host,
      applicationId,
      port: 80,
      path: "/",
      https: false,
      certificateType: "none",
      domainType: "application",
    }),
  );
  const deployApp = async (label: string) => {
    const title = `${PREFIX}${label}-${suffix()}`;
    const sent = Date.now();
    ok(await call("POST", "application.deploy", { applicationId, title, description: "" }));
    const final = await pollUntil({
      read: async () => asArray(ok(await call("GET", "deployment.all", { applicationId })).body)[0],
      done: (row) =>
        field(row, "title") !== undefined &&
        Date.parse(String(field(row, "createdAt"))) >= sent - 5_000 &&
        FINAL.has(String(field(row, "status"))),
      since: sent,
      timeoutMs: 300_000,
      intervalMs: 1_000,
    });
    return { sent, status: String(field(final.last, "status")) };
  };
  const PATH = "/alchemy-test-patch.html";
  const isPatched = (item: HttpAnswer) =>
    item.status === 200 && item.body.includes("alchemy-test-patch");
  const first = await deployApp("patch-first");
  const firstServed = await waitHttp(host, (item) => item.status === 200, first.sent, 60_000);
  const beforePatch = await httpGet(host, PATH);

  const createdPatch = await call("POST", "patch.create", {
    applicationId,
    filePath: "alchemy-test-patch.html",
    content: "<p>alchemy-test-patch</p>\n",
    type: "create",
  });
  const createdFixture = fixture(createdPatch, PATCH_KEEP, "application");
  const patchId = stringField(ok(createdPatch).body, "patchId");
  const one = await call("GET", "patch.one", { patchId });
  const oneFixture = fixture(one, PATCH_KEEP, "application");
  const byEntity = await call("GET", "patch.byEntityId", {
    id: applicationId,
    type: "application",
  });
  const byEntityFixture = fixture(
    byEntity,
    ["$[].patchId", "$[].filePath", "$[].type", "$[].enabled"],
    "application",
  );
  const noBoth = await call("POST", "patch.create", { filePath: "x.html", content: "x" });
  const noBothFixture = fixture(noBoth, ERROR_KEEP, "no-service");
  const duplicate = await call("POST", "patch.create", {
    applicationId,
    filePath: "alchemy-test-patch.html",
    content: "y",
    type: "create",
  });
  const duplicateFixture = fixture(duplicate, ERROR_KEEP, "duplicate-path");
  const afterCreate = await httpGet(host, PATH);
  const second = await deployApp("patch-applied");
  const applied = await waitHttp(host, isPatched, second.sent, 60_000, PATH);
  const updated = await call("POST", "patch.update", {
    patchId,
    content: "<p>alchemy-test-patch-updated</p>\n",
  });
  const updatedFixture = fixture(updated, PATCH_KEEP, "application");
  const afterUpdate = await httpGet(host, PATH);
  const toggled = await call("POST", "patch.toggleEnabled", { patchId, enabled: false });
  const toggledFixture = fixture(toggled, PATCH_KEEP, "application");
  const deleted = await call("POST", "patch.delete", { patchId });
  const deletedFixture = fixture(deleted, ["$", ...PATCH_KEEP], "application");
  const afterDelete = await call("GET", "patch.one", { patchId });
  const afterDeleteFixture = fixture(afterDelete, ERROR_KEEP, "after-delete");
  const servedAfterDelete = await httpGet(host, PATH);
  const third = await deployApp("patch-removed");
  const removed = await waitHttp(host, (item) => item.status === 404, third.sent, 60_000, PATH);
  rows.push({
    id: "Q14",
    claim:
      "Patches on an application are created, read, updated and deleted through the API and apply only when the next deploy clones the code.",
    verdict:
      !isPatched(afterCreate) &&
      applied.ms !== undefined &&
      isPatched(servedAfterDelete) &&
      removed.ms !== undefined
        ? "confirmed"
        : applied.ms !== undefined
          ? "partly"
          : "refuted",
    evidence: `A static build of ${code(STATIC_URL)} (${first.status}; Traefik ${list(firstServed.seen.map(code))}) served ${PATH} with ${describeHttp(beforePatch)}. \`patch.create\` with \`applicationId\`, \`filePath\`, \`content\` and \`type\` \`create\` answered ${answer(createdPatch)}, the row with its \`patchId\` (${fx(createdFixture)}); \`patch.one\` ${answer(one)} (${fx(oneFixture)}); \`patch.byEntityId\` ${answer(byEntity)} (${fx(byEntityFixture)}). With neither \`applicationId\` nor \`composeId\`: ${answer(noBoth)} (${fx(noBothFixture)}); the same path twice: ${answer(duplicate)} (${fx(duplicateFixture)}). Right after the create the path answered ${describeHttp(afterCreate)}; after the next deploy (${second.status}) ${list(applied.seen.map(code))}, the patched file ${seconds(applied.ms)} after the deploy was sent. \`patch.update\` answered ${answer(updated)} (${fx(updatedFixture)}) and the served file was unchanged: ${!afterUpdate.body.includes("updated")}. \`patch.toggleEnabled\` answered ${answer(toggled)} (${fx(toggledFixture)}). \`patch.delete\` answered ${answer(deleted)} (${fx(deletedFixture)}); \`patch.one\` then ${answer(afterDelete)} (${fx(afterDeleteFixture)}); the file was still served: ${isPatched(servedAfterDelete)}, until the next deploy (${third.status}) made it ${list(removed.seen.map(code))}. From source: \`deployApplication\` applies the enabled patches after cloning for every source but \`docker\`; \`application.redeploy\` does not clone, and a Docker-image application has no code to patch.`,
  });
};

// ---------------------------------------------------------------------------
// Part: HTTPS domains.

interface RouteDomain {
  readonly uniqueConfigKey: number;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly https: boolean;
  readonly certificateType: string;
}

/**
 * The router labels Dokploy's `createDomainLabels` writes for a domain
 * with no custom entrypoint, middlewares, `stripPath` or `internalPath`,
 * as read from its source.
 */
const sourceLabels = (appName: string, domain: RouteDomain): Record<string, string> => {
  const labels: Record<string, string> = {};
  for (const entrypoint of domain.https ? ["web", "websecure"] : ["web"]) {
    const router = `${appName}-${domain.uniqueConfigKey}-${entrypoint}`;
    const prefix = domain.path !== "/" ? ` && PathPrefix(\`${domain.path}\`)` : "";
    labels[`traefik.http.routers.${router}.rule`] = `Host(\`${domain.host}\`)${prefix}`;
    labels[`traefik.http.routers.${router}.entrypoints`] = entrypoint;
    labels[`traefik.http.services.${router}.loadbalancer.server.port`] = String(domain.port);
    labels[`traefik.http.routers.${router}.service`] = router;
    if (entrypoint === "web" && domain.https) {
      labels[`traefik.http.routers.${router}.middlewares`] = "redirect-to-https@file";
    }
    if (entrypoint === "websecure") {
      if (domain.certificateType === "letsencrypt") {
        labels[`traefik.http.routers.${router}.tls.certresolver`] = "letsencrypt";
      } else {
        labels[`traefik.http.routers.${router}.tls`] = "true";
      }
    }
  }
  return labels;
};

const traefikLabels = (labels: Record<string, string>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(labels)
      .filter(([key]) => key.startsWith("traefik."))
      .toSorted(([left], [right]) => left.localeCompare(right)),
  );

const httpsPart = async (environmentId: string): Promise<void> => {
  const SECTION = "HTTPS domains";
  // The provider writes its labels as a mapping, so the file has one.
  const { ref } = await createCompose(
    environmentId,
    "https",
    "docker-compose",
    webFile({ name: "alchemy-test-https", marker: `${PREFIX}owner-${suffix()}` }),
  );
  const domainInput = (host: string, path: string, https: boolean) => ({
    host,
    path,
    port: 80,
    https,
    certificateType: "none",
    composeId: ref.id,
    serviceName: "web",
    domainType: "compose",
  });
  const routeOf = (body: unknown): RouteDomain => ({
    uniqueConfigKey: Number(field(body, "uniqueConfigKey")),
    host: String(field(body, "host")),
    path: String(field(body, "path")),
    port: Number(field(body, "port")),
    https: field(body, "https") === true,
    certificateType: String(field(body, "certificateType")),
  });
  const plainHost = newHost("plain");
  const secureHost = newHost("secure");
  const plain = ok(await call("POST", "domain.create", domainInput(plainHost, "/", false)));
  const secure = ok(
    await call("POST", "domain.create", domainInput(secureHost, "/alchemy-test", true)),
  );
  const secureFixture = fixture(secure, DOMAIN_KEEP, "https");
  const secureId = stringField(secure.body, "domainId");
  const converted = ok(await call("GET", "compose.getConvertedCompose", { composeId: ref.id }));
  const convertedFixture = fixture(converted, ["$"], "https");
  const convertedText = typeof converted.body === "string" ? converted.body : "";

  const first = await deploy(ref, "https");
  const running = await waitProject(ref, allRunning(1), first.sent, 90_000);
  const web = containerOf(running.last, "web");
  if (web === undefined) throw new Error("the HTTPS deploy left no running web container.");
  const webFixture = fixture(web.exchange, web.keep, "https");
  const expected = traefikLabels({
    "traefik.enable": "true",
    "traefik.docker.network": "dokploy-network",
    ...sourceLabels(ref.appName, routeOf(plain.body)),
    ...sourceLabels(ref.appName, routeOf(secure.body)),
  });
  const actual = traefikLabels(web.labels);
  const matches = JSON.stringify(actual) === JSON.stringify(expected);
  const served = await waitHttp(
    plainHost,
    (item) => item.name === "alchemy-test-https",
    first.sent,
  );
  const redirect = await httpGet(secureHost, "/alchemy-test");

  const updated = ok(
    await call("POST", "domain.update", {
      domainId: secureId,
      ...domainInput(secureHost, "/alchemy-test", false),
    }),
  );
  const updatedFixture = fixture(updated, DOMAIN_KEEP, "https-off");
  const second = await deploy(ref, "https-off");
  const after = await waitProject(
    ref,
    (state) => allRunning(1)(state) && containerOf(state, "web")?.id !== web.id,
    second.sent,
    90_000,
  );
  const webAfter = containerOf(after.last, "web");
  const webAfterFixture =
    webAfter === undefined ? "none" : fixture(webAfter.exchange, webAfter.keep, "https-off");
  const expectedAfter = traefikLabels({
    "traefik.enable": "true",
    "traefik.docker.network": "dokploy-network",
    ...sourceLabels(ref.appName, routeOf(plain.body)),
    ...sourceLabels(ref.appName, routeOf(updated.body)),
  });
  const actualAfter = traefikLabels(webAfter?.labels ?? {});
  const matchesAfter = JSON.stringify(actualAfter) === JSON.stringify(expectedAfter);
  const servedAfter = await waitHttp(
    secureHost,
    (item) => item.name === "alchemy-test-https",
    second.sent,
    30_000,
    "/alchemy-test",
  );
  const websecureLeft = Object.keys(actualAfter).filter((key) => key.includes("-websecure."));

  rows.push({
    id: "Q15",
    claim:
      "An HTTPS Compose domain with `certificateType` `none` gets two routers, `<appName>-<uniqueConfigKey>-web` with the `redirect-to-https@file` middleware and `<appName>-<uniqueConfigKey>-websecure` with `tls=true`, each linked to its own service on the domain's port, next to `traefik.enable=true` and `traefik.docker.network=dokploy-network`; turning HTTPS off and deploying removes the `websecure` router and the redirect.",
    verdict:
      matches && matchesAfter && websecureLeft.length === 0
        ? "confirmed"
        : matches || matchesAfter
          ? "partly"
          : "refuted",
    evidence: `\`domain.create\` with \`https\` true and \`certificateType\` \`none\` answered ${answer(secure)} (${fx(secureFixture)}), next to an HTTP domain on the same service. \`compose.getConvertedCompose\` then held \`websecure\`: ${convertedText.includes("websecure")}, \`redirect-to-https@file\`: ${convertedText.includes("redirect-to-https@file")} (${fx(convertedFixture)}). The deploy went ${statusText(first)}; the web container's Traefik labels were ${list(Object.entries(actual).map(([key, value]) => code(`${key}=${value}`)))} (${fx(webFixture)}), and they equal what \`createDomainLabels\` gives for both domains: ${matches}. Through Traefik on port ${TRAEFIK_PORT}, the HTTP host answered ${list(served.seen.map(code))}; the HTTPS host answered ${redirect.status} with \`Location\` ${code(redirect.location)}. \`domain.update\` with \`https\` false answered ${answer(updated)} (${fx(updatedFixture)}); after the next deploy (${statusText(second)}) the web container was new: ${webAfter !== undefined && webAfter.id !== web.id}, and its Traefik labels equal the HTTP-only set: ${matchesAfter}; \`websecure\` keys left: ${list(websecureLeft.map(code))} (${fx(webAfterFixture)}). The host then answered ${list(servedAfter.seen.map(code))}.`,
  });
  note(
    SECTION,
    "Redirects and certificates",
    `A Compose domain has no redirect setting of its own: \`https\` true is the redirect, through the \`redirect-to-https@file\` middleware on the \`web\` router, which Traefik's file configuration defines. With \`certificateType\` \`letsencrypt\` the \`websecure\` router gets \`tls.certresolver=letsencrypt\` in place of \`tls=true\` (from source; not run here, since it would ask Let's Encrypt for a \`.invalid\` host).`,
  );
};

// ---------------------------------------------------------------------------
// Container listings that show a project empty.

/** The name Docker gives a Swarm task's container: `<service>.<slot>.<task id>`. */
const DOKPLOY_TASK = /^dokploy\.\d+\.[a-z0-9]{25}$/;

const absencePart = async (environmentId: string): Promise<void> => {
  const SECTION = "Container listings";
  const { ref } = await createCompose(
    environmentId,
    "absence",
    "docker-compose",
    webFile({ name: "alchemy-test-absence", image: MISSING_IMAGE }),
  );
  const failed = await deploy(ref, "absence-missing-image");
  const project = await listContainers(ref.appName, "docker-compose");
  const projectFixture = fixture(project.exchange, CONTAINER_LIST_KEEP, "absence-failed");

  const unfiltered = ok(await call("GET", "docker.getContainers"));
  const unfilteredNames = asArray(unfiltered.body).map((item) => String(field(item, "name")));
  // The fixture keeps the entries whose name holds `dokploy`; others belong to whatever else runs.
  const unfilteredFixture = fixture(
    withBody(
      unfiltered,
      asArray(unfiltered.body).filter((item) => String(field(item, "name")).includes("dokploy")),
    ),
    CONTAINER_LIST_KEEP,
    "absence-failed",
  );

  const everything = async (variant: string) => {
    const exchange = ok(await call("GET", "docker.getContainersByAppNameMatch", { appName: "." }));
    const names = asArray(exchange.body).map((item) => String(field(item, "name")));
    // The fixture keeps Dokploy's own task container first, then the project's.
    const kept = asArray(exchange.body).filter((item) => {
      const name = String(field(item, "name"));
      return DOKPLOY_TASK.test(name) || name.startsWith(`${ref.appName}-`);
    });
    return { names, fixture: fixture(withBody(exchange, kept), CONTAINER_LIST_KEEP, variant) };
  };
  const afterFailure = await everything("all-absence-failed");
  const own = (names: ReadonlyArray<string>) =>
    names.filter((name) => name.startsWith(`${ref.appName}-`));

  ok(
    await call("POST", "compose.update", {
      composeId: ref.id,
      composeFile: webFile({ name: "alchemy-test-absence" }),
    }),
  );
  const retried = await deploy(ref, "absence-retry");
  const running = await waitProject(ref, allRunning(1), retried.sent, 90_000);
  const afterRetry = await everything("all-absence-retry");

  rows.push({
    id: "Q16",
    claim:
      "`docker.getContainers` leaves out Dokploy's own containers, while `docker.getContainersByAppNameMatch` without `appType` and with the app name `.` lists every container, Dokploy's task container `dokploy.<slot>.<task id>` among them. After a first deploy fails on a missing image, neither that listing nor the project-label listing holds a container of the project; after a corrected deploy the listing holds `<appName>-<service>-<n>`.",
    verdict:
      failed.status === "error" &&
      project.containers.length === 0 &&
      !unfilteredNames.some((name) => DOKPLOY_TASK.test(name)) &&
      afterFailure.names.some((name) => DOKPLOY_TASK.test(name)) &&
      own(afterFailure.names).length === 0 &&
      retried.status === "done" &&
      own(afterRetry.names).includes(`${ref.appName}-web-1`)
        ? "confirmed"
        : "refuted",
    evidence: `A fresh Compose with the image ${code(MISSING_IMAGE)}: the deploy went ${statusText(failed)} (${failed.fixtures.map(fx).join(", ")}), and the project-label listing answered ${answer(project.exchange)} (${fx(projectFixture)}). \`docker.getContainers\` answered ${answer(unfiltered)}, ${unfilteredNames.filter((name) => name.includes("dokploy")).length} of them with \`dokploy\` in the name (${fx(unfilteredFixture)}). \`docker.getContainersByAppNameMatch\` with the app name \`.\` answered ${afterFailure.names.length} container(s): Dokploy's task container: ${afterFailure.names.some((name) => DOKPLOY_TASK.test(name))}; names that start \`<appName>-\`: ${list(own(afterFailure.names).map(code))} (${fx(afterFailure.fixture)}). With the image corrected, the deploy went ${statusText(retried)}, the project ran ${describeProject(running.last)}, and the same listing held ${list(own(afterRetry.names).map(code))} (${fx(afterRetry.fixture)}).`,
  });
  note(
    SECTION,
    "Why the unfiltered listing is read through the name match",
    "`getContainers` drops every container whose name holds `dokploy`, except `dokploy-monitoring`, so on a server without monitoring it never lists a container that always runs. `getContainersByAppNameMatch` without `appType` pipes `docker ps -a` through `grep '^.*Name: <appName>'`, a regular expression, so `.` matches every line. It answers `[]` when `grep` matches nothing or Docker fails, so only a listing that holds Dokploy's own task container shows that Docker was read.",
  );
};

// ---------------------------------------------------------------------------
// Notes and results.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_INTRO: Record<Part, string> = {
  deploy: "Create, deploy, what runs, updates, domains, ownership and secrets",
  failures: "Failing deploys and failing services",
  remove: "The stack type and removal",
  git: "A Git source",
  schedules: "Schedules",
  docker: "Networks and Docker volumes",
  patch: "Patches",
  https: "HTTPS domains",
  absence: "Container listings that show a project empty",
};

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const order = (id: string) => Number(id.replace(/^Q/, "").split(" ")[0]);
  const allRows = notes
    .flatMap((item) => item.rows)
    .toSorted((left, right) => order(left.id) - order(right.id) || left.id.localeCompare(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    COMPOSE_HEADING,
    "",
    `Written by \`probes/compose.ts\` (\`mise exec -- pnpm probes:compose\`, or one part at a time with \`mise exec -- node probes/compose.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}. Parts run: ${runs || "none"}. It deploys ${code(WHOAMI)}, ${code(BOX)} and ${code(NGINX)}, clones ${code(GIT_URL)} and ${code(STATIC_URL)}, into Compose services and applications named \`${PREFIX}*\`, and reaches them only through Traefik at \`http://127.0.0.1:${TRAEFIK_PORT}\` with made-up \`.invalid\` hosts. Made-up secrets are replaced with \`canary-<redacted>\` in fixtures. Fixtures are under \`probes/fixtures/compose/<part>/\`. Times are measured from the probe's request unless marked as server time.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...allRows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    ...notes.flatMap((item) =>
      item.sections.flatMap((section) => [
        "",
        `### ${section.name}`,
        "",
        "| Topic | Evidence |",
        "|---|---|",
        ...section.items.map((entry) => `| ${cell(entry.topic)} | ${cell(entry.evidence)} |`),
      ]),
    ),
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

const RUNNERS: Record<Part, (environmentId: string, projectId: string) => Promise<void>> = {
  deploy: deployPart,
  failures: failuresPart,
  remove: removePart,
  git: gitPart,
  schedules: schedulesPart,
  docker: dockerPart,
  patch: patchPart,
  https: httpsPart,
  absence: absencePart,
};

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  canaries.clear();
  plainAnswers.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (swept.projects > 0)
    console.log(`compose probes: removed ${swept.projects} project(s) left by an earlier run.`);
  await removeVolumes([PREFIX], 30_000);
  let failure: unknown;
  try {
    const { projectId, environmentId } = await createProject(part);
    await RUNNERS[part](environmentId, projectId);
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const cleanup = `\`project.all\` returned ${left.projects} project(s), ${left.ownProjects} of them this probe's, and \`tag.all\` ${left.tags} tag(s) (\`${part}/project.all.after-cleanup.json\`, \`${part}/tag.all.after-cleanup.json\`). The final sweep removed ${final.projects} project(s), ${final.composes} Compose service(s) and ${final.applications} application(s). Containers of this part left: ${list(left.containers.map(code))}; volumes named \`${PREFIX}*\` left: ${list(left.volumes.map(code))}; networks: ${list(left.networks.map(code))}; host schedules: ${left.schedules}.`;
  const dirty =
    left.ownProjects +
      left.containers.length +
      left.volumes.length +
      left.networks.length +
      left.schedules >
    0;
  console.log(`compose probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`compose probes: ${part} failed: ${printable(errorText(failure))}`);
    if (failure instanceof Error && failure.stack !== undefined)
      console.error(printable(failure.stack));
    return false;
  }
  const notes: Notes = {
    part,
    date: new Date().toISOString().slice(0, 10),
    version: record.dokployVersion,
    rows,
    sections: [...sections].map(([name, items]) => ({ name, items })),
    cleanup,
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const row of rows) console.log(`compose probes: ${row.id} ${row.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `compose probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  const text = joinResults({ ...readResults(), compose: resultText() });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `compose probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
