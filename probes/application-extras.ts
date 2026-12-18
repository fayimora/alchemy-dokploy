/**
 * Probe the Application features the provider does not cover yet: redirects
 * and BasicAuth, mounts, a Git source, build types, ZIP upload, Swarm
 * settings, stop and start, and the remaining application actions. Writes
 * fixtures under `probes/fixtures/extras/` and the extras section of
 * `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:extras`. It refuses to run unless
 * test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY. It deploys public
 * images and builds public Git repositories into applications named
 * `alchemy-test-*`, reached only through Traefik with made-up `.invalid`
 * hosts and `https` off. It removes everything it made, including leftovers
 * from a run that crashed. Pass section names (for example `mounts git`) to
 * run only those; such a run writes fixtures but not `RESULTS.md`.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import * as DokployApplication from "@distilled.cloud/dokploy/application";
import { CredentialsFromEnv } from "@distilled.cloud/dokploy/Credentials";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { assertTestTarget } from "../test/guard.ts";
import {
  ERROR_KEEP,
  EXTRAS_HEADING,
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

interface Observation {
  readonly topic: string;
  readonly evidence: string;
}

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-";
const DIR = join(FIXTURES_DIR, "extras");
const POLL_MS = 250;
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");

const WHOAMI = "traefik/whoami:v1.11";
const NGINX = "nginx:1.27-alpine";
/** Small public repository whose Dockerfile builds whoami, which serves HTTP on port 80. */
const GIT_URL = "https://github.com/traefik/whoami.git";
const GIT_BRANCH = "master";
/** Small public repository of plain HTML with an `index.html`, for the static builder. */
const STATIC_URL = "https://github.com/mdn/beginner-html-site.git";
const STATIC_BRANCH = "main";
const BUILD_TYPES = [
  "dockerfile",
  "nixpacks",
  "railpack",
  "heroku_buildpacks",
  "paketo_buildpacks",
  "static",
] as const;
const TERMINAL = new Set(["done", "error", "cancelled"]);
const MISSING_ID = `${PREFIX}missing-id`;

const url = process.env.DOKPLOY_URL;
const apiKey = process.env.DOKPLOY_API_KEY;
const record = await assertTestTarget({ url, apiKey });
const client = makeClient(record.origin, apiKey ?? "");
const call = (method: Method, operation: string, input?: Record<string, unknown>) =>
  client.call(method, operation, input);

/** Fail the run when a step the later probes depend on did not succeed. */
const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${message.split("\n")[0]}` : ""}.`,
    );
  }
  return exchange;
};

const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string =>
  writeFixture(exchange, keep, variant, DIR);

const rows: Array<Row> = [];
const sections = new Map<string, Array<Observation>>();
const note = (section: string, topic: string, evidence: string): void => {
  const list = sections.get(section) ?? [];
  list.push({ topic, evidence });
  sections.set(section, list);
};

const fx = (name: string): string => `\`${name}\``;
const code = (value: unknown): string =>
  `\`${typeof value === "string" && value !== "" ? value : JSON.stringify(value)}\``;
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const suffix = (): string => randomBytes(4).toString("hex");
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);
/** What a call answered, in a few words: the status and the body or the error message. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(message.split("\n")[0])}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? "an array" : "an object"}`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
/** Milliseconds between two ISO timestamps written by the server. */
const between = (from: unknown, to: unknown): number | undefined =>
  typeof from === "string" && typeof to === "string"
    ? Date.parse(to) - Date.parse(from)
    : undefined;

/** Poll `read` until `done` holds; return when, the last value and every distinct description. */
const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly describe: (value: T) => string;
  readonly since: number;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<{ ms: number | undefined; last: T; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const value = await input.read();
    const text = input.describe(value);
    if (seen.at(-1) !== text) seen.push(text);
    if (input.done(value)) return { ms: Date.now() - input.since, last: value, seen };
    if (Date.now() > deadline) return { ms: undefined, last: value, seen };
    await sleep(input.intervalMs ?? POLL_MS);
  }
};

// ---------------------------------------------------------------------------
// HTTP through Traefik.

interface HttpAnswer {
  readonly status: number;
  readonly location: string | undefined;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
  readonly body: string;
}

/** GET a path through Traefik with a `Host` header, over a new connection. */
const httpGet = (
  host: string,
  path = "/",
  headers: Record<string, string> = {},
): Promise<HttpAnswer> =>
  new Promise((resolve) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: TRAEFIK_PORT,
        path,
        headers: { host, ...headers },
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
          const location = response.headers.location;
          resolve({
            status: response.statusCode ?? 0,
            location: typeof location === "string" ? location : undefined,
            name: line?.slice("Name: ".length).trim(),
            body,
          });
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: -1, location: undefined, name: undefined, body: "" }));
    req.end();
  });

/** A short description of an answer that holds no server address. */
const describeHttp = (item: HttpAnswer, origin = ""): string => {
  if (item.location !== undefined) {
    return `${item.status} to ${item.location.replace(origin, "")}`;
  }
  if (item.name !== undefined) return `${item.status} ${item.name}`;
  return String(item.status);
};

const basic = (user: string, password: string): Record<string, string> => ({
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
});

const waitForHttp = (
  host: string,
  done: (item: HttpAnswer) => boolean,
  since: number,
  options: { readonly path?: string; readonly headers?: Record<string, string> } = {},
  timeoutMs = 60_000,
) =>
  pollUntil({
    read: () => httpGet(host, options.path, options.headers),
    done,
    describe: (item) => describeHttp(item),
    since,
    timeoutMs,
    intervalMs: 100,
  });

// ---------------------------------------------------------------------------
// Deployment rows, the queue, Swarm tasks and the service.

const DEPLOYMENT_KEEP = [
  "$[].deploymentId",
  "$[].title",
  "$[].description",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].errorMessage",
] as const;

const QUEUE_KEEP = [
  "$[].id",
  "$[].state",
  "$[].data.applicationId",
  "$[].data.titleLog",
  "$[].data.descriptionLog",
  "$[].data.type",
] as const;

const TASK_KEEP = ["$[].name", "$[].state", "$[].currentState", "$[].error"] as const;

const APPLICATION_KEEP = [
  "$.applicationStatus",
  "$.sourceType",
  "$.buildType",
  "$.replicas",
] as const;

interface DeploymentRow {
  readonly deploymentId: string;
  readonly title: unknown;
  readonly description: unknown;
  readonly status: string;
  readonly createdAt: unknown;
  readonly startedAt: unknown;
  readonly finishedAt: unknown;
  readonly errorMessage: unknown;
}

const toRow = (value: unknown): DeploymentRow | undefined => {
  const deploymentId = field(value, "deploymentId");
  if (typeof deploymentId !== "string") return undefined;
  return {
    deploymentId,
    title: field(value, "title"),
    description: field(value, "description"),
    status: String(field(value, "status")),
    createdAt: field(value, "createdAt"),
    startedAt: field(value, "startedAt"),
    finishedAt: field(value, "finishedAt"),
    errorMessage: field(value, "errorMessage"),
  };
};

/** `deployment.all` lists the newest row first. */
const listRows = async (
  applicationId: string,
): Promise<{ exchange: Exchange; rows: ReadonlyArray<DeploymentRow> }> => {
  const exchange = ok(await call("GET", "deployment.all", { applicationId }));
  return {
    exchange,
    rows: asArray(exchange.body)
      .map(toRow)
      .filter((row) => row !== undefined),
  };
};

const rowIds = async (applicationId: string): Promise<Set<string>> =>
  new Set((await listRows(applicationId)).rows.map((row) => row.deploymentId));

interface RowWatch {
  readonly row: DeploymentRow;
  /** Every status, title and description the row was listed with, in order. */
  readonly statuses: ReadonlyArray<string>;
  readonly titles: ReadonlyArray<string>;
  readonly descriptions: ReadonlyArray<string>;
  readonly firstSeen: number;
  readonly finished: number;
  readonly fixtures: ReadonlyArray<string>;
}

/** Poll until a row not in `known` is listed and final. */
const watchRow = async (input: {
  readonly applicationId: string;
  readonly known: ReadonlySet<string>;
  readonly since: number;
  readonly label?: string;
  readonly timeoutMs?: number;
  readonly onRunning?: (row: DeploymentRow) => Promise<void>;
}): Promise<RowWatch> => {
  const statuses: Array<string> = [];
  const titles: Array<string> = [];
  const descriptions: Array<string> = [];
  const fixtures: Array<string> = [];
  let firstSeen: number | undefined;
  let ranHook = false;
  const deadline = Date.now() + (input.timeoutMs ?? 180_000);
  for (;;) {
    const list = await listRows(input.applicationId);
    const ms = Date.now() - input.since;
    const row = list.rows.find((item) => !input.known.has(item.deploymentId));
    if (row !== undefined) {
      firstSeen ??= ms;
      if (statuses.at(-1) !== row.status) statuses.push(row.status);
      if (titles.at(-1) !== String(row.title)) titles.push(String(row.title));
      if (descriptions.at(-1) !== String(row.description)) {
        descriptions.push(String(row.description));
      }
      if (input.label !== undefined && fixtures.length === 0) {
        fixtures.push(fixture(list.exchange, DEPLOYMENT_KEEP, `${input.label}-first-sighting`));
      }
      if (TERMINAL.has(row.status)) {
        if (input.label !== undefined) {
          fixtures.push(fixture(list.exchange, DEPLOYMENT_KEEP, `${input.label}-finished`));
        }
        return { row, statuses, titles, descriptions, firstSeen, finished: ms, fixtures };
      }
      if (!ranHook && input.onRunning !== undefined) {
        ranHook = true;
        await input.onRunning(row);
      }
    }
    if (Date.now() > deadline) throw new Error("a deployment row did not finish in time.");
    await sleep(POLL_MS);
  }
};

interface App {
  readonly applicationId: string;
  readonly appName: string;
}

const deploy = async (
  app: App,
  title: string,
  options: {
    readonly label?: string;
    readonly timeoutMs?: number;
    readonly description?: string;
    readonly onRunning?: (row: DeploymentRow) => Promise<void>;
  } = {},
): Promise<RowWatch & { readonly sent: number }> => {
  const known = await rowIds(app.applicationId);
  const sent = Date.now();
  ok(
    await call("POST", "application.deploy", {
      applicationId: app.applicationId,
      title,
      description: options.description ?? "",
    }),
  );
  const watch = await watchRow({
    applicationId: app.applicationId,
    known,
    since: sent,
    label: options.label,
    timeoutMs: options.timeoutMs,
    onRunning: options.onRunning,
  });
  return { ...watch, sent };
};

interface Task {
  /** The Swarm task id; the field is named `containerId`. */
  readonly id: string;
  readonly state: string;
  readonly currentState: string;
  readonly error: string;
}

const readTasks = async (
  appName: string,
): Promise<{ exchange: Exchange; tasks: ReadonlyArray<Task> }> => {
  const exchange = ok(await call("GET", "docker.getServiceContainersByAppName", { appName }));
  const tasks = asArray(exchange.body).map((task) => ({
    id: String(field(task, "containerId")),
    state: String(field(task, "state")),
    currentState: String(field(task, "currentState")),
    error: String(field(task, "error")).replace(/^Error:$/, ""),
  }));
  return { exchange, tasks };
};

const stateWord = (task: Task): string => task.currentState.split(" ")[0] ?? "";
const isRunning = (task: Task): boolean =>
  task.state === "running" && stateWord(task) === "Running";
const describeTasks = (tasks: ReadonlyArray<Task>): string =>
  tasks.length === 0
    ? "(no task)"
    : tasks
        .map(
          (task) =>
            `${task.state}/${stateWord(task)}${task.error === "" ? "" : ` (${task.error})`}`,
        )
        .join(", ");

interface ServiceView {
  readonly exchange: Exchange;
  readonly exists: boolean;
  readonly forceUpdate: number | undefined;
  readonly image: unknown;
  readonly replicas: unknown;
  readonly updateState: unknown;
  readonly spec: unknown;
}

/** `docker.getConfig` runs `docker inspect` on any name, so the app name reads the service. */
const inspectService = async (appName: string): Promise<ServiceView> => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: appName }));
  const spec = field(exchange.body, "Spec");
  const exists = field(spec, "Name") === appName && field(spec, "TaskTemplate") !== undefined;
  return {
    exchange,
    exists,
    // Docker leaves `ForceUpdate` out while it is 0.
    forceUpdate: exists ? Number(field(spec, "TaskTemplate", "ForceUpdate") ?? 0) : undefined,
    image: field(spec, "TaskTemplate", "ContainerSpec", "Image"),
    replicas: field(spec, "Mode", "Replicated", "Replicas"),
    updateState: field(exchange.body, "UpdateStatus", "State"),
    spec,
  };
};

