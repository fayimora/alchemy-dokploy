/**
 * Probe deploys from an uploaded archive (`application.dropDeployment`) and
 * how an uploaded application reaches a database over Dokploy's network.
 * Writes fixtures under `probes/fixtures/runtime/<part>/` and the runtime
 * part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:runtime`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Each part runs on its own: pass part names (`request`,
 * `dockerfile`, `nixpacks`) to run only those. A part saves its findings
 * in `notes.json` beside its fixtures, and every run rebuilds this script's
 * part of `RESULTS.md` from the notes of all parts.
 *
 * Every build runs on the Dokploy server. The archives hold a static page or
 * a few-line Node server on an official image pinned by digest, deployed into
 * applications named `alchemy-test-runtime-*` and reached only through
 * Traefik with made-up `.invalid` hosts and `https` off. Env values and
 * database passwords are made-up canaries.
 *
 * The probe client sends only reads and an allowlist of writes, and each
 * write names a project, application, database, volume or image this script
 * made. Ids go into a ledger outside the repository as soon as they exist, so
 * a later run removes what a crashed run left, by id.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import * as Dokploy from "@distilled.cloud/dokploy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { parse } from "yaml";
import { assertTestTarget } from "../test/guard.ts";
import {
  ERROR_KEEP,
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  RESULTS_PATH,
  RUNTIME_HEADING,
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

type Basis = "live" | "source" | "live and source";

interface Row {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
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
  readonly cleanup: string;
}

const PARTS = ["request", "dockerfile", "nixpacks"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this. */
const PREFIX = "alchemy-test-runtime-";
const DIR = join(FIXTURES_DIR, "runtime");
const TRAEFIK_HOST = "127.0.0.1";
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** Ids this script made and has not removed yet, outside the repository. */
const LEDGER_PATH = join(tmpdir(), "alchemy-dokploy-runtime-ledger.json");
const MISSING_ID = `${PREFIX}missing-id`;
/** Official Node image, pinned by digest. */
const NODE_IMAGE =
  "node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c";
/** The smallest official Postgres image the suite already uses. */
const PG_IMAGE = "postgres:17.5-alpine";
const PG_PORT = 5432;
const APP_PORT = 3000;
const TERMINAL = new Set(["done", "error", "cancelled"]);
const POLL_MS = 500;
const LONG = { timeoutMs: 180_000 } as const;
/** Dokploy's default limit for a multipart body on `/api` (`OPENAPI_MAX_UPLOAD_SIZE`). */
const UPLOAD_LIMIT = 1024 * 1024 * 1024;

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const apiKey = process.env.DOKPLOY_API_KEY ?? "";
const client = makeClient(record.origin, apiKey);

// ---------------------------------------------------------------------------
// The ledger and the guarded client.

interface Ledger {
  projects: Array<string>;
  applications: Array<string>;
  postgres: Array<string>;
  /** Docker volumes, by name: `<postgres appName>-data`. */
  volumes: Array<string>;
  /**
   * Built images: `<application appName>:latest`, and the id of each build,
   * which a later build of the same application leaves untagged.
   */
  images: Array<string>;
}
type Kind = keyof Ledger;

const ledger: Ledger = existsSync(LEDGER_PATH)
  ? (JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as Ledger)
  : { projects: [], applications: [], postgres: [], volumes: [], images: [] };
const saveLedger = (): void =>
  writeFileSync(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600 });
const remember = (kind: Kind, id: string): void => {
  if (!ledger[kind].includes(id)) {
    ledger[kind].push(id);
    saveLedger();
  }
};
const forget = (kind: Kind, id: string): void => {
  ledger[kind] = ledger[kind].filter((item) => item !== id);
  saveLedger();
};
const owns = (kind: Kind, value: unknown): boolean => ledger[kind].includes(String(value));
/** Environments of projects this run made; only those may receive new services. */
const ownedEnvironments = new Set<string>();

/** The only writes this script sends. */
const WRITES = new Set([
  "project.create",
  "project.remove",
  "application.create",
  "application.delete",
  "application.saveEnvironment",
  "application.saveBuildType",
  "application.deploy",
  "application.redeploy",
  "application.cleanQueues",
  "application.dropDeployment",
  "domain.create",
  "postgres.create",
  "postgres.deploy",
  "postgres.remove",
  "dockerVolume.removeVolume",
  "dockerImage.removeImage",
]);

/** Why a write must not be sent, or undefined when it may. */
const refusal = (operation: string, input: Record<string, unknown>): string | undefined => {
  if (!WRITES.has(operation)) return "it is not on this script's list of writes";
  const named = (value: unknown) => String(value).startsWith(PREFIX);
  switch (operation) {
    case "project.create":
      return named(input.name) ? undefined : "the name lacks the prefix";
    case "project.remove":
      return owns("projects", input.projectId) ? undefined : "the project was not made here";
    case "application.create":
    case "postgres.create":
      if (!named(input.name)) return "the name lacks the prefix";
      return ownedEnvironments.has(String(input.environmentId))
        ? undefined
        : "the environment is not in a project this run made";
    case "postgres.deploy":
    case "postgres.remove":
      return owns("postgres", input.postgresId) ? undefined : "the database was not made here";
    case "dockerVolume.removeVolume":
      return owns("volumes", input.volumeName) ? undefined : "the volume was not made here";
    case "dockerImage.removeImage":
      return owns("images", `${String(input.repository)}:${String(input.tag)}`) ||
        (input.repository === "<none>" && owns("images", input.id))
        ? undefined
        : "the image was not built here";
    case "domain.create":
      if (!/^[a-z0-9-]+\.invalid$/.test(String(input.host)) || input.https !== false) {
        return "the domain is not a made-up .invalid host with https off";
      }
      return owns("applications", input.applicationId) ? undefined : "the application is not ours";
    case "application.dropDeployment":
      return owns("applications", input.applicationId) || input.applicationId === MISSING_ID
        ? undefined
        : "the application is not ours";
    default:
      return owns("applications", input.applicationId) ? undefined : "the application is not ours";
  }
};

const guard = (operation: string, input: Record<string, unknown>): void => {
  const reason = refusal(operation, input);
  if (reason !== undefined) throw new Error(`refusing to send ${operation}: ${reason}.`);
};

const call = (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  options: { readonly timeoutMs?: number } = {},
): Promise<Exchange> => {
  if (method === "POST") guard(operation, input);
  return client.call(method, operation, input, options);
};

/** POST a multipart form to `application.dropDeployment`; `target` is the id the guard checks. */
const upload = (
  form: FormData,
  described: Record<string, unknown>,
  target: string,
): Promise<Exchange> => {
  guard("application.dropDeployment", { applicationId: target });
  return client.upload("application.dropDeployment", form, described);
};

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${printable(firstLine(message))}` : ""}.`,
    );
  }
  return exchange;
};

// ---------------------------------------------------------------------------
// Fixtures, notes and text.

let currentPart: Part = "request";
const partDir = (): string => join(DIR, currentPart);
const fxName = (name: string): string => `\`${currentPart}/${name}\``;
/** Write a fixture under the current part and name it in backticks for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string =>
  fxName(writeFixture(exchange, keep, variant, partDir()));
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
/** Write a fixture this script builds itself, such as an HTTP answer through Traefik. */
const ownFixture = (name: string, value: unknown): string => {
  writeSafe(join(partDir(), `${name}.json`), `${JSON.stringify(value, null, 2)}\n`);
  return fxName(`${name}.json`);
};

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
const row = (id: string, question: string, answer: string, basis: Basis, evidence: string) => {
  rows.push({ id, question, answer, basis, evidence });
};
const note = (section: string, topic: string, evidence: string): void => {
  const items = sections.get(section) ?? [];
  items.push({ topic, evidence });
  sections.set(section, items);
};

/** A Markdown code span; one holding a backtick is fenced with two. */
const code = (value: unknown): string => {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" && value !== "" ? value : JSON.stringify(value);
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
};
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
    return `${exchange.status} with ${Array.isArray(exchange.body) ? "an array" : "an object"}`;
  }
  return `${exchange.status} with ${code(exchange.body)}`;
};
const list = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "none" : items.join(", ");
const yesNo = (value: boolean): string => (value ? "yes" : "no");
/** Error bodies of multipart validation carry `issues`, never the values sent. */
const UPLOAD_ERROR_KEEP = [
  ...ERROR_KEEP,
  "$.issues[].code",
  "$.issues[].path",
  "$.issues[].message",
] as const;
const VALUE_KEEP = ["$"] as const;
const issuePaths = (exchange: Exchange): string =>
  list(
    asArray(field(exchange.body, "issues")).map((issue) =>
      code(asArray(field(issue, "path")).join(".")),
    ),
  );

