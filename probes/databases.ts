/**
 * Probe Dokploy's database services: Postgres in depth (create, the
 * synchronous deploy, a failed deploy, credential changes, the external
 * port, moving between environments, stop, start and reload, remove and its
 * data volume, labels and env), then MySQL, MariaDB, Mongo, Redis and LibSQL
 * briefly. Writes fixtures under `probes/fixtures/databases/` and the
 * database part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:databases`, holding the shared live
 * lock. It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. It deploys public images into databases named
 * `alchemy-test-db-*` with made-up credentials, reaches them through the
 * published ports 30080 and 30081, and removes everything it made, data
 * volumes and the images it pulled included, as well as leftovers of a run
 * that crashed. Pass
 * `postgres`, `engines` or `libsql` to run only those parts; the results
 * are then printed instead of written.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { MongoClient } from "mongodb";
import { createConnection } from "mysql2/promise";
import postgresClient from "postgres";
import { assertTestTarget } from "../test/guard.ts";
import {
  DATABASES_HEADING,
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
  registerSecret,
  safeText,
  scanForSecrets,
  stringField,
  writeFixture,
  writeSafe,
} from "./lib.ts";

type Verdict = "confirmed" | "refuted" | "partly";
type Engine = "postgres" | "mysql" | "mariadb" | "mongo" | "redis" | "libsql";

interface Row {
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

interface Db {
  readonly engine: Engine;
  readonly id: string;
  readonly appName: string;
}

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-db-";
const DIR = join(FIXTURES_DIR, "databases");
const ENGINES: ReadonlyArray<Engine> = ["postgres", "mysql", "mariadb", "mongo", "redis", "libsql"];
const PG_IMAGE = "postgres:17.5-alpine";
const BAD_PG_IMAGE = "postgres:alchemy-test-no-such-tag";
const LIBSQL_DEFAULT_IMAGE = "ghcr.io/tursodatabase/libsql-server:v0.24.32";
const LIBSQL_OTHER_IMAGE = "ghcr.io/tursodatabase/libsql-server:v0.24.31";
/** The two published ports the tunnel reaches; 30082 and 30083 are free on the server only. */
const PG_PORT = 30080;
const ENGINE_PORT = 30081;
const GRPC_PORT = 30082;
const ADMIN_PORT = 30083;
const HOST = "127.0.0.1";
const OWNER_LABEL = "dokploy.application.id";
const ENVIRONMENT_LABEL = "dokploy.environment.id";
const MARKER_LABEL = "alchemy.test.owner";
const MISSING_ID = `${PREFIX}missing-id`;
/** A database deploy holds the request for the whole pull, so the client waits this long. */
const LONG = { timeoutMs: 900_000 } as const;

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");

