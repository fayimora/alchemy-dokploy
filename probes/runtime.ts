/**
 * Probe deploys from an uploaded archive (`application.dropDeployment`) and
 * how an uploaded application reaches a database over Dokploy's network.
 * Writes fixtures under `probes/fixtures/runtime/<part>/` and the runtime
 * part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:runtime`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Each part runs on its own: pass part names (`request`,
 * `dockerfile`, `nixpacks`, `identity`, `race`, `envfile`, `failures`,
 * `e2e`) to run only those. A part saves its findings
 * in `notes.json` beside its fixtures, and every run rebuilds this script's
 * part of `RESULTS.md` from the notes of all parts.
 *
 * Every build runs on the Dokploy server. The archives hold a static page or
 * a few-line Node server on an official image pinned by digest, deployed into
 * applications named `alchemy-test-runtime-*` and reached only through
 * Traefik with made-up `.invalid` hosts and `https` off. Env values and
 * database passwords are made-up canaries. Part `e2e` uploads instead the
 * Service archive `src/internal/ServiceBundle.ts` generates for a program
 * under `probes/runtime-service/`, through the functions of `src/api/`.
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
import * as DokployApplication from "@distilled.cloud/dokploy/application";
import { CredentialsFromEnv } from "@distilled.cloud/dokploy/Credentials";
import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { parse } from "yaml";
import * as ApplicationApi from "../src/api/application.ts";
import * as DockerApi from "../src/api/docker.ts";
import {
  SERVICE_BASE_IMAGE,
  SERVICE_HEALTH_CHECK,
  type ServiceProgram,
  bundleServiceProgram,
} from "../src/internal/ServiceBundle.ts";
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
import { CANARY_NAME, VERSION_A, VERSION_B } from "./runtime-service/names.ts";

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

const PARTS = [
  "request",
  "dockerfile",
  "nixpacks",
  "identity",
  "race",
  "envfile",
  "failures",
  "e2e",
] as const;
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
/** Domains this run made, by host; an application's removal also removes its domains. */
const domainIds = new Map<string, string>();