// ---------------------------------------------------------------------------
// Archives.

interface ArchiveFile {
  readonly name: string;
  /** Left out for a directory entry, whose name ends in `/`. */
  readonly content?: string;
}

/** A ZIP archive with stored (uncompressed) entries. */
const makeZip = (files: ReadonlyArray<ArchiveFile>): Uint8Array<ArrayBuffer> => {
  const chunks: Array<Buffer> = [];
  const central: Array<Buffer> = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.content ?? "", "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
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

const describeArchive = (files: ReadonlyArray<ArchiveFile>, zip: Uint8Array): string =>
  `<ZIP of ${files.map((file) => file.name).join(", ")}; ${zip.byteLength} bytes>`;

const zipForm = (applicationId: string | undefined, zip: Uint8Array | undefined): FormData => {
  const form = new FormData();
  if (applicationId !== undefined) form.append("applicationId", applicationId);
  if (zip !== undefined) {
    form.append(
      "zip",
      new Blob([zip as Uint8Array<ArrayBuffer>], { type: "application/zip" }),
      "code.zip",
    );
  }
  return form;
};

const sitePage = (marker: string): string =>
  `<!doctype html><html><head><title>${marker}</title></head><body>${marker}</body></html>\n`;

/** Env names the test server reports on; their values are canaries. */
const ENV_NAME = "ALCHEMY_TEST_CANARY";
const BUILD_ARG_NAME = "ALCHEMY_TEST_BUILD_ARG";

/** Runs at build time and records whether the canaries were set, never their values. */
const BUILD_JS = `const fs = require("node:fs");
const presence = (name) => (process.env[name] ? "present" : "absent");
fs.writeFileSync(
  "/app/built.json",
  JSON.stringify({ env: presence("${ENV_NAME}"), buildArg: presence("${BUILD_ARG_NAME}") }),
);
console.log("alchemy-test build step ran");
`;

/**
 * Answers every request with a fixed body, whether the canaries are set
 * (never their values), what the build step saw, which files the image holds
 * and the outcome of a TCP connect to each configured database host.
 */
const SERVER_JS = `const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const read = (path) => {
  try {
    return fs.readFileSync(path, "utf8").trim();
  } catch {
    return "absent";
  }
};
const built = (() => {
  try {
    return JSON.parse(read("/app/built.json"));
  } catch {
    return {};
  }
})();
const exists = (path) => (fs.existsSync(path) ? "present" : "absent");
const dotenvLines = () => {
  try {
    return fs
      .readFileSync("/app/.env", "utf8")
      .split("\\n")
      .filter((line) => line !== "");
  } catch {
    return null;
  }
};
const dotenvNames = () => {
  const lines = dotenvLines();
  return lines === null ? null : lines.map((line) => line.split("=")[0]);
};
const dotenvHoldsValue = () => {
  const lines = dotenvLines();
  const value = process.env.${ENV_NAME};
  if (lines === null || !value) return "unknown";
  return lines.includes("${ENV_NAME}=" + value) ? "yes" : "no";
};
const connect = (host, port) =>
  new Promise((resolve) => {
    if (!host) return resolve("not configured");
    const socket = net.connect({ host, port: Number(port) });
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(3000, () => done("ETIMEDOUT"));
    socket.on("connect", () => done("connected"));
    socket.on("error", (error) => done(error.code || "error"));
  });
http
  .createServer(async (_request, response) => {
    const body = {
      body: "alchemy-test-runtime-ok",
      marker: read("/app/marker.txt"),
      onlyFirst: exists("/app/only-first.txt"),
      envAtRuntime: process.env.${ENV_NAME} ? "present" : "absent",
      buildArgAtRuntime: process.env.${BUILD_ARG_NAME} ? "present" : "absent",
      envAtBuild: built.env ?? "unknown",
      buildArgAtBuild: built.buildArg ?? "unknown",
      dotenvNames: dotenvNames(),
      dotenvHoldsRuntimeValue: dotenvHoldsValue(),
      postgres: await connect(process.env.ALCHEMY_TEST_PG_HOST, process.env.ALCHEMY_TEST_PG_PORT),
      otherProjectPostgres: await connect(process.env.ALCHEMY_TEST_OTHER_PG_HOST, process.env.ALCHEMY_TEST_PG_PORT),
      unknownHost: await connect("alchemy-test-runtime-no-such-host", ${PG_PORT}),
    };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  })
  .listen(${APP_PORT}, "0.0.0.0");
`;

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: "alchemy-test-runtime",
    version: "1.0.0",
    private: true,
    scripts: { build: "node build.js", start: "node server.js" },
  },
  null,
  2,
)}\n`;

const DOCKERFILE = [
  `FROM ${NODE_IMAGE}`,
  `ARG ${ENV_NAME}`,
  `ARG ${BUILD_ARG_NAME}`,
  "WORKDIR /app",
  "COPY . .",
  "RUN node build.js",
  `EXPOSE ${APP_PORT}`,
  'CMD ["node", "server.js"]',
  "",
].join("\n");

const nodeArchive = (
  marker: string,
  options: { readonly dockerfile: boolean; readonly onlyFirst: boolean },
): ReadonlyArray<ArchiveFile> => [
  ...(options.dockerfile ? [{ name: "Dockerfile", content: DOCKERFILE }] : []),
  { name: "package.json", content: PACKAGE_JSON },
  { name: "build.js", content: BUILD_JS },
  { name: "server.js", content: SERVER_JS },
  { name: "marker.txt", content: `${marker}\n` },
  ...(options.onlyFirst ? [{ name: "only-first.txt", content: "first upload only\n" }] : []),
];

// ---------------------------------------------------------------------------
// HTTP through Traefik, and raw requests to the panel.

interface HttpAnswer {
  readonly status: number;
  readonly body: string;
}

/** GET / through Traefik with a `Host` header; `fetch` does not let a caller set `Host`. */
const traefikGet = (host: string): Promise<HttpAnswer> =>
  new Promise((resolve) => {
    const req = request(
      {
        host: TRAEFIK_HOST,
        port: TRAEFIK_PORT,
        path: "/",
        headers: { host },
        agent: false,
        timeout: 10_000,
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: -1, body: "" }));
    req.end();
  });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

/** Poll Traefik until `done` holds; the time, the last answer and every distinct status. */
const waitForHttp = async (
  host: string,
  done: (item: HttpAnswer) => boolean,
  since: number,
  timeoutMs = 90_000,
): Promise<{ ms: number | undefined; last: HttpAnswer; seen: ReadonlyArray<string> }> => {
  const seen: Array<string> = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const item = await traefikGet(host);
    const text = String(item.status);
    if (seen.at(-1) !== text) seen.push(text);
    if (done(item)) return { ms: Date.now() - since, last: item, seen };
    if (Date.now() > deadline) return { ms: undefined, last: item, seen };
    await sleep(POLL_MS);
  }
};

const servesMarker =
  (marker: string) =>
  (item: HttpAnswer): boolean =>
    item.status === 200 && field(parseJson(item.body), "marker") === marker;

/**
 * POST to `/api/application.dropDeployment` with only the given headers and
 * no body, and report the status and message, or that nothing answered in
 * five seconds. Used for the size checks Dokploy makes before it reads a body.
 */
const rawPost = (
  headers: Record<string, string>,
): Promise<{ status: number; message: unknown }> => {
  guard("application.dropDeployment", { applicationId: MISSING_ID });
  const target = new URL("/api/application.dropDeployment", record.origin);
  return new Promise((resolve) => {
    const req = request(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: { accept: "application/json", "x-api-key": apiKey, ...headers },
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
          resolve({
            status: response.statusCode ?? 0,
            message: field(parseJson(body), "message"),
          });
          req.destroy();
        });
      },
    );
    req.on("timeout", () => {
      resolve({ status: -1, message: "no answer in 5 s" });
      req.destroy();
    });
    req.on("error", () => resolve({ status: -1, message: "the connection failed" }));
    req.flushHeaders();
  });
};

// ---------------------------------------------------------------------------
// The published SDK, with every request it sends counted.

interface SdkResult {
  readonly succeeded: boolean;
  readonly value: unknown;
  readonly error: string | undefined;
  readonly tag: string | undefined;
  /** HTTP requests the SDK sent for one call, retries included. */
  readonly requests: number;
}

const sdkDrop = async (applicationId: string, zip: Uint8Array): Promise<SdkResult> => {
  guard("application.dropDeployment", { applicationId });
  let requests = 0;
  const counting: typeof globalThis.fetch = (input, init) => {
    requests++;
    return globalThis.fetch(input, init);
  };
  const live = Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
    Dokploy.CredentialsFromEnv,
    Dokploy.DokployProtocol,
  );
  const exit = await Effect.runPromiseExit(
    Dokploy.application
      .dropApplicationDeployment({ applicationId, zip })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, counting), Effect.provide(live)),
  );
  if (Exit.isSuccess(exit)) {
    return { succeeded: true, value: exit.value, error: undefined, tag: undefined, requests };
  }
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail");
  const error = failure?._tag === "Fail" ? failure.error : undefined;
  const message = field(error, "message");
  return {
    succeeded: false,
    value: undefined,
    error: printable(
      firstLine(typeof message === "string" ? message : "a failure with no message"),
    ),
    tag: typeof field(error, "_tag") === "string" ? String(field(error, "_tag")) : undefined,
    requests,
  };
};

const sdkText = (result: SdkResult): string =>
  result.succeeded
    ? `succeeded with ${code(result.value)} after ${result.requests} HTTP request(s)`
    : `failed with ${code(result.tag)} ${code(result.error)} after ${result.requests} HTTP request(s)`;

// ---------------------------------------------------------------------------
// Deployment rows, the queue and logs.

const DEPLOYMENT_KEEP = [
  "$[].title",
  "$[].description",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].errorMessage",
] as const;

const QUEUE_KEEP = [
  "$[].state",
  "$[].data.titleLog",
  "$[].data.descriptionLog",
  "$[].data.type",
  "$[].data.applicationType",
] as const;

const APP_KEEP = [
  "$.sourceType",
  "$.buildType",
  "$.applicationStatus",
  "$.dropBuildPath",
  "$.createEnvFile",
] as const;

interface DeploymentRow {
  readonly deploymentId: string;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly errorMessage: unknown;
  readonly startedAt: unknown;
  readonly finishedAt: unknown;
}

const toRow = (value: unknown): DeploymentRow | undefined => {
  const deploymentId = field(value, "deploymentId");
  if (typeof deploymentId !== "string") return undefined;
  return {
    deploymentId,
    title: String(field(value, "title")),
    description: String(field(value, "description")),
    status: String(field(value, "status")),
    errorMessage: field(value, "errorMessage"),
    startedAt: field(value, "startedAt"),
    finishedAt: field(value, "finishedAt"),
  };
};

const listRows = async (
  applicationId: string,
): Promise<{ exchange: Exchange; rows: ReadonlyArray<DeploymentRow> }> => {
  const exchange = ok(await call("GET", "deployment.all", { applicationId }));
  return {
    exchange,
    rows: asArray(exchange.body)
      .map(toRow)
      .filter((item) => item !== undefined),
  };
};

const rowIds = async (applicationId: string): Promise<Set<string>> =>
  new Set((await listRows(applicationId)).rows.map((item) => item.deploymentId));

interface RowWatch {
  readonly row: DeploymentRow;
  readonly statuses: ReadonlyArray<string>;
  readonly titles: ReadonlyArray<string>;
  /** Rows not in the baseline, when the row was first seen. */
  readonly unseen: number;
  readonly firstSeen: number;
  readonly finished: number;
  readonly fixtures: ReadonlyArray<string>;
}

/** Poll until a row not in `known` is listed and final. */
const watchRow = async (input: {
  readonly applicationId: string;
  readonly known: ReadonlySet<string>;
  readonly since: number;
  readonly label: string;
  readonly timeoutMs?: number;
}): Promise<RowWatch> => {
  const statuses: Array<string> = [];
  const titles: Array<string> = [];
  const fixtures: Array<string> = [];
  let firstSeen: number | undefined;
  let unseen = 0;
  const deadline = Date.now() + (input.timeoutMs ?? 300_000);
  for (;;) {
    const listed = await listRows(input.applicationId);
    const ms = Date.now() - input.since;
    const fresh = listed.rows.filter((item) => !input.known.has(item.deploymentId));
    const found = fresh.at(-1);
    if (found !== undefined) {
      if (firstSeen === undefined) {
        firstSeen = ms;
        unseen = fresh.length;
        fixtures.push(fx(listed.exchange, DEPLOYMENT_KEEP, `${input.label}-first-sighting`));
      }
      if (statuses.at(-1) !== found.status) statuses.push(found.status);
      if (titles.at(-1) !== found.title) titles.push(found.title);
      if (TERMINAL.has(found.status)) {
        fixtures.push(fx(listed.exchange, DEPLOYMENT_KEEP, `${input.label}-finished`));
        return { row: found, statuses, titles, unseen, firstSeen, finished: ms, fixtures };
      }
    }
    if (Date.now() > deadline) throw new Error(`the ${input.label} row did not finish in time.`);
    await sleep(POLL_MS);
  }
};

const watchText = (watch: RowWatch): string =>
  `one new row (${watch.unseen} unseen at first sight) after ${seconds(watch.firstSeen)}, title ${watch.titles.map(code).join(" then ")}, status ${watch.statuses.map(code).join(" then ")}, final after ${seconds(watch.finished)}${watch.row.errorMessage === null ? "" : `, \`errorMessage\` ${code(printable(firstLine(watch.row.errorMessage)))}`} (${watch.fixtures.join(", ")})`;

/** The queue right after a request, for this application only. */
const queueFor = async (applicationId: string, label: string) => {
  const queue = ok(await call("GET", "deployment.queueList"));
  const jobs = asArray(queue.body).filter(
    (job) => field(job, "data", "applicationId") === applicationId,
  );
  return {
    fixture: fx(withBody(queue, jobs), QUEUE_KEEP, label),
    text:
      jobs
        .map(
          (job) =>
            `${code(field(job, "data", "titleLog"))} (${String(field(job, "data", "type"))}, ${String(field(job, "state"))})`,
        )
        .join(", ") || "no job",
  };
};

const ESCAPE = String.fromCharCode(27);
/** What is left of a terminal colour code once its escape character is gone. */
const COLOUR = /\[[0-9;]*m/g;
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const LOG_LINE =
  /Building|build completed|build failed|❌|✅|alchemy-test build step|ARG |Nixpacks|nixpacks build/i;

/**
 * Read a deployment's log and summarise it: the line count, whether each
 * canary appears (as a yes or no, never the text) and the lines that show
 * which build ran, without lines holding an address or a canary.
 */
const logSummary = async (
  deploymentId: string,
  canaries: Record<string, string>,
  label: string,
): Promise<{ text: string; found: Record<string, boolean>; lines: ReadonlyArray<string> }> => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const log = typeof exchange.body === "string" ? exchange.body : "";
  const all = log
    .replaceAll(ESCAPE, "")
    .split("\n")
    .map((line) => line.replace(COLOUR, "").trim())
    .filter((line) => line !== "");
  const found = Object.fromEntries(
    Object.entries(canaries).map(([name, value]) => [name, log.includes(value)]),
  );
  const lines = all
    .filter((line) => LOG_LINE.test(line) && !IPV4.test(line) && !line.includes("canary-"))
    .map((line) => (line.length > 160 ? `${line.slice(0, 160)}…` : line))
    .slice(0, 12);
  const fixture = fx(
    withBody(exchange, { lines: all.length, canaryFound: found, shown: lines }),
    VALUE_KEEP,
    label,
  );
  const foundText = Object.entries(found)
    .map(([name, hit]) => `${name} ${hit ? "found" : "not found"}`)
    .join(", ");
  return {
    text: `${all.length} log line(s); canaries: ${foundText || "none searched"} (${fixture})`,
    found,
    lines,
  };
};

// ---------------------------------------------------------------------------
// Set-up.

interface App {
  readonly applicationId: string;
  readonly appName: string;
}

const createProject = async (
  label: string,
): Promise<{ projectId: string; environmentId: string }> => {
  const created = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${label}-${suffix()}`,
      description: "runtime probe",
    }),
  );
  const projectId = stringField(created.body, "project", "projectId");
  remember("projects", projectId);
  const environmentId = stringField(created.body, "environment", "environmentId");
  ownedEnvironments.add(environmentId);
  return { projectId, environmentId };
};

