/**
 * Probe Dokploy's SSH keys, registries, certificates and servers. Writes
 * fixtures under `probes/fixtures/deps-a/<part>/` and the SSH key, registry,
 * certificate and server part of `probes/RESULTS.md`.
 *
 * Run with `mise exec -- pnpm probes:deps-a`, holding the shared live lock.
 * It refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY. Everything it creates is named `alchemy-test-deps-a-*`
 * and holds made-up keys and `canary-` passwords only.
 *
 * Each part runs on its own: pass part names (`ssh-key`, `registry`,
 * `certificate`, `server`) to run only those. A part saves its findings in
 * `notes.json` beside its fixtures, and every run rebuilds this script's part
 * of `RESULTS.md` from the notes of all parts.
 *
 * The registry part runs `registry:2` with basic auth as a raw Compose
 * service published on 30081, which the server's Docker daemon reaches as
 * `127.0.0.1:30081` and this machine reaches through the tunnel. The
 * certificate part runs a small Python checker published on 30080 that opens
 * TLS connections to Traefik on `dokploy-network` and lists the certificate
 * files Dokploy writes.
 */
import {
  type KeyObject,
  X509Certificate,
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { assertTestTarget } from "../test/guard.ts";
import {
  DEPS_A_HEADING,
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

const PARTS = ["ssh-key", "registry", "certificate", "server"] as const;
type Part = (typeof PARTS)[number];

/** Every name this script creates starts with this, so a later run can sweep leftovers. */
const PREFIX = "alchemy-test-deps-a-";
const DIR = join(FIXTURES_DIR, "deps-a");
const REGISTRY_IMAGE =
  "registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
/** Writes the registry's htpasswd file with bcrypt before the registry starts. */
const HTPASSWD_IMAGE = "httpd:2.4-alpine";
const PYTHON_IMAGE = "python:3.13-alpine";
const WHOAMI = "traefik/whoami:v1.11";
const WHOAMI_REPO = "traefik/whoami";
const WHOAMI_TAG = "v1.11";
/** Small public repository built with the `static` build type. */
const STATIC_URL = "https://github.com/mdn/beginner-html-site.git";
const STATIC_BRANCH = "main";
const HOST = "127.0.0.1";
const REGISTRY_PORT = 30081;
const CHECK_PORT = 30080;
const TRAEFIK_PORT = Number(process.env.DOKPLOY_TRAEFIK_TUNNEL_PORT ?? "13080");
/** The registry as the server's Docker daemon reaches it. */
const REGISTRY_URL = `${HOST}:${REGISTRY_PORT}`;
const REGISTRY_USER = "alchemy-test-user";
/** The repository the probe pushes itself, so a pull test does not depend on a Dokploy push. */
const SEED_REPO = "alchemy-test-seed/whoami";
const PRIVATE_IMAGE = `${REGISTRY_URL}/${SEED_REPO}:${WHOAMI_TAG}`;
/** Documentation address (RFC 5737): nothing answers there. */
const UNREACHABLE_IP = "192.0.2.10";
const MISSING_ID = `${PREFIX}missing-id`;
/** A deploy, a delete over SSH or a server removal can hold the request for a while. */
const LONG = { timeoutMs: 600_000 } as const;
const FINAL = new Set(["done", "error", "cancelled"]);

const record = await assertTestTarget({
  url: process.env.DOKPLOY_URL,
  apiKey: process.env.DOKPLOY_API_KEY,
});
const client = makeClient(record.origin, process.env.DOKPLOY_API_KEY ?? "");

// ---------------------------------------------------------------------------
// Calls, fixtures and notes.

/** Values to look for in every answer, by kind: made-up passwords and a line of each private key. */
const watched = new Map<string, string>();
/** For each kind of watched value, the operations whose answer held it. */
const plainAnswers = new Map<string, Set<string>>();
/** Every operation this part called. */
const called = new Set<string>();

const canary = (kind: string): string => {
  const value = makeCanary();
  watched.set(kind, value);
  return value;
};

/** A line from the middle of a PEM block; a JSON answer that holds the key holds this line. */
const pemNeedle = (pem: string): string => {
  const lines = pem.split("\n").filter((line) => line !== "" && !line.startsWith("-----"));
  return lines[Math.floor(lines.length / 2)] ?? pem;
};

/** Watch a private key and refuse any file that would hold it. */
const watchKey = (kind: string, pem: string): void => {
  const needle = pemNeedle(pem);
  watched.set(kind, needle);
  registerSecret(needle);
};

const call = async (
  method: Method,
  operation: string,
  input?: Record<string, unknown>,
  options?: { readonly timeoutMs?: number },
): Promise<Exchange> => {
  called.add(operation);
  const exchange = await client.call(method, operation, input, options);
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

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${printable(message.split("\n")[0] ?? "")}` : ""}.`,
    );
  }
  return exchange;
};

/** Request fields a fixture never records, with what it records instead. */
const REQUEST_PLACEHOLDERS: Record<string, string> = {
  privateKey: "<private key PEM>",
  certificateData: "<certificate PEM>",
  publicKey: "<public key>",
};

let currentPart: Part = "ssh-key";
const fixture = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  const request = Object.fromEntries(
    Object.entries(exchange.request).map(([key, value]) => [
      key,
      typeof value === "string" && value !== "" && key in REQUEST_PLACEHOLDERS
        ? REQUEST_PLACEHOLDERS[key]
        : value,
    ]),
  );
  writeFixture({ ...exchange, request }, keep, variant, join(DIR, currentPart));
  return `${currentPart}/${exchange.operation}${variant === undefined ? "" : `.${variant}`}.json`;
};
/** The same exchange with another body, for lists filtered to what this run made. */
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
/** A list answer reduced to the rows this script made. */
const ours = (exchange: Exchange, name: string): Exchange =>
  withBody(
    exchange,
    asArray(exchange.body).filter((item) => String(field(item, name)).startsWith(PREFIX)),
  );

let rows: Array<Row> = [];
let sections = new Map<string, Array<Item>>();
const note = (section: string, topic: string, evidence: string): void => {
  const items = sections.get(section) ?? [];
  items.push({ topic, evidence });
  sections.set(section, items);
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
/** Whether a body holds a value anywhere; an empty body holds nothing. */
const holds = (body: unknown, value: string | undefined): boolean =>
  body !== undefined && value !== undefined && JSON.stringify(body).includes(value);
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

const VALIDATION_KEEP = [...ERROR_KEEP, "$.data.zodError.fieldErrors"] as const;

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

/** Time a call. */
const timed = async (
  work: () => Promise<Exchange>,
): Promise<{ exchange: Exchange; ms: number }> => {
  const started = Date.now();
  const exchange = await work();
  return { exchange, ms: Date.now() - started };
};

// ---------------------------------------------------------------------------
// Made-up keys and certificates.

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

const derLength = (length: number): Buffer =>
  length < 0x80
    ? Buffer.from([length])
    : length < 0x100
      ? Buffer.from([0x81, length])
      : Buffer.from([0x82, length >> 8, length & 0xff]);
const der = (tag: number, ...parts: ReadonlyArray<Buffer>): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts: ReadonlyArray<Buffer>): Buffer => der(0x30, ...parts);
const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let left = value >> 7; left > 0; left >>= 7) chunk.unshift((left & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utcTime = (date: Date): Buffer =>
  der(0x17, Buffer.from(`${date.toISOString().replaceAll(/[-:T]/g, "").slice(2, 14)}Z`));
const commonName = (name: string): Buffer =>
  seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(name)))));
const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${
    body
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? ""
  }\n-----END ${label}-----\n`;

interface SelfSigned {
  readonly certificatePem: string;
  readonly privatePem: string;
  /** SHA-256 of the certificate's DER, in lowercase hex. */
  readonly sha256: string;
}

/** A self-signed P-256 certificate for one DNS name, valid for a day. */
const selfSigned = (host: string): SelfSigned => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = seq(oid("1.2.840.10045.4.3.2"));
  const now = Date.now();
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(15)])),
    algorithm,
    commonName(host),
    seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 86_400_000))),
    commonName(host),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(seq(oid("2.5.29.17"), der(0x04, seq(der(0x82, Buffer.from(host))))))),
  );
  const signature = sign("sha256", tbs, privateKey as KeyObject);
  const certificate = seq(tbs, algorithm, der(0x03, Buffer.from([0]), signature));
  const certificatePem = pem("CERTIFICATE", certificate);
  // Parse it once, so a malformed certificate fails here and not in Traefik.
  new X509Certificate(certificatePem).checkHost(host);
  return {
    certificatePem,
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    sha256: createHash("sha256").update(certificate).digest("hex"),
  };
};

// ---------------------------------------------------------------------------
// Projects, services and deploys.

const trackedProjects: Array<string> = [];
const trackedApps = new Set<string>();
const trackedComposes = new Set<string>();
const trackedServers = new Set<string>();
const trackedSshKeys = new Set<string>();
const trackedRegistries = new Set<string>();
const trackedCertificates = new Set<string>();

const createProject = async (part: Part): Promise<string> => {
  const project = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${part}`,
      description: "deps-a probes",
    }),
  );
  trackedProjects.push(stringField(project.body, "project", "projectId"));
  return stringField(project.body, "environment", "environmentId");
};

interface Service {
  readonly id: string;
  readonly appName: string;
}

const createCompose = async (
  environmentId: string,
  role: string,
  composeFile: string,
): Promise<Service> => {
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
    id: stringField(created.body, "composeId"),
    appName: stringField(created.body, "appName"),
  };
  trackedComposes.add(compose.id);
  return compose;
};

interface Deployed {
  readonly status: string;
  readonly deploymentId: string;
  readonly log: ReadonlyArray<string>;
  readonly ms: number | undefined;
}

/** The log lines of a deployment, addresses and ids replaced. */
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

/** Send a deploy and wait for its new deployment row to be final. */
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
    intervalMs: 1_500,
  });
  const row = waited.last.find((item) => !known.has(field(item, "deploymentId")));
  const deploymentId = String(field(row, "deploymentId"));
  return {
    status: String(field(row, "status")),
    deploymentId,
    log: await readLog(deploymentId),
    ms: waited.ms,
  };
};

const deployCompose = async (compose: Service): Promise<Deployed> =>
  deployAndWait(
    async () =>
      asArray(ok(await call("GET", "deployment.allByCompose", { composeId: compose.id })).body),
    () => call("POST", "compose.deploy", { composeId: compose.id, title: `${PREFIX}deploy` }),
  );

const createApp = async (
  environmentId: string,
  role: string,
  extra: Record<string, unknown> = {},
): Promise<Service> => {
  const created = ok(
    await call("POST", "application.create", {
      environmentId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      description: "deps-a probes",
      ...extra,
    }),
  );
  const app = {
    id: stringField(created.body, "applicationId"),
    appName: stringField(created.body, "appName"),
  };
  trackedApps.add(app.id);
  return app;
};

const saveDocker = (
  app: Service,
  dockerImage: string,
  credentials: { username: string; password: string; registryUrl: string } = {
    username: "",
    password: "",
    registryUrl: "",
  },
): Promise<Exchange> =>
  call("POST", "application.saveDockerProvider", {
    applicationId: app.id,
    dockerImage,
    ...credentials,
  });

const deployApp = async (app: Service, timeoutMs?: number): Promise<Deployed> =>
  deployAndWait(
    async () => asArray(ok(await call("GET", "deployment.all", { applicationId: app.id })).body),
    () =>
      call("POST", "application.deploy", {
        applicationId: app.id,
        title: `${PREFIX}deploy`,
        description: "",
      }),
    timeoutMs,
  );

/** The lines of a log that tell what happened to the image, at most `count` of them. */
const imageLines = (log: ReadonlyArray<string>, count = 4): ReadonlyArray<string> =>
  log
    .filter((line) =>
      /pull|login|push|tag|denied|unauthori|credential|manifest|❌|✅|error/i.test(line),
    )
    .slice(-count);
const deployedText = (deployed: Deployed): string =>
  `went \`${deployed.status}\` in ${seconds(deployed.ms)}, log: ${list(imageLines(deployed.log).map(code))}`;

/**
 * The image a Swarm service's running task uses, without its digest, read
 * until a task runs. `docker.getConfig` is `docker inspect` by name, which
 * finds a local image named like the service before the service, so the task
 * is inspected by its id.
 */