const TASK_INSPECT_KEEP = [
  "$.Spec.ContainerSpec.Image",
  "$.Spec.ForceUpdate",
  "$.Status.State",
  "$.DesiredState",
] as const;

/** `docker.getConfig` with a task id reads the task: the image it runs and its `ForceUpdate`. */
const taskSpec = async (
  taskId: string,
): Promise<{ exchange: Exchange; forceUpdate: number; image: unknown }> => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: taskId }));
  return {
    exchange,
    forceUpdate: Number(field(exchange.body, "Spec", "ForceUpdate") ?? 0),
    image: field(exchange.body, "Spec", "ContainerSpec", "Image"),
  };
};

/** The spec of the running task with the highest `ForceUpdate`, if any task runs. */
const runningTaskSpec = async (
  appName: string,
): Promise<{ exchange: Exchange; forceUpdate: number; image: unknown } | undefined> => {
  const { tasks } = await readTasks(appName);
  let newest: { exchange: Exchange; forceUpdate: number; image: unknown } | undefined;
  for (const task of tasks.filter(isRunning)) {
    const spec = await taskSpec(task.id);
    if (newest === undefined || spec.forceUpdate > newest.forceUpdate) newest = spec;
  }
  return newest;
};

/**
 * Wait until a task of the service's current spec runs: what the provider's
 * waiter treats as a finished rollout. When `docker.getConfig` with the app
 * name does not return the service (a built image of the same name shadows
 * it), the current spec is taken to be the highest `ForceUpdate` among the
 * tasks.
 */
const waitForRollout = async (
  appName: string,
  since: number,
  timeoutMs = 90_000,
): Promise<{
  ms: number | undefined;
  service: ServiceView;
  /** Whether the service itself could be read. */
  readable: boolean;
  seen: ReadonlyArray<string>;
}> => {
  let service = await inspectService(appName);
  const result = await pollUntil({
    read: async () => {
      service = await inspectService(appName);
      const { tasks } = await readTasks(appName);
      const specs = await Promise.all(tasks.map((task) => taskSpec(task.id)));
      const expected = service.exists
        ? service.forceUpdate
        : Math.max(-1, ...specs.map((spec) => spec.forceUpdate));
      const current = tasks.some(
        (task, index) => isRunning(task) && specs[index]?.forceUpdate === expected,
      );
      return { tasks, current };
    },
    done: (value) => value.current,
    describe: (value) => describeTasks(value.tasks.filter((task) => task.state === "running")),
    since,
    timeoutMs,
    intervalMs: 1_000,
  });
  return { ms: result.ms, service, readable: service.exists, seen: result.seen };
};

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g;

/** Log lines that match `pattern`, with any line holding an IP address other than loopback left out. */
const logLines = async (
  deploymentId: string,
  pattern: RegExp,
): Promise<{ exchange: Exchange; lines: ReadonlyArray<string>; total: number }> => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const all = (typeof exchange.body === "string" ? exchange.body : "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const lines = all
    .filter((line) => [...line.matchAll(IPV4)].every((match) => match[0] === "127.0.0.1"))
    .filter((line) => pattern.test(line))
    .map((line) => (line.length > 160 ? `${line.slice(0, 160)}…` : line));
  return { exchange, lines, total: all.length };
};

// ---------------------------------------------------------------------------
// Set-up and clean-up.

/** Swarm service names of every application this run created, checked after clean-up. */
const createdAppNames: Array<string> = [];

const createApp = async (environmentId: string, name: string): Promise<App> => {
  const created = ok(
    await call("POST", "application.create", {
      name,
      appName: name,
      environmentId,
      description: "extras probe",
    }),
  );
  const app = {
    applicationId: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
  createdAppNames.push(app.appName);
  return app;
};

const createDockerApp = async (
  environmentId: string,
  name: string,
  dockerImage: string,
  settings: Record<string, unknown> = {},
): Promise<App> => {
  const app = await createApp(environmentId, name);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId: app.applicationId,
      dockerImage,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  if (Object.keys(settings).length > 0) {
    ok(await call("POST", "application.update", { applicationId: app.applicationId, ...settings }));
  }
  return app;
};

const saveGit = (applicationId: string, customGitUrl: string, customGitBranch: string) =>
  call("POST", "application.saveGitProvider", {
    applicationId,
    customGitUrl,
    customGitBranch,
    customGitBuildPath: "/",
    watchPaths: [],
    enableSubmodules: false,
  });

const saveBuildType = (
  applicationId: string,
  buildType: string,
  extra: Record<string, unknown> = {},
) =>
  call("POST", "application.saveBuildType", {
    applicationId,
    buildType,
    dockerfile: "Dockerfile",
    dockerContextPath: null,
    dockerBuildStage: null,
    herokuVersion: null,
    railpackVersion: null,
    publishDirectory: null,
    isStaticSpa: false,
    ...extra,
  });

/** Add a made-up `.invalid` host served on port 80 and wait until Traefik routes it. */
const addDomain = async (applicationId: string, label: string): Promise<string> => {
  const host = `${PREFIX}${label}-${suffix()}.invalid`;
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
  return host;
};

/** Drop waiting jobs, let a running one finish, then delete the application. */
const deleteApp = async (applicationId: string): Promise<Exchange> => {
  await call("POST", "application.cleanQueues", { applicationId });
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const list = await call("GET", "deployment.all", { applicationId });
    if (!asArray(list.body).some((row) => field(row, "status") === "running")) break;
    await sleep(1_000);
  }
  return call("POST", "application.delete", { applicationId });
};

// Leftovers from a crashed run: every project and tag whose name starts with `alchemy-test-`.
const sweep = async (): Promise<{ projects: number; applications: number; tags: number }> => {
  let projects = 0;
  let applications = 0;
  let tags = 0;
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name !== "string" || !name.startsWith(PREFIX) || typeof projectId !== "string") {
      continue;
    }
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const application of asArray(field(environment, "applications"))) {
        const applicationId = field(application, "applicationId");
        if (typeof applicationId === "string") {
          await deleteApp(applicationId);
          applications++;
        }
      }
    }
    await call("POST", "project.remove", { projectId });
    projects++;
  }
  for (const tag of asArray((await call("GET", "tag.all")).body)) {
    const name = field(tag, "name");
    const tagId = field(tag, "tagId");
    if (typeof name === "string" && name.startsWith(PREFIX) && typeof tagId === "string") {
      await call("POST", "tag.remove", { tagId });
      tags++;
    }
  }
  return { projects, applications, tags };
};

const probeVolumes = async (): Promise<ReadonlyArray<string>> =>
  asArray((await call("GET", "dockerVolume.getVolumes")).body)
    .map((volume) => String(field(volume, "Name")))
    .filter((name) => name.startsWith(PREFIX));

/** Remove the named volumes this script made; a volume stays in use until its tasks are gone. */
const removeVolumes = async (): Promise<ReadonlyArray<string>> => {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const left = await probeVolumes();
    if (left.length === 0 || Date.now() > deadline) return left;
    for (const volumeName of left) {
      await call("POST", "dockerVolume.removeVolume", { volumeName });
    }
    await sleep(2_000);
  }
};

/** What each `one`, `update` and `delete` answers for an id that names nothing. */
const missingIds = async (
  cases: ReadonlyArray<readonly [Method, string, Record<string, unknown>]>,
): Promise<string> => {
  const answers: Array<string> = [];
  for (const [method, operation, input] of cases) {
    const exchange = await call(method, operation, input);
    answers.push(
      `\`${operation}\` ${answer(exchange)} (${fx(fixture(exchange, ERROR_KEEP, "not-found"))})`,
    );
  }
  return answers.join("; ");
};

// ---------------------------------------------------------------------------
// Probe 16: redirects and BasicAuth.

const REDIRECT_KEEP = [
  "$.redirectId",
  "$.regex",
  "$.replacement",
  "$.permanent",
  "$.uniqueConfigKey",
  "$.createdAt",
  "$.applicationId",
] as const;

const SECURITY_KEEP = [
  "$.securityId",
  "$.username",
  "$.password",
  "$.createdAt",
  "$.applicationId",
] as const;

const APP_EXTRAS_KEEP = [
  ...REDIRECT_KEEP.map((path) => path.replace("$.", "$.redirects[].")),
  ...SECURITY_KEEP.map((path) => path.replace("$.", "$.security[].")),
] as const;