const createApp = async (
  environmentId: string,
  label: string,
): Promise<App & { exchange: Exchange }> => {
  const name = `${PREFIX}${label}`;
  const exchange = ok(
    await call("POST", "application.create", {
      name,
      appName: name,
      environmentId,
      description: "runtime probe",
    }),
  );
  const applicationId = stringField(exchange.body, "applicationId");
  remember("applications", applicationId);
  const appName = stringField(exchange.body, "appName");
  remember("images", `${appName}:latest`);
  return { applicationId, appName, exchange };
};

const saveBuildType = (applicationId: string, buildType: string) =>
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
  });

const saveEnvironment = (applicationId: string, env: string, buildArgs: string) =>
  call("POST", "application.saveEnvironment", {
    applicationId,
    env,
    buildArgs,
    buildSecrets: "",
    createEnvFile: true,
  });

/** Add a made-up `.invalid` host routed to `port` with `https` off. */
const addDomain = async (applicationId: string, port: number): Promise<string> => {
  const host = `${PREFIX}${suffix()}.invalid`;
  ok(
    await call("POST", "domain.create", {
      host,
      applicationId,
      port,
      path: "/",
      https: false,
      certificateType: "none",
      domainType: "application",
    }),
  );
  return host;
};

const createPostgres = async (environmentId: string, label: string) => {
  const exchange = ok(
    await call("POST", "postgres.create", {
      name: `${PREFIX}${label}`,
      appName: `${PREFIX}${label}`,
      environmentId,
      databaseName: "alchemy_test",
      databaseUser: "alchemy_test",
      databasePassword: makeCanary(),
      dockerImage: PG_IMAGE,
      description: "runtime probe",
    }),
  );
  const postgresId = stringField(exchange.body, "postgresId");
  remember("postgres", postgresId);
  const appName = stringField(exchange.body, "appName");
  remember("volumes", `${appName}-data`);
  return { postgresId, appName, exchange };
};