/** The only writes this script sends. */
const WRITES = new Set([
  "project.create",
  "project.remove",
  "application.create",
  "application.delete",
  "application.saveEnvironment",
  "application.saveBuildType",
  "application.update",
  "application.deploy",
  "application.redeploy",
  "application.cleanQueues",
  "application.dropDeployment",
  "domain.create",
  "domain.delete",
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
    case "domain.delete":
      return [...domainIds.values()].includes(String(input.domainId))
        ? undefined
        : "the domain was not made here";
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

/** GET `path` through Traefik with a `Host` header; `fetch` does not let a caller set `Host`. */
const traefikGet = (host: string, path = "/", timeoutMs = 10_000): Promise<HttpAnswer> =>
  new Promise((resolve) => {
    const req = request(
      {
        host: TRAEFIK_HOST,
        port: TRAEFIK_PORT,
        path,
        headers: { host },
        agent: false,
        timeout: timeoutMs,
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
    CredentialsFromEnv,
  );
  const exit = await Effect.runPromiseExit(
    DokployApplication.dropApplicationDeployment({ applicationId, zip }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, counting),
      Effect.provide(live),
    ),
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

const saveEnvironment = (
  applicationId: string,
  env: string,
  buildArgs: string,
  createEnvFile = true,
) =>
  call("POST", "application.saveEnvironment", {
    applicationId,
    env,
    buildArgs,
    buildSecrets: "",
    createEnvFile,
  });

/** Add a made-up `.invalid` host routed to `port` with `https` off. */
const addDomain = async (applicationId: string, port: number): Promise<string> => {
  const host = `${PREFIX}${suffix()}.invalid`;
  const created = ok(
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
  domainIds.set(host, stringField(created.body, "domainId"));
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

/** Upload an archive through a hand-built multipart request, without waiting for its deploy. */
const postZip = async (app: App, files: ReadonlyArray<ArchiveFile>, label: string) => {
  const zip = makeZip(files);
  const exchange = await upload(
    zipForm(app.applicationId, zip),
    { applicationId: app.applicationId, zip: describeArchive(files, zip) },
    app.applicationId,
  );
  const fixture = fx(exchange, [...ERROR_KEEP, "$"], label);
  ok(exchange);
  return { exchange, fixture };
};

/** Upload an archive through a hand-built multipart request and follow the deploy it queues. */
const sendUpload = async (
  app: App,
  files: ReadonlyArray<ArchiveFile>,
  label: string,
  timeoutMs?: number,
) => {
  const known = await rowIds(app.applicationId);
  const sent = Date.now();
  const { exchange, fixture } = await postZip(app, files, label);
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
  identity: [NODE_IMAGE.split("@")[0] ?? NODE_IMAGE],
  race: [NODE_IMAGE.split("@")[0] ?? NODE_IMAGE],
  envfile: [NODE_IMAGE.split("@")[0] ?? NODE_IMAGE],
  failures: [NODE_IMAGE.split("@")[0] ?? NODE_IMAGE],
  e2e: [SERVICE_BASE_IMAGE.split("@")[0] ?? SERVICE_BASE_IMAGE],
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
// Bundles: a Dockerfile archive whose image carries a label naming it, for the
// parts that tell which upload runs, check the env file and break builds.

const BUNDLE_LABEL = "alchemy.test.bundle";
/** The line each bundle's build step prints, cached or not. */
const BUNDLE_LOG = /alchemy-test bundle ([0-9a-f]{8})/g;

type BundleVariant = "copy-all" | "named-files" | "build-fails" | "crashes";

/**
 * Answers every request with its bundle, a random id drawn at start, whether
 * the canary env is set, and whether `/app/.env` exists, its line count and
 * whether it holds the running value. It never sends a value or a line.
 */
const bundleServer = (bundle: string): string => `import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
const boot = randomUUID().slice(0, 8);
const dotenv = () => {
  try {
    return fs.readFileSync("/app/.env", "utf8").split("\\n").filter((line) => line !== "");
  } catch {
    return null;
  }
};
http
  .createServer((_request, response) => {
    const lines = dotenv();
    const value = process.env.${ENV_NAME};
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        bundle: "${bundle}",
        boot,
        env: value ? "present" : "absent",
        dotenv: lines === null ? "absent" : "present",
        dotenvLines: lines === null ? null : lines.length,
        dotenvHoldsRuntimeValue:
          lines === null || !value ? "unknown" : lines.includes("${ENV_NAME}=" + value) ? "yes" : "no",
      }),
    );
  })
  .listen(${APP_PORT}, "0.0.0.0");
`;

const bundleArchive = (
  bundle: string,
  variant: BundleVariant = "copy-all",
): ReadonlyArray<ArchiveFile> => [
  {
    name: "Dockerfile",
    content: [
      `FROM ${NODE_IMAGE}`,
      `LABEL ${BUNDLE_LABEL}=${bundle}`,
      "WORKDIR /app",
      variant === "named-files" ? "COPY server.mjs ./" : "COPY . .",
      `RUN echo "alchemy-test bundle ${bundle}"`,
      ...(variant === "build-fails" ? ["RUN exit 1"] : []),
      `EXPOSE ${APP_PORT}`,
      variant === "crashes"
        ? 'CMD ["node", "-e", "process.exit(3)"]'
        : 'CMD ["node", "server.mjs"]',
      "",
    ].join("\n"),
  },
  { name: "server.mjs", content: bundleServer(bundle) },
];

const servesBundle =
  (bundle: string) =>
  (item: HttpAnswer): boolean =>
    item.status === 200 && reported(item, "bundle") === bundle;

/** What Traefik answered, in a few words: the status, and the bundle when one answered. */
const httpText = (item: HttpAnswer): string => {
  const bundle = reported(item, "bundle");
  return typeof bundle === "string" ? `${item.status} ${bundle}` : String(item.status);
};

/** A short form of an image or container id for the text. */
const shortId = (id: unknown): string =>
  typeof id === "string" && id !== "" ? id.replace(/^sha256:/, "").slice(0, 12) : "(none)";

const CONTAINER_LIST_KEEP = ["$[].containerId", "$[].name", "$[].state", "$[].status"] as const;
const CONTAINER_KEEP = [
  `$.Config.Labels["${BUNDLE_LABEL}"]`,
  "$.Image",
  "$.Config.Image",
  "$.State.Status",
  "$.State.StartedAt",
] as const;
const TASK_KEEP = ["$[].state", "$[].currentState", "$[].error"] as const;
const APP_NAME_KEEP = [
  "$.RepoTags",
  "$.Id",
  `$.Config.Labels["${BUNDLE_LABEL}"]`,
  "$.Spec.TaskTemplate.ForceUpdate",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  "$.UpdateStatus.State",
] as const;
const IMAGE_KEEP = ["$.Id", "$.RepoTags", `$.Config.Labels["${BUNDLE_LABEL}"]`] as const;

interface Container {
  readonly containerId: string;
  readonly bundle: string;
  readonly image: string;
  readonly startedAt: string;
}

/**
 * The running containers of the application's Swarm service
 * (`docker.getContainersByAppLabel`), each read with `docker.getConfig`
 * for its bundle label and image id. With a label, both reads go to fixtures.
 */
const runningContainers = async (
  appName: string,
  label?: string,
): Promise<{ containers: ReadonlyArray<Container>; fixtures: ReadonlyArray<string> }> => {
  const listed = ok(
    await call("GET", "docker.getContainersByAppLabel", { appName, type: "swarm" }),
  );
  const fixtures: Array<string> = [];
  if (label !== undefined) fixtures.push(fx(listed, CONTAINER_LIST_KEEP, label));
  const containers: Array<Container> = [];
  for (const item of asArray(listed.body)) {
    const containerId = String(field(item, "containerId"));
    const config = await call("GET", "docker.getConfig", { containerId });
    if (config.status !== 200 || typeof config.body !== "object" || config.body === null) continue;
    if (label !== undefined && containers.length === 0) {
      fixtures.push(fx(config, CONTAINER_KEEP, `${label}-container`));
    }
    const bundle = field(config.body, "Config", "Labels", BUNDLE_LABEL);
    containers.push({
      containerId,
      bundle: typeof bundle === "string" ? bundle : "(no label)",
      image: String(field(config.body, "Image")),
      startedAt: String(field(config.body, "State", "StartedAt")),
    });
  }
  return { containers, fixtures };
};

const bundlesText = (containers: ReadonlyArray<Container>): string =>
  containers
    .map((item) => item.bundle)
    .toSorted()
    .join(" + ") || "none";

/** Desired and current state of each Swarm task, distinct and sorted. */
const taskStates = async (appName: string, label?: string) => {
  const exchange = ok(await call("GET", "docker.getServiceContainersByAppName", { appName }));
  const tasks = asArray(exchange.body);
  const states = [
    ...new Set(
      tasks.map(
        (task) =>
          `${String(field(task, "state"))}/${String(field(task, "currentState")).split(" ")[0] ?? ""}`,
      ),
    ),
  ].toSorted();
  const errors = [
    ...new Set(
      tasks
        .map((task) => String(field(task, "error")))
        .filter((error) => error.length > 6 && error !== "undefined"),
    ),
  ];
  return {
    text: `${tasks.length} task(s) ${states.join(", ") || "none"}`,
    errors,
    fixture: label === undefined ? undefined : fx(exchange, TASK_KEEP, label),
  };
};

interface Tick {
  readonly ms: number;
  readonly text: string;
}

const timelineText = (ticks: ReadonlyArray<Tick>, limit = 14): string => {
  const shown = ticks.slice(0, limit).map((tick) => `${seconds(tick.ms)}: ${tick.text}`);
  const more = ticks.length > limit ? `; and ${ticks.length - limit} later change(s)` : "";
  return `${shown.join("; ")}${more}`;
};

/**
 * Poll the running containers and Traefik together until `done` holds or the
 * time runs out. Records each change, and when each bundle was first and
 * last seen running and served, in ms from `since`.
 */
const watchRollout = async (input: {
  readonly appName: string;
  readonly host: string;
  readonly since: number;
  readonly done: (containers: ReadonlyArray<Container>, http: HttpAnswer) => boolean;
  readonly timeoutMs: number;
  readonly extra?: () => Promise<string>;
}) => {
  const timeline: Array<Tick> = [];
  const firstRunning = new Map<string, number>();
  const lastRunning = new Map<string, number>();
  const firstServed = new Map<string, number>();
  const lastServed = new Map<string, number>();
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const { containers } = await runningContainers(input.appName);
    const http = await traefikGet(input.host);
    const extra = input.extra === undefined ? "" : `, ${await input.extra()}`;
    const ms = Date.now() - input.since;
    for (const item of containers) {
      if (!firstRunning.has(item.bundle)) firstRunning.set(item.bundle, ms);
      lastRunning.set(item.bundle, ms);
    }
    const served = reported(http, "bundle");
    if (http.status === 200 && typeof served === "string") {
      if (!firstServed.has(served)) firstServed.set(served, ms);
      lastServed.set(served, ms);
    }
    const text = `running ${bundlesText(containers)}, HTTP ${httpText(http)}${extra}`;
    if (timeline.at(-1)?.text !== text) timeline.push({ ms, text });
    const finished = input.done(containers, http);
    if (finished || Date.now() > deadline) {
      return {
        ms: finished ? ms : undefined,
        timeline,
        containers,
        http,
        firstRunning,
        lastRunning,
        firstServed,
        lastServed,
      };
    }
    await sleep(POLL_MS);
  }
};

const onlyBundle =
  (bundle: string) =>
  (containers: ReadonlyArray<Container>, http: HttpAnswer): boolean =>
    containers.length === 1 && containers[0]?.bundle === bundle && servesBundle(bundle)(http);

/** The bundles a deployment's log names, its cached steps and how the build ended. */
const bundleLog = async (deploymentId: string, label: string) => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const log = typeof exchange.body === "string" ? exchange.body : "";
  const summary = {
    bundles: [...new Set([...log.matchAll(BUNDLE_LOG)].map((match) => match[1] ?? ""))],
    cachedSteps: (log.match(/\bCACHED\b/g) ?? []).length,
    buildCompleted: log.includes("Docker build completed"),
    buildFailed: log.includes("Docker build failed"),
  };
  return { ...summary, fixture: fx(withBody(exchange, summary), VALUE_KEEP, label) };
};

const logText = (log: Awaited<ReturnType<typeof bundleLog>>): string =>
  `the log names bundle(s) ${list(log.bundles.map(code))}, ${log.cachedSteps} step(s) ` +
  `\`CACHED\`, build completed: ${yesNo(log.buildCompleted)}, failed: ${yesNo(log.buildFailed)} (${log.fixture})`;

/** Prepare a project and a Dockerfile application with a domain on the server's port. */
const bundleApp = async (label: string): Promise<{ app: App; host: string }> => {
  const { environmentId } = await createProject(label);
  const app = await createApp(environmentId, label);
  ok(await saveBuildType(app.applicationId, "dockerfile"));
  const host = await addDomain(app.applicationId, APP_PORT);
  return { app, host };
};

// ---------------------------------------------------------------------------
// Part: identity. Which read shows the bundle that runs, the switch-over from
// one upload to the next, and a re-upload of the same archive.

const identityPart = async (): Promise<void> => {
  const { app, host } = await bundleApp("identity");
  const { applicationId, appName } = app;
  const bundle1 = suffix();
  const bundle2 = suffix();

  // Upload 1, and every read an API key has, once only bundle 1 runs.
  const first = await sendUpload(app, bundleArchive(bundle1), "upload-1");
  const settled1 = await watchRollout({
    appName,
    host,
    since: first.sent,
    done: onlyBundle(bundle1),
    timeoutMs: 90_000,
  });
  const log1 = await bundleLog(first.watch.row.deploymentId, "upload-1");
  const running1 = await runningContainers(appName, "upload-1");
  const image1 = running1.containers[0]?.image;
  const appOne = await call("GET", "application.one", { applicationId });
  const rowsRead = await call("GET", "deployment.all", { applicationId });
  const byName = await call("GET", "docker.getContainersByAppNameMatch", { appName });
  const tasks = await call("GET", "docker.getServiceContainersByAppName", { appName });
  const byAppName = await call("GET", "docker.getConfig", { containerId: appName });
  const imageConfig = await call("GET", "dockerImage.getImageConfig", {
    imageRef: `${appName}:latest`,
  });
  const byLabel = await call("GET", "docker.getContainersByAppLabel", {
    appName,
    type: "swarm",
  });
  const containerId = running1.containers[0]?.containerId ?? MISSING_ID;
  const container = await call("GET", "docker.getConfig", { containerId });
  const appNameKind = Array.isArray(field(byAppName.body, "RepoTags"))
    ? "the image `<appName>:latest`"
    : field(byAppName.body, "Spec") === undefined
      ? "neither an image nor a service"
      : "the Swarm service";
  const carries = (exchange: Exchange): boolean =>
    JSON.stringify(exchange.body ?? "").includes(bundle1);
  const survey: ReadonlyArray<readonly [string, Exchange, string]> = [
    ["`application.one`", appOne, fx(appOne, APP_KEEP, "survey")],
    ["`deployment.all`", rowsRead, fx(rowsRead, DEPLOYMENT_KEEP, "survey")],
    [
      "`docker.getContainersByAppNameMatch` with the `appName`",
      byName,
      fx(byName, CONTAINER_LIST_KEEP, "survey"),
    ],
    ["`docker.getServiceContainersByAppName`", tasks, fx(tasks, TASK_KEEP, "survey")],
    [
      '`docker.getContainersByAppLabel` with the `appName` and `type: "swarm"`',
      byLabel,
      fx(byLabel, CONTAINER_LIST_KEEP, "survey"),
    ],
    [
      "`docker.getConfig` with a container id from that list",
      container,
      fx(container, CONTAINER_KEEP, "survey-container"),
    ],
    [
      "`docker.getConfig` with the `appName`",
      byAppName,
      fx(byAppName, APP_NAME_KEEP, "survey-app-name"),
    ],
    [
      "`dockerImage.getImageConfig` with `<appName>:latest`",
      imageConfig,
      fx(imageConfig, IMAGE_KEEP, "survey"),
    ],
  ];
  const holders = survey.filter(([, exchange]) => carries(exchange)).map(([name]) => name);
  const others = survey.filter(([, exchange]) => !carries(exchange)).map(([name]) => name);
  const containerFixture = survey[5]?.[2] ?? "";
  note(
    "Which upload runs",
    "Reads after upload 1",
    `Once only bundle \`${bundle1}\` ran: ${survey.map(([name, exchange, fixture]) => `${name} answered ${exchange.status}, holds the bundle: ${yesNo(carries(exchange))} (${fixture})`).join("; ")}. In the container read the label is at \`Config.Labels["${BUNDLE_LABEL}"]\` and the image id at \`Image\`; the \`appName\` read returned ${appNameKind}; the image read shows the image last built, not necessarily the one running. Upload 1: row ${code(first.watch.row.status)} after ${seconds(first.watch.finished)}; only bundle 1 ran and was served after ${seconds(settled1.ms)}; ${logText(log1)}.`,
  );

  // Upload 2: the switch-over, read every half second from the row's end.
  const second = await sendUpload(app, bundleArchive(bundle2), "upload-2");
  const atDone = await runningContainers(appName, "upload-2-row-final");
  const switched = await watchRollout({
    appName,
    host,
    since: second.sent,
    done: onlyBundle(bundle2),
    timeoutMs: 120_000,
  });
  const log2 = await bundleLog(second.watch.row.deploymentId, "upload-2");
  const running2 = await runningContainers(appName, "upload-2");
  const image2 = running2.containers[0]?.image;
  const exited = await call("GET", "docker.getContainersByAppNameMatch", { appName });
  const exitedFixture = fx(exited, CONTAINER_LIST_KEEP, "upload-2");
  const states2 = asArray(exited.body).map((item) => String(field(item, "state")));
  const old1 = switched.lastRunning.get(bundle1);
  const oldServed = switched.lastServed.get(bundle1);
  note(
    "Which upload runs",
    "Switch-over from upload 1 to upload 2",
    `Upload 2 (bundle \`${bundle2}\`) made ${watchText(second.watch)}. At that moment the running container(s) carried ${bundlesText(atDone.containers)} (${list([...atDone.fixtures])}). Reading every ${POLL_MS} ms from then: ${timelineText(switched.timeline)}. Bundle 2 first ran at ${seconds(switched.firstRunning.get(bundle2))} and was first served at ${seconds(switched.firstServed.get(bundle2))}; bundle 1 was last seen running at ${seconds(old1)} and last served at ${seconds(oldServed)}; only bundle 2 ran and was served from ${seconds(switched.ms)} (times from the upload). \`docker ps -a\` through \`docker.getContainersByAppNameMatch\` then listed states ${list(states2.map(code))} (${exitedFixture}). ${logText(log2)}.`,
  );

  // A re-upload of the same archive.
  const before = running2.containers[0];
  const bootBefore = reported(switched.http, "boot");
  const third = await sendUpload(app, bundleArchive(bundle2), "re-upload");
  const restarted = await watchRollout({
    appName,
    host,
    since: third.sent,
    done: (containers, http) =>
      containers.length === 1 &&
      containers[0]?.containerId !== before?.containerId &&
      http.status === 200 &&
      reported(http, "boot") !== bootBefore,
    timeoutMs: 60_000,
  });
  const log3 = await bundleLog(third.watch.row.deploymentId, "re-upload");
  const running3 = await runningContainers(appName, "re-upload");
  const after = running3.containers[0];
  note(
    "Which upload runs",
    "Re-upload of the same archive",
    `The same bytes as upload 2 made ${watchText(third.watch)}; ${logText(log3)}. Before: container \`${shortId(before?.containerId)}\`, image \`${shortId(before?.image)}\`, started \`${String(before?.startedAt)}\`; after: container \`${shortId(after?.containerId)}\`, image \`${shortId(after?.image)}\`, started \`${String(after?.startedAt)}\` (${list([...running3.fixtures])}). A new container ran alone and a new process answered after ${seconds(restarted.ms)}: ${timelineText(restarted.timeline)}.`,
  );

  const changed = image1 !== undefined && image2 !== undefined && image1 !== image2;
  row(
    "C1",
    "Which read available to an API key shows the bundle label of the container that runs, and is its image id readable and different per upload?",
    container.status === 200 && JSON.stringify(container.body ?? "").includes(bundle1)
      ? `\`docker.getConfig\` with a container id from \`docker.getContainersByAppLabel\` (\`appName\`, \`type: "swarm"\`): label at \`Config.Labels["${BUNDLE_LABEL}"]\`, image id at \`Image\`; the image id changed between uploads: ${yesNo(changed)}.`
      : "See evidence.",
    "live and source",
    `After upload 1 the bundle was in: ${list(holders)}; not in: ${list(others)} (${containerFixture}). Only the container read names what runs: the image read follows the tag of the last build. With the \`appName\`, \`docker.getConfig\` returned ${appNameKind}, because an image of that name exists; for an application deployed from a registry image the same read returns the Swarm service (deploy probe 20). Running image after upload 1 \`${shortId(image1)}\`, after upload 2 \`${shortId(image2)}\` (${list([...running1.fixtures, ...running2.fixtures])}). From source (\`services/docker.ts\`): \`getContainersByAppLabel\` runs \`docker ps --filter label=com.docker.swarm.service.name=<appName>\` (running containers only), \`getConfig\` runs \`docker inspect <id>\`, whose \`Config.Labels\` merge the image's \`LABEL\`s, and \`Image\` is the image id.`,
  );
  const me = ok(await call("GET", "user.get"));
  row(
    "C2",
    "Which permission does that read need, does the suite's key have it, and would a member key with only service access?",
    `\`docker.read\`. The suite's key (role \`${String(field(me.body, "role"))}\`) has it. A member has it only with \`canAccessToDocker\`; with service access alone only \`docker.getContainersByAppNameMatch\` answers, which has no labels.`,
    "live and source",
    `Live: the reads above answered ${container.status} and ${byLabel.status} with the suite's key, whose \`user.get\` role is \`${String(field(me.body, "role"))}\`. From source: \`docker.getConfig\`, \`docker.getContainersByAppLabel\`, \`docker.getServiceContainersByAppName\` and \`dockerImage.getImageConfig\` use \`withPermission("docker", "read")\` (\`apps/dokploy/server/api/routers/docker.ts\`, \`docker-image.ts\`); \`docker.getContainersByAppNameMatch\` uses \`service.read\` and returns only id, name, state and status. Owner and admin always pass; the free \`member\` role has \`docker: []\` and gets \`docker.read\` only from the member's legacy \`canAccessToDocker\` flag (\`getLegacyOverrides\` in \`services/permission.ts\`); a custom role needs a license. None of these reads checks access to the service whose container it names: on the Dokploy host \`assertServerAccess\` returns at once for no \`serverId\`, so any \`docker.read\` holder can inspect every container on it.`,
  );
  row(
    "C3",
    "After upload 2 finishes, does a read still show upload 1's label on a running container, and for how long?",
    old1 === undefined
      ? "No: bundle 1 was gone when the row was final."
      : `Yes: bundle 1 kept running until ${seconds(old1)} after the upload, the row being final at ${seconds(second.watch.finished)}; only bundle 2 from ${seconds(switched.ms)}. Bundle 2 ran from ${seconds(switched.firstRunning.get(bundle2))}, yet Traefik served bundle 1 until ${seconds(oldServed)}.`,
    "live and source",
    `${timelineText(switched.timeline)} (times from the upload; row final at ${seconds(second.watch.finished)}, ${second.watch.fixtures.join(", ")}). Bundle 1 last served at ${seconds(oldServed)}, bundle 2 first served at ${seconds(switched.firstServed.get(bundle2))}. From source: Dokploy's default \`UpdateConfig\` is \`start-first\` with \`FailureAction: "rollback"\`, so the old task runs until the new one runs, then gets a stop signal; the test server does not handle \`SIGTERM\`, and as PID 1 it is killed after Swarm's default 10 s grace, so a server that exits on \`SIGTERM\` leaves sooner.`,
  );
  row(
    "C5",
    "Does a no-change re-upload rebuild, change the image id, and restart the container?",
    `Rebuild: ${yesNo(log3.buildCompleted)} (${log3.cachedSteps} step(s) cached); image id changed: ${yesNo(before?.image !== after?.image)}; container restarted: ${yesNo(restarted.ms !== undefined)}.`,
    "live and source",
    `${watchText(third.watch)}; ${logText(log3)}. Image \`${shortId(before?.image)}\` before, \`${shortId(after?.image)}\` after; container \`${shortId(before?.containerId)}\` before, \`${shortId(after?.containerId)}\` after; a new container and process after ${seconds(restarted.ms)}. From source: every deploy runs \`docker build\` and then updates the service with \`ForceUpdate\` one higher (\`mechanizeDockerContainer\`), so Swarm replaces the task even when the image is the same.`,
  );
};

// ---------------------------------------------------------------------------
// Part: race. Upload A, then upload B at once, to one application.

const racePart = async (): Promise<void> => {
  const { app, host } = await bundleApp("race");
  const { applicationId, appName } = app;
  const bundleA = suffix();
  const bundleB = suffix();
  const known = await rowIds(applicationId);
  const sent = Date.now();
  const a = await postZip(app, bundleArchive(bundleA), "upload-a");
  const aMs = Date.now() - sent;
  const b = await postZip(app, bundleArchive(bundleB), "upload-b");
  const bMs = Date.now() - sent;
  const queue = await queueFor(applicationId, "after-both");

  // Follow every new row until the queue holds nothing for the application.
  const firstSeen = new Map<string, number>();
  const statuses = new Map<string, Array<string>>();
  let fresh: ReadonlyArray<DeploymentRow> = [];
  let listedFixture = "";
  const deadline = Date.now() + 300_000;
  for (;;) {
    const listed = await listRows(applicationId);
    const ms = Date.now() - sent;
    fresh = listed.rows.filter((item) => !known.has(item.deploymentId));
    for (const item of fresh) {
      if (!firstSeen.has(item.deploymentId)) firstSeen.set(item.deploymentId, ms);
      const seen = statuses.get(item.deploymentId) ?? [];
      if (seen.at(-1) !== item.status) seen.push(item.status);
      statuses.set(item.deploymentId, seen);
    }
    await rememberBuild(appName);
    const jobs = asArray(ok(await call("GET", "deployment.queueList")).body).filter(
      (job) => field(job, "data", "applicationId") === applicationId,
    );
    if (fresh.length > 0 && jobs.length === 0 && fresh.every((item) => TERMINAL.has(item.status))) {
      listedFixture = fx(listed.exchange, DEPLOYMENT_KEEP, "race-finished");
      break;
    }
    if (Date.now() > deadline) throw new Error("the race rows did not finish in time.");
    await sleep(POLL_MS);
  }
  const ordered = fresh.toSorted(
    (left, right) =>
      (firstSeen.get(left.deploymentId) ?? 0) - (firstSeen.get(right.deploymentId) ?? 0),
  );
  const logs: Array<Awaited<ReturnType<typeof bundleLog>>> = [];
  for (const [index, item] of ordered.entries()) {
    logs.push(await bundleLog(item.deploymentId, `row-${index + 1}`));
  }
  const settled = await watchRollout({
    appName,
    host,
    since: sent,
    done: (containers, http) =>
      containers.length === 1 && servesBundle(containers[0]?.bundle ?? "")(http),
    timeoutMs: 90_000,
  });
  const final = await runningContainers(appName, "race-final");
  const name = (bundle: string): string =>
    bundle === bundleA
      ? `A (\`${bundle}\`)`
      : bundle === bundleB
        ? `B (\`${bundle}\`)`
        : code(bundle);
  const rowsText = ordered
    .map(
      (item, index) =>
        `row ${index + 1} \`${item.title}\` first listed at ${seconds(firstSeen.get(item.deploymentId))}, status ${(statuses.get(item.deploymentId) ?? []).map(code).join(" then ")}, built bundle(s) ${list((logs[index]?.bundles ?? []).map(name))} (${logs[index]?.fixture ?? ""})`,
    )
    .join("; ");
  const summary = ownFixture("race-summary", {
    uploads: {
      a: { answeredAtMs: aMs, status: a.exchange.status },
      b: { answeredAtMs: bMs, status: b.exchange.status },
    },
    rows: ordered.map((item, index) => ({
      title: item.title,
      status: item.status,
      firstSeenMs: firstSeen.get(item.deploymentId),
      bundlesBuilt: (logs[index]?.bundles ?? []).map((bundle) =>
        bundle === bundleA ? "A" : bundle === bundleB ? "B" : "other",
      ),
    })),
    runningAtEnd: final.containers.map((item) =>
      item.bundle === bundleA ? "A" : item.bundle === bundleB ? "B" : "other",
    ),
  });
  const endBundle = final.containers.map((item) => name(item.bundle));
  note(
    "Which upload runs",
    "Two uploads back to back (one trial)",
    `Upload A answered ${answer(a.exchange)} at ${seconds(aMs)} (${a.fixture}); upload B was sent at once and answered ${answer(b.exchange)} at ${seconds(bMs)} (${b.fixture}). The queue then held ${queue.text} (${queue.fixture}). ${ordered.length} new row(s), in the order first listed: ${rowsText} (${listedFixture}). At the end: ${timelineText(settled.timeline)}; running ${list(endBundle)} (${list([...final.fixtures])}, ${summary}).`,
  );
  row(
    "C4",
    "Upload A and, without waiting, upload B to one application: what do the queue and the rows show, which code does each build use, and which label runs at the end? (one trial)",
    `One trial: ${ordered.length} row(s), all titled ${list([...new Set(ordered.map((item) => code(item.title)))])}; builds used ${ordered.map((item, index) => list((logs[index]?.bundles ?? []).map(name))).join(", then ")}; running at the end ${list(endBundle)}; upload A was built: ${yesNo(logs.some((log) => log.bundles.includes(bundleA)))}.`,
    "live and source",
    `Queue after B: ${queue.text} (${queue.fixture}). ${rowsText}. From source: \`dropDeployment\` empties and refills \`/etc/dokploy/applications/<appName>/code\` in the request (\`unzipDrop\`), before it queues a job, and the in-memory queue runs one job per application at a time, each reading the folder when it builds. So upload B replaces the code a queued or running build of A reads, and neither row says which archive it built.`,
  );
};

// ---------------------------------------------------------------------------
// Part: envfile. Whether `.env` is written, kept, rewritten or emptied.

const envfilePart = async (): Promise<void> => {
  const { app, host } = await bundleApp("envfile");
  const { applicationId } = app;
  const created = ok(await call("GET", "application.one", { applicationId }));
  const createdFixture = fx(created, APP_KEEP, "created");
  let bundle = "";
  let boot: unknown;
  interface Step {
    readonly label: string;
    readonly envFile: boolean;
    readonly env: string;
    readonly via: "upload" | "deploy";
    readonly variant: BundleVariant;
    readonly what: string;
  }
  const results: Array<{
    step: Step;
    served: HttpAnswer | undefined;
    fixture: string;
    row: string;
  }> = [];
  const run = async (step: Step) => {
    ok(await saveEnvironment(applicationId, step.env, "", step.envFile));
    const saved = ok(await call("GET", "application.one", { applicationId }));
    fx(saved, APP_KEEP, step.label);
    let sent: number;
    let watch: RowWatch;
    if (step.via === "upload") {
      bundle = suffix();
      ({ sent, watch } = await sendUpload(app, bundleArchive(bundle, step.variant), step.label));
    } else {
      ({ sent, watch } = await sendDeploy(app, "application.deploy", step.label));
    }
    const previous = boot;
    const served = await waitForHttp(
      host,
      (item) => servesBundle(bundle)(item) && reported(item, "boot") !== previous,
      sent,
    );
    boot = reported(served.last, "boot");
    const fixture = answerFixture(step.label, served.last);
    results.push({
      step,
      served: served.ms === undefined ? undefined : served.last,
      fixture,
      row: watchText(watch),
    });
  };
  const steps: ReadonlyArray<Step> = [
    {
      label: "on-upload",
      envFile: true,
      env: `${ENV_NAME}=${makeCanary()}`,
      via: "upload",
      variant: "copy-all",
      what: "`createEnvFile: true`, upload with `COPY . .`",
    },
    {
      label: "off-deploy",
      envFile: false,
      env: `${ENV_NAME}=${makeCanary()}`,
      via: "deploy",
      variant: "copy-all",
      what: "`createEnvFile: false` and a new env value, `application.deploy` with no upload",
    },
    {
      label: "on-deploy",
      envFile: true,
      env: `${ENV_NAME}=${makeCanary()}`,
      via: "deploy",
      variant: "copy-all",
      what: "`createEnvFile: true` and a new env value, `application.deploy`",
    },
    {
      label: "cleared-deploy",
      envFile: true,
      env: "",
      via: "deploy",
      variant: "copy-all",
      what: "`createEnvFile: true` and the env cleared, `application.deploy`",
    },
    {
      label: "off-upload",
      envFile: false,
      env: `${ENV_NAME}=${makeCanary()}`,
      via: "upload",
      variant: "copy-all",
      what: "`createEnvFile: false`, a new upload with `COPY . .`",
    },
    {
      label: "named-upload",
      envFile: true,
      env: `${ENV_NAME}=${makeCanary()}`,
      via: "upload",
      variant: "named-files",
      what: "`createEnvFile: true`, a new upload whose Dockerfile does `COPY server.mjs ./`",
    },
  ];
  for (const step of steps) await run(step);
  const describe = (index: number): string => {
    const result = results[index];
    if (result?.served === undefined) return "nothing served";
    const lines = reported(result.served, "dotenvLines");
    return `\`/app/.env\` ${String(reported(result.served, "dotenv"))}${typeof lines === "number" ? ` with ${lines} line(s)` : ""}, holds the running value: ${String(reported(result.served, "dotenvHoldsRuntimeValue"))}, env at runtime: ${String(reported(result.served, "env"))} (${result.fixture})`;
  };
  for (const [index, result] of results.entries()) {
    note("Env file", `${index + 1}. ${result.step.what}`, `${result.row}; ${describe(index)}.`);
  }
  const dotenvOf = (index: number): unknown =>
    results[index]?.served === undefined ? undefined : reported(results[index].served, "dotenv");
  const envOf = (index: number): unknown =>
    results[index]?.served === undefined ? undefined : reported(results[index].served, "env");
  row(
    "D6",
    "Is there an application field that stops the `.env` write for a Dockerfile build, and with it off, or with a Dockerfile that copies only named files, is `.env` absent from the image while the env still reaches the process?",
    dotenvOf(4) === "absent" && envOf(4) === "present" && dotenvOf(5) === "absent"
      ? "Yes: `createEnvFile: false` (sent with `application.saveEnvironment`) leaves no `.env` after a fresh upload, and `COPY server.mjs ./` keeps it out with the field on; the env reaches the process either way."
      : "See evidence.",
    "live and source",
    `Off with a fresh upload and \`COPY . .\`: ${describe(4)}. On with \`COPY server.mjs ./\`: ${describe(5)}. \`application.one\` at create read \`createEnvFile\` ${code(field(created.body, "createEnvFile"))} (${createdFixture}). From source: the column \`createEnvFile\` (\`db/schema/application.ts\`, default \`true\`) is written only by \`application.saveEnvironment\`, which also writes \`env\`, \`buildArgs\` and \`buildSecrets\`; \`getDockerCommand\` writes \`.env\` beside the Dockerfile only when \`createEnvFile\` is on and \`publishDirectory\` is empty, and the container gets the env from the Swarm spec either way. With named files and the field on, the file is still written into the stored folder; only the image lacks it. In \`src/Application.ts\` the prop is \`envFile\`: omitted means \`false\` for an application the resource creates, and the live value stays for an adopted one.`,
  );
  row(
    "D7",
    "Does the `.env` file stay in the stored code folder between deploys, and is it rewritten or removed when env changes or is cleared?",
    dotenvOf(1) === "present"
      ? `It stays: with the field turned off, the next deploy without an upload still copied the file the deploy before wrote, which no longer matched the running env (holds the running value: ${String(results[1]?.served === undefined ? "?" : reported(results[1].served, "dotenvHoldsRuntimeValue"))}). On, each deploy rewrites it; cleared env leaves an empty file, not none. Only a new upload removes it.`
      : "See evidence.",
    "live and source",
    `${results
      .slice(0, 5)
      .map((result, index) => `${index + 1}. ${result.step.what}: ${describe(index)}`)
      .join(
        "; ",
      )}. From source: \`createEnvFileCommand\` runs \`echo <base64> | base64 -d > <dir>/.env\`, which truncates and rewrites, and writes an empty file for an empty env; nothing deletes \`.env\`, and only \`unzipDrop\`'s \`recreateDirectory\` on the next upload empties the folder.`,
  );
};

// ---------------------------------------------------------------------------
// Part: failures. A build that fails, then a server that exits at once.

const failuresPart = async (): Promise<void> => {
  const { app, host } = await bundleApp("failures");
  const { applicationId, appName } = app;
  const good = suffix();
  const first = await sendUpload(app, bundleArchive(good), "good");
  const settled = await watchRollout({
    appName,
    host,
    since: first.sent,
    done: onlyBundle(good),
    timeoutMs: 90_000,
  });
  // The Swarm service, found through a task, since the `appName` names the built image first.
  const goodTask = field(
    asArray(ok(await call("GET", "docker.getServiceContainersByAppName", { appName })).body)[0],
    "containerId",
  );
  const task = await call("GET", "docker.getConfig", { containerId: String(goodTask) });
  const service = field(task.body, "ServiceID");
  const serviceId = typeof service === "string" ? service : MISSING_ID;
  const updateState = async (): Promise<string> =>
    code(
      field(
        (await call("GET", "docker.getConfig", { containerId: serviceId })).body,
        "UpdateStatus",
        "State",
      ),
    );

  // A build that fails.
  const broken = suffix();
  const failed = await sendUpload(app, bundleArchive(broken, "build-fails"), "build-fails");
  const failedLog = await bundleLog(failed.watch.row.deploymentId, "build-fails");
  const afterFail = ok(await call("GET", "application.one", { applicationId }));
  const afterFailFixture = fx(afterFail, APP_KEEP, "after-build-fails");
  const failWatch = await watchRollout({
    appName,
    host,
    since: failed.sent,
    done: () => false,
    timeoutMs: 15_000,
  });
  const redeploy = await sendDeploy(app, "application.redeploy", "redeploy-after-fail");
  const redeployLog = await bundleLog(redeploy.watch.row.deploymentId, "redeploy-after-fail");
  const stillGood = await traefikGet(host);
  note(
    "Failure shapes",
    "A Dockerfile with `RUN exit 1`",
    `After bundle \`${good}\` ran (alone and served after ${seconds(settled.ms)}), an archive with \`RUN exit 1\` made ${watchText(failed.watch)}; ${logText(failedLog)}. \`application.one\` then read \`applicationStatus\` ${code(field(afterFail.body, "applicationStatus"))} (${afterFailFixture}). Over 15 s from the upload: ${timelineText(failWatch.timeline)}. A following \`application.redeploy\` made ${watchText(redeploy.watch)}; ${logText(redeployLog)}; Traefik then answered ${httpText(stillGood)}.`,
  );
  row(
    "E8",
    "An archive whose Dockerfile fails to build: the row's status, whether the previous container keeps serving, and `applicationStatus`.",
    `Row ${code(failed.watch.row.status)}; the previous container kept serving: ${yesNo(failWatch.timeline.every((tick) => tick.text.includes(`HTTP 200 ${good}`)))}; \`applicationStatus\` ${code(field(afterFail.body, "applicationStatus"))}. The stored code is now the broken archive, so a redeploy fails too (${code(redeploy.watch.row.status)}).`,
    "live and source",
    `${watchText(failed.watch)}; ${logText(failedLog)}; 15 s after: ${timelineText(failWatch.timeline)} (${afterFailFixture}). Redeploy: ${watchText(redeploy.watch)}. From source: \`deployApplication\` marks the row and the application \`error\` when the build command fails and never reaches \`mechanizeDockerContainer\`, so the service keeps its task; \`unzipDrop\` already replaced the code before the job ran.`,
  );

  // A server that exits at once.
  const crash = suffix();
  const crashed = await sendUpload(app, bundleArchive(crash, "crashes"), "crashes");
  const atDone = ok(await call("GET", "application.one", { applicationId }));
  const atDoneFixture = fx(atDone, APP_KEEP, "crashes-row-final");
  const crashWatch = await watchRollout({
    appName,
    host,
    since: crashed.sent,
    done: () => false,
    timeoutMs: 45_000,
    extra: async () => {
      const one = await call("GET", "application.one", { applicationId });

      return `app ${String(field(one.body, "applicationStatus"))}, ${(await taskStates(appName)).text}, update ${await updateState()}`;
    },
  });
  const crashTasks = await taskStates(appName, "crashes");
  const crashPs = await call("GET", "docker.getContainersByAppNameMatch", { appName });
  const crashPsFixture = fx(crashPs, CONTAINER_LIST_KEEP, "crashes");
  const crashRunning = await runningContainers(appName, "crashes");
  const crashService = await call("GET", "docker.getConfig", { containerId: serviceId });
  const crashServiceFixture = fx(crashService, APP_NAME_KEEP, "crashes-service");
  const afterCrash = ok(await call("GET", "application.one", { applicationId }));
  const afterCrashFixture = fx(afterCrash, APP_KEEP, "after-crashes");
  const crashLog = await bundleLog(crashed.watch.row.deploymentId, "crashes");
  const psStates = asArray(crashPs.body).map((item) => String(field(item, "status")));
  note(
    "Failure shapes",
    "A server that exits at once",
    `An archive whose \`CMD\` is \`node -e "process.exit(3)"\` (bundle \`${crash}\`), uploaded onto the running bundle \`${good}\`, made ${watchText(crashed.watch)}; ${logText(crashLog)}. At the row's end \`applicationStatus\` read ${code(field(atDone.body, "applicationStatus"))} (${atDoneFixture}). Over 45 s from the upload: ${timelineText(crashWatch.timeline, 20)}. At the end: tasks ${crashTasks.text}, errors ${list(crashTasks.errors.map(code))} (${crashTasks.fixture ?? ""}); \`docker ps -a\` statuses ${list(psStates.map(code))} (${crashPsFixture}); running container(s) ${bundlesText(crashRunning.containers)} (${list([...crashRunning.fixtures])}); \`docker.getConfig\` with the service id, read through a task, said update state ${code(field(crashService.body, "UpdateStatus", "State"))} and \`ForceUpdate\` ${code(field(crashService.body, "Spec", "TaskTemplate", "ForceUpdate"))} (${crashServiceFixture}); \`applicationStatus\` ${code(field(afterCrash.body, "applicationStatus"))} (${afterCrashFixture}).`,
  );
  row(
    "E9",
    "An archive whose server exits at once: what the row and the application status say, and what the docker reads show.",
    `Row ${code(crashed.watch.row.status)} and \`applicationStatus\` ${code(field(afterCrash.body, "applicationStatus"))} while every new task exits. Swarm rolled back (update state ${code(field(crashService.body, "UpdateStatus", "State"))}), yet the old bundle was served only until ${seconds(crashWatch.lastServed.get(good))}: the restored spec names the same tag. The crashing bundle was seen running at ${seconds(crashWatch.firstRunning.get(crash))}; at the end running ${bundlesText(crashRunning.containers)}, HTTP ${httpText(crashWatch.http)}, and only the task list (\`docker.getServiceContainersByAppName\`) shows the failures.`,
    "live and source",
    `${watchText(crashed.watch)}. Timeline: ${timelineText(crashWatch.timeline, 20)}. Tasks at the end: ${crashTasks.text}, errors ${list(crashTasks.errors.map(code))} (${crashTasks.fixture ?? ""}). From source: \`mechanizeDockerContainer\` updates the service and waits at most 3 s for a task that cannot be placed; a task that starts and exits is not an error, so the row and the application are \`done\`. Swarm's \`FailureAction: "rollback"\` restores the previous spec, but that spec names the same tag \`<appName>:latest\`, which now points at the crashing image.`,
  );
};

// ---------------------------------------------------------------------------
// The API layer under src/api, its requests sent through the guard.

/** Requests the API layer sent, by operation. */
const apiRequests = new Map<string, number>();

/** The fields of a request body the guard reads: JSON, or the text fields of a form. */
const requestFields = (body: unknown): Record<string, unknown> => {
  if (body instanceof FormData) {
    return Object.fromEntries([...body.entries()].filter(([, value]) => typeof value === "string"));
  }
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : undefined;
  const parsed = text === undefined ? undefined : parseJson(text);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
};

/** `fetch` for the SDK: the panel only, writes only as the guard allows, each one counted. */
const guardedFetch: typeof globalThis.fetch = async (input, init) => {
  if (input instanceof Request) throw new Error("refusing a request the guard cannot read.");
  const url = new URL(input);
  if (url.origin !== record.origin) throw new Error("refusing a request to another origin.");
  const operation = url.pathname.replace(/^\/api\//, "");
  if ((init?.method ?? "GET").toUpperCase() !== "GET") guard(operation, requestFields(init?.body));
  apiRequests.set(operation, (apiRequests.get(operation) ?? 0) + 1);
  return globalThis.fetch(input, init);
};

const apiLayer = Layer.mergeAll(
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { redirect: "error" }),
  CredentialsFromEnv,
);

/** Run a function of the API layer against the panel. */
const api = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof apiLayer>>): Promise<A> =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(FetchHttpClient.Fetch, guardedFetch),
      Effect.provide(apiLayer),
    ),
  );

// ---------------------------------------------------------------------------
// Part: e2e. The generated Service archive of a program built on the Service
// bootstrap (probes/runtime-service/), bundled and packaged by
// src/internal/ServiceBundle.ts, uploaded and read back through src/api.

const SERVICE_PROGRAMS = join(PROBES_DIR, "runtime-service");
const FULL_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

interface BuiltProgram {
  readonly program: ServiceProgram;
  readonly ms: number;
}

const buildProgram = async (file: string): Promise<BuiltProgram> => {
  const started = Date.now();
  const program = await Effect.runPromise(
    bundleServiceProgram(join(SERVICE_PROGRAMS, file)).pipe(Effect.provide(NodeServices.layer)),
  );
  return { program, ms: Date.now() - started };
};

const programText = (built: BuiltProgram): string =>
  `${built.program.files.map((file) => `\`${file.path}\` (${file.size} bytes)`).join(", ")}; ZIP ${built.program.archive.byteLength} bytes; ${built.program.modules.length} modules; bundled in ${seconds(built.ms)}`;

/** Upload an archive through `ApplicationApi.dropDeployment` and follow the row it queues. */
const uploadArchive = async (app: App, archive: Uint8Array, label: string) => {
  const known = await rowIds(app.applicationId);
  const before = apiRequests.get("application.dropDeployment") ?? 0;
  const sent = Date.now();
  const accepted = await api(
    ApplicationApi.dropDeployment({ applicationId: app.applicationId, zip: archive }),
  );
  const requests = (apiRequests.get("application.dropDeployment") ?? 0) - before;
  const watch = await watchRow({ applicationId: app.applicationId, known, since: sent, label });
  await rememberBuild(app.appName);
  return { sent, accepted, requests, watch, done: sent + watch.finished };
};

const uploadText = (upload: Awaited<ReturnType<typeof uploadArchive>>): string =>
  `\`application.dropDeployment\` answered ${code(upload.accepted)} after ${upload.requests} HTTP request(s) and made ${watchText(upload.watch)}`;

/** What a deployment's log shows of the build, as counts and booleans. */
const buildLog = async (deploymentId: string, label: string) => {
  const exchange = ok(await call("GET", "deployment.readLogs", { deploymentId }));
  const log = (typeof exchange.body === "string" ? exchange.body : "")
    .replaceAll(ESCAPE, "")
    .replace(COLOUR, "");
  const summary = {
    lines: log.split("\n").filter((line) => line.trim() !== "").length,
    buildCompleted: log.includes("Docker build completed"),
    buildFailed: log.includes("Docker build failed"),
    dockerignoreLoaded: /load \.dockerignore/.test(log),
    transfers: [...log.matchAll(/transferring (context|dockerfile): ([0-9.]+ ?[kMG]?B)/g)].map(
      (match) => `${match[1]} ${match[2]}`,
    ),
    cachedSteps: (log.match(/\bCACHED\b/g) ?? []).length,
    baseLayersExtracted: /extracting sha256:/.test(log),
  };
  return { ...summary, fixture: fx(withBody(exchange, summary), VALUE_KEEP, label) };
};

const buildLogText = (log: Awaited<ReturnType<typeof buildLog>>): string =>
  `build completed: ${yesNo(log.buildCompleted)}, failed: ${yesNo(log.buildFailed)}, \`.dockerignore\` loaded: ${yesNo(log.dockerignoreLoaded)}, transfers ${list(log.transfers.map(code))}, ${log.cachedSteps} step(s) \`CACHED\`, base layers extracted: ${yesNo(log.baseLayersExtracted)} (${log.fixture})`;

/** One reading of the Swarm service, its containers and tasks, the application and Traefik. */
interface Sample {
  /** Milliseconds from the moment the watch counts from. */
  readonly ms: number;
  readonly containers: ReadonlyArray<DockerApi.ServiceContainer>;
  /** Tasks whose desired state is running. */
  readonly running: ReadonlyArray<DockerApi.Task>;
  readonly failedTasks: number;
  readonly service: DockerApi.Service | undefined;
  readonly applicationStatus: string;
  readonly http: HttpAnswer;
}

const servedVersion = (item: HttpAnswer): string | undefined => {
  const version = reported(item, "version");
  return item.status === 200 && typeof version === "string" ? version : undefined;
};

/** Read everything once, the reads in parallel. */
const takeSample = async (
  app: App,
  host: string,
  since: number,
  serviceId: string | undefined,
): Promise<Sample> => {
  const ms = Date.now() - since;
  const [containers, tasks, resolved, detail, http] = await Promise.all([
    api(DockerApi.listRunningSwarmContainers(app.appName, DockerApi.LOCAL)).then(async (listed) => {
      const inspected: Array<DockerApi.ServiceContainer> = [];
      for (const item of listed) {
        const container = await api(
          DockerApi.inspectServiceContainer(item.containerId, DockerApi.LOCAL),
        );
        if (container !== undefined) inspected.push(container);
      }
      return inspected;
    }),
    api(DockerApi.tasks(app.appName, DockerApi.LOCAL)),
    api(
      DockerApi.resolveService(
        {
          applicationId: app.applicationId,
          appName: app.appName,
          neverDeployed: false,
          ...(serviceId === undefined ? {} : { serviceId }),
        },
        DockerApi.LOCAL,
      ),
    ),
    api(ApplicationApi.serviceDetail(app.applicationId)),
    traefikGet(host, "/", 2_000),
  ]);
  return {
    ms,
    containers,
    running: tasks.filter((task) => task.desired === "running"),
    failedTasks: tasks.filter((task) => task.state === "failed" || task.state === "rejected")
      .length,
    service: resolved._tag === "Found" ? resolved.service : undefined,
    applicationStatus: detail.applicationStatus,
    http,
  };
};

/** Sample every half second, after each reading, until `until` holds or the time runs out. */
const watchSamples = async (input: {
  readonly app: App;
  readonly host: string;
  readonly since: number;
  readonly until: (sample: Sample) => boolean;
  readonly timeoutMs: number;
}): Promise<{ samples: ReadonlyArray<Sample>; last: Sample; done: boolean }> => {
  const samples: Array<Sample> = [];
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    const sample = await takeSample(
      input.app,
      input.host,
      input.since,
      samples.findLast((item) => item.service !== undefined)?.service?.id,
    );
    samples.push(sample);
    const done = input.until(sample);
    if (done || Date.now() > deadline) return { samples, last: sample, done };
    await sleep(POLL_MS);
  }
};