const probe16 = async (environmentId: string): Promise<{ app: App; host: string }> => {
  const app = await createDockerApp(environmentId, `${PREFIX}auth`, WHOAMI, {
    env: "WHOAMI_NAME=alchemy-test-auth",
  });
  const { applicationId } = app;
  const host = await addDomain(applicationId, "auth");
  const first = await deploy(app, `${PREFIX}auth-first`);
  await waitForRollout(app.appName, first.sent);
  await waitForHttp(host, (item) => item.name === "alchemy-test-auth", Date.now());
  const rowsBefore = (await rowIds(applicationId)).size;
  const origin = `http://${host}`;
  const describe = (item: HttpAnswer): string => describeHttp(item, origin);

  // Redirect.
  const regex = `^http://${host.replaceAll(".", "\\.")}/old/(.*)`;
  const createSent = Date.now();
  const created = ok(
    await call("POST", "redirects.create", {
      applicationId,
      regex,
      replacement: `${origin}/new/$1`,
      permanent: false,
    }),
  );
  const createFixture = fixture(created, ["$"]);
  const served = await pollUntil({
    read: () => httpGet(host, "/old/x"),
    done: (item) => item.location?.endsWith("/new/x") === true,
    describe,
    since: createSent,
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const withRedirect = ok(await call("GET", "application.one", { applicationId }));
  const withRedirectFixture = fixture(withRedirect, APP_EXTRAS_KEEP, "with-redirect");
  const redirectRow = asArray(field(withRedirect.body, "redirects")).find(
    (item) => field(item, "regex") === regex,
  );
  const redirectId = stringField(redirectRow, "redirectId");
  const redirectOne = ok(await call("GET", "redirects.one", { redirectId }));
  const redirectOneFixture = fixture(redirectOne, REDIRECT_KEEP);

  const updateSent = Date.now();
  const updated = ok(
    await call("POST", "redirects.update", {
      redirectId,
      regex,
      replacement: `${origin}/newer/$1`,
      permanent: true,
    }),
  );
  const updateFixture = fixture(updated, REDIRECT_KEEP);
  const servedUpdate = await pollUntil({
    read: () => httpGet(host, "/old/x"),
    done: (item) => item.location?.endsWith("/newer/x") === true,
    describe,
    since: updateSent,
    timeoutMs: 30_000,
    intervalMs: 100,
  });

  const deleteSent = Date.now();
  const deleted = ok(await call("POST", "redirects.delete", { redirectId }));
  const deleteFixture = fixture(deleted, REDIRECT_KEEP);
  const servedDelete = await pollUntil({
    read: () => httpGet(host, "/old/x"),
    done: (item) => item.location === undefined && item.status === 200,
    describe,
    since: deleteSent,
    timeoutMs: 30_000,
    intervalMs: 100,
  });
  const redirectMissing = await missingIds([
    ["GET", "redirects.one", { redirectId: MISSING_ID }],
    [
      "POST",
      "redirects.update",
      { redirectId: MISSING_ID, regex, replacement: origin, permanent: false },
    ],
    ["POST", "redirects.delete", { redirectId: MISSING_ID }],
  ]);

  // BasicAuth.
  const username = `${PREFIX}user`;
  const password = makeCanary();
  const securitySent = Date.now();
  const securityCreated = ok(
    await call("POST", "security.create", { applicationId, username, password }),
  );
  const securityCreateFixture = fixture(securityCreated, ["$"]);
  const locked = await waitForHttp(host, (item) => item.status === 401, securitySent);
  const unlocked = await httpGet(host, "/", basic(username, password));
  const withSecurity = ok(await call("GET", "application.one", { applicationId }));
  const withSecurityFixture = fixture(withSecurity, APP_EXTRAS_KEEP, "with-security");
  const securityRow = asArray(field(withSecurity.body, "security")).find(
    (item) => field(item, "username") === username,
  );
  const securityId = stringField(securityRow, "securityId");
  const readPassword = field(securityRow, "password");
  const securityOne = ok(await call("GET", "security.one", { securityId }));
  const securityOneFixture = fixture(securityOne, SECURITY_KEEP);

  const newPassword = makeCanary();
  const securityUpdateSent = Date.now();
  const securityUpdated = ok(
    await call("POST", "security.update", { securityId, username, password: newPassword }),
  );
  const securityUpdateFixture = fixture(securityUpdated, SECURITY_KEEP);
  const newAccepted = await waitForHttp(
    host,
    (item) => item.status === 200,
    securityUpdateSent,
    { headers: basic(username, newPassword) },
    30_000,
  );
  const oldRefused = await httpGet(host, "/", basic(username, password));
  const securityAfterUpdate = ok(await call("GET", "security.one", { securityId }));
  fixture(securityAfterUpdate, SECURITY_KEEP, "after-update");

  const securityDeleteSent = Date.now();
  const securityDeleted = ok(await call("POST", "security.delete", { securityId }));
  const securityDeleteFixture = fixture(securityDeleted, SECURITY_KEEP);
  const open = await waitForHttp(host, (item) => item.status === 200, securityDeleteSent);
  const securityMissing = await missingIds([
    ["GET", "security.one", { securityId: MISSING_ID }],
    ["POST", "security.update", { securityId: MISSING_ID, username, password: makeCanary() }],
    ["POST", "security.delete", { securityId: MISSING_ID }],
  ]);
  const rowsAfter = (await rowIds(applicationId)).size;

  const live =
    served.ms !== undefined &&
    servedUpdate.ms !== undefined &&
    servedDelete.ms !== undefined &&
    locked.ms !== undefined &&
    newAccepted.ms !== undefined &&
    open.ms !== undefined;
  rows.push({
    id: "16",
    claim:
      "Redirects and BasicAuth on a running application with a domain take effect in Traefik as soon as `create`, `update` and `delete` return, with no deploy; `create` returns no id, so the new row is found through `application.one`.",
    verdict:
      live && rowsAfter === rowsBefore
        ? "confirmed"
        : served.ms !== undefined
          ? "partly"
          : "refuted",
    evidence:
      `\`redirects.create\` answered ${answer(created)} (${fx(createFixture)}); \`GET /old/x\` then answered ${served.seen.join(", then ")} (first redirect after ${seconds(served.ms)}). ` +
      `The new row, with its \`redirectId\`, appears only under \`redirects\` in \`application.one\` (${fx(withRedirectFixture)}); \`redirects.one\` returns it (${fx(redirectOneFixture)}). ` +
      `\`redirects.update\` to a new replacement with \`permanent\` true answered ${answer(updated)} (${fx(updateFixture)}); Traefik answered ${servedUpdate.seen.join(", then ")} after ${seconds(servedUpdate.ms)}. ` +
      `\`redirects.delete\` answered ${answer(deleted)} (${fx(deleteFixture)}); Traefik answered ${servedDelete.seen.join(", then ")} after ${seconds(servedDelete.ms)}. ` +
      `\`security.create\` answered ${answer(securityCreated)} (${fx(securityCreateFixture)}); \`GET /\` answered ${locked.seen.join(", then ")} (401 after ${seconds(locked.ms)}), and with the credentials ${describeHttp(unlocked)}. ` +
      `The row appears only under \`security\` in \`application.one\` (${fx(withSecurityFixture)}) and in \`security.one\` (${fx(securityOneFixture)}). ` +
      `\`security.update\` with a new password answered ${answer(securityUpdated)} (${fx(securityUpdateFixture)}); the new password was accepted after ${seconds(newAccepted.ms)} and the old one then got ${describeHttp(oldRefused)}. ` +
      `\`security.delete\` answered ${answer(securityDeleted)} (${fx(securityDeleteFixture)}); \`GET /\` without credentials answered ${open.seen.join(", then ")} after ${seconds(open.ms)}. ` +
      `The application had ${rowsBefore} deployment row(s) before and ${rowsAfter} after.`,
  });
  note(
    "BasicAuth and redirects",
    "Password in reads",
    `\`application.one\` and \`security.one\` return the BasicAuth password ${readPassword === password ? "in plain text, exactly as sent" : `as ${code(typeof readPassword)}, not as sent`}, and \`security.delete\` returns it in the deleted row (${fx(withSecurityFixture)}, ${fx(securityOneFixture)}, ${fx(securityDeleteFixture)}; the made-up password is replaced with \`canary-<redacted>\`). From source: the row stores the password as sent, and only the Traefik middleware file holds a bcrypt hash.`,
  );
  note(
    "BasicAuth and redirects",
    "Return values",
    `\`redirects.create\` and \`security.create\` return ${code(created.body)} and ${code(securityCreated.body)}: no id. \`redirects.update\` and \`redirects.delete\` return the row; \`security.update\` answered ${answer(securityUpdated)} and \`security.delete\` ${answer(securityDeleted)}.`,
  );
  note(
    "BasicAuth and redirects",
    "Ids that name nothing",
    `${redirectMissing}; ${securityMissing}.`,
  );
  note(
    "BasicAuth and redirects",
    "One middleware per application",
    "From source: every BasicAuth row of an application adds a user to the one middleware `auth-<appName>`, and `security.update` removes the user by name and adds it again. Two rows with the same username share a middleware entry, so deleting one removes both users from Traefik while the other row stays.",
  );
  return { app, host };
};

// ---------------------------------------------------------------------------
// Mounts.

const MOUNT_KEEP = [
  "$.mountId",
  "$.type",
  "$.hostPath",
  "$.volumeName",
  "$.filePath",
  "$.content",
  "$.serviceType",
  "$.mountPath",
  "$.applicationId",
  "$.application.appName",
] as const;

const SERVICE_MOUNT_KEEP = [
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.Mounts",
  "$.Spec.TaskTemplate.Placement",
] as const;

interface MountView {
  readonly type: string;
  readonly source: string;
  readonly target: string;
}

const serviceMounts = (view: ServiceView): ReadonlyArray<MountView> =>
  asArray(field(view.spec, "TaskTemplate", "ContainerSpec", "Mounts")).map((mount) => ({
    type: String(field(mount, "Type")),
    source: String(field(mount, "Source")),
    target: String(field(mount, "Target")),
  }));

const describeMounts = (view: ServiceView): string => {
  const mounts = serviceMounts(view);
  const placement = field(view.spec, "TaskTemplate", "Placement", "Constraints");
  return `${mounts.length === 0 ? "no mounts" : mounts.map((mount) => `${mount.type} ${mount.source} on ${mount.target}`).join(", ")}; placement constraints ${code(placement ?? [])}`;
};

const mountProbe = async (environmentId: string): Promise<void> => {
  const app = await createDockerApp(environmentId, `${PREFIX}mount`, NGINX);
  const { applicationId, appName } = app;
  const host = await addDomain(applicationId, "mount");
  const first = await deploy(app, `${PREFIX}mount-first`);
  await waitForRollout(appName, first.sent);
  await waitForHttp(host, (item) => item.status === 200, Date.now());
  const before = await inspectService(appName);
  const beforeFixture = fixture(before.exchange, SERVICE_MOUNT_KEEP, "mount-before");
  const fileBefore = await httpGet(host, "/file.txt");

  const contentV1 = `${PREFIX}file-v1-${suffix()}`;
  const contentV2 = `${PREFIX}file-v2-${suffix()}`;
  const volumeName = `${PREFIX}volume-${suffix()}`;
  const filesDir = `/etc/dokploy/applications/${appName}/files`;
  const fileCreated = ok(
    await call("POST", "mounts.create", {
      serviceId: applicationId,
      serviceType: "application",
      type: "file",
      filePath: "alchemy-test.txt",
      content: contentV1,
      mountPath: "/usr/share/nginx/html/file.txt",
    }),
  );
  const fileCreateFixture = fixture(fileCreated, MOUNT_KEEP, "file");
  const fileId = stringField(fileCreated.body, "mountId");
  const volumeCreated = ok(
    await call("POST", "mounts.create", {
      serviceId: applicationId,
      serviceType: "application",
      type: "volume",
      volumeName,
      mountPath: "/data",
    }),
  );
  const volumeCreateFixture = fixture(volumeCreated, MOUNT_KEEP, "volume");
  const volumeId = stringField(volumeCreated.body, "mountId");
  // The file mount's own directory on the host, so the bind source exists and holds a known file.
  const bindCreated = ok(
    await call("POST", "mounts.create", {
      serviceId: applicationId,
      serviceType: "application",
      type: "bind",
      hostPath: filesDir,
      mountPath: "/usr/share/nginx/html/bind",
    }),
  );
  const bindCreateFixture = fixture(bindCreated, MOUNT_KEEP, "bind");
  const bindId = stringField(bindCreated.body, "mountId");
  const noPath = await call("POST", "mounts.create", {
    serviceId: applicationId,
    serviceType: "application",
    type: "file",
    content: "x",
    mountPath: "/x",
  });
  const noPathFixture = fixture(noPath, ERROR_KEEP, "file-without-path");

  const afterCreate = await inspectService(appName);
  const afterCreateFixture = fixture(
    afterCreate.exchange,
    SERVICE_MOUNT_KEEP,
    "mount-after-create",
  );
  const fileAfterCreate = await httpGet(host, "/file.txt");
  const withMounts = ok(await call("GET", "application.one", { applicationId }));
  const withMountsFixture = fixture(
    withMounts,
    MOUNT_KEEP.map((path) => path.replace("$.", "$.mounts[].")),
    "with-mounts",
  );
  const mountCount = asArray(field(withMounts.body, "mounts")).length;
  const fileOne = ok(await call("GET", "mounts.one", { mountId: fileId }));
  const fileOneFixture = fixture(fileOne, MOUNT_KEEP, "file");
  const listed = ok(
    await call("GET", "mounts.listByServiceId", {
      serviceId: applicationId,
      serviceType: "application",
    }),
  );
  const listedFixture = fixture(
    listed,
    MOUNT_KEEP.map((path) => path.replace("$.", "$[].")),
  );
  const fileContent = ok(await call("GET", "mounts.readFileContent", { mountId: fileId }));
  const fileContentFixture = fixture(fileContent, ["$"], "file");

  const applied = await deploy(app, `${PREFIX}mount-apply`);
  const appliedRollout = await waitForRollout(appName, applied.sent);
  const afterDeploy = await inspectService(appName);
  const afterDeployFixture = fixture(
    afterDeploy.exchange,
    SERVICE_MOUNT_KEEP,
    "mount-after-deploy",
  );
  const fileServed = await waitForHttp(
    host,
    (item) => item.body.trim() === contentV1,
    applied.sent,
    { path: "/file.txt" },
    30_000,
  );
  const bindServed = await httpGet(host, "/bind/alchemy-test.txt");

  // Changes with no deploy.
  const fileUpdateSent = Date.now();
  const fileUpdated = ok(
    await call("POST", "mounts.update", { mountId: fileId, content: contentV2 }),
  );
  const fileUpdateFixture = fixture(fileUpdated, MOUNT_KEEP, "file");
  const fileUpdateServed = await waitForHttp(
    host,
    (item) => item.body.trim() === contentV2,
    fileUpdateSent,
    { path: "/file.txt" },
    10_000,
  );
  const contentAfterUpdate = ok(await call("GET", "mounts.readFileContent", { mountId: fileId }));
  const volumeUpdated = ok(
    await call("POST", "mounts.update", { mountId: volumeId, mountPath: "/data2" }),
  );
  const volumeUpdateFixture = fixture(volumeUpdated, MOUNT_KEEP, "volume");
  const afterUpdate = await inspectService(appName);
  const afterUpdateFixture = fixture(
    afterUpdate.exchange,
    SERVICE_MOUNT_KEEP,
    "mount-after-update",
  );

  const bindRemoved = ok(await call("POST", "mounts.remove", { mountId: bindId }));
  const bindRemoveFixture = fixture(bindRemoved, MOUNT_KEEP, "bind");
  const fileRemoved = ok(await call("POST", "mounts.remove", { mountId: fileId }));
  const fileRemoveFixture = fixture(fileRemoved, MOUNT_KEEP, "file");
  await sleep(2_000);
  const afterRemove = await inspectService(appName);
  const afterRemoveFixture = fixture(
    afterRemove.exchange,
    SERVICE_MOUNT_KEEP,
    "mount-after-remove",
  );
  const fileAfterRemove = await httpGet(host, "/file.txt");
  const bindAfterRemove = await httpGet(host, "/bind/alchemy-test.txt");

  const second = await deploy(app, `${PREFIX}mount-second`);
  await waitForRollout(appName, second.sent);
  const afterSecond = await inspectService(appName);
  const afterSecondFixture = fixture(
    afterSecond.exchange,
    SERVICE_MOUNT_KEEP,
    "mount-after-second-deploy",
  );
  const fileGone = await waitForHttp(
    host,
    (item) => item.status === 404,
    second.sent,
    { path: "/file.txt" },
    30_000,
  );
  await deleteApp(applicationId);
  const volumeKept = (await probeVolumes()).includes(volumeName);
  const missing = await missingIds([
    ["GET", "mounts.one", { mountId: MISSING_ID }],
    ["POST", "mounts.update", { mountId: MISSING_ID, mountPath: "/x" }],
    ["POST", "mounts.remove", { mountId: MISSING_ID }],
    ["GET", "mounts.readFileContent", { mountId: MISSING_ID }],
  ]);

  const section = "Mounts";
  note(
    section,
    "`mounts.create`",
    `Answers 200 with the new row, \`mountId\` included, for each type: file (${fx(fileCreateFixture)}), volume (${fx(volumeCreateFixture)}), bind (${fx(bindCreateFixture)}). A file mount without \`filePath\` answered ${answer(noPath)} (${fx(noPathFixture)}). \`application.one\` then listed ${mountCount} row(s) under \`mounts\` (${fx(withMountsFixture)}); \`mounts.one\` returns the row with \`content\` and a nested \`application\` holding \`appName\` and \`serverId\` (${fx(fileOneFixture)}); \`mounts.listByServiceId\` returns the rows (${fx(listedFixture)}).`,
  );
  note(
    section,
    "Applied only by a deploy",
    `Before the mounts the running service had ${describeMounts(before)} (${fx(beforeFixture)}). Right after the three \`mounts.create\` calls it still had ${describeMounts(afterCreate)}, \`ForceUpdate\` ${code(afterCreate.forceUpdate)} as before (${fx(afterCreateFixture)}), and \`GET /file.txt\` answered ${describeHttp(fileAfterCreate)} (before: ${describeHttp(fileBefore)}). After the next deploy (row ${code(applied.row.status)}, new task running after ${seconds(appliedRollout.ms)}) it had ${describeMounts(afterDeploy)} (${fx(afterDeployFixture)}); \`GET /file.txt\` answered the file content after ${seconds(fileServed.ms)}, and \`GET /bind/alchemy-test.txt\` through the bind mount answered ${afterDeploy.exists ? (bindServed.body.trim() === contentV1 ? "the same content" : describeHttp(bindServed)) : "nothing"}. From source: any mount makes Dokploy pin the service to \`node.role==manager\` unless \`placementSwarm\` is set.`,
  );
  note(
    section,
    "File mount content",
    `The content is stored in the row's \`content\` column and written to \`${filesDir.replace(appName, "<appName>")}/<filePath>\` on the server when the row is created or updated; the service bind-mounts that file. \`mounts.readFileContent\` reads the file from disk and answered ${fileContent.body === contentV1 ? "the content as sent" : code(fileContent.body)} (${fx(fileContentFixture)}); \`mounts.one\` and \`application.one\` return \`content\` too, so whatever a file mount holds comes back in plain text on every read. \`mounts.update\` of the content answered ${answer(fileUpdated)}, the row (${fx(fileUpdateFixture)}), and the running container served the new content ${fileUpdateServed.ms === undefined ? "not within 10 s" : `after ${seconds(fileUpdateServed.ms)}, with no deploy`}; \`mounts.readFileContent\` then returned ${contentAfterUpdate.body === contentV2 ? "the new content" : code(contentAfterUpdate.body)}.`,
  );
  note(
    section,
    "`mounts.update` and `mounts.remove`",
    `\`mounts.update\` of the volume's \`mountPath\` answered ${answer(volumeUpdated)} (${fx(volumeUpdateFixture)}), and the service still had ${describeMounts(afterUpdate)} (${fx(afterUpdateFixture)}). \`mounts.remove\` answers 200 with the deleted row (${fx(bindRemoveFixture)}, ${fx(fileRemoveFixture)}); afterwards the service still had ${describeMounts(afterRemove)} (${fx(afterRemoveFixture)}), \`GET /file.txt\` answered ${fileAfterRemove.body.trim() === contentV2 ? "200 with the old content" : describeHttp(fileAfterRemove)} and \`GET /bind/alchemy-test.txt\` ${bindAfterRemove.body.trim() === contentV2 ? "200 with the old content" : describeHttp(bindAfterRemove)}. Only the next deploy applied both: ${describeMounts(afterSecond)} (${fx(afterSecondFixture)}), and \`GET /file.txt\` answered ${fileGone.seen.join(", then ")}. Removing a file mount deletes its file on the server at once: the directory bind no longer shows it, while the running container's single-file bind keeps serving the deleted file until the deploy.`,
  );
  note(section, "Ids that name nothing", `${missing}.`);
  note(
    section,
    "Volumes outlive the application",
    `After \`application.delete\` the named volume ${volumeKept ? "was still listed by `dockerVolume.getVolumes`: deleting an application removes its Swarm service, not its volumes" : "was gone too"}. This script removes them with \`dockerVolume.removeVolume\` once the service is gone.`,
  );
};

// ---------------------------------------------------------------------------
// Git source and killBuild.

/** `docker.getConfig` with an app name: a service has `Spec.Name`, an image `RepoTags`. */
const BY_NAME_KEEP = ["$.Spec.Name", "$.RepoTags", "$.Config.Image"] as const;

const GIT_APP_KEEP = [
  "$.sourceType",
  "$.customGitUrl",
  "$.customGitBranch",
  "$.customGitBuildPath",
  "$.buildType",
  "$.dockerfile",
  "$.dockerContextPath",
  "$.applicationStatus",
] as const;

const gitProbe = async (environmentId: string): Promise<void> => {
  const app = await createApp(environmentId, `${PREFIX}git`);
  const { applicationId, appName } = app;
  const saved = ok(await saveGit(applicationId, GIT_URL, GIT_BRANCH));
  const savedFixture = fixture(saved, ["$"]);
  const buildType = ok(await saveBuildType(applicationId, "dockerfile"));
  const buildTypeFixture = fixture(buildType, ["$"], "dockerfile");
  ok(
    await call("POST", "application.update", {
      applicationId,
      env: "WHOAMI_NAME=alchemy-test-git",
    }),
  );
  const host = await addDomain(applicationId, "git");
  const one = ok(await call("GET", "application.one", { applicationId }));
  const oneFixture = fixture(one, GIT_APP_KEEP, "git");

  const title = `${PREFIX}git-${suffix()}`;
  const description = `${PREFIX}git-description-${suffix()}`;
  const build = await deploy(app, title, { label: "git", description, timeoutMs: 600_000 });
  const rollout = await waitForRollout(appName, build.sent);
  const byName = await inspectService(appName);
  const byNameFixture = fixture(byName.exchange, BY_NAME_KEEP, "git-app-name");
  const repoTags = field(byName.exchange.body, "RepoTags");
  const running = await runningTaskSpec(appName);
  const runningFixture =
    running === undefined
      ? "no task"
      : fx(fixture(running.exchange, TASK_INSPECT_KEEP, "git-task"));
  const { exchange: tasksExchange, tasks } = await readTasks(appName);
  const tasksFixture = fixture(tasksExchange, TASK_KEEP, "git");
  const served = await waitForHttp(host, (item) => item.name === "alchemy-test-git", Date.now());
  const log = await logLines(
    build.row.deploymentId,
    /Cloning|cloned|naming to|writing image|❌|error/i,
  );
  const logFixture = fixture(log.exchange, []);
  const kept = build.titles[0] === title;
  const finalTitle = String(build.row.title);
  const finalDescription = String(build.row.description);

  // `redeploy` rebuilds from the code already cloned.
  const redeployTitle = `${PREFIX}git-redeploy-${suffix()}`;
  const knownBeforeRedeploy = await rowIds(applicationId);
  const redeploySent = Date.now();
  const redeployed = ok(
    await call("POST", "application.redeploy", { applicationId, title: redeployTitle }),
  );
  const redeployFixture = fixture(redeployed, ["$"], "git");
  const rebuild = await watchRow({
    applicationId,
    known: knownBeforeRedeploy,
    since: redeploySent,
    label: "git-redeploy",
    timeoutMs: 600_000,
  });
  const rebuildLog = await logLines(rebuild.row.deploymentId, /Cloning/i);
  await waitForRollout(appName, redeploySent);

  // `killBuild` during a build that cannot use the cache.
  ok(await call("POST", "application.update", { applicationId, cleanCache: true }));
  const beforeKill = await runningTaskSpec(appName);
  let killed: Exchange | undefined;
  let killedAt = 0;
  const killTitle = `${PREFIX}git-kill-${suffix()}`;
  const kill = await deploy(app, killTitle, {
    label: "git-kill",
    timeoutMs: 600_000,
    onRunning: async () => {
      await sleep(8_000);
      killedAt = Date.now();
      killed = await call("POST", "application.killBuild", { applicationId });
    },
  });
  const killFixture =
    killed === undefined ? "not sent" : fx(fixture(killed, ["$"], "during-build"));
  const afterKill = await runningTaskSpec(appName);
  const killApp = ok(await call("GET", "application.one", { applicationId }));
  const killAppFixture = fixture(killApp, APPLICATION_KEEP, "after-kill-build");
  const killLog = await logLines(
    kill.row.deploymentId,
    /❌|error|interrupt|signal|canceled|cancelled/i,
  );
  ok(await call("POST", "application.update", { applicationId, cleanCache: false }));

  // A branch that does not exist.
  ok(await saveGit(applicationId, GIT_URL, `${PREFIX}no-such-branch`));
  const badBranch = await deploy(app, `${PREFIX}git-bad-branch`, { label: "git-bad-branch" });
  const badLog = await logLines(badBranch.row.deploymentId, /❌|error|fatal|not found/i);
  const afterBad = await runningTaskSpec(appName);

  const section = "Git source";
  note(
    section,
    "Repository",
    `${code(GIT_URL)} on ${code(GIT_BRANCH)}: whoami's own repository. Its Dockerfile builds the Go binary in \`golang:1-alpine\` and copies it into \`scratch\`, which serves HTTP on port 80 and prints \`WHOAMI_NAME\`, the same server the other probes deploy from Docker Hub, so the same Traefik checks apply. The public HTTPS \`customGit\` path needs no Git provider: \`application.saveGitProvider\` with \`customGitUrl\`, \`customGitBranch\`, \`customGitBuildPath\`, \`watchPaths\` and \`enableSubmodules\` answered ${answer(saved)} (${fx(savedFixture)}) and set \`sourceType\` \`git\` (${fx(oneFixture)}); \`application.saveBuildType\` answered ${answer(buildType)} (${fx(buildTypeFixture)}).`,
  );
  rows.push({
    id: "5 (Git)",
    claim:
      "The `title` and `description` sent with a Git-source `application.deploy` stay on the deployment row it creates.",
    verdict: kept && finalTitle === title ? "confirmed" : kept ? "partly" : "refuted",
    evidence: `While the build ran the row was listed with title ${build.titles.map(code).join(" then ")} and description ${build.descriptions.map(code).join(" then ")}; it ended ${code(build.row.status)} with title ${finalTitle === title ? "as sent" : "replaced by the commit message"} and description ${finalDescription.startsWith("Commit: ") ? "`Commit: <hash>`" : code(finalDescription)} (${build.fixtures.map(fx).join(", ")}). From source: after a non-Docker build, whether it succeeded or failed, \`deployApplication\` reads \`git log -1\` in the cloned code and overwrites \`title\` with the commit message and \`description\` with \`Commit: <hash>\`. \`application.redeploy\` (no clone) kept its title: ${rebuild.titles.map(code).join(" then ")} (${rebuild.fixtures.map(fx).join(", ")}).`,
  });
  note(
    section,
    "Commit info",
    `The deployment row has no commit fields; the commit shows only in the overwritten \`title\` and \`description\`. The deploy log has ${log.total} lines; the clone and image lines are ${log.lines.slice(0, 4).map(code).join(", ") || "none"} (${fx(logFixture)}; the log text is not stored).`,
  );
  note(
    section,
    "Waiter evidence",
    `Once the build has tagged the image \`<appName>:latest\`, \`docker.getConfig\` with the app name no longer returns the Swarm service: \`docker inspect\` finds the image first and answers with it (\`RepoTags\` ${code(repoTags)}, no \`Spec\`; ${fx(byNameFixture)}${asArray(repoTags).length > 1 ? "; the other tags are images built by earlier runs of this probe, whose applications are deleted" : ""}). So for every non-Docker source the service's spec, \`ForceUpdate\` and \`UpdateStatus\` cannot be read this way, and the input regex (\`^[a-zA-Z0-9.\\-_]+$\`) rules out \`--type service\`. The tasks still read as for a Docker source: ${describeTasks(tasks)} (${fx(tasksFixture)}), and \`docker.getConfig\` with the running task's id gives image ${code(running?.image)} and \`ForceUpdate\` ${code(running?.forceUpdate)} (${runningFixture}). The image name is \`<appName>:latest\` for every build, so only \`ForceUpdate\` tells two builds apart. Taking the highest task \`ForceUpdate\` as current, a task of the new spec ran ${seconds(rollout.ms)} after the deploy was sent, and Traefik answered ${served.seen.join(", then ")}.`,
  );
  note(
    section,
    "Build time",
    `First build (empty cache for this application, Go toolchain image possibly cached from an earlier run): row listed ${seconds(build.firstSeen)} after the deploy was sent and final as ${code(build.row.status)} after ${seconds(build.finished)}; server time ${seconds(between(build.row.startedAt, build.row.finishedAt))}. \`application.redeploy\` answered ${answer(redeployed)} (${fx(redeployFixture)}); its rebuild from the cloned code with the layer cache took ${seconds(between(rebuild.row.startedAt, rebuild.row.finishedAt))} server time, and its log ${rebuildLog.lines.length === 0 ? "has no clone line" : "clones again"}.`,
  );
  note(
    section,
    "`application.killBuild`",
    `Sent ${seconds(killedAt === 0 ? undefined : killedAt - kill.sent)} into a build with \`cleanCache\` true; it answered ${killed === undefined ? "nothing" : answer(killed)} (${killFixture}). The row went ${kill.statuses.map(code).join(" then ")} ${seconds(kill.finished)} after the deploy was sent, with \`errorMessage\` ${code(kill.row.errorMessage)} (${kill.fixtures.map(fx).join(", ")}); \`applicationStatus\` ended ${code(field(killApp.body, "applicationStatus"))} (${fx(killAppFixture)}). The running task's \`ForceUpdate\` went ${code(beforeKill?.forceUpdate)} → ${code(afterKill?.forceUpdate)}. Log lines: ${killLog.lines.slice(-3).map(code).join(", ") || "none"}. From source: it runs \`pkill -2 -f "docker build"\` on the server, so it interrupts every Dockerfile or static build there, not only this application's, and it does not match \`nixpacks\`, \`railpack\` or \`pack\` processes.`,
  );
  note(
    section,
    "Branch that does not exist",
    `The row went ${badBranch.statuses.map(code).join(" then ")} in ${seconds(badBranch.finished)} with \`errorMessage\` ${code(badBranch.row.errorMessage)} and title ${code(badBranch.row.title)} (${badBranch.fixtures.map(fx).join(", ")}); log: ${badLog.lines.slice(0, 3).map(code).join(", ") || "none"}. The running task still had \`ForceUpdate\` ${code(afterBad?.forceUpdate)}.`,
  );
};

// ---------------------------------------------------------------------------
// Build types.

const buildTypeProbe = async (environmentId: string): Promise<void> => {
  const app = await createApp(environmentId, `${PREFIX}builds`);
  const { applicationId, appName } = app;
  ok(await saveGit(applicationId, STATIC_URL, STATIC_BRANCH));
  const host = await addDomain(applicationId, "static");
  const accepted: Array<string> = [];
  for (const type of BUILD_TYPES) {
    const saved = await saveBuildType(applicationId, type);
    const savedFixture = fixture(saved, ["$"], type);
    const read = ok(await call("GET", "application.one", { applicationId }));
    const updated = await call("POST", "application.update", { applicationId, buildType: type });
    accepted.push(
      `${code(type)}: \`saveBuildType\` ${answer(saved)} (${fx(savedFixture)}), read back ${code(field(read.body, "buildType"))}; \`update\` ${answer(updated)}`,
    );
  }
  const badSave = await saveBuildType(applicationId, "no-such-builder");
  const badSaveFixture = fixture(badSave, ERROR_KEEP, "unknown-type");
  const badUpdate = await call("POST", "application.update", {
    applicationId,
    buildType: "no-such-builder",
  });
  const badUpdateFixture = fixture(badUpdate, ERROR_KEEP, "unknown-build-type");
  const partial = await call("POST", "application.saveBuildType", {
    applicationId,
    buildType: "static",
  });
  const partialFixture = fixture(partial, ERROR_KEEP, "only-build-type");

  ok(await saveBuildType(applicationId, "static"));
  const staticBuild = await deploy(app, `${PREFIX}static`, { label: "static", timeoutMs: 300_000 });
  const staticRollout = await waitForRollout(appName, staticBuild.sent);
  const staticTask = await runningTaskSpec(appName);
  const staticServed = await waitForHttp(
    host,
    (item) => item.status === 200 && item.body.includes("<title>"),
    staticBuild.sent,
    {},
    60_000,
  );
  const staticTitle = /<title>([^<]*)<\/title>/.exec(staticServed.last.body)?.[1];

  ok(await saveBuildType(applicationId, "nixpacks"));
  const nixpacks = await deploy(app, `${PREFIX}nixpacks`, {
    label: "nixpacks",
    timeoutMs: 600_000,
  });
  const nixpacksLog = await logLines(nixpacks.row.deploymentId, /nixpacks|❌|error|unable/i);
  let nixpacksServed: { ms: number | undefined; seen: ReadonlyArray<string> } | undefined;
  if (nixpacks.row.status === "done") {
    await waitForRollout(appName, nixpacks.sent);
    nixpacksServed = await waitForHttp(
      host,
      (item) => item.status === 200 && item.body.includes("<title>"),
      nixpacks.sent,
      {},
      30_000,
    );
  }
  const afterNixpacks = await runningTaskSpec(appName);

  const section = "Build types";
  note(
    section,
    "Accepted values",
    `${accepted.join("; ")}. An unknown type: \`saveBuildType\` ${answer(badSave)} (${fx(badSaveFixture)}), \`update\` ${answer(badUpdate)} (${fx(badUpdateFixture)}). \`saveBuildType\` with only \`buildType\` answered ${answer(partial)} (${fx(partialFixture)}): it requires \`dockerfile\`, \`dockerContextPath\`, \`dockerBuildStage\`, \`herokuVersion\` and \`railpackVersion\` (the last four may be null), while \`application.update\` takes \`buildType\` alone.`,
  );
  note(
    section,
    "Static build",
    `${code(STATIC_URL)} with \`static\`: the row went ${staticBuild.statuses.map(code).join(" then ")} after ${seconds(staticBuild.finished)}, server time ${seconds(between(staticBuild.row.startedAt, staticBuild.row.finishedAt))} (${staticBuild.fixtures.map(fx).join(", ")}). The running task ran ${code(staticTask?.image)}; the new task ran after ${seconds(staticRollout.ms)}, and \`GET /\` answered ${staticServed.seen.join(", then ")} with title ${code(staticTitle)}. From source: Dokploy writes a Dockerfile \`FROM nginx:alpine\` that copies \`publishDirectory\` (default the whole repository) and builds it like a Dockerfile build.`,
  );
  note(
    section,
    "Nixpacks build",
    `The same plain HTML repository with \`nixpacks\`: the row went ${nixpacks.statuses.map(code).join(" then ")} after ${seconds(nixpacks.finished)}, server time ${seconds(between(nixpacks.row.startedAt, nixpacks.row.finishedAt))}, \`errorMessage\` ${code(nixpacks.row.errorMessage)} (${nixpacks.fixtures.map(fx).join(", ")}). Log: ${nixpacksLog.lines.slice(-3).map(code).join(", ") || "none"}. The running task then ran ${code(afterNixpacks?.image)} with \`ForceUpdate\` ${code(afterNixpacks?.forceUpdate)}${nixpacksServed === undefined ? "" : `, and \`GET /\` answered ${nixpacksServed.seen.join(", then ")}`}.`,
  );
  note(
    section,
    "Which builders exist",
    "From source (Dokploy's Dockerfile for v0.31.4): the panel image ships `nixpacks` 1.41.0, `railpack` 0.15.4 and `pack` 0.40.11 (Heroku and Paketo buildpacks), and the Dockerfile and static builders need only Docker; on a remote server the setup script installs the same tools. `railpack` re-runs its installer when `railpackVersion` differs from the installed one, and `heroku_buildpacks` and `paketo_buildpacks` pull their builder images (`heroku/builder:<herokuVersion>`, `paketobuildpacks/builder-jammy-full`) at build time. So no builder is missing on this server, and none was built here beyond Dockerfile, static and nixpacks. A build that fails, for any reason, shows only as a row with status `error`; there is no typed failure, and the reason is in the log.",
  );
};

// ---------------------------------------------------------------------------
// ZIP upload.

/** A ZIP archive with stored (uncompressed) entries. */
const makeZip = (
  files: ReadonlyArray<{ readonly name: string; readonly content: string }>,
): Uint8Array<ArrayBuffer> => {
  const chunks: Array<Buffer> = [];
  const central: Array<Buffer> = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.content, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    chunks.push(local, name, data);
    central.push(entry, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...chunks, directory, end]));
};

const sitePage = (marker: string): string =>
  `<!doctype html><html><head><title>${marker}</title></head><body>${marker}</body></html>\n`;

/** `application.dropDeployment` through the published SDK, with redirects refused. */
const sdkDrop = async (
  applicationId: string,
  zip: Uint8Array,
): Promise<{ succeeded: boolean; value: unknown; error: string | undefined }> => {
  const live = Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
    CredentialsFromEnv,
  );
  const exit = await Effect.runPromiseExit(
    DokployApplication.dropApplicationDeployment({ applicationId, zip }).pipe(Effect.provide(live)),
  );
  return Exit.isSuccess(exit)
    ? { succeeded: true, value: exit.value, error: undefined }
    : { succeeded: false, value: undefined, error: String(exit.cause).split("\n")[0] };
};

const dropProbe = async (environmentId: string): Promise<void> => {
  const app = await createApp(environmentId, `${PREFIX}drop`);
  const { applicationId, appName } = app;
  ok(await saveBuildType(applicationId, "static"));
  const host = await addDomain(applicationId, "drop");

  const json = await call("POST", "application.dropDeployment", { applicationId });
  const jsonFixture = fixture(json, ERROR_KEEP, "json-body");

  const marker = `${PREFIX}drop-${suffix()}`;
  const zip = makeZip([{ name: "index.html", content: sitePage(marker) }]);
  const form = new FormData();
  form.append("applicationId", applicationId);
  form.append("zip", new Blob([zip], { type: "application/zip" }), "site.zip");
  const known = await rowIds(applicationId);
  const sent = Date.now();
  const uploaded = await client.upload("application.dropDeployment", form, {
    applicationId,
    zip: `<ZIP with index.html, ${zip.byteLength} bytes>`,
  });
  const uploadFixture = fixture(uploaded, ["$"]);
  const queue = ok(await call("GET", "deployment.queueList"));
  const queueFixture = fixture(queue, QUEUE_KEEP, "after-drop");
  const queued = asArray(queue.body)
    .filter((job) => field(job, "data", "applicationId") === applicationId)
    .map((job) => `${String(field(job, "data", "titleLog"))}: ${String(field(job, "state"))}`);
  let watch: RowWatch | undefined;
  let servedMs: number | undefined;
  if (uploaded.status === 200) {
    watch = await watchRow({
      applicationId,
      known,
      since: sent,
      label: "drop",
      timeoutMs: 300_000,
    });
    await waitForRollout(appName, sent);
    servedMs = (await waitForHttp(host, (item) => item.body.includes(marker), sent)).ms;
  }
  const one = ok(await call("GET", "application.one", { applicationId }));
  const oneFixture = fixture(one, ["$.sourceType", "$.dropBuildPath", "$.buildType"], "after-drop");

  const marker2 = `${PREFIX}drop-sdk-${suffix()}`;
  const knownSdk = await rowIds(applicationId);
  const sdkSent = Date.now();
  const sdk = await sdkDrop(
    applicationId,
    makeZip([{ name: "index.html", content: sitePage(marker2) }]),
  );
  let sdkWatch: RowWatch | undefined;
  let sdkServed: number | undefined;
  if (sdk.succeeded) {
    sdkWatch = await watchRow({
      applicationId,
      known: knownSdk,
      since: sdkSent,
      label: "drop-sdk",
      timeoutMs: 300_000,
    });
    await waitForRollout(appName, sdkSent);
    sdkServed = (await waitForHttp(host, (item) => item.body.includes(marker2), sdkSent)).ms;
  }

  const section = "ZIP upload";
  note(
    section,
    "Transport",
    `\`application.dropDeployment\` takes \`multipart/form-data\` with the fields \`applicationId\`, \`zip\` (a file) and optional \`dropBuildPath\`. A JSON body answered ${answer(json)} (${fx(jsonFixture)}). A multipart POST with a ZIP holding \`index.html\` answered ${answer(uploaded)} (${fx(uploadFixture)}). \`@distilled.cloud/dokploy\` has \`application.dropApplicationDeployment\`, typed with \`zip: Blob | Uint8Array | ArrayBuffer\` and sent as multipart; called through it with a second ZIP, it ${sdk.succeeded ? `succeeded with ${code(sdk.value)}` : `failed: ${code(sdk.error)}`}.`,
  );
  note(
    section,
    "Deploy and row",
    watch === undefined
      ? "The upload failed, so no row was watched."
      : `The upload queued a deploy by itself: right after it \`deployment.queueList\` showed ${queued.map(code).join(", ") || "nothing for this application"} (${fx(queueFixture)}). One row appeared ${seconds(watch.firstSeen)} after the upload with title ${watch.titles.map(code).join(" then ")} and description ${watch.descriptions.map(code).join(" then ")}, final ${code(watch.row.status)} after ${seconds(watch.finished)} (${watch.fixtures.map(fx).join(", ")}); Traefik served the uploaded page ${seconds(servedMs)} after the upload. \`application.one\` then had \`sourceType\` ${code(field(one.body, "sourceType"))} and \`dropBuildPath\` ${code(field(one.body, "dropBuildPath"))} (${fx(oneFixture)}): the upload switches the source. ${sdkWatch === undefined ? "" : `The SDK upload made one more row titled ${sdkWatch.titles.map(code).join(" then ")}, final ${code(sdkWatch.row.status)}, served after ${seconds(sdkServed)}.`}`,
  );
  note(
    section,
    "Attribution",
    "The title is always `Manual deployment` and the description empty: the upload takes no title, no row id comes back, and no commit info overwrites the title because the code is not a Git checkout. A provider can attribute a row to its upload only as the first row of the application created after the upload was accepted, which holds only while nothing else deploys the application; a queued job carries the same fixed title.",
  );
};

// ---------------------------------------------------------------------------
// Swarm settings.

const SWARM_FIELDS = [
  "healthCheckSwarm",
  "restartPolicySwarm",
  "updateConfigSwarm",
  "rollbackConfigSwarm",
  "placementSwarm",
  "networkSwarm",
  "stopGracePeriodSwarm",
] as const;

const SWARM_SERVICE_KEEP = [
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.HealthCheck",
  "$.Spec.TaskTemplate.ContainerSpec.Healthcheck",
  "$.Spec.TaskTemplate.ContainerSpec.StopGracePeriod",
  "$.Spec.TaskTemplate.RestartPolicy",
  "$.Spec.TaskTemplate.Placement",
  "$.Spec.TaskTemplate.Networks[].Aliases",
  "$.Spec.UpdateConfig",
  "$.Spec.RollbackConfig",
  "$.UpdateStatus.State",
  "$.UpdateStatus.Message",
] as const;

const SECOND = 1_000_000_000;
const HEALTHY_CHECK = {
  Test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1/ || exit 1"],
  Interval: 2 * SECOND,
  Timeout: 2 * SECOND,
  StartPeriod: 0,
  Retries: 2,
};
const FAILING_CHECK = {
  Test: ["CMD-SHELL", "exit 1"],
  Interval: SECOND,
  Timeout: SECOND,
  StartPeriod: 0,
  Retries: 2,
};
const SWARM_SETTINGS = {
  healthCheckSwarm: HEALTHY_CHECK,
  restartPolicySwarm: { Condition: "on-failure", Delay: SECOND, MaxAttempts: 3, Window: 0 },
  updateConfigSwarm: {
    Parallelism: 1,
    Delay: 0,
    FailureAction: "rollback",
    Monitor: 5 * SECOND,
    MaxFailureRatio: 0,
    Order: "start-first",
  },
  rollbackConfigSwarm: { Parallelism: 1, FailureAction: "pause", Order: "stop-first" },
  placementSwarm: { Constraints: ["node.role==manager"] },
  networkSwarm: [{ Target: "dokploy-network", Aliases: [`${PREFIX}alias`] }],
  stopGracePeriodSwarm: 5 * SECOND,
};

const SWARM_APP_KEEP = SWARM_FIELDS.map((name) => `$.${name}`);

const describeSwarm = (view: ServiceView): string => {
  const spec = view.spec;
  const container = field(spec, "TaskTemplate", "ContainerSpec");
  const parts = [
    `HealthCheck ${code(field(container, "HealthCheck") ?? field(container, "Healthcheck") ?? null)}`,
    `StopGracePeriod ${code(field(container, "StopGracePeriod") ?? null)}`,
    `RestartPolicy ${code(field(spec, "TaskTemplate", "RestartPolicy") ?? null)}`,
    `Placement ${code(field(spec, "TaskTemplate", "Placement") ?? null)}`,
    `network aliases ${code(asArray(field(spec, "TaskTemplate", "Networks")).map((item) => field(item, "Aliases") ?? []))}`,
    `UpdateConfig ${code(field(spec, "UpdateConfig") ?? null)}`,
    `RollbackConfig ${code(field(spec, "RollbackConfig") ?? null)}`,
  ];
  return parts.join(", ");
};

const swarmProbe = async (environmentId: string): Promise<void> => {
  const app = await createDockerApp(environmentId, `${PREFIX}swarm`, NGINX);
  const { applicationId, appName } = app;
  const unset = ok(await call("GET", "application.one", { applicationId }));
  const unsetFixture = fixture(unset, SWARM_APP_KEEP, "swarm-unset");
  const first = await deploy(app, `${PREFIX}swarm-default`);
  await waitForRollout(appName, first.sent);
  const defaults = await inspectService(appName);
  const defaultsFixture = fixture(defaults.exchange, SWARM_SERVICE_KEEP, "swarm-default");

  const updated = await call("POST", "application.update", { applicationId, ...SWARM_SETTINGS });
  const updateFixture = fixture(updated, ERROR_KEEP, "swarm-settings");
  const set = ok(await call("GET", "application.one", { applicationId }));
  const setFixture = fixture(set, SWARM_APP_KEEP, "swarm-set");
  const readBack = SWARM_FIELDS.filter(
    (name) => JSON.stringify(field(set.body, name)) === JSON.stringify(SWARM_SETTINGS[name]),
  );
  const beforeDeploy = await inspectService(appName);
  const unchanged = JSON.stringify(beforeDeploy.spec) === JSON.stringify(defaults.spec);
  const applied = await deploy(app, `${PREFIX}swarm-set`);
  const appliedRollout = await waitForRollout(appName, applied.sent);
  const withSettings = await inspectService(appName);
  const withSettingsFixture = fixture(withSettings.exchange, SWARM_SERVICE_KEEP, "swarm-set");

  const bad = await call("POST", "application.update", {
    applicationId,
    healthCheckSwarm: { Test: ["CMD", "true"], Bogus: 1 },
  });
  const badFixture = fixture(bad, ERROR_KEEP, "swarm-unknown-key");

  // A health check that always fails, deployed onto the healthy service.
  ok(await call("POST", "application.update", { applicationId, healthCheckSwarm: FAILING_CHECK }));
  const failing = await deploy(app, `${PREFIX}swarm-unhealthy`, { label: "swarm-unhealthy" });
  const failingForce = (await inspectService(appName)).forceUpdate;
  const failingStates = new Set<string>();
  const failingErrors = new Set<string>();
  const serviceStates: Array<string> = [];
  let runningCurrent = false;
  let runningOld = false;
  const until = Date.now() + 45_000;
  let lastTasks: Exchange | undefined;
  while (Date.now() < until) {
    const view = await inspectService(appName);
    const state = `${String(view.updateState)} (ForceUpdate ${String(view.forceUpdate)})`;
    if (serviceStates.at(-1) !== state) serviceStates.push(state);
    const { exchange, tasks } = await readTasks(appName);
    lastTasks = exchange;
    for (const task of tasks) {
      failingStates.add(`${task.state}/${stateWord(task)}`);
      if (task.error !== "") failingErrors.add(task.error);
      if (isRunning(task)) {
        const force = (await taskSpec(task.id)).forceUpdate;
        if (force === failingForce) runningCurrent = true;
        else runningOld = true;
      }
    }
    await sleep(1_500);
  }
  const failingTasksFixture =
    lastTasks === undefined ? "(none)" : fixture(lastTasks, TASK_KEEP, "swarm-unhealthy");
  const afterFailing = await inspectService(appName);
  const afterFailingFixture = fixture(afterFailing.exchange, SWARM_SERVICE_KEEP, "swarm-unhealthy");

  // Back to unset.
  const nulls = Object.fromEntries(SWARM_FIELDS.map((name) => [name, null]));
  const cleared = await call("POST", "application.update", { applicationId, ...nulls });
  const clearedFixture = fixture(cleared, ERROR_KEEP, "swarm-null");
  const clearedRead = ok(await call("GET", "application.one", { applicationId }));
  const clearedReadFixture = fixture(clearedRead, SWARM_APP_KEEP, "swarm-null");
  const reset = await deploy(app, `${PREFIX}swarm-reset`);
  await waitForRollout(appName, reset.sent);
  const afterReset = await inspectService(appName);
  const afterResetFixture = fixture(afterReset.exchange, SWARM_SERVICE_KEEP, "swarm-reset");

  // A health check that always fails, on a new service.
  const fresh = await createDockerApp(environmentId, `${PREFIX}unhealthy`, NGINX, {
    healthCheckSwarm: FAILING_CHECK,
  });
  const freshRow = await deploy(fresh, `${PREFIX}unhealthy`, { label: "unhealthy-new" });
  const freshStates = new Set<string>();
  const freshErrors = new Set<string>();
  let freshRunning = false;
  const freshUntil = Date.now() + 30_000;
  let freshLast: Exchange | undefined;
  while (Date.now() < freshUntil) {
    const { exchange, tasks } = await readTasks(fresh.appName);
    freshLast = exchange;
    for (const task of tasks) {
      freshStates.add(`${task.state}/${stateWord(task)}`);
      if (task.error !== "") freshErrors.add(task.error);
      if (isRunning(task)) freshRunning = true;
    }
    await sleep(1_500);
  }
  const freshFixture =
    freshLast === undefined ? "(none)" : fixture(freshLast, TASK_KEEP, "unhealthy-new");
  await deleteApp(fresh.applicationId);

  const section = "Swarm settings";
  note(
    section,
    "Accepted and read back",
    `Unset, \`application.one\` returns ${SWARM_FIELDS.map((name) => `\`${name}\` ${code(field(unset.body, name))}`).join(", ")} (${fx(unsetFixture)}). \`application.update\` with all seven set answered ${answer(updated)} (${fx(updateFixture)}); \`application.one\` returned ${readBack.length} of them exactly as sent (${readBack.map(code).join(", ")}) (${fx(setFixture)}). An unknown key inside \`healthCheckSwarm\` answered ${answer(bad)} (${fx(badFixture)}): the shapes are strict. Setting them all to null answered ${answer(cleared)} (${fx(clearedFixture)}) and \`application.one\` then returned ${SWARM_FIELDS.map((name) => code(field(clearedRead.body, name))).join(", ")} (${fx(clearedReadFixture)}).`,
  );
  note(
    section,
    "Applied by a deploy",
    `Dokploy's defaults on the service: ${describeSwarm(defaults)} (${fx(defaultsFixture)}). Right after the update the service was ${unchanged ? "unchanged" : "changed"}. After the next deploy: ${describeSwarm(withSettings)} (${fx(withSettingsFixture)}); a task of the new spec ran ${seconds(appliedRollout.ms)} after the deploy was sent. After setting them back to null and deploying: ${describeSwarm(afterReset)} (${fx(afterResetFixture)}). From source: \`networkSwarm\` replaces the networks Dokploy would attach, \`dokploy-network\` included, so a value without it takes the service off Traefik's network; \`placementSwarm\` replaces the manager constraint Dokploy adds for mounts.`,
  );
  note(
    section,
    "Failing health check on a running service",
    `With a check that always fails, the deploy row went ${failing.statuses.map(code).join(" then ")} after ${seconds(failing.finished)} (${failing.fixtures.map(fx).join(", ")}). Over the next 45 s the service's \`UpdateStatus\` went ${serviceStates.map(code).join(", ")}; task states seen ${[...failingStates].map(code).join(", ")}, errors ${[...failingErrors].map(code).join(", ") || "none"} (${fx(failingTasksFixture)}, ${fx(afterFailingFixture)}). A \`Running\` task of the new spec was ${runningCurrent ? "seen" : "never seen"}; ${runningOld ? "the old task kept running" : "no older task ran"}. So the row and \`applicationStatus\` say success, and only the tasks and the service show the failure: an unhealthy task stays \`Starting\` and is never \`Running\`.`,
  );
  note(
    section,
    "Failing health check on a new service",
    `The row went ${freshRow.statuses.map(code).join(" then ")} (${freshRow.fixtures.map(fx).join(", ")}); over 30 s the task states were ${[...freshStates].map(code).join(", ")}, errors ${[...freshErrors].map(code).join(", ") || "none"}, and a \`Running\` task was ${freshRunning ? "seen" : "never seen"} (${fx(freshFixture)}).${freshStates.has("shutdown/Complete") && ![...freshStates].some((state) => state.endsWith("/Failed")) ? " Swarm ends an unhealthy task as `Complete` with no `error`, not as `Failed`, so a waiter that counts failed tasks never sees a crash loop here; it sees only that no task of the new spec reaches `Running`." : ""}`,
  );
};