const serviceImage = async (appName: string): Promise<string | undefined> => {
  const read = await pollUntil({
    read: async () => {
      const tasks = asArray(
        (await call("GET", "docker.getServiceContainersByAppName", { appName })).body,
      );
      const id = field(
        tasks.find((task) => field(task, "state") === "running"),
        "containerId",
      );
      if (typeof id !== "string") return undefined;
      const config = await call("GET", "docker.getConfig", { containerId: id });
      return field(config.body, "Spec", "ContainerSpec", "Image");
    },
    done: (image) => typeof image === "string",
    since: Date.now(),
    timeoutMs: 30_000,
  });
  return typeof read.last === "string" ? (read.last.split("@")[0] ?? read.last) : undefined;
};

/** GET through Traefik's web entry point with a Host header; redirects are not followed. */
const traefikGet = (host: string): Promise<{ status: number; location: string | undefined }> =>
  new Promise((resolve) => {
    const req = httpRequest(
      {
        host: HOST,
        port: TRAEFIK_PORT,
        path: "/",
        method: "GET",
        headers: { host },
        timeout: 5_000,
      },
      (response) => {
        response.resume();
        const location = response.headers.location;
        resolve({ status: response.statusCode ?? 0, location });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: 0, location: undefined }));
    req.end();
  });

/** Whether anything still answers on a published test port. */
const portAnswers = async (port: number): Promise<boolean> => {
  try {
    await fetch(`http://${HOST}:${port}/`, {
      signal: AbortSignal.timeout(2_000),
      redirect: "error",
    });
    return true;
  } catch {
    return false;
  }
};

/** Wait until a published test port stops answering. */
const portClosed = async (port: number): Promise<boolean> =>
  (
    await pollUntil({
      read: () => portAnswers(port),
      done: (value) => !value,
      since: Date.now(),
      timeoutMs: 30_000,
    })
  ).ms !== undefined;

// ---------------------------------------------------------------------------
// The registry fixture.

interface Registry {
  readonly compose: Service;
  readonly password: string;
}

const registryFile = (password: string): string =>
  [
    "services:",
    "  auth:",
    `    image: ${HTPASSWD_IMAGE}`,
    '    entrypoint: ["sh", "-c", "htpasswd -Bbn $$REGISTRY_USER $$REGISTRY_PASSWORD > /auth/htpasswd"]',
    "    environment:",
    `      REGISTRY_USER: ${REGISTRY_USER}`,
    `      REGISTRY_PASSWORD: ${password}`,
    "    volumes:",
    "      - auth:/auth",
    "  registry:",
    `    image: ${REGISTRY_IMAGE}`,
    "    depends_on:",
    "      auth:",
    "        condition: service_completed_successfully",
    "    environment:",
    "      REGISTRY_AUTH: htpasswd",
    "      REGISTRY_AUTH_HTPASSWD_REALM: alchemy-test",
    "      REGISTRY_AUTH_HTPASSWD_PATH: /auth/htpasswd",
    "    ports:",
    `      - "${REGISTRY_PORT}:5000"`,
    "    volumes:",
    "      - auth:/auth:ro",
    "      - data:/var/lib/registry",
    "volumes:",
    "  auth: {}",
    "  data: {}",
    "",
  ].join("\n");

const basic = (password: string): string =>
  `Basic ${Buffer.from(`${REGISTRY_USER}:${password}`).toString("base64")}`;

/** One request to the registry fixture's HTTP API, as this machine reaches it. */
const registryApi = (
  registry: Registry,
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer> } = {},
): Promise<Response> =>
  fetch(path.startsWith("http") ? path : `http://${REGISTRY_URL}/v2/${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: basic(registry.password), ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
  });

/** Repositories and their tags in the registry fixture. */
const catalog = async (registry: Registry): Promise<Record<string, ReadonlyArray<string>>> => {
  const listed = await registryApi(registry, "_catalog");
  const repositories = asArray(field(await listed.json(), "repositories")).map(String);
  const result: Record<string, ReadonlyArray<string>> = {};
  for (const repository of repositories) {
    const tags = await registryApi(registry, `${repository}/tags/list`);
    result[repository] = asArray(field(await tags.json(), "tags")).map(String);
  }
  return result;
};

const catalogFixture = (
  contents: Record<string, ReadonlyArray<string>>,
  variant: string,
): string => {
  const name = `${currentPart}/registry.catalog.${variant}.json`;
  writeSafe(join(DIR, name), `${JSON.stringify(contents, null, 2)}\n`);
  return name;
};

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/**
 * Copy whoami from Docker Hub into the registry fixture under `SEED_REPO`,
 * for linux/amd64 and linux/arm64, through the registry's HTTP API.
 */
const seedRegistry = async (registry: Registry): Promise<void> => {
  const tokenAnswer = await fetch(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${WHOAMI_REPO}:pull`,
    { signal: AbortSignal.timeout(30_000) },
  );
  const token = String(field(await tokenAnswer.json(), "token"));
  const hub = async (path: string, accept = MANIFEST_TYPES) => {
    const response = await fetch(`https://registry-1.docker.io/v2/${WHOAMI_REPO}/${path}`, {
      headers: { authorization: `Bearer ${token}`, accept },
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error(`Docker Hub answered ${response.status} for ${path}.`);
    return {
      type: response.headers.get("content-type") ?? "",
      body: new Uint8Array(await response.arrayBuffer()),
    };
  };
  const pushBlob = async (digest: string): Promise<void> => {
    const head = await registryApi(registry, `${SEED_REPO}/blobs/${digest}`, { method: "HEAD" });
    if (head.status === 200) return;
    const blob = await hub(`blobs/${digest}`, "*/*");
    const started = await registryApi(registry, `${SEED_REPO}/blobs/uploads/`, { method: "POST" });
    const location = started.headers.get("location") ?? "";
    const target = location.startsWith("http") ? location : `http://${REGISTRY_URL}${location}`;
    const put = await registryApi(
      registry,
      `${target}${target.includes("?") ? "&" : "?"}digest=${encodeURIComponent(digest)}`,
      { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: blob.body },
    );
    if (put.status !== 201) throw new Error(`pushing a blob answered ${put.status}.`);
  };
  const pushManifest = async (reference: string, type: string, body: Uint8Array<ArrayBuffer>) => {
    const put = await registryApi(registry, `${SEED_REPO}/manifests/${reference}`, {
      method: "PUT",
      headers: { "content-type": type },
      body,
    });
    if (put.status !== 201) throw new Error(`pushing a manifest answered ${put.status}.`);
  };
  const index = await hub(`manifests/${WHOAMI_TAG}`);
  const parsed = JSON.parse(new TextDecoder().decode(index.body)) as {
    manifests: Array<{
      digest: string;
      mediaType: string;
      platform?: { os?: string; architecture?: string };
    }>;
  };
  const wanted = parsed.manifests.filter(
    (item) =>
      item.platform?.os === "linux" &&
      (item.platform.architecture === "amd64" || item.platform.architecture === "arm64"),
  );
  for (const item of wanted) {
    const manifest = await hub(`manifests/${item.digest}`);
    const body = JSON.parse(new TextDecoder().decode(manifest.body)) as {
      config: { digest: string };
      layers: Array<{ digest: string }>;
    };
    for (const digest of [body.config.digest, ...body.layers.map((layer) => layer.digest)]) {
      await pushBlob(digest);
    }
    await pushManifest(item.digest, item.mediaType, manifest.body);
  }
  await pushManifest(
    WHOAMI_TAG,
    index.type,
    new TextEncoder().encode(JSON.stringify({ ...parsed, manifests: wanted })),
  );
};

const startRegistry = async (environmentId: string): Promise<Registry> => {
  const password = canary("registry-password");
  const compose = await createCompose(environmentId, "registry", registryFile(password));
  const deployed = await deployCompose(compose);
  if (deployed.status !== "done") {
    throw new Error(
      `the registry deploy ended ${deployed.status}: ${deployed.log.slice(-4).join(" | ")}`,
    );
  }
  const registry = { compose, password };
  const up = await pollUntil({
    read: async () => {
      try {
        return (await registryApi(registry, "")).status;
      } catch {
        return -1;
      }
    },
    done: (status) => status === 200,
    since: Date.now(),
    timeoutMs: 90_000,
  });
  if (up.ms === undefined) throw new Error("the registry never answered on its published port.");
  return registry;
};

// ---------------------------------------------------------------------------
// The TLS checker.

/**
 * Serves `/files`, the certificate files under Dokploy's certificate
 * directory (names and sizes only), and `/tls?sni=<name>`, the SHA-256 of the
 * certificate Traefik presents for that name and the status line of a GET.
 */
const CHECKER = [
  "import hashlib, json, os, socket, ssl",
  "from http.server import BaseHTTPRequestHandler, HTTPServer",
  "from urllib.parse import urlparse, parse_qs",
  "class H(BaseHTTPRequestHandler):",
  "    def do_GET(self):",
  "        url = urlparse(self.path)",
  "        if url.path == '/files':",
  "            body = []",
  "            for root, dirs, files in os.walk('/certs'):",
  "                for name in files:",
  "                    path = os.path.join(root, name)",
  "                    item = {'path': os.path.relpath(path, '/certs'), 'size': os.path.getsize(path)}",
  "                    if name.endswith('.crt'):",
  "                        item['sha256'] = hashlib.sha256(open(path, 'rb').read()).hexdigest()",
  "                    body.append(item)",
  "        elif url.path == '/tls':",
  "            sni = parse_qs(url.query)['sni'][0]",
  "            context = ssl.create_default_context()",
  "            context.check_hostname = False",
  "            context.verify_mode = ssl.CERT_NONE",
  "            try:",
  "                with socket.create_connection(('dokploy-traefik', 443), timeout=5) as raw:",
  "                    with context.wrap_socket(raw, server_hostname=sni) as tls:",
  "                        der = tls.getpeercert(True)",
  "                        tls.sendall(('GET / HTTP/1.1\\r\\nHost: ' + sni + '\\r\\nConnection: close\\r\\n\\r\\n').encode())",
  "                        status = tls.recv(4096).split(b'\\r\\n')[0].decode(errors='replace')",
  "                body = {'sha256': hashlib.sha256(der).hexdigest(), 'status': status}",
  "            except Exception as error:",
  "                body = {'error': str(error)}",
  "        else:",
  "            self.send_response(404)",
  "            self.end_headers()",
  "            return",
  "        data = json.dumps(body).encode()",
  "        self.send_response(200)",
  "        self.send_header('content-type', 'application/json')",
  "        self.end_headers()",
  "        self.wfile.write(data)",
  "HTTPServer(('', 8000), H).serve_forever()",
  "",
].join("\n");

const checkerFile = (): string =>
  [
    "services:",
    "  check:",
    `    image: ${PYTHON_IMAGE}`,
    `    command: ["python", "-u", "-c", ${JSON.stringify(CHECKER)}]`,
    "    ports:",
    `      - "${CHECK_PORT}:8000"`,
    "    volumes:",
    "      - /etc/dokploy/traefik/dynamic/certificates:/certs:ro",
    "    networks:",
    "      - dokploy-network",
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "",
  ].join("\n");

const checker = async (path: string): Promise<unknown> => {
  const response = await fetch(`http://${HOST}:${CHECK_PORT}${path}`, {
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
  });
  return response.json();
};

interface CertFile {
  readonly path: string;
  readonly size: number;
  /** For `.crt` files only: a certificate is public. */
  readonly sha256: string | undefined;
}

const certFiles = async (): Promise<ReadonlyArray<CertFile>> =>
  asArray(await checker("/files"))
    .map((item) => {
      const sha256 = field(item, "sha256");
      return {
        path: String(field(item, "path")),
        size: Number(field(item, "size")),
        sha256: typeof sha256 === "string" ? sha256 : undefined,
      };
    })
    .toSorted((left, right) => left.path.localeCompare(right.path));

interface Presented {
  readonly sha256?: string;
  readonly status?: string;
  readonly error?: string;
}

const presented = async (sni: string): Promise<Presented> => {
  const body = await checker(`/tls?sni=${encodeURIComponent(sni)}`);
  const pick = (name: string) => {
    const value = field(body, name);
    return typeof value === "string" ? value : undefined;
  };
  return { sha256: pick("sha256"), status: pick("status"), error: pick("error") };
};

// ---------------------------------------------------------------------------
// Clean-up.

interface Swept {
  services: number;
  servers: number;
  certificates: number;
  registries: number;
  sshKeys: number;
  projects: number;
  images: number;
}

/** A local image tag this script made: a build named with the prefix, or anything pulled from or pushed to the registry fixture. */
const madeImage = (item: unknown): boolean => {
  const repository = String(field(item, "Repository"));
  return repository.includes(PREFIX) || repository.startsWith(`${REGISTRY_URL}/`);
};

/** Untag the local images this script made; a tag still used by a container stays. */
const removeOwnImages = async (): Promise<number> => {
  let removed = 0;
  for (const item of asArray((await call("GET", "dockerImage.getImages")).body).filter(madeImage)) {
    const answer = await call("POST", "dockerImage.removeImage", {
      repository: field(item, "Repository"),
      tag: field(item, "Tag"),
      id: field(item, "ID"),
    });
    if (answer.status === 200) removed++;
  }
  return removed;
};

/** Ids of the rows in a list answer that this script made or that carry its prefix. */
const sweepIds = async (
  operation: string,
  idName: string,
  nameField: string,
  tracked: ReadonlySet<string>,
): Promise<Set<string>> => {
  const ids = new Set(tracked);
  for (const item of asArray((await call("GET", operation)).body)) {
    const id = field(item, idName);
    if (String(field(item, nameField)).startsWith(PREFIX) && typeof id === "string") ids.add(id);
  }
  return ids;
};

/**
 * Remove everything this run made and every leftover named with the prefix:
 * applications and Compose services first, then servers, certificates,
 * registries, SSH keys and projects.
 */
const sweep = async (): Promise<Swept> => {
  const swept: Swept = {
    services: 0,
    servers: 0,
    certificates: 0,
    registries: 0,
    sshKeys: 0,
    projects: 0,
    images: 0,
  };
  const apps = new Set(trackedApps);
  const composes = new Set(trackedComposes);
  const projects = await sweepIds("project.all", "projectId", "name", new Set(trackedProjects));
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
    }
  }
  for (const applicationId of apps) {
    const removed = await call("POST", "application.delete", { applicationId }, LONG);
    if (removed.status === 200) swept.services++;
  }
  for (const composeId of composes) {
    const removed = await call("POST", "compose.delete", { composeId, deleteVolumes: true }, LONG);
    if (removed.status === 200) swept.services++;
  }
  for (const serverId of await sweepIds("server.all", "serverId", "name", trackedServers)) {
    if ((await call("POST", "server.remove", { serverId }, LONG)).status === 200) swept.servers++;
  }
  for (const certificateId of await sweepIds(
    "certificates.all",
    "certificateId",
    "name",
    trackedCertificates,
  )) {
    if ((await call("POST", "certificates.remove", { certificateId })).status === 200) {
      swept.certificates++;
    }
  }
  for (const registryId of await sweepIds(
    "registry.all",
    "registryId",
    "registryName",
    trackedRegistries,
  )) {
    if ((await call("POST", "registry.remove", { registryId })).status === 200) swept.registries++;
  }
  for (const sshKeyId of await sweepIds("sshKey.all", "sshKeyId", "name", trackedSshKeys)) {
    if ((await call("POST", "sshKey.remove", { sshKeyId })).status === 200) swept.sshKeys++;
  }
  for (const projectId of projects) {
    if ((await call("POST", "project.remove", { projectId })).status === 200) swept.projects++;
  }
  swept.images = await removeOwnImages();
  trackedApps.clear();
  trackedComposes.clear();
  trackedServers.clear();
  trackedCertificates.clear();
  trackedRegistries.clear();
  trackedSshKeys.clear();
  trackedProjects.splice(0);
  return swept;
};