const PG_KEEP = ["$.appName", "$.dockerImage", "$.externalPort", "$.applicationStatus"] as const;

const imageName = (item: unknown): string =>
  `${String(field(item, "Repository"))}:${String(field(item, "Tag"))}`;

/** Keep the id of the image a build just tagged, so clean-up finds it once untagged. */
const rememberBuild = async (appName: string): Promise<void> => {
  const images = asArray(ok(await call("GET", "dockerImage.getImages")).body);
  const id = field(
    images.find((item) => imageName(item) === `${appName}:latest`),
    "ID",
  );
  if (typeof id === "string" && id !== "") remember("images", id);
};

/** Send one deploy or redeploy with a unique title and follow its row. */
const sendDeploy = async (
  app: App,
  operation: "application.deploy" | "application.redeploy",
  label: string,
  timeoutMs?: number,
) => {
  const title = `${PREFIX}${label}-${suffix()}`;
  const known = await rowIds(app.applicationId);
  const sent = Date.now();
  const exchange = ok(
    await call("POST", operation, { applicationId: app.applicationId, title, description: "" }),
  );
  const queue = await queueFor(app.applicationId, `after-${label}`);
  const watch = await watchRow({
    applicationId: app.applicationId,
    known,
    since: sent,
    label,
    timeoutMs,
  });
  await rememberBuild(app.appName);
  return { title, sent, exchange, queue, watch, titleKept: watch.row.title === title };
};

/** Upload an archive through a hand-built multipart request and follow the deploy it queues. */
const sendUpload = async (
  app: App,
  files: ReadonlyArray<ArchiveFile>,
  label: string,
  timeoutMs?: number,
) => {
  const zip = makeZip(files);
  const known = await rowIds(app.applicationId);
  const sent = Date.now();
  const exchange = await upload(
    zipForm(app.applicationId, zip),
    { applicationId: app.applicationId, zip: describeArchive(files, zip) },
    app.applicationId,
  );
  const fixture = fx(exchange, [...ERROR_KEEP, "$"], label);
  ok(exchange);
  const queue = await queueFor(app.applicationId, `after-${label}`);
  const watch = await watchRow({
    applicationId: app.applicationId,
    known,
    since: sent,
    label,
    timeoutMs,
  });
  await rememberBuild(app.appName);
  return { sent, exchange, fixture, queue, watch };
};

// ---------------------------------------------------------------------------
// Clean-up.

/** Wait until no deployment of the application runs, after dropping its queued jobs. */
const drain = async (applicationId: string): Promise<void> => {
  await call("POST", "application.cleanQueues", { applicationId });
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const listed = await call("GET", "deployment.all", { applicationId });
    if (!asArray(listed.body).some((item) => field(item, "status") === "running")) return;
    await sleep(1_000);
  }
};

const gone = (exchange: Exchange): boolean => exchange.status === 200 || exchange.status === 404;

/** Remove everything in the ledger: applications, databases, volumes, images, then projects. */
const sweep = async (): Promise<Record<string, number>> => {
  const removed: Record<string, number> = {};
  const count = (what: string) => {
    removed[what] = (removed[what] ?? 0) + 1;
  };
  for (const applicationId of ledger.applications) {
    const one = await call("GET", "application.one", { applicationId });
    if (one.status === 200) {
      if (!String(field(one.body, "name")).startsWith(PREFIX)) {
        throw new Error("a ledger application lost the prefix; refusing to remove it.");
      }
      await drain(applicationId);
    }
    const deleted = await call("POST", "application.delete", { applicationId }, LONG);
    if (gone(deleted)) {
      if (deleted.status === 200) count("application");
      forget("applications", applicationId);
    }
  }
  for (const postgresId of ledger.postgres) {
    const removedDb = await call("POST", "postgres.remove", { postgresId }, LONG);
    if (gone(removedDb)) {
      if (removedDb.status === 200) count("database");
      forget("postgres", postgresId);
    }
  }
  const deadline = Date.now() + 90_000;
  while (ledger.volumes.length + ledger.images.length > 0 && Date.now() < deadline) {
    const volumes = asArray(ok(await call("GET", "dockerVolume.getVolumes")).body).map((volume) =>
      String(field(volume, "Name")),
    );
    for (const volumeName of ledger.volumes) {
      if (!volumes.includes(volumeName)) {
        forget("volumes", volumeName);
        continue;
      }
      if ((await call("POST", "dockerVolume.removeVolume", { volumeName })).status === 200) {
        count("volume");
      }
    }
    const images = asArray(ok(await call("GET", "dockerImage.getImages")).body);
    for (const entry of ledger.images) {
      const byName = images.find((item) => imageName(item) === entry);
      const byId = images.filter((item) => field(item, "ID") === entry);
      const image = byName ?? byId.find((item) => field(item, "Repository") === "<none>");
      if (image === undefined) {
        // A build id still tagged under another name is not this script's to remove.
        if (byId.every((item) => !owns("images", imageName(item)))) {
          forget("images", entry);
        }
        continue;
      }
      const result = await call("POST", "dockerImage.removeImage", {
        repository: field(image, "Repository"),
        tag: field(image, "Tag"),
        id: field(image, "ID"),
      });
      if (result.status === 200) count("image");
    }
    if (ledger.volumes.length + ledger.images.length > 0) await sleep(3_000);
  }
  for (const projectId of ledger.projects) {
    const result = await call("POST", "project.remove", { projectId });
    if (gone(result)) {
      if (result.status === 200) count("project");
      forget("projects", projectId);
    }
  }
  ownedEnvironments.clear();
  return removed;
};

const describeSwept = (swept: Record<string, number>): string =>
  Object.keys(swept).length === 0
    ? "nothing"
    : Object.entries(swept)
        .map(([what, total]) => `${total} ${what}(s)`)
        .join(", ");

/**
 * Base images a part uses, by name or by repository (ending in `:`); they
 * stay on the server and are reported, not removed.
 */
const BASE_IMAGES: Record<Part, ReadonlyArray<string>> = {
  request: ["nginx:alpine"],
  dockerfile: [NODE_IMAGE.split("@")[0] ?? NODE_IMAGE, PG_IMAGE],
  nixpacks: ["ghcr.io/railwayapp/nixpacks:"],
};