// ---------------------------------------------------------------------------
// Start and stop.

const lifecycleProbe = async (environmentId: string, app: App, host: string): Promise<void> => {
  const { applicationId, appName } = app;
  ok(await call("POST", "application.update", { applicationId, replicas: 2 }));
  const two = await deploy(app, `${PREFIX}replicas-2`);
  await waitForRollout(appName, two.sent);
  await pollUntil({
    read: () => readTasks(appName),
    done: (value) => value.tasks.filter(isRunning).length === 2,
    describe: (value) => describeTasks(value.tasks),
    since: Date.now(),
    timeoutMs: 30_000,
  });
  const rowsBefore = (await rowIds(applicationId)).size;

  const stopSent = Date.now();
  const stopped = ok(await call("POST", "application.stop", { applicationId }));
  const stopFixture = fixture(stopped, APPLICATION_KEEP);
  const stopAnswered = Date.now() - stopSent;
  const afterStop = await inspectService(appName);
  const afterStopFixture = fixture(afterStop.exchange, ["$.Spec.Mode"], "after-stop");
  const stopRead = ok(await call("GET", "application.one", { applicationId }));
  const stopReadFixture = fixture(stopRead, APPLICATION_KEEP, "after-stop");
  const drained = await pollUntil({
    read: () => readTasks(appName),
    done: (value) => !value.tasks.some((task) => task.state === "running"),
    describe: (value) => describeTasks(value.tasks.filter((task) => task.state === "running")),
    since: stopSent,
    timeoutMs: 30_000,
  });
  const stoppedHttp = await waitForHttp(host, (item) => item.status !== 200, stopSent, {}, 15_000);

  const startSent = Date.now();
  const started = ok(await call("POST", "application.start", { applicationId }));
  const startFixture = fixture(started, APPLICATION_KEEP);
  const afterStart = await inspectService(appName);
  const afterStartFixture = fixture(afterStart.exchange, ["$.Spec.Mode"], "after-start");
  const startRead = ok(await call("GET", "application.one", { applicationId }));
  const startReadFixture = fixture(startRead, APPLICATION_KEEP, "after-start");
  const startedHttp = await waitForHttp(host, (item) => item.status === 200, startSent);
  const rowsAfter = (await rowIds(applicationId)).size;

  // A deploy after a stop.
  ok(await call("POST", "application.stop", { applicationId }));
  const redeployed = await deploy(app, `${PREFIX}after-stop`);
  const redeployedRollout = await waitForRollout(appName, redeployed.sent);
  const afterRedeploy = await inspectService(appName);
  const afterRedeployRead = ok(await call("GET", "application.one", { applicationId }));
  const deployedHttp = await waitForHttp(host, (item) => item.status === 200, redeployed.sent);

  // A stop while one deploy runs and another waits.
  const known = await rowIds(applicationId);
  const pairSent = Date.now();
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}stop-q1` }));
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}stop-q2` }));
  await pollUntil({
    read: () => listRows(applicationId),
    done: (value) => value.rows.some((row) => !known.has(row.deploymentId)),
    describe: () => "",
    since: pairSent,
    timeoutMs: 30_000,
  });
  const queueBefore = ok(await call("GET", "deployment.queueList"));
  const midStopSent = Date.now() - pairSent;
  const midStop = await call("POST", "application.stop", { applicationId });
  const midStopAnswered = Date.now() - pairSent;
  const atStopAnswer = (await listRows(applicationId)).rows
    .filter((row) => !known.has(row.deploymentId))
    .map((row) => `${String(row.title)} ${row.status}`);
  const queueFixture = fixture(queueBefore, QUEUE_KEEP, "stop-during-deploy");
  const queueStates = asArray(queueBefore.body)
    .filter((job) => field(job, "data", "applicationId") === applicationId)
    .map((job) => `${String(field(job, "data", "titleLog"))}: ${String(field(job, "state"))}`);
  const pair = await pollUntil({
    read: () => listRows(applicationId),
    done: (value) => {
      const fresh = value.rows.filter((row) => !known.has(row.deploymentId));
      return fresh.length >= 2 && fresh.every((row) => TERMINAL.has(row.status));
    },
    describe: (value) =>
      value.rows
        .filter((row) => !known.has(row.deploymentId))
        .map((row) => `${String(row.title)} ${row.status}`)
        .join(", "),
    since: pairSent,
    timeoutMs: 120_000,
  });
  const pairFixture = fixture(pair.last.exchange, DEPLOYMENT_KEEP, "stop-during-deploy");
  await sleep(5_000);
  const afterPair = await inspectService(appName);
  const afterPairRead = ok(await call("GET", "application.one", { applicationId }));
  const afterPairTasks = await readTasks(appName);

  // Stop and start on an application that was never deployed.
  const idle = await createDockerApp(environmentId, `${PREFIX}idle`, WHOAMI);
  const idleStop = await call("POST", "application.stop", { applicationId: idle.applicationId });
  const idleStopFixture = fixture(idleStop, [...APPLICATION_KEEP, ...ERROR_KEEP], "never-deployed");
  const idleStart = await call("POST", "application.start", { applicationId: idle.applicationId });
  const idleStartFixture = fixture(
    idleStart,
    [...APPLICATION_KEEP, ...ERROR_KEEP],
    "never-deployed",
  );
  const idleRead = ok(await call("GET", "application.one", { applicationId: idle.applicationId }));
  const idleReadFixture = fixture(idleRead, APPLICATION_KEEP, "never-deployed");
  await deleteApp(idle.applicationId);
  const missing = await missingIds([
    ["POST", "application.stop", { applicationId: MISSING_ID }],
    ["POST", "application.start", { applicationId: MISSING_ID }],
  ]);
  ok(await call("POST", "application.update", { applicationId, replicas: 1 }));

  const section = "Start and stop";
  note(
    section,
    "`application.stop`",
    `Answered ${answer(stopped)} after ${seconds(stopAnswered)}: the application row as it was before the stop, \`applicationStatus\` ${code(field(stopped.body, "applicationStatus"))} (${fx(stopFixture)}). The service stays, scaled to 0: \`Spec.Mode\` ${code(field(afterStop.spec, "Mode"))} (${fx(afterStopFixture)}); \`application.one\` then says \`applicationStatus\` ${code(field(stopRead.body, "applicationStatus"))} and \`replicas\` ${code(field(stopRead.body, "replicas"))} (${fx(stopReadFixture)}). Running tasks went ${drained.seen.map(code).join(", ")} (none after ${seconds(drained.ms)}), and Traefik answered ${stoppedHttp.seen.join(", then ")}. No deployment row is made.`,
  );
  note(
    section,
    "`application.start`",
    `Answered ${answer(started)}, again the row from before, with \`applicationStatus\` ${code(field(started.body, "applicationStatus"))} (${fx(startFixture)}). It scaled the service to \`Spec.Mode\` ${code(field(afterStart.spec, "Mode"))} (${fx(afterStartFixture)}) although the application has \`replicas\` ${code(field(startRead.body, "replicas"))}; \`applicationStatus\` ${code(field(startRead.body, "applicationStatus"))} (${fx(startReadFixture)}). Traefik answered ${startedHttp.seen.join(", then ")} (200 after ${seconds(startedHttp.ms)}). Stop and start made ${rowsAfter - rowsBefore} deployment row(s). From source: \`start\` runs \`docker service scale <appName>=1\`, whatever \`replicas\` says.`,
  );
  note(
    section,
    "Deploy after stop",
    `A deploy of the stopped application (row ${code(redeployed.row.status)}) brought it back: a task of the new spec ran after ${seconds(redeployedRollout.ms)}, \`Spec.Mode\` ${code(field(afterRedeploy.spec, "Mode"))}, \`applicationStatus\` ${code(field(afterRedeployRead.body, "applicationStatus"))}, Traefik 200 after ${seconds(deployedHttp.ms)}. A deploy writes \`replicas\` from the row into the service, so it undoes a stop.`,
  );
  note(
    section,
    "Stop during a deploy",
    `Two deploys sent; \`application.stop\` was sent ${seconds(midStopSent)} later, while \`deployment.queueList\` showed ${queueStates.map(code).join(", ")} (${fx(queueFixture)}), and answered ${answer(midStop)} at ${seconds(midStopAnswered)}, when the rows were ${atStopAnswer.map(code).join(", ")}. Both rows ended ${code(pair.last.rows.filter((row) => !known.has(row.deploymentId)).map((row) => row.status))} (${fx(pairFixture)}). Five seconds later the service had \`Spec.Mode\` ${code(field(afterPair.spec, "Mode"))}, running tasks ${describeTasks(afterPairTasks.tasks.filter((task) => task.state === "running"))}, and \`applicationStatus\` ${code(field(afterPairRead.body, "applicationStatus"))}. \`stop\` neither cancels nor dequeues jobs, and \`docker service scale\` waits for the tasks to stop, so the deploys ran while it waited and scaled the service up again; \`stop\` then wrote \`idle\` last${field(afterPairRead.body, "applicationStatus") === "idle" && afterPairTasks.tasks.some(isRunning) ? ", so `applicationStatus` says stopped while the service runs" : ""}.`,
  );
  note(
    section,
    "No service yet",
    `On an application that was never deployed \`application.stop\` answered ${answer(idleStop)} (${fx(idleStopFixture)}) and \`application.start\` ${answer(idleStart)} (${fx(idleStartFixture)}); \`applicationStatus\` was then ${code(field(idleRead.body, "applicationStatus"))} (${fx(idleReadFixture)}). From source: \`stop\` logs and swallows the Docker error, \`start\` throws it. Missing ids: ${missing}.`,
  );
};