/** Which operations answered with a database password, top level. */
const passwordAnswers = new Set<string>();
const call = async (
  method: Method,
  operation: string,
  input?: Record<string, unknown>,
  options?: { readonly timeoutMs?: number },
): Promise<Exchange> => {
  const exchange = await client.call(method, operation, input, options);
  for (const key of ["databasePassword", "databaseRootPassword"]) {
    const value = field(exchange.body, key);
    if (typeof value === "string" && value !== "") passwordAnswers.add(`\`${operation}\``);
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

const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string =>
  writeFixture(exchange, keep, variant, DIR);

const rows: Array<Row> = [];
const sections = new Map<string, Array<{ topic: string; evidence: string }>>();
const note = (section: string, topic: string, evidence: string): void => {
  const list = sections.get(section) ?? [];
  list.push({ topic, evidence });
  sections.set(section, list);
};
const timings: Array<{ topic: string; evidence: string }> = [];
const timing = (topic: string, evidence: string): void => {
  timings.push({ topic, evidence });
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
/** Text for the console: canaries replaced, and nothing at all if a secret is in it. */
const printable = (text: string): string => {
  try {
    return safeText(text, "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};
const firstLine = (value: unknown): string =>
  typeof value === "string" ? (value.split("\n")[0] ?? "").slice(0, 240) : String(value);
/** What a call answered, in a few words: the status and the body or the error message. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(firstLine(message))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (typeof exchange.body === "object" && exchange.body !== null) {
    return `${exchange.status} with ${Array.isArray(exchange.body) ? "an array" : "an object"}`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
const keysOf = (value: unknown): string =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.keys(value)
        .map((key) => `\`${key}\``)
        .join(", ")
    : "none";
const idKey = (engine: Engine): string => `${engine}Id`;
const idInput = (db: Db): Record<string, unknown> => ({ [idKey(db.engine)]: db.id });

/**
 * Paths kept for a tRPC validation error. The messages under
 * `fieldErrors` are not kept: one sits under `databasePassword`, which the
 * client treats as a secret. The fixture's `fields` still names each field.
 */
const VALIDATION_KEEP = ERROR_KEEP;
/** The first message Zod gave, for a refusal that is not about one field. */
const firstFieldMessage = (exchange: Exchange): string => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  const first =
    typeof errors === "object" && errors !== null ? Object.values(errors)[0] : undefined;
  return code(field(first, 0));
};
const failedFields = (exchange: Exchange): string => {
  const errors = field(exchange.body, "data", "zodError", "fieldErrors");
  return typeof errors === "object" && errors !== null ? keysOf(errors) : "none";
};

/** Poll `read` until `done` holds; return when, the last value and every distinct description. */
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
    await sleep(input.intervalMs ?? 250);
  }
};

// ---------------------------------------------------------------------------
// Connections from this machine, through the published ports.

interface Reach {
  readonly ok: boolean;
  /** The query's answer, or the error code and message. */
  readonly detail: string;
}

const failure = (error: unknown): Reach => {
  const errorCode = field(error, "code");
  const message = error instanceof Error ? firstLine(error.message) : String(error);
  return {
    ok: false,
    detail:
      typeof errorCode === "string" || typeof errorCode === "number"
        ? `${errorCode}: ${message}`
        : message,
  };
};

interface PgLogin {
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

const pgReach = async (
  login: PgLogin,
  run?: (sql: postgresClient.Sql) => Promise<string>,
): Promise<Reach> => {
  const sql = postgresClient({
    host: HOST,
    port: PG_PORT,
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
    if (run !== undefined) return { ok: true, detail: await run(sql) };
    const result = await sql`select current_user as name`;
    return { ok: true, detail: String(result[0]?.name) };
  } catch (error) {
    return failure(error);
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
};

const countNotes = async (sql: postgresClient.Sql): Promise<string> => {
  const result = await sql`select count(*)::int as count from alchemy_test_note`;
  return String(result[0]?.count);
};

/**
 * MySQL 8.4 logs in with `caching_sha2_password`, which needs TLS or the
 * server's public key. Its image makes a self-signed certificate, so MySQL is
 * reached over TLS without checking it; MariaDB without TLS.
 */
const mysqlReach = async (login: PgLogin, tls: boolean): Promise<Reach> => {
  try {
    const connection = await createConnection({
      host: HOST,
      port: ENGINE_PORT,
      user: login.user,
      password: login.password,
      database: login.database,
      connectTimeout: 3_000,
      ...(tls ? { ssl: { rejectUnauthorized: false } } : {}),
    });
    try {
      await connection.query("create table if not exists alchemy_test_note (note text)");
      await connection.query("insert into alchemy_test_note values ('alchemy-test')");
      const [result] = await connection.query("select version() as version");
      return { ok: true, detail: `version ${String(field(result, 0, "version"))}` };
    } finally {
      await connection.end();
    }
  } catch (error) {
    return failure(error);
  }
};

const mongoReach = async (login: { user: string; password: string }): Promise<Reach> => {
  const mongo = new MongoClient(`mongodb://${HOST}:${ENGINE_PORT}/`, {
    auth: { username: login.user, password: login.password },
    authSource: "admin",
    directConnection: true,
    serverSelectionTimeoutMS: 3_000,
    connectTimeoutMS: 3_000,
  });
  try {
    await mongo.connect();
    const notes = mongo.db("alchemy_test").collection("note");
    await notes.insertOne({ note: "alchemy-test" });
    const info = await mongo.db("admin").command({ buildInfo: 1 });
    return { ok: true, detail: `version ${String(info.version)}` };
  } catch (error) {
    return failure(error);
  } finally {
    await mongo.close().catch(() => undefined);
  }
};

/** AUTH then PING over RESP, the way a Redis client starts. */
const redisReach = (password: string): Promise<Reach> =>
  new Promise((resolve) => {
    const socket = new Socket();
    let received = "";
    const finish = (reach: Reach) => {
      socket.destroy();
      resolve(reach);
    };
    socket.setTimeout(3_000, () => finish({ ok: false, detail: "timeout" }));
    socket.on("error", (error) => finish(failure(error)));
    socket.on("close", () => finish({ ok: false, detail: `closed after ${code(received)}` }));
    socket.on("data", (chunk) => {
      received += chunk.toString("utf8");
      const lines = received.split("\r\n").filter((line) => line !== "");
      if (lines.length >= 2) {
        finish({ ok: lines[0] === "+OK" && lines[1] === "+PONG", detail: lines.join(" ") });
      }
    });
    socket.connect(ENGINE_PORT, HOST, () => {
      socket.write(`AUTH ${password}\r\nPING\r\n`);
    });
  });

const libsqlReach = async (login: { user: string; password: string }): Promise<Reach> => {
  const authorization = `Basic ${Buffer.from(`${login.user}:${login.password}`).toString("base64")}`;
  try {
    const response = await fetch(`http://${HOST}:${ENGINE_PORT}/v2/pipeline`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({
        requests: [
          {
            type: "execute",
            stmt: { sql: "create table if not exists alchemy_test_note (note text)" },
          },
          {
            type: "execute",
            stmt: { sql: "insert into alchemy_test_note values ('alchemy-test')" },
          },
          { type: "execute", stmt: { sql: "select count(*) from alchemy_test_note" } },
          { type: "close" },
        ],
      }),
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });
    const body = (await response.json().catch(() => undefined)) as unknown;
    const count = field(body, "results", 2, "response", "result", "rows", 0, 0, "value");
    return response.status === 200
      ? { ok: true, detail: `count ${String(count)}` }
      : { ok: false, detail: `HTTP ${response.status}` };
  } catch (error) {
    return failure(error);
  }
};

const waitReach = (read: () => Promise<Reach>, since: number, timeoutMs = 90_000) =>
  pollUntil({
    read,
    done: (reach) => reach.ok,
    describe: (reach) => (reach.ok ? "up" : `down (${reach.detail})`),
    since,
    timeoutMs,
    intervalMs: 500,
  });

const waitUnreachable = (read: () => Promise<Reach>, since: number, timeoutMs = 60_000) =>
  pollUntil({
    read,
    done: (reach) => !reach.ok,
    describe: (reach) => (reach.ok ? "up" : "down"),
    since,
    timeoutMs,
    intervalMs: 500,
  });

// ---------------------------------------------------------------------------
// Dokploy reads.

const ROW_KEEP = (engine: Engine): ReadonlyArray<string> => [
  `$.${idKey(engine)}`,
  "$.name",
  "$.appName",
  "$.description",
  "$.databaseName",
  "$.databaseUser",
  "$.dockerImage",
  "$.command",
  "$.args",
  "$.env",
  "$.externalPort",
  "$.externalGRPCPort",
  "$.externalAdminPort",
  "$.sqldNode",
  "$.sqldPrimaryUrl",
  "$.enableNamespaces",
  "$.replicaSets",
  "$.applicationStatus",
  "$.replicas",
  "$.labelsSwarm",
  "$.environmentId",
  "$.serverId",
  "$.mounts[].mountId",
  "$.mounts[].type",
  "$.mounts[].volumeName",
  "$.mounts[].mountPath",
  "$.mounts[].serviceType",
];

const SERVICE_KEEP = [
  "$.ID",
  "$.Spec.Name",
  "$.Spec.Labels",
  "$.Spec.Mode",
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  "$.Spec.TaskTemplate.ContainerSpec.Labels",
  "$.Spec.TaskTemplate.ContainerSpec.Mounts",
  "$.Spec.TaskTemplate.ContainerSpec.Command",
  "$.Spec.TaskTemplate.ContainerSpec.StopGracePeriod",
  "$.Spec.TaskTemplate.Networks",
  "$.Spec.UpdateConfig",
  "$.Spec.EndpointSpec",
  "$.Endpoint.Ports",
  "$.UpdateStatus.State",
] as const;

const TASK_KEEP = ["$[].containerId", "$[].state", "$[].currentState", "$[].error"] as const;

interface ServiceView {
  readonly exchange: Exchange;
  readonly kind: string;
  readonly id: string | undefined;
  readonly image: unknown;
  readonly forceUpdate: unknown;
  readonly replicas: unknown;
  readonly labels: Record<string, unknown>;
  /** The container's env, held in memory for comparisons only. */
  readonly env: ReadonlyMap<string, string>;
  readonly ports: string;
  readonly mounts: string;
}

const isEmpty = (exchange: Exchange): boolean =>
  exchange.body === undefined ||
  (typeof exchange.body === "object" &&
    exchange.body !== null &&
    Object.keys(exchange.body).length === 0);

const inspectService = async (name: string): Promise<ServiceView> => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: name }));
  const body = exchange.body;
  const kind = isEmpty(exchange)
    ? "nothing"
    : field(body, "Spec", "TaskTemplate") !== undefined
      ? "service"
      : field(body, "ServiceID") !== undefined
        ? "task"
        : field(body, "RepoTags") !== undefined
          ? "image"
          : "other";
  const spec = field(body, "Spec", "TaskTemplate", "ContainerSpec");
  const env = new Map<string, string>();
  for (const line of asArray(field(spec, "Env"))) {
    if (typeof line !== "string") continue;
    const at = line.indexOf("=");
    if (at > 0) env.set(line.slice(0, at), line.slice(at + 1));
  }
  const labels = field(spec, "Labels");
  const ports = asArray(field(body, "Spec", "EndpointSpec", "Ports")).map(
    (port) =>
      `${String(field(port, "PublishedPort"))}->${String(field(port, "TargetPort"))}/${String(field(port, "PublishMode"))}`,
  );
  const mounts = asArray(field(spec, "Mounts")).map(
    (mount) =>
      `${String(field(mount, "Type"))} ${String(field(mount, "Source"))} on ${String(field(mount, "Target"))}`,
  );
  const id = field(body, "ID");
  return {
    exchange,
    kind,
    id: typeof id === "string" ? id : undefined,
    image: field(spec, "Image"),
    forceUpdate: field(body, "Spec", "TaskTemplate", "ForceUpdate"),
    replicas: field(body, "Spec", "Mode", "Replicated", "Replicas"),
    labels:
      typeof labels === "object" && labels !== null ? (labels as Record<string, unknown>) : {},
    env,
    ports: ports.length === 0 ? "none" : ports.join(", "),
    mounts: mounts.length === 0 ? "none" : mounts.join(", "),
  };
};

const ownLabels = (view: ServiceView): string =>
  Object.keys(view.labels)
    .filter((key) => key.startsWith("dokploy."))
    .toSorted()
    .map((key) => `\`${key}\``)
    .join(", ") || "none";

interface Task {
  readonly id: string;
  readonly desired: string;
  readonly current: string;
}

const readTasks = async (appName: string) => {
  const exchange = ok(await call("GET", "docker.getServiceContainersByAppName", { appName }));
  const tasks: ReadonlyArray<Task> = asArray(exchange.body).map((task) => ({
    id: String(field(task, "containerId")),
    desired: String(field(task, "state")),
    current: String(field(task, "currentState")).split(" ")[0] ?? "",
  }));
  return { exchange, tasks };
};

const describeTasks = (tasks: ReadonlyArray<Task>): string =>
  tasks.length === 0 ? "none" : tasks.map((task) => `${task.desired}/${task.current}`).join(", ");
const runningTask = (tasks: ReadonlyArray<Task>): Task | undefined =>
  tasks.find((task) => task.desired === "running" && task.current === "Running");

const readOne = (db: Db) => call("GET", `${db.engine}.one`, idInput(db));

const volumeNames = async (): Promise<ReadonlyArray<string>> =>
  asArray(ok(await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
    String(field(volume, "Name")),
  );

/** Whether the server has the image, and its size as `docker images` prints it. */
const imageOnServer = async (image: string): Promise<{ cached: boolean; size: string }> => {
  const [repository, tag] = image.split(":");
  const found = asArray(ok(await call("GET", "dockerImage.getImages")).body).find(
    (item) => field(item, "Repository") === repository && field(item, "Tag") === tag,
  );
  return { cached: found !== undefined, size: String(field(found, "Size")) };
};
const imageCached = async (image: string): Promise<boolean> => (await imageOnServer(image)).cached;

/** Remove the given images, so the next run pulls them again; a removal fails while a container uses one. */
const removeImages = async (images: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const listed = asArray(ok(await call("GET", "dockerImage.getImages")).body);
    const left = listed.filter((item) =>
      images.includes(`${String(field(item, "Repository"))}:${String(field(item, "Tag"))}`),
    );
    if (left.length === 0 || Date.now() > deadline) {
      return left.map(
        (item) => `${String(field(item, "Repository"))}:${String(field(item, "Tag"))}`,
      );
    }
    for (const item of left) {
      await call("POST", "dockerImage.removeImage", {
        repository: field(item, "Repository"),
        tag: field(item, "Tag"),
        id: field(item, "ID"),
      });
    }
    await sleep(2_000);
  }
};

interface Watched {
  readonly exchange: Exchange;
  readonly ms: number;
  /** Each distinct `applicationStatus` seen while the request was open, then the one after. */
  readonly statuses: ReadonlyArray<string>;
  /** Queue jobs that named the database while the request was open. */
  readonly queued: number;
  /** `up` and `down` with the time each was first seen, when a reach check was given. */
  readonly availability: ReadonlyArray<string>;
  /** The service and its running task, read right after a 200. */
  readonly atAnswer: Rollout | undefined;
}

interface Rollout {
  /** Whether a running task has the service's current `ForceUpdate`. */
  readonly current: boolean;
  readonly text: string;
}

/** Does a task of the service's current spec run? Every database deploy raises `ForceUpdate`. */
const rollout = async (appName: string): Promise<Rollout> => {
  const service = await inspectService(appName);
  if (service.kind !== "service") {
    return { current: false, text: `the app name read ${code(service.kind)}` };
  }
  const { tasks } = await readTasks(appName);
  const running = runningTask(tasks);
  const spec = running === undefined ? undefined : await inspectService(running.id);
  const taskForce = field(spec?.exchange.body, "Spec", "ForceUpdate");
  return {
    current: running !== undefined && taskForce === service.forceUpdate,
    text: `service \`ForceUpdate\` ${code(service.forceUpdate)}, ${running === undefined ? "no running task" : `running task \`ForceUpdate\` ${code(taskForce)}`}, tasks ${describeTasks(tasks)}`,
  };
};

/**
 * Send a write that may hold the request while it deploys, and watch the
 * row's status, the deploy queue and, when given, the database itself.
 */
const watchCall = async (
  db: Db,
  operation: string,
  input: Record<string, unknown>,
  reach?: () => Promise<Reach>,
): Promise<Watched> => {
  const started = Date.now();
  let settled = false;
  const request = call("POST", operation, input, LONG).finally(() => {
    settled = true;
  });
  const statuses: Array<string> = [];
  const availability: Array<string> = [];
  let queued = 0;
  const mark = (state: string) => {
    if (availability.at(-1)?.startsWith(`${state} `) !== true) {
      availability.push(`${state} at ${seconds(Date.now() - started)}`);
    }
  };
  while (!settled) {
    const status = String(field((await readOne(db)).body, "applicationStatus"));
    if (statuses.at(-1) !== status) statuses.push(status);
    const queue = await call("GET", "deployment.queueList");
    queued = Math.max(
      queued,
      asArray(queue.body).filter((job) => JSON.stringify(job).includes(db.id)).length,
    );
    if (reach !== undefined) mark((await reach()).ok ? "up" : "down");
    await sleep(250);
  }
  const exchange = await request;
  const ms = Date.now() - started;
  const atAnswer = exchange.status === 200 ? await rollout(db.appName) : undefined;
  const status = String(field((await readOne(db)).body, "applicationStatus"));
  if (statuses.at(-1) !== status) statuses.push(status);
  if (reach !== undefined) {
    // Watch at least 20 s past the answer: an update can stop the old task after it.
    const settle = Date.now() + 20_000;
    const deadline = Date.now() + 90_000;
    for (;;) {
      const up = (await reach()).ok;
      mark(up ? "up" : "down");
      if ((up && Date.now() > settle) || Date.now() > deadline) break;
      await sleep(500);
    }
  }
  return { exchange, ms, statuses, queued, availability, atAnswer };
};

const statusText = (watched: Watched): string => watched.statuses.map(code).join(" then ");

// ---------------------------------------------------------------------------
// Set-up and clean-up.

const created: Array<Db> = [];
/** The app name of every database this run made, for the final checks. */
const appNames: Array<string> = [];

/** Create a database; LibSQL answers `true`, so its row is found by name in the environment. */
const createDb = async (
  engine: Engine,
  environmentId: string,
  input: Record<string, unknown>,
  variant: string,
): Promise<{ db: Db; exchange: Exchange; fixture: string }> => {
  const exchange = await call("POST", `${engine}.create`, { environmentId, ...input });
  const name = fixture(exchange, ROW_KEEP(engine), variant);
  ok(exchange);
  let row: unknown = exchange.body;
  if (engine === "libsql") {
    // `environment.one` lists a database's id, name and status, not its app name.
    const environment = ok(await call("GET", "environment.one", { environmentId }));
    const listed = asArray(field(environment.body, engine)).find(
      (item) => field(item, "name") === input.name,
    );
    const libsqlId = stringField(listed, idKey(engine));
    row = ok(await call("GET", "libsql.one", { libsqlId })).body;
  }
  const db: Db = {
    engine,
    id: stringField(row, idKey(engine)),
    appName: stringField(row, "appName"),
  };
  created.push(db);
  appNames.push(db.appName);
  return { db, exchange, fixture: name };
};

const removeDb = async (db: Db): Promise<Exchange> => {
  const exchange = await call("POST", `${db.engine}.remove`, idInput(db), LONG);
  const at = created.findIndex((item) => item.id === db.id);
  if (at !== -1 && exchange.status === 200) created.splice(at, 1);
  return exchange;
};

/** Remove the data volumes of the given app names once their tasks are gone. */
const removeVolumes = async (appNames: ReadonlyArray<string>): Promise<ReadonlyArray<string>> => {
  const wanted = (name: string) =>
    name.startsWith(PREFIX) || appNames.some((appName) => name === `${appName}-data`);
  const deadline = Date.now() + 120_000;
  for (;;) {
    const left = (await volumeNames()).filter(wanted);
    if (left.length === 0 || Date.now() > deadline) return left;
    for (const volumeName of left) {
      await call("POST", "dockerVolume.removeVolume", { volumeName });
    }
    await sleep(2_000);
  }
};

const removedAppNames: Array<string> = [];

// Leftovers from a crashed run: every project whose name starts with `alchemy-test-db-`.
const sweep = async (): Promise<{ projects: number; databases: number }> => {
  let projects = 0;
  let databases = 0;
  for (const db of created.splice(0)) {
    if ((await removeDb(db)).status === 200) databases++;
    removedAppNames.push(db.appName);
  }
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name !== "string" || !name.startsWith(PREFIX) || typeof projectId !== "string") {
      continue;
    }
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const engine of ENGINES) {
        for (const item of asArray(field(environment, engine))) {
          const id = field(item, idKey(engine));
          if (typeof id !== "string") continue;
          const appName = field(
            (await call("GET", `${engine}.one`, { [idKey(engine)]: id })).body,
            "appName",
          );
          await removeDb({ engine, id, appName: String(appName) });
          if (typeof appName === "string") removedAppNames.push(appName);
          databases++;
        }
      }
    }
    await call("POST", "project.remove", { projectId });
    projects++;
  }
  return { projects, databases };
};

// ---------------------------------------------------------------------------
// Postgres.

const CREATE = "Postgres create";
const DEPLOY = "Postgres deploy";
const FAILED = "A failed deploy";
const CREDENTIALS = "Database name, user and password";
const PORT = "External port";
const MOVE = "Moving between environments";
const LIFECYCLE = "Stop, start and reload";
const REMOVE = "Remove and the data volume";
const LABELS = "Labels, description and env";
const OTHERS = "MySQL, MariaDB, Mongo and Redis";
const LIBSQL = "LibSQL";
const SECRETS = "Secrets in answers";

/** Keys whose values differ between two reads of a row, ignoring the ones the call meant to set. */
const changedKeys = (before: unknown, after: unknown, ignore: ReadonlyArray<string>): string => {
  const left = (before ?? {}) as Record<string, unknown>;
  const right = (after ?? {}) as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (key) => !ignore.includes(key) && !jsonEqual(left[key], right[key]),
  );
  return keys.length === 0 ? "none" : keys.map((key) => `\`${key}\``).join(", ");
};