/** Rows named with the prefix in each list this script touches, and the test ports. */
const leftovers = async (): Promise<{
  counts: Record<string, number>;
  published: Array<number>;
}> => {
  const counts: Record<string, number> = {};
  for (const [operation, name] of [
    ["project.all", "name"],
    ["tag.all", "name"],
    ["sshKey.all", "name"],
    ["registry.all", "registryName"],
    ["certificates.all", "name"],
    ["server.all", "name"],
  ] as const) {
    const filtered = ours(await call("GET", operation), name);
    fixture(filtered, [`$[].${name}`], "after-cleanup");
    counts[operation] = asArray(filtered.body).length;
  }
  counts["dockerImage.getImages"] = asArray(
    (await call("GET", "dockerImage.getImages")).body,
  ).filter(madeImage).length;
  const published: Array<number> = [];
  for (const port of [CHECK_PORT, REGISTRY_PORT]) {
    if (!(await portClosed(port))) published.push(port);
  }
  return { counts, published };
};

// ---------------------------------------------------------------------------
// Part: SSH keys.

const SSH_KEEP = [
  ...ERROR_KEEP,
  "$.sshKeyId",
  "$.name",
  "$.description",
  "$.createdAt",
  "$.lastUsedAt",
  "$.organizationId",
] as const;
const SSH_LIST_KEEP = [
  "$[].sshKeyId",
  "$[].name",
  "$[].description",
  "$[].createdAt",
  "$[].lastUsedAt",
] as const;

/** A made-up SSH key watched in every answer; its row is found in `sshKey.all` by name. */
const createSshKey = async (
  role: string,
  extra: Record<string, unknown> = {},
): Promise<{
  id: string | undefined;
  exchange: Exchange;
  key: ReturnType<typeof rsaKey>;
  name: string;
}> => {
  const key = rsaKey(`${PREFIX}${role}`);
  watchKey(`ssh private key (${role})`, key.privatePem);
  const name = `${PREFIX}${role}-${suffix()}`;
  const exchange = await call("POST", "sshKey.create", {
    name,
    description: `${PREFIX}marker-${role}`,
    privateKey: key.privatePem,
    publicKey: key.publicLine,
    ...extra,
  });
  const found = findBy((await call("GET", "sshKey.all")).body, "name", name);
  const id = field(found, "sshKeyId");
  if (typeof id === "string") trackedSshKeys.add(id);
  return { id: typeof id === "string" ? id : undefined, exchange, key, name };
};