// ---------------------------------------------------------------------------
// Other actions.

const actionsProbe = async (app: App, host: string): Promise<void> => {
  const { applicationId, appName } = app;
  const section = "Actions";

  const before = await inspectService(appName);
  const rowsBefore = (await rowIds(applicationId)).size;
  const reloadSent = Date.now();
  const reloaded = await call("POST", "application.reload", { applicationId, appName });
  const reloadFixture = fixture(reloaded, ["$", ...ERROR_KEEP]);
  const reloadAnswered = Date.now() - reloadSent;
  const reloadRollout = await waitForRollout(appName, reloadSent);
  const afterReload = await inspectService(appName);
  const reloadRead = ok(await call("GET", "application.one", { applicationId }));
  const rowsAfterReload = (await rowIds(applicationId)).size;
  const reloadHttp = await waitForHttp(host, (item) => item.status === 200, reloadSent);
  note(
    section,
    "`application.reload`",
    `Answered ${answer(reloaded)} after ${seconds(reloadAnswered)} (${fx(reloadFixture)}). It made ${rowsAfterReload - rowsBefore} deployment row(s) and no queue job, and moved the service's \`ForceUpdate\` ${code(before.forceUpdate)} → ${code(afterReload.forceUpdate)}; a task of that spec ran after ${seconds(reloadRollout.ms)} and Traefik answered ${reloadHttp.seen.join(", then ")}; \`applicationStatus\` ended ${code(field(reloadRead.body, "applicationStatus"))}. From source: it sets \`applicationStatus\` \`idle\`, runs the same service update as a deploy (no pull, no build) inside the request, then sets \`done\`; it needs \`appName\` in the input besides \`applicationId\`.`,
  );

  const redeployTitle = `${PREFIX}redeploy-${suffix()}`;
  const known = await rowIds(applicationId);
  const redeploySent = Date.now();
  const redeployed = ok(
    await call("POST", "application.redeploy", { applicationId, title: redeployTitle }),
  );
  const redeployFixture = fixture(redeployed, ["$"], "docker");
  const redeployRow = await watchRow({
    applicationId,
    known,
    since: redeploySent,
    label: "redeploy",
  });
  const redeployLog = await logLines(redeployRow.row.deploymentId, /Pulling|pull/i);
  note(
    section,
    "`application.redeploy`",
    `On a Docker source it answered ${answer(redeployed)} (${fx(redeployFixture)}) and queued a job whose row kept the title: ${redeployRow.titles.map(code).join(" then ")}, final ${code(redeployRow.row.status)} after ${seconds(redeployRow.finished)} (${redeployRow.fixtures.map(fx).join(", ")}). Its log ${redeployLog.lines.length === 0 ? "has no pull line: a redeploy of a Docker source updates the service without pulling" : `pulls: ${redeployLog.lines.slice(0, 2).map(code).join(", ")}`}. From source: \`redeploy\` runs the build command for the current source without cloning, then the service update.`,
  );

  const tokenBefore = field(
    ok(await call("GET", "application.one", { applicationId })).body,
    "refreshToken",
  );
  const refreshed = ok(await call("POST", "application.refreshToken", { applicationId }));
  const refreshFixture = fixture(refreshed, ["$"]);
  const tokenAfter = field(
    ok(await call("GET", "application.one", { applicationId })).body,
    "refreshToken",
  );
  note(
    section,
    "`application.refreshToken`",
    `Answered ${answer(refreshed)} (${fx(refreshFixture)}): no token in the answer. The \`refreshToken\` that \`application.one\` returns in plain text ${tokenBefore !== tokenAfter && typeof tokenAfter === "string" ? "changed" : "did not change"}; it is the secret in the application's deploy webhook URL, so rotating it breaks existing webhooks. No deploy.`,
  );

  // cleanQueues with a waiting job.
  const knownQueue = await rowIds(applicationId);
  const queueSent = Date.now();
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}clean-q1` }));
  ok(await call("POST", "application.deploy", { applicationId, title: `${PREFIX}clean-q2` }));
  const queueBefore = ok(await call("GET", "deployment.queueList"));
  const queueBeforeFixture = fixture(queueBefore, QUEUE_KEEP, "before-clean");
  const cleaned = ok(await call("POST", "application.cleanQueues", { applicationId }));
  const cleanFixture = fixture(cleaned, ["$"], "with-waiting-job");
  const queueAfter = ok(await call("GET", "deployment.queueList"));
  const queueAfterFixture = fixture(queueAfter, QUEUE_KEEP, "after-clean");
  const jobs = (exchange: Exchange): string =>
    asArray(exchange.body)
      .filter((job) => field(job, "data", "applicationId") === applicationId)
      .map((job) => `${String(field(job, "data", "titleLog"))}: ${String(field(job, "state"))}`)
      .map(code)
      .join(", ") || "nothing";
  await sleep(1_000);
  const settled = await pollUntil({
    read: () => listRows(applicationId),
    done: (value) =>
      value.rows
        .filter((row) => !knownQueue.has(row.deploymentId))
        .every((row) => TERMINAL.has(row.status)),
    describe: () => "",
    since: queueSent,
    timeoutMs: 120_000,
  });
  await sleep(3_000);
  const fresh = (await listRows(applicationId)).rows.filter(
    (row) => !knownQueue.has(row.deploymentId),
  );
  note(
    section,
    "`application.cleanQueues`",
    `With one job active and one waiting (${jobs(queueBefore)}, ${fx(queueBeforeFixture)}) it answered ${answer(cleaned)} (${fx(cleanFixture)}); the queue then held ${jobs(queueAfter)} (${fx(queueAfterFixture)}), and the two deploys made ${fresh.length} row(s): ${fresh.map((row) => `${code(row.title)} ${code(row.status)}`).join(", ")} (final after ${seconds(settled.ms)}). It drops waiting jobs and leaves the running one alone.`,
  );

  const killed = await call("POST", "application.killBuild", { applicationId });
  const killFixture = fixture(killed, ["$", ...ERROR_KEEP], "nothing-building");
  const cancelled = await call("POST", "application.cancelDeployment", { applicationId });
  const cancelFixture = fixture(cancelled, ERROR_KEEP);
  note(
    section,
    "`application.killBuild` with nothing building",
    `Answered ${answer(killed)} (${fx(killFixture)}): \`pkill\` finding no process is not an error. See the Git source section for a kill during a build.`,
  );
  note(
    section,
    "`application.cancelDeployment`",
    `Refused on self-hosted: ${answer(cancelled)} (${fx(cancelFixture)}). From source: only Dokploy Cloud with a remote server cancels; there it marks the newest row \`done\` and \`applicationStatus\` \`idle\`.`,
  );
};