const firstAt = (samples: ReadonlyArray<Sample>, test: (sample: Sample) => boolean) =>
  samples.find(test)?.ms;
const lastAt = (samples: ReadonlyArray<Sample>, test: (sample: Sample) => boolean) =>
  samples.findLast(test)?.ms;

const sampleText =
  (names: ReadonlyMap<string, string>) =>
  (sample: Sample): string => {
    const version = servedVersion(sample.http);
    const containers = sample.containers
      .map(
        (container) =>
          `${names.get(container.bundle ?? "") ?? "unknown"} ${container.health ?? "no health"}`,
      )
      .toSorted();
    const tasks = sample.running.map((task) => task.state).toSorted();
    return [
      `containers ${containers.join(" + ") || "none"}`,
      `tasks ${tasks.join(" + ") || "none"}${sample.failedTasks > 0 ? ` (${sample.failedTasks} failed)` : ""}`,
      `update ${sample.service?.updateState ?? "none"}`,
      `app ${sample.applicationStatus}`,
      `HTTP ${sample.http.status}${version === undefined ? "" : ` ${version}`}`,
    ].join(", ");
  };

const samplesText = (
  names: ReadonlyMap<string, string>,
  samples: ReadonlyArray<Sample>,
  limit = 14,
): string => {
  const ticks: Array<Tick> = [];
  for (const sample of samples) {
    const text = sampleText(names)(sample);
    if (ticks.at(-1)?.text !== text) ticks.push({ ms: sample.ms, text });
  }
  return timelineText(ticks, limit);
};