const postgresProbe = async (projectId: string, environmentId: string): Promise<void> => {
  // Create: what is required, what comes back and what Dokploy fills in.
  const missing = await call("POST", "postgres.create", { environmentId });
  const missingFixture = fixture(missing, VALIDATION_KEEP, "missing-fields");
  note(
    CREATE,
    "Required fields",
    `\`postgres.create\` with only \`environmentId\`: ${answer(missing)}, failing ${failedFields(missing)} (${fx(missingFixture)}). \`appName\`, \`dockerImage\`, \`description\` and \`serverId\` are optional.`,
  );

  const defaults = await createDb(
    "postgres",
    environmentId,
    {
      name: `${PREFIX}pg-defaults`,
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: "",
    },
    "defaults",
  );
  const defaultsPassword = field(defaults.exchange.body, "databasePassword");
  note(
    CREATE,
    "Defaults",
    `With \`appName\`, \`dockerImage\` and \`description\` left out and \`databasePassword\` \`""\`, it answered ${answer(defaults.exchange)}: the whole row, keys ${keysOf(defaults.exchange.body)} (${fx(defaults.fixture)}). \`dockerImage\` ${code(field(defaults.exchange.body, "dockerImage"))}, \`appName\` ${code(defaults.db.appName)}, \`applicationStatus\` ${code(field(defaults.exchange.body, "applicationStatus"))}, \`externalPort\` ${code(field(defaults.exchange.body, "externalPort"))}, \`replicas\` ${code(field(defaults.exchange.body, "replicas"))}. The empty password was replaced by a generated one of ${typeof defaultsPassword === "string" ? defaultsPassword.length : 0} characters, returned in plain text in the answer.`,
  );

  const p1 = makeCanary();
  const pg = await createDb(
    "postgres",
    environmentId,
    {
      name: `${PREFIX}pg`,
      appName: `${PREFIX}pg`,
      databaseName: "alchemy_test_a",
      databaseUser: "alchemy_test_a",
      databasePassword: p1,
      dockerImage: PG_IMAGE,
      description: "database probe",
    },
    "named",
  );
  const db = pg.db;
  const postgresId = db.id;
  const volume = `${db.appName}-data`;
  const oneBefore = ok(await readOne(db));
  const oneBeforeFixture = fixture(oneBefore, ROW_KEEP("postgres"), "before-deploy");
  const mountsBefore = asArray(field(oneBefore.body, "mounts"));
  const volumeBefore = (await volumeNames()).includes(volume);
  const serviceBefore = await inspectService(db.appName);
  note(
    CREATE,
    "Id, `appName` and the data mount",
    `\`postgres.create\` answers the row with \`postgresId\` (${fx(pg.fixture)}). The \`appName\` sent, ${code(`${PREFIX}pg`)}, came back as ${code(db.appName)}: Dokploy appends a random suffix, so the app name is known only from the answer. Before any deploy \`postgres.one\` lists ${mountsBefore.length} mount row(s): ${mountsBefore.map((mount) => `${String(field(mount, "type"))} ${code(field(mount, "volumeName"))} on ${code(field(mount, "mountPath"))}`).join(", ")} (${fx(oneBeforeFixture)}); the Docker volume ${code(volume)} exists: ${volumeBefore}, and \`docker.getConfig\` with the app name reads ${code(serviceBefore.kind)}.`,
  );
  const listedIn = async (operation: string, input: Record<string, unknown>) => {
    const exchange = ok(await call("GET", operation, input));
    const environments =
      operation === "project.one" ? asArray(field(exchange.body, "environments")) : [exchange.body];
    const item = environments
      .flatMap((environment) => asArray(field(environment, "postgres")))
      .find((entry) => field(entry, "postgresId") === postgresId);
    return item === undefined ? "does not list it" : `lists it with keys ${keysOf(item)}`;
  };
  note(
    CREATE,
    "Password in reads",
    `\`postgres.one\` returns \`databasePassword\` equal to the password sent: ${field(oneBefore.body, "databasePassword") === p1}. The create answer carries it too. \`environment.one\` ${await listedIn("environment.one", { environmentId })}; \`project.one\` ${await listedIn("project.one", { projectId })}.`,
  );

  // Labels, description and env, before the first deploy.
  const marker = `${PREFIX}${suffix()}`;
  const labelled = await call("POST", "postgres.update", {
    postgresId,
    labelsSwarm: { [MARKER_LABEL]: marker },
  });
  const labelledFixture = fixture(labelled, ["$"], "labels");
  const afterLabel = ok(await readOne(db));
  const afterLabelFixture = fixture(afterLabel, ROW_KEEP("postgres"), "after-labels");
  const described = await call("POST", "postgres.update", {
    postgresId,
    description: "database probe, changed",
  });
  const afterDescription = ok(await readOne(db));
  const afterDescriptionFixture = fixture(
    afterDescription,
    ROW_KEEP("postgres"),
    "after-description",
  );
  const envCanary = makeCanary();
  const savedEnv = await call("POST", "postgres.saveEnvironment", {
    postgresId,
    env: `ALCHEMY_TEST_NOTE=${envCanary}`,
  });
  const savedEnvFixture = fixture(savedEnv, ["$"], "env");
  const afterEnv = ok(await readOne(db));
  note(
    LABELS,
    "`labelsSwarm`",
    `\`postgres.update\` with one made-up label answered ${answer(labelled)} (${fx(labelledFixture)}); \`postgres.one\` returned it exactly: ${jsonEqual(field(afterLabel.body, "labelsSwarm"), { [MARKER_LABEL]: marker })} (${fx(afterLabelFixture)}).`,
  );
  note(
    LABELS,
    "An update that omits them",
    `\`postgres.update\` with only \`description\` answered ${answer(described)}; the labels stayed: ${jsonEqual(field(afterDescription.body, "labelsSwarm"), { [MARKER_LABEL]: marker })}, and the only fields that changed are ${changedKeys(afterLabel.body, afterDescription.body, ["description"])} besides \`description\` (${fx(afterDescriptionFixture)}). \`dockerImage\` was not sent and stayed ${code(field(afterDescription.body, "dockerImage"))}.`,
  );
  note(
    LABELS,
    "`env`",
    `\`postgres.saveEnvironment\` answered ${answer(savedEnv)} (${fx(savedEnvFixture)}); \`postgres.one\` returns \`env\` in plain text, equal to what was sent: ${field(afterEnv.body, "env") === `ALCHEMY_TEST_NOTE=${envCanary}`}.`,
  );

  // The first deploy pulls an image the server does not have.
  const cachedBefore = await imageCached(PG_IMAGE);
  const cold = await watchCall(db, "postgres.deploy", { postgresId });
  const coldFixture = fixture(
    cold.exchange,
    ["$.postgresId", "$.appName", "$.applicationStatus", "$.dockerImage"],
    "cold",
  );
  ok(cold.exchange);
  const pulled = await imageOnServer(PG_IMAGE);
  const cachedAfter = pulled.cached;
  const rowsAfter = await call("GET", "deployment.all", { applicationId: postgresId });
  const rowsFixture = fixture(rowsAfter, [...ERROR_KEEP, "$[].deploymentId"], "postgres");
  const service = await inspectService(db.appName);
  const serviceFixture = fixture(service.exchange, SERVICE_KEEP, "postgres");
  const tasks = await readTasks(db.appName);
  const tasksFixture = fixture(tasks.exchange, TASK_KEEP, "postgres");
  const running = runningTask(tasks.tasks);
  const listing = ok(await call("GET", "swarm.getNodeApps"));
  const listed = asArray(listing.body).find((entry) => field(entry, "Name") === db.appName);
  const task = running === undefined ? undefined : await inspectService(running.id);
  const serviceId = task === undefined ? undefined : field(task.exchange.body, "ServiceID");
  timing(
    "Cold `postgres.deploy`",
    `${seconds(cold.ms)} from request to answer, pulling ${code(PG_IMAGE)} (${pulled.size} unpacked); the image was cached before: ${cachedBefore}, after: ${cachedAfter}.`,
  );
  note(
    DEPLOY,
    "Synchronous, no deployment row",
    `The request stayed open for the whole deploy (${seconds(cold.ms)}, cold), and \`applicationStatus\` read ${statusText(cold)}. No queue job named the database. \`deployment.all\` with the \`postgresId\` answered ${answer(rowsAfter)} of ${asArray(rowsAfter.body).length} row(s) (${fx(rowsFixture)}): a database deploy leaves no deployment row and no log to read. From source: the router awaits \`deployPostgres\`, which pulls the image, creates or updates the service, then polls the tasks until enough run (45 s at most) before it writes \`done\`; any error writes \`error\` and answers 500.`,
  );
  note(
    DEPLOY,
    "The Swarm service",
    `\`docker.getConfig\` with the app name reads ${code(service.kind)} with \`Spec.Name\` ${code(field(service.exchange.body, "Spec", "Name"))} (${fx(serviceFixture)}): image ${code(service.image)}, mode ${code(field(service.exchange.body, "Spec", "Mode"))}, \`ForceUpdate\` ${code(service.forceUpdate)}, mounts ${service.mounts}, published ports ${service.ports}, \`EndpointSpec.Mode\` ${code(field(service.exchange.body, "Spec", "EndpointSpec", "Mode"))}, \`UpdateConfig\` ${code(field(service.exchange.body, "Spec", "UpdateConfig"))}, stop grace period ${code(field(service.exchange.body, "Spec", "TaskTemplate", "ContainerSpec", "StopGracePeriod"))}. Container env names: ${[...service.env.keys()].map(code).join(", ")}; \`POSTGRES_PASSWORD\` equals the row's password: ${service.env.get("POSTGRES_PASSWORD") === p1}, so \`docker.getConfig\` returns the database password in plain text. Container labels: ${ownLabels(service)}, and the made-up row label is there too: ${service.labels[MARKER_LABEL] === marker}.`,
  );
  note(
    DEPLOY,
    "Finding the service by id",
    `\`${OWNER_LABEL}\` equals the \`postgresId\`: ${service.labels[OWNER_LABEL] === postgresId}. The running task reads ${code(task?.kind)} with \`ServiceID\` equal to the service's \`ID\`: ${serviceId === service.id}. \`swarm.getNodeApps\` lists the app name under an id that is a prefix of the service's: ${typeof field(listed, "ID") === "string" && service.id?.startsWith(String(field(listed, "ID"))) === true}. A database service runs a registry image, so no build ever tags an image with the app name, and reading the app name keeps returning the service. So \`resolveService\` in src/api/docker.ts finds a database's service at its second step, the app name, and its ownership check holds when the database id is passed where it expects the application id.`,
  );

  // The external port: it deploys by itself.
  const loginA: PgLogin = { user: "alchemy_test_a", password: p1, database: "alchemy_test_a" };
  const forceBeforePort = service.forceUpdate;
  const portSent = Date.now();
  const opened = await watchCall(db, "postgres.saveExternalPort", {
    postgresId,
    externalPort: PG_PORT,
  });
  const openedFixture = fixture(
    opened.exchange,
    [...ERROR_KEEP, "$.postgresId", "$.externalPort", "$.applicationStatus"],
    "open",
  );
  ok(opened.exchange);
  const firstQuery = await waitReach(() => pgReach(loginA), portSent);
  const withPort = await inspectService(db.appName);
  const withPortFixture = fixture(withPort.exchange, SERVICE_KEEP, "postgres-with-port");
  const oneWithPort = ok(await readOne(db));
  const rowsAfterPort = await call("GET", "deployment.all", { applicationId: postgresId });
  note(
    PORT,
    "`saveExternalPort` deploys by itself",
    `\`postgres.saveExternalPort\` with ${PG_PORT} answered ${answer(opened.exchange)} after ${seconds(opened.ms)} (${fx(openedFixture)}); the answer is the row as read before the change, \`externalPort\` ${code(field(opened.exchange.body, "externalPort"))}. While it was open \`applicationStatus\` read ${statusText(opened)}. The service's \`ForceUpdate\` went ${code(forceBeforePort)} to ${code(withPort.forceUpdate)} and it now publishes ${withPort.ports} (${fx(withPortFixture)}): published in \`host\` mode, so the port is bound on the node running the task, not on every node. \`postgres.one\` says \`externalPort\` ${code(field(oneWithPort.body, "externalPort"))}. \`deployment.all\` with the id answered ${answer(rowsAfterPort)} of ${asArray(rowsAfterPort.body).length} row(s): there is no deployment row to follow, the request itself is the deploy.`,
  );
  timing(
    "`postgres.saveExternalPort` open",
    `${seconds(opened.ms)} to the answer; the first query through the port succeeded ${seconds(firstQuery.ms)} after the request was sent (${firstQuery.seen.join(", ")}).`,
  );
  const wrote = await pgReach(loginA, async (sql) => {
    await sql`create table if not exists alchemy_test_note (note text)`;
    await sql`insert into alchemy_test_note values ('alchemy-test')`;
    return countNotes(sql);
  });

  // A failed deploy: an image tag that does not exist, on a new database and on the running one.
  const bad = await createDb(
    "postgres",
    environmentId,
    {
      name: `${PREFIX}pg-bad`,
      appName: `${PREFIX}pg-bad`,
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: makeCanary(),
      dockerImage: BAD_PG_IMAGE,
    },
    "bad-image",
  );
  const conflict = await call("POST", "postgres.saveExternalPort", {
    postgresId: bad.db.id,
    externalPort: PG_PORT,
  });
  const conflictFixture = fixture(conflict, ERROR_KEEP, "conflict");
  const badAfterConflict = ok(await readOne(bad.db));
  note(
    PORT,
    "A port another service publishes",
    `\`postgres.saveExternalPort\` on a second database with ${PG_PORT}, which the first one publishes: ${answer(conflict)} (${fx(conflictFixture)}); its \`externalPort\` stayed ${code(field(badAfterConflict.body, "externalPort"))}. From source: \`checkPortInUse\` asks Docker which container publishes the port.`,
  );
  const badDeploy = await watchCall(bad.db, "postgres.deploy", { postgresId: bad.db.id });
  const badDeployFixture = fixture(badDeploy.exchange, ERROR_KEEP, "bad-image");
  const badOne = ok(await readOne(bad.db));
  const badService = await inspectService(bad.db.appName);
  const badTasks = await readTasks(bad.db.appName);
  note(
    FAILED,
    "A new database",
    `\`postgres.deploy\` with ${code(BAD_PG_IMAGE)} answered ${answer(badDeploy.exchange)} after ${seconds(badDeploy.ms)} (${fx(badDeployFixture)}). \`applicationStatus\` read ${statusText(badDeploy)} and stayed ${code(field(badOne.body, "applicationStatus"))}. \`docker.getConfig\` with its app name read ${code(badService.kind)}, and it had ${badTasks.tasks.length} task(s): the pull fails before any service is made.`,
  );
  ok(await call("POST", "postgres.update", { postgresId, dockerImage: BAD_PG_IMAGE }));
  const badRedeploy = await watchCall(db, "postgres.deploy", { postgresId }, () => pgReach(loginA));
  const badRedeployFixture = fixture(badRedeploy.exchange, ERROR_KEEP, "bad-image-running");
  const afterBad = await inspectService(db.appName);
  const afterBadOne = ok(await readOne(db));
  const stillServing = await pgReach(loginA, countNotes);
  note(
    FAILED,
    "A running database",
    `After \`postgres.update\` to ${code(BAD_PG_IMAGE)}, \`postgres.deploy\` answered ${answer(badRedeploy.exchange)} after ${seconds(badRedeploy.ms)} (${fx(badRedeployFixture)}); \`applicationStatus\` read ${statusText(badRedeploy)}. The service kept image ${code(afterBad.image)} and \`ForceUpdate\` ${code(afterBad.forceUpdate)}, and the database answered throughout (${badRedeploy.availability.join(", ")}): the notes table still has ${stillServing.detail} row(s). So the row says \`error\` and names an image that never ran, while the old version serves. \`postgres.one\` then says \`dockerImage\` ${code(field(afterBadOne.body, "dockerImage"))}.`,
  );
  ok(await call("POST", "postgres.update", { postgresId, dockerImage: PG_IMAGE }));

  // Credentials: what changes the running database and what changes only the row.
  const p2 = makeCanary();
  const loginA2: PgLogin = { ...loginA, password: p2 };
  const changeSent = Date.now();
  const changed = await call("POST", "postgres.changePassword", { postgresId, password: p2 }, LONG);
  const changedMs = Date.now() - changeSent;
  const changedFixture = fixture(changed, [...ERROR_KEEP, "$"], "running");
  const afterChange = ok(await readOne(db));
  const serviceAfterChange = await inspectService(db.appName);
  const newWorks = await pgReach(loginA2);
  const oldWorks = await pgReach(loginA);
  note(
    CREDENTIALS,
    "`changePassword`",
    `\`postgres.changePassword\` answered ${answer(changed)} after ${seconds(changedMs)} (${fx(changedFixture)}). The new password logs in: ${newWorks.ok}; the old one: ${oldWorks.ok ? "still logs in" : `refused (${oldWorks.detail})`}. \`postgres.one\` holds the new password: ${field(afterChange.body, "databasePassword") === p2}. The service env still has the old one: ${serviceAfterChange.env.get("POSTGRES_PASSWORD") === p1}, with \`ForceUpdate\` ${code(serviceAfterChange.forceUpdate)}, so no deploy ran. From source: it runs \`ALTER USER\` with \`psql\` inside the running container as the row's \`databaseUser\`, in the same transaction as the row update.`,
  );

  const p3 = makeCanary();
  const loginB: PgLogin = { user: "alchemy_test_b", password: p3, database: "alchemy_test_b" };
  const renamed = await call("POST", "postgres.update", {
    postgresId,
    databaseName: "alchemy_test_b",
    databaseUser: "alchemy_test_b",
    databasePassword: p3,
  });
  const renamedFixture = fixture(renamed, [...ERROR_KEEP, "$"], "credentials");
  const afterRename = ok(await readOne(db));
  const afterRenameFixture = fixture(afterRename, ROW_KEEP("postgres"), "after-credentials");
  const renameService = await inspectService(db.appName);
  const oldAfterRename = await pgReach(loginA2);
  const newAfterRename = await pgReach(loginB);
  note(
    CREDENTIALS,
    "`update` of name, user and password",
    `\`postgres.update\` with a new \`databaseName\`, \`databaseUser\` and \`databasePassword\` answered ${answer(renamed)} (${fx(renamedFixture)}); \`postgres.one\` then says ${code(field(afterRename.body, "databaseName"))} and ${code(field(afterRename.body, "databaseUser"))}, and holds the new password: ${field(afterRename.body, "databasePassword") === p3} (${fx(afterRenameFixture)}). Nothing else moved: the service env still says \`POSTGRES_DB\` ${code(renameService.env.get("POSTGRES_DB"))}, \`ForceUpdate\` ${code(renameService.forceUpdate)}. The old login ${oldAfterRename.ok ? "still works" : `fails (${oldAfterRename.detail})`}; the new one ${newAfterRename.ok ? "works" : `fails (${newAfterRename.detail})`}.`,
  );
  const credentialsDeploy = await watchCall(db, "postgres.deploy", { postgresId }, () =>
    pgReach(loginA2),
  );
  ok(credentialsDeploy.exchange);
  const redeployed = await inspectService(db.appName);
  const oldAfterDeploy = await pgReach(loginA2, countNotes);
  const newAfterDeploy = await pgReach(loginB);
  const databases = await pgReach(loginA2, async (sql) => {
    const result =
      await sql`select datname from pg_database where datname like 'alchemy_test%' order by 1`;
    return result.map((item) => String(item.datname)).join(", ");
  });
  note(
    CREDENTIALS,
    "After the next deploy",
    `The deploy answered ${answer(credentialsDeploy.exchange)} after ${seconds(credentialsDeploy.ms)}. The service env now says \`POSTGRES_DB\` ${code(redeployed.env.get("POSTGRES_DB"))} and \`POSTGRES_USER\` ${code(redeployed.env.get("POSTGRES_USER"))}, with the row's new password: ${redeployed.env.get("POSTGRES_PASSWORD") === p3}. The running database did not follow: the old login ${oldAfterDeploy.ok ? `still works and the notes table has ${oldAfterDeploy.detail} row(s)` : `fails (${oldAfterDeploy.detail})`}; the new login ${newAfterDeploy.ok ? "works" : `fails (${newAfterDeploy.detail})`}; the databases named \`alchemy_test*\` are ${code(databases.detail)}. The official image reads \`POSTGRES_DB\`, \`POSTGRES_USER\` and \`POSTGRES_PASSWORD\` only when the data directory is empty, so changing them changes the row and the service env, never the database. The database was ${credentialsDeploy.availability.join(", ")} while the deploy ran.`,
  );
  const p4 = makeCanary();
  const driftSent = Date.now();
  const drifted = await call("POST", "postgres.changePassword", { postgresId, password: p4 }, LONG);
  const driftedMs = Date.now() - driftSent;
  const driftedFixture = fixture(drifted, ERROR_KEEP, "unknown-user");
  const afterDrift = ok(await readOne(db));
  const stillOld = await pgReach(loginA2);
  note(
    CREDENTIALS,
    "`changePassword` once the row names a user the database lacks",
    `${answer(drifted)} after ${seconds(driftedMs)} (${fx(driftedFixture)}). The row's password is still the one before: ${field(afterDrift.body, "databasePassword") === p3}, the new one: ${field(afterDrift.body, "databasePassword") === p4}. The real login still works: ${stillOld.ok}.`,
  );
  // Put the row back in line with the database for the steps that follow.
  ok(
    await call("POST", "postgres.update", {
      postgresId,
      databaseName: "alchemy_test_a",
      databaseUser: "alchemy_test_a",
      databasePassword: p2,
    }),
  );

  // Move to another environment.
  const staging = ok(
    await call("POST", "environment.create", {
      projectId,
      name: `${PREFIX}staging`,
      description: "database probe",
    }),
  );
  const stagingId = stringField(staging.body, "environmentId");
  const beforeMove = await inspectService(db.appName);
  const tasksBeforeMove = await readTasks(db.appName);
  const moveSent = Date.now();
  const moved = await call("POST", "postgres.move", {
    postgresId,
    targetEnvironmentId: stagingId,
  });
  const moveMs = Date.now() - moveSent;
  const movedFixture = fixture(
    moved,
    [...ERROR_KEEP, "$.postgresId", "$.environmentId", "$.appName", "$.applicationStatus"],
    "move",
  );
  const afterMove = ok(await readOne(db));
  const sourceEnvironment = ok(await call("GET", "environment.one", { environmentId }));
  const targetEnvironment = ok(await call("GET", "environment.one", { environmentId: stagingId }));
  const inEnvironment = (body: unknown) =>
    asArray(field(body, "postgres")).some((item) => field(item, "postgresId") === postgresId);
  const serviceAfterMove = await inspectService(db.appName);
  const tasksAfterMove = await readTasks(db.appName);
  const reachAfterMove = await pgReach(loginA2);
  note(
    MOVE,
    "`postgres.move`",
    `Answered ${answer(moved)} after ${seconds(moveMs)} (${fx(movedFixture)}): the updated row, \`environmentId\` the target: ${field(moved.body, "environmentId") === stagingId}, password included: ${field(moved.body, "databasePassword") === p2}. \`postgres.one\` agrees: ${field(afterMove.body, "environmentId") === stagingId}; the source environment still lists it: ${inEnvironment(sourceEnvironment.body)}, the target lists it: ${inEnvironment(targetEnvironment.body)}. The service did not change: \`ForceUpdate\` ${code(beforeMove.forceUpdate)} to ${code(serviceAfterMove.forceUpdate)}, the running task is the same: ${runningTask(tasksBeforeMove.tasks)?.id === runningTask(tasksAfterMove.tasks)?.id}, the database answers: ${reachAfterMove.ok}. Its \`${ENVIRONMENT_LABEL}\` label still names the old environment: ${serviceAfterMove.labels[ENVIRONMENT_LABEL] === environmentId}.`,
  );
  const moveDeploy = await watchCall(db, "postgres.deploy", { postgresId }, () => pgReach(loginA2));
  ok(moveDeploy.exchange);
  const serviceAfterMoveDeploy = await inspectService(db.appName);
  const movedServiceFixture = fixture(
    serviceAfterMoveDeploy.exchange,
    SERVICE_KEEP,
    "postgres-after-move",
  );
  note(
    MOVE,
    "The next deploy",
    `It answered ${answer(moveDeploy.exchange)} after ${seconds(moveDeploy.ms)} and rewrote the label to the new environment: ${serviceAfterMoveDeploy.labels[ENVIRONMENT_LABEL] === stagingId} (${fx(movedServiceFixture)}). The database was ${moveDeploy.availability.join(", ")}: the update order is \`stop-first\`, so every deploy takes the database down for a moment.`,
  );
  note(
    DEPLOY,
    "What a 200 means on a running service",
    `Each write below updated the running service, and the probe read the service right after the answer. \`saveExternalPort\` (${seconds(opened.ms)}): ${opened.atAnswer?.text ?? "no read"}, new task running: ${opened.atAnswer?.current === true}. \`deploy\` after the credential change (${seconds(credentialsDeploy.ms)}): ${credentialsDeploy.atAnswer?.text ?? "no read"}, new task running: ${credentialsDeploy.atAnswer?.current === true}; the database was ${credentialsDeploy.availability.join(", ")}. \`deploy\` after the move (${seconds(moveDeploy.ms)}): ${moveDeploy.atAnswer?.text ?? "no read"}, new task running: ${moveDeploy.atAnswer?.current === true}; the database was ${moveDeploy.availability.join(", ")}. From source: the deploy's convergence check counts tasks whose desired state is \`running\` and that run, whatever their spec, so the old task, still running when Swarm has not yet begun the \`stop-first\` update, satisfies it. A 200 then says only that Swarm accepted the new spec; the provider must wait for a task with the service's current \`ForceUpdate\` itself.`,
  );
  rows.push({
    id: "8",
    claim:
      "`postgres.deploy` is synchronous: on a cold pull it holds the HTTP request through the pull and the start of the new service, and answers once a task of it runs.",
    verdict:
      cold.exchange.status === 200 &&
      !cachedBefore &&
      cold.atAnswer?.current === true &&
      cold.queued === 0
        ? "confirmed"
        : cold.exchange.status === 200 && running !== undefined
          ? "partly"
          : "refuted",
    evidence: `With ${code(PG_IMAGE)} not on the server (cached before: ${cachedBefore}, after: ${cachedAfter}, ${pulled.size} unpacked), \`postgres.deploy\` answered ${answer(cold.exchange)} after ${seconds(cold.ms)} (${fx(coldFixture)}). While the request was open \`postgres.one\` said ${statusText(cold)}, and \`deployment.queueList\` held ${cold.queued} job(s) for the database. Right after the answer: ${cold.atAnswer?.text ?? "no read"}, so a task of the new spec ran: ${cold.atAnswer?.current === true} (${fx(tasksFixture)}). The two deploys of the cached image onto the running service answered after ${seconds(credentialsDeploy.ms)} and ${seconds(moveDeploy.ms)}. On a running service the answer can come before the new task runs; see the deploy section. The answer is the row as read before the deploy, \`applicationStatus\` ${code(field(cold.exchange.body, "applicationStatus"))}, password included.`,
  });
  timing(
    "Warm `postgres.deploy`",
    `${seconds(credentialsDeploy.ms)} and ${seconds(moveDeploy.ms)} for two deploys of the cached image onto the running service; the database was ${credentialsDeploy.availability.join(", ")} and ${moveDeploy.availability.join(", ")}.`,
  );

  // Stop, start and reload.
  const stopSent = Date.now();
  const stopped = await call("POST", "postgres.stop", { postgresId }, LONG);
  const stopMs = Date.now() - stopSent;
  const stoppedFixture = fixture(
    stopped,
    [...ERROR_KEEP, "$.postgresId", "$.applicationStatus"],
    "stop",
  );
  const stoppedOne = ok(await readOne(db));
  const stoppedService = await inspectService(db.appName);
  const down = await waitUnreachable(() => pgReach(loginA2), stopSent);
  note(
    LIFECYCLE,
    "`postgres.stop`",
    `Answered ${answer(stopped)} after ${seconds(stopMs)} (${fx(stoppedFixture)}), the row from before the stop with \`applicationStatus\` ${code(field(stopped.body, "applicationStatus"))}. \`postgres.one\` then says ${code(field(stoppedOne.body, "applicationStatus"))}; the service stays with replicas ${code(stoppedService.replicas)}; the database stopped answering ${seconds(down.ms)} after the request was sent.`,
  );
  const startSent = Date.now();
  const started = await call("POST", "postgres.start", { postgresId }, LONG);
  const startMs = Date.now() - startSent;
  const startedFixture = fixture(
    started,
    [...ERROR_KEEP, "$.postgresId", "$.applicationStatus"],
    "start",
  );
  const startedOne = ok(await readOne(db));
  const startedService = await inspectService(db.appName);
  const up = await waitReach(() => pgReach(loginA2), startSent);
  const keptRows = await pgReach(loginA2, countNotes);
  note(
    LIFECYCLE,
    "`postgres.start`",
    `Answered ${answer(started)} after ${seconds(startMs)} (${fx(startedFixture)}), again the row from before, \`applicationStatus\` ${code(field(started.body, "applicationStatus"))}. \`postgres.one\` then says ${code(field(startedOne.body, "applicationStatus"))}; replicas ${code(startedService.replicas)}, \`ForceUpdate\` ${code(startedService.forceUpdate)}; the database answered ${seconds(up.ms)} after the request was sent, with ${keptRows.detail} row(s) in the notes table.`,
  );
  const reloadNoName = await call("POST", "postgres.reload", { postgresId });
  const reloadNoNameFixture = fixture(reloadNoName, VALIDATION_KEEP, "without-app-name");
  const forceBeforeReload = startedService.forceUpdate;
  const tasksBeforeReload = await readTasks(db.appName);
  const reloadSent = Date.now();
  const reloaded = await call("POST", "postgres.reload", { postgresId, appName: db.appName }, LONG);
  const reloadMs = Date.now() - reloadSent;
  const reloadedFixture = fixture(reloaded, [...ERROR_KEEP, "$"], "reload");
  const reloadedOne = ok(await readOne(db));
  const reloadedService = await inspectService(db.appName);
  const reloadUp = await waitReach(() => pgReach(loginA2), reloadSent);
  const tasksAfterReload = await readTasks(db.appName);
  note(
    LIFECYCLE,
    "`postgres.reload`",
    `Without \`appName\`: ${answer(reloadNoName)}, failing ${failedFields(reloadNoName)} (${fx(reloadNoNameFixture)}). With it: ${answer(reloaded)} after ${seconds(reloadMs)} (${fx(reloadedFixture)}); \`applicationStatus\` ${code(field(reloadedOne.body, "applicationStatus"))}, \`ForceUpdate\` ${code(forceBeforeReload)} to ${code(reloadedService.forceUpdate)}, a new task: ${runningTask(tasksBeforeReload.tasks)?.id !== runningTask(tasksAfterReload.tasks)?.id}; the database answered again ${seconds(reloadUp.ms)} after the request was sent (${reloadUp.seen.join(", ")}). From source: \`reload\` is a stop then a start, scaling to 0 and back to 1, not a service update, so it never applies a row change.`,
  );
  timing(
    "Stop, start, reload",
    `\`stop\` ${seconds(stopMs)}, \`start\` ${seconds(startMs)} (answers ${seconds(up.ms)} after), \`reload\` ${seconds(reloadMs)} (answers ${seconds(reloadUp.ms)} after).`,
  );

  // Close the port.
  const closeSent = Date.now();
  let closed = await call(
    "POST",
    "postgres.saveExternalPort",
    { postgresId, externalPort: null },
    LONG,
  );
  let closedWith: unknown = null;
  const closedNullFixture = fixture(closed, [...ERROR_KEEP, "$.externalPort"], "close-null");
  let closedZeroFixture: string | undefined;
  if (closed.status !== 200) {
    closed = await call("POST", "postgres.saveExternalPort", { postgresId, externalPort: 0 }, LONG);
    closedWith = 0;
    closedZeroFixture = fixture(closed, [...ERROR_KEEP, "$.externalPort"], "close-zero");
  }
  const closeMs = Date.now() - closeSent;
  const closedOne = ok(await readOne(db));
  const closedService = await inspectService(db.appName);
  const portGone = await waitUnreachable(() => pgReach(loginA2), closeSent);
  note(
    PORT,
    "Closing it",
    `\`externalPort\` \`null\`: ${closedWith === null ? answer(closed) : "refused"} (${fx(closedNullFixture)})${closedZeroFixture === undefined ? "" : `; \`0\`: ${answer(closed)} (${fx(closedZeroFixture)})`}, after ${seconds(closeMs)} in all. \`postgres.one\` then says \`externalPort\` ${code(field(closedOne.body, "externalPort"))}; the service publishes ${closedService.ports}, \`ForceUpdate\` ${code(closedService.forceUpdate)}; the port stopped answering ${seconds(portGone.ms)} after the first request was sent.`,
  );

  // Remove: the row, the service and the volume.
  const removeSent = Date.now();
  const removed = await removeDb(db);
  const removeMs = Date.now() - removeSent;
  const removedFixture = fixture(
    removed,
    [...ERROR_KEEP, "$.postgresId", "$.appName", "$.applicationStatus", "$.mounts[].volumeName"],
    "remove",
  );
  const oneAfterRemove = await readOne(db);
  const oneAfterRemoveFixture = fixture(oneAfterRemove, ERROR_KEEP, "after-remove");
  const serviceGone = await pollUntil({
    read: () => inspectService(db.appName),
    done: (view) => view.kind === "nothing",
    since: removeSent,
    timeoutMs: 60_000,
  });
  await sleep(5_000);
  const volumeKept = (await volumeNames()).includes(volume);
  const files = await call("GET", "dockerVolume.listVolumeFiles", {
    volumeName: volume,
    path: "/",
  });
  const filesFixture = fixture(files, [...ERROR_KEEP, "$[].name", "$[].isDirectory"], "postgres");
  const fileNames = asArray(files.body).map((item) => String(field(item, "name")));
  const removeVolumeSent = Date.now();
  let volumeRemoved: Exchange | undefined;
  for (;;) {
    volumeRemoved = await call("POST", "dockerVolume.removeVolume", { volumeName: volume });
    if (volumeRemoved.status === 200 || Date.now() - removeVolumeSent > 60_000) break;
    await sleep(2_000);
  }
  const volumeRemovedFixture = fixture(volumeRemoved, [...ERROR_KEEP, "$"], "postgres");
  const volumeLeft = (await volumeNames()).includes(volume);
  const removeMissing = await call("POST", "postgres.remove", { postgresId: MISSING_ID });
  const removeMissingFixture = fixture(removeMissing, ERROR_KEEP, "not-found");
  const oneMissing = await call("GET", "postgres.one", { postgresId: MISSING_ID });
  const oneMissingFixture = fixture(oneMissing, ERROR_KEEP, "not-found");
  note(
    REMOVE,
    "`postgres.remove`",
    `Answered ${answer(removed)} after ${seconds(removeMs)} (${fx(removedFixture)}): the row as it was, password included: ${field(removed.body, "databasePassword") === p2}. \`postgres.one\` then answered ${answer(oneAfterRemove)} (${fx(oneAfterRemoveFixture)}). The service read ${code(serviceGone.last.kind)} ${seconds(serviceGone.ms)} after the request. From source: \`remove\` runs \`docker service rm\`, cancels backup jobs and deletes the row, and swallows the error of each step, so a 200 does not prove the service is gone.`,
  );
  note(
    REMOVE,
    "The data volume",
    `The volume is named \`<appName>-data\`, here ${code(volume)}, from the mount row \`create\` adds. Five seconds after the service was gone it still existed: ${volumeKept}. \`dockerVolume.listVolumeFiles\` at \`/\` answered ${answer(files)} with ${fileNames.length} entries, including \`PG_VERSION\`: ${fileNames.includes("PG_VERSION")} (${fx(filesFixture)}): the data survives the delete. \`dockerVolume.removeVolume\` answered ${answer(volumeRemoved)} ${seconds(Date.now() - removeVolumeSent)} after the first try (${fx(volumeRemovedFixture)}); the volume is still listed: ${volumeLeft}. It fails while a container, even a stopped one, still uses the volume.`,
  );
  note(
    REMOVE,
    "Ids that name nothing",
    `\`postgres.remove\` ${answer(removeMissing)} (${fx(removeMissingFixture)}); \`postgres.one\` ${answer(oneMissing)} (${fx(oneMissingFixture)}).`,
  );
  timing(
    "Remove",
    `\`postgres.remove\` ${seconds(removeMs)}; the service read nothing ${seconds(serviceGone.ms)} after the request.`,
  );

  for (const other of [defaults.db, bad.db]) {
    const answerText = answer(await removeDb(other));
    note(REMOVE, `\`postgres.remove\` of ${code(other.appName)}`, answerText);
  }
  note(
    CREDENTIALS,
    "Notes table",
    `Before the credential changes the probe created a table and wrote one row through the port: ${wrote.ok ? `${wrote.detail} row(s)` : wrote.detail}.`,
  );
};

