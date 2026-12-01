/**
 * Probe Dokploy's backup features: S3 destinations, database backups and
 * volume backups, against a MinIO fixture that this script deploys as a raw
 * Compose service. Writes fixtures under `probes/fixtures/backups/<part>/`
 * and the backup part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:backups`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Everything it creates is named `alchemy-test-backup-*`
 * and holds made-up `canary-` credentials only. MinIO publishes its S3 port
 * on 30080, so the probe reads the bucket itself, with its own signed
 * requests, independently of Dokploy.
 *
 * Each part runs on its own: pass part names (`destination`, `backup`,
 * `schedule`, `retention`, `volume`, `cascade`) to run only those. A part
 * saves its findings in `notes.json` beside its fixtures, and every run
 * rebuilds the backup part of `RESULTS.md` from the notes of all parts.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { assertTestTarget } from "../test/guard.ts";
import {
  BACKUPS_HEADING,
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

const PARTS = ["destination", "backup", "schedule", "retention", "volume", "cascade"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-backup-";
const DIR = join(FIXTURES_DIR, "backups");
/**
 * MinIO's own images are no longer pullable from Docker Hub or Quay; this is
 * the community-maintained build of MinIO from Pigsty, pinned by digest.
 */
const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-06-18T00-00-00Z@sha256:dacff8306a6e0a734518533992dbdcca26bc1ca47f77cf47cb9945725f92b29b";
const PG_IMAGE = "postgres:17.5-alpine";
const MYSQL_IMAGE = "mysql:8.4";
const WHOAMI = "traefik/whoami:v1.11";
const BOX = "busybox:1.37";
/** MinIO's S3 port, published on the server and reached through the tunnel. */
const S3_PORT = 30080;
const HOST = "127.0.0.1";
const REGION = "us-east-1";
const DB_NAME = "alchemy_test";
const DB_USER = "alchemy_test";
/** A schedule that never comes round while the probe runs. */
const NEVER = "0 0 1 1 *";
const EVERY_MINUTE = "* * * * *";
/** node-schedule takes a six-field cron with seconds. */
const EVERY_10S = "*/10 * * * * *";
const MISSING_ID = `${PREFIX}missing-id`;
/** A database deploy holds the request through the pull. */
const LONG = { timeoutMs: 900_000 } as const;
/** Dokploy's own Swarm task container: `dokploy.<slot>.<task id>`. */
const DOKPLOY_TASK = /^dokploy\.\d+\.[a-z0-9]{25}$/;
const VOLUME_FILE = "alchemy-test-volume.txt";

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

let currentPart: Part = "destination";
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
  return `${exchange.status} with ${code(exchange.body)}`;
};
/** `, ending <last line>` for a multi-line error message, where rclone puts the reason; empty otherwise. */
const ending = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (typeof message !== "string") return "";
  const lines = message
    .split("\n")
    .map((line) => line.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} /, "").trim())
    .filter((line) => line !== "");
  if (lines.length < 2) return "";
  const last = printable(
    lines
      .at(-1)!
      .replaceAll(/RequestID: \w+, HostID: \w+, /g, "")
      .slice(0, 240),
  );
  return `, ending ${code(last)}`;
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
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const jsonOf = (value: unknown): string => JSON.stringify(value);

const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;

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
    await sleep(input.intervalMs ?? 1_000);
  }
};

/** Run `work` and read `observe` every `intervalMs` until it settles; return the distinct readings. */
const watchWhile = async <T>(
  work: () => Promise<T>,
  observe: () => Promise<string>,
  intervalMs = 400,
): Promise<{ result: T; ms: number; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const push = (value: string) => {
    if (seen.at(-1) !== value) seen.push(value);
  };
  const started = Date.now();
  let settled = false;
  const running = work().finally(() => {
    settled = true;
  });
  push(await observe());
  while (!settled) {
    await Promise.race([
      sleep(intervalMs),
      running.then(
        () => undefined,
        () => undefined,
      ),
    ]);
    push(await observe());
  }
  const result = await running;
  return { result, ms: Date.now() - started, seen };
};

// ---------------------------------------------------------------------------
// The MinIO fixture and signed S3 requests.

interface Minio {
  readonly composeId: string;
  readonly appName: string;
  readonly access: string;
  readonly secret: string;
  readonly bucket: string;
  /** The endpoint as Dokploy reaches it, over `dokploy-network`. */
  readonly endpoint: string;
}

interface S3Answer {
  readonly status: number;
  readonly body: Buffer;
}

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();
const encodeSegment = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** One SigV4-signed path-style request to MinIO's published port. */
const s3 = async (
  minio: Minio,
  method: "GET" | "PUT",
  path: string,
  query: Record<string, string> = {},
  body?: string,
): Promise<S3Answer> => {
  const host = `${HOST}:${S3_PORT}`;
  const amzDate = new Date()
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = sha256(body ?? "");
  const uri = `/${path.split("/").map(encodeSegment).join("/")}`;
  const canonicalQuery = Object.keys(query)
    .toSorted()
    .map((name) => `${encodeSegment(name)}=${encodeSegment(query[name] ?? "")}`)
    .join("&");
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [
    method,
    uri,
    canonicalQuery,
    `host:${host}`,
    `x-amz-content-sha256:${payload}`,
    `x-amz-date:${amzDate}`,
    "",
    signedHeaders,
    payload,
  ].join("\n");
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${minio.secret}`, day), REGION), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const response = await fetch(
    `http://${host}${uri}${canonicalQuery === "" ? "" : `?${canonicalQuery}`}`,
    {
      method,
      headers: {
        "x-amz-content-sha256": payload,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${minio.access}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      ...(method === "PUT" ? { body: body ?? "" } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    },
  );
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
};

interface S3Object {
  readonly key: string;
  readonly size: number;
  readonly modified: string;
}

const xmlTag = (xml: string, name: string): string =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? "";

/** Every object under a prefix, oldest first. */
const listObjects = async (minio: Minio, prefix: string): Promise<ReadonlyArray<S3Object>> => {
  const listed = await s3(minio, "GET", minio.bucket, { "list-type": "2", prefix });
  if (listed.status !== 200) throw new Error(`listing the bucket answered ${listed.status}.`);
  const xml = listed.body.toString("utf8");
  return [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)]
    .map((match) => ({
      key: xmlTag(match[1] ?? "", "Key"),
      size: Number(xmlTag(match[1] ?? "", "Size")),
      modified: xmlTag(match[1] ?? "", "LastModified"),
    }))
    .toSorted((left, right) => left.modified.localeCompare(right.modified));
};

const putObject = async (minio: Minio, key: string, body: string): Promise<void> => {
  const put = await s3(minio, "PUT", `${minio.bucket}/${key}`, {}, body);
  if (put.status !== 200) throw new Error(`putting ${key} answered ${put.status}.`);
};

const getObject = async (minio: Minio, key: string): Promise<Buffer> => {
  const got = await s3(minio, "GET", `${minio.bucket}/${key}`);
  if (got.status !== 200) throw new Error(`reading ${key} answered ${got.status}.`);
  return got.body;
};

/** Record a bucket listing as a fixture: keys and sizes only. */
const s3Fixture = (prefix: string, objects: ReadonlyArray<S3Object>, variant: string): string => {
  const name = `${currentPart}/s3.list.${variant}.json`;
  writeSafe(
    join(DIR, name),
    `${JSON.stringify({ prefix, objects: objects.map(({ key, size }) => ({ key, size })) }, null, 2)}\n`,
  );
  return name;
};

/** Describe a gzip object: its magic and the first bytes inside. */
const describeDump = (bytes: Buffer): { gzip: boolean; head: string } => {
  const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzip) return { gzip, head: "" };
  try {
    const inner = gunzipSync(bytes);
    return {
      gzip,
      head: inner
        .subarray(0, 16)
        .toString("latin1")
        .replaceAll(/[^\x20-\x7e]/g, "."),
    };
  } catch {
    return { gzip, head: "(does not unpack)" };
  }
};

/** A NUL-terminated string from a tar header field. */
const tarField = (bytes: Buffer, start: number, length: number): string => {
  const text = bytes.subarray(start, start + length).toString("utf8");
  const end = text.indexOf("\u0000");
  return end === -1 ? text : text.slice(0, end);
};

/** File names in a tar archive, read from the 512-byte headers. */
const tarNames = (bytes: Buffer): ReadonlyArray<string> => {
  const names: Array<string> = [];
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const name = tarField(bytes, offset, 100);
    if (name === "") break;
    const size = Number.parseInt(tarField(bytes, offset + 124, 12).trim() || "0", 8);
    names.push(name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
};

const minioFile = (minio: { access: string; secret: string; alias: string }): string =>
  [
    "services:",
    "  minio:",
    `    image: ${MINIO_IMAGE}`,
    '    command: ["server", "/data"]',
    "    environment:",
    `      MINIO_ROOT_USER: ${minio.access}`,
    `      MINIO_ROOT_PASSWORD: ${minio.secret}`,
    "    ports:",
    `      - "${S3_PORT}:9000"`,
    "    volumes:",
    "      - data:/data",
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${minio.alias}`,
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "volumes:",
    "  data: {}",
    "",
  ].join("\n");

// ---------------------------------------------------------------------------
// Services this script creates, and their clean-up.

interface Db {
  readonly engine: "postgres" | "mysql";
  readonly id: string;
  readonly appName: string;
}

const trackedBackups = new Set<string>();
const trackedVolumeBackups = new Set<string>();
const trackedDbs: Array<Db> = [];
const trackedComposes: Array<string> = [];
const trackedApps: Array<string> = [];
const trackedDestinations = new Set<string>();
const trackedProjects: Array<string> = [];

const idKey = (engine: Db["engine"]): string => `${engine}Id`;

const createProject = async (part: Part): Promise<string> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${part}`,
      description: "backup probes",
    }),
  );
  trackedProjects.push(stringField(project.body, "project", "projectId"));
  return stringField(project.body, "environment", "environmentId");
};

const composeRows = async (composeId: string): Promise<ReadonlyArray<unknown>> =>
  asArray(ok(await call("GET", "deployment.allByCompose", { composeId })).body);

const FINAL = new Set(["done", "error", "cancelled"]);

/** Deploy a Compose service and wait for its new row to be final. */
const deployCompose = async (composeId: string): Promise<string> => {
  const known = new Set((await composeRows(composeId)).map((row) => field(row, "deploymentId")));
  ok(await call("POST", "compose.deploy", { composeId, title: `${PREFIX}deploy-${suffix()}` }));
  const waited = await pollUntil({
    read: () => composeRows(composeId),
    done: (listed) =>
      listed.some(
        (row) => !known.has(field(row, "deploymentId")) && FINAL.has(String(field(row, "status"))),
      ),
    since: Date.now(),
    timeoutMs: 300_000,
  });
  const row = waited.last.find((item) => !known.has(field(item, "deploymentId")));
  const status = String(field(row, "status"));
  if (status !== "done") {
    const log = await readLog(field(row, "deploymentId"));
    console.error(
      `backup probes: the Compose deploy ended ${status}: ${log.slice(-6).join(" | ")}`,
    );
  }
  return status;
};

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
  trackedComposes.push(compose.composeId);
  return compose;
};

/** Deploy MinIO, wait for its S3 port and create the bucket. */
const startMinio = async (environmentId: string): Promise<Minio> => {
  const access = canary("minio-access-key");
  const secret = canary("minio-secret-key");
  const alias = `${PREFIX}minio-${suffix()}`;
  const compose = await createCompose(environmentId, "minio", minioFile({ access, secret, alias }));
  const status = await deployCompose(compose.composeId);
  if (status !== "done") throw new Error(`the MinIO deploy ended ${status}.`);
  const live = await pollUntil({
    read: async () => {
      try {
        const response = await fetch(`http://${HOST}:${S3_PORT}/minio/health/live`, {
          signal: AbortSignal.timeout(3_000),
        });
        return response.status;
      } catch {
        return -1;
      }
    },
    done: (value) => value === 200,
    since: Date.now(),
    timeoutMs: 90_000,
  });
  if (live.ms === undefined) throw new Error("MinIO never answered on its published port.");
  const minio: Minio = {
    ...compose,
    access,
    secret,
    bucket: `${PREFIX}bucket`,
    endpoint: `http://${alias}:9000`,
  };
  const made = await s3(minio, "PUT", minio.bucket);
  if (made.status !== 200) throw new Error(`creating the bucket answered ${made.status}.`);
  return minio;
};