const isoTime = (value: unknown): number | undefined => {
  const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isNaN(time) || time <= 0 ? undefined : time;
};

/** `ms` as a time after or before `event`. */
const offset = (ms: number | undefined, event: string): string =>
  ms === undefined
    ? `at an unknown time relative to ${event}`
    : `${seconds(Math.abs(ms))} ${ms < 0 ? "before" : "after"} ${event}`;

const between = (from: number | undefined, to: number | undefined): number | undefined =>
  from === undefined || to === undefined ? undefined : to - from;

/**
 * A container's status, exit code, and its start, finish and first passing
 * health check by the server's clock. Docker keeps the last five checks, so
 * the first passing one is a bound unless read soon after the container
 * turns healthy.
 */
const containerClock = async (containerId: string) => {
  const exchange = await call("GET", "docker.getConfig", { containerId });
  const state = field(exchange.body, "State");
  const checks = asArray(field(state, "Health", "Log"));
  const passing = checks
    .filter((check) => field(check, "ExitCode") === 0)
    .map((check) => isoTime(field(check, "End")))
    .filter((time) => time !== undefined);
  return {
    status: field(state, "Status"),
    exitCode: field(state, "ExitCode"),
    startedAt: isoTime(field(state, "StartedAt")),
    finishedAt: isoTime(field(state, "FinishedAt")),
    firstPassingCheck: passing.length === 0 ? undefined : Math.min(...passing),
  };
};