// ---------------------------------------------------------------------------
// MySQL, MariaDB, Mongo and Redis.

interface EngineCase {
  readonly engine: Exclude<Engine, "postgres" | "libsql">;
  readonly image: string;
  readonly input: (password: string) => Record<string, unknown>;
  readonly reach: (password: string) => Promise<Reach>;
}

const ENGINE_CASES: ReadonlyArray<EngineCase> = [
  {
    engine: "mysql",
    image: "mysql:8.4",
    input: (password) => ({
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: password,
      databaseRootPassword: makeCanary(),
    }),
    reach: (password) =>
      mysqlReach({ user: "alchemy_test", password, database: "alchemy_test" }, true),
  },
  {
    engine: "mariadb",
    image: "mariadb:11.4",
    input: (password) => ({
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: password,
      databaseRootPassword: makeCanary(),
    }),
    reach: (password) =>
      mysqlReach({ user: "alchemy_test", password, database: "alchemy_test" }, false),
  },
  {
    engine: "mongo",
    image: "mongo:8.0",
    input: (password) => ({ databaseUser: "alchemy_test", databasePassword: password }),
    reach: (password) => mongoReach({ user: "alchemy_test", password }),
  },
  {
    engine: "redis",
    image: "redis:7.4-alpine",
    input: (password) => ({ databasePassword: password }),
    reach: (password) => redisReach(password),
  },
];