const leftovers = async () => {
  const projects = await call("GET", "project.all");
  const testProjects = asArray(projects.body).filter((item) =>
    String(field(item, "name")).startsWith("alchemy-test-"),
  );
  fx(withBody(projects, testProjects.length), VALUE_KEEP, "after-cleanup");
  const tags = await call("GET", "tag.all");
  const testTags = asArray(tags.body).filter((item) =>
    String(field(item, "name")).startsWith("alchemy-test-"),
  );
  fx(withBody(tags, testTags.length), VALUE_KEEP, "after-cleanup");
  const me = await call("GET", "user.get");
  const images = asArray((await call("GET", "dockerImage.getImages")).body);
  const base = images
    .map(imageName)
    .filter((name) =>
      BASE_IMAGES[currentPart].some((base) =>
        base.endsWith(":") ? name.startsWith(base) : name === base,
      ),
    );
  return {
    projects: testProjects.length,
    tags: testTags.length,
    userGet: me.status === 200 && field(me.body, "organizationId") === record.organizationId,
    ledger: Object.values(ledger).flat().length,
    base: [...new Set(base)].toSorted(),
  };
};

// ---------------------------------------------------------------------------
// Part: request. The request format, its errors, the size checks, the SDK,
// the static builder and what a failed upload leaves behind.

const requestPart = async (): Promise<void> => {
  const { environmentId } = await createProject("request");
  const app = await createApp(environmentId, "request");
  const { applicationId } = app;
  ok(await saveBuildType(applicationId, "static"));
  const host = await addDomain(applicationId, 80);
  const before = ok(await call("GET", "application.one", { applicationId }));
  const beforeFixture = fx(before, APP_KEEP, "before-upload");

  // Requests Dokploy refuses before it touches the application.
  const json = await call("POST", "application.dropDeployment", { applicationId });
  const jsonFixture = fx(json, UPLOAD_ERROR_KEEP, "json-body");
  const page = (marker: string): ReadonlyArray<ArchiveFile> => [
    { name: "index.html", content: sitePage(marker) },
  ];
  const probeZip = makeZip(page(`${PREFIX}unused`));
  const noZip = await upload(
    zipForm(applicationId, undefined),
    { applicationId, zip: "(left out)" },
    applicationId,
  );
  const noZipFixture = fx(noZip, UPLOAD_ERROR_KEEP, "missing-zip");
  const noId = await upload(
    zipForm(undefined, probeZip),
    { applicationId: "(left out)", zip: describeArchive(page("x"), probeZip) },
    MISSING_ID,
  );
  const noIdFixture = fx(noId, UPLOAD_ERROR_KEEP, "missing-application-id");
  const unknown = await upload(
    zipForm(MISSING_ID, probeZip),
    { applicationId: MISSING_ID, zip: describeArchive(page("x"), probeZip) },
    MISSING_ID,
  );
  const unknownFixture = fx(unknown, UPLOAD_ERROR_KEEP, "not-found");
  const chunked = await rawPost({
    "content-type": "multipart/form-data; boundary=alchemy-test",
    "transfer-encoding": "chunked",
  });
  const oversize = await rawPost({
    "content-type": "multipart/form-data; boundary=alchemy-test",
    "content-length": String(UPLOAD_LIMIT + 1),
  });
  const limitFixture = ownFixture("size-checks", {
    request: "POST /api/application.dropDeployment with x-api-key and no body sent",
    chunkedWithoutContentLength: chunked,
    contentLengthOneOverLimit: { contentLength: UPLOAD_LIMIT + 1, ...oversize },
  });
  const untouched = ok(await call("GET", "application.one", { applicationId }));
  const rowsAfterRefusals = (await rowIds(applicationId)).size;
  note(
    "Request format and errors",
    "Refused requests",
    `A JSON body: ${answer(json)} (${jsonFixture}). Multipart without \`zip\`: ${answer(noZip)}, issues at ${issuePaths(noZip)} (${noZipFixture}). Multipart without \`applicationId\`: ${answer(noId)}, issues at ${issuePaths(noId)} (${noIdFixture}). An id that names nothing, with a valid ZIP: ${answer(unknown)} (${unknownFixture}). A multipart request with no \`Content-Length\` (chunked): ${chunked.status} ${code(chunked.message)}; one whose \`Content-Length\` claims ${UPLOAD_LIMIT + 1} bytes, one over 1 GiB, with no body sent: ${oversize.status} ${code(oversize.message)} (${limitFixture}). After these the application still had \`sourceType\` ${code(field(untouched.body, "sourceType"))} (it was ${code(field(before.body, "sourceType"))}, ${beforeFixture}) and ${rowsAfterRefusals} deployment row(s).`,
  );

  // A good upload through a hand-built request.
  const marker1 = `${PREFIX}page-${suffix()}`;
  const first = await sendUpload(app, page(marker1), "upload");
  const served1 = await waitForHttp(
    host,
    (item) => item.status === 200 && item.body.includes(marker1),
    first.sent,
  );
  const afterFirst = ok(await call("GET", "application.one", { applicationId }));
  const afterFirstFixture = fx(afterFirst, APP_KEEP, "after-upload");
  const firstLog = await logSummary(first.watch.row.deploymentId, {}, "upload");

  // The same through the published SDK, with every file under one folder.
  const marker2 = `${PREFIX}bundle-${suffix()}`;
  const bundled: ReadonlyArray<ArchiveFile> = [
    { name: "bundle/" },
    { name: "bundle/index.html", content: sitePage(marker2) },
  ];
  const knownSdk = await rowIds(applicationId);
  const sdkSent = Date.now();
  const sdk = await sdkDrop(applicationId, makeZip(bundled));
  let sdkWatch: RowWatch | undefined;
  let served2: Awaited<ReturnType<typeof waitForHttp>> | undefined;
  if (sdk.succeeded) {
    sdkWatch = await watchRow({
      applicationId,
      known: knownSdk,
      since: sdkSent,
      label: "sdk-upload",
    });
    await rememberBuild(app.appName);
    served2 = await waitForHttp(
      host,
      (item) => item.status === 200 && item.body.includes(marker2),
      sdkSent,
    );
  }
  note(
    "Request format and errors",
    "A good upload",
    `A multipart POST to \`/api/application.dropDeployment\` with \`x-api-key\`, the fields \`applicationId\` and \`zip\` (a file, \`application/zip\`) answered ${answer(first.exchange)} (${first.fixture}). The published SDK's \`application.dropApplicationDeployment\` (\`zip: Blob | Uint8Array | ArrayBuffer\`, sent as multipart by the SDK itself) ${sdkText(sdk)}.`,
  );
  note(
    "Static builder",
    "Upload, row and page",
    `The hand-built upload of \`index.html\` queued ${first.queue.text} (${first.queue.fixture}) and made ${watchText(first.watch)}; ${firstLog.text}. Traefik served the page ${seconds(served1.ms)} after the upload. \`application.one\` then read \`sourceType\` ${code(field(afterFirst.body, "sourceType"))} and \`dropBuildPath\` ${code(field(afterFirst.body, "dropBuildPath"))} (${afterFirstFixture}). The SDK upload of an archive whose only root entry is the folder \`bundle/\` made ${sdkWatch === undefined ? "no row" : watchText(sdkWatch)}; the page from \`bundle/index.html\` was served at \`/\` after ${seconds(served2?.ms)}: Dokploy strips a single root folder.`,
  );

  // A bad archive after a good one.
  const badBytes = new TextEncoder().encode("alchemy-test: this is not a ZIP archive\n");
  const knownBad = await rowIds(applicationId);
  const bad = await upload(
    zipForm(applicationId, badBytes),
    { applicationId, zip: `<${badBytes.byteLength} bytes of plain text named code.zip>` },
    applicationId,
  );
  const badFixture = fx(bad, UPLOAD_ERROR_KEEP, "bad-archive");
  const sdkBad = await sdkDrop(applicationId, badBytes);
  await sleep(5_000);
  const rowsAfterBad = (await rowIds(applicationId)).size - knownBad.size;
  const afterBad = ok(await call("GET", "application.one", { applicationId }));
  const afterBadFixture = fx(afterBad, APP_KEEP, "after-bad-archive");
  const stillServed = await traefikGet(host);
  const redeploy = await sendDeploy(app, "application.deploy", "deploy-after-bad");
  const afterRedeploy = await waitForHttp(
    host,
    (item) => item.status === 200 && !item.body.includes(marker2),
    redeploy.sent,
    45_000,
  );
  const nginxDefault = afterRedeploy.last.body.includes("Welcome to nginx");
  const afterRedeployFixture = ownFixture("http.after-bad-archive-deploy", {
    route: `http://${TRAEFIK_HOST}:${TRAEFIK_PORT}/ with Host: ${PREFIX}<suffix>.invalid`,
    status: afterRedeploy.last.status,
    servesLastUpload: afterRedeploy.last.body.includes(marker2),
    nginxDefaultPage: nginxDefault,
  });
  note(
    "Request format and errors",
    "A bad archive",
    `Plain text sent as \`zip\` after a good upload: ${answer(bad)} (${badFixture}); through the SDK it ${sdkText(sdkBad)}. New deployment rows within 5 s: ${rowsAfterBad}. \`application.one\` then read \`sourceType\` ${code(field(afterBad.body, "sourceType"))} (${afterBadFixture}); the running page still served the last upload: ${yesNo(stillServed.body.includes(marker2))}. A following \`application.deploy\` made ${watchText(redeploy.watch)}; afterwards the last upload was served: ${yesNo(afterRedeploy.last.body.includes(marker2))}, nginx's default page: ${yesNo(nginxDefault)} (${afterRedeployFixture}). From source (\`unzipDrop\` in \`packages/server/src/utils/builders/drop.ts\`): Dokploy sets \`sourceType: "drop"\`, then empties \`/etc/dokploy/applications/<appName>/code\`, and only then parses the archive, so a refused archive leaves no code behind and the next deploy builds an empty folder.`,
  );

  row(
    "A1",
    "How is an archive sent through `/api` with an API key, what comes back, and what are the errors?",
    first.exchange.status === 200 && sdk.succeeded
      ? "Multipart `applicationId` and `zip` (and optional `dropBuildPath`); answers `true`. The SDK can send it."
      : "See evidence.",
    "live and source",
    `${answer(first.exchange)} for a good ZIP (${first.fixture}); a JSON body ${answer(json)} (${jsonFixture}); no \`zip\` ${answer(noZip)} (${noZipFixture}); no \`applicationId\` ${answer(noId)} (${noIdFixture}); an unknown id ${answer(unknown)} (${unknownFixture}); a bad archive ${answer(bad)} (${badFixture}). The SDK call ${sdkText(sdk)}; with a bad archive it ${sdkText(sdkBad)}. Size, live: no \`Content-Length\` ${chunked.status} ${code(chunked.message)}, a claimed ${UPLOAD_LIMIT + 1} bytes ${oversize.status} ${code(oversize.message)} (${limitFixture}). From source (\`apps/dokploy/pages/api/[...trpc].ts\`, \`OPENAPI_MAX_UPLOAD_SIZE\` in \`packages/server/src/constants/index.ts\`): multipart bodies on \`/api\` need a \`Content-Length\` and may be at most 1 GiB unless the server sets \`OPENAPI_MAX_UPLOAD_SIZE\`; the archive is parsed in memory with \`adm-zip\`, so ZIP is the only format. Entries under \`__MACOSX\` are skipped, a single root folder is stripped, and paths that leave the folder, symlinks and device nodes are refused.`,
  );
  row(
    "A3-static",
    "Does the static builder work with an upload?",
    served1.ms === undefined ? "No" : "Yes",
    "live",
    `\`index.html\` at the archive root with build type \`static\`: ${watchText(first.watch)}; served after ${seconds(served1.ms)}. Dokploy writes its own \`Dockerfile\` (\`FROM nginx:alpine\`, unpinned) and \`.dockerignore\` into the uploaded folder.`,
  );
  row(
    "A4-failed",
    "What does a refused archive leave behind?",
    nginxDefault ? "No code: the next deploy builds an empty folder." : "See evidence.",
    "live and source",
    `After a good upload, a bad archive answered ${answer(bad)}, queued ${rowsAfterBad} row(s) and left \`sourceType\` ${code(field(afterBad.body, "sourceType"))}; the next \`application.deploy\` ended ${code(redeploy.watch.row.status)} and served nginx's default page: ${yesNo(nginxDefault)} (${afterRedeployFixture}). The upload folder is emptied before the archive is parsed (\`unzipDrop\`).`,
  );
};