const destinationInput = (
  minio: Minio,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  name: `${PREFIX}dest-${suffix()}`,
  provider: "Minio",
  accessKey: minio.access,
  secretAccessKey: minio.secret,
  bucket: minio.bucket,
  region: REGION,
  endpoint: minio.endpoint,
  additionalFlags: [],
  ...extra,
});

const DESTINATION_KEEP = [
  ...ERROR_KEEP,
  "$.destinationId",
  "$.name",
  "$.provider",
  "$.accessKey",
  "$.secretAccessKey",
  "$.bucket",
  "$.region",
  "$.endpoint",
  "$.additionalFlags",
  "$.organizationId",
  "$.createdAt",
] as const;

/** Create a destination and return its id, from the answer or else from `destination.all`. */
const createDestination = async (
  input: Record<string, unknown>,
): Promise<{ id: string; exchange: Exchange }> => {
  const exchange = ok(await call("POST", "destination.create", input));
  let id = field(exchange.body, "destinationId");
  if (typeof id !== "string") {
    const all = ok(await call("GET", "destination.all"));
    id = field(
      asArray(all.body).find((item) => field(item, "name") === input.name),
      "destinationId",
    );
  }
  if (typeof id !== "string") throw new Error("the new destination is not listed.");
  trackedDestinations.add(id);
  return { id, exchange };
};

/** Wait until a database's service runs and its log says it accepts connections. */
const waitDbReady = async (db: Db): Promise<void> => {
  const ready = await pollUntil({
    read: async () => {
      const logs = await call("GET", `${db.engine}.readLogs`, { [idKey(db.engine)]: db.id });
      const text = typeof logs.body === "string" ? logs.body : "";
      if (db.engine === "mysql") return /ready for connections.*port: 3306/.test(text);
      // The entrypoint's temporary server is ready before the init ends; the real one after.
      const end = text.indexOf("init process complete");
      return end !== -1 && text.slice(end).includes("ready to accept connections");
    },
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 180_000,
    intervalMs: 2_000,
  });
  if (ready.ms === undefined) throw new Error(`${db.engine} never logged that it was ready.`);
  await sleep(2_000);
};

const createDb = async (engine: Db["engine"], environmentId: string, role: string): Promise<Db> => {
  const input: Record<string, unknown> = {
    environmentId,
    name: `${PREFIX}${role}`,
    appName: `${PREFIX}${role}`,
    databaseName: DB_NAME,
    databaseUser: DB_USER,
    databasePassword: canary(`${engine}-password`),
    dockerImage: engine === "postgres" ? PG_IMAGE : MYSQL_IMAGE,
    ...(engine === "mysql" ? { databaseRootPassword: canary("mysql-root-password") } : {}),
  };
  const created = ok(await call("POST", `${engine}.create`, input));
  const db: Db = {
    engine,
    id: stringField(created.body, idKey(engine)),
    appName: stringField(created.body, "appName"),
  };
  trackedDbs.push(db);
  ok(await call("POST", `${engine}.deploy`, { [idKey(engine)]: db.id }, LONG));
  await waitDbReady(db);
  return db;
};

/** Create a backup and find its id among the database's backups by its unique prefix. */
const createBackup = async (
  db: Db,
  input: Record<string, unknown>,
): Promise<{ id: string; exchange: Exchange }> => {
  const exchange = await call("POST", "backup.create", {
    [idKey(db.engine)]: db.id,
    databaseType: db.engine,
    database: DB_NAME,
    ...input,
  });
  ok(exchange);
  const one = ok(await call("GET", `${db.engine}.one`, { [idKey(db.engine)]: db.id }));
  const found = asArray(field(one.body, "backups")).find(
    (item) =>
      field(item, "prefix") === input.prefix &&
      field(item, "customName") === (input.customName ?? null),
  );
  const id = stringField(found, "backupId");
  trackedBackups.add(id);
  return { id, exchange };
};

const BACKUP_KEEP = [
  ...ERROR_KEEP,
  "$.backupId",
  "$.appName",
  "$.schedule",
  "$.enabled",
  "$.database",
  "$.prefix",
  "$.customName",
  "$.serviceName",
  "$.destinationId",
  "$.keepLatestCount",
  "$.includeEncryptionKey",
  "$.backupType",
  "$.databaseType",
  "$.postgresId",
  "$.mysqlId",
  "$.composeId",
  "$.userId",
  "$.metadata",
  "$.postgres.postgresId",
  "$.postgres.appName",
  "$.postgres.databaseUser",
  "$.postgres.databasePassword",
  "$.mysql.mysqlId",
  "$.mysql.databasePassword",
  "$.mysql.databaseRootPassword",
  "$.destination.destinationId",
  "$.destination.name",
  "$.destination.bucket",
  "$.destination.accessKey",
  "$.destination.secretAccessKey",
] as const;

const RUN_KEEP = [
  ...ERROR_KEEP,
  "$[].deploymentId",
  "$[].title",
  "$[].description",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].errorMessage",
  "$[].backupId",
  "$[].volumeBackupId",
  "$[].logPath",
] as const;

const runRows = async (
  id: string,
  type: "backup" | "volumeBackup",
): Promise<{ exchange: Exchange; rows: ReadonlyArray<unknown> }> => {
  const exchange = await call("GET", "deployment.allByType", { id, type });
  return { exchange, rows: exchange.status === 200 ? asArray(exchange.body) : [] };
};

const rowStatuses = (listed: ReadonlyArray<unknown>): string =>
  list(listed.map((row) => code(field(row, "status"))));

/** The log lines of a run row, IPs replaced; nothing is stored but what the notes quote. */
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