const enginesProbe = async (environmentId: string): Promise<void> => {
  const defaults: Array<{ engine: Engine; image: unknown; deploy?: string; status?: unknown }> = [];
  for (const item of ENGINE_CASES) {
    const { engine } = item;
    const missing = await call("POST", `${engine}.create`, { environmentId });
    const missingFixture = fixture(missing, VALIDATION_KEEP, `${engine}-missing-fields`);

    // The image Dokploy picks when none is sent; MariaDB's and Mongo's are deployed.
    const fallback = await createDb(
      engine,
      environmentId,
      { name: `${PREFIX}${engine}-default`, ...item.input(makeCanary()) },
      `${engine}-default-image`,
    );
    const image = field(fallback.exchange.body, "dockerImage");
    if (engine === "mariadb" || engine === "mongo") {
      const deployed = await watchCall(fallback.db, `${engine}.deploy`, idInput(fallback.db));
      const deployedFixture = fixture(deployed.exchange, ERROR_KEEP, `${engine}-default-image`);
      defaults.push({
        engine,
        image,
        deploy: `${answer(deployed.exchange)} after ${seconds(deployed.ms)} (${fx(deployedFixture)})`,
        status: field((await readOne(fallback.db)).body, "applicationStatus"),
      });
    } else {
      defaults.push({ engine, image });
    }
    await removeDb(fallback.db);

    const password = makeCanary();
    const made = await createDb(
      engine,
      environmentId,
      {
        name: `${PREFIX}${engine}`,
        appName: `${PREFIX}${engine}`,
        dockerImage: item.image,
        description: "database probe",
        ...item.input(password),
      },
      engine,
    );
    const { db } = made;
    const one = ok(await readOne(db));
    const mount = asArray(field(one.body, "mounts"))[0];
    const cachedBefore = await imageCached(item.image);
    const deployed = await watchCall(db, `${engine}.deploy`, idInput(db));
    const deployedFixture = fixture(
      deployed.exchange,
      [...ERROR_KEEP, `$.${idKey(engine)}`, "$.applicationStatus"],
      `${engine}-deploy`,
    );
    const service = await inspectService(db.appName);
    const serviceFixture = fixture(
      service.exchange,
      SERVICE_KEEP.filter((path) => path !== "$.Spec.TaskTemplate.ContainerSpec.Command"),
      engine,
    );
    const portSent = Date.now();
    const opened = await watchCall(db, `${engine}.saveExternalPort`, {
      ...idInput(db),
      externalPort: ENGINE_PORT,
    });
    const openedFixture = fixture(opened.exchange, ERROR_KEEP, `${engine}-open`);
    const reached = await waitReach(() => item.reach(password), portSent);
    const secretInSpec =
      [...service.env.values()].includes(password) ||
      JSON.stringify(
        field(service.exchange.body, "Spec", "TaskTemplate", "ContainerSpec", "Args") ?? [],
      ).includes(password);
    const removeSent = Date.now();
    const removed = await removeDb(db);
    const removeMs = Date.now() - removeSent;
    const removedFixture = fixture(
      removed,
      [...ERROR_KEEP, `$.${idKey(engine)}`, "$.appName"],
      `${engine}-remove`,
    );
    const after = await readOne(db);
    const afterFixture = fixture(after, ERROR_KEEP, `${engine}-after-remove`);
    await pollUntil({
      read: () => inspectService(db.appName),
      done: (view) => view.kind === "nothing",
      since: removeSent,
      timeoutMs: 60_000,
    });
    const volumeKept = (await volumeNames()).includes(`${db.appName}-data`);
    note(
      OTHERS,
      `${engine}: create`,
      `Without fields: ${answer(missing)}, failing ${failedFields(missing)} (${fx(missingFixture)}). With them: ${answer(made.exchange)}, the row with \`${idKey(engine)}\`: ${typeof field(made.exchange.body, idKey(engine)) === "string"} (${fx(made.fixture)}). Data mount before the deploy: ${String(field(mount, "type"))} ${code(field(mount, "volumeName"))} on ${code(field(mount, "mountPath"))}.`,
    );
    note(
      OTHERS,
      `${engine}: deploy and connect`,
      `\`${engine}.deploy\` of ${code(item.image)} (cached before: ${cachedBefore}) answered ${answer(deployed.exchange)} after ${seconds(deployed.ms)} (${fx(deployedFixture)}), \`applicationStatus\` ${statusText(deployed)}, queue jobs ${deployed.queued}; right after it a task of the new spec ran: ${deployed.atAnswer?.current === true}. The service runs ${code(service.image)} with ${code(OWNER_LABEL)} equal to the id: ${service.labels[OWNER_LABEL] === db.id}, mounts ${service.mounts} (${fx(serviceFixture)}); env names ${[...service.env.keys()].map(code).join(", ") || "none"}; the password is in the service spec: ${secretInSpec}. \`${engine}.saveExternalPort\` answered ${answer(opened.exchange)} after ${seconds(opened.ms)} (${fx(openedFixture)}), with a task of the new spec running at that moment: ${opened.atAnswer?.current === true}, and a client from this machine ${reached.last.ok ? `got ${code(reached.last.detail)}` : `failed: ${reached.last.detail}`} ${seconds(reached.ms)} after the request was sent.`,
    );
    note(
      OTHERS,
      `${engine}: remove`,
      `\`${engine}.remove\` answered ${answer(removed)} after ${seconds(removeMs)} (${fx(removedFixture)}); \`${engine}.one\` then ${answer(after)} (${fx(afterFixture)}); the volume ${code(`${db.appName}-data`)} was still there: ${volumeKept}.`,
    );
    timing(
      `\`${engine}.deploy\``,
      `${seconds(deployed.ms)} cold (cached before: ${cachedBefore}); \`saveExternalPort\` ${seconds(opened.ms)}, first query ${seconds(reached.ms)} after it was sent.`,
    );
  }
  for (const item of defaults) {
    note(
      OTHERS,
      `${item.engine}: default image`,
      `Created without \`dockerImage\`, the row says ${code(item.image)}${item.deploy === undefined ? "." : `; \`${item.engine}.deploy\` answered ${item.deploy}, and \`applicationStatus\` became ${code(item.status)}.`}`,
    );
  }
  const mariadb = defaults.find((item) => item.engine === "mariadb");
  const mongo = defaults.find((item) => item.engine === "mongo");
  const failed = (item: typeof mariadb) => item?.status === "error";
  rows.push({
    id: "9",
    claim:
      "The API's default images `mariadb:6` and `mongo:15` cannot be pulled, so a database created without `dockerImage` fails its first deploy.",
    verdict:
      mariadb?.image === "mariadb:6" &&
      mongo?.image === "mongo:15" &&
      failed(mariadb) &&
      failed(mongo)
        ? "confirmed"
        : failed(mariadb) || failed(mongo)
          ? "partly"
          : "refuted",
    evidence: `MariaDB created without \`dockerImage\` got ${code(mariadb?.image)}, and its deploy answered ${mariadb?.deploy ?? "nothing"}, status ${code(mariadb?.status)}. Mongo got ${code(mongo?.image)}, and its deploy answered ${mongo?.deploy ?? "nothing"}, status ${code(mongo?.status)}. The other defaults: ${defaults
      .filter((item) => item.engine !== "mariadb" && item.engine !== "mongo")
      .map((item) => `${item.engine} ${code(item.image)}`)
      .join(", ")}; Postgres's is in the create section.`,
  });
};