// ---------------------------------------------------------------------------
// Part: dockerfile. A Dockerfile at the archive root: the deploy it queues,
// later deploys, a second upload, env and build args, and the database.

const ROUTE = `http://${TRAEFIK_HOST}:${TRAEFIK_PORT}/ with Host: ${PREFIX}<suffix>.invalid`;

const answerFixture = (name: string, item: HttpAnswer): string =>
  ownFixture(`http.${name}`, { route: ROUTE, status: item.status, body: parseJson(item.body) });

const reported = (item: HttpAnswer, key: string): unknown => field(parseJson(item.body), key);

const built = (lines: ReadonlyArray<string>): string =>
  yesNo(lines.some((line) => line.includes("Docker build completed")));

const dockerfilePart = async (): Promise<void> => {
  const project = await createProject("dockerfile");
  const other = await createProject("other");
  const pg = await createPostgres(project.environmentId, "pg");
  const pgOther = await createPostgres(other.environmentId, "pg-other");
  const pgDeploy = await call("POST", "postgres.deploy", { postgresId: pg.postgresId }, LONG);
  const pgDeployFixture = fx(pgDeploy, [...ERROR_KEEP, ...PG_KEEP], "same-project");
  ok(pgDeploy);
  ok(await call("POST", "postgres.deploy", { postgresId: pgOther.postgresId }, LONG));
  const pgOne = ok(await call("GET", "postgres.one", { postgresId: pg.postgresId }));
  const pgOneFixture = fx(pgOne, PG_KEEP, "same-project");

  const created = await createApp(project.environmentId, "app");
  const app: App = created;
  const { applicationId, appName } = app;
  const createdFixture = fx(created.exchange, APP_KEEP);
  const envCanary = makeCanary();
  const argCanary = makeCanary();
  const env = [
    `${ENV_NAME}=${envCanary}`,
    `ALCHEMY_TEST_PG_HOST=${pg.appName}`,
    `ALCHEMY_TEST_PG_PORT=${PG_PORT}`,
    `ALCHEMY_TEST_OTHER_PG_HOST=${pgOther.appName}`,
  ].join("\n");
  ok(await saveEnvironment(applicationId, env, `${BUILD_ARG_NAME}=${argCanary}`));
  ok(await saveBuildType(applicationId, "dockerfile"));
  const host = await addDomain(applicationId, APP_PORT);
  const traefik = ok(await call("GET", "application.readTraefikConfig", { applicationId }));
  const config = parse(typeof traefik.body === "string" ? traefik.body : "") as unknown;
  const values = (value: unknown): ReadonlyArray<unknown> =>
    typeof value === "object" && value !== null ? Object.values(value) : [];
  const routerList = values(field(config, "http", "routers")).map((router) => ({
    rule: String(field(router, "rule")).replace(host, `${PREFIX}<suffix>.invalid`),
    entryPoints: field(router, "entryPoints"),
  }));
  const serviceUrls = values(field(config, "http", "services")).flatMap((service) =>
    asArray(field(service, "loadBalancer", "servers")).map((server) =>
      String(field(server, "url")).replace(appName, "<appName>"),
    ),
  );
  const traefikFixture = fx(withBody(traefik, { routers: routerList, serviceUrls }), VALUE_KEEP);
  const canaries = { [ENV_NAME]: envCanary, [BUILD_ARG_NAME]: argCanary };

  // The first upload: a Dockerfile at the root.
  const marker1 = `${PREFIX}first-${suffix()}`;
  const first = await sendUpload(
    app,
    nodeArchive(marker1, { dockerfile: true, onlyFirst: true }),
    "upload-1",
  );
  const served1 = await waitForHttp(host, servesMarker(marker1), first.sent);
  const answer1 = served1.last;
  const answer1Fixture = answerFixture("first-upload", answer1);
  const log1 = await logSummary(first.watch.row.deploymentId, canaries, "upload-1");

  // A later deploy and redeploy, with nothing uploaded in between.
  const deployed = await sendDeploy(app, "application.deploy", "deploy");
  const servedDeploy = await waitForHttp(host, servesMarker(marker1), deployed.sent);
  const logDeploy = await logSummary(deployed.watch.row.deploymentId, canaries, "deploy");
  const redeployed = await sendDeploy(app, "application.redeploy", "redeploy");
  const servedRedeploy = await waitForHttp(host, servesMarker(marker1), redeployed.sent);
  const logRedeploy = await logSummary(redeployed.watch.row.deploymentId, canaries, "redeploy");

  // A second upload without only-first.txt.
  const marker2 = `${PREFIX}second-${suffix()}`;
  const second = await sendUpload(
    app,
    nodeArchive(marker2, { dockerfile: true, onlyFirst: false }),
    "upload-2",
  );
  const served2 = await waitForHttp(host, servesMarker(marker2), second.sent);
  const answer2Fixture = answerFixture("second-upload", served2.last);
  const after = ok(await call("GET", "application.one", { applicationId }));
  const afterFixture = fx(after, APP_KEEP, "after-uploads");

  note(
    "Dockerfile builder",
    "First upload",
    `The upload answered ${answer(first.exchange)} (${first.fixture}), queued ${first.queue.text} (${first.queue.fixture}) and made ${watchText(first.watch)}. Traefik answered with the archive's marker ${seconds(served1.ms)} after the upload, statuses ${served1.seen.map(code).join(" then ")} (${answer1Fixture}). Log: ${log1.text}; it shows the Docker build finished: ${built(log1.lines)}.`,
  );
  note(
    "Dockerfile builder",
    "Later deploys",
    `\`application.deploy\` with a unique title queued ${deployed.queue.text} (${deployed.queue.fixture}) and made ${watchText(deployed.watch)}; the row kept the title sent: ${yesNo(deployed.titleKept)}; the log shows a Docker build: ${built(logDeploy.lines)} (${logDeploy.text}); the first upload's marker was served after ${seconds(servedDeploy.ms)}. \`application.redeploy\` queued ${redeployed.queue.text} and made ${watchText(redeployed.watch)}; title kept: ${yesNo(redeployed.titleKept)}; Docker build: ${built(logRedeploy.lines)} (${logRedeploy.text}); marker served after ${seconds(servedRedeploy.ms)}.`,
  );
  note(
    "Dockerfile builder",
    "Second upload",
    `An archive without \`only-first.txt\` made ${watchText(second.watch)}; its marker was served after ${seconds(served2.ms)}, and the image held \`only-first.txt\`: ${code(reported(served2.last, "onlyFirst"))} (${answer2Fixture}). \`application.one\` then read \`sourceType\` ${code(field(after.body, "sourceType"))}, build type ${code(field(after.body, "buildType"))} (${afterFixture}).`,
  );
  note(
    "Networking",
    "Route",
    `\`domain.create\` with a made-up \`.invalid\` host, port ${APP_PORT}, path \`/\`, \`https: false\`; \`application.readTraefikConfig\` then held routers ${code(routerList)} and service URLs ${code(serviceUrls)} (${traefikFixture}). The probe reached the application at ${code(ROUTE)}.`,
  );

  const envAtRuntime = reported(answer1, "envAtRuntime");
  const envAtBuild = reported(answer1, "envAtBuild");
  const argAtBuild = reported(answer1, "buildArgAtBuild");
  const argAtRuntime = reported(answer1, "buildArgAtRuntime");
  const dotenv = reported(answer1, "dotenvNames");
  const dotenvValue = reported(answer1, "dotenvHoldsRuntimeValue");
  const logsClean = [log1, logDeploy, logRedeploy].every((log) =>
    Object.values(log.found).every((hit) => !hit),
  );
  const postgres = reported(answer1, "postgres");
  const otherPostgres = reported(answer1, "otherProjectPostgres");
  const unknownHost = reported(answer1, "unknownHost");

  row(
    "A2",
    "Does an upload set the source to `drop` and start a deploy by itself, how does the deploy show up, and do later deploys rebuild from the stored upload?",
    field(after.body, "sourceType") === "drop" &&
      first.watch.row.title === "Manual deployment" &&
      built(logDeploy.lines) === "yes" &&
      built(logRedeploy.lines) === "yes"
      ? "Yes and yes: one row titled `Manual deployment`; `deploy` and `redeploy` rebuild the stored code."
      : "See evidence.",
    "live and source",
    `After the upload \`sourceType\` read ${code(field(after.body, "sourceType"))} (${afterFixture}; it was ${code(field(created.exchange.body, "sourceType"))} at create, ${createdFixture}). The upload queued ${first.queue.text} and made ${watchText(first.watch)}; ${log1.text}. \`application.deploy\` made ${watchText(deployed.watch)} and \`application.redeploy\` made ${watchText(redeployed.watch)}; both logs show a Docker build of the stored folder (${built(logDeploy.lines)}, ${built(logRedeploy.lines)}) and the same marker kept serving. For the waiter: the upload's queue job and row carry the fixed title \`Manual deployment\` and no id comes back, so the nonce-title attribution the provider uses for \`deploy\` cannot claim it; a \`deploy\` or \`redeploy\` of a \`drop\` application keeps the nonce title (${yesNo(deployed.titleKept)}, ${yesNo(redeployed.titleKept)}) because the code folder is no Git checkout. From source: \`dropDeployment\` queues \`{ titleLog: "Manual deployment", type: "deploy" }\` only after it has stored the archive; \`deployApplication\` skips the clone for \`drop\` and builds \`/etc/dokploy/applications/<appName>/code\`.`,
  );
  row(
    "A3-dockerfile",
    "Does a `Dockerfile` at the archive root build and serve?",
    served1.ms === undefined ? "No" : "Yes",
    "live",
    `Build type \`dockerfile\` with \`FROM ${NODE_IMAGE}\`: ${watchText(first.watch)}; the server answered ${answer1.status} with body \`alchemy-test-runtime-ok\`: ${yesNo(reported(answer1, "body") === "alchemy-test-runtime-ok")} after ${seconds(served1.ms)} (${answer1Fixture}).`,
  );
  row(
    "A4",
    "Where is the upload stored, does a second upload replace the first, and does deleting the application remove it?",
    reported(served2.last, "onlyFirst") === "absent"
      ? "In `/etc/dokploy/applications/<appName>/code`; replaced whole; removed on delete (source)."
      : "See evidence.",
    "live and source",
    `Live: after a second archive without \`only-first.txt\` the image held it: ${code(reported(served2.last, "onlyFirst"))} (${answer2Fixture}), so the folder is emptied, not merged. From source: \`unzipDrop\` writes to \`<APPLICATIONS_PATH>/<appName>/code\` (\`/etc/dokploy/applications\` on the Dokploy host, or on \`buildServerId\` or \`serverId\` over SFTP), after \`recreateDirectory\` empties it; \`application.delete\` runs \`removeDirectoryCode\` (\`rm -rf /etc/dokploy/applications/<appName>\`) and swallows its error. The stored folder also holds the \`.env\` file the Dockerfile builder writes (see A5). The built image \`<appName>:latest\` stays after delete; this probe removes it with \`dockerImage.removeImage\`.`,
  );
  row(
    "A5",
    "Do application env vars reach the build (`ARG`) or only the running container, and are env values or build args printed in the build log?",
    `Env at runtime: ${String(envAtRuntime)}, as \`ARG\`: ${String(envAtBuild)}. Build arg at build: ${String(argAtBuild)}, at runtime: ${String(argAtRuntime)}. A canary in a log: ${yesNo(!logsClean)}. The image's \`/app/.env\` holds the env value: ${String(dotenvValue)}.`,
    "live and source",
    `The server reported env at runtime ${code(envAtRuntime)}, env as \`ARG\` at build ${code(envAtBuild)}, the build arg at build ${code(argAtBuild)} and at runtime ${code(argAtRuntime)}; names in \`/app/.env\` inside the image: ${code(dotenv)}, and its line for \`${ENV_NAME}\` equals the runtime value: ${code(dotenvValue)} (${answer1Fixture}). Canary search of the three logs through \`deployment.readLogs\`, none found: ${yesNo(logsClean)} (${log1.text}). From source (\`getDockerCommand\` in \`builders/docker-file.ts\`): only \`buildArgs\` become \`--build-arg\`, \`buildSecrets\` become \`--secret\`, and the command is not echoed; with \`createEnvFile\` (default ${code(field(created.exchange.body, "createEnvFile"))}) Dokploy writes the env, with project and environment variables resolved, to \`.env\` beside the Dockerfile, so \`COPY . .\` bakes the values into an image layer.`,
  );
  row(
    "B6",
    "Can the uploaded application reach a Postgres of its project by Dokploy's internal host and port, with no published port?",
    postgres === "connected" ? "Yes" : "No",
    "live and source",
    `Postgres \`${PG_IMAGE}\` deployed (${answer(pgDeploy)}, ${pgDeployFixture}), \`externalPort\` ${code(field(pgOne.body, "externalPort"))} (${pgOneFixture}). A TCP connect from the application's container at request time to its \`appName\` on port ${PG_PORT}, the internal host and port the dashboard shows: ${code(postgres)}; to a Postgres in another project: ${code(otherPostgres)}; to a host that does not exist: ${code(unknownHost)} (${answer1Fixture}). From source: every application and database joins \`dokploy-network\` unless \`detachDokployNetwork\` is set or \`networkSwarm\` replaces it (\`resolveServiceNetworks\`), and the dashboard's internal host is the \`appName\` with the engine's default port; the network spans every project and organization on the server.`,
  );
  row(
    "B7",
    "How is the application reached for the test?",
    served1.ms === undefined ? "Not reached." : "Through a Dokploy Domain on Traefik.",
    "live",
    `${code(ROUTE)}, routed by a \`domain.create\` row (port ${APP_PORT}, \`https: false\`): routers ${code(routerList)}, service URLs ${code(serviceUrls)} (${traefikFixture}).`,
  );
};