/** The Swarm service's update status by the server's clock. */
const serviceUpdate = async (serviceId: string, label: string) => {
  const exchange = ok(await call("GET", "docker.getConfig", { containerId: serviceId }));
  return {
    state: field(exchange.body, "UpdateStatus", "State"),
    startedAt: isoTime(field(exchange.body, "UpdateStatus", "StartedAt")),
    completedAt: isoTime(field(exchange.body, "UpdateStatus", "CompletedAt")),
    fixture: fx(
      exchange,
      [
        "$.UpdateStatus.State",
        "$.UpdateStatus.StartedAt",
        "$.UpdateStatus.CompletedAt",
        "$.Spec.TaskTemplate.ForceUpdate",
        "$.Spec.TaskTemplate.ContainerSpec.Healthcheck",
        "$.Spec.UpdateConfig",
      ],
      label,
    ),
  };
};

const distinct = <A>(items: ReadonlyArray<A>): ReadonlyArray<A> => [...new Set(items)];

const e2ePart = async (): Promise<void> => {
  // Bundle the three programs before anything is sent.
  const a = await buildProgram("version-a.ts");
  const b = await buildProgram("version-b.ts");
  const failing = await buildProgram("fails.ts");
  const built = [a, b, failing];
  const names = new Map([
    [a.program.hash, "A"],
    [b.program.hash, "B"],
    [failing.program.hash, "fail"],
  ]);
  const sdkInBundle = built.some((item) =>
    item.program.modules.some((id) => id.includes("@distilled.cloud")),
  );
  const archivesFixture = ownFixture("archives", {
    files: a.program.files.map((file) => file.path),
    hashesDistinct: names.size === 3,
    archiveBytes: built.map((item) => item.program.archive.byteLength),
    payloadBytes: built.map(
      (item) => item.program.files.find((file) => file.path === "payload/index.mjs")?.size,
    ),
    modules: built.map((item) => item.program.modules.length),
    sdkInBundle,
    baseImageIsProbeImage: SERVICE_BASE_IMAGE === NODE_IMAGE,
    healthCheck: SERVICE_HEALTH_CHECK,
    bundleMs: built.map((item) => item.ms),
  });
  note(
    "Generated Service archive",
    "The archives",
    `Built by \`bundleServiceProgram\` from \`probes/runtime-service/version-a.ts\`, \`version-b.ts\` and \`fails.ts\`. A: ${programText(a)}. B: ${programText(b)}. fail: ${programText(failing)}. Three distinct hashes: ${yesNo(names.size === 3)}; an SDK module in a bundle: ${yesNo(sdkInBundle)}; the base image is the one the earlier parts built: ${yesNo(SERVICE_BASE_IMAGE === NODE_IMAGE)} (${archivesFixture}).`,
  );

  const { environmentId } = await createProject("e2e");
  const app = await createApp(environmentId, "e2e");
  const { applicationId, appName } = app;
  const env = [
    `PORT=${APP_PORT}`,
    `ALCHEMY_STACK_NAME=${PREFIX}e2e`,
    "ALCHEMY_STAGE=probe",
    "ALCHEMY_PHASE=runtime",
    `${CANARY_NAME}=${makeCanary()}`,
  ].join("\n");
  const created = await api(ApplicationApi.serviceDetail(applicationId));
  await api(
    ApplicationApi.update({
      applicationId,
      buildType: "dockerfile",
      dockerfile: "Dockerfile",
      dockerContextPath: null,
      dockerBuildStage: null,
      createEnvFile: false,
      env: Redacted.make(env),
    }),
  );
  const configured = await api(ApplicationApi.serviceDetail(applicationId));
  const envAsSent = configured.env !== null && Redacted.value(configured.env) === env;
  const configuredFixture = ownFixture("application.serviceDetail.configured", {
    createEnvFileAtCreate: created.createEnvFile,
    createEnvFile: configured.createEnvFile,
    buildType: configured.buildType,
    dockerfile: configured.dockerfile,
    envAsSent,
    hasHealthCheckSwarm: configured.hasHealthCheckSwarm,
    hasBuildArgs: configured.hasBuildArgs,
    hasBuildSecrets: configured.hasBuildSecrets,
    updateRequests: apiRequests.get("application.update") ?? 0,
  });
  const host = await addDomain(applicationId, APP_PORT);
  const domainId = domainIds.get(host);

  try {
    // Upload A: the build, the container, its health and the route.
    const upA = await uploadArchive(app, a.program.archive, "upload-a");
    const logA = await buildLog(upA.watch.row.deploymentId, "upload-a");
    const afterA = await api(ApplicationApi.serviceDetail(applicationId));
    const isA = (container: DockerApi.ServiceContainer) => container.bundle === a.program.hash;
    const settledA = await watchSamples({
      app,
      host,
      since: upA.done,
      until: (sample) =>
        sample.containers.length === 1 &&
        sample.containers.every((container) => isA(container) && container.health === "healthy") &&
        servedVersion(sample.http) === VERSION_A,
      timeoutMs: 180_000,
    });
    const samplesA = settledA.samples;
    const containerA = settledA.last.containers.find(isA);
    const serviceA = settledA.last.service;
    const specA =
      containerA?.taskId === undefined
        ? undefined
        : await api(DockerApi.taskSpec(containerA.taskId, DockerApi.LOCAL));
    const runningA = settledA.last.running;
    const join = {
      labelIsArchiveHash: containerA?.bundle === a.program.hash,
      imageIdFull: IMAGE_ID.test(containerA?.image ?? ""),
      containerIdFull: FULL_ID.test(containerA?.id ?? ""),
      ownerLabelIsApplication: containerA?.applicationId === applicationId,
      serviceNameIsAppName: containerA?.serviceName === appName,
      containerServiceIsResolvedService:
        containerA?.serviceId !== undefined && containerA.serviceId === serviceA?.id,
      taskSpecServiceIsContainerService:
        specA !== undefined && specA.serviceId === containerA?.serviceId,
      oneRunningTaskIsContainerTask:
        runningA.length === 1 && containerA?.taskId?.startsWith(runningA[0]!.taskId) === true,
      taskForceUpdateIsServiceForceUpdate:
        specA !== undefined && specA.forceUpdate === serviceA?.forceUpdate,
    };
    const healthCheckOverride = serviceA?.settings.healthCheck !== undefined;
    const joinFixture = ownFixture("join.upload-a", {
      ...join,
      serviceHealthCheckOverride: healthCheckOverride,
      restartCount: containerA?.restartCount,
    });
    const reportA = settledA.last.http;
    const reportFixture = ownFixture("report.upload-a", {
      status: reportA.status,
      version: reported(reportA, "version"),
      user: reported(reportA, "user"),
      canary: reported(reportA, "canary"),
      appDotenv: reported(reportA, "appDotenv"),
      cwd: reported(reportA, "cwd"),
      dotenvUnderCwd: reported(reportA, "dotenvUnderCwd"),
    });
    const healthA = (sample: Sample) => sample.containers.find(isA)?.health;
    const healthSeen = distinct(samplesA.map(healthA).filter((item) => item !== undefined));
    const taskWhileStarting = distinct(
      samplesA
        .filter((sample) => healthA(sample) === "starting")
        .flatMap((sample) => sample.running.map((task) => task.state)),
    );
    const healthWhileTaskRunning = distinct(
      samplesA
        .filter((sample) => sample.running.some((task) => task.state === "running"))
        .map((sample) => healthA(sample) ?? "no container"),
    );
    const healthyA = firstAt(samplesA, (sample) => healthA(sample) === "healthy");
    const servedA = firstAt(samplesA, (sample) => servedVersion(sample.http) === VERSION_A);
    const servedBeforeHealthy = samplesA.some(
      (sample) => servedVersion(sample.http) === VERSION_A && healthA(sample) !== "healthy",
    );
    const buildMsA = between(isoTime(upA.watch.row.startedAt), isoTime(upA.watch.row.finishedAt));
    const timesA = ownFixture("times.upload-a", {
      buildMs: buildMsA,
      uploadToRowDoneMs: upA.watch.finished,
      rowDoneToListedMs: firstAt(samplesA, (sample) => sample.containers.some(isA)),
      rowDoneToHealthyMs: healthyA,
      rowDoneTo200Ms: servedA,
      healthSeen,
      taskStatesWhileHealthStarting: taskWhileStarting,
      healthWhileTaskRunning,
      servedBeforeHealthy,
      settled: settledA.done,
      samples: samplesA.length,
    });
    note(
      "Generated Service archive",
      "Upload A",
      `\`createEnvFile\` ${code(configured.createEnvFile)} through \`application.update\` before the upload (${configuredFixture}). ${uploadText(upA)}; ${buildLogText(logA)}. Afterwards \`sourceType\` ${code(afterA.sourceType)}, \`createEnvFile\` ${code(afterA.createEnvFile)}. From the row's end: ${samplesText(names, samplesA)} (${timesA}).`,
    );

    // Upload B: only the version string changes.
    const upB = await uploadArchive(app, b.program.archive, "upload-b");
    const logB = await buildLog(upB.watch.row.deploymentId, "upload-b");
    const isB = (container: DockerApi.ServiceContainer) => container.bundle === b.program.hash;
    const settledB = await watchSamples({
      app,
      host,
      since: upB.done,
      until: (sample) =>
        sample.containers.length === 1 &&
        sample.containers.every((container) => isB(container) && container.health === "healthy") &&
        servedVersion(sample.http) === VERSION_B &&
        sample.service?.updateState === "completed",
      timeoutMs: 180_000,
    });
    const samplesB = settledB.samples;
    const containerB = settledB.last.containers.find(isB);
    const serviceB = settledB.last.service;
    const clockOldA = containerA === undefined ? undefined : await containerClock(containerA.id);
    const clockB = containerB === undefined ? undefined : await containerClock(containerB.id);
    const updateB =
      serviceB === undefined ? undefined : await serviceUpdate(serviceB.id, "upload-b");
    const lastRunningA = lastAt(samplesB, (sample) => sample.containers.some(isA));
    const switchB = {
      uploadToRowDoneMs: upB.watch.finished,
      rowDoneToBListedMs: firstAt(samplesB, (sample) => sample.containers.some(isB)),
      rowDoneToBHealthyMs: firstAt(samplesB, (sample) =>
        sample.containers.some((container) => isB(container) && container.health === "healthy"),
      ),
      rowDoneToALastSeenMs: lastRunningA,
      rowDoneToAGoneMs: firstAt(
        samplesB,
        (sample) => lastRunningA !== undefined && sample.ms > lastRunningA,
      ),
      rowDoneToALastServedMs: lastAt(
        samplesB,
        (sample) => servedVersion(sample.http) === VERSION_A,
      ),
      rowDoneToBFirstServedMs: firstAt(
        samplesB,
        (sample) => servedVersion(sample.http) === VERSION_B,
      ),
      rowDoneToCompletedSeenMs: firstAt(
        samplesB,
        (sample) => sample.service?.updateState === "completed",
      ),
      oldExitCode: clockOldA?.exitCode,
      oldStatus: clockOldA?.status,
      serverBHealthyToAExitMs: between(clockB?.firstPassingCheck, clockOldA?.finishedAt),
      serverBStartToAExitMs: between(clockB?.startedAt, clockOldA?.finishedAt),
      serverUpdateMs: between(updateB?.startedAt, updateB?.completedAt),
      serverAExitToUpdateCompletedMs: between(clockOldA?.finishedAt, updateB?.completedAt),
      updateState: updateB?.state,
      labelChanged: containerB !== undefined && containerB.bundle !== containerA?.bundle,
      labelIsArchiveHash: containerB?.bundle === b.program.hash,
      imageIdChanged: containerB !== undefined && containerB.image !== containerA?.image,
      imageIdFull: IMAGE_ID.test(containerB?.image ?? ""),
      sameService: serviceB !== undefined && serviceB.id === serviceA?.id,
      forceUpdateRaisedBy:
        serviceB === undefined || serviceA === undefined
          ? undefined
          : serviceB.forceUpdate - serviceA.forceUpdate,
      settled: settledB.done,
    };
    const switchFixture = ownFixture("times.upload-b", switchB);
    note(
      "Generated Service archive",
      "Upload B",
      `${uploadText(upB)}; ${buildLogText(logB)}. From the row's end: ${samplesText(names, samplesB)}. Swarm update ${code(updateB?.state)} (${updateB?.fixture ?? ""}; ${switchFixture}).`,
    );

    // A third upload, of B's exact bytes.
    const bootB = reported(settledB.last.http, "boot");
    const upB2 = await uploadArchive(app, b.program.archive, "re-upload-b");
    const logB2 = await buildLog(upB2.watch.row.deploymentId, "re-upload-b");
    const settledB2 = await watchSamples({
      app,
      host,
      since: upB2.done,
      until: (sample) =>
        sample.containers.length === 1 &&
        sample.containers.every(
          (container) =>
            isB(container) && container.health === "healthy" && container.id !== containerB?.id,
        ) &&
        servedVersion(sample.http) === VERSION_B &&
        reported(sample.http, "boot") !== bootB &&
        sample.service?.updateState === "completed",
      timeoutMs: 120_000,
    });
    const containerB2 = settledB2.last.containers[0];
    const reupload = {
      uploadToRowDoneMs: upB2.watch.finished,
      labelSame: containerB2?.bundle === containerB?.bundle,
      imageIdSame: containerB2 !== undefined && containerB2.image === containerB?.image,
      containerReplaced: containerB2 !== undefined && containerB2.id !== containerB?.id,
      processRestarted:
        servedVersion(settledB2.last.http) === VERSION_B &&
        reported(settledB2.last.http, "boot") !== bootB,
      rowDoneToNewHealthyMs: settledB2.done ? settledB2.last.ms : undefined,
      cachedSteps: logB2.cachedSteps,
    };
    const reuploadFixture = ownFixture("times.re-upload-b", reupload);
    note(
      "Generated Service archive",
      "B's bytes again",
      `${uploadText(upB2)}; ${buildLogText(logB2)}. From the row's end: ${samplesText(names, settledB2.samples)} (${reuploadFixture}).`,
    );

    // A running process whose health check starts failing.
    const victim = settledB2.last.containers[0];
    const isVictim = (container: DockerApi.ServiceContainer) => container.id === victim?.id;
    const closing = await traefikGet(host, "/close-listener");
    const unhealthy = await watchSamples({
      app,
      host,
      since: Date.now(),
      until: (sample) =>
        !sample.containers.some(isVictim) &&
        sample.containers.some((container) => isB(container) && container.health === "healthy"),
      timeoutMs: 90_000,
    });
    const victimClock = victim === undefined ? undefined : await containerClock(victim.id);
    const victimHealth = (sample: Sample) => sample.containers.find(isVictim)?.health;
    const replaced = {
      closeAnswer: closing.status,
      victimHealthSeen: distinct(
        unhealthy.samples.map(victimHealth).filter((item) => item !== undefined),
      ),
      toUnhealthyMs: firstAt(unhealthy.samples, (sample) => victimHealth(sample) === "unhealthy"),
      toVictimGoneMs: firstAt(unhealthy.samples, (sample) => !sample.containers.some(isVictim)),
      toReplacementHealthyMs: unhealthy.done ? unhealthy.last.ms : undefined,
      victimExitCode: victimClock?.exitCode,
      victimStatus: victimClock?.status,
      replacementSameImage:
        unhealthy.last.containers.length === 1 &&
        unhealthy.last.containers[0]?.image === victim?.image,
      httpStatusesSeen: distinct(unhealthy.samples.map((sample) => sample.http.status)),
      failedTasksAtEnd: unhealthy.last.failedTasks,
      updateStateAtEnd: unhealthy.last.service?.updateState,
    };
    const replacedFixture = ownFixture("times.unhealthy", replaced);
    note(
      "Generated Service archive",
      "A running process whose health check fails",
      `\`/close-listener\` closed the listening socket of the B container (answer ${closing.status}); from then: ${samplesText(names, unhealthy.samples)} (${replacedFixture}).`,
    );

    // An archive whose program exits as it starts.
    const servingBefore = unhealthy.last.containers.filter(isB).map((container) => container.id);
    const upFail = await uploadArchive(app, failing.program.archive, "upload-fails");
    const logFail = await buildLog(upFail.watch.row.deploymentId, "upload-fails");
    const failWatch = await watchSamples({
      app,
      host,
      since: upFail.done,
      until: () => false,
      timeoutMs: 60_000,
    });
    const failSamples = failWatch.samples;
    const isFail = (container: DockerApi.ServiceContainer) =>
      container.bundle === failing.program.hash;
    const failService = failWatch.last.service;
    const failUpdate =
      failService === undefined ? undefined : await serviceUpdate(failService.id, "upload-fails");
    const failed = {
      rowStatus: upFail.watch.row.status,
      uploadToRowDoneMs: upFail.watch.finished,
      failContainerSeen: failSamples.some((sample) => sample.containers.some(isFail)),
      failHealthSeen: distinct(
        failSamples.flatMap((sample) =>
          sample.containers.filter(isFail).map((container) => container.health ?? "none"),
        ),
      ),
      taskStatesSeen: distinct(
        failSamples.flatMap((sample) => sample.running.map((task) => task.state)),
      ),
      failedTasksAtEnd: failWatch.last.failedTasks,
      updateStatesSeen: distinct(
        failSamples.map((sample) => sample.service?.updateState ?? "none"),
      ),
      applicationStatusesSeen: distinct(failSamples.map((sample) => sample.applicationStatus)),
      previousKeptRunning: failSamples.every((sample) =>
        sample.containers.some((container) => servingBefore.includes(container.id)),
      ),
      previousKeptServing: failSamples.every((sample) => servedVersion(sample.http) === VERSION_B),
      lastServedBMs: lastAt(failSamples, (sample) => servedVersion(sample.http) === VERSION_B),
      httpStatusesSeen: distinct(failSamples.map((sample) => sample.http.status)),
      serverUpdateState: failUpdate?.state,
      samples: failSamples.length,
    };
    const failedFixture = ownFixture("times.upload-fails", failed);
    note(
      "Generated Service archive",
      "An archive whose program fails at startup",
      `${uploadText(upFail)}; ${buildLogText(logFail)}. Over 60 s from the row's end: ${samplesText(names, failSamples, 20)} (${failUpdate?.fixture ?? ""}; ${failedFixture}).`,
    );

    // After the rollback, the task of the container that still serves is replaced.
    const survivor = failWatch.last.containers.find(isB);
    const isSurvivor = (container: DockerApi.ServiceContainer) => container.id === survivor?.id;
    const reclosing = await traefikGet(host, "/close-listener");
    const afterRollback = await watchSamples({
      app,
      host,
      since: Date.now(),
      until: (sample) =>
        !sample.containers.some(isSurvivor) &&
        sample.containers.some((container) => container.health === "healthy"),
      timeoutMs: 60_000,
    });
    const serviceImage = failService?.image ?? "";
    const replacedAfterRollback = {
      closeAnswer: reclosing.status,
      serviceImageNamesApp: serviceImage.split(/[:@]/)[0] === appName,
      serviceImagePinnedByDigest: serviceImage.includes("@sha256:"),
      survivorGoneMs: firstAt(
        afterRollback.samples,
        (sample) => !sample.containers.some(isSurvivor),
      ),
      replacementsSeen: distinct(
        afterRollback.samples.flatMap((sample) =>
          sample.containers
            .filter((container) => !isSurvivor(container))
            .map((container) => names.get(container.bundle ?? "") ?? "unknown"),
        ),
      ),
      replacementHealthyMs: afterRollback.done ? afterRollback.last.ms : undefined,
      failedTasksBefore: failWatch.last.failedTasks,
      failedTasksAtEnd: afterRollback.last.failedTasks,
      httpStatusesSeen: distinct(afterRollback.samples.map((sample) => sample.http.status)),
      lastServedBMs: lastAt(
        afterRollback.samples,
        (sample) => servedVersion(sample.http) === VERSION_B,
      ),
      updateStateAtEnd: afterRollback.last.service?.updateState,
    };
    const afterRollbackFixture = ownFixture("times.after-rollback", replacedAfterRollback);
    note(
      "Generated Service archive",
      "The surviving container's health check fails after the rollback",
      `After the rollback the service image names the application: ${yesNo(replacedAfterRollback.serviceImageNamesApp)}, pinned by digest: ${yesNo(replacedAfterRollback.serviceImagePinnedByDigest)}. \`/close-listener\` on the B container that kept serving (answer ${reclosing.status}); from then: ${samplesText(names, afterRollback.samples, 20)} (${afterRollbackFixture}).`,
    );

    row(
      "F1",
      "Does the generated archive build on the server (its Dockerfile, the `.dockerignore` that denies `*` then allows `!payload/...`, the pinned Node image), does the bundle start as the `node` user, and how long is a cold build?",
      upA.watch.row.status === "done" && logA.buildCompleted
        ? `Yes: row \`done\`, build completed; \`COPY payload/index.mjs\` found its file, so \`!payload/index.mjs\` re-included it after \`*\`. The process runs as ${code(reported(reportA, "user"))}. The first build of A took ${seconds(buildMsA)} (row start to end), the row was \`done\` ${seconds(upA.watch.finished)} after the upload; base layers extracted: ${yesNo(logA.baseLayersExtracted)}.`
        : "No: see evidence.",
      "live",
      `${uploadText(upA)}; ${buildLogText(logA)}; report ${reportFixture}; archives ${archivesFixture}.`,
    );
    row(
      "F2",
      "Does the container inspect show the bundle label equal to the archive's hash and a full image id, and do the task, container and service ids join?",
      Object.values(join).every((value) => value)
        ? "Yes: the label equals the hash, the image id is `sha256:` and 64 hex, the container id is full, the owner label is the application id, the container's service id is the service `resolveService` finds, the task spec names that service with the same ForceUpdate, and the one running task is the container's."
        : "Not all: see evidence.",
      "live",
      `${Object.entries(join)
        .map(([key, value]) => `${key} ${code(value)}`)
        .join(", ")} (${joinFixture}).`,
    );
    row(
      "F3",
      "Does `State.Health` appear and reach `healthy`, does Swarm honour the image HEALTHCHECK with no `healthCheckSwarm` (does a task stay `starting` until healthy), and how long from row `done` to healthy?",
      `Health seen: ${list(healthSeen.map(code))}; healthy ${seconds(healthyA)} after row \`done\`. Task states while health read \`starting\`: ${list(taskWhileStarting.map(code))}; health whenever a task read \`running\`: ${list(healthWhileTaskRunning.map(code))}. The service spec overrides the health check: ${yesNo(healthCheckOverride)}; \`healthCheckSwarm\` set: ${yesNo(configured.hasHealthCheckSwarm)}.`,
      "live",
      `${samplesText(names, samplesA)} (${timesA}, ${joinFixture}).`,
    );
    row(
      "F3-unhealthy",
      "Is a running task whose image health check fails replaced?",
      replaced.toVictimGoneMs !== undefined && replaced.toReplacementHealthyMs !== undefined
        ? `Yes: health read ${list(replaced.victimHealthSeen.map(code))}; \`unhealthy\` after ${seconds(replaced.toUnhealthyMs)}, the container gone after ${seconds(replaced.toVictimGoneMs)} (exit code ${code(replaced.victimExitCode)}), a new healthy container of the same image after ${seconds(replaced.toReplacementHealthyMs)}; HTTP statuses ${list(replaced.httpStatusesSeen.map(String))}.`
        : `Not within 90 s: health read ${list(replaced.victimHealthSeen.map(code))}.`,
      "live",
      `${samplesText(names, unhealthy.samples)} (${replacedFixture}).`,
    );
    row(
      "F4",
      "A 200 through Traefik with the Host header: the version route's answer and the time from row `done` to the first 200.",
      `${code(servedVersion(reportA))} after ${seconds(servedA)}; served before the container was healthy: ${yesNo(servedBeforeHealthy)}.`,
      "live",
      `${ROUTE}, path \`/\` (${reportFixture}, ${timesA}).`,
    );
    row(
      "F5",
      "A second archive that changes only the version string: the old container's exit time with the bootstrap handling SIGTERM, the label and image id change, and when Swarm's update reads completed.",
      `The old container exited with code ${code(switchB.oldExitCode)} ${offset(switchB.serverBHealthyToAExitMs, "B's first passing health check kept")} (server clock; ${offset(switchB.serverBStartToAExitMs, "B started")}); the probe last saw it running ${seconds(switchB.rowDoneToALastSeenMs)} and last served by it ${seconds(switchB.rowDoneToALastServedMs)} after row \`done\`. Label changed: ${yesNo(switchB.labelChanged)}, image id changed: ${yesNo(switchB.imageIdChanged)}. Update ${code(switchB.updateState)} ${offset(switchB.serverAExitToUpdateCompletedMs, "the old container exited")} and ${offset(switchB.serverUpdateMs, "the update started")}; the probe first read \`completed\` ${seconds(switchB.rowDoneToCompletedSeenMs)} after row \`done\`.`,
      "live",
      `${samplesText(names, samplesB)} (${switchFixture}, ${updateB?.fixture ?? ""}).`,
    );
    row(
      "F6",
      "A third upload of the second archive's exact bytes: is the label the same, the image id the same, and does the container restart?",
      `Label same: ${yesNo(reupload.labelSame)}; image id same: ${yesNo(reupload.imageIdSame)}; container replaced: ${yesNo(reupload.containerReplaced)}, new process: ${yesNo(reupload.processRestarted)} (${reupload.cachedSteps} build step(s) cached).`,
      "live",
      `${uploadText(upB2)}; ${samplesText(names, settledB2.samples)} (${reuploadFixture}).`,
    );
    row(
      "F7",
      "An archive whose program exits at once: what health, task state, Swarm update state and the row say over 60 s, and does the previous container keep serving?",
      `Row ${code(failed.rowStatus)}; a failing container seen running: ${yesNo(failed.failContainerSeen)}, its health ${list(failed.failHealthSeen.map(code))}; running-task states ${list(failed.taskStatesSeen.map(code))}, ${failed.failedTasksAtEnd} failed task(s) listed at the end; update states ${list(failed.updateStatesSeen.map(code))}; \`applicationStatus\` ${list(failed.applicationStatusesSeen.map(code))}. The previous container kept running: ${yesNo(failed.previousKeptRunning)}, kept serving B: ${yesNo(failed.previousKeptServing)}. The rolled-back service names the image by the application's tag, not a digest: ${yesNo(replacedAfterRollback.serviceImageNamesApp && !replacedAfterRollback.serviceImagePinnedByDigest)}; when that container's health check then failed, its replacements ran ${list(replacedAfterRollback.replacementsSeen.map(code))}, failed tasks went from ${replacedAfterRollback.failedTasksBefore} to ${replacedAfterRollback.failedTasksAtEnd}, ${replacedAfterRollback.replacementHealthyMs === undefined ? "no healthy replacement in 60 s" : `a healthy replacement after ${seconds(replacedAfterRollback.replacementHealthyMs)}`}, HTTP statuses ${list(replacedAfterRollback.httpStatusesSeen.map(String))}.`,
      "live",
      `${samplesText(names, failSamples, 20)} (${failedFixture}). After the rollback: ${samplesText(names, afterRollback.samples, 20)} (${afterRollbackFixture}).`,
    );
    row(
      "F8",
      "With `createEnvFile` false and one `canary-` env var, does the program see the variable, and does `/app/.env` or any `.env` under its working directory exist?",
      `Variable ${code(reported(reportA, "canary"))}; \`/app/.env\` exists: ${yesNo(reported(reportA, "appDotenv") === true)}; \`.env\` files under the working directory ${code(reported(reportA, "cwd"))}: ${code(reported(reportA, "dotenvUnderCwd"))}.`,
      "live",
      `\`createEnvFile\` at create ${code(created.createEnvFile)}, after \`application.update\` ${code(configured.createEnvFile)}, env read back as sent: ${yesNo(envAsSent)} (${configuredFixture}); report ${reportFixture}.`,
    );
  } finally {
    if (domainId !== undefined) await call("POST", "domain.delete", { domainId });
  }
};