const sshKeyPart = async (environmentId: string): Promise<void> => {
  const SECTION = "SSH keys";

  // Q1: create and generate.
  const empty = await call("POST", "sshKey.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const created = await createSshKey("key");
  const createdFixture = fixture(created.exchange, ["$", ...SSH_KEEP], "no-organization");
  let main = created;
  let withOrgText = "not needed";
  if (main.id === undefined) {
    main = await createSshKey("key-org", { organizationId: record.organizationId });
    withOrgText = `\`sshKey.create\` with \`organizationId\` answered ${answer(main.exchange)} (${fx(fixture(main.exchange, ["$", ...SSH_KEEP], "with-organization"))})`;
  }
  const keyId = main.id;
  if (keyId === undefined) throw new Error("no SSH key could be created.");
  const otherOrg = await createSshKey("key-other-org", { organizationId: `${PREFIX}not-an-org` });
  const otherOrgFixture = fixture(otherOrg.exchange, ["$", ...SSH_KEEP], "unknown-organization");
  const badPublic = await call("POST", "sshKey.create", {
    name: `${PREFIX}bad-public`,
    privateKey: main.key.privatePem,
    publicKey: "ssh-dss AAAA",
    organizationId: record.organizationId,
  });
  const badPublicFixture = fixture(badPublic, VALIDATION_KEEP, "bad-public-key");
  const all = await call("GET", "sshKey.all");
  const allFixture = fixture(ours(all, "name"), SSH_LIST_KEEP);
  const listed = findBy(all.body, "sshKeyId", keyId);
  const otherListed = findBy(all.body, "sshKeyId", otherOrg.id);
  const one = ok(await call("GET", "sshKey.one", { sshKeyId: keyId }));
  const oneFixture = fixture(one, SSH_KEEP);
  const forApps = await call("GET", "sshKey.allForApps");
  const forAppsFixture = fixture(ours(forApps, "name"), ["$[].sshKeyId", "$[].name"]);
  const generated: Array<string> = [];
  let generatedPair: { privateKey: string; publicKey: string } | undefined;
  for (const type of [undefined, "rsa", "ed25519"] as const) {
    const exchange = await call("POST", "sshKey.generate", type === undefined ? {} : { type });
    const privateKey = field(exchange.body, "privateKey");
    const publicKey = field(exchange.body, "publicKey");
    if (typeof privateKey === "string")
      watchKey(`generated key (${type ?? "default"})`, privateKey);
    const name = fixture(exchange, ERROR_KEEP, type ?? "default");
    generated.push(
      `${type === undefined ? "no type" : code(type)}: ${answer(exchange)}, keys ${keysOf(exchange.body)}, private key ${code(typeof privateKey === "string" ? privateKey.split("\n")[0] : privateKey)}, public key ${code(typeof publicKey === "string" ? publicKey.split(" ")[0] : publicKey)} (${fx(name)})`,
    );
    if (type === "ed25519" && typeof privateKey === "string" && typeof publicKey === "string") {
      generatedPair = { privateKey, publicKey };
    }
  }
  let generatedCreate = "not tried";
  if (generatedPair !== undefined) {
    const name = `${PREFIX}generated-${suffix()}`;
    const exchange = await call("POST", "sshKey.create", {
      name,
      ...generatedPair,
      organizationId: record.organizationId,
    });
    const found = findBy((await call("GET", "sshKey.all")).body, "name", name);
    const id = field(found, "sshKeyId");
    if (typeof id === "string") trackedSshKeys.add(id);
    generatedCreate = `${answer(exchange)}, listed: ${yesNo(found !== undefined)} (${fx(fixture(exchange, ["$", ...ERROR_KEEP], "generated-ed25519"))})`;
  }
  rows.push({
    id: "Q1",
    claim:
      "`sshKey.create` requires `organizationId` but stores the caller's organization, and answers nothing; the row is found in `sshKey.all` by name; `name`, `description` and `publicKey` round-trip, so `description` can hold a marker; `sshKey.generate` answers a new pair without storing it.",
    verdict:
      main.exchange.emptyBody &&
      field(listed, "description") === `${PREFIX}marker-${main === created ? "key" : "key-org"}` &&
      field(listed, "publicKey") === main.key.publicLine
        ? "confirmed"
        : "partly",
    evidence: `With no fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). With \`name\`, \`description\`, \`privateKey\` (PKCS#1 RSA) and \`publicKey\` but no \`organizationId\`: ${answer(created.exchange)} (${fx(createdFixture)}), failing ${failedFields(created.exchange)}; ${withOrgText}. With an \`organizationId\` that does not exist: ${answer(otherOrg.exchange)} (${fx(otherOrgFixture)}); its row is listed: ${yesNo(otherListed !== undefined)}, with the caller's \`organizationId\` instead of the one sent: ${yesNo(field(otherListed, "organizationId") === record.organizationId)}. A \`ssh-dss\` public key: ${answer(badPublic)}, failing ${failedFields(badPublic)} (${fx(badPublicFixture)}). \`sshKey.all\` lists the row with keys ${keysOf(listed)} (${fx(allFixture)}); \`description\` came back ${code(field(listed, "description"))}, \`publicKey\` equal to the one sent: ${yesNo(field(listed, "publicKey") === main.key.publicLine)}, \`lastUsedAt\` ${code(field(listed, "lastUsedAt"))}. \`sshKey.one\`: keys ${keysOf(one.body)} (${fx(oneFixture)}). \`sshKey.allForApps\`: keys ${keysOf(asArray(forApps.body)[0])} (${fx(forAppsFixture)}). \`sshKey.generate\`: ${generated.join("; ")}; a generated ed25519 pair given to \`sshKey.create\`: ${generatedCreate}. Names are not unique: nothing refused a second key; \`sshKey.all\` is ordered newest first.`,
  });

  // Q2: reads.
  const keyKind = `ssh private key (${main === created ? "key" : "key-org"})`;
  const oneHolds = holds(one.body, watched.get(keyKind));
  rows.push({
    id: "Q2",
    claim:
      "`sshKey.one` returns the private key in plain text to an owner or admin key; `sshKey.all` and `sshKey.allForApps` leave it out.",
    verdict:
      oneHolds &&
      !holds(all.body, watched.get(keyKind)) &&
      !holds(forApps.body, watched.get(keyKind))
        ? "confirmed"
        : "refuted",
    evidence: `\`sshKey.one\` held the private key sent: ${yesNo(oneHolds)} (\`$.privateKey\` is ${code(field(one.body, "privateKey") === undefined ? "absent" : typeof field(one.body, "privateKey"))}; the fixture records its type only, ${fx(oneFixture)}). \`sshKey.all\` held it: ${yesNo(holds(all.body, watched.get(keyKind)))}, \`privateKey\` key present: ${yesNo(typeof listed === "object" && listed !== null && "privateKey" in listed)}. \`sshKey.allForApps\` held it: ${yesNo(holds(forApps.body, watched.get(keyKind)))}. The key in use is the test's owner key; from source, \`one\` blanks the key for other roles and when the stored value cannot be decrypted (the column is encrypted at rest with a key derived from \`BETTER_AUTH_SECRET\`).`,
  });

  // Q3: update.
  const renamed = `${PREFIX}renamed-${suffix()}`;
  const nameOnly = await call("POST", "sshKey.update", { sshKeyId: keyId, name: renamed });
  const nameOnlyFixture = fixture(nameOnly, SSH_KEEP, "name-only");
  const afterName = ok(await call("GET", "sshKey.one", { sshKeyId: keyId }));
  const other = rsaKey(`${PREFIX}other`);
  watchKey("ssh private key (replacement)", other.privatePem);
  const material = await call("POST", "sshKey.update", {
    sshKeyId: keyId,
    privateKey: other.privatePem,
    publicKey: other.publicLine,
  });
  const materialFixture = fixture(material, SSH_KEEP, "key-material");
  const publicOnly = await call("POST", "sshKey.update", {
    sshKeyId: keyId,
    publicKey: other.publicLine,
  });
  const publicOnlyFixture = fixture(publicOnly, SSH_KEEP, "public-key-only");
  const privateOnly = await call("POST", "sshKey.update", {
    sshKeyId: keyId,
    privateKey: other.privatePem,
  });
  const privateOnlyFixture = fixture(privateOnly, SSH_KEEP, "private-key-only");
  const afterMaterial = ok(await call("GET", "sshKey.one", { sshKeyId: keyId }));
  const usedAt = new Date().toISOString();
  const lastUsed = await call("POST", "sshKey.update", { sshKeyId: keyId, lastUsedAt: usedAt });
  const lastUsedFixture = fixture(lastUsed, SSH_KEEP, "last-used-at");
  const cleared = await call("POST", "sshKey.update", { sshKeyId: keyId, description: null });
  const clearedFixture = fixture(cleared, SSH_KEEP, "description-null");
  const missingUpdate = await call("POST", "sshKey.update", {
    sshKeyId: MISSING_ID,
    name: renamed,
  });
  const missingUpdateFixture = fixture(missingUpdate, ERROR_KEEP, "not-found");
  const updateHolds = holds(nameOnly.body, watched.get(keyKind));
  rows.push({
    id: "Q3",
    claim:
      "`sshKey.update` is a partial write of `name`, `description` and `lastUsedAt` that answers the row, private key included; key material is not written, so a new key needs a new row.",
    verdict:
      field(afterName.body, "description") === field(one.body, "description") &&
      field(afterMaterial.body, "publicKey") === main.key.publicLine &&
      holds(afterMaterial.body, watched.get(keyKind))
        ? "confirmed"
        : "refuted",
    evidence: `With \`name\` only: ${answer(nameOnly)}, keys ${keysOf(nameOnly.body)}, the private key in the answer: ${yesNo(updateHolds)} (${fx(nameOnlyFixture)}); read back, \`name\` ${code(field(afterName.body, "name") === renamed ? "changed" : field(afterName.body, "name"))} and \`description\` kept: ${yesNo(field(afterName.body, "description") === field(one.body, "description"))}. With a new \`privateKey\` and \`publicKey\`: ${answer(material)} (${fx(materialFixture)}); with \`publicKey\` only: ${answer(publicOnly)} (${fx(publicOnlyFixture)}); with \`privateKey\` only: ${answer(privateOnly)} (${fx(privateOnlyFixture)}); read back after all three, \`publicKey\` unchanged: ${yesNo(field(afterMaterial.body, "publicKey") === main.key.publicLine)}, private key unchanged: ${yesNo(holds(afterMaterial.body, watched.get(keyKind)))}. With \`lastUsedAt\`: ${answer(lastUsed)}, stored as sent: ${yesNo(field(lastUsed.body, "lastUsedAt") === usedAt)} (${fx(lastUsedFixture)}). With \`description\` null: ${answer(cleared)}, \`description\` now ${code(field(cleared.body, "description"))} (${fx(clearedFixture)}). An id that does not exist: ${answer(missingUpdate)} (${fx(missingUpdateFixture)}).`,
  });

  // Q4: remove while an application, a Compose service and a server use the key.
  const app = await createApp(environmentId, "ssh-app");
  const gitUrl = `git@${PREFIX}git.invalid:alchemy-test/repo.git`;
  const savedGit = await call("POST", "application.saveGitProvider", {
    applicationId: app.id,
    customGitUrl: gitUrl,
    customGitBranch: "main",
    customGitBuildPath: "/",
    watchPaths: [],
    enableSubmodules: false,
    customGitSSHKeyId: keyId,
  });
  const savedGitFixture = fixture(savedGit, ["$", ...ERROR_KEEP], "custom-git-ssh-key");
  const compose = await createCompose(environmentId, "ssh-compose", "services: {}\n");
  const composeGit = await call("POST", "compose.update", {
    composeId: compose.id,
    sourceType: "git",
    customGitUrl: gitUrl,
    customGitBranch: "main",
    customGitSSHKeyId: keyId,
    composePath: "./docker-compose.yml",
  });
  const server = ok(
    await call("POST", "server.create", {
      name: `${PREFIX}ssh-server`,
      description: "deps-a probes",
      ipAddress: UNREACHABLE_IP,
      port: 22,
      username: "root",
      sshKeyId: keyId,
      serverType: "deploy",
      enableDockerCleanup: false,
    }),
  );
  const serverId = stringField(server.body, "serverId");
  trackedServers.add(serverId);
  const appBefore = ok(await call("GET", "application.one", { applicationId: app.id }));
  const composeBefore = ok(await call("GET", "compose.one", { composeId: compose.id }));
  const removed = await call("POST", "sshKey.remove", { sshKeyId: keyId });
  const removedFixture = fixture(removed, SSH_KEEP, "in-use");
  if (removed.status === 200) trackedSshKeys.delete(keyId);
  const removedHolds = holds(removed.body, watched.get(keyKind));
  const gone = await call("GET", "sshKey.one", { sshKeyId: keyId });
  const goneFixture = fixture(gone, ERROR_KEEP, "after-remove");
  const appAfter = ok(await call("GET", "application.one", { applicationId: app.id }));
  const appAfterFixture = fixture(
    appAfter,
    ["$.applicationId", "$.sourceType", "$.customGitUrl", "$.customGitSSHKeyId"],
    "after-ssh-key-remove",
  );
  const composeAfter = ok(await call("GET", "compose.one", { composeId: compose.id }));
  const composeAfterFixture = fixture(
    composeAfter,
    ["$.composeId", "$.sourceType", "$.customGitUrl", "$.customGitSSHKeyId"],
    "after-ssh-key-remove",
  );
  const serverAfter = ok(await call("GET", "server.one", { serverId }));
  const serverAfterFixture = fixture(
    serverAfter,
    ["$.serverId", "$.name", "$.sshKeyId", "$.sshKey"],
    "after-ssh-key-remove",
  );
  const missingRemove = await call("POST", "sshKey.remove", { sshKeyId: MISSING_ID });
  const missingRemoveFixture = fixture(missingRemove, ["$", ...ERROR_KEEP], "not-found");
  const nulled =
    field(appAfter.body, "customGitSSHKeyId") === null &&
    field(composeAfter.body, "customGitSSHKeyId") === null &&
    field(serverAfter.body, "sshKeyId") === null;
  rows.push({
    id: "Q4",
    claim:
      "`sshKey.remove` does not refuse a key in use: the application's and Compose service's `customGitSSHKeyId` and the server's `sshKeyId` are set to null.",
    verdict: removed.status === 200 && nulled ? "confirmed" : "refuted",
    evidence: `\`application.saveGitProvider\` with \`customGitSSHKeyId\` answered ${answer(savedGit)} (${fx(savedGitFixture)}), and read back ${code(field(appBefore.body, "customGitSSHKeyId") === keyId ? "the key's id" : field(appBefore.body, "customGitSSHKeyId"))}; \`compose.update\` with it answered ${answer(composeGit)}, read back ${code(field(composeBefore.body, "customGitSSHKeyId") === keyId ? "the key's id" : field(composeBefore.body, "customGitSSHKeyId"))}; \`server.create\` with it answered ${answer(server)}. \`sshKey.remove\` then answered ${answer(removed)}, keys ${keysOf(removed.body)}, the private key in the answer: ${yesNo(removedHolds)} (${fx(removedFixture)}); \`sshKey.one\` ${answer(gone)} (${fx(goneFixture)}). After it, the application's \`customGitSSHKeyId\` is ${code(field(appAfter.body, "customGitSSHKeyId"))} with \`customGitUrl\` kept: ${yesNo(field(appAfter.body, "customGitUrl") === gitUrl)} (${fx(appAfterFixture)}); the Compose service's ${code(field(composeAfter.body, "customGitSSHKeyId"))} (${fx(composeAfterFixture)}); the server's \`sshKeyId\` ${code(field(serverAfter.body, "sshKeyId"))} and \`sshKey\` ${code(field(serverAfter.body, "sshKey"))} (${fx(serverAfterFixture)}). An id that does not exist: ${answer(missingRemove)} (${fx(missingRemoveFixture)}). From source the foreign keys are \`on delete set null\`; the next Git deploy of such a service clones without a key and fails, and the server can no longer be reached.`,
  });
  note(
    SECTION,
    "Answers that hold the private key",
    "`sshKey.one`, and every write that returns the row (`sshKey.update`, `sshKey.remove`), decrypt the column: see the secrets section for which ones held it in this run.",
  );
};

// ---------------------------------------------------------------------------
// Part: registries.

const REGISTRY_KEEP = [
  ...ERROR_KEEP,
  "$.registryId",
  "$.registryName",
  "$.imagePrefix",
  "$.username",
  "$.password",
  "$.registryUrl",
  "$.registryType",
  "$.createdAt",
  "$.organizationId",
] as const;
const REGISTRY_LIST_KEEP = REGISTRY_KEEP.filter((path) => path.startsWith("$.")).map((path) =>
  path.replace("$.", "$[]."),
);

const registryInput = (password: string, extra: Record<string, unknown> = {}) => ({
  registryName: `${PREFIX}registry-${suffix()}`,
  username: REGISTRY_USER,
  password,
  registryUrl: REGISTRY_URL,
  registryType: "cloud",
  ...extra,
});

const registryPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Registries";
  const registry = await startRegistry(environmentId);
  await seedRegistry(registry);
  const seeded = await catalog(registry);
  const seededFixture = catalogFixture(seeded, "seeded");
  const bad = canary("wrong registry password");

  // Q7, before any login: an image from the registry with no credentials at all.
  const puller = await createApp(environmentId, "puller");
  ok(await saveDocker(puller, PRIVATE_IMAGE));
  const control = await deployApp(puller);

  // Q5: testRegistry, create and reads.
  const testBad = await call("POST", "registry.testRegistry", {
    username: REGISTRY_USER,
    password: bad,
    registryUrl: REGISTRY_URL,
    registryType: "cloud",
  });
  const testBadFixture = fixture(testBad, ["$", ...ERROR_KEEP], "bad-password");
  const testGood = await call("POST", "registry.testRegistry", {
    username: REGISTRY_USER,
    password: registry.password,
    registryUrl: REGISTRY_URL,
    registryType: "cloud",
  });
  const testGoodFixture = fixture(testGood, ["$", ...ERROR_KEEP]);
  const afterTest = await deployApp(puller);

  const createBadInput = registryInput(bad, { imagePrefix: null });
  const createBad = await call("POST", "registry.create", createBadInput);
  const createBadFixture = fixture(createBad, REGISTRY_KEEP, "bad-password");
  const createBadListed = findBy(
    (await call("GET", "registry.all")).body,
    "registryName",
    createBadInput.registryName,
  );
  const badId = field(createBadListed, "registryId");
  if (typeof badId === "string") trackedRegistries.add(badId);
  const noPrefixInput = registryInput(registry.password);
  const noPrefix = await call("POST", "registry.create", noPrefixInput);
  const noPrefixFixture = fixture(
    noPrefix,
    [...VALIDATION_KEEP, ...REGISTRY_KEEP],
    "no-image-prefix",
  );
  let created = noPrefix;
  if (noPrefix.status === 200) {
    trackedRegistries.add(stringField(noPrefix.body, "registryId"));
  } else {
    created = ok(
      await call(
        "POST",
        "registry.create",
        registryInput(registry.password, { imagePrefix: null }),
      ),
    );
  }
  const createdFixture = fixture(created, REGISTRY_KEEP);
  const registryId = stringField(created.body, "registryId");
  trackedRegistries.add(registryId);
  const one = ok(await call("GET", "registry.one", { registryId }));
  const oneFixture = fixture(one, REGISTRY_KEEP);
  const all = ok(await call("GET", "registry.all"));
  const allFixture = fixture(ours(all, "registryName"), REGISTRY_LIST_KEEP);
  const byId = await call("POST", "registry.testRegistryById", { registryId });
  const byIdFixture = fixture(byId, ["$", ...ERROR_KEEP]);
  const byIdEmpty = await call("POST", "registry.testRegistryById", {});
  const byIdEmptyFixture = fixture(byIdEmpty, ["$", ...ERROR_KEEP], "no-id");
  rows.push({
    id: "Q5",
    claim:
      "`registry.create` logs in to the registry and answers the new row, password included; a failed login creates no row; `registry.one` leaves the password out and `registry.all` returns it in plain text; `registry.testRegistry` answers `true` or a 400.",
    verdict:
      created.status === 200 &&
      createBad.status !== 200 &&
      createBadListed === undefined &&
      !holds(one.body, registry.password) &&
      holds(all.body, registry.password) &&
      testGood.body === true &&
      testBad.status === 400
        ? "confirmed"
        : "partly",
    evidence: `The fixture is ${code(REGISTRY_IMAGE)} with htpasswd basic auth for \`${REGISTRY_USER}\` (written by ${code(HTPASSWD_IMAGE)} before the registry starts), published on ${REGISTRY_PORT}, and seeded by the probe with ${code(`${SEED_REPO}:${WHOAMI_TAG}`)} for amd64 and arm64 (${fx(seededFixture)}). \`registry.testRegistry\` with a wrong password: ${answer(testBad)} (${fx(testBadFixture)}); with the right one: ${answer(testGood)} (${fx(testGoodFixture)}). \`registry.create\` with a wrong password: ${answer(createBad)} (${fx(createBadFixture)}); a row by that name listed afterwards: ${yesNo(createBadListed !== undefined)}. Without \`imagePrefix\`: ${noPrefix.status === 200 ? "accepted" : `${answer(noPrefix)}, failing ${failedFields(noPrefix)}`} (${fx(noPrefixFixture)}). The row: ${answer(created)}, keys ${keysOf(created.body)}, the password in it: ${yesNo(holds(created.body, registry.password))} (${fx(createdFixture)}). \`registry.one\`: keys ${keysOf(one.body)}, password: ${yesNo(holds(one.body, registry.password))} (${fx(oneFixture)}). \`registry.all\`: password: ${yesNo(holds(all.body, registry.password))} (${fx(allFixture)}). \`registry.testRegistryById\`: ${answer(byId)} (${fx(byIdFixture)}); with no id: ${answer(byIdEmpty)} (${fx(byIdEmptyFixture)}).`,
  });

  // Q6: update.
  const newName = `${PREFIX}renamed-${suffix()}`;
  const partial = await call("POST", "registry.update", { registryId, registryName: newName });
  const partialFixture = fixture(partial, ["$", ...ERROR_KEEP], "name-only");
  const afterPartial = findBy(ok(await call("GET", "registry.all")).body, "registryId", registryId);
  const wrong = await call("POST", "registry.update", { registryId, password: bad });
  const wrongFixture = fixture(wrong, ["$", ...ERROR_KEEP], "bad-password");
  const afterWrong = findBy(ok(await call("GET", "registry.all")).body, "registryId", registryId);
  const restored = await call("POST", "registry.update", {
    registryId,
    password: registry.password,
  });
  const otherType = await call("POST", "registry.update", {
    registryId,
    registryType: "selfHosted",
  });
  const otherTypeFixture = fixture(otherType, VALIDATION_KEEP, "self-hosted");
  const missingUpdate = await call("POST", "registry.update", { registryId: MISSING_ID });
  const missingUpdateFixture = fixture(missingUpdate, ERROR_KEEP, "not-found");

  // Log out without removing the row: a second row with the same URL, removed.
  const twin = ok(
    await call("POST", "registry.create", registryInput(registry.password, { imagePrefix: null })),
  );
  const twinId = stringField(twin.body, "registryId");
  trackedRegistries.add(twinId);
  const twinRemoved = await call("POST", "registry.remove", { registryId: twinId });
  const twinRemovedFixture = fixture(twinRemoved, REGISTRY_KEEP, "twin");
  if (twinRemoved.status === 200) trackedRegistries.delete(twinId);
  const afterLogout = await deployApp(puller);

  // Q7: which setting pulls.
  const setRegistry = await call("POST", "application.update", {
    applicationId: puller.id,
    registryId,
  });
  const withRegistryId = await deployApp(puller);
  const pullerOne = ok(await call("GET", "application.one", { applicationId: puller.id }));
  const pullerOneFixture = fixture(
    pullerOne,
    [
      "$.applicationId",
      "$.sourceType",
      "$.dockerImage",
      "$.username",
      "$.password",
      "$.registryUrl",
      "$.registryId",
      "$.registry.registryId",
      "$.registry.registryName",
      "$.registry.username",
      "$.registry.password",
      "$.registry.registryUrl",
    ],
    "with-registry-id",
  );
  ok(await call("POST", "application.update", { applicationId: puller.id, registryId: null }));
  ok(
    await saveDocker(puller, PRIVATE_IMAGE, {
      username: REGISTRY_USER,
      password: bad,
      registryUrl: REGISTRY_URL,
    }),
  );
  const ownWrong = await deployApp(puller);
  ok(
    await saveDocker(puller, PRIVATE_IMAGE, {
      username: REGISTRY_USER,
      password: registry.password,
      registryUrl: REGISTRY_URL,
    }),
  );
  const own = await deployApp(puller);
  const ownImage = await serviceImage(puller.appName);
  const ownOne = ok(await call("GET", "application.one", { applicationId: puller.id }));
  const ownOneFixture = fixture(
    ownOne,
    [
      "$.applicationId",
      "$.dockerImage",
      "$.username",
      "$.password",
      "$.registryUrl",
      "$.registryId",
    ],
    "own-credentials",
  );

  // Q7: which setting pushes.
  const pushDocker = await createApp(environmentId, "push-docker");
  ok(await saveDocker(pushDocker, WHOAMI));
  ok(await call("POST", "application.update", { applicationId: pushDocker.id, registryId }));
  const pushedDocker = await deployApp(pushDocker);
  const pushDockerImage = await serviceImage(pushDocker.appName);
  const afterDockerPush = await catalog(registry);
  const afterDockerPushFixture = catalogFixture(afterDockerPush, "after-docker-source");
  const build = await createApp(environmentId, "push-build");
  ok(
    await call("POST", "application.saveGitProvider", {
      applicationId: build.id,
      customGitUrl: STATIC_URL,
      customGitBranch: STATIC_BRANCH,
      customGitBuildPath: "/",
      watchPaths: [],
      enableSubmodules: false,
    }),
  );
  ok(
    await call("POST", "application.saveBuildType", {
      applicationId: build.id,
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
  ok(await call("POST", "application.update", { applicationId: build.id, registryId }));
  const built = await deployApp(build, 600_000);
  const builtImage = await serviceImage(build.appName);
  const builtConfig = await call("GET", "docker.getConfig", { containerId: build.appName });
  const builtConfigFixture = fixture(builtConfig, [...ERROR_KEEP, "$.RepoTags"], "built-image");
  const builtTags = asArray(field(builtConfig.body, "RepoTags"))
    .map(String)
    .filter((tag) => tag.includes(build.appName));
  const afterBuild = await catalog(registry);
  const afterBuildFixture = catalogFixture(afterBuild, "after-build");
  const newRepos = (
    before: Record<string, ReadonlyArray<string>>,
    after: Record<string, ReadonlyArray<string>>,
  ) => Object.keys(after).filter((name) => !(name in before));

  // Q6: remove while applications reference the registry.
  const removed = await call("POST", "registry.remove", { registryId });
  const removedFixture = fixture(removed, REGISTRY_KEEP, "in-use");
  if (removed.status === 200) trackedRegistries.delete(registryId);
  const gone = await call("GET", "registry.one", { registryId });
  const goneFixture = fixture(gone, ERROR_KEEP, "after-remove");
  const buildAfter = ok(await call("GET", "application.one", { applicationId: build.id }));
  const buildAfterFixture = fixture(
    buildAfter,
    ["$.applicationId", "$.registryId", "$.registry"],
    "after-registry-remove",
  );
  const dockerAfter = ok(await call("GET", "application.one", { applicationId: pushDocker.id }));
  const missingRemove = await call("POST", "registry.remove", { registryId: MISSING_ID });
  const missingRemoveFixture = fixture(missingRemove, ERROR_KEEP, "not-found");

  // No login left behind: the puller without credentials again.
  ok(await saveDocker(puller, PRIVATE_IMAGE));
  const finalControl = await deployApp(puller);

  rows.push({
    id: "Q6",
    claim:
      "`registry.update` is a partial write that answers `true` and logs in again with the stored row; `registry.remove` does not refuse a registry in use: it answers the deleted row and sets each application's `registryId` to null.",
    verdict:
      partial.body === true &&
      field(afterPartial, "username") === REGISTRY_USER &&
      holds(afterPartial, registry.password) &&
      removed.status === 200 &&
      field(buildAfter.body, "registryId") === null
        ? "confirmed"
        : "partly",
    evidence: `With \`registryName\` only: ${answer(partial)} (${fx(partialFixture)}); the row kept \`username\`, \`registryUrl\` and the password: ${yesNo(field(afterPartial, "username") === REGISTRY_USER && field(afterPartial, "registryUrl") === REGISTRY_URL && holds(afterPartial, registry.password))}. With a wrong \`password\`: ${answer(wrong)} (${fx(wrongFixture)}), yet \`registry.all\` then held the wrong password: ${yesNo(holds(afterWrong, bad))}, so the row is written before the login that fails. Restored: ${answer(restored)}. \`registryType\` \`selfHosted\`: ${answer(otherType)}, failing ${failedFields(otherType)} (${fx(otherTypeFixture)}). An id that does not exist: ${answer(missingUpdate)} (${fx(missingUpdateFixture)}). \`registry.remove\` of a registry that two applications reference (one Docker source, one built): ${answer(removed)}, keys ${keysOf(removed.body)}, the password in it: ${yesNo(holds(removed.body, registry.password))} (${fx(removedFixture)}); \`registry.one\` then ${answer(gone)} (${fx(goneFixture)}); the built application's \`registryId\` ${code(field(buildAfter.body, "registryId"))} (${fx(buildAfterFixture)}), the Docker-source one's ${code(field(dockerAfter.body, "registryId"))}. An id that does not exist: ${answer(missingRemove)} (${fx(missingRemoveFixture)}).`,
  });
  rows.push({
    id: "Q7",
    claim:
      "A Docker-source application pulls a private image with its own `username`, `password` and `registryUrl`, not with `registryId`; `registryId` is where a built image is pushed, and a Docker-source application with `registryId` pushes its pulled image there too.",
    verdict:
      control.status === "error" &&
      afterLogout.status === "error" &&
      withRegistryId.status === "error" &&
      ownWrong.status === "error" &&
      own.status === "done" &&
      built.status === "done" &&
      newRepos(afterDockerPush, afterBuild).length > 0
        ? "confirmed"
        : "partly",
    evidence: `One application deploys ${code(PRIVATE_IMAGE.replace(HOST, "<host>"))}, the same row redeployed after each change. No credentials, before any login: ${deployedText(control)}. After \`registry.testRegistry\` with the right password, still no credentials: ${deployedText(afterTest)}. After a second registry row with the same URL was removed (${answer(twinRemoved)}, ${fx(twinRemovedFixture)}), which runs \`docker logout\`: ${deployedText(afterLogout)}. With \`registryId\` only (\`application.update\` ${answer(setRegistry)}): ${deployedText(withRegistryId)}; \`application.one\` shows \`registry\` keys ${keysOf(field(pullerOne.body, "registry"))} (${fx(pullerOneFixture)}). With its own \`username\`, a wrong \`password\` and \`registryUrl\`: ${deployedText(ownWrong)}. With the right password: ${deployedText(own)}; the service runs ${code(ownImage?.replace(HOST, "<host>"))}; \`application.one\` returns the application's own password in plain text: ${yesNo(holds(ownOne.body, registry.password))} (${fx(ownOneFixture)}). Push, Docker source: ${code(WHOAMI)} with \`registryId\` ${deployedText(pushedDocker)}; the service runs ${code(pushDockerImage)}; new repositories: ${list(newRepos(seeded, afterDockerPush).map(code))} (${fx(afterDockerPushFixture)}). Push, built: a \`static\` build of ${code(STATIC_URL)} with \`registryId\` ${deployedText(built)}; the service runs ${code(builtImage?.replace(HOST, "<host>"))}; \`docker inspect\` by the application's name finds the built image, tagged for this application ${list(builtTags.map((tag) => code(tag.replace(HOST, "<host>"))))} (${fx(builtConfigFixture)}); new repositories: ${list(newRepos(afterDockerPush, afterBuild).map(code))} (${fx(afterBuildFixture)}). Last, the first application without credentials once more, after the registry was removed: ${deployedText(finalControl)}.`,
  });
  note(
    SECTION,
    "Docker logins are kept in Dokploy's own Docker client",
    `Every login (\`registry.create\`, \`registry.update\`, \`registry.testRegistry\`, \`registry.testRegistryById\`, a deploy with the application's own credentials, a push to a registry) runs \`docker login\` in the Dokploy container, which stores the credentials for the registry host in its Docker client config. Every later pull on that server, by any application, uses them. \`registry.remove\` runs \`docker logout <registryUrl>\`, which also drops the login of any other registry row or application with the same host. The deploys above show it: no credentials failed before any login (${code(control.status)}), succeeded after \`testRegistry\` (${code(afterTest.status)}), failed after a logout (${code(afterLogout.status)}), and failed again at the end (${code(finalControl.status)}).`,
  );
  note(
    SECTION,
    "Image names",
    `From source and the catalog above: a push goes to \`<registryUrl>/<imagePrefix or username, lowercased>/<last path segment of the image>\`. A Docker-source application keeps running the image it pulled; a built application runs the pushed name, and Dokploy gives the Swarm service the registry's credentials. \`buildRegistryId\` and \`rollbackRegistryId\` are separate settings with the same push.`,
  );
};

// ---------------------------------------------------------------------------
// Part: certificates.

const CERT_KEEP = [
  ...ERROR_KEEP,
  "$.certificateId",
  "$.name",
  "$.certificatePath",
  "$.autoRenew",
  "$.organizationId",
  "$.serverId",
] as const;

/** Wait until what Traefik presents for a name passes a test. */
const waitPresented = async (
  sni: string,
  done: (value: Presented) => boolean,
  since: number,
  timeoutMs: number,
): Promise<{ ms: number | undefined; last: Presented }> => {
  const waited = await pollUntil({
    read: () => presented(sni),
    done,
    since,
    timeoutMs,
  });
  return { ms: waited.ms, last: waited.last };
};

const fileList = (files: ReadonlyArray<CertFile>, path: string | undefined): string =>
  list(
    files
      .filter((file) => path !== undefined && file.path.startsWith(`${path}/`))
      .map((file) =>
        code(`${file.path.replace(path ?? "", "<certificatePath>")} (${file.size} B)`),
      ),
  );

const certificatePart = async (environmentId: string): Promise<void> => {
  const SECTION = "Certificates";
  const host = `${PREFIX}cert-${suffix()}.invalid`;
  const stranger = `${PREFIX}stranger-${suffix()}.invalid`;
  const first = selfSigned(host);
  const second = selfSigned(host);
  const strangerPair = selfSigned(stranger);
  watchKey("stranger certificate private key", strangerPair.privatePem);
  watchKey("certificate private key", first.privatePem);
  watchKey("replacement certificate private key", second.privatePem);
  const checkerCompose = await createCompose(environmentId, "tls-check", checkerFile());
  const checkerDeployed = await deployCompose(checkerCompose);
  if (checkerDeployed.status !== "done") {
    throw new Error(`the checker deploy ended ${checkerDeployed.status}.`);
  }
  const up = await pollUntil({
    read: async () => {
      try {
        await certFiles();
        return true;
      } catch {
        return false;
      }
    },
    done: (value) => value,
    since: Date.now(),
    timeoutMs: 120_000,
    intervalMs: 2_000,
  });
  if (up.ms === undefined) throw new Error("the checker never answered.");
  const fallback = await presented(host);

  // Q8: create and reads.
  const empty = await call("POST", "certificates.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const name = `${PREFIX}cert-${suffix()}`;
  const input = {
    name,
    certificateData: first.certificatePem,
    privateKey: first.privatePem,
    autoRenew: false,
  };
  const sent = Date.now();
  const noOrg = await call("POST", "certificates.create", input);
  const noOrgFixture = fixture(noOrg, [...VALIDATION_KEEP, ...CERT_KEEP], "no-organization");
  let created = noOrg;
  if (noOrg.status === 200) {
    trackedCertificates.add(stringField(noOrg.body, "certificateId"));
  } else {
    created = await call("POST", "certificates.create", {
      ...input,
      organizationId: record.organizationId,
    });
  }
  ok(created);
  const createdFixture = fixture(created, CERT_KEEP);
  const certificateId = stringField(created.body, "certificateId");
  const certificatePath = stringField(created.body, "certificatePath");
  trackedCertificates.add(certificateId);
  const one = ok(await call("GET", "certificates.one", { certificateId }));
  const oneFixture = fixture(one, CERT_KEEP);
  const all = ok(await call("GET", "certificates.all"));
  const allFixture = fixture(ours(all, "name"), [
    "$[].certificateId",
    "$[].name",
    "$[].certificatePath",
    "$[].autoRenew",
    "$[].serverId",
    "$[].server",
  ]);
  const files = await certFiles();
  const seen = (value: Presented): string => {
    if (value.error !== undefined) return `an error, ${code(value.error)}`;
    if (value.sha256 === first.sha256) return "the first pair";
    if (value.sha256 === second.sha256) return "the second pair";
    if (value.sha256 === strangerPair.sha256) return "the router-less name's certificate";
    return "a certificate this probe did not upload";
  };
  const is =
    (sha256: string) =>
    (value: Presented): boolean =>
      value.sha256 === sha256;
  // Traefik makes a new default certificate at each reload, so a fallback is
  // any certificate that is not one of ours.
  const notOurs = (value: Presented): boolean =>
    value.sha256 !== undefined &&
    ![first, second, strangerPair].some((pair) => pair.sha256 === value.sha256);
  const waited = (served: { ms: number | undefined; last: Presented }, timeoutMs: number) =>
    served.ms === undefined
      ? `not within ${seconds(timeoutMs)}: it kept presenting ${seen(served.last)}`
      : `after ${seconds(served.ms)}`;
  const fileOnlyMs = 30_000;
  const servedFirst = await waitPresented(host, is(first.sha256), sent, fileOnlyMs);
  const strangerSeen = await presented(stranger);
  const app = await createApp(environmentId, "cert-app");
  ok(await saveDocker(app, WHOAMI));
  const deployed = await deployApp(app);
  const domain = await call("POST", "domain.create", {
    host,
    applicationId: app.id,
    port: 80,
    path: "/",
    https: true,
    certificateType: "none",
    domainType: "application",
  });
  const domainFixture = fixture(
    domain,
    [...ERROR_KEEP, "$.domainId", "$.host", "$.https", "$.certificateType", "$.customCertResolver"],
    "https-none",
  );
  const routed = await pollUntil({
    read: () => presented(host),
    done: (value) => value.status?.startsWith("HTTP/1.1 200") === true,
    since: Date.now(),
    timeoutMs: 60_000,
  });
  const plain = await traefikGet(host);

  // Q8: update and remove.
  const renamed = await call("POST", "certificates.update", {
    certificateId,
    name: `${name}-renamed`,
  });
  const renamedFixture = fixture(renamed, CERT_KEEP, "name-only");
  const filesAfterRename = await certFiles();
  const replacedAt = Date.now();
  const replaced = await call("POST", "certificates.update", {
    certificateId,
    certificateData: second.certificatePem,
    privateKey: second.privatePem,
  });
  const replacedFixture = fixture(replaced, CERT_KEEP, "new-pair");
  const filesAfterReplace = await certFiles();
  const chain = (list: ReadonlyArray<CertFile>) =>
    list.find((file) => file.path === `${certificatePath}/chain.crt`)?.sha256;
  const routedMs = 30_000;
  const servedSecond = await waitPresented(host, is(second.sha256), replacedAt, routedMs);
  // A certificate for a name no router matches, then a write directly in
  // the dynamic directory: `domain.update` rewrites the application's file.
  const strangerCreated = ok(
    await call("POST", "certificates.create", {
      name: `${name}-stranger`,
      certificateData: strangerPair.certificatePem,
      privateKey: strangerPair.privatePem,
      autoRenew: false,
      organizationId: record.organizationId,
    }),
  );
  const strangerId = stringField(strangerCreated.body, "certificateId");
  trackedCertificates.add(strangerId);
  const strangerBefore = await waitPresented(
    stranger,
    is(strangerPair.sha256),
    Date.now(),
    routedMs,
  );
  const domainId = stringField(domain.body, "domainId");
  const domainInput = {
    domainId,
    host,
    port: 80,
    path: "/",
    https: true,
    certificateType: "none",
    domainType: "application",
  };
  const touched = await call("POST", "domain.update", domainInput);
  const touchedFixture = fixture(touched, ERROR_KEEP, "rewrite");
  const servedSecondReloaded = await waitPresented(host, is(second.sha256), Date.now(), routedMs);
  const strangerReloaded = await waitPresented(
    stranger,
    is(strangerPair.sha256),
    Date.now(),
    routedMs,
  );
  const removedAt = Date.now();
  const removed = await call("POST", "certificates.remove", { certificateId });
  const removedFixture = fixture(removed, ["$", ...ERROR_KEEP]);
  if (removed.status === 200) trackedCertificates.delete(certificateId);
  const filesAfterRemove = await certFiles();
  const servedAfter = await waitPresented(host, notOurs, removedAt, routedMs);
  ok(await call("POST", "domain.update", domainInput));
  const servedAfterReloaded = await waitPresented(host, notOurs, Date.now(), routedMs);
  const unknownAfter = await presented(`${PREFIX}unknown-${suffix()}.invalid`);
  const defaultAfter =
    unknownAfter.sha256 !== undefined && servedAfterReloaded.last.sha256 === unknownAfter.sha256;
  ok(await call("POST", "application.delete", { applicationId: app.id }, LONG));
  trackedApps.delete(app.id);
  const gone = await call("GET", "certificates.one", { certificateId });
  const goneFixture = fixture(gone, ERROR_KEEP, "after-remove");
  const missingRemove = await call("POST", "certificates.remove", { certificateId: MISSING_ID });
  const missingRemoveFixture = fixture(missingRemove, ERROR_KEEP, "not-found");
  const oneHolds = holds(one.body, watched.get("certificate private key"));
  const allHolds = holds(all.body, watched.get("certificate private key"));
  rows.push({
    id: "Q8",
    claim:
      "`certificates.create` answers the row, private key included, and writes `chain.crt`, `privkey.key` and `certificate.yml` under `certificates/<certificatePath>/` in Traefik's dynamic directory; `certificates.one` and `certificates.all` return the private key in plain text; `certificates.update` with a new pair rewrites the files and `certificates.remove` answers `true` and deletes them; Traefik applies none of these until a file directly in the dynamic directory changes (a domain write does), and then serves a loaded certificate by SNI whether or not a router matches its name.",
    verdict:
      holds(created.body, watched.get("certificate private key")) &&
      oneHolds &&
      allHolds &&
      removed.body === true &&
      servedFirst.ms === undefined &&
      routed.last.sha256 === first.sha256 &&
      chain(filesAfterReplace) !== chain(files) &&
      servedSecond.ms === undefined &&
      strangerBefore.ms === undefined &&
      servedSecondReloaded.ms !== undefined &&
      strangerReloaded.ms !== undefined &&
      servedAfter.ms === undefined &&
      servedAfterReloaded.ms !== undefined &&
      defaultAfter
        ? "confirmed"
        : "partly",
    evidence: `With no fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). Without \`organizationId\`: ${noOrg.status === 200 ? "accepted" : `${answer(noOrg)}, failing ${failedFields(noOrg)}`} (${fx(noOrgFixture)}). The answer: ${answer(created)}, keys ${keysOf(created.body)}, the private key in it: ${yesNo(holds(created.body, watched.get("certificate private key")))}, \`certificatePath\` ${code(certificatePath.replace(/-[a-z0-9]{6}$/, "-<random>"))} (${fx(createdFixture)}). \`certificates.one\` holds the private key: ${yesNo(oneHolds)} (${fx(oneFixture)}); \`certificates.all\`: ${yesNo(allHolds)}, with \`server\` ${code(field(findBy(all.body, "certificateId", certificateId), "server"))} (${fx(allFixture)}). Files under \`/etc/dokploy/traefik/dynamic/certificates/\` right after the answer: ${fileList(files, certificatePath)}. With no router for the name yet, Traefik presented the new certificate ${waited(servedFirst, fileOnlyMs)} (before: Traefik's default certificate, the same one it presents for an unknown name: ${yesNo(strangerSeen.sha256 === fallback.sha256)}). A whoami application (${code(deployed.status)}) with an HTTPS domain on that name and \`certificateType\` \`none\` (${answer(domain)}, ${fx(domainFixture)}) answered ${code(routed.last.status)} over TLS through Traefik with the certificate ${routed.last.sha256 === first.sha256 ? "uploaded" : "not uploaded"}, after ${seconds(routed.ms)}; plain HTTP on the web entry point answered ${plain.status} to ${code(plain.location?.replace(host, "<host>"))}. \`certificates.update\` with \`name\` only: ${answer(renamed)}, keys ${keysOf(renamed.body)} (${fx(renamedFixture)}); files unchanged: ${yesNo(JSON.stringify(filesAfterRename) === JSON.stringify(files))}. With a new pair: ${answer(replaced)} (${fx(replacedFixture)}); \`chain.crt\` rewritten: ${yesNo(chain(filesAfterReplace) !== undefined && chain(filesAfterReplace) !== chain(files))}; with the application's router still in place, Traefik presented the second pair ${waited(servedSecond, routedMs)}. A second certificate for a name no router matches, created then: Traefik presented it ${waited(strangerBefore, routedMs)}. Then \`domain.update\` with the same values (${answer(touched)}, ${fx(touchedFixture)}), which rewrites the application's file directly in the dynamic directory: Traefik presented the second pair ${waited(servedSecondReloaded, routedMs)}, and the router-less name's certificate ${waited(strangerReloaded, routedMs)}. \`certificates.remove\`: ${answer(removed)} (${fx(removedFixture)}); files left for it: ${fileList(filesAfterRemove, certificatePath)}; Traefik, router still in place, stopped presenting it ${waited(servedAfter, routedMs)}, and after another \`domain.update\` ${waited(servedAfterReloaded, routedMs)}, presenting the same certificate as a name nothing was uploaded for (Traefik's default, made anew at each reload): ${yesNo(defaultAfter)}; \`certificates.one\` then ${answer(gone)} (${fx(goneFixture)}). An id that does not exist: ${answer(missingRemove)} (${fx(missingRemoveFixture)}).`,
  });
  note(
    SECTION,
    "How Traefik gets the certificate",
    "From source: Dokploy writes `certificate.yml` with `tls.certificates[{certFile, keyFile}]` next to the PEM files in `/etc/dokploy/traefik/dynamic/certificates/<certificatePath>/`; Traefik's file provider watches `/etc/dokploy/traefik/dynamic` and adds the pair to its default store, where it is chosen by SNI whatever the domain's `certificateType`. Q8 shows the watch reacts only to files directly in that directory: a certificate written, replaced or deleted under `certificates/` takes effect at the next write there, such as a domain change, so a provider that changes a certificate should not expect Traefik to follow on its own. A domain never names a certificate. The private key column is stored as sent, not encrypted. With `serverId`, the files are written over SSH on that server instead.",
  );
};

// ---------------------------------------------------------------------------
// Part: servers.

const SERVER_KEEP = [
  ...ERROR_KEEP,
  "$.serverId",
  "$.name",
  "$.description",
  "$.ipAddress",
  "$.port",
  "$.username",
  "$.appName",
  "$.enableDockerCleanup",
  "$.buildsConcurrency",
  "$.serverStatus",
  "$.serverType",
  "$.command",
  "$.sshKeyId",
  "$.telemetryProviderIds",
  "$.organizationId",
  "$.createdAt",
  "$.sshKey.sshKeyId",
  "$.sshKey.name",
  "$.sshKey.privateKey",
  "$.deployments",
  "$.vectorAgentRemovalWarning",
] as const;

const serverInput = (sshKeyId: string | null, extra: Record<string, unknown> = {}) => ({
  name: `${PREFIX}server-${suffix()}`,
  description: `${PREFIX}marker`,
  ipAddress: UNREACHABLE_IP,
  port: 22,
  username: "root",
  sshKeyId,
  serverType: "deploy",
  enableDockerCleanup: false,
  ...extra,
});

const serverPart = async (environmentId: string): Promise<void> => {
  const SECTION = "Servers";
  const key = await createSshKey("server-key", { organizationId: record.organizationId });
  if (key.id === undefined) throw new Error("the server's SSH key was not created.");
  const keyKind = "ssh private key (server-key)";

  // Q9: create.
  const empty = await call("POST", "server.create", {});
  const emptyFixture = fixture(empty, VALIDATION_KEEP, "missing-fields");
  const minimalInput: Record<string, unknown> = serverInput(key.id);
  delete minimalInput.description;
  delete minimalInput.serverType;
  delete minimalInput.enableDockerCleanup;
  const minimal = await call("POST", "server.create", minimalInput);
  const minimalFixture = fixture(minimal, SERVER_KEEP, "minimal");
  const minimalId = field(minimal.body, "serverId");
  if (typeof minimalId === "string") {
    trackedServers.add(minimalId);
    // The default schedules a daily Docker clean-up; turn it off so no job is left.
    await call("POST", "server.update", {
      ...minimalInput,
      serverId: minimalId,
      description: null,
      serverType: "deploy",
      enableDockerCleanup: false,
    });
  }
  const input = serverInput(key.id);
  const created = ok(await call("POST", "server.create", input));
  const createdFixture = fixture(created, SERVER_KEEP);
  const serverId = stringField(created.body, "serverId");
  trackedServers.add(serverId);
  const one = ok(await call("GET", "server.one", { serverId }));
  const oneFixture = fixture(one, SERVER_KEEP);
  const all = ok(await call("GET", "server.all"));
  const allFixture = fixture(ours(all, "name"), [
    "$[].serverId",
    "$[].name",
    "$[].ipAddress",
    "$[].sshKeyId",
    "$[].totalSum",
    "$[].metricsConfig",
  ]);
  const reads: Array<string> = [];
  for (const operation of ["server.withSSHKey", "server.buildServers", "server.count"]) {
    const exchange = await call("GET", operation);
    const body = Array.isArray(exchange.body) ? ours(exchange, "name") : exchange;
    const name = fixture(
      body,
      Array.isArray(exchange.body)
        ? ["$[].serverId", "$[].name", "$[].sshKeyId"]
        : ["$", ...ERROR_KEEP],
    );
    reads.push(
      `\`${operation}\` ${answer(exchange)}, key held: ${yesNo(holds(exchange.body, watched.get(keyKind)))} (${fx(name)})`,
    );
  }
  const keyInReads = [one, all].filter((item) => holds(item.body, watched.get(keyKind))).length;

  // Q9: update.
  const partial = await call("POST", "server.update", { serverId, name: `${PREFIX}renamed` });
  const partialFixture = fixture(partial, VALIDATION_KEEP, "name-only");
  const fullNoCleanup: Record<string, unknown> = {
    ...input,
    serverId,
    name: `${input.name}-renamed`,
  };
  delete fullNoCleanup.enableDockerCleanup;
  const updated = await call("POST", "server.update", fullNoCleanup);
  const updatedFixture = fixture(updated, SERVER_KEEP, "cleanup-omitted");
  const afterUpdate = ok(await call("GET", "server.one", { serverId }));
  const offAgain = await call("POST", "server.update", { ...input, serverId });
  const commandSet = await call("POST", "server.update", {
    ...input,
    serverId,
    command: "echo alchemy-test",
  });
  const afterCommand = ok(await call("GET", "server.one", { serverId }));
  const commandCleared = await call("POST", "server.update", { ...input, serverId });
  const afterCommandCleared = ok(await call("GET", "server.one", { serverId }));

  // Q9: validate and setupLog for unreachable hosts.
  const validated = await timed(() => call("GET", "server.validate", { serverId }, LONG));
  const validatedFixture = fixture(validated.exchange, ["$", ...ERROR_KEEP], "unreachable");
  const setupLog = await call("GET", "server.setupLog", { serverId });
  const setupLogFixture = fixture(setupLog, ["$", ...ERROR_KEEP], "never-set-up");
  const security = await timed(() => call("GET", "server.security", { serverId }, LONG));
  const securityFixture = fixture(security.exchange, ["$", ...ERROR_KEEP], "unreachable");
  const refusing = ok(
    await call("POST", "server.create", serverInput(null, { ipAddress: "127.0.0.1", port: 1 })),
  );
  const refusingId = stringField(refusing.body, "serverId");
  trackedServers.add(refusingId);
  const noKey = await timed(() => call("GET", "server.validate", { serverId: refusingId }, LONG));
  const noKeyFixture = fixture(noKey.exchange, ["$", ...ERROR_KEEP], "no-ssh-key");
  ok(
    await call("POST", "server.update", {
      ...serverInput(key.id, { ipAddress: "127.0.0.1", port: 1 }),
      serverId: refusingId,
    }),
  );
  const refused = await timed(() => call("GET", "server.validate", { serverId: refusingId }, LONG));
  const refusedFixture = fixture(refused.exchange, ["$", ...ERROR_KEEP], "connection-refused");
  const missingValidate = await call("GET", "server.validate", { serverId: MISSING_ID });
  const missingSetupLog = await call("GET", "server.setupLog", { serverId: MISSING_ID });
  const missingSetupLogFixture = fixture(missingSetupLog, ERROR_KEEP, "not-found");

  // Q9: remove with and without resources.
  const app = await createApp(environmentId, "on-server", { serverId: refusingId });
  const services = await call("GET", "server.getServices", { serverId: refusingId });
  const servicesFixture = fixture(services, ["$[].type", "$[].name", ...ERROR_KEEP]);
  const allWithApp = findBy(ok(await call("GET", "server.all")).body, "serverId", refusingId);
  const busy = await timed(() => call("POST", "server.remove", { serverId: refusingId }, LONG));
  const busyFixture = fixture(busy.exchange, SERVER_KEEP, "with-application");
  const appDeleted = await timed(() =>
    call("POST", "application.delete", { applicationId: app.id }, LONG),
  );
  if (appDeleted.exchange.status === 200) trackedApps.delete(app.id);
  const freed = await timed(() => call("POST", "server.remove", { serverId: refusingId }, LONG));
  const freedFixture = fixture(freed.exchange, SERVER_KEEP, "after-application-delete");
  if (freed.exchange.status === 200) trackedServers.delete(refusingId);
  const plainRemove = await timed(() => call("POST", "server.remove", { serverId }, LONG));
  const plainRemoveFixture = fixture(plainRemove.exchange, SERVER_KEEP);
  if (plainRemove.exchange.status === 200) trackedServers.delete(serverId);
  const gone = await call("GET", "server.one", { serverId });
  const goneFixture = fixture(gone, ERROR_KEEP, "after-remove");
  const removeHolds = holds(plainRemove.exchange.body, watched.get(keyKind));

  rows.push({
    id: "Q9",
    claim:
      "`server.create` registers a server without contacting it and answers the row; no read returns the SSH private key; `server.update` is a full write; `server.remove` refuses while a service is on the server; `server.validate` fails with the SSH error for an unreachable host and `server.setupLog` answers null before any setup.",
    verdict:
      created.status === 200 &&
      keyInReads === 0 &&
      partial.status === 400 &&
      busy.exchange.status !== 200 &&
      freed.exchange.status === 200 &&
      validated.exchange.status !== 200
        ? "confirmed"
        : "partly",
    evidence: `Create. With no fields: ${answer(empty)}, failing ${failedFields(empty)} (${fx(emptyFixture)}). Without \`description\`, \`serverType\` and \`enableDockerCleanup\`: ${answer(minimal)}${minimal.status === 200 ? `, \`enableDockerCleanup\` ${code(field(minimal.body, "enableDockerCleanup"))}, \`serverType\` ${code(field(minimal.body, "serverType"))}` : `, failing ${failedFields(minimal)}`} (${fx(minimalFixture)}). With all of them, host ${code(UNREACHABLE_IP)}: ${answer(created)}, keys ${keysOf(created.body)}, \`serverStatus\` ${code(field(created.body, "serverStatus"))} (${fx(createdFixture)}). Reads. \`server.one\`: \`sshKey\` keys ${keysOf(field(one.body, "sshKey"))} with \`privateKey\` ${code(field(one.body, "sshKey", "privateKey"))}, \`deployments\` ${code(field(one.body, "deployments"))}, key held: ${yesNo(holds(one.body, watched.get(keyKind)))} (${fx(oneFixture)}); \`server.all\`: \`totalSum\` ${code(field(findBy(all.body, "serverId", serverId), "totalSum"))}, key held: ${yesNo(holds(all.body, watched.get(keyKind)))} (${fx(allFixture)}); ${reads.join("; ")}. Update. With \`name\` only: ${answer(partial)}, failing ${failedFields(partial)} (${fx(partialFixture)}). A full update without \`enableDockerCleanup\` on a server created with it false: ${answer(updated)} (${fx(updatedFixture)}), read back ${code(field(afterUpdate.body, "enableDockerCleanup"))}; set false again: ${answer(offAgain)}. \`command\` set (${answer(commandSet)}) read back ${code(field(afterCommand.body, "command"))}; then a full update without \`command\` (${answer(commandCleared)}) read back ${code(field(afterCommandCleared.body, "command"))}. Unreachable hosts. \`server.validate\` on ${code(UNREACHABLE_IP)}: ${answer(validated.exchange)} after ${seconds(validated.ms)} (${fx(validatedFixture)}); \`server.security\`: ${answer(security.exchange)} after ${seconds(security.ms)} (${fx(securityFixture)}); \`server.setupLog\`: ${answer(setupLog)}, body ${code(setupLog.body)} (${fx(setupLogFixture)}); for an id that does not exist ${answer(missingSetupLog)} (${fx(missingSetupLogFixture)}), and \`server.validate\` ${answer(missingValidate)}. A server on \`127.0.0.1:1\` without an SSH key: \`server.validate\` ${answer(noKey.exchange)} after ${seconds(noKey.ms)} (${fx(noKeyFixture)}); with one: ${answer(refused.exchange)} after ${seconds(refused.ms)} (${fx(refusedFixture)}). Remove. With an application on it (\`server.getServices\` ${answer(services)}, ${fx(servicesFixture)}; \`totalSum\` ${code(field(allWithApp, "totalSum"))}): ${answer(busy.exchange)} (${fx(busyFixture)}). \`application.delete\` of that application, whose clean-up runs over SSH and fails: ${answer(appDeleted.exchange)} after ${seconds(appDeleted.ms)}. Then \`server.remove\`: ${answer(freed.exchange)} after ${seconds(freed.ms)}, keys ${keysOf(freed.exchange.body)} (${fx(freedFixture)}). The first server, with nothing on it: ${answer(plainRemove.exchange)} after ${seconds(plainRemove.ms)}, \`vectorAgentRemovalWarning\` ${code(field(plainRemove.exchange.body, "vectorAgentRemovalWarning"))}, key held: ${yesNo(removeHolds)} (${fx(plainRemoveFixture)}); \`server.one\` then ${answer(gone)} (${fx(goneFixture)}).`,
  });
  note(
    SECTION,
    "What server.create does besides the row",
    "From source: with `enableDockerCleanup` true (the default when it is left out), create and update register a daily Docker clean-up job in the Dokploy process for that server; update with false cancels it, and `server.remove` does not, so a removed server's job stays registered until Dokploy restarts and fails at each run. `server.remove` also tries to remove a Vector agent over SSH when the server has an SSH key and reports a failure in `vectorAgentRemovalWarning` instead of refusing, and deletes the server's deployment rows and logs.",
  );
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

/** Every operation path the published SDK defines, such as `sshKey.create`. */
const sdkOperations = (): ReadonlySet<string> => {
  const operations = new Set<string>();
  for (const file of readdirSync(SDK_DIR)) {
    const text = readFileSync(join(SDK_DIR, file), "utf8");
    for (const match of text.matchAll(/uri: "\/([^"]+)"/g)) operations.add(match[1] ?? "");
  }
  return operations;
};

/** The request interface the SDK declares for an operation, by its method name. */
const sdkRequest = (file: string, name: string): string => {
  const text = readFileSync(join(SDK_DIR, file), "utf8");
  const match = new RegExp(`export interface ${name}Request \\{([\\s\\S]*?)\\n\\}`).exec(text);
  return [...(match?.[1] ?? "").matchAll(/^\s*(\w+)(\?)?:/gm)]
    .map((entry) => `${entry[1] ?? ""}${entry[2] ?? ""}`)
    .join(", ");
};

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const PART_INTRO: Record<Part, string> = {
  "ssh-key": "SSH keys",
  registry: "Registries and private images",
  certificate: "Certificates and Traefik",
  server: "Servers, registration only",
};

const sdkRow = (notes: ReadonlyArray<Notes>): Row => {
  const defined = sdkOperations();
  const used = [...new Set(notes.flatMap((item) => item.operations))].toSorted();
  const missing = used.filter((operation) => !defined.has(operation));
  const requestNotes = [
    `\`sshKey.create\` requires \`organizationId\` (${code(sdkRequest("ssh_key.ts", "CreateSshKey"))}), as Dokploy's schema does, though Dokploy stores the caller's organization whatever is sent (Q1)`,
    `\`certificates.create\` requires \`organizationId\` and offers \`certificateId\` (${code(sdkRequest("certificates.ts", "CreateCertificate"))}); Dokploy refuses a create without \`organizationId\` (Q8)`,
    `\`registry.create\` requires \`imagePrefix\`, nullable (${code(sdkRequest("registry.ts", "CreateRegistry"))}); Dokploy refuses a create without it (Q5)`,
    "from source, `registry.update` offers `organizationId` and `createdAt`, which Dokploy's schema omits, and `registry.testRegistryById` makes `registryId` optional, which Dokploy answers with a 400 (Q5)",
    `\`server.create\` requires \`description\`, \`sshKeyId\` and \`serverType\` (${code(sdkRequest("server.ts", "CreateServer"))}), as Dokploy does (Q9)`,
    "`server.update` requires every field but `enableDockerCleanup` and `command`, as Dokploy does, and does not say that an omitted `enableDockerCleanup` is written as `true` (Q9)",
    "every response is typed `unknown`, so none of the secrets above (`sshKey.one`'s `privateKey`, `registry.all`'s `password`, `certificates.one`'s `privateKey`, an application's `password`) is marked sensitive for the SDK's debug log",
  ];
  return {
    id: "Q10",
    claim:
      "The published SDK has every operation these probes call except `server.setupLog`; its create requests require the same fields Dokploy does, and every response is typed `unknown`.",
    verdict: missing.length === 1 && missing[0] === "server.setupLog" ? "confirmed" : "partly",
    evidence: `\`@distilled.cloud/dokploy\` defines ${defined.size} operations. Of the ${used.length} the parts called, it lacks ${list(missing.map(code))}. From source it also lacks \`server.generateConnectCommand\`, \`server.connectStatus\` and \`server.connectFailure\` (the connect-token flow), and \`server.setupWithLogs\` is a subscription. Request types, checked against the live answers: ${requestNotes.join("; ")}.`,
  };
};

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const order = (id: string) => Number(id.replace(/^Q/, ""));
  const allRows = [
    ...notes.flatMap((item) => item.rows),
    ...(notes.length > 0 ? [sdkRow(notes)] : []),
  ].toSorted((left, right) => order(left.id) - order(right.id));
  const runs = notes.map((item) => `\`${item.part}\` on ${item.date}`).join(", ");
  return [
    DEPS_A_HEADING,
    "",
    `Written by \`probes/deps-a.ts\` (\`mise exec -- pnpm probes:deps-a\`, or one part at a time with \`mise exec -- node probes/deps-a.ts <part>\`) against Dokploy ${notes[0]?.version ?? record.dokployVersion}. Parts run: ${runs || "none"}. Everything is named \`${PREFIX}*\`. SSH keys are fresh RSA pairs and certificates fresh self-signed P-256 pairs, generated in the probe; fixtures record only the type of a private key field. Made-up passwords are replaced with \`canary-<redacted>\`. The registry part runs ${code(REGISTRY_IMAGE)} as a raw Compose service on port ${REGISTRY_PORT}; the certificate part runs a ${code(PYTHON_IMAGE)} checker on port ${CHECK_PORT} that opens TLS connections to \`dokploy-traefik:443\` and lists the files under \`/etc/dokploy/traefik/dynamic/certificates\` (names and sizes). Fixtures are under \`probes/fixtures/deps-a/<part>/\`; \`registry.catalog.*.json\` files are read from the registry's own API.`,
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
      .flatMap(([name, grouped]) => [
        "",
        `### ${name}`,
        "",
        "| Topic | Evidence |",
        "|---|---|",
        ...grouped.flatMap((section) =>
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
  "ssh-key": sshKeyPart,
  registry: registryPart,
  certificate: certificatePart,
  server: serverPart,
};

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rows = [];
  sections = new Map();
  watched.clear();
  plainAnswers.clear();
  called.clear();
  rmSync(join(DIR, part), { recursive: true, force: true });
  const swept = await sweep();
  const sweptTotal = Object.values(swept).reduce((sum, count) => sum + count, 0);
  if (sweptTotal > 0) {
    console.log(`deps-a probes: removed ${JSON.stringify(swept)} left by an earlier run.`);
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
    note("Secrets in answers", `Watched values seen in answers (\`${part}\`)`, answered);
  }
  const counts = Object.entries(left.counts)
    .map(([operation, count]) => `\`${operation}\` ${count}`)
    .join(", ");
  const cleanup = `Rows named \`${PREFIX}*\` left: ${counts} (\`${part}/*.after-cleanup.json\`). The final sweep removed ${final.services} service(s), ${final.servers} server(s), ${final.certificates} certificate(s), ${final.registries} registr(ies), ${final.sshKeys} SSH key(s), ${final.projects} project(s) and ${final.images} local image tag(s). Test ports still answering: ${list(left.published.map(String))}.`;
  const dirty =
    Object.values(left.counts).reduce((sum, count) => sum + count, 0) + left.published.length > 0;
  console.log(`deps-a probes: ${part}: ${printable(cleanup)}`);
  if (failure !== undefined) {
    console.error(`deps-a probes: ${part} failed: ${printable(errorText(failure))}`);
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
  for (const row of rows) console.log(`deps-a probes: ${row.id} ${row.verdict}`);
  return !dirty;
};

const main = async (): Promise<number> => {
  const asked = process.argv.slice(2);
  const unknown = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
  if (unknown.length > 0) {
    console.error(
      `deps-a probes: unknown part(s) ${unknown.join(", ")}; parts are ${PARTS.join(", ")}.`,
    );
    return 2;
  }
  const parts = asked.length === 0 ? PARTS : (asked as ReadonlyArray<Part>);
  let clean = true;
  for (const part of parts) clean = (await runPart(part)) && clean;
  const text = joinResults({ ...readResults(), depsA: resultText() });
  writeSafe(RESULTS_PATH, safeText(text, "RESULTS.md"));
  const scan = scanForSecrets(PROBES_DIR);
  console.log(
    `deps-a probes: secret scan of ${scan.files} files under probes/: ${scan.withSecret === 0 ? "no secret found" : `secrets found in ${scan.withSecret} file(s)`}, ${scan.withCanary === 0 ? "no canary found" : `canaries found in ${scan.withCanary} file(s)`}.`,
  );
  return clean && scan.withSecret + scan.withCanary === 0 ? 0 : 1;
};

process.exitCode = await main();