// ---------------------------------------------------------------------------
// Part: nixpacks. The same Node server with no Dockerfile.

const nixpacksPart = async (): Promise<void> => {
  const { environmentId } = await createProject("nixpacks");
  const app = await createApp(environmentId, "nixpacks");
  const { applicationId } = app;
  const envCanary = makeCanary();
  ok(await saveEnvironment(applicationId, `${ENV_NAME}=${envCanary}`, ""));
  ok(await saveBuildType(applicationId, "nixpacks"));
  const host = await addDomain(applicationId, APP_PORT);
  const marker = `${PREFIX}nixpacks-${suffix()}`;
  const uploaded = await sendUpload(
    app,
    nodeArchive(marker, { dockerfile: false, onlyFirst: false }),
    "upload",
    900_000,
  );
  const log = await logSummary(
    uploaded.watch.row.deploymentId,
    { [ENV_NAME]: envCanary },
    "upload",
  );
  const served =
    uploaded.watch.row.status === "done"
      ? await waitForHttp(host, servesMarker(marker), uploaded.sent, 120_000)
      : undefined;
  const answerFile = served === undefined ? undefined : answerFixture("upload", served.last);
  const inLog = log.found[ENV_NAME] === true;
  note(
    "Nixpacks builder",
    "Upload of a Node server",
    `\`package.json\` (\`build\` and \`start\` scripts), \`build.js\` and \`server.js\` with build type \`nixpacks\`: the upload answered ${answer(uploaded.exchange)} (${uploaded.fixture}), queued ${uploaded.queue.text} and made ${watchText(uploaded.watch)}. Log: ${log.text}; last lines: ${list(log.lines.slice(-4).map(code))}. ${served === undefined ? "Nothing was served." : `Traefik answered with the marker after ${seconds(served.ms)} (${answerFile}).`}`,
  );
  row(
    "A3-nixpacks",
    "Does nixpacks build an uploaded Node app?",
    served?.ms === undefined ? "No" : "Yes",
    "live",
    `${watchText(uploaded.watch)}; served after ${seconds(served?.ms)}${answerFile === undefined ? "" : ` (${answerFile})`}.`,
  );
  row(
    "A5-nixpacks",
    "Does env reach a nixpacks build, and is it printed?",
    served === undefined
      ? "See evidence."
      : `Env at build: ${String(reported(served.last, "envAtBuild"))}; in the log: ${yesNo(inLog)}.`,
    "live and source",
    `${served === undefined ? "" : `The build step saw env ${code(reported(served.last, "envAtBuild"))}; the server saw it at runtime ${code(reported(served.last, "envAtRuntime"))}. `}Canary in the log: ${inLog ? "found" : "not found"} (${log.text}). From source (\`getNixpacksCommand\`): every env line goes to \`nixpacks build --env\`, so the values are build-time variables and stay in the image's environment.`,
  );
};