// ---------------------------------------------------------------------------
// LibSQL.

const libsqlProbe = async (environmentId: string): Promise<void> => {
  const user = "alchemy_test";
  const password = makeCanary();
  registerSecret(Buffer.from(`${user}:${password}`).toString("base64"));
  const base = {
    name: `${PREFIX}libsql`,
    appName: `${PREFIX}libsql`,
    dockerImage: LIBSQL_OTHER_IMAGE,
    description: "database probe",
    databaseUser: user,
    databasePassword: password,
    sqldNode: "primary",
    sqldPrimaryUrl: null,
    enableNamespaces: true,
  };
  const missing = await call("POST", "libsql.create", { environmentId });
  const missingFixture = fixture(missing, VALIDATION_KEEP, "libsql-missing-fields");
  const withoutServer = await call("POST", "libsql.create", { environmentId, ...base });
  const withoutServerFixture = fixture(withoutServer, VALIDATION_KEEP, "libsql-without-server");
  const emptyServer = await call("POST", "libsql.create", {
    environmentId,
    ...base,
    name: `${PREFIX}libsql-empty-server`,
    serverId: "",
  });
  const emptyServerFixture = fixture(emptyServer, ERROR_KEEP, "libsql-empty-server");
  const emptyServerMessage = field(emptyServer.body, "message");
  note(
    LIBSQL,
    "Required fields",
    `Without fields: ${answer(missing)}, failing ${failedFields(missing)} (${fx(missingFixture)}): every field is required, \`serverId\` included. Without \`serverId\`: ${answer(withoutServer)}, failing ${failedFields(withoutServer)} (${fx(withoutServerFixture)}). With \`serverId\` \`""\`: ${emptyServer.status} ${code(field(emptyServer.body, "code"))}, a message that starts ${code(firstLine(emptyServerMessage).split(" (")[0])} and carries the insert's parameters, the database password among them: ${typeof emptyServerMessage === "string" && emptyServerMessage.includes(password)} (${fx(emptyServerFixture)}). \`null\` is the value that means this server.`,
  );

  const made = await createDb("libsql", environmentId, { ...base, serverId: null }, "libsql");
  const { db } = made;
  const one = ok(await readOne(db));
  const oneFixture = fixture(one, ROW_KEEP("libsql"), "libsql-before-deploy");
  const mounts = asArray(field(one.body, "mounts"));
  const volume = `${db.appName}-data`;
  const volumeBefore = (await volumeNames()).includes(volume);
  note(
    LIBSQL,
    "Create",
    `\`libsql.create\` answered ${answer(made.exchange)} (${fx(made.fixture)}): no id and no app name. The row is found through \`environment.one\`, whose \`libsql\` list has it under the name sent; its \`appName\` is ${code(db.appName)}, with the random suffix. \`libsql.one\` lists ${mounts.length} mount row(s) before any deploy: ${mounts.map((mount) => `${String(field(mount, "type"))} ${code(field(mount, "volumeName"))} on ${code(field(mount, "mountPath"))}`).join(", ")} (${fx(oneFixture)}); the Docker volume exists: ${volumeBefore}. It comes back with \`dockerImage\` ${code(field(one.body, "dockerImage"))} and \`enableNamespaces\` ${code(field(one.body, "enableNamespaces"))}, as sent.`,
  );

  const omitted = await call("POST", "libsql.update", {
    libsqlId: db.id,
    description: "database probe, changed",
  });
  const omittedFixture = fixture(omitted, [...ERROR_KEEP, "$"], "libsql-omit");
  const afterOmit = ok(await readOne(db));
  const afterOmitFixture = fixture(afterOmit, ROW_KEEP("libsql"), "libsql-after-omit");
  const sent = await call("POST", "libsql.update", {
    libsqlId: db.id,
    description: "database probe, changed again",
    dockerImage: LIBSQL_OTHER_IMAGE,
    enableNamespaces: true,
  });
  const afterSent = ok(await readOne(db));
  const afterSentFixture = fixture(afterSent, ROW_KEEP("libsql"), "libsql-after-sent");
  const imageReset = field(afterOmit.body, "dockerImage") !== LIBSQL_OTHER_IMAGE;
  const namespacesReset = field(afterOmit.body, "enableNamespaces") !== true;
  note(
    LIBSQL,
    "`update` that omits fields",
    `With only \`description\`, \`libsql.update\` answered ${answer(omitted)} (${fx(omittedFixture)}). \`dockerImage\` went ${code(LIBSQL_OTHER_IMAGE)} to ${code(field(afterOmit.body, "dockerImage"))} (the create schema's default ${code(LIBSQL_DEFAULT_IMAGE)}: ${field(afterOmit.body, "dockerImage") === LIBSQL_DEFAULT_IMAGE}) and \`enableNamespaces\` \`true\` to ${code(field(afterOmit.body, "enableNamespaces"))}; fields that changed besides \`description\`: ${changedKeys(one.body, afterOmit.body, ["description"])} (${fx(afterOmitFixture)}). Sending both with the description answered ${answer(sent)} and kept them: ${code(field(afterSent.body, "dockerImage"))}, ${code(field(afterSent.body, "enableNamespaces"))} (${fx(afterSentFixture)}).`,
  );

  // Deploy without namespaces, so the default database answers over HTTP.
  ok(
    await call("POST", "libsql.update", {
      libsqlId: db.id,
      dockerImage: LIBSQL_OTHER_IMAGE,
      enableNamespaces: false,
    }),
  );
  const deployed = await watchCall(db, "libsql.deploy", { libsqlId: db.id });
  const deployedFixture = fixture(
    deployed.exchange,
    [...ERROR_KEEP, "$.libsqlId", "$.applicationStatus"],
    "libsql-deploy",
  );
  const service = await inspectService(db.appName);
  const serviceFixture = fixture(
    service.exchange,
    [...SERVICE_KEEP, "$.Spec.TaskTemplate.ContainerSpec.Args"],
    "libsql",
  );
  const volumeAfter = (await volumeNames()).includes(volume);
  note(
    LIBSQL,
    "Deploy",
    `\`libsql.deploy\` answered ${answer(deployed.exchange)} after ${seconds(deployed.ms)} (${fx(deployedFixture)}), \`applicationStatus\` ${statusText(deployed)}; right after it: ${deployed.atAnswer?.text ?? "no read"}. The row names ${code(LIBSQL_OTHER_IMAGE)}, and the service runs ${code(service.image)} (${fx(serviceFixture)}): the image is fixed in Dokploy's code, so \`dockerImage\` decides only what the deploy pulls. Command ${code(field(service.exchange.body, "Spec", "TaskTemplate", "ContainerSpec", "Args"))}, mounts ${service.mounts}, ports ${service.ports}, ${code(OWNER_LABEL)} equal to the id: ${service.labels[OWNER_LABEL] === db.id}. The volume exists now: ${volumeAfter}.`,
  );
  timing("`libsql.deploy`", `${seconds(deployed.ms)}.`);

  const reach = () => libsqlReach({ user, password });
  const combos: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["all-null", { externalPort: null, externalGRPCPort: null, externalAdminPort: null }],
    ["all-omitted", {}],
    [
      "http-others-null",
      { externalPort: ENGINE_PORT, externalGRPCPort: null, externalAdminPort: null },
    ],
    ["http-others-omitted", { externalPort: ENGINE_PORT }],
    [
      "grpc-admin-http-null",
      { externalPort: null, externalGRPCPort: GRPC_PORT, externalAdminPort: ADMIN_PORT },
    ],
  ];
  const outcomes: Array<{ variant: string; accepted: boolean; text: string }> = [];
  for (const [variant, ports] of combos) {
    const sentAt = Date.now();
    const exchange = await call(
      "POST",
      "libsql.saveExternalPorts",
      { libsqlId: db.id, ...ports },
      LONG,
    );
    const ms = Date.now() - sentAt;
    const saved = fixture(
      exchange,
      [...VALIDATION_KEEP, "$.libsqlId", "$.externalPort"],
      `libsql-${variant}`,
    );
    const row = ok(await readOne(db));
    const view = await inspectService(db.appName);
    const reached =
      exchange.status === 200 && field(row.body, "externalPort") === ENGINE_PORT
        ? await waitReach(reach, sentAt)
        : undefined;
    outcomes.push({
      variant,
      accepted: exchange.status === 200,
      text: `${code(ports)}: ${answer(exchange)}${exchange.status === 400 ? `, failing ${failedFields(exchange)} with ${firstFieldMessage(exchange)}` : ""} after ${seconds(ms)} (${fx(saved)}); the row then has ports ${code([field(row.body, "externalPort"), field(row.body, "externalGRPCPort"), field(row.body, "externalAdminPort")])} and the service publishes ${view.ports}${reached === undefined ? "" : `; the HTTP API ${reached.last.ok ? `answered ${code(reached.last.detail)}` : `failed: ${reached.last.detail}`} ${seconds(reached.ms)} after the request was sent`}.`,
    });
  }
  note(LIBSQL, "`saveExternalPorts`", outcomes.map((item) => item.text).join(" "));

  const cleared = await call("POST", "libsql.update", {
    libsqlId: db.id,
    externalPort: null,
    externalGRPCPort: null,
    externalAdminPort: null,
  });
  const clearedFixture = fixture(cleared, [...VALIDATION_KEEP, "$"], "libsql-clear-ports");
  const clearedDeploy = await watchCall(db, "libsql.deploy", { libsqlId: db.id });
  const clearedRow = ok(await readOne(db));
  const clearedService = await inspectService(db.appName);
  note(
    LIBSQL,
    "Closing every port",
    `\`saveExternalPorts\` cannot clear all three. \`libsql.update\` with all three \`null\` answered ${answer(cleared)} (${fx(clearedFixture)}); the row then has ${code([field(clearedRow.body, "externalPort"), field(clearedRow.body, "externalGRPCPort"), field(clearedRow.body, "externalAdminPort")])}, and after a deploy (${answer(clearedDeploy.exchange)}) the service publishes ${clearedService.ports}.`,
  );

  const removeSent = Date.now();
  const removed = await removeDb(db);
  const removedFixture = fixture(
    removed,
    [...ERROR_KEEP, "$.libsqlId", "$.appName"],
    "libsql-remove",
  );
  const after = await readOne(db);
  const afterFixture = fixture(after, ERROR_KEEP, "libsql-after-remove");
  await pollUntil({
    read: () => inspectService(db.appName),
    done: (view) => view.kind === "nothing",
    since: removeSent,
    timeoutMs: 60_000,
  });
  note(
    LIBSQL,
    "Remove",
    `\`libsql.remove\` answered ${answer(removed)} (${fx(removedFixture)}); \`libsql.one\` then ${answer(after)} (${fx(afterFixture)}); the volume was still there: ${(await volumeNames()).includes(volume)}.`,
  );

  const allNull = outcomes.find((item) => item.variant === "all-null");
  const mixed = outcomes.filter(
    (item) => item.variant !== "all-null" && item.variant !== "all-omitted",
  );
  rows.push({
    id: "10",
    claim:
      "LibSQL `update` resets `dockerImage` and `enableNamespaces` when they are omitted, and `saveExternalPorts` accepts the null combinations the schema describes.",
    verdict:
      imageReset &&
      namespacesReset &&
      allNull?.accepted === false &&
      mixed.every((item) => item.accepted)
        ? "confirmed"
        : imageReset || namespacesReset || mixed.some((item) => item.accepted)
          ? "partly"
          : "refuted",
    evidence: `An update with only \`description\` set \`dockerImage\` ${code(LIBSQL_OTHER_IMAGE)} to ${code(field(afterOmit.body, "dockerImage"))} (reset: ${imageReset}) and \`enableNamespaces\` \`true\` to ${code(field(afterOmit.body, "enableNamespaces"))} (reset: ${namespacesReset}) (${fx(afterOmitFixture)}). \`saveExternalPorts\`: ${outcomes.map((item) => `\`${item.variant}\` ${item.accepted ? "accepted" : "refused"}`).join(", ")}; details in the LibSQL section.`,
  });
};

// ---------------------------------------------------------------------------
// Results.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const SECTION_ORDER = [
  CREATE,
  DEPLOY,
  FAILED,
  CREDENTIALS,
  PORT,
  MOVE,
  LIFECYCLE,
  REMOVE,
  LABELS,
  OTHERS,
  LIBSQL,
  SECRETS,
];

const resultLines = (final: {
  projects: number;
  tags: number;
  servicesLeft: ReadonlyArray<string>;
  volumesLeft: ReadonlyArray<string>;
  imagesPulled: ReadonlyArray<string>;
  imagesLeft: ReadonlyArray<string>;
  swept: { projects: number; databases: number };
}): ReadonlyArray<string> => [
  DATABASES_HEADING,
  "",
  `Written by \`probes/databases.ts\` (\`mise exec -- pnpm probes:databases\`) on ${new Date().toISOString().slice(0, 10)} against Dokploy ${record.dokployVersion}. It deploys ${code(PG_IMAGE)}, ${ENGINE_CASES.map((item) => code(item.image)).join(", ")} and LibSQL into databases named \`${PREFIX}*\` with made-up credentials, replaced with \`canary-<redacted>\` in fixtures, and connects from this machine through the published ports ${PG_PORT} and ${ENGINE_PORT}. Fixtures are under \`probes/fixtures/databases/\`. Times are measured from the probe's request.`,
  "",
  "| # | Claim | Verdict | Evidence |",
  "|---|---|---|---|",
  ...rows
    .toSorted((left, right) => Number(left.id) - Number(right.id))
    .map((row) => `| ${row.id} | ${cell(row.claim)} | ${row.verdict} | ${cell(row.evidence)} |`),
  ...SECTION_ORDER.flatMap((name) => {
    const items = sections.get(name) ?? [];
    return items.length === 0
      ? []
      : [
          "",
          `### ${name}`,
          "",
          "| Topic | Evidence |",
          "|---|---|",
          ...items.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
        ];
  }),
  "",
  "### Timings",
  "",
  "| Topic | Evidence |",
  "|---|---|",
  ...timings.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
  "",
  "### Clean-up",
  "",
  `After the run, \`project.all\` returned ${final.projects} project(s) and \`tag.all\` returned ${final.tags} tag(s) (\`project.all.after-cleanup.json\`, \`tag.all.after-cleanup.json\`). Services of this run still listed: ${final.servicesLeft.length === 0 ? "none" : final.servicesLeft.map(code).join(", ")}. Data volumes of this run left: ${final.volumesLeft.length === 0 ? "none" : final.volumesLeft.map(code).join(", ")}. The final sweep removed ${final.swept.projects} project(s) and ${final.swept.databases} database(s). The images this run pulled, ${final.imagesPulled.map(code).join(", ") || "none"}, were removed with \`dockerImage.removeImage\` so that the next run pulls them cold; left: ${final.imagesLeft.length === 0 ? "none" : final.imagesLeft.map(code).join(", ")}.`,
  "",
];