const createApplication = async (
  environmentId: string,
  role: string,
  volumeName: string,
): Promise<{ applicationId: string; appName: string }> => {
  const created = ok(
    await call("POST", "application.create", {
      environmentId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      description: "backup probes",
    }),
  );
  const app = {
    applicationId: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
  trackedApps.push(app.applicationId);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId: app.applicationId,
      dockerImage: WHOAMI,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  ok(
    await call("POST", "mounts.create", {
      serviceId: app.applicationId,
      serviceType: "application",
      type: "volume",
      volumeName,
      mountPath: "/data",
    }),
  );
  const known = new Set(
    asArray(ok(await call("GET", "deployment.all", { applicationId: app.applicationId })).body).map(
      (row) => field(row, "deploymentId"),
    ),
  );
  ok(
    await call("POST", "application.deploy", {
      applicationId: app.applicationId,
      title: `${PREFIX}deploy-${suffix()}`,
      description: "",
    }),
  );
  const deployed = await pollUntil({
    read: async () =>
      asArray(ok(await call("GET", "deployment.all", { applicationId: app.applicationId })).body),
    done: (listed) =>
      listed.some(
        (row) => !known.has(field(row, "deploymentId")) && FINAL.has(String(field(row, "status"))),
      ),
    since: Date.now(),
    timeoutMs: 180_000,
  });
  if (deployed.ms === undefined) throw new Error("the application deploy never ended.");
  const running = await pollUntil({
    read: () => serviceState(app.appName),
    done: (state) => state.running > 0,
    since: Date.now(),
    timeoutMs: 90_000,
  });
  if (running.ms === undefined) throw new Error("the application never ran.");
  return app;
};

/** A Swarm service's wanted replicas and running tasks. */
const serviceState = async (
  appName: string,
): Promise<{ replicas: unknown; running: number; text: string }> => {
  const config = await call("GET", "docker.getConfig", { containerId: appName });
  const replicas = field(config.body, "Spec", "Mode", "Replicated", "Replicas");
  const tasks = asArray(
    (await call("GET", "docker.getServiceContainersByAppName", { appName })).body,
  );
  const running = tasks.filter(
    (task) =>
      field(task, "state") === "running" &&
      String(field(task, "currentState")).startsWith("Running"),
  ).length;
  return { replicas, running, text: `replicas ${String(replicas)}, ${running} running` };
};

/** The state of each container of a Compose project, by name. */
const composeState = async (appName: string): Promise<string> => {
  const listed = asArray(
    (
      await call("GET", "docker.getContainersByAppNameMatch", {
        appName,
        appType: "docker-compose",
      })
    ).body,
  );
  return listed.length === 0
    ? "no containers"
    : listed.map((item) => `${String(field(item, "state"))}`).join(", ");
};

/** Dokploy's own task container and its status, to see whether it restarted. */
const dokployTask = async (): Promise<{ name: string; status: string }> => {
  const exchange = await call("GET", "docker.getContainersByAppNameMatch", { appName: "." });
  const task = asArray(exchange.body).find((item) =>
    DOKPLOY_TASK.test(String(field(item, "name"))),
  );
  return { name: String(field(task, "name")), status: String(field(task, "status")) };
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

/** Disable a volume backup, so its job is cancelled, then delete it. */
const disableAndDeleteVolumeBackup = async (volumeBackupId: string): Promise<boolean> => {
  const one = await call("GET", "volumeBackups.one", { volumeBackupId });
  if (one.status !== 200) return false;
  if (field(one.body, "enabled") === true) {
    await call("POST", "volumeBackups.update", {
      volumeBackupId,
      name: field(one.body, "name"),
      volumeName: field(one.body, "volumeName"),
      prefix: field(one.body, "prefix"),
      cronExpression: field(one.body, "cronExpression"),
      destinationId: field(one.body, "destinationId"),
      enabled: false,
    });
  }
  return (await call("POST", "volumeBackups.delete", { volumeBackupId })).status === 200;
};

interface Swept {
  backups: number;
  volumeBackups: number;
  services: number;
  destinations: number;
  projects: number;
}

/**
 * Remove everything this run made and every leftover named with the prefix:
 * backups and volume backups first, then databases, Compose services and
 * applications, then destinations and projects.
 */
const sweep = async (): Promise<Swept> => {
  const swept: Swept = { backups: 0, volumeBackups: 0, services: 0, destinations: 0, projects: 0 };
  const backupIds = new Set(trackedBackups);
  const volumeBackupIds = new Set(trackedVolumeBackups);
  const dbs = [...trackedDbs];
  const composes = new Set(trackedComposes);
  const apps = new Set(trackedApps);
  const projects = new Set(trackedProjects);
  for (const project of asArray((await call("GET", "project.all")).body)) {
    const name = field(project, "name");
    const projectId = field(project, "projectId");
    if (typeof name === "string" && name.startsWith(PREFIX) && typeof projectId === "string") {
      projects.add(projectId);
    }
  }
  for (const projectId of projects) {
    const tree = await call("GET", "project.one", { projectId });
    for (const environment of asArray(field(tree.body, "environments"))) {
      for (const engine of ["postgres", "mysql"] as const) {
        for (const item of asArray(field(environment, engine))) {
          const id = field(item, idKey(engine));
          const appName = field(item, "appName");
          if (typeof id === "string" && !dbs.some((db) => db.id === id)) {
            dbs.push({ engine, id, appName: String(appName) });
          }
        }
      }
      for (const item of asArray(field(environment, "compose"))) {
        const id = field(item, "composeId");
        if (typeof id === "string") composes.add(id);
      }
      for (const item of asArray(field(environment, "applications"))) {
        const id = field(item, "applicationId");
        if (typeof id === "string") apps.add(id);
      }
    }
  }
  for (const db of dbs) {
    const one = await call("GET", `${db.engine}.one`, { [idKey(db.engine)]: db.id });
    for (const item of asArray(field(one.body, "backups"))) {
      const id = field(item, "backupId");
      if (typeof id === "string") backupIds.add(id);
    }
  }
  for (const [ids, type] of [
    [composes, "compose"],
    [apps, "application"],
  ] as const) {
    for (const id of ids) {
      const listed = await call("GET", "volumeBackups.list", { id, volumeBackupType: type });
      for (const item of asArray(listed.body)) {
        const volumeBackupId = field(item, "volumeBackupId");
        if (typeof volumeBackupId === "string") volumeBackupIds.add(volumeBackupId);
      }
    }
  }
  for (const backupId of backupIds) {
    if ((await call("POST", "backup.remove", { backupId })).status === 200) swept.backups++;
  }
  for (const volumeBackupId of volumeBackupIds) {
    if (await disableAndDeleteVolumeBackup(volumeBackupId)) swept.volumeBackups++;
  }
  for (const db of dbs) {
    const removed = await call("POST", `${db.engine}.remove`, { [idKey(db.engine)]: db.id }, LONG);
    if (removed.status === 200) swept.services++;
  }
  for (const composeId of composes) {
    const removed = await call("POST", "compose.delete", { composeId, deleteVolumes: true }, LONG);
    if (removed.status === 200) swept.services++;
  }
  for (const applicationId of apps) {
    const removed = await call("POST", "application.delete", { applicationId }, LONG);
    if (removed.status === 200) swept.services++;
  }
  const destinations = new Set(trackedDestinations);
  for (const item of asArray((await call("GET", "destination.all")).body)) {
    const name = field(item, "name");
    const id = field(item, "destinationId");
    if (typeof name === "string" && name.startsWith(PREFIX) && typeof id === "string") {
      destinations.add(id);
    }
  }
  for (const destinationId of destinations) {
    if ((await call("POST", "destination.remove", { destinationId })).status === 200) {
      swept.destinations++;
    }
  }
  for (const projectId of projects) {
    if ((await call("POST", "project.remove", { projectId })).status === 200) swept.projects++;
  }
  trackedBackups.clear();
  trackedVolumeBackups.clear();
  trackedDbs.splice(0);
  trackedComposes.splice(0);
  trackedApps.splice(0);
  trackedDestinations.clear();
  trackedProjects.splice(0);
  return swept;
};

/** What the run may have left on the server, by kind. */
const leftovers = async (): Promise<{
  projects: number;
  tags: number;
  destinations: number;
  volumes: ReadonlyArray<string>;
  published: boolean;
}> => {
  const projects = await call("GET", "project.all");
  fixture(withBody(projects, asArray(projects.body)), ["$[].name"], "after-cleanup");
  const tags = await call("GET", "tag.all");
  fixture(tags, ["$[].name"], "after-cleanup");
  const destinations = await call("GET", "destination.all");
  fixture(destinations, ["$[].name"], "after-cleanup");
  const volumes = await removeVolumes();
  const gone = await pollUntil({
    read: async () => {
      try {
        await fetch(`http://${HOST}:${S3_PORT}/minio/health/live`, {
          signal: AbortSignal.timeout(2_000),
        });
        return false;
      } catch {
        return true;
      }
    },
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 30_000,
  });
  const published = gone.ms === undefined;
  return {
    projects: asArray(projects.body).length,
    tags: asArray(tags.body).length,
    destinations: asArray(destinations.body).length,
    volumes,
    published,
  };
};

// ---------------------------------------------------------------------------
// Part: destinations.

const destinationPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Destinations";
  const minio = await startMinio(environmentId);

  // Q1: create, required fields, providers, testConnection.
  const empty = await call("POST", "destination.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const flags = ["--s3-upload-concurrency=2"];
  const input = destinationInput(minio, { additionalFlags: flags });
  const created = await createDestination(input);
  const createdFixture = fixture(created.exchange, DESTINATION_KEEP);
  const createdKeys = keysOf(created.exchange.body);

  const noProvider = destinationInput(minio);
  delete noProvider.provider;
  const withoutProvider = await call("POST", "destination.create", noProvider);
  const withoutProviderFixture = fixture(withoutProvider, VALIDATION_KEEP, "without-provider");
  if (withoutProvider.status === 200) {
    const id = field(withoutProvider.body, "destinationId");
    if (typeof id === "string") trackedDestinations.add(id);
  }
  const providerResults: Array<string> = [];
  for (const provider of ["", "AWS", "alchemy-test-not-a-provider"]) {
    const made = await call("POST", "destination.create", destinationInput(minio, { provider }));
    const id = field(made.body, "destinationId");
    if (typeof id === "string") trackedDestinations.add(id);
    const tested = await call(
      "POST",
      "destination.testConnection",
      destinationInput(minio, { provider }),
    );
    providerResults.push(
      `${code(provider)}: create ${answer(made)}, \`testConnection\` ${answer(tested)}${ending(tested)}`,
    );
  }
  const badFlag = await call(
    "POST",
    "destination.create",
    destinationInput(minio, { additionalFlags: ["rm -rf /"] }),
  );
  const badFlagFixture = fixture(badFlag, VALIDATION_KEEP, "bad-flag");

  const goodStart = Date.now();
  const good = await call("POST", "destination.testConnection", input);
  const goodMs = Date.now() - goodStart;
  const goodFixture = fixture(good, ["$", ...ERROR_KEEP], "good");
  const badSecret = canary("wrong-secret-key");
  const bad = await call(
    "POST",
    "destination.testConnection",
    destinationInput(minio, { secretAccessKey: badSecret }),
  );
  const badFixture = fixture(bad, ERROR_KEEP, "bad-secret");
  const badHoldsSecret = holds(bad.body, badSecret);
  const badHoldsAccess = holds(bad.body, minio.access);
  const noBucket = await call(
    "POST",
    "destination.testConnection",
    destinationInput(minio, { bucket: `${PREFIX}no-such-bucket` }),
  );
  const noBucketFixture = fixture(noBucket, ERROR_KEEP, "missing-bucket");
  const nowhereStart = Date.now();
  const nowhere = await call(
    "POST",
    "destination.testConnection",
    destinationInput(minio, { endpoint: `http://${PREFIX}nowhere.invalid:9000` }),
  );
  const nowhereMs = Date.now() - nowhereStart;
  const nowhereFixture = fixture(nowhere, ERROR_KEEP, "unreachable");

  const createdHoldsSecret = holds(created.exchange.body, minio.secret);
  rows.push({
    id: "Q1",
    claim:
      "`destination.create` answers the new row, `destinationId` included; every field but `serverId` is required; `provider` takes any string; `testConnection` answers 200 for good credentials and 400 for bad ones.",
    verdict:
      typeof field(created.exchange.body, "destinationId") === "string" &&
      empty.status === 400 &&
      good.status === 200 &&
      bad.status === 400
        ? withoutProvider.status === 400
          ? "confirmed"
          : "partly"
        : "refuted",
    evidence: `\`destination.create\` answered ${answer(created.exchange)}, keys ${createdKeys} (${fx(createdFixture)}); the answer holds the secret key in plain text: ${yesNo(createdHoldsSecret)}. With an empty body it answered ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). Without \`provider\`: ${answer(withoutProvider)}, failing ${failedFields(withoutProvider)} (${fx(withoutProviderFixture)}). Providers: ${providerResults.join("; ")}. An \`additionalFlags\` entry that is not a flag: ${answer(badFlag)} (${fx(badFlagFixture)}). \`testConnection\` with the MinIO credentials answered ${answer(good)} after ${seconds(goodMs)} (${fx(goodFixture)}); with a wrong secret ${answer(bad)}${ending(bad)} (${fx(badFixture)}); with a bucket that does not exist ${answer(noBucket)}${ending(noBucket)} (${fx(noBucketFixture)}); with an endpoint that does not resolve ${answer(nowhere)} after ${seconds(nowhereMs)}${ending(nowhere)} (${fx(nowhereFixture)}).`,
  });
  note(
    SECTION,
    "`testConnection` error message",
    `The 400 for a wrong secret holds the wrong secret key in plain text: ${yesNo(badHoldsSecret)}, and the access key: ${yesNo(badHoldsAccess)} (${fx(badFixture)}). The message is \`Command execution failed: Command failed: [command omitted]\` followed by rclone's stderr, which names the S3 error. From source: the handler runs \`rclone ls\` with the keys as command-line flags, and \`execAsync\` cuts the command out of the error message because it carries the keys.`,
  );
  note(
    SECTION,
    "What `testConnection` checks",
    "From source: it runs `rclone ls :s3:<bucket>` with `--s3-no-check-bucket`, `--retries 1`, `--timeout 10s` and `--contimeout 5s`, inside the Dokploy container (or on `serverId`). It lists the bucket and writes nothing; it does not save a row. It takes the same input as `create`, so `name` is required even here.",
  );

  // Q2: reads.
  const one = ok(await call("GET", "destination.one", { destinationId: created.id }));
  const oneFixture = fixture(one, DESTINATION_KEEP);
  const all = ok(await call("GET", "destination.all"));
  const ours = asArray(all.body).filter((item) => String(field(item, "name")).startsWith(PREFIX));
  const allFixture = fixture(
    withBody(all, ours),
    DESTINATION_KEEP.map((path) => path.replace("$.", "$[].")),
  );
  const orgs = new Set(asArray(all.body).map((item) => field(item, "organizationId")));
  const missing = await call("GET", "destination.one", { destinationId: MISSING_ID });
  const missingFixture = fixture(missing, ERROR_KEEP, "not-found");
  const oneHolds = holds(one.body, minio.secret) && holds(one.body, minio.access);
  const allHolds = holds(all.body, minio.secret) && holds(all.body, minio.access);
  rows.push({
    id: "Q2",
    claim:
      "`destination.one` and `destination.all` return the access key and the secret key in plain text, and `destination.all` lists only the key's organization.",
    verdict: oneHolds && allHolds ? (orgs.size === 1 ? "partly" : "refuted") : "refuted",
    evidence: `\`destination.one\` holds the access key and the secret key: ${yesNo(oneHolds)} (${fx(oneFixture)}); \`destination.all\` holds them for each row: ${yesNo(allHolds)}, ${asArray(all.body).length} row(s), ${ours.length} of them this run's (${fx(allFixture)}). Every row listed has the key's organization: ${yesNo(orgs.size === 1 && orgs.has(record.organizationId))}. A missing id: ${answer(missing)} (${fx(missingFixture)}). Partly: there is no key of a second organization here, so scoping rests on source: \`all\` filters by the session's organization, and \`one\`, \`update\` and \`remove\` answer UNAUTHORIZED for another organization's row.`,
  });

  // Q3: update.
  const partial = await call("POST", "destination.update", {
    destinationId: created.id,
    name: `${PREFIX}renamed-${suffix()}`,
  });
  const partialFixture = fixture(partial, VALIDATION_KEEP, "partial");
  const fullInput = { ...input, destinationId: created.id, region: "eu-west-1" };
  delete (fullInput as Record<string, unknown>).additionalFlags;
  const omitFlags = await call("POST", "destination.update", fullInput);
  const omitFlagsFixture = fixture(omitFlags, DESTINATION_KEEP, "omit-flags");
  const afterOmit = ok(await call("GET", "destination.one", { destinationId: created.id }));
  const afterOmitFixture = fixture(afterOmit, DESTINATION_KEEP, "after-omit-flags");
  const flagsAfter = field(afterOmit.body, "additionalFlags");
  const full = await call("POST", "destination.update", {
    ...input,
    destinationId: created.id,
    name: `${PREFIX}renamed-${suffix()}`,
    additionalFlags: flags,
  });
  const fullFixture = fixture(full, DESTINATION_KEEP, "full");
  const afterFull = ok(await call("GET", "destination.one", { destinationId: created.id }));
  const updateMissing = await call("POST", "destination.update", {
    ...input,
    destinationId: MISSING_ID,
  });
  const updateMissingFixture = fixture(updateMissing, ERROR_KEEP, "not-found");
  rows.push({
    id: "Q3",
    claim:
      "`destination.update` is a full write: it refuses a body that lacks any field `create` requires, `additionalFlags` included, and answers the updated row.",
    verdict:
      partial.status === 400 &&
      omitFlags.status === 400 &&
      jsonOf(flagsAfter) === jsonOf(flags) &&
      full.status === 200 &&
      typeof field(full.body, "destinationId") === "string"
        ? "confirmed"
        : "refuted",
    evidence: `With only \`destinationId\` and \`name\`: ${answer(partial)}, failing ${failedFields(partial)} (${fx(partialFixture)}). With every field but \`additionalFlags\` (which was ${code(flags)}): ${answer(omitFlags)} (${fx(omitFlagsFixture)}); \`destination.one\` then says \`additionalFlags\` ${code(flagsAfter)} and \`region\` ${code(field(afterOmit.body, "region"))} (${fx(afterOmitFixture)}). A full update answered ${answer(full)}, the answer holds the secret key: ${yesNo(holds(full.body, minio.secret))} (${fx(fullFixture)}); \`additionalFlags\` read back ${code(field(afterFull.body, "additionalFlags"))}. A missing id: ${answer(updateMissing)} (${fx(updateMissingFixture)}).`,
  });

  const removed = await call("POST", "destination.remove", { destinationId: created.id });
  const removedFixture = fixture(removed, DESTINATION_KEEP);
  if (removed.status === 200) trackedDestinations.delete(created.id);
  const afterRemove = await call("GET", "destination.one", { destinationId: created.id });
  const removeMissing = await call("POST", "destination.remove", { destinationId: MISSING_ID });
  const removeMissingFixture = fixture(removeMissing, ERROR_KEEP, "not-found");
  note(
    SECTION,
    "`destination.remove` without references",
    `Answered ${answer(removed)}, the deleted row, secret key included: ${yesNo(holds(removed.body, minio.secret))} (${fx(removedFixture)}). \`destination.one\` then answered ${answer(afterRemove)}. A missing id: ${answer(removeMissing)} (${fx(removeMissingFixture)}).`,
  );
};

// ---------------------------------------------------------------------------
// Part: database backups, manual runs, update and secrets.

const backupPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Database backups";
  const minio = await startMinio(environmentId);
  const destination = await createDestination(destinationInput(minio));
  const badBucket = await createDestination(
    destinationInput(minio, { bucket: `${PREFIX}no-such-bucket` }),
  );
  const pg = await createDb("postgres", environmentId, "pg");

  // Q5: create, find, round trip.
  const empty = await call("POST", "backup.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const marker = `${PREFIX}marker-${suffix()}`;
  const prefix = `${PREFIX}pg-${suffix()}`;
  const sent = {
    destinationId: destination.id,
    prefix,
    schedule: NEVER,
    enabled: false,
    keepLatestCount: 3,
    customName: marker,
  };
  const created = await createBackup(pg, sent);
  const createdFixture = fixture(created.exchange, ["$", ...ERROR_KEEP]);
  const pgOne = ok(await call("GET", "postgres.one", { postgresId: pg.id }));
  const pgOneFixture = fixture(
    pgOne,
    [
      "$.postgresId",
      "$.backups[].backupId",
      "$.backups[].prefix",
      "$.backups[].customName",
      "$.backups[].enabled",
      "$.backups[].destination.destinationId",
      "$.backups[].destination.accessKey",
      "$.backups[].destination.secretAccessKey",
      "$.backups[].deployments",
    ],
    "with-backup",
  );
  const one = ok(await call("GET", "backup.one", { backupId: created.id }));
  const oneFixture = fixture(one, BACKUP_KEEP);
  const roundTrip = Object.entries(sent).map(
    ([key, value]) =>
      `\`${key}\` ${jsonOf(field(one.body, key)) === jsonOf(value) ? "same" : `read ${code(field(one.body, key))}`}`,
  );
  const enabledOmitted = await createBackup(pg, {
    destinationId: destination.id,
    prefix: `${PREFIX}pg-defaults-${suffix()}`,
    schedule: NEVER,
  });
  const defaultsOne = ok(await call("GET", "backup.one", { backupId: enabledOmitted.id }));
  const defaultsFixture = fixture(defaultsOne, BACKUP_KEEP, "defaults");
  const badName = await call("POST", "backup.create", {
    postgresId: pg.id,
    databaseType: "postgres",
    database: DB_NAME,
    destinationId: destination.id,
    prefix,
    schedule: NEVER,
    customName: "not a valid name!",
  });
  const badNameFixture = fixture(badName, VALIDATION_KEEP, "bad-custom-name");
  const missingOne = await call("GET", "backup.one", { backupId: MISSING_ID });
  const missingOneFixture = fixture(missingOne, ERROR_KEEP, "not-found");
  rows.push({
    id: "Q5",
    claim:
      "`backup.create` answers no id; the new row is found under `backups` in `postgres.one`, and `prefix`, `keepLatestCount`, `enabled`, `schedule`, `database` and `customName` round-trip, so `customName` can carry a marker.",
    verdict:
      created.exchange.emptyBody && roundTrip.every((item) => item.endsWith("same"))
        ? "confirmed"
        : "partly",
    evidence: `\`backup.create\` answered ${answer(created.exchange)} (${fx(createdFixture)}). With an empty body: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). The row is listed under \`backups\` in \`postgres.one\` (${fx(pgOneFixture)}), found there by its prefix, and \`backup.one\` returns it (${fx(oneFixture)}). Read back: ${roundTrip.join(", ")}; \`database\` ${code(field(one.body, "database"))}, \`appName\` ${code(field(one.body, "appName"))}, \`backupType\` ${code(field(one.body, "backupType"))}. With \`enabled\`, \`keepLatestCount\` and \`customName\` left out the row reads \`enabled\` ${code(field(defaultsOne.body, "enabled"))}, \`keepLatestCount\` ${code(field(defaultsOne.body, "keepLatestCount"))}, \`customName\` ${code(field(defaultsOne.body, "customName"))}, \`includeEncryptionKey\` ${code(field(defaultsOne.body, "includeEncryptionKey"))} (${fx(defaultsFixture)}). A \`customName\` with spaces: ${answer(badName)} (${fx(badNameFixture)}); it must match \`^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$\`, at most 100 characters. Nothing makes \`prefix\` or \`customName\` unique. A missing id on \`backup.one\`: ${answer(missingOne)} (${fx(missingOneFixture)}).`,
  });

  // Q10: secrets in backup reads.
  const password = canaries.get("postgres-password") ?? "";
  rows.push({
    id: "Q10",
    claim:
      "No backup read returns the database password, the destination's secret key or dump contents.",
    verdict: holds(one.body, password) ? "refuted" : "confirmed",
    evidence: `\`backup.one\` holds the database password: ${yesNo(holds(one.body, password))}, under ${code("postgres.databasePassword")}: ${yesNo(field(one.body, "postgres", "databasePassword") !== undefined)}; the destination's secret key: ${yesNo(holds(one.body, minio.secret))}, access key: ${yesNo(holds(one.body, minio.access))} (${fx(oneFixture)}). The \`destination\` it nests has keys ${keysOf(field(one.body, "destination"))}. \`postgres.one\` holds the destination's secret key in its \`backups\`: ${yesNo(holds(field(pgOne.body, "backups"), minio.secret))} (${fx(pgOneFixture)}). From source: \`findBackupById\` loads the database row whole and the destination without \`accessKey\` and \`secretAccessKey\`; no read returns object contents, only names, sizes and times.`,
  });

  // Q6: manual runs.
  const runsBefore = (await runRows(created.id, "backup")).rows.length;
  const folder = `${pg.appName}/${prefix}/`;
  const objectsBefore = await listObjects(minio, folder);
  const manualStart = Date.now();
  const manual = await call("POST", "backup.manualBackupPostgres", { backupId: created.id }, LONG);
  const manualMs = Date.now() - manualStart;
  const manualFixture = fixture(manual, ["$", ...ERROR_KEEP], "success");
  const runsRead = await runRows(created.id, "backup");
  const runsFixture = fixture(runsRead.exchange, RUN_KEEP, "after-manual");
  const run = runsRead.rows[0];
  const objectsAfter = await listObjects(minio, folder);
  const objectsFixture = s3Fixture(folder, objectsAfter, "after-manual");
  const newObject = objectsAfter.find((item) => !objectsBefore.some((old) => old.key === item.key));
  const dump =
    newObject === undefined ? undefined : describeDump(await getObject(minio, newObject.key));
  const log = await readLog(field(run, "deploymentId"));
  const keyPattern = new RegExp(
    `^${folder.replaceAll(".", "\\.")}${marker}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.sql\\.gz$`,
  );

  const wrongPrefix = `${PREFIX}pg-wrong-db-${suffix()}`;
  const wrongDb = await createBackup(pg, {
    destinationId: destination.id,
    prefix: wrongPrefix,
    schedule: NEVER,
    database: "alchemy_test_missing",
  });
  const wrongFolder = `${pg.appName}/${wrongPrefix}/`;
  const wrongStart = Date.now();
  const wrong = await call("POST", "backup.manualBackupPostgres", { backupId: wrongDb.id }, LONG);
  const wrongMs = Date.now() - wrongStart;
  const wrongFixture = fixture(wrong, ERROR_KEEP, "wrong-database");
  const wrongRuns = await runRows(wrongDb.id, "backup");
  const wrongRunsFixture = fixture(wrongRuns.exchange, RUN_KEEP, "wrong-database");
  const wrongObjects = await listObjects(minio, wrongFolder);
  const wrongLog = await readLog(field(wrongRuns.rows[0], "deploymentId"));

  const upload = await createBackup(pg, {
    destinationId: badBucket.id,
    prefix: `${PREFIX}pg-bad-bucket-${suffix()}`,
    schedule: NEVER,
  });
  const uploadStart = Date.now();
  const failedUpload = await call(
    "POST",
    "backup.manualBackupPostgres",
    { backupId: upload.id },
    LONG,
  );
  const uploadMs = Date.now() - uploadStart;
  const uploadFixture = fixture(failedUpload, ERROR_KEEP, "missing-bucket");
  const uploadRuns = await runRows(upload.id, "backup");
  const uploadRunsFixture = fixture(uploadRuns.exchange, RUN_KEEP, "missing-bucket");
  const uploadLog = await readLog(field(uploadRuns.rows[0], "deploymentId"));
  const leaks = (exchange: Exchange) =>
    [
      holds(exchange.body, minio.secret) ? "the secret key" : "",
      holds(exchange.body, minio.access) ? "the access key" : "",
      holds(exchange.body, password) ? "the database password" : "",
    ].filter(Boolean);

  rows.push({
    id: "Q6",
    claim:
      "`backup.manualBackupPostgres` is synchronous: it answers `true` once the dump is uploaded, under `<appName>/<prefix>/<customName>-<timestamp>.sql.gz`, and leaves a run row; a failing dump or upload answers 400 and leaves an `error` row and no object.",
    verdict:
      manual.status === 200 &&
      manual.body === true &&
      newObject !== undefined &&
      keyPattern.test(newObject.key) &&
      field(run, "status") === "done" &&
      wrong.status === 400 &&
      failedUpload.status === 400 &&
      wrongObjects.length === 0
        ? "confirmed"
        : "partly",
    evidence: `Success: ${answer(manual)} after ${seconds(manualMs)} (${fx(manualFixture)}). Run rows went from ${runsBefore} to ${runsRead.rows.length}; the newest says title ${code(field(run, "title"))}, status ${code(field(run, "status"))} when read right after the answer, ${seconds(Date.parse(String(field(run, "finishedAt"))) - Date.parse(String(field(run, "startedAt") ?? field(run, "createdAt"))))} server time (${fx(runsFixture)}). New object: ${code(newObject?.key)}, ${newObject?.size ?? 0} bytes, matching \`<appName>/<prefix>/<customName>-<ISO time with - for : and .>.sql.gz\`: ${yesNo(newObject !== undefined && keyPattern.test(newObject.key))} (${fx(objectsFixture)}); gzip: ${yesNo(dump?.gzip === true)}, unpacked it starts ${code(dump?.head)} (\`pg_dump -Fc\`). Log: ${list(log.map(code))}. Wrong database name: ${answer(wrong)}${ending(wrong)}, after ${seconds(wrongMs)} (${fx(wrongFixture)}); rows ${rowStatuses(wrongRuns.rows)} (${fx(wrongRunsFixture)}); objects under its prefix: ${wrongObjects.length}; log ${list(wrongLog.slice(-3).map(code))}. Bucket that does not exist: ${answer(failedUpload)}${ending(failedUpload)}, after ${seconds(uploadMs)} (${fx(uploadFixture)}); rows ${rowStatuses(uploadRuns.rows)} (${fx(uploadRunsFixture)}); log ${list(uploadLog.slice(-3).map(code))}. Secrets in the two failure messages: ${list([...leaks(wrong), ...leaks(failedUpload)])}.`,
  });

  // MySQL, briefly.
  const my = await createDb("mysql", environmentId, "mysql");
  const myPrefix = `${PREFIX}mysql-${suffix()}`;
  const myBackup = await createBackup(my, {
    destinationId: destination.id,
    prefix: myPrefix,
    schedule: NEVER,
    enabled: false,
  });
  const myOne = ok(await call("GET", "backup.one", { backupId: myBackup.id }));
  const myOneFixture = fixture(myOne, BACKUP_KEEP, "mysql");
  const myStart = Date.now();
  const myManual = await call("POST", "backup.manualBackupMySql", { backupId: myBackup.id }, LONG);
  const myMs = Date.now() - myStart;
  const myManualFixture = fixture(myManual, ["$", ...ERROR_KEEP], "mysql");
  const myObjects = await listObjects(minio, `${my.appName}/${myPrefix}/`);
  const myObjectsFixture = s3Fixture(`${my.appName}/${myPrefix}/`, myObjects, "mysql");
  const myDump =
    myObjects[0] === undefined ? undefined : describeDump(await getObject(minio, myObjects[0].key));
  const myRuns = await runRows(myBackup.id, "backup");
  const myWrong = await createBackup(my, {
    destinationId: destination.id,
    prefix: `${PREFIX}mysql-wrong-${suffix()}`,
    schedule: NEVER,
    database: "alchemy_test_missing",
  });
  const myWrongRun = await call("POST", "backup.manualBackupMySql", { backupId: myWrong.id }, LONG);
  const myWrongFixture = fixture(myWrongRun, ERROR_KEEP, "mysql-wrong-database");
  const myWrongRows = await runRows(myWrong.id, "backup");
  const rootPassword = canaries.get("mysql-root-password") ?? "";
  note(
    SECTION,
    "MySQL",
    `\`backup.manualBackupMySql\` answered ${answer(myManual)} after ${seconds(myMs)} (${fx(myManualFixture)}); rows ${rowStatuses(myRuns.rows)}; object ${code(myObjects[0]?.key)} (${fx(myObjectsFixture)}), gzip ${yesNo(myDump?.gzip === true)}, starting ${code(myDump?.head)}. With a wrong database name: ${answer(myWrongRun)} (${fx(myWrongFixture)}), rows ${rowStatuses(myWrongRows.rows)}: the MySQL, MariaDB, Mongo, Compose and LibSQL handlers replace the cause with a fixed message, while the Postgres one answers the exec error. \`backup.one\` for a MySQL backup holds the root password: ${yesNo(holds(myOne.body, rootPassword))} (${fx(myOneFixture)}).`,
  );

  // Q9: update.
  const partial = await call("POST", "backup.update", {
    backupId: created.id,
    schedule: EVERY_MINUTE,
  });
  const partialFixture = fixture(partial, VALIDATION_KEEP, "partial");
  const fullNoOptional = await call("POST", "backup.update", {
    backupId: created.id,
    schedule: "0 0 2 1 *",
    enabled: false,
    prefix,
    destinationId: destination.id,
    database: DB_NAME,
    keepLatestCount: 5,
    serviceName: null,
    databaseType: "postgres",
    metadata: null,
  });
  const fullNoOptionalFixture = fixture(fullNoOptional, ["$", ...VALIDATION_KEEP], "omit-optional");
  const afterUpdate = ok(await call("GET", "backup.one", { backupId: created.id }));
  const afterUpdateFixture = fixture(afterUpdate, BACKUP_KEEP, "after-update");
  const withoutCount = await call("POST", "backup.update", {
    backupId: created.id,
    schedule: "0 0 2 1 *",
    enabled: false,
    prefix,
    destinationId: destination.id,
    database: DB_NAME,
    serviceName: null,
    databaseType: "postgres",
    metadata: null,
  });
  const withoutCountFixture = fixture(withoutCount, VALIDATION_KEEP, "without-keep-latest-count");
  const nullCount = await call("POST", "backup.update", {
    backupId: created.id,
    schedule: "0 0 2 1 *",
    enabled: false,
    prefix,
    destinationId: destination.id,
    database: DB_NAME,
    keepLatestCount: null,
    serviceName: null,
    databaseType: "postgres",
    metadata: null,
  });
  const nullCountFixture = fixture(nullCount, VALIDATION_KEEP, "null-keep-latest-count");
  const afterNull = ok(await call("GET", "backup.one", { backupId: created.id }));
  const updateMissing = await call("POST", "backup.update", {
    backupId: MISSING_ID,
    schedule: NEVER,
    enabled: false,
    prefix,
    destinationId: destination.id,
    database: DB_NAME,
    keepLatestCount: 1,
    serviceName: null,
    databaseType: "postgres",
    metadata: null,
  });
  const updateMissingFixture = fixture(updateMissing, ERROR_KEEP, "not-found");
  rows.push({
    id: "Q9",
    claim:
      "`backup.update` is a full write of its required fields, and leaves an omitted optional field (`customName`, `includeEncryptionKey`) as it was.",
    verdict:
      partial.status === 400 &&
      fullNoOptional.status === 200 &&
      field(afterUpdate.body, "customName") === marker
        ? "confirmed"
        : "partly",
    evidence: `With only \`backupId\` and \`schedule\`: ${answer(partial)}, failing ${failedFields(partial)} (${fx(partialFixture)}). With \`schedule\`, \`enabled\`, \`prefix\`, \`destinationId\`, \`database\`, \`keepLatestCount\`, \`serviceName\`, \`databaseType\` and \`metadata\`, leaving out \`customName\` and \`includeEncryptionKey\`: ${answer(fullNoOptional)} (${fx(fullNoOptionalFixture)}); \`backup.one\` then says \`customName\` ${code(field(afterUpdate.body, "customName"))}, \`schedule\` ${code(field(afterUpdate.body, "schedule"))}, \`keepLatestCount\` ${code(field(afterUpdate.body, "keepLatestCount"))} (${fx(afterUpdateFixture)}). Leaving out \`keepLatestCount\` too: ${answer(withoutCount)}, failing ${failedFields(withoutCount)} (${fx(withoutCountFixture)}). \`keepLatestCount\` \`null\`: ${answer(nullCount)} (${fx(nullCountFixture)}), read back ${code(field(afterNull.body, "keepLatestCount"))}. A missing id: ${answer(updateMissing)} (${fx(updateMissingFixture)}). From source: the handler sets the row from the input as given, then cancels the job and schedules it again when \`enabled\` is true.`,
  });

  // Q15: the one live call among restore and download.
  const files = await call("GET", "backup.listBackupFilesByBackupId", { backupId: created.id });
  const filesFixture = fixture(files, [
    ...ERROR_KEEP,
    "$[].Path",
    "$[].Name",
    "$[].Size",
    "$[].IsDir",
    "$[].ModTime",
  ]);
  rows.push({
    id: "Q15",
    claim:
      "Restore and download exist as `backup.listBackupFiles`, `backup.listBackupFilesByBackupId`, `backup.getDownloadUrl` and `backup.restoreBackupWithLogs`; the listing by backup id answers the files in the backup's folder.",
    verdict: files.status === 200 && asArray(files.body).length > 0 ? "confirmed" : "partly",
    evidence: `\`backup.listBackupFilesByBackupId\` answered ${answer(files)}, newest first, fields ${keysOf(asArray(files.body)[0])}; first \`Path\` ${code(field(asArray(files.body)[0], "Path"))} (${fx(filesFixture)}). The other operations were read from source only, see below.`,
  });
  note(
    "Restore and download, from source",
    "`backup.listBackupFiles`",
    "Query `{destinationId, search, serverId?}`: `rclone lsjson` of the folder before the last `/` of `search`, filtered by the text after it, at most 100 entries, directories included. It lists any path in the bucket, not only one backup's folder.",
  );
  note(
    "Restore and download, from source",
    "`backup.listBackupFilesByBackupId`",
    "Query `{backupId}`: `rclone lsjson --files-only --include '*.{sql.gz,bson.gz}'` (`*.zip` for web-server backups) of `<appName>/<prefix>/`, sorted newest first by server time. A missing folder answers `[]`; other failures answer 400 `Error listing backup files`. Files another backup wrote in the same folder are listed too.",
  );
  note(
    "Restore and download, from source",
    "`backup.getDownloadUrl`",
    "Mutation `{backupId, fileName}`: `fileName` must match `^[^/.][^/]*\\.(sql\\.gz|bson\\.gz|zip)$`, a bare name in the backup's folder. It runs `rclone link --expire 15m` and answers `{url}`, a presigned URL on the destination's `endpoint` host, so the URL is only usable where that endpoint resolves (here a name on `dokploy-network`). A missing object answers 404 `Backup file not found`.",
  );
  note(
    "Restore and download, from source",
    "`backup.restoreBackupWithLogs`",
    "A tRPC subscription with OpenAPI disabled, so not reachable as a plain HTTP call. Input `{databaseId, databaseType, backupType, databaseName, backupFile, destinationId, metadata?}`; `backupFile` must start with the target database's `appName/` (or `<compose appName>_<service>/`) and hold no `..`. It streams log lines and reports failures as an `Error: ...` line, not as an error. Volume backups have `volumeBackups.restoreVolumeBackupWithLogs`, also a subscription, which refuses while any container uses the volume.",
  );
};

// ---------------------------------------------------------------------------
// Part: scheduled runs.

const schedulePart = async (environmentId: string): Promise<void> => {
  const SECTION = "Scheduled runs";
  const minio = await startMinio(environmentId);
  const destination = await createDestination(destinationInput(minio));
  const pg = await createDb("postgres", environmentId, "pg-schedule");
  const prefix = `${PREFIX}scheduled-${suffix()}`;
  const folder = `${pg.appName}/${prefix}/`;
  const base = {
    destinationId: destination.id,
    prefix,
    database: DB_NAME,
    databaseType: "postgres",
    serviceName: null,
    metadata: null,
  };
  const backup = await createBackup(pg, {
    ...base,
    schedule: EVERY_MINUTE,
    enabled: true,
    keepLatestCount: 1,
  });
  const created = Date.now();
  const firstRun = await pollUntil({
    read: async () => (await runRows(backup.id, "backup")).rows,
    done: (listed) => listed.some((row) => FINAL.has(String(field(row, "status")))),
    since: created,
    timeoutMs: 130_000,
    intervalMs: 2_000,
  });
  const firstRunFixture = fixture(
    (await runRows(backup.id, "backup")).exchange,
    RUN_KEEP,
    "every-minute",
  );
  const firstObjects = await listObjects(minio, folder);

  // Faster ticks for the rest.
  const update = (input: Record<string, unknown>) =>
    call("POST", "backup.update", { ...base, backupId: backup.id, keepLatestCount: 1, ...input });
  ok(await update({ schedule: EVERY_10S, enabled: true }));
  const fastSince = Date.now();
  const before = (await runRows(backup.id, "backup")).rows.length;
  const fast = await pollUntil({
    read: async () => (await runRows(backup.id, "backup")).rows,
    done: (listed) =>
      listed.filter((row) => FINAL.has(String(field(row, "status")))).length >= before + 2,
    since: fastSince,
    timeoutMs: 60_000,
    intervalMs: 1_000,
  });
  const fastRows = (await runRows(backup.id, "backup")).rows;
  const fastTimes = fastRows
    .slice(0, 3)
    .map((row) => String(field(row, "createdAt")).slice(11, 19))
    .toReversed();
  const fastObjects = await listObjects(minio, folder);
  const fastObjectsFixture = s3Fixture(folder, fastObjects, "scheduled-keep-1");

  const disabled = await update({ schedule: EVERY_10S, enabled: false });
  const disabledFixture = fixture(disabled, ["$", ...ERROR_KEEP], "disable");
  await sleep(3_000);
  const atDisable = (await runRows(backup.id, "backup")).rows.length;
  await sleep(35_000);
  const afterDisableRead = await runRows(backup.id, "backup");
  const afterDisableFixture = fixture(afterDisableRead.exchange, RUN_KEEP, "after-disable");
  const afterDisable = afterDisableRead.rows.length;

  ok(await update({ schedule: EVERY_10S, enabled: true }));
  const reenabled = await pollUntil({
    read: async () => (await runRows(backup.id, "backup")).rows.length,
    done: (count) => count > afterDisable,
    since: Date.now(),
    timeoutMs: 40_000,
  });
  await sleep(4_000);
  const keysAtRemove = new Set((await listObjects(minio, folder)).map((item) => item.key));
  const removed = await call("POST", "backup.remove", { backupId: backup.id });
  const removedFixture = fixture(removed, BACKUP_KEEP, "enabled");
  if (removed.status === 200) trackedBackups.delete(backup.id);
  const rowsAfterRemove = await call("GET", "deployment.allByType", {
    id: backup.id,
    type: "backup",
  });
  await sleep(35_000);
  const afterRemoveObjects = await listObjects(minio, folder);
  const afterRemoveFixture = s3Fixture(folder, afterRemoveObjects, "after-remove");
  const newAfterRemove = afterRemoveObjects.filter((item) => !keysAtRemove.has(item.key));

  rows.push({
    id: "Q7",
    claim:
      "An enabled backup on an every-minute cron runs on its own; disabling it with `backup.update` stops it; `backup.remove` of an enabled backup cancels its job.",
    verdict:
      firstRun.ms !== undefined && atDisable === afterDisable && newAfterRemove.length === 0
        ? "confirmed"
        : "refuted",
    evidence: `With \`schedule\` ${code(EVERY_MINUTE)} and \`enabled\` true, the first run row was final ${seconds(firstRun.ms)} after the create, status ${code(field(firstRun.last[0], "status"))}, title ${code(field(firstRun.last[0], "title"))} (${fx(firstRunFixture)}); objects in the folder: ${firstObjects.length}. \`backup.update\` to ${code(EVERY_10S)} (node-schedule takes a seconds field) re-scheduled it: ${fast.ms === undefined ? "fewer than two more runs in 60 s" : `two more runs within ${seconds(fast.ms)}`}, rows created at ${list(fastTimes.map(code))}. With \`keepLatestCount\` 1 the folder then held ${fastObjects.length} object(s) after ${fastRows.length} scheduled run(s) (${fx(fastObjectsFixture)}): retention runs after scheduled runs too. \`backup.update\` with \`enabled\` false answered ${answer(disabled)} (${fx(disabledFixture)}); the backup had ${atDisable} run row(s) 3 s later and ${afterDisable} another 35 s later (${fx(afterDisableFixture)}). Enabled again, a new row came after ${seconds(reenabled.ms)}. \`backup.remove\` of the enabled backup answered ${answer(removed)} (${fx(removedFixture)}); \`deployment.allByType\` then answered ${answer(rowsAfterRemove)}; in the 35 s after it ${newAfterRemove.length} new object(s) appeared in the folder (${fx(afterRemoveFixture)}). A job left behind could not upload anyway: its next tick would fail when it looks the deleted row up to write its run row. From source: \`remove\` cancels the node-schedule job named by the backup id.`,
  });
  const notCron = await call("POST", "backup.create", {
    postgresId: pg.id,
    databaseType: "postgres",
    database: DB_NAME,
    destinationId: destination.id,
    prefix: `${PREFIX}not-a-cron-${suffix()}`,
    schedule: "alchemy-test not a cron",
    enabled: true,
  });
  const notCronFixture = fixture(notCron, ["$", ...VALIDATION_KEEP], "not-a-cron");
  const notCronListed = asArray(
    field(ok(await call("GET", "postgres.one", { postgresId: pg.id })).body, "backups"),
  ).filter((item) => String(field(item, "prefix")).startsWith(`${PREFIX}not-a-cron-`));
  for (const item of notCronListed) trackedBackups.add(String(field(item, "backupId")));
  note(
    SECTION,
    "A schedule that is not a cron",
    `\`backup.create\` with \`schedule\` ${code("alchemy-test not a cron")} and \`enabled\` true answered ${answer(notCron)} (${fx(notCronFixture)}), and ${notCronListed.length} such row(s) exist. From source: \`schedule\` is \`z.string()\`, and node-schedule's \`scheduleJob\` returns \`null\` for a spec it cannot parse instead of throwing, so the row is saved with no job behind it.`,
  );
  note(
    SECTION,
    "Where jobs live",
    "From source: on a self-hosted instance every enabled backup is a node-schedule job inside the Dokploy process, named by `backupId` and built at create, update and start-up from the row (`initCronJobs`). The job keeps the backup and database rows as they were when it was scheduled, and reads the destination again at each run. `schedule` is not validated; anything node-schedule parses is accepted, a six-field cron with seconds included.",
  );
};

// ---------------------------------------------------------------------------
// Part: retention and deleting the database.

const retentionPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Retention";
  const minio = await startMinio(environmentId);
  const destination = await createDestination(destinationInput(minio));
  const pg = await createDb("postgres", environmentId, "pg-retention");
  const prefix = `${PREFIX}shared-${suffix()}`;
  const folder = `${pg.appName}/${prefix}/`;
  const keeper = await createBackup(pg, {
    destinationId: destination.id,
    prefix,
    schedule: NEVER,
    enabled: false,
    keepLatestCount: 2,
    customName: "alchemy-test-keeper",
  });
  const other = await createBackup(pg, {
    destinationId: destination.id,
    prefix,
    schedule: NEVER,
    enabled: false,
    customName: "alchemy-test-other",
  });
  const nestedBackup = await createBackup(pg, {
    destinationId: destination.id,
    prefix: `${prefix}/nested`,
    schedule: NEVER,
    enabled: false,
    customName: "alchemy-test-nested",
  });
  const strangers = {
    oldDump: `${folder}alchemy-test-stranger.sql.gz`,
    text: `${folder}alchemy-test-stranger.txt`,
    nested: `${folder}nested/alchemy-test-stranger.sql.gz`,
    nestedText: `${folder}nested/alchemy-test-stranger.txt`,
    sibling: `${pg.appName}/${prefix}-sibling/alchemy-test-stranger.sql.gz`,
    elsewhere: `alchemy-test-elsewhere/alchemy-test-stranger.sql.gz`,
  };
  for (const key of Object.values(strangers)) await putObject(minio, key, "alchemy-test stranger");
  await sleep(1_500);
  ok(await call("POST", "backup.manualBackupPostgres", { backupId: nestedBackup.id }, LONG));
  ok(await call("POST", "backup.manualBackupPostgres", { backupId: other.id }, LONG));
  const afterOther = await listObjects(minio, "");
  const afterOtherFixture = s3Fixture("", afterOther, "before-keeper-runs");
  const steps: Array<string> = [];
  for (const round of [1, 2, 3]) {
    await sleep(1_500);
    ok(await call("POST", "backup.manualBackupPostgres", { backupId: keeper.id }, LONG));
    const inFolder = (await listObjects(minio, folder)).map((item) =>
      item.key.slice(folder.length),
    );
    steps.push(`after run ${round}: ${list(inFolder.map(code))}`);
  }
  const final = await listObjects(minio, "");
  const finalFixture = s3Fixture("", final, "after-keeper-runs");
  const present = (key: string) => final.some((item) => item.key === key);
  const otherDumps = afterOther.filter((item) =>
    item.key.startsWith(`${folder}alchemy-test-other-`),
  );
  const nestedDumps = afterOther.filter((item) =>
    item.key.startsWith(`${folder}nested/alchemy-test-nested-`),
  );
  const keeperDumps = final.filter((item) => item.key.startsWith(`${folder}alchemy-test-keeper-`));
  rows.push({
    id: "Q8",
    claim:
      "`keepLatestCount` prunes the backup's folder (`<appName>/<prefix>/`), not the backup's own files: after a manual run it deletes the oldest `.sql.gz` files there, those of another backup and of a stranger included, and leaves other extensions and sibling folders alone.",
    verdict:
      !present(strangers.oldDump) &&
      otherDumps.every((item) => !present(item.key)) &&
      present(strangers.text) &&
      present(strangers.sibling) &&
      present(strangers.elsewhere) &&
      keeperDumps.length === 2
        ? "confirmed"
        : "refuted",
    evidence: `Two backups of one database share the prefix ${code(prefix)}; one has \`keepLatestCount\` 2. Before its runs the bucket held a stranger's \`alchemy-test-stranger.sql.gz\` and \`.txt\` in the folder, two in \`nested/\` (see below), one in the sibling folder \`${prefix}-sibling/\`, one elsewhere, and one dump by the other backup (${fx(afterOtherFixture)}). Three manual runs of the first backup: ${steps.join("; ")} (${fx(finalFixture)}). Survived: stranger's \`.sql.gz\` in the folder ${yesNo(present(strangers.oldDump))}, the other backup's dump ${yesNo(otherDumps.some((item) => present(item.key)))}, \`.txt\` ${yesNo(present(strangers.text))}, sibling folder ${yesNo(present(strangers.sibling))}, elsewhere ${yesNo(present(strangers.elsewhere))}; the keeper's own dumps left: ${keeperDumps.length}. From source: \`rclone lsf --include "*.{sql.gz,bson.gz}" --format tp --use-server-modtime\` of the folder (not recursive), sorted by time, everything past the newest N deleted; the folder is the database's \`appName\` plus the prefix, so backups of different databases never share one.`,
  });
  note(
    SECTION,
    "A subfolder is deleted whole",
    `A third backup of the same database has the prefix \`${prefix}/nested\`, so its dump lands in \`nested/\` under the first backup's folder; a stranger also put a \`.sql.gz\` and a \`.txt\` there. After the first backup's runs: the nested backup's dump (${nestedDumps.length} before) survived ${yesNo(nestedDumps.some((item) => present(item.key)))}, the stranger's \`.sql.gz\` ${yesNo(present(strangers.nested))}, the stranger's \`.txt\` ${yesNo(present(strangers.nestedText))} (${fx(afterOtherFixture)}, ${fx(finalFixture)}). Reading the command in source with rclone's rules: \`rclone lsf\` without \`--files-only\` lists the subfolder as an entry, the \`--include\` filter does not drop directories, and the delete step runs \`rclone delete <folder><entry>\`, which for a directory deletes every file below it, whatever its extension. So a backup whose prefix nests inside another's folder loses its whole history to the other's retention.`,
  );
  note(
    SECTION,
    "Volume backups",
    'From source: `cleanupOldVolumeBackups` lists `<service appName>/<prefix>/` with `--include "<volumeName>-*.tar"` and deletes all but the newest N by name, so it only touches tar files of the same volume name, and it runs only after a run that succeeded.',
  );

  // Q11: deleting the database.
  const scheduled = await createBackup(pg, {
    destinationId: destination.id,
    prefix: `${PREFIX}doomed-${suffix()}`,
    schedule: EVERY_10S,
    enabled: true,
  });
  const scheduledOne = ok(await call("GET", "backup.one", { backupId: scheduled.id }));
  const doomedFolder = `${pg.appName}/${String(field(scheduledOne.body, "prefix"))}/`;
  const ran = await pollUntil({
    read: async () => (await runRows(scheduled.id, "backup")).rows,
    done: (listed) => listed.some((row) => field(row, "status") === "done"),
    since: Date.now(),
    timeoutMs: 40_000,
  });
  await sleep(4_000);
  const keysAtDelete = new Set((await listObjects(minio, doomedFolder)).map((item) => item.key));
  const removed = await call("POST", "postgres.remove", { postgresId: pg.id }, LONG);
  const removedFixture = fixture(removed, [...ERROR_KEEP, "$.postgresId", "$.backups[].backupId"]);
  if (removed.status === 200) {
    const at = trackedDbs.findIndex((db) => db.id === pg.id);
    if (at !== -1) trackedDbs.splice(at, 1);
  }
  const backupAfter = await call("GET", "backup.one", { backupId: scheduled.id });
  const backupAfterFixture = fixture(backupAfter, ERROR_KEEP, "after-database-remove");
  const keeperAfter = await call("GET", "backup.one", { backupId: keeper.id });
  if (backupAfter.status === 404) {
    trackedBackups.delete(scheduled.id);
    trackedBackups.delete(keeper.id);
    trackedBackups.delete(other.id);
  }
  await sleep(35_000);
  const afterDelete = await listObjects(minio, doomedFolder);
  const afterDeleteFixture = s3Fixture(doomedFolder, afterDelete, "after-database-remove");
  const newAfterDelete = afterDelete.filter((item) => !keysAtDelete.has(item.key));
  const leftInBucket = await listObjects(minio, `${pg.appName}/`);
  rows.push({
    id: "Q11",
    claim:
      "Deleting a database deletes its backup rows by cascade and stops their scheduled jobs; the objects stay in the bucket.",
    verdict:
      backupAfter.status !== 200 && newAfterDelete.length === 0 && leftInBucket.length > 0
        ? "confirmed"
        : "refuted",
    evidence: `A backup on ${code(EVERY_10S)} had run (first \`done\` row after ${seconds(ran.ms)}). \`postgres.remove\` answered ${answer(removed)} (${fx(removedFixture)}). \`backup.one\` for that backup then answered ${answer(backupAfter)} (${fx(backupAfterFixture)}), and for a disabled one of the same database ${answer(keeperAfter)}. In the 35 s after the delete ${newAfterDelete.length} new object(s) appeared (${fx(afterDeleteFixture)}). The database's folder still holds ${leftInBucket.length} object(s): no delete touches the bucket. From source: \`postgres.remove\` cancels the jobs of the database's enabled backups before deleting the row (the MySQL, MariaDB and Mongo handlers do the same); a job left behind would fail at its next tick when it looks the backup row up.`,
  });
};

// ---------------------------------------------------------------------------
// Part: volume backups.

const volumePart = async (environmentId: string): Promise<void> => {
  const SECTION = "Volume backups";
  const minio = await startMinio(environmentId);
  const destination = await createDestination(destinationInput(minio));
  const badBucket = await createDestination(
    destinationInput(minio, { bucket: `${PREFIX}no-such-bucket` }),
  );
  const compose = await createCompose(
    environmentId,
    "box",
    [
      "services:",
      "  box:",
      `    image: ${BOX}`,
      `    command: ["sh", "-c", "echo alchemy-test > /vol/${VOLUME_FILE}; trap 'exit 0' TERM; sleep 86400 & wait"]`,
      "    volumes:",
      "      - data:/vol",
      "volumes:",
      "  data: {}",
      "",
    ].join("\n"),
  );
  const composeStatus = await deployCompose(compose.composeId);
  if (composeStatus !== "done") throw new Error(`the Compose deploy ended ${composeStatus}.`);
  const composeVolume = `${compose.appName}_data`;
  const appVolume = `${PREFIX}vol-${suffix()}`;
  const app = await createApplication(environmentId, "app", appVolume);

  const VB_KEEP = [
    ...VALIDATION_KEEP,
    "$.volumeBackupId",
    "$.name",
    "$.volumeName",
    "$.prefix",
    "$.serviceType",
    "$.appName",
    "$.serviceName",
    "$.turnOff",
    "$.cronExpression",
    "$.keepLatestCount",
    "$.enabled",
    "$.applicationId",
    "$.composeId",
    "$.destinationId",
    "$.createdAt",
    "$.destination.accessKey",
    "$.destination.secretAccessKey",
  ];
  const createVb = async (input: Record<string, unknown>, variant: string) => {
    const exchange = await call("POST", "volumeBackups.create", {
      name: `${PREFIX}vb-${variant}`,
      prefix: `${PREFIX}${variant}-${suffix()}`,
      cronExpression: NEVER,
      destinationId: destination.id,
      enabled: false,
      ...input,
    });
    const name = fixture(exchange, VB_KEEP, variant);
    const id = field(exchange.body, "volumeBackupId");
    if (typeof id === "string") trackedVolumeBackups.add(id);
    return { exchange, fixture: name, id: typeof id === "string" ? id : "" };
  };

  // Q12: create.
  const noService = await createVb({ volumeName: composeVolume }, "no-service");
  const composeVb = await createVb(
    {
      composeId: compose.composeId,
      serviceType: "compose",
      serviceName: "box",
      volumeName: composeVolume,
    },
    "compose",
  );
  const composeDefault = await createVb(
    { composeId: compose.composeId, serviceName: "box", volumeName: composeVolume },
    "compose-type-omitted",
  );
  const appVb = await createVb(
    { applicationId: app.applicationId, volumeName: appVolume, turnOff: true },
    "application",
  );
  const foreign = await createVb(
    { applicationId: app.applicationId, volumeName: composeVolume },
    "foreign-volume",
  );
  const listed = ok(
    await call("GET", "volumeBackups.list", { id: compose.composeId, volumeBackupType: "compose" }),
  );
  const listedFixture = fixture(
    listed,
    [
      "$[].volumeBackupId",
      "$[].name",
      "$[].volumeName",
      "$[].prefix",
      "$[].serviceType",
      "$[].serviceName",
      "$[].enabled",
      "$[].composeId",
      "$[].compose.appName",
    ],
    "compose",
  );
  const vbOne = ok(await call("GET", "volumeBackups.one", { volumeBackupId: composeVb.id }));
  const vbOneFixture = fixture(vbOne, VB_KEEP);
  rows.push({
    id: "Q12",
    claim:
      "`volumeBackups.create` answers the new row; `serviceType` is stored as sent and defaults to `application` when omitted, even for a Compose volume; `volumeBackups.list` finds the rows by service.",
    verdict:
      typeof field(composeVb.exchange.body, "volumeBackupId") === "string" &&
      field(composeDefault.exchange.body, "serviceType") === "application" &&
      field(composeVb.exchange.body, "serviceType") === "compose"
        ? "confirmed"
        : "refuted",
    evidence: `For a Compose volume with \`serviceType\` \`compose\`: ${answer(composeVb.exchange)}, keys ${keysOf(composeVb.exchange.body)}, \`serviceType\` ${code(field(composeVb.exchange.body, "serviceType"))} (${fx(composeVb.fixture)}). The same with \`serviceType\` left out: ${answer(composeDefault.exchange)}, \`serviceType\` ${code(field(composeDefault.exchange.body, "serviceType"))} (${fx(composeDefault.fixture)}). For an application's volume, \`serviceType\` left out: ${answer(appVb.exchange)}, \`serviceType\` ${code(field(appVb.exchange.body, "serviceType"))}, \`appName\` ${code(field(appVb.exchange.body, "appName"))} (${fx(appVb.fixture)}). With no service id: ${answer(noService.exchange)} (${fx(noService.fixture)}). With a volume the service does not mount: ${answer(foreign.exchange)} (${fx(foreign.fixture)}). \`volumeBackups.list\` with the Compose id and type \`compose\` answered ${answer(listed)} (${fx(listedFixture)}); \`volumeBackups.one\` returns the row with \`destination\` keys ${keysOf(field(vbOne.body, "destination"))} (${fx(vbOneFixture)}), the secret key: ${yesNo(holds(vbOne.body, minio.secret))}.`,
  });

  // Q13: manual runs.
  const runVb = async (
    id: string,
    observe: () => Promise<string>,
    variant: string,
  ): Promise<{ text: string; ok: boolean; key: string | undefined; status: unknown }> => {
    const one = ok(await call("GET", "volumeBackups.one", { volumeBackupId: id }));
    const serviceName = field(one.body, "serviceName");
    const owner =
      field(one.body, "compose", "appName") ?? field(one.body, "application", "appName");
    const folder = `${String(owner)}${typeof serviceName === "string" && field(one.body, "composeId") !== null ? `_${serviceName}` : ""}/${String(field(one.body, "prefix"))}/`;
    const before = new Set((await listObjects(minio, folder)).map((item) => item.key));
    const watched = await watchWhile(
      () => call("POST", "volumeBackups.runManually", { volumeBackupId: id }, LONG),
      observe,
    );
    const name = fixture(watched.result, ["$", ...ERROR_KEEP], variant);
    const runs = await runRows(id, "volumeBackup");
    const runsFixture = fixture(runs.exchange, RUN_KEEP, variant);
    const after = await listObjects(minio, folder);
    const fresh = after.find((item) => !before.has(item.key));
    const names = fresh === undefined ? [] : tarNames(await getObject(minio, fresh.key));
    const log = await readLog(field(runs.rows[0], "deploymentId"));
    const status = field(runs.rows[0], "status");
    return {
      ok: fresh !== undefined,
      key: fresh?.key,
      status,
      text: `answered ${answer(watched.result)} after ${seconds(watched.ms)} (${fx(name)}); state while it ran: ${watched.seen.map(code).join(" → ")}; row ${code(status)}, title ${code(field(runs.rows[0], "title"))} (${fx(runsFixture)}); object ${code(fresh?.key)}${fresh === undefined ? "" : `, a tar of ${names.length} ${names.length === 1 ? "entry" : "entries"}${names.some((item) => item.endsWith(VOLUME_FILE)) ? `, \`${VOLUME_FILE}\` among them` : ""}`}; log ends ${list(log.slice(-2).map(code))}`,
    };
  };
  const composeRun = await runVb(composeVb.id, () => composeState(compose.appName), "compose");
  const turnOffInput = (id: string, extra: Record<string, unknown>) => async () => {
    const one = ok(await call("GET", "volumeBackups.one", { volumeBackupId: id }));
    return call("POST", "volumeBackups.update", {
      volumeBackupId: id,
      name: field(one.body, "name"),
      volumeName: field(one.body, "volumeName"),
      prefix: field(one.body, "prefix"),
      cronExpression: field(one.body, "cronExpression"),
      destinationId: field(one.body, "destinationId"),
      enabled: false,
      ...extra,
    });
  };
  ok(await turnOffInput(composeVb.id, { turnOff: true, serviceName: "box" })());
  const composeOffRun = await runVb(
    composeVb.id,
    () => composeState(compose.appName),
    "compose-turn-off",
  );
  ok(await turnOffInput(composeDefault.id, { turnOff: true, serviceName: "box" })());
  const defaultOffRun = await runVb(
    composeDefault.id,
    () => composeState(compose.appName),
    "compose-type-omitted-turn-off",
  );
  await pollUntil({
    read: () => composeState(compose.appName),
    done: (state) => state === "running",
    since: Date.now(),
    timeoutMs: 30_000,
  });
  const appRun = await runVb(
    appVb.id,
    async () => (await serviceState(app.appName)).text,
    "application-turn-off",
  );
  const badVb = await createVb(
    {
      composeId: compose.composeId,
      serviceType: "compose",
      serviceName: "box",
      volumeName: composeVolume,
      destinationId: badBucket.id,
    },
    "missing-bucket",
  );
  const badRun = await runVb(badVb.id, () => composeState(compose.appName), "missing-bucket");
  rows.push({
    id: "Q13",
    claim:
      "`volumeBackups.runManually` is synchronous and answers the same on success and failure; it writes `<service appName>/<prefix>/<volumeName>-<timestamp>.tar`; it stops the service during the backup only with `turnOff`.",
    verdict:
      composeRun.ok && composeRun.status === "done" && badRun.status === "error" && composeOffRun.ok
        ? "confirmed"
        : "partly",
    evidence: `Compose volume, \`turnOff\` false: ${composeRun.text}. Compose volume, \`serviceType\` \`compose\`, \`turnOff\` true: ${composeOffRun.text}. Compose volume with \`serviceType\` left out (stored \`application\`), \`turnOff\` true: ${defaultOffRun.text}. Application volume, \`turnOff\` true: ${appRun.text}. Compose volume on a bucket that does not exist: ${badRun.text}.`,
  });
  note(
    SECTION,
    "How a volume backup runs",
    "From source: `docker run --rm -v <volume>:/volume_data -v /etc/dokploy/volume-backups/<backup appName>:/backup ubuntu tar cvf ...` (the `ubuntu` image, unpinned, pulled on first use), then `rclone copyto` and `rm` of the local tar. With `turnOff`, it takes a lock file per service and, for `serviceType` `application`, scales the Swarm service to 0 and back to the replicas it read; for `compose`, `docker stop` and `docker start` the project's containers of `serviceName` (or scales a stack service). `runManually` catches every failure of the run itself, marks the row `error` and answers like a success; only a lookup that fails before the run answers `false`.",
  );

  // Q14: scheduled runs, disable, delete.
  const scheduleInput = (enabled: boolean, cronExpression: string) => async () => {
    const one = ok(await call("GET", "volumeBackups.one", { volumeBackupId: composeVb.id }));
    return call("POST", "volumeBackups.update", {
      volumeBackupId: composeVb.id,
      name: field(one.body, "name"),
      volumeName: composeVolume,
      prefix: field(one.body, "prefix"),
      cronExpression,
      destinationId: destination.id,
      serviceName: "box",
      turnOff: false,
      enabled,
    });
  };
  const partial = await call("POST", "volumeBackups.update", {
    volumeBackupId: composeVb.id,
    enabled: true,
  });
  const partialFixture = fixture(partial, VB_KEEP, "partial");
  const enable = await scheduleInput(true, EVERY_10S)();
  const enableFixture = fixture(enable, VB_KEEP, "enable");
  const before = (await runRows(composeVb.id, "volumeBackup")).rows.length;
  const ticked = await pollUntil({
    read: async () => (await runRows(composeVb.id, "volumeBackup")).rows,
    done: (listed) =>
      listed.filter((row) => FINAL.has(String(field(row, "status")))).length >= before + 2,
    since: Date.now(),
    timeoutMs: 60_000,
  });
  const tickedFixture = fixture(
    (await runRows(composeVb.id, "volumeBackup")).exchange,
    RUN_KEEP,
    "scheduled",
  );
  const disable = await scheduleInput(false, EVERY_10S)();
  await sleep(5_000);
  const atDisable = (await runRows(composeVb.id, "volumeBackup")).rows.length;
  await sleep(30_000);
  const afterDisable = (await runRows(composeVb.id, "volumeBackup")).rows.length;
  ok(await scheduleInput(true, EVERY_MINUTE)());
  const one = ok(await call("GET", "volumeBackups.one", { volumeBackupId: composeVb.id }));
  const folder = `${compose.appName}_box/${String(field(one.body, "prefix"))}/`;
  const keysAtDelete = new Set((await listObjects(minio, folder)).map((item) => item.key));
  const deleted = await call("POST", "volumeBackups.delete", { volumeBackupId: composeVb.id });
  const deletedFixture = fixture(deleted, ["$", ...ERROR_KEEP], "enabled");
  if (deleted.status === 200) trackedVolumeBackups.delete(composeVb.id);
  const afterDelete = await call("GET", "volumeBackups.one", { volumeBackupId: composeVb.id });
  const afterDeleteFixture = fixture(afterDelete, ERROR_KEEP, "after-delete");
  await sleep(70_000);
  const objectsAfter = await listObjects(minio, folder);
  const objectsAfterFixture = s3Fixture(folder, objectsAfter, "after-delete");
  const newAfterDelete = objectsAfter.filter((item) => !keysAtDelete.has(item.key));
  const dokploy = await dokployTask();
  rows.push({
    id: "Q14",
    claim:
      "An enabled volume backup runs on its schedule and `volumeBackups.update` with `enabled` false stops it; `volumeBackups.delete` does not cancel the job.",
    verdict:
      ticked.ms !== undefined && atDisable === afterDisable && newAfterDelete.length === 0
        ? "partly"
        : "refuted",
    evidence: `A partial \`volumeBackups.update\` (id and \`enabled\` only): ${answer(partial)}, failing ${failedFields(partial)} (${fx(partialFixture)}). A full update with ${code(EVERY_10S)} and \`enabled\` true answered ${answer(enable)}, the row (${fx(enableFixture)}); two scheduled runs were final within ${seconds(ticked.ms)} (${fx(tickedFixture)}). With \`enabled\` false (${answer(disable)}), the volume backup had ${atDisable} run row(s) 5 s later and ${afterDisable} another 30 s later. Enabled again on ${code(EVERY_MINUTE)}, \`volumeBackups.delete\` answered ${answer(deleted)} (${fx(deletedFixture)}); \`volumeBackups.one\` then ${answer(afterDelete)} (${fx(afterDeleteFixture)}). In the 70 s after the delete ${newAfterDelete.length} new object(s) appeared (${fx(objectsAfterFixture)}), and Dokploy's task ${code(dokploy.name)} read ${code(dokploy.status)}. Partly: no tick after the delete did anything visible, which is what both a cancelled job and a job left behind show. From source: \`delete\` only deletes the row and never calls \`removeVolumeBackupJob\`, so the job stays registered until Dokploy restarts, and each tick fails at \`findVolumeBackupById\` before it writes a row or touches the volume.`,
  });
  note(
    SECTION,
    "Deleting the service",
    "From source: `compose.delete` and `application.delete` delete their volume backup rows by cascade and cancel no job; the jobs, like those of a deleted row, fail at their next tick.",
  );
};

// ---------------------------------------------------------------------------
// Part: removing a destination that backups use.

const cascadePart = async (environmentId: string): Promise<void> => {
  const minio = await startMinio(environmentId);
  const destination = await createDestination(destinationInput(minio));
  const pg = await createDb("postgres", environmentId, "pg-cascade");
  const compose = await createCompose(
    environmentId,
    "cascade-box",
    [
      "services:",
      "  box:",
      `    image: ${BOX}`,
      `    command: ["sh", "-c", "echo alchemy-test > /vol/${VOLUME_FILE}; trap 'exit 0' TERM; sleep 86400 & wait"]`,
      "    volumes:",
      "      - data:/vol",
      "volumes:",
      "  data: {}",
      "",
    ].join("\n"),
  );
  const composeStatus = await deployCompose(compose.composeId);
  if (composeStatus !== "done") throw new Error(`the Compose deploy ended ${composeStatus}.`);
  const backupPrefix = `${PREFIX}cascade-${suffix()}`;
  const backup = await createBackup(pg, {
    destinationId: destination.id,
    prefix: backupPrefix,
    schedule: EVERY_MINUTE,
    enabled: true,
  });
  const vbPrefix = `${PREFIX}cascade-vb-${suffix()}`;
  const vbCreated = ok(
    await call("POST", "volumeBackups.create", {
      name: `${PREFIX}vb-cascade`,
      prefix: vbPrefix,
      cronExpression: EVERY_MINUTE,
      destinationId: destination.id,
      enabled: true,
      composeId: compose.composeId,
      serviceType: "compose",
      serviceName: "box",
      volumeName: `${compose.appName}_data`,
    }),
  );
  const vbId = stringField(vbCreated.body, "volumeBackupId");
  trackedVolumeBackups.add(vbId);
  const backupFolder = `${pg.appName}/${backupPrefix}/`;
  const vbFolder = `${compose.appName}_box/${vbPrefix}/`;
  const ran = await pollUntil({
    read: async () => ({
      backup: (await runRows(backup.id, "backup")).rows,
      volume: (await runRows(vbId, "volumeBackup")).rows,
    }),
    done: (value) =>
      value.backup.some((row) => FINAL.has(String(field(row, "status")))) &&
      value.volume.some((row) => FINAL.has(String(field(row, "status")))),
    since: Date.now(),
    timeoutMs: 130_000,
    intervalMs: 2_000,
  });
  const backupRunsFixture = fixture(
    (await runRows(backup.id, "backup")).exchange,
    RUN_KEEP,
    "backup-before-remove",
  );
  const vbRunsFixture = fixture(
    (await runRows(vbId, "volumeBackup")).exchange,
    RUN_KEEP,
    "volume-backup-before-remove",
  );
  const keysBefore = new Set(
    [...(await listObjects(minio, backupFolder)), ...(await listObjects(minio, vbFolder))].map(
      (item) => item.key,
    ),
  );
  const taskBefore = await dokployTask();
  const removed = await call("POST", "destination.remove", { destinationId: destination.id });
  const removedFixture = fixture(removed, DESTINATION_KEEP, "referenced");
  if (removed.status === 200) trackedDestinations.delete(destination.id);
  const backupAfter = await call("GET", "backup.one", { backupId: backup.id });
  const backupAfterFixture = fixture(backupAfter, ERROR_KEEP, "after-destination-remove");
  const vbAfter = await call("GET", "volumeBackups.one", { volumeBackupId: vbId });
  const vbAfterFixture = fixture(vbAfter, ERROR_KEEP, "after-destination-remove");
  const pgAfter = ok(await call("GET", "postgres.one", { postgresId: pg.id }));
  const vbListAfter = ok(
    await call("GET", "volumeBackups.list", { id: compose.composeId, volumeBackupType: "compose" }),
  );
  if (backupAfter.status !== 200) trackedBackups.delete(backup.id);
  if (vbAfter.status !== 200) trackedVolumeBackups.delete(vbId);
  await sleep(75_000);
  const after = [
    ...(await listObjects(minio, backupFolder)),
    ...(await listObjects(minio, vbFolder)),
  ];
  const afterFixture = s3Fixture("", after, "after-destination-remove");
  const fresh = after.filter((item) => !keysBefore.has(item.key));
  const taskAfter = await dokployTask();
  const version = await call("GET", "settings.getDokployVersion");
  rows.push({
    id: "Q4",
    claim:
      "`destination.remove` refuses while a backup or a volume backup references the destination.",
    verdict: removed.status === 200 ? "refuted" : "confirmed",
    evidence: `An enabled backup and an enabled volume backup, both on ${code(EVERY_MINUTE)}, had each run once (${seconds(ran.ms)} after they were created; ${fx(backupRunsFixture)}, ${fx(vbRunsFixture)}). \`destination.remove\` answered ${answer(removed)}, the deleted row, secret key included: ${yesNo(holds(removed.body, minio.secret))} (${fx(removedFixture)}). Then \`backup.one\` answered ${answer(backupAfter)} (${fx(backupAfterFixture)}), \`volumeBackups.one\` ${answer(vbAfter)} (${fx(vbAfterFixture)}); \`postgres.one\` lists ${asArray(field(pgAfter.body, "backups")).length} backup(s) and \`volumeBackups.list\` ${asArray(vbListAfter.body).length} row(s): both rows went by cascade, and their run rows with them. In the 75 s after, a minute boundary included, ${fresh.length} new object(s) appeared in either folder (${fx(afterFixture)}). Dokploy's task was ${code(taskBefore.name)} (${code(taskBefore.status)}) before and ${code(taskAfter.name)} (${code(taskAfter.status)}) after, and \`settings.getDokployVersion\` answered ${answer(version)}, so the failing ticks did not restart it. From source: nothing cancels either job; the database backup's job fails at each tick when it looks the destination up, and the volume backup's when it looks its own row up, both before writing anything, and node-schedule's unhandled \`error\` event is logged by Next.js's process handlers. So the jobs stay registered, inert, until Dokploy restarts.`,
  });
};

// ---------------------------------------------------------------------------
// Notes and results.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_INTRO: Record<Part, string> = {
  destination: "Destinations",
  backup: "Database backups, manual runs, update and secrets",
  schedule: "Scheduled runs",
  retention: "Retention and deleting the database",
  volume: "Volume backups",
  cascade: "Removing a destination that backups use",
};

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const order = (id: string) => Number(id.replace(/^Q/, ""));
  const allRows = notes
    .flatMap((item) => item.rows)
    .toSorted((left, right) => order(left.id) - order(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    BACKUPS_HEADING,
    "",
    `Written by \`probes/backups.ts\` (\`mise exec -- pnpm probes:backups\`, or one part at a time with \`mise exec -- node probes/backups.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}. Parts run: ${runs || "none"}. Each part deploys ${code(MINIO_IMAGE)} as a raw Compose service with made-up credentials, reached by Dokploy over \`dokploy-network\` and by the probe on the published port ${S3_PORT}, where it reads the bucket with its own signed S3 requests. It backs up ${code(PG_IMAGE)} and ${code(MYSQL_IMAGE)} databases and the named volumes of a ${code(BOX)} Compose service and a ${code(WHOAMI)} application, all named \`${PREFIX}*\`. Made-up secrets are replaced with \`canary-<redacted>\` in fixtures. Fixtures are under \`probes/fixtures/backups/<part>/\`; \`s3.list.*.json\` files are bucket listings read from MinIO directly. Times are measured from the probe's request unless marked as server time.`,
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
      .flatMap(([name, sections]) => [
        "",
        `### ${name}`,
        "",
        "| Topic | Evidence |",
        "|---|---|",
        ...sections.flatMap((section) =>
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

const RUNNERS: Record<Part, (environmentId: string) => Promise<void>> = {
  destination: destinationPart,
  backup: backupPart,
  schedule: schedulePart,
  retention: retentionPart,
  volume: volumePart,
  cascade: cascadePart,
};

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  canaries.clear();
  plainAnswers.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (swept.projects + swept.destinations > 0) {
    console.log(
      `backup probes: removed ${swept.projects} project(s) and ${swept.destinations} destination(s) left by an earlier run.`,
    );
  }
  await removeVolumes(30_000);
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
  if (answered !== "")
    note("Secrets in answers", `Made-up secrets seen in answers (\`${part}\`)`, answered);
  const cleanup = `\`project.all\` returned ${left.projects} project(s), \`tag.all\` ${left.tags} tag(s) and \`destination.all\` ${left.destinations} destination(s) (\`${part}/project.all.after-cleanup.json\`, \`${part}/tag.all.after-cleanup.json\`, \`${part}/destination.all.after-cleanup.json\`). The final sweep removed ${final.backups} backup(s), ${final.volumeBackups} volume backup(s), ${final.services} service(s), ${final.destinations} destination(s) and ${final.projects} project(s). Volumes named \`${PREFIX}*\` left: ${list(left.volumes.map(code))}; port ${S3_PORT} still answers: ${yesNo(left.published)}.`;
  const dirty =
    left.projects + left.destinations + left.volumes.length + (left.published ? 1 : 0) > 0;
  console.log(`backup probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`backup probes: ${part} failed: ${printable(errorText(failure))}`);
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
    cleanup,
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const row of rows) console.log(`backup probes: ${row.id} ${row.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `backup probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  const text = joinResults({ ...readResults(), backups: resultText() });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `backup probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