// ---------------------------------------------------------------------------
// Notes and RESULTS.md.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_NAMES: Record<Part, string> = {
  request: "Request format, errors, the static builder and a refused archive",
  dockerfile: "A Dockerfile at the archive root, env, later deploys and the database",
  nixpacks: "The same Node server built by nixpacks",
};
const ROW_ORDER = [
  "A1",
  "A2",
  "A3-dockerfile",
  "A3-nixpacks",
  "A3-static",
  "A4",
  "A4-failed",
  "A5",
  "A5-nixpacks",
  "B6",
  "B7",
];
const SECTION_ORDER = [
  "Request format and errors",
  "Static builder",
  "Dockerfile builder",
  "Nixpacks builder",
  "Networking",
];

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const allRows = notes
    .flatMap((item) => item.rows)
    .toSorted((left, right) => ROW_ORDER.indexOf(left.id) - ROW_ORDER.indexOf(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  const lines = [
    RUNTIME_HEADING,
    "",
    `Written by \`probes/runtime.ts\` (\`mise exec -- pnpm probes:runtime\`, or one part at a time with \`mise exec -- node probes/runtime.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license. Parts run: ${runs === "" ? "none" : runs}. Every build ran on the Dokploy server: a static page, and a few-line Node server on \`${NODE_IMAGE}\` that answers every request with a fixed body, whether two env names are set (never their values) and the outcome of a TCP connect to each configured database host. Applications are named \`${PREFIX}*\` and reached only through Traefik at \`http://${TRAEFIK_HOST}:${TRAEFIK_PORT}\` with made-up \`.invalid\` hosts and \`https\` off. Env values and database passwords are made-up canaries, replaced with \`canary-<redacted>\` in fixtures; logs are kept only as line counts, a found or not found per canary, and a few build lines. The probe client sends only reads and an allowlist of writes that each name a project, application, database, volume or image this script made, and keeps their ids in a ledger outside the repository until they are removed. Row ids follow the questions: A for the uploaded archive, B for networking. Fixtures are under \`probes/fixtures/runtime/<part>/\`.`,
    "",
    "### Answers",
    "",
    "| # | Question | Answer | Basis | Evidence |",
    "|---|---|---|---|---|",
    ...allRows.map(
      (item) =>
        `| ${item.id} | ${cell(item.question)} | ${cell(item.answer)} | ${item.basis} | ${cell(item.evidence)} |`,
    ),
  ];
  for (const name of SECTION_ORDER) {
    const items = notes
      .flatMap((item) => item.sections)
      .filter((section) => section.name === name)
      .flatMap((section) => section.items);
    if (items.length === 0) continue;
    lines.push(
      "",
      `### ${name}`,
      "",
      "| Topic | Evidence |",
      "|---|---|",
      ...items.map((item) => `| ${cell(item.topic)} | ${cell(item.evidence)} |`),
    );
  }
  lines.push(
    "",
    "### Clean-up",
    "",
    "| Part | After the run |",
    "|---|---|",
    ...notes.map(
      (item) => `| ${PART_NAMES[item.part]} (\`${item.part}\`) | ${cell(item.cleanup)} |`,
    ),
    "",
  );
  return lines.join("\n");
};

const RUNNERS: Record<Part, () => Promise<void>> = {
  request: requestPart,
  dockerfile: dockerfilePart,
  nixpacks: nixpacksPart,
};

/** Run one part between two sweeps; true when it finished and left nothing behind. */
const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  if (Object.keys(swept).length > 0) {
    console.log(`runtime probes: removed ${describeSwept(swept)} left by an earlier run.`);
  }
  let failure: unknown;
  try {
    await RUNNERS[part]();
  } catch (error) {
    failure = error;
  }
  const final = await sweep();
  const left = await leftovers();
  const cleanup = `\`project.all\` and \`tag.all\` list ${left.projects} and ${left.tags} \`alchemy-test-\` row(s) (\`${part}/project.all.after-cleanup.json\`, \`${part}/tag.all.after-cleanup.json\`); ids still in the ledger: ${left.ledger}. The final sweep removed ${describeSwept(final)}. The admin key still reads \`user.get\` in its organization: ${yesNo(left.userGet)}. Base images in \`dockerImage.getImages\`: ${list(left.base.map(code))}; an image a build pulls with \`FROM\` stays in BuildKit's cache, which the API does not list and this probe does not touch.`;
  const dirty = left.projects + left.tags + left.ledger > 0 || !left.userGet;
  console.log(`runtime probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`runtime probes: ${part} failed: ${printable(errorText(failure))}`);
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
  for (const item of rows) console.log(`runtime probes: ${item.id}: ${printable(item.answer)}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `runtime probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) {
    const finished = await runPart(part);
    clean = finished && clean;
    if (!finished) break;
  }
  writeSafe(RESULTS_PATH, joinResults({ ...readResults(), runtime: resultText() }));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `runtime probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