const main = async (): Promise<number> => {
  const only = process.argv.slice(2);
  const runs = (name: string): boolean => only.length === 0 || only.includes(name);
  if (only.length === 0) rmSync(DIR, { recursive: true, force: true });
  const pinned = [
    PG_IMAGE,
    ...ENGINE_CASES.map((item) => item.image),
    LIBSQL_OTHER_IMAGE,
    LIBSQL_DEFAULT_IMAGE,
  ];
  const absent: Array<string> = [];
  for (const image of pinned) if (!(await imageCached(image))) absent.push(image);
  const leftovers = await sweep();
  await removeVolumes(removedAppNames);
  if (leftovers.projects > 0) {
    console.log(
      `database probes: removed ${leftovers.projects} project(s) left by an earlier run.`,
    );
  }
  let failureSeen: unknown;
  try {
    const project = ok(
      await call("POST", "project.create", {
        name: `${PREFIX}project`,
        description: "database probes",
      }),
    );
    const projectId = stringField(project.body, "project", "projectId");
    const environmentId = stringField(project.body, "environment", "environmentId");
    if (runs("postgres")) {
      await postgresProbe(projectId, environmentId);
      console.log("database probes: postgres done");
    }
    if (runs("engines")) {
      await enginesProbe(environmentId);
      console.log("database probes: engines done");
    }
    if (runs("libsql")) {
      await libsqlProbe(environmentId);
      console.log("database probes: libsql done");
    }
  } catch (error) {
    failureSeen = error;
  }
  note(
    SECRETS,
    "Database passwords",
    `These answered with the database password, or MySQL's and MariaDB's root password, in plain text at the top level of the body: ${[...passwordAnswers].toSorted().join(", ") || "none"}. \`docker.getConfig\` on a database's service returns the container env, which holds it too (see the deploy section and each engine below). The Postgres create section says which columns \`environment.one\` and \`project.one\` return for a database.`,
  );
  const swept = await sweep();
  const volumesLeft = await removeVolumes([...appNames, ...removedAppNames]);
  const imagesPulled: Array<string> = [];
  for (const image of absent) if (await imageCached(image)) imagesPulled.push(image);
  const imagesLeft = await removeImages(imagesPulled);
  const projects = await call("GET", "project.all");
  fixture(projects, ["$[].name"], "after-cleanup");
  const tags = await call("GET", "tag.all");
  fixture(tags, ["$[].name"], "after-cleanup");
  const projectCount = asArray(projects.body).length;
  const tagCount = asArray(tags.body).length;
  const servicesLeft: Array<string> = [];
  for (const appName of appNames) {
    if ((await inspectService(appName)).kind !== "nothing") servicesLeft.push(appName);
  }
  console.log(
    `database probes: after clean-up, ${projectCount} project(s), ${tagCount} tag(s), ${servicesLeft.length} service(s), ${volumesLeft.length} volume(s), ${imagesLeft.length} of ${imagesPulled.length} pulled image(s).`,
  );
  const final = {
    projects: projectCount,
    tags: tagCount,
    servicesLeft,
    volumesLeft,
    imagesPulled,
    imagesLeft,
    swept,
  };
  if (failureSeen === undefined && only.length === 0) {
    const text = joinResults({ ...readResults(), databases: resultLines(final).join("\n") });
    writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  }
  if (projectCount + tagCount + servicesLeft.length + volumesLeft.length > 0) {
    failureSeen ??= new Error("the instance is not empty.");
  }
  if (failureSeen !== undefined) {
    console.error(`database probes: ${printable(errorText(failureSeen))}`);
    if (failureSeen instanceof Error && failureSeen.stack !== undefined) {
      console.error(printable(failureSeen.stack));
    }
    return 1;
  }
  for (const row of rows) console.log(`database probes: ${row.id.padStart(2)} ${row.verdict}`);
  if (only.length > 0) console.log(printable(resultLines(final).join("\n")));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `database probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return scan.withSecret + scan.withCanary > 0 ? 1 : 0;
};

process.exitCode = await main();