// ---------------------------------------------------------------------------

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const table = (items: ReadonlyArray<Observation>): Array<string> => [
  "| Topic | Evidence |",
  "|---|---|",
  ...items.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
];

const SECTION_ORDER = [
  "BasicAuth and redirects",
  "Mounts",
  "Git source",
  "Build types",
  "ZIP upload",
  "Swarm settings",
  "Start and stop",
  "Actions",
] as const;

const writeResults = (final: {
  readonly projects: number;
  readonly tags: number;
  readonly servicesLeft: ReadonlyArray<string>;
  readonly volumesLeft: ReadonlyArray<string>;
  readonly swept: { projects: number; applications: number; tags: number };
}): void => {
  const version = record.dokployVersion;
  const lines = [
    EXTRAS_HEADING,
    "",
    `Written by \`probes/application-extras.ts\` (\`mise exec -- pnpm probes:extras\`) on ${new Date().toISOString().slice(0, 10)} against Dokploy ${version}. It deploys \`${WHOAMI}\` and \`${NGINX}\`, builds ${code(GIT_URL)} and ${code(STATIC_URL)} and uploads a made-up ZIP, into applications named \`${PREFIX}*\`, reached only through Traefik at \`http://127.0.0.1:${TRAEFIK_PORT}\` with made-up \`.invalid\` hosts and \`https\` off. The BasicAuth credentials are made up and replaced with \`canary-<redacted>\` in fixtures. Fixtures are under \`probes/fixtures/extras/\`. Times are measured from the probe's request unless marked as server time.`,
    "",
    "| # | Claim | Verdict | Evidence |",
    "|---|---|---|---|",
    ...rows.map(
      (row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`,
    ),
    "",
  ];
  for (const name of SECTION_ORDER) {
    const items = sections.get(name);
    if (items === undefined) continue;
    lines.push(`### ${name}`, "", ...table(items), "");
  }
  lines.push(
    "### Clean-up",
    "",
    `After the run, \`project.all\` returned ${final.projects} project(s) and \`tag.all\` returned ${final.tags} tag(s) (\`project.all.after-cleanup.json\`, \`tag.all.after-cleanup.json\`). Swarm services of this run with tasks left: ${final.servicesLeft.length === 0 ? "none" : final.servicesLeft.map(code).join(", ")}. Named volumes starting with \`${PREFIX}\` left: ${final.volumesLeft.length === 0 ? "none" : final.volumesLeft.map(code).join(", ")}. The final sweep removed ${final.swept.projects} project(s), ${final.swept.applications} application(s) and ${final.swept.tags} tag(s). Built images (\`<appName>:latest\`) stay in the server's image store; the API has no call that removes one image.`,
    "",
  );
  const text = joinResults({ ...readResults(), extras: lines.join("\n") });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
};

const SECTIONS = [
  "auth",
  "mounts",
  "git",
  "builds",
  "drop",
  "swarm",
  "lifecycle",
  "actions",
] as const;

const main = async (): Promise<number> => {
  const only = process.argv.slice(2);
  const unknown = only.filter((name) => !(SECTIONS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `extras probes: unknown section(s) ${unknown.join(", ")}; known: ${SECTIONS.join(", ")}.`,
    );
    return 1;
  }
  const runs = (name: (typeof SECTIONS)[number]): boolean =>
    only.length === 0 || only.includes(name);
  if (only.length === 0) rmSync(DIR, { recursive: true, force: true });
  const leftovers = await sweep();
  if (leftovers.projects + leftovers.tags > 0) {
    console.log(
      `extras probes: removed ${leftovers.projects} project(s) and ${leftovers.tags} tag(s) left by an earlier run.`,
    );
  }
  await removeVolumes();
  let failure: unknown;
  try {
    const project = ok(
      await call("POST", "project.create", {
        name: `${PREFIX}extras`,
        description: "extras probes",
      }),
    );
    const environmentId = stringField(project.body, "environment", "environmentId");
    let auth: { app: App; host: string } | undefined;
    if (runs("auth") || runs("lifecycle") || runs("actions")) {
      auth = await probe16(environmentId);
      console.log("extras probes: probe 16 done");
    }
    if (runs("mounts")) {
      await mountProbe(environmentId);
      console.log("extras probes: mounts done");
    }
    if (runs("git")) {
      await gitProbe(environmentId);
      console.log("extras probes: git done");
    }
    if (runs("builds")) {
      await buildTypeProbe(environmentId);
      console.log("extras probes: build types done");
    }
    if (runs("drop")) {
      await dropProbe(environmentId);
      console.log("extras probes: drop done");
    }
    if (runs("swarm")) {
      await swarmProbe(environmentId);
      console.log("extras probes: swarm done");
    }
    if (auth !== undefined && runs("actions")) {
      await actionsProbe(auth.app, auth.host);
      console.log("extras probes: actions done");
    }
    if (auth !== undefined && runs("lifecycle")) {
      await lifecycleProbe(environmentId, auth.app, auth.host);
      console.log("extras probes: start and stop done");
    }
  } catch (error) {
    failure = error;
  }
  const swept = await sweep();
  const volumesLeft = await removeVolumes();
  const projects = await call("GET", "project.all");
  fixture(projects, ["$[].name"], "after-cleanup");
  const tags = await call("GET", "tag.all");
  fixture(tags, ["$[].name"], "after-cleanup");
  const projectCount = asArray(projects.body).length;
  const tagCount = asArray(tags.body).length;
  const servicesLeft: Array<string> = [];
  for (const appName of createdAppNames) {
    const { tasks } = await readTasks(appName);
    if (tasks.length > 0) servicesLeft.push(appName);
  }
  console.log(
    `extras probes: after clean-up, ${projectCount} project(s), ${tagCount} tag(s), ${servicesLeft.length} service(s) with tasks, ${volumesLeft.length} volume(s).`,
  );
  if (failure === undefined && only.length === 0) {
    writeResults({ projects: projectCount, tags: tagCount, servicesLeft, volumesLeft, swept });
  }
  if (projectCount + tagCount + servicesLeft.length + volumesLeft.length > 0) {
    failure ??= new Error("the instance is not empty.");
  }
  if (failure !== undefined) {
    console.error(`extras probes: ${errorText(failure)}`);
    if (failure instanceof Error && failure.stack !== undefined) console.error(failure.stack);
    return 1;
  }
  for (const row of rows) console.log(`extras probes: ${row.id.padStart(2)} ${row.verdict}`);
  if (only.length > 0) {
    for (const row of rows) console.log(`\n${row.id}: ${row.evidence}`);
    for (const [name, items] of sections) {
      for (const item of items) console.log(`\n${name} / ${item.topic}: ${item.evidence}`);
    }
  }
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `extras probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return scan.withSecret + scan.withCanary > 0 ? 1 : 0;
};

process.exitCode = await main();