// ---------------------------------------------------------------------------
// Notes and RESULTS.md.

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_NAMES: Record<Part, string> = {
  request: "Request format, errors, the static builder and a refused archive",
  dockerfile: "A Dockerfile at the archive root, env, later deploys and the database",
  nixpacks: "The same Node server built by nixpacks",
  identity: "Which upload runs: labels, image ids, the switch-over and a no-change re-upload",
  race: "Two uploads sent back to back",
  envfile: "The env file: `createEnvFile` and a Dockerfile that copies named files",
  failures: "A build that fails and a server that exits at once",
  e2e: "The generated Service archive on the server",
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
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "D6",
  "D7",
  "E8",
  "E9",
  "F1",
  "F2",
  "F3",
  "F3-unhealthy",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
];
const SECTION_ORDER = [
  "Request format and errors",
  "Static builder",
  "Dockerfile builder",
  "Nixpacks builder",
  "Networking",
  "Which upload runs",
  "Env file",
  "Failure shapes",
  "Generated Service archive",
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
    `Written by \`probes/runtime.ts\` (\`mise exec -- pnpm probes:runtime\`, or one part at a time with \`mise exec -- node probes/runtime.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}, self-hosted, no license. Parts run: ${runs === "" ? "none" : runs}. Every build ran on the Dokploy server: a static page, and a few-line Node server on \`${NODE_IMAGE}\` that answers every request with a fixed body, whether two env names are set (never their values) and the outcome of a TCP connect to each configured database host. Applications are named \`${PREFIX}*\` and reached only through Traefik at \`http://${TRAEFIK_HOST}:${TRAEFIK_PORT}\` with made-up \`.invalid\` hosts and \`https\` off. Env values and database passwords are made-up canaries, replaced with \`canary-<redacted>\` in fixtures; logs are kept only as line counts, a found or not found per canary, and a few build lines. The probe client sends only reads and an allowlist of writes that each name a project, application, database, volume or image this script made, and keeps their ids in a ledger outside the repository until they are removed. Row ids follow the questions: A for the uploaded archive, B for networking, C for telling which upload runs, D for the env file, E for failure shapes, F for the generated Service archive. Parts \`identity\`, \`race\`, \`envfile\` and \`failures\` upload a Dockerfile archive whose image carries the label \`${BUNDLE_LABEL}=<8 hex>\` and whose server answers with that bundle, a random id drawn at start, and whether \`/app/.env\` exists and how many lines it has, never its contents. Part \`e2e\` uploads instead the archive \`src/internal/ServiceBundle.ts\` generates for a program on the Service bootstrap (\`probes/runtime-service/\`), sends every request about it through the functions of \`src/api/\` behind the same guard, and records booleans, counts and durations; its times are read about once a second and count from when the probe saw the row final unless they say otherwise. Fixtures are under \`probes/fixtures/runtime/<part>/\`.`,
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
  identity: identityPart,
  race: racePart,
  envfile: envfilePart,
  failures: failuresPart,
  e2e: e2ePart,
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
