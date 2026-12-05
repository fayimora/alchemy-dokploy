/**
 * Probe a remote server Dokploy deploys to over SSH: what setup, validation,
 * the Docker reads, domains, deletes, one workload of each kind and a backup
 * do on the remote test server, with SSH up and with SSH cut. Writes
 * fixtures under `probes/fixtures/remote/<part>/` and the part of
 * `probes/RESULTS.md` from "Remote server probes". Not yet run against a
 * remote server.
 *
 * Run with `mise exec -- pnpm probes:remote [part]`, holding the shared live
 * lock, with the remote tunnel open (`infra/remote-tunnel.sh start`), on a
 * remote used by nothing else. Before any write it checks that
 * test/guard.ts accepts DOKPLOY_URL and DOKPLOY_API_KEY, that the remote
 * record belongs to that panel and organization, that the record's address
 * is a public IPv4 address that is neither the panel's stored address nor
 * the panel host's recorded one, that the machine there offers the pinned
 * host key. It then acts on an earlier run's journal, if any, and only then
 * checks, when the record names a Dokploy server and Swarm node, that
 * Dokploy still reports both, and that the tunnel is open. Before the first
 * setup it refuses a remote that any Dokploy row it did not create points
 * at.
 *
 * It registers the server itself with raw calls, under an SSH key row made
 * from the key at `.alchemy/test-server/remote/dokploy_ed25519`. Every create
 * is written to a journal under `.alchemy/test-server/remote/` before it is
 * sent and again with its id, with a marker unique to the attempt in the
 * row's name; so is every change to the firewall or to Traefik before it is
 * made. Cleanup removes only what the journal names: workloads, then their
 * Docker objects and files on the host, then projects, destinations, server
 * rows and the key row, each only once what depends on it is proved gone.
 * A run that finds an earlier run's journal puts back SSH and Traefik first,
 * cleans up, and refuses to start while anything is left. Docker, Swarm and
 * Traefik, once installed, stay on the server.
 *
 * The answers are grouped by gate, G1 to G8. The parts:
 *
 * - `main` (the default): G1 to G7, and the shape of the node listing for G8.
 * - `identity`: G8 again, to run after the server was rebooted. It compares
 *   the boot id and the Swarm node id with the ones the main part kept in
 *   `.alchemy/test-server/remote/probe-identity.json`.
 *
 * Steps that cut the panel's SSH with `infra/remote-block.sh`, stop Traefik,
 * or run an install bound to fail run only with
 * ALCHEMY_PROBE_ALLOW_REMOTE_DISRUPT=1. Without it they are recorded as
 * skipped. SSH and Traefik are put back in `finally`, and on SIGINT and
 * SIGTERM, before the process exits.
 *
 * No fixture or note holds the remote's or the panel's address, a key, a
 * token or command output: addresses become placeholders, error messages
 * become a status and a category, and logs are recorded as sizes and the
 * known lines they contain. A claim the reads cannot settle is recorded as
 * inconclusive.
 */
import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import postgresClient from "postgres";
import { REMOTE_RECORD_PATH, assertTestTarget, readRemoteRecord } from "../test/guard.ts";
import { testInstance } from "../test/instance.ts";
import {
  type Exchange,
  FIXTURES_DIR,
  type Method,
  PROBES_DIR,
  REMOTE_HEADING,
  RESULTS_PATH,
  asArray,
  field,
  fixtureName,
  joinResults,
  makeCanary,
  makeClient,
  readResults,
  registerSecret,
  safeText,
  scanForSecrets,
  writeSafe,
} from "./lib.ts";
import {
  type CutEvidence,
  type HostAnswer,
  type HostState,
  MIN_CUT_SAMPLES,
  type NodeSample,
  type PgOutcome,
  type RebootCase,
  type RowAbsence,
  type SetupSample,
  absenceCheck,
  composeContainer,
  cutNotEstablished,
  cutRefusal,
  emptyCheck,
  freshnessOf,
  nodeSamplesCheck,
  notRunning,
  pgCheck,
  pgOutcomeOf,
  queueCheck,
  rebootCase,
  routeChecks,
  routedHosts,
  rowAbsence,
  serviceContainer,
  setupCorrelation,
  setupHeldOpen,
  shapeOf,
  warningCategory,
  workloadState,
} from "./remote-gates.ts";
import {
  type Child,
  type HostEntry,
  type Journal,
  type JournalScope,
  type Listed,
  type RowEntry,
  type RowKind,
  addUserScript,
  cascadeRefusal,
  foreignRegistrationRefusal,
  hostEntriesFor,
  hostPresenceScript,
  hostRemoved,
  hostSweepScript,
  isResolved,
  journalFileName,
  liveIds,
  loadJournal,
  parsePresence,
  placementRefusal,
  recoverIntent,
  saveJournal,
  unresolved,
  updateRow,
  userFreeScript,
  withDisruption,
  withHost,
  withRow,
} from "./remote-journal.ts";
import {
  type Check,
  CLUSTER_NODE_KEEP,
  type KeptIdentity,
  DISRUPT_FLAG,
  ERROR_PATHS,
  GateBook,
  INSPECT_KEEP,
  type Notes,
  type OwnedKey,
  REMOTE_PREFIX as PREFIX,
  type Read,
  SERVER_KEEP,
  SWARM_NODE_KEEP,
  type SafeError,
  blockStateOf,
  composeDeleteRefusal,
  disruptAllowed,
  emptyOwned,
  identityFileText,
  isBootId,
  keptErrorText,
  keyscanFingerprints,
  makeRedactor,
  parseIdentity,
  probeError,
  projectValidation,
  registrationRefusal,
  remoteFixtureText,
  remoteResultsText,
  remoteTargetRefusal,
  rowIdentityRefusal,
  safeError,
  safeErrorText,
  safeName,
  setupNameRefusal,
  writeRefusal,
} from "./remote-lib.ts";

const PARTS = ["main", "identity"] as const;
type Part = (typeof PARTS)[number];

const ROOT = resolve(PROBES_DIR, "..");
const DIR = join(FIXTURES_DIR, "remote");
const INSTANCE = testInstance();
const SERVER_DIR = join(ROOT, INSTANCE.serverDir);
const REMOTE_DIR = join(SERVER_DIR, "remote");
const KEY_PATH = join(REMOTE_DIR, "dokploy_ed25519");
const OPERATOR_KEY = join(REMOTE_DIR, "id_ed25519");
const KNOWN_HOSTS = join(REMOTE_DIR, "known_hosts");
/** The panel host's address, as infra/up.sh records it (HOST_FILE in infra/lib.sh). */
const PANEL_HOST_PATH = join(SERVER_DIR, "host");
const IDENTITY_PATH = join(REMOTE_DIR, "probe-identity.json");
const BLOCK_SCRIPT = join(ROOT, "infra", "remote-block.sh");
const rel = (path: string): string => relative(ROOT, path);
/** ssh as infra/lib.sh runs it: no user config or agent, and only the pinned host key. */
const OPERATOR_SSH = [
  "-F",
  "/dev/null",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "IdentityAgent=none",
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-i",
  OPERATOR_KEY,
  "-o",
  `UserKnownHostsFile=${KNOWN_HOSTS}`,
];
/** The operator's ssh to the remote as a command to print; the address is read from the record. */
const OPERATOR_SSH_TEXT = `ssh -i ${rel(OPERATOR_KEY)} -o UserKnownHostsFile=${rel(KNOWN_HOSTS)} root@"$(jq -r .address ${REMOTE_RECORD_PATH})"`;
const LOCAL = "127.0.0.1";
/** The remote tunnel's ports (REMOTE_TRAEFIK_PORT and REMOTE_TEST_PORTS in infra/lib.sh). */
const REMOTE_TRAEFIK_PORT = 33080;
const MINIO_PORT = 33081;
const PG_PORT = 33082;
const WHOAMI = "traefik/whoami:v1.11";
const PG_IMAGE = "postgres:17.5-alpine";
const MINIO_IMAGE =
  "pgsty/minio:RELEASE.2026-06-18T00-00-00Z@sha256:dacff8306a6e0a734518533992dbdcca26bc1ca47f77cf47cb9945725f92b29b";
const DB_NAME = "alchemy_test";
const DB_USER = "alchemy_test";
const REGION = "us-east-1";
/** A cron expression for rows that never run on their own: they stay disabled too. */
const NEVER = "0 0 1 1 *";
const FINAL = new Set(["done", "error", "cancelled"]);
/** How long the setup call may stay open: it holds the request for the whole install. */
const SETUP_MS = 1_800_000;
const LONG_MS = 900_000;
/** A read or delete with SSH cut waits for Dokploy's SSH timeouts. */
const CUT_MS = 600_000;
/** How often `cluster.getNodes` is sampled while SSH is cut. */
const SAMPLE_EVERY_MS = 20_000;
/** How long the recovery on SIGINT or SIGTERM may take before the process gives up. */
const RECOVERY_MS = 900_000;
/** Lines of the setup log whose presence is recorded; nothing else of the log is kept. */
const SETUP_MARKERS = [
  "Running as root",
  "with sudo privileges",
  "Already part of a Docker Swarm",
  "Non-root user requires passwordless sudo access",
  "Swarm initialized",
  "Network created",
  "Network dokploy-network already exists",
  "Traefik already exists",
  "Traefik version",
  "Traefik migrated to Standalone",
  "Setup Server: ✅",
  "❌",
] as const;
const NOSUDO_MARKER = "Non-root user requires passwordless sudo access";

const fail = (message: string): never => {
  console.error(`remote probes: ${message}`);
  process.exit(1);
};

// ---------------------------------------------------------------------------
// The guard: the record first, then the panel, then the record against the
// panel, the panel host and the machine at the record's address.

const asked = process.argv.slice(2);
const unknownParts = asked.filter((name) => !(PARTS as ReadonlyArray<string>).includes(name));
if (unknownParts.length > 0) {
  fail(`unknown part(s) ${unknownParts.join(", ")}; parts are ${PARTS.join(", ")}.`);
}

let remote: ReturnType<typeof readRemoteRecord>;
let target: Awaited<ReturnType<typeof assertTestTarget>>;
try {
  remote = readRemoteRecord();
  target = await assertTestTarget({
    url: process.env.DOKPLOY_URL,
    apiKey: process.env.DOKPLOY_API_KEY,
  });
} catch (error) {
  fail(error instanceof Error ? error.message : "the guard could not run.");
  throw error;
}
const client = makeClient(target.origin, process.env.DOKPLOY_API_KEY ?? "");
const execFileAsync = promisify(execFile);

/** SHA-256 fingerprints of the ed25519 host keys the remote's address offers now. */
const scanHostKeys = async (): Promise<ReadonlyArray<string>> => {
  try {
    const { stdout } = await execFileAsync(
      "ssh-keyscan",
      ["-T", "10", "-t", "ed25519", remote.address],
      {
        timeout: 60_000,
      },
    );
    return keyscanFingerprints(stdout);
  } catch {
    return [];
  }
};

const readPanelHost = (): string | undefined => {
  try {
    const text = readFileSync(PANEL_HOST_PATH, "utf8").trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
};

const panelIp = await client.call("GET", "settings.getIp");
const panelAddress = panelIp.status === 200 ? panelIp.body : undefined;
const panelHost = readPanelHost();
const refused = remoteTargetRefusal({
  remote,
  target,
  panelAddress,
  panelHost,
  scannedFingerprints: await scanHostKeys(),
});
if (refused !== undefined) fail(`Refusing to run against the remote test server: ${refused}`);
const panelAddresses = [...new Set([String(panelAddress), panelHost ?? ""])].filter(
  (address) => address !== "",
);
const redact = makeRedactor({ remote: remote.address, panel: panelAddresses });
// The redaction removes the addresses and the fingerprint; these stop any write that still holds one.
registerSecret(remote.address);
for (const address of panelAddresses) registerSecret(address);
registerSecret(remote.sshHostKeyFingerprint);

/**
 * Why the Dokploy server and Swarm node the record names, if any, are not
 * reported any more. Read after an earlier run's journal is acted on: a cut
 * that run left in place fails the node read.
 */
const recordedRegistrationRefusal = async (): Promise<string | undefined> => {
  if (remote.serverId === undefined && remote.nodeId === undefined) return undefined;
  const read = async (operation: string) =>
    remote.serverId === undefined
      ? undefined
      : await client.call("GET", operation, { serverId: remote.serverId });
  return registrationRefusal({
    remote,
    server: await read("server.one"),
    nodes: await read("cluster.getNodes"),
  });
};

/** The key Dokploy connects with. Its private half is never written anywhere. */
const readKeyPair = (): { readonly privateKey: string; readonly publicLine: string } => {
  let privateKey: string;
  let publicText: string;
  try {
    privateKey = readFileSync(KEY_PATH, "utf8");
    publicText = readFileSync(`${KEY_PATH}.pub`, "utf8");
  } catch {
    return fail(`there is no Dokploy key at ${KEY_PATH}. Run infra/remote-up.sh first.`);
  }
  const [type = "", data = ""] = publicText.trim().split(/\s+/);
  if (type !== "ssh-ed25519" || !/^[A-Za-z0-9+/]+=*$/.test(data)) {
    return fail(`${KEY_PATH}.pub is not an ed25519 public key.`);
  }
  registerSecret(privateKey.trim());
  registerSecret(data);
  return { privateKey, publicLine: `${type} ${data}` };
};
const keyPair = readKeyPair();

const disruptive = disruptAllowed(process.env);

// ---------------------------------------------------------------------------
// The journal, and the ids the write guard accepts.

const scope: JournalScope = {
  origin: target.origin,
  organizationId: target.organizationId,
  address: remote.address,
};
const JOURNAL_PATH = join(REMOTE_DIR, journalFileName(scope));
let journal: Journal;
try {
  journal = loadJournal(JOURNAL_PATH, scope);
} catch (error) {
  fail(keptErrorText(error, redact));
  throw error;
}
const save = (next: Journal): void => {
  journal = next;
  saveJournal(JOURNAL_PATH, next);
};

/** Unique to this run; every name it creates carries it. */
const runId = randomBytes(3).toString("hex");
const markerFor = (role: string): string => `${PREFIX}${runId}-${role}`;
/** whoami answers `Name: <this>`, so an answer is this run's application and no other. */
const WHOAMI_NAME = markerFor("whoami");

const owned = emptyOwned(remote.address);
const OWNED_KEY: Readonly<Record<RowKind, OwnedKey>> = {
  sshKey: "sshKeyId",
  server: "serverId",
  project: "projectId",
  application: "applicationId",
  compose: "composeId",
  postgres: "postgresId",
  destination: "destinationId",
  backup: "backupId",
};
const own = (entry: RowEntry): void => {
  if (entry.id !== undefined) owned.ids[OWNED_KEY[entry.kind]].add(entry.id);
  if (entry.kind === "project" && entry.environmentId !== undefined) {
    owned.ids.environmentId.add(entry.environmentId);
  }
};
for (const row of journal.rows) if (row.state === "created") own(row);

const entryOf = (marker: string): RowEntry => {
  const entry = journal.rows.find((row) => row.marker === marker);
  if (entry === undefined) throw probeError(`the marker ${marker} is not in the journal.`);
  return entry;
};
const idOf = (entry: RowEntry): string => {
  if (entry.id === undefined) throw probeError(`the ${entry.kind} ${entry.marker} has no id yet.`);
  return entry.id;
};
const markRemoved = (entry: RowEntry): void => {
  save(updateRow(journal, entry.marker, { state: "removed" }));
  if (entry.id !== undefined) owned.ids[OWNED_KEY[entry.kind]].delete(entry.id);
};

// ---------------------------------------------------------------------------
// The guarded client.

const called = new Set<string>();
let lastSent = "nothing yet";
/** Set when SSH from the panel could not be put back: from then on nothing is written. */
let sshLost = false;
/** Set on SIGINT or SIGTERM: from then on only the recovery writes. */
let stopping = false;
const RECOVERY_WRITES = new Set(["docker.startContainer"]);

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<Exchange> => {
  if (method === "POST") {
    if (stopping && !RECOVERY_WRITES.has(operation)) {
      throw probeError(`refusing to send ${operation}: the run is stopping.`);
    }
    if (sshLost) {
      throw probeError(`refusing to send ${operation}: SSH from the panel could not be restored.`);
    }
    const reason = writeRefusal(operation, input, owned);
    if (reason !== undefined) throw probeError(`refusing to send ${operation}: ${reason}.`);
  }
  called.add(operation);
  lastSent = `${method} ${operation} at ${new Date().toISOString()}`;
  return client.call(method, operation, input, { timeoutMs });
};

/** One call and how long it took; a call that throws (a timeout) answers no exchange. */
interface Timed {
  readonly exchange: Exchange | undefined;
  readonly ms: number;
  readonly error: unknown;
}

const timed = async (
  method: Method,
  operation: string,
  input: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<Timed> => {
  const started = Date.now();
  try {
    const exchange = await call(method, operation, input, timeoutMs);
    return { exchange, ms: Date.now() - started, error: undefined };
  } catch (error) {
    return { exchange: undefined, ms: Date.now() - started, error };
  }
};

// ---------------------------------------------------------------------------
// Text, fixtures and small waits.

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
const code = (value: unknown): string => {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" && value !== "" ? value : JSON.stringify(value);
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
};
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const checkText = (value: Check): string => (value === undefined ? "unknown" : yesNo(value));
const list = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "none" : items.join(", ");
const printable = (text: string): string => {
  try {
    return safeText(redact(text), "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};
const kept = (error: unknown): string => keptErrorText(error, redact);

const readOf = (item: Timed): Read & { readonly emptyBody?: boolean } => ({
  status: item.exchange?.status,
  body: item.exchange?.body,
  ...(item.exchange === undefined ? {} : { emptyBody: item.exchange.emptyBody }),
});
const exchangeRead = (exchange: Exchange): Timed => ({ exchange, ms: 0, error: undefined });
const errorOf = (item: Timed): SafeError =>
  item.exchange === undefined
    ? safeError({
        status: undefined,
        message: item.error instanceof Error ? item.error.message : undefined,
      })
    : safeError({ status: item.exchange.status, body: item.exchange.body });
/** What a read answered by status and form, for comparing reads. */
const shape = (item: Timed): string =>
  shapeOf(readOf(item), item.exchange?.status === 200 ? undefined : errorOf(item).category);

/** What a call answered, in a few words. A failure is its {@link SafeError}, never its message. */
const answer = (exchange: Exchange): string => {
  if (exchange.status !== 200) return safeErrorText(errorOf(exchangeRead(exchange)));
  if (exchange.emptyBody) return "200 with an empty body";
  if (exchange.body === null) return "200 with null";
  if (Array.isArray(exchange.body)) return `200 with an array of ${exchange.body.length}`;
  if (typeof exchange.body === "object") {
    const keys = Object.keys(exchange.body as object).length;
    return `200 with ${keys === 0 ? "an empty object" : "an object"}`;
  }
  return `200 with a ${typeof exchange.body}`;
};
const timedText = (item: Timed): string =>
  item.exchange === undefined
    ? `no answer after ${seconds(item.ms)} (${kept(item.error)})`
    : `${answer(item.exchange)} after ${seconds(item.ms)}`;

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    throw probeError(`${exchange.operation} answered ${answer(exchange)}.`);
  }
  return exchange;
};

let currentPart: Part = "main";
/** Write a redacted fixture under the current part and name it for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  const name = fixtureName(exchange.operation, variant);
  writeSafe(join(DIR, currentPart, name), remoteFixtureText(exchange, keep, redact, variant));
  return `\`${currentPart}/${name}\``;
};
const fxTimed = (item: Timed, keep: ReadonlyArray<string>, variant: string): string =>
  item.exchange === undefined ? "no fixture: no answer" : fx(item.exchange, keep, variant);
/** The same exchange with another body: a summary built from known fields only. */
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
const withRequest = (exchange: Exchange, request: Record<string, unknown>): Exchange => ({
  ...exchange,
  request,
});
/** A fixture of a summary, or of the error when the call failed. */
const fxSummary = (
  item: Timed,
  summary: (body: unknown) => Record<string, unknown>,
  variant: string,
): string => {
  const exchange = item.exchange;
  if (exchange === undefined) return "no fixture: no answer";
  if (exchange.status !== 200) return fx(exchange, ERROR_PATHS, variant);
  const body = summary(exchange.body);
  return fx(
    withBody(exchange, body),
    Object.keys(body).map((key) => `$.${key}`),
    variant,
  );
};

const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<{ readonly at: number | undefined; readonly last: T }> => {
  const started = Date.now();
  for (;;) {
    const value = await input.read();
    if (input.done(value)) return { at: Date.now(), last: value };
    if (Date.now() - started > input.timeoutMs) return { at: undefined, last: value };
    await sleep(input.intervalMs ?? 2_000);
  }
};

/** Whether a TCP connection to a local port opens. */
const portOpen = (port: number): Promise<boolean> =>
  new Promise((done) => {
    const socket = connect({ host: LOCAL, port, timeout: 3_000 });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      done(false);
    });
    socket.once("error", () => done(false));
  });

/**
 * GET / on a local port with a `Host` header; `fetch` cannot set one. Only
 * the status, whoami's `Name:` line and whether the body is Traefik's own
 * 404 are kept.
 */
const hostGet = (port: number, host: string): Promise<HostAnswer> =>
  new Promise((done) => {
    const req = request(
      { host: LOCAL, port, path: "/", headers: { host }, agent: false, timeout: 5_000 },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          const line = body.split("\n").find((item) => item.startsWith("Name: "));
          const name = line?.slice("Name: ".length).trim();
          done({
            status: response.statusCode ?? 0,
            traefikNotFound: body.trim() === "404 page not found",
            ...(name === undefined ? {} : { name }),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done({ status: -1 }));
    req.end();
  });
const hostText = (seen: HostAnswer): string => {
  if (seen.status === -1) return "no answer";
  if (seen.name !== undefined) {
    return `${seen.status} from whoami, ${seen.name === WHOAMI_NAME ? "this run's" : "another"} name`;
  }
  return seen.traefikNotFound === true ? `${seen.status}, Traefik's own 404` : String(seen.status);
};

// ---------------------------------------------------------------------------
// The operator's own SSH to the remote, as infra/lib.sh runs it. It checks the
// pinned host key, and it stays open while the panel's SSH is cut. Its output
// is parsed for the one value asked for and never kept.

/** Run a bash script on the remote as root; the script travels base64-encoded, so nothing needs quoting. */
const operator = async (
  script: string,
  timeoutMs = 120_000,
): Promise<{ readonly ok: boolean; readonly stdout: string }> => {
  const encoded = Buffer.from(script, "utf8").toString("base64");
  try {
    const { stdout } = await execFileAsync(
      "ssh",
      [...OPERATOR_SSH, `root@${remote.address}`, `echo ${encoded} | base64 -d | bash`],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
    );
    return { ok: true, stdout };
  } catch (error) {
    const stdout = field(error, "stdout");
    return { ok: false, stdout: typeof stdout === "string" ? stdout : "" };
  }
};

/** Why the machine at the record's address is not the recorded one any more, or undefined. */
const hostKeyRefusal = async (): Promise<string | undefined> => {
  const scanned = await scanHostKeys();
  if (scanned.length === 0) return "the remote's host key could not be read";
  return scanned.includes(remote.sshHostKeyFingerprint)
    ? undefined
    : "the remote offers another host key than the one recorded";
};

/** Throw unless this run's server row and the machine behind it are still the recorded ones. */
const assertServerRow = async (entry: RowEntry): Promise<void> => {
  const row = await call("GET", "server.one", { serverId: idOf(entry) });
  const refused = rowIdentityRefusal({
    row: { status: row.status, body: row.body },
    expected: {
      organizationId: target.organizationId,
      address: remote.address,
      username: entry.username ?? "",
      sshKeyId: entry.sshKeyId ?? "",
      fingerprint: remote.sshHostKeyFingerprint,
    },
    scannedFingerprints: await scanHostKeys(),
  });
  if (refused !== undefined)
    throw probeError(`refusing to use the server row ${entry.marker}: ${refused}`);
};

// ---------------------------------------------------------------------------
// Disruptions: the panel's SSH rule and the remote's Traefik. Each is written
// to the journal before it is made, put back in `finally`, on SIGINT and
// SIGTERM and at the start of the next run, and cleared from the journal
// only once it is verified back.

const RESTORE_SSH_HINT = "infra/remote-block.sh restore";
const START_TRAEFIK_HINT = `${OPERATOR_SSH_TEXT} docker start dokploy-traefik`;

/** Block and restore run one at a time, in the order asked. */
let disruptionQueue: Promise<unknown> = Promise.resolve();
const serialized = <T>(work: () => Promise<T>): Promise<T> => {
  const next = disruptionQueue.then(work, work);
  disruptionQueue = next.catch(() => undefined);
  return next;
};

/** Run infra/remote-block.sh and read the firewall state it printed. Its output names both addresses, so nothing else of it is kept. */
const runBlockScript = async (
  action: "block" | "restore" | "status",
): Promise<"open" | "blocked" | "unknown"> => {
  try {
    const { stdout } = await execFileAsync(BLOCK_SCRIPT, [action], {
      cwd: ROOT,
      timeout: 900_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return blockStateOf(stdout);
  } catch (error) {
    throw probeError(
      `infra/remote-block.sh ${action} failed (exit ${String(field(error, "code"))}); run it by hand to see why.`,
    );
  }
};

/** One sample of `cluster.getNodes`: `ok` for a 200 answer, otherwise the error's category. */
const nodeSample = async (serverId: string): Promise<NodeSample> => {
  const read = await timed("GET", "cluster.getNodes", { serverId }, CUT_MS);
  return read.exchange?.status === 200 ? "ok" : errorOf(read).category;
};

/** Poll `cluster.getNodes` until it answers a node; how long that took, or undefined. */
const waitNodesUp = async (serverId: string, timeoutMs: number): Promise<number | undefined> => {
  const started = Date.now();
  const waited = await pollUntil({
    read: () => timed("GET", "cluster.getNodes", { serverId }, 60_000),
    done: (read) => read.exchange?.status === 200 && asArray(read.exchange.body).length > 0,
    timeoutMs,
    intervalMs: 3_000,
  });
  return waited.at === undefined ? undefined : waited.at - started;
};

const blockSsh = (): Promise<"open" | "blocked" | "unknown"> =>
  serialized(async () => {
    save(withDisruption(journal, { sshBlock: { at: new Date().toISOString() } }));
    await runBlockScript("block");
    return runBlockScript("status");
  });

/**
 * Put the panel's SSH rule back, three tries, and verify it: the firewall
 * reads open and, when a server row of this run exists, Dokploy reaches the
 * server again. Answers how long Dokploy took to reach it. A failure marks
 * SSH lost, after which nothing more is written.
 */
const restoreSsh = (serverId: string | undefined): Promise<number | undefined> =>
  serialized(async () => {
    if (journal.disruptions.sshBlock === undefined) return undefined;
    for (let attempt = 1; ; attempt++) {
      try {
        await runBlockScript("restore");
        break;
      } catch (error) {
        if (attempt === 3) {
          sshLost = true;
          throw error;
        }
        await sleep(10_000);
      }
    }
    if ((await runBlockScript("status")) !== "open") {
      sshLost = true;
      throw probeError("infra/remote-block.sh status does not read open after the restore.");
    }
    let back: number | undefined;
    if (serverId !== undefined) {
      back = await waitNodesUp(serverId, 180_000);
      if (back === undefined) {
        sshLost = true;
        throw probeError(
          "the panel's SSH rule is back, but Dokploy still cannot reach the server.",
        );
      }
    }
    save(withDisruption(journal, { sshBlock: undefined }));
    return back;
  });

/** Traefik's state on the remote from Dokploy's full container listing. */
const traefikState = async (serverId: string): Promise<HostState> => {
  const listing = await timed("GET", "docker.getContainersByAppNameMatch", {
    serverId,
    appName: ".",
  });
  return workloadState(readOf(listing), (name) => name === "dokploy-traefik");
};

const stopTraefik = async (serverId: string): Promise<Timed> => {
  save(withDisruption(journal, { traefikStop: { serverId, at: new Date().toISOString() } }));
  return timed("POST", "docker.stopContainer", { containerId: "dokploy-traefik", serverId });
};

/**
 * Start the remote's Traefik and verify it runs; only then is the stop
 * cleared from the journal. Without the server row it was stopped through,
 * it is started over the operator's SSH.
 */
const startTraefik = async (): Promise<void> => {
  const stop = journal.disruptions.traefikStop;
  if (stop === undefined) return;
  if (!liveIds(journal, "server").includes(stop.serverId)) {
    const started = await operator(
      `docker start dokploy-traefik >/dev/null && [ "$(docker inspect -f '{{.State.Running}}' dokploy-traefik)" = true ]`,
    );
    if (!started.ok) throw probeError("Traefik could not be started over the operator's SSH.");
    save(withDisruption(journal, { traefikStop: undefined }));
    return;
  }
  const started = await timed("POST", "docker.startContainer", {
    containerId: "dokploy-traefik",
    serverId: stop.serverId,
  });
  const running = await pollUntil({
    read: () => traefikState(stop.serverId),
    done: (state) => state === "running",
    timeoutMs: 60_000,
  });
  if (running.at === undefined) {
    throw probeError(
      `docker.startContainer for Traefik ${timedText(started)}, and Traefik then read ${running.last}.`,
    );
  }
  save(withDisruption(journal, { traefikStop: undefined }));
};

/** The commands that put back what the journal still says is disrupted. */
const recoveryHints = (): ReadonlyArray<string> => [
  ...(journal.disruptions.sshBlock === undefined ? [] : [RESTORE_SSH_HINT]),
  ...(journal.disruptions.traefikStop === undefined ? [] : [START_TRAEFIK_HINT]),
];

/** Put back SSH, then Traefik. Answers whether nothing is left disrupted. */
const recoverDisruptions = async (): Promise<boolean> => {
  try {
    await restoreSsh(liveIds(journal, "server")[0]);
  } catch (error) {
    console.error(`remote probes: SSH could not be restored: ${printable(kept(error))}`);
  }
  if (journal.disruptions.sshBlock === undefined) {
    try {
      await startTraefik();
    } catch (error) {
      console.error(`remote probes: Traefik could not be started: ${printable(kept(error))}`);
    }
  }
  return (
    journal.disruptions.sshBlock === undefined && journal.disruptions.traefikStop === undefined
  );
};

const printRecovery = (): void => {
  const hints = recoveryHints();
  if (hints.length === 0) return;
  console.error(
    `remote probes: still disrupted, recorded in ${rel(JOURNAL_PATH)}. Run: ${hints.join("; then ")}. The next run checks again before anything else.`,
  );
};

/** SIGINT and SIGTERM stop new writes, put back what is disrupted within a bound, and exit. */
const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
  if (stopping) return;
  stopping = true;
  console.error(`remote probes: ${signal}: putting back SSH and Traefik before exiting.`);
  const timer = setTimeout(() => {
    printRecovery();
    process.exit(1);
  }, RECOVERY_MS);
  void recoverDisruptions().then((recovered) => {
    clearTimeout(timer);
    if (!recovered) printRecovery();
    process.exit(recovered ? (signal === "SIGINT" ? 130 : 143) : 1);
  });
};
process.on("SIGINT", () => onSignal("SIGINT"));
process.on("SIGTERM", () => onSignal("SIGTERM"));

/** What one cut established, and the samples of `cluster.getNodes` taken through it. */
interface CutWindow<T> {
  readonly result: T;
  readonly evidence: CutEvidence;
  /** Why the window does not count as SSH cut, or undefined when it does. */
  readonly refusal: string | undefined;
  readonly cutMs: number | undefined;
  readonly restoredMs: number | undefined;
}

/** A panel read that needs no SSH. */
const controlRead = async (): Promise<boolean> =>
  (await timed("GET", "server.all", {})).exchange?.status === 200;

/**
 * Cut the panel's SSH, establish the cut independently of Dokploy's answers
 * (the firewall reads blocked, the operator's SSH still works, a panel read
 * that needs no SSH answers), run `work` while `cluster.getNodes` is sampled
 * every `SAMPLE_EVERY_MS`, and always put SSH back.
 */
const withSshCut = async <T>(serverId: string, work: () => Promise<T>): Promise<CutWindow<T>> => {
  const controlBefore = await controlRead();
  const samples: Array<NodeSample> = [];
  let result: T;
  let evidence: CutEvidence;
  let cutMs: number | undefined;
  let restoredMs: number | undefined;
  try {
    const firewall = await blockSsh();
    const witness = (await operator("true", 30_000)).ok;
    const started = Date.now();
    const first = await pollUntil({
      read: () => nodeSample(serverId),
      done: (sample) => sample !== "ok",
      timeoutMs: 120_000,
      intervalMs: 3_000,
    });
    if (first.at === undefined) {
      throw probeError(
        "cluster.getNodes still answered two minutes after the panel's SSH rule was removed.",
      );
    }
    cutMs = first.at - started;
    samples.push(first.last);
    let sampling = true;
    let wake: () => void = () => undefined;
    const sampler = (async () => {
      while (sampling) {
        await new Promise<void>((done) => {
          wake = done;
          setTimeout(done, SAMPLE_EVERY_MS);
        });
        if (sampling) samples.push(await nodeSample(serverId));
      }
    })();
    try {
      result = await work();
    } finally {
      sampling = false;
      wake();
      await sampler;
    }
    while (samples.length < MIN_CUT_SAMPLES) {
      await sleep(SAMPLE_EVERY_MS / 4);
      samples.push(await nodeSample(serverId));
    }
    evidence = { firewall, witness, controlBefore, controlAfter: await controlRead(), samples };
  } finally {
    // A failure to restore replaces any error from `work`: it is the one that matters.
    restoredMs = await restoreSsh(serverId);
  }
  return { result, evidence, refusal: cutRefusal(evidence), cutMs, restoredMs };
};

/** Every sample of `cluster.getNodes` taken through a cut, for the one finding about all of them. */
const cutSamples: Array<{ readonly window: string; readonly evidence: CutEvidence }> = [];

const cutText = (window: CutWindow<unknown>): string => {
  const { evidence } = window;
  const counts = new Map<string, number>();
  for (const sample of evidence.samples) counts.set(sample, (counts.get(sample) ?? 0) + 1);
  const sampled = [...counts].map(([sample, count]) => `${count} ${sample}`).join(", ");
  return `The firewall read ${evidence.firewall}, the operator's SSH worked: ${yesNo(evidence.witness)}, a panel read without SSH answered before: ${yesNo(evidence.controlBefore)} and after: ${yesNo(evidence.controlAfter)}. Dokploy first failed to reach the server ${seconds(window.cutMs)} after the block; ${evidence.samples.length} samples of \`cluster.getNodes\` through the cut: ${sampled}. Dokploy reached the server again ${seconds(window.restoredMs)} after the restore`;
};

// ---------------------------------------------------------------------------
// Rows this script creates. Each create is journaled with its marker before
// it is sent and with its id once known.

/** The rows of one kind that carry a marker, as a listing for recovery; undefined when the read failed. */
type Lister = () => Promise<ReadonlyArray<Listed> | undefined>;

const listing = (
  exchange: Exchange,
  rows: (body: unknown) => ReadonlyArray<unknown>,
  idKey: string,
  nameKey = "name",
): ReadonlyArray<Listed> | undefined =>
  exchange.status !== 200
    ? undefined
    : rows(exchange.body).flatMap((row) => {
        const id = field(row, idKey);
        const name = field(row, nameKey);
        return typeof id === "string" && typeof name === "string" ? [{ id, name }] : [];
      });

const listKeys: Lister = async () => listing(await call("GET", "sshKey.all"), asArray, "sshKeyId");
const listServers: Lister = async () =>
  listing(await call("GET", "server.all"), asArray, "serverId");
const listProjects: Lister = async () =>
  listing(await call("GET", "project.all"), asArray, "projectId");
const listDestinations: Lister = async () =>
  listing(await call("GET", "destination.all"), asArray, "destinationId");

/** Services of one kind in one environment, from `project.all`. */
const listServices =
  (
    relation: "applications" | "compose" | "postgres",
    idKey: string,
    environmentId: string,
  ): Lister =>
  async () =>
    listing(
      await call("GET", "project.all"),
      (body) =>
        asArray(body)
          .flatMap((project) => asArray(field(project, "environments")))
          .filter((environment) => field(environment, "environmentId") === environmentId)
          .flatMap((environment) => asArray(field(environment, relation))),
      idKey,
    );

/** A database's backups, named by their prefix. */
const listBackups =
  (postgresId: string): Lister =>
  async () =>
    listing(
      await call("GET", "postgres.one", { postgresId }),
      (body) => asArray(field(body, "backups")),
      "backupId",
      "prefix",
    );

const listerFor = (entry: RowEntry): Lister | undefined => {
  switch (entry.kind) {
    case "sshKey":
      return listKeys;
    case "server":
      return listServers;
    case "project":
      return listProjects;
    case "destination":
      return listDestinations;
    case "application":
      return entry.environmentId === undefined
        ? undefined
        : listServices("applications", "applicationId", entry.environmentId);
    case "compose":
      return entry.environmentId === undefined
        ? undefined
        : listServices("compose", "composeId", entry.environmentId);
    case "postgres":
      return entry.environmentId === undefined
        ? undefined
        : listServices("postgres", "postgresId", entry.environmentId);
    case "backup":
      return entry.postgresId === undefined ? undefined : listBackups(entry.postgresId);
  }
};

/** Read what the journal needs to know of a row the run created or took over: its app name and a project's environment. */
const completeEntry = async (entry: RowEntry): Promise<void> => {
  const id = idOf(entry);
  const read = async (operation: string, input: Record<string, unknown>) => {
    const exchange = await call("GET", operation, input);
    return exchange.status === 200 ? exchange.body : undefined;
  };
  let patch: Partial<RowEntry> = {};
  switch (entry.kind) {
    case "project": {
      const body = await read("project.one", { projectId: id });
      const environment = asArray(field(body, "environments")).find(
        (item) => field(item, "isDefault") === true,
      );
      const environmentId = field(
        environment ?? asArray(field(body, "environments"))[0],
        "environmentId",
      );
      if (typeof environmentId === "string") patch = { environmentId };
      break;
    }
    case "application":
    case "compose":
    case "postgres": {
      const key = OWNED_KEY[entry.kind];
      const body = await read(`${entry.kind}.one`, { [key]: id });
      const appName = field(body, "appName");
      if (typeof appName === "string") patch = { appName };
      break;
    }
    case "backup": {
      const backups = asArray(
        field(await read("postgres.one", { postgresId: entry.postgresId ?? "" }), "backups"),
      );
      const appName = field(
        backups.find((item) => field(item, "backupId") === id),
        "appName",
      );
      if (typeof appName === "string") patch = { appName };
      break;
    }
    default:
      return;
  }
  if (Object.keys(patch).length === 0) return;
  save(updateRow(journal, entry.marker, patch));
  const updated = entryOf(entry.marker);
  own(updated);
  if (updated.appName !== undefined && updated.kind !== "server" && updated.kind !== "sshKey") {
    const kind = updated.kind;
    if (kind === "application" || kind === "compose" || kind === "postgres" || kind === "backup") {
      save(withHost(journal, hostEntriesFor(kind, updated.appName)));
    }
  }
};

/**
 * Create one row: journal its intent with a marker unique to the attempt,
 * send the create with the marker in the row's name (a backup's prefix), and
 * journal the id it answered. When the answer holds no id, the one row that
 * carries the marker is taken; with none or several the create fails and the
 * intent stays for the next cleanup.
 */
const createRow = async (input: {
  readonly kind: RowKind;
  readonly role: string;
  readonly operation: string;
  readonly body: (marker: string) => Record<string, unknown>;
  readonly placement?: Omit<Partial<RowEntry>, "kind" | "marker" | "state" | "id">;
  readonly idOf?: (body: unknown) => unknown;
  readonly timeoutMs?: number;
}): Promise<{ readonly entry: RowEntry; readonly exchange: Exchange }> => {
  const marker = markerFor(input.role);
  save(withRow(journal, { kind: input.kind, marker, state: "intent", ...input.placement }));
  const exchange = await call("POST", input.operation, input.body(marker), input.timeoutMs);
  if (exchange.status !== 200) {
    throw probeError(`${input.operation} answered ${answer(exchange)}.`);
  }
  let id = input.idOf?.(exchange.body);
  if (typeof id !== "string") {
    const lister = listerFor(entryOf(marker));
    const listed = lister === undefined ? undefined : await lister();
    const found = listed === undefined ? undefined : recoverIntent(entryOf(marker), listed);
    if (found?.action !== "adopt") {
      throw probeError(`${input.operation} answered no id, and no single row carries its marker.`);
    }
    id = found.id;
  }
  save(updateRow(journal, marker, { state: "created", id: String(id) }));
  own(entryOf(marker));
  await completeEntry(entryOf(marker));
  return { entry: entryOf(marker), exchange };
};

/** Take over each journaled row whose create answer was lost: one row with its marker, or none. */
const recoverIntents = async (): Promise<ReadonlyArray<string>> => {
  const problems: Array<string> = [];
  for (const entry of journal.rows.filter((row) => row.state === "intent")) {
    const lister = listerFor(entry);
    const listed = lister === undefined ? undefined : await lister();
    if (listed === undefined) {
      problems.push(`the ${entry.kind} ${entry.marker} could not be looked up`);
      continue;
    }
    const recovery = recoverIntent(entry, listed);
    if (recovery.action === "adopt") {
      save(updateRow(journal, entry.marker, { state: "created", id: recovery.id }));
      own(entryOf(entry.marker));
      await completeEntry(entryOf(entry.marker));
    } else if (recovery.action === "absent") {
      save(updateRow(journal, entry.marker, { state: "removed" }));
    } else {
      problems.push(recovery.reason);
    }
  }
  return problems;
};

const createKeyRow = async (): Promise<RowEntry> => {
  const { entry, exchange } = await createRow({
    kind: "sshKey",
    role: "key",
    operation: "sshKey.create",
    body: (marker) => ({
      name: marker,
      description: "remote probes",
      privateKey: keyPair.privateKey,
      publicKey: keyPair.publicLine,
      organizationId: target.organizationId,
    }),
  });
  // The request holds the private key; the fixture records what was sent instead.
  fx(
    withRequest(exchange, { name: entry.marker, privateKey: "<the remote's Dokploy key>" }),
    ERROR_PATHS,
  );
  return entry;
};

/**
 * Register the remote under a name unique to the run. Setup clears and
 * writes the panel's log directory `server-<name>` slugged with everything
 * but letters, digits and spaces removed (`slugify` and `serverSetup` in
 * packages/server/src/setup/server-setup.ts:34-58), so the run's id in the
 * name keeps that directory its own.
 */
const createServer = async (
  key: RowEntry,
  username: string,
  role: string,
): Promise<{ readonly entry: RowEntry; readonly exchange: Exchange }> =>
  createRow({
    kind: "server",
    role,
    operation: "server.create",
    placement: { username, sshKeyId: idOf(key) },
    body: (marker) => ({
      name: marker,
      description: "remote probes",
      ipAddress: remote.address,
      port: 22,
      username,
      sshKeyId: idOf(key),
      serverType: "deploy",
      enableDockerCleanup: false,
    }),
    idOf: (body) => field(body, "serverId"),
  });

/** Before the first setup: no registration at the remote's address but this run's, and no setup log directory shared with another server. */
const assertRemoteFree = async (server: RowEntry): Promise<void> => {
  const servers = await call("GET", "server.all");
  if (servers.status !== 200) throw probeError(`server.all answered ${answer(servers)}.`);
  const refused =
    foreignRegistrationRefusal(asArray(servers.body), remote.address, journal) ??
    setupNameRefusal(
      server.marker,
      asArray(servers.body)
        .filter((row) => field(row, "serverId") !== server.id)
        .map((row) => field(row, "name")),
    );
  if (refused !== undefined) throw probeError(`refusing to set up the remote: ${refused}.`);
};

const createProject = async (): Promise<RowEntry> => {
  const { entry } = await createRow({
    kind: "project",
    role: "project",
    operation: "project.create",
    body: (marker) => ({ name: marker, description: "remote probes" }),
    idOf: (body) => field(body, "project", "projectId"),
  });
  const environmentId = entry.environmentId;
  if (environmentId === undefined) throw probeError("the new project has no environment.");
  return entry;
};

/** Wait for a deployment row the caller did not know before to be final; `at` is when it was first read final. */
const waitNewRow = async (
  rows: () => Promise<ReadonlyArray<unknown>>,
  known: ReadonlySet<unknown>,
  timeoutMs = LONG_MS,
): Promise<{ readonly row: unknown; readonly at: number | undefined }> => {
  const waited = await pollUntil({
    read: rows,
    done: (listed) =>
      listed.some(
        (row) => !known.has(field(row, "deploymentId")) && FINAL.has(String(field(row, "status"))),
      ),
    timeoutMs,
  });
  return { row: waited.last.find((row) => !known.has(field(row, "deploymentId"))), at: waited.at };
};
const appRows = async (applicationId: string) =>
  asArray((await call("GET", "deployment.all", { applicationId })).body);
const composeRows = async (composeId: string) =>
  asArray((await call("GET", "deployment.allByCompose", { composeId })).body);
const DEPLOYMENT_KEEP = [
  ...ERROR_PATHS,
  "$[].title",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
] as const;

/** A deployment's log as its size; the text itself is never kept. */
const readLog = async (deploymentId: unknown): Promise<{ exchange: Exchange; lines: number }> => {
  const exchange = await call("GET", "deployment.readLogs", { deploymentId, tail: 10_000 });
  const text = typeof exchange.body === "string" ? exchange.body : "";
  const lines = text.split("\n").filter((line) => line.trim() !== "").length;
  return { exchange: withBody(exchange, { lines, bytes: text.length }), lines };
};
const LOG_KEEP = [...ERROR_PATHS, "$.lines", "$.bytes"] as const;

const whoamiCompose = (): string =>
  [
    "services:",
    "  whoami:",
    `    image: ${WHOAMI}`,
    "    restart: unless-stopped",
    "    environment:",
    `      WHOAMI_NAME: ${WHOAMI_NAME}`,
    "",
  ].join("\n");

const minioCompose = (minio: { access: string; secret: string; alias: string }): string =>
  [
    "services:",
    "  minio:",
    `    image: ${MINIO_IMAGE}`,
    '    command: ["server", "/data"]',
    "    environment:",
    `      MINIO_ROOT_USER: ${minio.access}`,
    `      MINIO_ROOT_PASSWORD: ${minio.secret}`,
    "    ports:",
    `      - "${MINIO_PORT}:9000"`,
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

const createApp = async (project: RowEntry, server: RowEntry): Promise<RowEntry> => {
  const { entry } = await createRow({
    kind: "application",
    role: "app",
    operation: "application.create",
    placement: {
      projectId: idOf(project),
      environmentId: project.environmentId,
      serverId: idOf(server),
    },
    body: (marker) => ({
      environmentId: project.environmentId,
      serverId: idOf(server),
      name: marker,
      appName: marker,
      description: "remote probes",
    }),
    idOf: (body) => field(body, "applicationId"),
  });
  const applicationId = idOf(entry);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: WHOAMI,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  // whoami answers `Name: <WHOAMI_NAME>`, as in test/live/Domain.test.ts.
  ok(
    await call("POST", "application.saveEnvironment", {
      applicationId,
      env: `WHOAMI_NAME=${WHOAMI_NAME}`,
      buildArgs: "",
      buildSecrets: "",
      createEnvFile: false,
    }),
  );
  return entry;
};

const createCompose = async (
  project: RowEntry,
  server: RowEntry,
  role: string,
  composeFile: string,
): Promise<RowEntry> =>
  (
    await createRow({
      kind: "compose",
      role,
      operation: "compose.create",
      placement: {
        projectId: idOf(project),
        environmentId: project.environmentId,
        serverId: idOf(server),
      },
      body: (marker) => ({
        environmentId: project.environmentId,
        serverId: idOf(server),
        name: marker,
        appName: marker,
        composeType: "docker-compose",
        sourceType: "raw",
        composeFile,
      }),
      idOf: (body) => field(body, "composeId"),
    })
  ).entry;

const createPg = async (
  project: RowEntry,
  server: RowEntry,
): Promise<{ readonly entry: RowEntry; readonly password: string }> => {
  const password = makeCanary();
  const { entry } = await createRow({
    kind: "postgres",
    role: "pg",
    operation: "postgres.create",
    placement: {
      projectId: idOf(project),
      environmentId: project.environmentId,
      serverId: idOf(server),
    },
    body: (marker) => ({
      environmentId: project.environmentId,
      serverId: idOf(server),
      name: marker,
      appName: marker,
      databaseName: DB_NAME,
      databaseUser: DB_USER,
      databasePassword: password,
      dockerImage: PG_IMAGE,
    }),
    idOf: (body) => field(body, "postgresId"),
  });
  return { entry, password };
};

const deployCompose = async (compose: RowEntry) => {
  const composeId = idOf(compose);
  const known = new Set((await composeRows(composeId)).map((row) => field(row, "deploymentId")));
  const started = Date.now();
  ok(await call("POST", "compose.deploy", { composeId, title: `${PREFIX}deploy` }));
  const waited = await waitNewRow(() => composeRows(composeId), known);
  return { ...waited, ms: waited.at === undefined ? undefined : waited.at - started };
};

/**
 * Delete a Compose project and its volumes. Dokploy's delete also runs
 * `rm -rf` on the panel's Compose directory of its app name, without the
 * server id (apps/dokploy/server/api/routers/compose.ts:269-271,
 * packages/server/src/utils/filesystem/directory.ts:66-82), so the app name
 * must be the one Dokploy generated for this run's request.
 */
const deleteCompose = async (compose: RowEntry, timeoutMs = LONG_MS): Promise<Timed> => {
  const refused = composeDeleteRefusal(compose.marker, compose.appName);
  if (refused !== undefined)
    throw probeError(`refusing to delete the Compose project: ${refused}.`);
  return timed(
    "POST",
    "compose.delete",
    { composeId: idOf(compose), deleteVolumes: true },
    timeoutMs,
  );
};

// S3 for the one request that creates the MinIO bucket, as in probes/backups.ts.
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const hmac = (key: string | Uint8Array, text: string): Uint8Array =>
  createHmac("sha256", key).update(text).digest();
const createBucket = async (access: string, secret: string, bucket: string): Promise<number> => {
  const host = `${LOCAL}:${MINIO_PORT}`;
  const amzDate = new Date()
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = sha256("");
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [
    "PUT",
    `/${bucket}`,
    "",
    `host:${host}`,
    `x-amz-content-sha256:${payload}`,
    `x-amz-date:${amzDate}`,
    "",
    signedHeaders,
    payload,
  ].join("\n");
  const credentialScope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), REGION), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const response = await fetch(`http://${host}/${bucket}`, {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": payload,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${access}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: "",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  return response.status;
};

/** Log in to the Postgres on the remote through the tunnel: `ok`, the server refusing the credential, or another failure. */
const pgLogin = async (password: string): Promise<PgOutcome> => {
  const sql = postgresClient({
    host: LOCAL,
    port: PG_PORT,
    user: DB_USER,
    password,
    database: DB_NAME,
    max: 1,
    connect_timeout: 5,
    idle_timeout: 1,
    onnotice: () => undefined,
  });
  try {
    const rows = await sql`select 1 as one`;
    return rows.length === 1 ? "ok" : "other failure";
  } catch (error) {
    return pgOutcomeOf(error);
  } finally {
    await sql.end({ timeout: 1 }).catch(() => undefined);
  }
};

// ---------------------------------------------------------------------------
// Reads of the remote's Docker.

interface ReadSet {
  readonly cluster: Timed;
  readonly swarmNodes: Timed;
  readonly services: Timed;
  /** The full container listing: `getContainersByAppNameMatch` with `.`. */
  readonly all: Timed;
  /** The same listing for a name nothing has: the known-missing baseline. */
  readonly missingMatch: Timed;
  readonly traefikInspect: Timed;
  readonly missingInspect: Timed;
  readonly app?: {
    readonly inspect: Timed;
    readonly match: Timed;
    readonly route: Timed;
  };
}

const MISSING = markerFor("missing");

const names = (item: Timed, key = "name"): ReadonlyArray<string> =>
  item.exchange?.status === 200
    ? asArray(item.exchange.body).map((row) => safeName(field(row, key)))
    : [];
const namesFixture = (item: Timed, key: string, variant: string): string =>
  fxSummary(item, (body) => ({ count: asArray(body).length, names: names(item, key) }), variant);
const routeFixture = (item: Timed, variant: string): string =>
  fxSummary(
    item,
    (body) => ({
      present: typeof body === "string" && body !== "",
      hosts: routedHosts(body) ?? [],
    }),
    variant,
  );

/** Every read in question, sent to the server in turn; `variant` names the fixtures. */
const readAll = async (
  serverId: string,
  variant: string,
  timeoutMs: number,
  app?: RowEntry,
): Promise<ReadSet> => {
  const read = (operation: string, input: Record<string, unknown>) =>
    timed("GET", operation, { ...input, serverId }, timeoutMs);
  const cluster = await read("cluster.getNodes", {});
  const swarmNodes = await read("swarm.getNodes", {});
  const services = await read("swarm.getNodeApps", {});
  const all = await read("docker.getContainersByAppNameMatch", { appName: "." });
  const missingMatch = await read("docker.getContainersByAppNameMatch", { appName: MISSING });
  const traefikInspect = await read("docker.getConfig", { containerId: "dokploy-traefik" });
  const missingInspect = await read("docker.getConfig", { containerId: MISSING });
  const appReads =
    app?.appName === undefined
      ? undefined
      : {
          inspect: await read("docker.getConfig", { containerId: app.appName }),
          match: await read("docker.getContainersByAppNameMatch", { appName: app.appName }),
          route: await timed(
            "GET",
            "application.readTraefikConfig",
            { applicationId: idOf(app) },
            timeoutMs,
          ),
        };
  fxTimed(cluster, CLUSTER_NODE_KEEP, variant);
  fxTimed(swarmNodes, SWARM_NODE_KEEP, variant);
  namesFixture(services, "Name", variant);
  namesFixture(all, "name", `${variant}-all`);
  namesFixture(missingMatch, "name", `${variant}-missing`);
  fxTimed(traefikInspect, INSPECT_KEEP, `${variant}-traefik`);
  fxTimed(missingInspect, INSPECT_KEEP, `${variant}-missing`);
  if (appReads !== undefined) {
    fxTimed(appReads.inspect, INSPECT_KEEP, `${variant}-app`);
    namesFixture(appReads.match, "name", `${variant}-app`);
    routeFixture(appReads.route, variant);
  }
  return {
    cluster,
    swarmNodes,
    services,
    all,
    missingMatch,
    traefikInspect,
    missingInspect,
    ...(appReads === undefined ? {} : { app: appReads }),
  };
};

const readsText = (reads: ReadSet, variant: string): string => {
  const parts = [
    `\`cluster.getNodes\` ${timedText(reads.cluster)}`,
    `\`swarm.getNodes\` ${timedText(reads.swarmNodes)}`,
    `\`swarm.getNodeApps\` ${timedText(reads.services)}, names ${list(names(reads.services, "Name").map(code))}`,
    `the full container listing ${timedText(reads.all)}, \`dokploy-traefik\` in it: ${yesNo(names(reads.all).includes("dokploy-traefik"))}`,
    `the listing for a name nothing has ${timedText(reads.missingMatch)}`,
    `\`docker.getConfig\` of \`dokploy-traefik\` ${timedText(reads.traefikInspect)}, of a name nothing has ${timedText(reads.missingInspect)}`,
  ];
  if (reads.app !== undefined) {
    parts.push(
      `\`docker.getConfig\` of the app name ${timedText(reads.app.inspect)}`,
      `the listing for the app name ${timedText(reads.app.match)}`,
      `\`application.readTraefikConfig\` ${timedText(reads.app.route)}`,
    );
  }
  return `${parts.join("; ")} (fixtures \`${currentPart}/*.${variant}*.json\`)`;
};

/** A workload's state as a check of "it runs": unknown cannot be told. */
const runningCheck = (state: HostState): Check =>
  state === "unknown" ? undefined : state === "running";
const answered = (item: Timed, status = 200): Check =>
  item.exchange === undefined ? undefined : item.exchange.status === status;
/** A read's shape as the present baseline of an absence check, only when what it holds was verified. */
const presentShape = (item: Timed | undefined, verified: boolean): string | undefined =>
  item !== undefined && verified ? shape(item) : undefined;

/** The hosts in the route file of an app name, read over the operator's SSH; undefined when unread. */
const operatorRoute = async (
  appName: string | undefined,
): Promise<ReadonlyArray<string> | undefined> => {
  if (appName === undefined || safeName(appName) !== appName) return undefined;
  const read = await operator(`cat '/etc/dokploy/traefik/dynamic/${appName}.yml'`);
  return read.ok ? routedHosts(read.stdout) : undefined;
};

/** Which of these host entries exist, read over the operator's SSH; undefined when unread. */
const hostPresence = async (
  entries: ReadonlyArray<Omit<HostEntry, "state">>,
): Promise<ReadonlyArray<boolean> | undefined> => {
  if (entries.length === 0) return [];
  const read = await operator(hostPresenceScript(entries));
  return read.ok ? parsePresence(read.stdout, entries.length) : undefined;
};
const presenceText = (present: ReadonlyArray<boolean> | undefined): string =>
  present === undefined
    ? "unread"
    : `${present.filter(Boolean).length} of ${present.length} present`;

// ---------------------------------------------------------------------------
// Setup and validation.

const validate = async (serverId: string, variant: string) => {
  const read = await timed("GET", "server.validate", { serverId }, 120_000);
  const fixture = fxSummary(read, projectValidation, variant);
  const body = read.exchange?.status === 200 ? projectValidation(read.exchange.body) : undefined;
  const text =
    body === undefined
      ? timedText(read)
      : `Docker ${code(body.docker)}, Traefik ${code(body.traefik)}, rclone ${code(body.rclone.enabled)}, Swarm ${code(body.isSwarmInstalled)}, \`dokploy-network\` ${code(body.isDokployNetworkInstalled)}, \`/etc/dokploy\` ${code(body.isMainDirectoryInstalled)}, privilege ${code(body.privilegeMode)}, Docker group ${code(body.dockerGroupMember)} after ${seconds(read.ms)}`;
  return { read, body, freshness: freshnessOf(readOf(read)), text, fixture };
};

interface SetupRun {
  readonly setup: Timed;
  readonly correlation: ReturnType<typeof setupCorrelation>;
  readonly markers: ReadonlyArray<string>;
  /** Whether `server.setupLog` answered, so absent markers mean something. */
  readonly logRead: boolean;
  readonly text: string;
}

/**
 * Send `server.setup` and read the server's deployment rows every 5 s while
 * it stays open, and once after it answers, to tie the request to the one
 * new `Setup Server` row. The setup log is kept as its size and the known
 * lines it holds.
 */
const runSetup = async (server: RowEntry, variant: string): Promise<SetupRun> => {
  await assertServerRow(server);
  const serverId = idOf(server);
  const before = await call("GET", "deployment.allByServer", { serverId });
  if (before.status !== 200) throw probeError(`deployment.allByServer answered ${answer(before)}.`);
  const knownIds = new Set(
    asArray(before.body).flatMap((row) => {
      const id = field(row, "deploymentId");
      return typeof id === "string" ? [id] : [];
    }),
  );
  const samples: Array<SetupSample> = [];
  const state: { endedAt: number | undefined } = { endedAt: undefined };
  const sample = async () => {
    const startedAt = Date.now();
    const rows = await timed("GET", "deployment.allByServer", { serverId });
    samples.push({
      startedAt,
      endedAt: Date.now(),
      rows: rows.exchange?.status === 200 ? rows.exchange.body : undefined,
    });
  };
  const pending = timed("POST", "server.setup", { serverId }, SETUP_MS).finally(() => {
    state.endedAt = Date.now();
  });
  while (state.endedAt === undefined) {
    await Promise.race([sleep(5_000), pending]);
    await sample();
  }
  const setup = await pending;
  await sample();
  // A request that timed out got no answer, so it marks no point in the install.
  const settledAt = setup.exchange === undefined ? undefined : state.endedAt;
  const correlation = setupCorrelation({ knownIds, samples, settledAt });
  const log = await call("GET", "server.setupLog", { serverId });
  const text = field(log.body, "log");
  const logText = typeof text === "string" ? text : "";
  const markers = SETUP_MARKERS.filter((marker) => logText.includes(marker));
  const setupFixture = fxTimed(setup, ERROR_PATHS, variant);
  const rowsFixture = fx(
    withBody(before, { known: knownIds.size, newRows: correlation.newRows }),
    [...ERROR_PATHS, "$.known", "$.newRows"],
    variant,
  );
  const logFixture = fx(
    withBody(log, { status: field(log.body, "status"), bytes: logText.length, markers }),
    [...ERROR_PATHS, "$.status", "$.bytes", "$.markers"],
    variant,
  );
  return {
    setup,
    correlation,
    markers,
    logRead: log.status === 200,
    text: `\`server.setup\` ${timedText(setup)} (${setupFixture}). ${correlation.newRows} new \`Setup Server\` row(s) appeared (of ${samples.length} reads, ${rowsFixture}); while the request was open the row read ${list(correlation.whileOpen.map(code))}, and in the first read after it answered ${code(correlation.afterAnswer)}. \`server.setupLog\` answered ${answer(log)} and holds ${list(markers.map(code))} (${logFixture})`,
  };
};

/** The node from `cluster.getNodes`, and when Traefik last started. */
const identity = async (serverId: string, variant: string) => {
  const nodes = await timed("GET", "cluster.getNodes", { serverId });
  const nodesFixture = fxTimed(nodes, CLUSTER_NODE_KEEP, variant);
  const listedNodes = nodes.exchange?.status === 200 ? asArray(nodes.exchange.body) : [];
  const node = listedNodes[0];
  const traefik = await timed("GET", "docker.getConfig", {
    serverId,
    containerId: "dokploy-traefik",
  });
  const traefikFixture = fxTimed(traefik, INSPECT_KEEP, `${variant}-traefik`);
  return {
    nodes,
    nodesFixture,
    count: listedNodes.length,
    nodeId: field(node, "ID"),
    role: field(node, "Spec", "Role"),
    state: field(node, "Status", "State"),
    leader: field(node, "ManagerStatus", "Leader"),
    traefikStartedAt:
      traefik.exchange?.status === 200
        ? field(traefik.exchange.body, "State", "StartedAt")
        : undefined,
    traefikFixture,
  };
};

/** The remote's boot id, read over the operator's SSH. */
const readBootId = async (): Promise<string | undefined> => {
  const read = await operator("cat /proc/sys/kernel/random/boot_id");
  const bootId = read.stdout.trim();
  return read.ok && isBootId(bootId) ? bootId : undefined;
};

// ---------------------------------------------------------------------------
// Size.

const HEALTH_KEEP = [
  ...ERROR_PATHS,
  "$.checkedAt",
  "$.containers.containerCount",
  "$.containers.serviceCount",
  "$.resources.memTotalBytes",
  "$.resources.memUsedBytes",
  "$.resources.cpuCount",
  "$.disk.totalBytes",
  "$.disk.usedBytes",
  "$.dockerNetworks.count",
] as const;
const mib = (bytes: unknown): string =>
  typeof bytes === "number" ? `${Math.round(bytes / 1_048_576)} MiB` : code(bytes);

/**
 * A snapshot of memory and disk from `docker.getServerHealth`, which runs
 * `free -b` and `df -B1 /` on the server once (`buildHealthScript` in
 * packages/server/src/services/server-health.ts:107-118). A failed SSH call
 * answers zeros there, so zero totals count as no reading. It is a point in
 * time, not a peak.
 */
const health = async (serverId: string, variant: string): Promise<string> => {
  const read = await timed("GET", "docker.getServerHealth", { serverId, sinceHours: 1 }, 120_000);
  const body = read.exchange?.status === 200 ? read.exchange.body : undefined;
  const memTotal = field(body, "resources", "memTotalBytes");
  const diskTotal = field(body, "disk", "totalBytes");
  const fixture = fxTimed(read, HEALTH_KEEP, variant);
  return typeof memTotal === "number" &&
    memTotal > 0 &&
    typeof diskTotal === "number" &&
    diskTotal > 0
    ? `memory ${mib(field(body, "resources", "memUsedBytes"))} of ${mib(memTotal)}, disk ${mib(field(body, "disk", "usedBytes"))} of ${mib(diskTotal)}, ${code(field(body, "containers", "containerCount"))} containers and ${code(field(body, "containers", "serviceCount"))} services (${fixture})`
    : `no reading: ${timedText(read)} (${fixture})`;
};

// ---------------------------------------------------------------------------
// The main part.

const domainInput = (host: string, applicationId: string) => ({
  host,
  applicationId,
  port: 80,
  path: "/",
  https: false,
  certificateType: "none",
  domainType: "application",
});

/** The full container listing, and each fixture's state in it. */
const workloadStates = async (serverId: string, app: RowEntry, compose: RowEntry, pg: RowEntry) => {
  const listing = await timed("GET", "docker.getContainersByAppNameMatch", {
    serverId,
    appName: ".",
  });
  const state = (owns: (name: string) => boolean) => workloadState(readOf(listing), owns);
  return {
    listing,
    app: state(serviceContainer(app.appName ?? "")),
    compose: state(composeContainer(compose.appName ?? "")),
    pg: state(serviceContainer(pg.appName ?? "")),
  };
};

const runMain = async (book: GateBook): Promise<void> => {
  const key = await createKeyRow();
  const created = await createServer(key, "root", "main");
  const server = created.entry;
  const serverId = idOf(server);
  const createdFixture = fx(created.exchange, SERVER_KEEP);
  await assertRemoteFree(server);

  // G1: validation before setup, then setup itself.
  const before = await validate(serverId, "before-setup");
  const fresh = before.freshness === "fresh";
  book.find(
    "G1",
    "validate-before",
    "Before setup, `server.validate` reaches the server over SSH and reports Docker, Swarm, `dokploy-network`, `/etc/dokploy` and Traefik each missing on a freshly built server",
    [answered(before.read), fresh],
    `\`server.create\` answered ${answer(created.exchange)} (${createdFixture}). \`server.validate\`: ${before.text} (${before.fixture})`,
    before.freshness === "fresh"
      ? undefined
      : before.freshness === "unknown"
        ? "the validation gave no readable answer"
        : `the server is an existing installation (its components read ${before.freshness}), so it says nothing about a fresh one`,
  );
  const first = await runSetup(server, "first");
  book.find(
    "G1",
    "setup",
    "`server.setup` holds the request open for the whole install and answers 200 with no body: the one new `Setup Server` row reads `running` while the request is open and is final right after it answers, `done` with `Setup Server: ✅` in the log",
    [
      answered(first.setup),
      first.setup.exchange === undefined
        ? undefined
        : first.setup.exchange.emptyBody || first.setup.exchange.body === null,
      ...setupHeldOpen(first.correlation),
      first.correlation.afterAnswer === undefined
        ? undefined
        : first.correlation.afterAnswer === "done",
      first.logRead ? first.markers.includes("Setup Server: ✅") : undefined,
    ],
    `On ${fresh ? "a fresh server" : "a server with an existing installation"}: ${first.text}`,
  );
  const after = await validate(serverId, "after-setup");
  book.find(
    "G1",
    "validate-after",
    "After setup, `server.validate` reports Docker, Swarm, `dokploy-network`, `/etc/dokploy` and Traefik present",
    [after.freshness === "unknown" ? undefined : after.freshness === "existing"],
    `${after.text} (${after.fixture})`,
  );
  if (after.freshness !== "existing") {
    throw probeError("setup did not leave the server ready, and every later step needs it.");
  }

  // G7: snapshots, as observations.
  book.find(
    "G7",
    "after-setup",
    "Memory and disk after setup, one snapshot",
    [],
    `The first setup took ${seconds(first.setup.ms)}. After it: ${await health(serverId, "after-setup")}`,
  );
  book.skip(
    "G7",
    "build capacity",
    "no source build ran and no peak was measured, so whether the server has room to build stays unanswered",
  );

  // G8: the node as Dokploy lists it, and the identity kept for the identity part.
  const node = await identity(serverId, "after-setup");
  const bootId = await readBootId();
  let keptText = "nothing was kept: the boot id or node id could not be read";
  if (bootId !== undefined && typeof node.nodeId === "string") {
    try {
      const text = identityFileText({
        hetznerServerId: remote.hetznerServerId,
        hostKeyFingerprint: remote.sshHostKeyFingerprint,
        bootId,
        nodeId: node.nodeId,
        readAt: new Date().toISOString(),
      });
      mkdirSync(REMOTE_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(IDENTITY_PATH, text, { mode: 0o600 });
      keptText =
        "the node id, the boot id and the host key are kept outside the repository for the `identity` part";
    } catch (error) {
      keptText = `nothing was kept: ${kept(error)}`;
    }
  }
  book.find(
    "G8",
    "shape",
    "`cluster.getNodes` for the server lists one node, a ready manager and leader, with an `ID`",
    [
      node.count === 1,
      typeof node.nodeId === "string" && node.nodeId !== "",
      node.role === "manager",
      node.state === "ready",
      node.leader === true,
    ],
    `${timedText(node.nodes)}: role ${code(node.role)}, state ${code(node.state)}, leader ${code(node.leader)}${remote.nodeId === undefined ? "" : `; the node id is the one in the remote record: ${yesNo(remote.nodeId === node.nodeId)}`}; ${keptText} (${node.nodesFixture})`,
  );

  // G2 on an empty Swarm.
  const upEmpty = await book.step("G2", "reads on an empty Swarm", async () => {
    const reads = await readAll(serverId, "up-empty", 120_000);
    book.find(
      "G2",
      "up-empty",
      "With SSH up on an empty Swarm, the service listing is empty, both node listings list the node, `dokploy-traefik` is in the full container listing, and `docker.getConfig` answers Traefik otherwise than a name nothing has",
      [
        emptyCheck(shape(reads.services)),
        reads.cluster.exchange === undefined
          ? undefined
          : asArray(reads.cluster.exchange.body).length === 1,
        reads.swarmNodes.exchange === undefined
          ? undefined
          : asArray(reads.swarmNodes.exchange.body).length === 1,
        reads.all.exchange === undefined ? undefined : names(reads.all).includes("dokploy-traefik"),
        shape(reads.traefikInspect) !== shape(reads.missingInspect),
      ],
      readsText(reads, "up-empty"),
    );
    return reads;
  });
  // Its finding waits for the reads with one service, the present baseline of the service listing.
  let cutEmpty: CutWindow<ReadSet> | undefined;
  if (disruptive && upEmpty !== undefined) {
    cutEmpty = await book.step("G2", "reads on an empty Swarm with SSH cut", async () => {
      const window = await withSshCut(serverId, () => readAll(serverId, "cut-empty", CUT_MS));
      cutSamples.push({ window: "empty Swarm", evidence: window.evidence });
      return window;
    });
  } else if (!disruptive) {
    book.skipDisruptive("G2", "reads on an empty Swarm with SSH cut");
  }

  // G5 and G3: one application with a domain, deployed to the server.
  const project = await createProject();
  const app = await createApp(project, server);
  const applicationId = idOf(app);
  // Before any domain the route file does not exist: the missing baseline of the route read.
  const routeBefore = await timed("GET", "application.readTraefikConfig", { applicationId });
  routeFixture(routeBefore, "before-domain");
  const upHost = `${markerFor("up")}.invalid`;
  const upDomain = await call("POST", "domain.create", domainInput(upHost, applicationId));
  const upDomainFixture = fx(upDomain, ["$.host", "$.https", "$.port", ...ERROR_PATHS], "ssh-up");
  ok(upDomain);
  await book.step("G5", "application deploy", async () => {
    const known = new Set((await appRows(applicationId)).map((row) => field(row, "deploymentId")));
    const title = `${PREFIX}deploy`;
    const started = Date.now();
    ok(await call("POST", "application.deploy", { applicationId, title, description: "" }));
    const queue = await timed("GET", "deployment.queueList", {});
    const queued = queueCheck(queue.exchange?.status === 200 ? queue.exchange.body : undefined, {
      applicationId,
      title,
      serverId,
    });
    const waited = await waitNewRow(() => appRows(applicationId), known);
    const rowsFixture = fx(
      await call("GET", "deployment.all", { applicationId }),
      DEPLOYMENT_KEEP,
      "application",
    );
    const log = await readLog(field(waited.row, "deploymentId"));
    const running = await pollUntil({
      read: async () =>
        workloadState(
          readOf(
            await timed("GET", "docker.getContainersByAppNameMatch", { serverId, appName: "." }),
          ),
          serviceContainer(app.appName ?? ""),
        ),
      done: (state) => state === "running",
      timeoutMs: 120_000,
    });
    book.find(
      "G5",
      "application",
      "An application deploys on the server: its queued job carries `server: true` and the server's id, its row ends `done`, `deployment.readLogs` answers the log, which it reads from the server over SSH, and its task runs there",
      [
        queued,
        field(waited.row, "status") === undefined
          ? undefined
          : field(waited.row, "status") === "done",
        log.exchange.status === 200 ? log.lines > 0 : undefined,
        runningCheck(running.last),
      ],
      `\`deployment.queueList\` right after the request: ${queued === undefined ? "the job was not seen (Dokploy removes finished jobs, apps/dokploy/server/api/routers/application.ts:854-879)" : `the job carried both placement fields: ${yesNo(queued)}`}. The row read ${code(field(waited.row, "status"))} ${seconds(waited.at === undefined ? undefined : waited.at - started)} after the request (${rowsFixture}). \`deployment.readLogs\` answered ${answer(log.exchange)} with ${log.lines} non-empty line(s) (${fx(log.exchange, LOG_KEEP, "application")}). The task read ${running.last}`,
    );
  });
  await book.step("G3", "routing with SSH up", async () => {
    const routeStarted = Date.now();
    const routed = await pollUntil({
      read: () => hostGet(REMOTE_TRAEFIK_PORT, upHost),
      done: (seen) => seen.status === 200 && seen.name === WHOAMI_NAME,
      timeoutMs: 90_000,
    });
    const route = await timed("GET", "application.readTraefikConfig", { applicationId });
    const panelHosts =
      route.exchange?.status === 200 ? routedHosts(route.exchange.body) : undefined;
    const operatorHosts = await operatorRoute(app.appName);
    book.find(
      "G3",
      "ssh-up",
      "A domain created with SSH up is written to the server: the route file names its host, read through `application.readTraefikConfig` and over the operator's SSH, and a request through the tunnel with that Host header reaches this run's application",
      [
        panelHosts === undefined ? undefined : panelHosts.includes(upHost),
        operatorHosts === undefined ? undefined : operatorHosts.includes(upHost),
        routed.last.status === -1
          ? undefined
          : routed.last.status === 200 && routed.last.name === WHOAMI_NAME,
      ],
      `\`domain.create\` answered ${answer(upDomain)} (${upDomainFixture}). \`application.readTraefikConfig\` ${timedText(route)} naming hosts ${list((panelHosts ?? []).map(code))} (${routeFixture(route, "ssh-up")}); over the operator's SSH the file names ${operatorHosts === undefined ? "(unread)" : list(operatorHosts.map(code))}. Through the tunnel the host answered ${hostText(routed.last)} after ${seconds(routed.at === undefined ? undefined : routed.at - routeStarted)}`,
    );
  });

  // G2 with one service, and G3 with SSH cut.
  const upOne = await book.step("G2", "reads with one service", async () => {
    const reads = await readAll(serverId, "up-one", 120_000, app);
    book.find(
      "G2",
      "up-one",
      "With SSH up and the application as the only service, the service listing names it, `docker.getConfig` inspects it, and its task container is listed",
      [
        reads.services.exchange === undefined
          ? undefined
          : names(reads.services, "Name").includes(app.appName ?? ""),
        reads.app === undefined ? undefined : shape(reads.app.inspect) === "200 object",
        reads.app === undefined || reads.app.match.exchange === undefined
          ? undefined
          : names(reads.app.match).some(serviceContainer(app.appName ?? "")),
        reads.all.exchange === undefined ? undefined : names(reads.all).includes("dokploy-traefik"),
      ],
      readsText(reads, "up-one"),
    );
    return reads;
  });
  /** The service listing with one service, as the present baseline once it names the application. */
  const servicesPresent = presentShape(
    upOne?.services,
    upOne !== undefined && names(upOne.services, "Name").includes(app.appName ?? ""),
  );
  if (cutEmpty !== undefined && upEmpty !== undefined) {
    const reads = cutEmpty.result;
    book.find(
      "G2",
      "cut-empty",
      "With SSH cut on an empty Swarm, the service listing, the full container listing and `docker.getConfig` of Traefik each answer exactly as the same read answers for something missing with SSH up, and `swarm.getNodes` answers 200 with nothing (it catches the error: `getSwarmNodes` in packages/server/src/services/docker.ts:584-612)",
      [
        absenceCheck({
          cut: shape(reads.services),
          missing: shape(upEmpty.services),
          present: servicesPresent,
        }),
        absenceCheck({
          cut: shape(reads.all),
          missing: shape(upEmpty.missingMatch),
          present: presentShape(upEmpty.all, names(upEmpty.all).includes("dokploy-traefik")),
        }),
        absenceCheck({
          cut: shape(reads.traefikInspect),
          missing: shape(upEmpty.missingInspect),
          present: shape(upEmpty.traefikInspect),
        }),
        emptyCheck(shape(reads.swarmNodes)),
      ],
      `${cutText(cutEmpty)}. ${readsText(reads, "cut-empty")}`,
      cutEmpty.refusal,
    );
  }
  const cutHost = `${markerFor("cut")}.invalid`;
  if (disruptive && upOne !== undefined && upEmpty !== undefined) {
    await book.step("G2", "reads with one service and SSH cut", async () => {
      const window = await withSshCut(serverId, async () => {
        const reads = await readAll(serverId, "cut-one", CUT_MS, app);
        const domain = await timed(
          "POST",
          "domain.create",
          domainInput(cutHost, applicationId),
          CUT_MS,
        );
        const routeCut = await timed(
          "GET",
          "application.readTraefikConfig",
          { applicationId },
          CUT_MS,
        );
        return { reads, domain, routeCut };
      });
      cutSamples.push({ window: "one service", evidence: window.evidence });
      const { reads, domain, routeCut } = window.result;
      book.find(
        "G2",
        "cut-one",
        "With SSH cut and one service, the service listing, the listing for its name, the inspect of it and its route file through `application.readTraefikConfig` each answer exactly as the same read answers for something missing with SSH up, and `swarm.getNodes` answers 200 with nothing",
        [
          absenceCheck({
            cut: shape(reads.services),
            missing: shape(upEmpty.services),
            present: servicesPresent,
          }),
          reads.app === undefined || upOne.app === undefined
            ? undefined
            : absenceCheck({
                cut: shape(reads.app.match),
                missing: shape(upOne.missingMatch),
                present: presentShape(
                  upOne.app.match,
                  names(upOne.app.match).some(serviceContainer(app.appName ?? "")),
                ),
              }),
          reads.app === undefined || upOne.app === undefined
            ? undefined
            : absenceCheck({
                cut: shape(reads.app.inspect),
                missing: shape(upOne.missingInspect),
                present: shape(upOne.app.inspect),
              }),
          absenceCheck({
            cut: shape(routeCut),
            missing: shape(routeBefore),
            present: presentShape(
              upOne.app?.route,
              upOne.app?.route.exchange?.status === 200 &&
                (routedHosts(upOne.app.route.exchange.body) ?? []).includes(upHost),
            ),
          }),
          emptyCheck(shape(reads.swarmNodes)),
        ],
        `${cutText(window)}. ${readsText(reads, "cut-one")}; the route file before any domain ${timedText(routeBefore)}, with SSH cut ${timedText(routeCut)}`,
        window.refusal,
      );
      const rows = await call("GET", "domain.byApplicationId", { applicationId });
      const rowsFixture = fx(rows, ["$[].host", "$[].https", ...ERROR_PATHS], "after-cut");
      const routeAfter = await timed("GET", "application.readTraefikConfig", { applicationId });
      const operatorHosts = await operatorRoute(app.appName);
      const original = await pollUntil({
        read: () => hostGet(REMOTE_TRAEFIK_PORT, upHost),
        done: (seen) => seen.status === 200 && seen.name === WHOAMI_NAME,
        timeoutMs: 60_000,
      });
      const fresh = await hostGet(REMOTE_TRAEFIK_PORT, cutHost);
      const checks = routeChecks({
        panelRead: readOf(routeAfter),
        operatorHosts,
        originalHost: upHost,
        newHost: cutHost,
        marker: WHOAMI_NAME,
        original: original.last,
        fresh,
      });
      book.find(
        "G3",
        "ssh-cut",
        // Reading and writing the server's route file swallow SSH errors
        // (loadOrCreateConfigRemote and writeTraefikConfigRemote in
        // packages/server/src/utils/traefik/application.ts:124-146,314-327),
        // so the transaction in createDomain (services/domain.ts:21-48) commits.
        "A domain created with SSH cut answers 200 and keeps its row, yet with SSH back the route file, read through Dokploy and over the operator's SSH, still names the original host and not the new one, the original host serves this run's application, and the new host gets Traefik's own 404",
        [
          answered(domain),
          rows.status === 200
            ? asArray(rows.body).some((row) => field(row, "host") === cutHost)
            : undefined,
          checks.panelFileAbsent,
          checks.operatorFileAbsent,
          checks.originalServes,
          checks.freshUnrouted,
        ],
        `With SSH cut \`domain.create\` ${timedText(domain)} (${fxTimed(domain, ["$.host", "$.https", ...ERROR_PATHS], "ssh-cut")}) and \`application.readTraefikConfig\` ${timedText(routeCut)}. With SSH back: \`domain.byApplicationId\` ${answer(rows)} (${rowsFixture}); the route file through Dokploy (${routeFixture(routeAfter, "after-cut")}) names the original host but not the new one: ${checkText(checks.panelFileAbsent)}, over the operator's SSH: ${checkText(checks.operatorFileAbsent)}; the original host answered ${hostText(original.last)}, the new host ${hostText(fresh)}`,
        window.refusal,
      );
    });
  } else if (!disruptive) {
    book.skipDisruptive("G2", "reads with one service and SSH cut");
    book.skipDisruptive("G3", "a domain created with SSH cut");
  }

  // G5: a Compose project and a Postgres database.
  const compose = await createCompose(project, server, "compose", whoamiCompose());
  await book.step("G5", "Compose deploy", async () => {
    const deployed = await deployCompose(compose);
    const rowsFixture = fx(
      await call("GET", "deployment.allByCompose", { composeId: idOf(compose) }),
      DEPLOYMENT_KEEP,
      "compose",
    );
    const log = await readLog(field(deployed.row, "deploymentId"));
    const running = await pollUntil({
      read: async () =>
        workloadState(
          readOf(
            await timed("GET", "docker.getContainersByAppNameMatch", { serverId, appName: "." }),
          ),
          composeContainer(compose.appName ?? ""),
        ),
      done: (state) => state === "running",
      timeoutMs: 120_000,
    });
    book.find(
      "G5",
      "compose",
      "A Compose project deploys on the server: its row ends `done`, `deployment.readLogs` answers the log, and its container runs there",
      [
        field(deployed.row, "status") === undefined
          ? undefined
          : field(deployed.row, "status") === "done",
        log.exchange.status === 200 ? log.lines > 0 : undefined,
        runningCheck(running.last),
      ],
      `The row read ${code(field(deployed.row, "status"))} ${seconds(deployed.ms)} after the request (${rowsFixture}). \`deployment.readLogs\` answered ${answer(log.exchange)} with ${log.lines} non-empty line(s) (${fx(log.exchange, LOG_KEEP, "compose")}). Its container read ${running.last}`,
    );
  });
  const pg = await createPg(project, server);
  await book.step("G5", "Postgres deploy, port and password", async () => {
    const postgresId = idOf(pg.entry);
    const deployed = await timed("POST", "postgres.deploy", { postgresId }, LONG_MS);
    const opened = await timed(
      "POST",
      "postgres.saveExternalPort",
      { postgresId, externalPort: PG_PORT },
      LONG_MS,
    );
    const first = await pollUntil({
      read: () => pgLogin(pg.password),
      done: (outcome) => outcome === "ok",
      timeoutMs: 180_000,
      intervalMs: 3_000,
    });
    const rotated = makeCanary();
    const changed = await timed(
      "POST",
      "postgres.changePassword",
      { postgresId, password: rotated },
      120_000,
    );
    const withNew = await pgLogin(rotated);
    const withOld = await pgLogin(pg.password);
    const again = await pgLogin(rotated);
    const state = await workloadStates(serverId, app, compose, pg.entry);
    book.find(
      "G5",
      "postgres",
      "A Postgres database deploys on the server, publishes its external port there, and `postgres.changePassword` changes the password inside the running database: the new password logs in, the server rejects the old one, and the new one still logs in after that",
      [
        answered(deployed),
        answered(opened),
        first.at === undefined ? pgCheck(first.last, "ok") : true,
        answered(changed),
        pgCheck(withNew, "ok"),
        pgCheck(withOld, "auth rejected"),
        pgCheck(again, "ok"),
        runningCheck(state.pg),
      ],
      `\`postgres.deploy\` ${timedText(deployed)} (${fxTimed(deployed, ERROR_PATHS, "postgres")}). \`postgres.saveExternalPort\` with ${PG_PORT} ${timedText(opened)}; a login through the tunnel first read ${first.last}. \`postgres.changePassword\` ${timedText(changed)} (${fxTimed(changed, ERROR_PATHS, "postgres")}); then the new password: ${withNew}, the old one: ${withOld}, the new one again: ${again}. Its task read ${state.pg}`,
    );
  });
  // The snapshot is taken only right after a read shows all three running.
  const current = await workloadStates(serverId, app, compose, pg.entry);
  const stopped = notRunning({
    application: current.app,
    compose: current.compose,
    postgres: current.pg,
  });
  if (stopped.length === 0) {
    book.find(
      "G7",
      "after-workloads",
      "Memory and disk with one application, one Compose project and one Postgres verified running, one snapshot",
      [],
      await health(serverId, "after-workloads"),
    );
  } else {
    book.skip(
      "G7",
      "snapshot with the workloads",
      `the workloads did not all read running right before it: ${stopped.join(", ")}`,
    );
  }

  // G6: a backup of the remote's Postgres to a MinIO on the same server.
  await book.step("G6", "Postgres backup to MinIO", async () => {
    await backupGate(book, project, server, pg.entry);
  });

  // G1: a second setup with Traefik running, then validation with Traefik stopped.
  await book.step("G1", "second setup", async () => {
    const startedBefore = (await identity(serverId, "before-second-setup")).traefikStartedAt;
    let probing = true;
    const seen = { ok: 0, failed: 0 };
    const probe = (async () => {
      while (probing) {
        const routed = await hostGet(REMOTE_TRAEFIK_PORT, upHost);
        if (routed.status === 200 && routed.name === WHOAMI_NAME) seen.ok++;
        else seen.failed++;
        await sleep(1_000);
      }
    })();
    let second: SetupRun;
    try {
      second = await runSetup(server, "second");
    } finally {
      probing = false;
      await probe;
    }
    const startedAfter = (await identity(serverId, "after-second-setup")).traefikStartedAt;
    book.find(
      "G1",
      "second-setup",
      "A second setup on a set-up server answers 200, finds Traefik and leaves it running: the container is not restarted and no request sampled once a second while it ran failed",
      [
        answered(second.setup),
        second.correlation.afterAnswer === undefined
          ? undefined
          : second.correlation.afterAnswer === "done",
        second.logRead ? second.markers.includes("Traefik already exists") : undefined,
        typeof startedBefore === "string" && typeof startedAfter === "string"
          ? startedBefore === startedAfter
          : undefined,
        seen.ok + seen.failed === 0 ? undefined : seen.failed === 0,
      ],
      `${second.text}. Traefik's \`StartedAt\` was the same before and after: ${yesNo(startedBefore === startedAfter)}. Sampled requests through the tunnel, once a second: ${seen.ok} served this run's application, ${seen.failed} did not. Setup took ${seconds(second.setup.ms)}`,
    );
  });
  if (disruptive) {
    await book.step("G1", "validate with Traefik stopped", async () => {
      const stopped = await stopTraefik(serverId);
      let stoppedState: HostState = "unknown";
      let check: Awaited<ReturnType<typeof validate>>;
      try {
        stoppedState = (
          await pollUntil({
            read: () => traefikState(serverId),
            done: (state) => state === "stopped",
            timeoutMs: 60_000,
          })
        ).last;
        check = await validate(serverId, "traefik-stopped");
      } finally {
        await startTraefik();
      }
      const backState = await traefikState(serverId);
      book.find(
        "G1",
        "validate-traefik-stopped",
        "With Traefik's container stopped, `server.validate` still reports Traefik enabled: it reads the container's image, not whether it runs",
        [
          answered(stopped),
          stoppedState === "unknown" ? undefined : stoppedState === "stopped",
          check.body === undefined ? undefined : check.body.traefik.enabled === true,
          backState === "unknown" ? undefined : backState === "running",
        ],
        `\`docker.stopContainer\` ${timedText(stopped)}; the container then read ${stoppedState}. \`server.validate\`: ${check.text} (${check.fixture}). After \`docker.startContainer\` it read ${backState}`,
      );
    });
  } else {
    book.skipDisruptive("G1", "validate with Traefik stopped");
  }

  // G4: deletes with SSH cut. They come last: they may leave things on the host.
  if (disruptive) {
    await book.step("G4", "deletes with SSH cut", async () => {
      await deleteGate(book, key, server, { project, app, compose, pg: pg.entry });
    });
  } else {
    book.skipDisruptive("G4", "deletes with SSH cut");
  }

  // G2 across every cut, G4's included: whether the node read failed with an SSH error every time.
  if (cutSamples.length > 0) {
    const samples = cutSamples.flatMap((item) => item.evidence.samples);
    const unestablished = cutSamples.flatMap((item) => {
      const reason = cutNotEstablished(item.evidence);
      return reason === undefined ? [] : [`${item.window}: ${reason}`];
    });
    book.find(
      "G2",
      "cluster-always-fails",
      "`cluster.getNodes` fails with an SSH error every time it is read with SSH cut (it lists nodes through Docker over SSH and does not catch: apps/dokploy/server/api/routers/cluster.ts:17-38)",
      [nodeSamplesCheck(samples)],
      `${samples.length} samples across ${cutSamples.length} cut(s): ${cutSamples.map((item) => `${item.window}: ${item.evidence.samples.join(", ")}`).join("; ")}`,
      unestablished.length === 0 ? undefined : unestablished.join("; "),
    );
  }

  // G1: an install bound to fail, as a user without sudo.
  if (disruptive) {
    await book.step("G1", "setup as a user without sudo", async () => {
      await failedSetupGate(book, key);
    });
  } else {
    book.skipDisruptive("G1", "setup as a user without sudo");
  }
};

// ---------------------------------------------------------------------------
// Row reads shared by the gates and the cleanup.

const ONE: Readonly<Record<RowKind, string>> = {
  sshKey: "sshKey.one",
  server: "server.one",
  project: "project.one",
  application: "application.one",
  compose: "compose.one",
  postgres: "postgres.one",
  destination: "destination.one",
  backup: "backup.one",
};

/**
 * Whether a journaled row is gone: its `one` read answers the specific
 * not-found error, or a successful listing of its kind does not hold it.
 * Each `find…ById` in v0.31.4 throws NOT_FOUND for a missing row
 * (packages/server/src/services/application.ts:133, compose.ts:163,
 * postgres.ts:97, server.ts:52, project.ts:117, destination.ts:42,
 * ssh-key.ts:65, backup.ts:49).
 */
const absenceOf = async (entry: RowEntry): Promise<RowAbsence> => {
  const id = idOf(entry);
  const one = await timed("GET", ONE[entry.kind], { [OWNED_KEY[entry.kind]]: id });
  let parent: { readonly read: Read; readonly ids: ReadonlyArray<string> } | undefined;
  if (one.exchange?.status !== 200) {
    const listed = await listerFor(entry)?.();
    if (listed !== undefined)
      parent = { read: { status: 200, body: null }, ids: listed.map((item) => item.id) };
  }
  return rowAbsence(id, readOf(one), parent);
};

// ---------------------------------------------------------------------------
// G6, G4 and the failed install.

/**
 * G6. The dump and the upload run on the database's server
 * (packages/server/src/utils/backups/postgres.ts:37-41), so the destination's
 * endpoint is MinIO's port on that server's loopback, where rclone runs.
 * `backup.listBackupFiles` runs rclone on the server it is given
 * (apps/dokploy/server/api/routers/backup.ts:505-560). Backup runs log under
 * the backup's own app name, not the database's, and
 * `deployment.readLogs` does not resolve a backup's server
 * (apps/dokploy/server/api/routers/deployment.ts:284-320), so the run's log
 * is not read.
 */
const backupGate = async (
  book: GateBook,
  project: RowEntry,
  server: RowEntry,
  pg: RowEntry,
): Promise<void> => {
  const serverId = idOf(server);
  const minio = { access: makeCanary(), secret: makeCanary(), alias: markerFor("minio-alias") };
  const store = await createCompose(project, server, "minio", minioCompose(minio));
  const deployed = await deployCompose(store);
  if (field(deployed.row, "status") !== "done") {
    throw probeError(`MinIO's deploy ended ${code(field(deployed.row, "status"))}.`);
  }
  const bucket = markerFor("bucket");
  const made = await pollUntil({
    read: () => createBucket(minio.access, minio.secret, bucket).catch(() => 0),
    done: (status) => status === 200,
    timeoutMs: 120_000,
    intervalMs: 3_000,
  });
  if (made.at === undefined)
    throw probeError(`MinIO did not create the bucket: last answer ${made.last}.`);
  const destination = (
    await createRow({
      kind: "destination",
      role: "dest",
      operation: "destination.create",
      body: (marker) => ({
        name: marker,
        provider: "Minio",
        accessKey: minio.access,
        secretAccessKey: minio.secret,
        bucket,
        region: REGION,
        endpoint: `http://${LOCAL}:${MINIO_PORT}`,
        additionalFlags: [],
      }),
      idOf: (body) => field(body, "destinationId"),
    })
  ).entry;
  const destinationId = idOf(destination);
  const backup = (
    await createRow({
      kind: "backup",
      role: "backup",
      operation: "backup.create",
      placement: { postgresId: idOf(pg) },
      body: (marker) => ({
        postgresId: idOf(pg),
        databaseType: "postgres",
        database: DB_NAME,
        destinationId,
        prefix: marker,
        schedule: NEVER,
        enabled: false,
        keepLatestCount: 3,
      }),
    })
  ).entry;
  const backupId = idOf(backup);
  const manual = await timed("POST", "backup.manualBackupPostgres", { backupId }, LONG_MS);
  const runs = await pollUntil({
    read: async () =>
      asArray((await call("GET", "deployment.allByType", { id: backupId, type: "backup" })).body),
    done: (rows) => rows.some((row) => FINAL.has(String(field(row, "status")))),
    timeoutMs: 120_000,
  });
  const runStatus = field(runs.last[0], "status");
  const search = `${pg.appName ?? ""}/${backup.marker}/`;
  const listed = await timed(
    "GET",
    "backup.listBackupFiles",
    { destinationId, search, serverId },
    120_000,
  );
  const files =
    listed.exchange?.status === 200
      ? asArray(listed.exchange.body)
          .map((item) => field(item, "Path"))
          .filter((path): path is string => typeof path === "string" && path.startsWith(search))
      : [];
  const listedFixture = fxSummary(
    listed,
    (body) => ({
      count: asArray(body).length,
      dumps: files.filter((path) => path.endsWith(".sql.gz")).length,
    }),
    "with-server",
  );
  book.find(
    "G6",
    "postgres-backup",
    "A manual backup of the server's Postgres to a MinIO on the same server succeeds, and `backup.listBackupFiles` with the server's id answers 200 listing the dump under the backup's folder",
    [
      answered(manual),
      typeof runStatus === "string" ? runStatus === "done" : undefined,
      listed.exchange === undefined
        ? undefined
        : listed.exchange.status === 200 && files.some((path) => path.endsWith(".sql.gz")),
    ],
    `\`backup.manualBackupPostgres\` ${timedText(manual)} (${fxTimed(manual, ERROR_PATHS, "postgres")}). The run row read ${code(runStatus)}. \`backup.listBackupFiles\` with \`serverId\` ${timedText(listed)}, ${files.length} file(s) under the backup's folder (${listedFixture})`,
  );
  const fromPanel = await timed(
    "GET",
    "backup.listBackupFiles",
    { destinationId, search },
    120_000,
  );
  book.find(
    "G6",
    "listing-from-panel",
    "Without the server's id, `backup.listBackupFiles` runs rclone on the panel, whose loopback holds no MinIO: what it answers",
    [],
    `${timedText(fromPanel)}, ${fromPanel.exchange?.status === 200 ? `${asArray(fromPanel.exchange.body).length} item(s)` : errorOf(fromPanel).category} (${fxTimed(fromPanel, ERROR_PATHS, "without-server")})`,
  );
};

const kindOf = (entry: RowEntry): "application" | "compose" | "postgres" => {
  if (entry.kind === "application" || entry.kind === "compose" || entry.kind === "postgres") {
    return entry.kind;
  }
  throw probeError(`the ${entry.kind} ${entry.marker} is not a workload.`);
};
const hostOf = (entry: RowEntry): ReadonlyArray<Omit<HostEntry, "state">> =>
  entry.appName === undefined ? [] : hostEntriesFor(kindOf(entry), entry.appName);

/**
 * G4. From source, application and Compose deletes remove the row first and
 * catch each host step's error, and the Postgres delete catches the row
 * removal's error too (apps/dokploy/server/api/routers/application.ts:353-404,
 * compose.ts:244-285, postgres.ts:306-336); `server.remove` refuses a server
 * with services and may answer a Vector warning (server.ts:594-637). Every
 * fixture must be running before the cut, and each delete is reported on
 * its own.
 */
const deleteGate = async (
  book: GateBook,
  key: RowEntry,
  server: RowEntry,
  fixtures: {
    readonly project: RowEntry;
    readonly app: RowEntry;
    readonly compose: RowEntry;
    readonly pg: RowEntry;
  },
): Promise<void> => {
  const serverId = idOf(server);
  const { app, compose, pg } = fixtures;
  const before = await workloadStates(serverId, app, compose, pg);
  const stopped = notRunning({
    application: before.app,
    compose: before.compose,
    postgres: before.pg,
  });
  if (stopped.length > 0) {
    book.skip(
      "G4",
      "deletes with SSH cut",
      `not every fixture was verified running before the cut: ${stopped.join(", ")}`,
    );
    return;
  }
  const hostBefore = {
    application: await hostPresence(hostOf(app)),
    compose: await hostPresence(hostOf(compose)),
    postgres: await hostPresence(hostOf(pg)),
  };
  const spare = (await createServer(key, "root", "spare")).entry;
  const window = await withSshCut(serverId, async () => {
    const sent: Array<{ readonly label: string; readonly entry: RowEntry; readonly item: Timed }> =
      [];
    sent.push({
      label: "application.delete",
      entry: app,
      item: await timed("POST", "application.delete", { applicationId: idOf(app) }, CUT_MS),
    });
    sent.push({
      label: "compose.delete",
      entry: compose,
      item: await deleteCompose(compose, CUT_MS),
    });
    sent.push({
      label: "postgres.remove",
      entry: pg,
      item: await timed("POST", "postgres.remove", { postgresId: idOf(pg) }, CUT_MS),
    });
    sent.push({
      label: "server.remove",
      entry: spare,
      item: await timed("POST", "server.remove", { serverId: idOf(spare) }, CUT_MS),
    });
    return sent;
  });
  cutSamples.push({ window: "deletes", evidence: window.evidence });
  const after = await workloadStates(serverId, app, compose, pg);
  const statesAfter: Record<string, HostState> = {
    application: after.app,
    compose: after.compose,
    postgres: after.pg,
  };
  for (const { label, entry, item } of window.result) {
    const absence = await absenceOf(entry);
    // A row proved gone is no longer Dokploy's to remove; its host entries stay journaled for the sweep.
    if (absence === "gone") markRemoved(entry);
    const fixture = fxTimed(item, ERROR_PATHS, "ssh-cut");
    const timing = `With SSH cut \`${label}\` ${timedText(item)} (${fixture}); with SSH back the row read ${absence}`;
    if (entry.kind === "server") {
      const warning =
        item.exchange?.status === 200
          ? warningCategory(field(item.exchange.body, "vectorAgentRemovalWarning"))
          : "no answer";
      book.find(
        "G4",
        "server-remove",
        "With SSH cut, `server.remove` of a server without services answers 200 once Dokploy's SSH attempts time out and removes the row",
        [answered(item), absence === "unknown" ? undefined : absence === "gone"],
        `${timing}. Its Vector warning: ${warning}. ${cutText(window)}`,
        window.refusal,
      );
      continue;
    }
    const kind = kindOf(entry);
    const stateAfter = statesAfter[kind] ?? "unknown";
    const hostAfter = await hostPresence(hostOf(entry));
    const panelSide =
      kind === "compose"
        ? `. Dokploy also ran \`removeComposeDirectory\` for this app name on the panel itself (apps/dokploy/server/api/routers/compose.ts:269-271); the app name carried Dokploy's random suffix, checked before the delete`
        : "";
    book.find(
      "G4",
      kind,
      `With SSH cut, \`${label}\` answers 200 once Dokploy's SSH attempts time out, removes the row, and leaves the workload running on the server`,
      [
        answered(item),
        absence === "unknown" ? undefined : absence === "gone",
        runningCheck(stateAfter),
      ],
      `${timing}. On the server it read running before and ${stateAfter} after; its files, volumes and services read ${presenceText(hostBefore[kind])} before and ${presenceText(hostAfter)} after${panelSide}. ${cutText(window)}`,
      window.refusal,
    );
  }
};

/**
 * G1, a failed install. The install script exits 1 for a user that is not
 * root and has no passwordless sudo (packages/server/src/setup/server-setup.ts:147-157),
 * but `installRequirements` resolves when the SSH stream closes, whatever the
 * exit code (server-setup.ts:314-336), and `serverSetup` then marks the row
 * `done` (server-setup.ts:108-111). The user's name is unique to the run.
 * When that user or its home already exists the step refuses before it
 * journals or changes anything; otherwise the user is journaled before it
 * is added, and only that name is removed.
 */
const failedSetupGate = async (book: GateBook, key: RowEntry): Promise<void> => {
  const user = `alchemy-test-nosudo-${runId}`;
  const userEntry = { kind: "user", name: user } as const;
  const free = await operator(userFreeScript(user));
  if (!free.ok || free.stdout.trim() !== "free") {
    throw probeError(
      free.ok && free.stdout.trim() === "taken"
        ? `refusing to add the user ${user}: it or its home already exists on the server.`
        : `whether the user ${user} or its home exists could not be read over the operator's SSH, so it is not added.`,
    );
  }
  save(withHost(journal, [userEntry]));
  const added = await operator(addUserScript(user, keyPair.publicLine));
  if (!added.ok) {
    if (added.stdout.trim() === "exists") {
      // It appeared after the check: not this run's, so it is never removed.
      save(hostRemoved(journal, [userEntry]));
      throw probeError(`refusing to add the user ${user}: it or its home appeared on the server.`);
    }
    throw probeError("the user without sudo could not be added over the operator's SSH.");
  }
  const { entry } = await createServer(key, user, "nosudo");
  await assertRemoteFree(entry);
  const run = await runSetup(entry, "nosudo");
  const check = await validate(idOf(entry), "nosudo");
  book.find(
    "G1",
    "setup-without-sudo",
    "Setup as a user without passwordless sudo stops at the sudo check, yet the request answers 200 and the `Setup Server` row ends `done`: the install script's exit code is never read",
    [
      answered(run.setup),
      run.logRead ? run.markers.includes(NOSUDO_MARKER) : undefined,
      run.correlation.afterAnswer === undefined
        ? undefined
        : run.correlation.afterAnswer === "done",
    ],
    `${run.text}. \`server.validate\` as that user: ${check.text} (${check.fixture})`,
  );
};

// ---------------------------------------------------------------------------
// The identity part.

const REBOOT_REASONS: Readonly<Record<Exclude<RebootCase, "rebooted">, string>> = {
  "same boot": "the boot id is the one kept, so the server was not rebooted since",
  rebuilt:
    "the host key changed since the identity was kept: the server was rebuilt, which is not a reboot",
  "another server": "the Hetzner server is not the one the identity was kept for",
  unknown: "the boot id could not be read over the operator's SSH",
};

const runIdentity = async (book: GateBook): Promise<void> => {
  let kept: KeptIdentity | undefined;
  try {
    kept = parseIdentity(readFileSync(IDENTITY_PATH, "utf8"));
  } catch {
    kept = undefined;
  }
  if (kept === undefined) {
    book.skip(
      "G8",
      "node id after a reboot",
      `there is no identity kept at ${rel(IDENTITY_PATH)}; run the main part first`,
    );
    return;
  }
  const bootId = await readBootId();
  const key = await createKeyRow();
  const { entry } = await createServer(key, "root", "identity");
  await assertRemoteFree(entry);
  await assertServerRow(entry);
  const now = await identity(idOf(entry), "after-reboot");
  const reboot = rebootCase(kept, {
    hetznerServerId: remote.hetznerServerId,
    hostKeyFingerprint: remote.sshHostKeyFingerprint,
    bootId,
  });
  book.find(
    "G8",
    "after-reboot",
    "After the server is rebooted, `cluster.getNodes` lists the same node id, read through a new server row",
    [now.nodeId === kept.nodeId, now.state === "ready"],
    `Kept on ${kept.readAt.slice(0, 10)}. The boot id, read over the operator's SSH, says: ${reboot}. The node id ${now.nodeId === kept.nodeId ? "is" : "is not"} the one listed now (${now.nodesFixture}), state ${code(now.state)}`,
    reboot === "rebooted" ? undefined : REBOOT_REASONS[reboot],
  );
};

// ---------------------------------------------------------------------------
// Cleanup: only what the journal names, each row only once what depends on
// it is proved gone.

interface CleanupResult {
  readonly removed: number;
  readonly failures: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
}

const leftText = (): ReadonlyArray<string> => {
  const left = unresolved(journal);
  return [
    ...left.rows.map((row) => `${row.kind} ${row.marker} (${row.state})`),
    ...left.host.map((entry) => `${entry.kind} ${entry.name}`),
    ...left.disruptions.map((name) => `disruption ${name}`),
  ];
};
const cleanupText = (result: CleanupResult): string =>
  [
    `Removed ${result.removed} row(s)`,
    result.failures.length === 0 ? "" : `failures: ${result.failures.join("; ")}`,
    `left in the journal: ${list(result.left)}`,
  ]
    .filter((part) => part !== "")
    .join("; ")
    .concat(".");

const SERVICE_RELATIONS = [
  ["applications", "applicationId", "application"],
  ["compose", "composeId", "compose"],
  ["postgres", "postgresId", "postgres"],
  ["mysql", "mysqlId", "mysql"],
  ["mariadb", "mariadbId", "mariadb"],
  ["mongo", "mongoId", "mongo"],
  ["redis", "redisId", "redis"],
  ["libsql", "libsqlId", "libsql"],
] as const;
/** Services whose `one` read lists their backups (`find…ById` with `backups` in packages/server/src/services/). */
const WITH_BACKUPS: ReadonlySet<string> = new Set([
  "compose",
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "libsql",
]);

const idsOf = (rows: unknown, key: string, kind: string): ReadonlyArray<Child> =>
  asArray(rows).map((row) => ({ kind, id: String(field(row, key)) }));

/** A project's services in every environment, and every environment but its own. */
const projectChildren = async (entry: RowEntry): Promise<ReadonlyArray<Child> | undefined> => {
  const one = await call("GET", "project.one", { projectId: idOf(entry) });
  if (one.status !== 200) return undefined;
  return asArray(field(one.body, "environments")).flatMap((environment) => [
    ...(field(environment, "environmentId") === entry.environmentId
      ? []
      : [{ kind: "environment", id: String(field(environment, "environmentId")) }]),
    ...SERVICE_RELATIONS.flatMap(([relation, key, kind]) =>
      idsOf(field(environment, relation), key, kind),
    ),
  ]);
};

/**
 * Every backup and volume backup in the organization that writes to this
 * destination. Removing a destination cascades to both
 * (packages/server/src/db/schema/backups.ts:52, volume-backups.ts:72), and
 * no read lists them by destination, so every service is read.
 */
const destinationChildren = async (
  destinationId: string,
): Promise<ReadonlyArray<Child> | undefined> => {
  const projects = await call("GET", "project.all");
  if (projects.status !== 200) return undefined;
  const children: Array<Child> = [];
  const environments = asArray(projects.body).flatMap((project) =>
    asArray(field(project, "environments")),
  );
  for (const environment of environments) {
    for (const [relation, key, kind] of SERVICE_RELATIONS) {
      for (const service of asArray(field(environment, relation))) {
        const id = field(service, key);
        if (WITH_BACKUPS.has(kind)) {
          const one = await call("GET", `${kind}.one`, { [key]: id });
          if (one.status !== 200) return undefined;
          for (const item of asArray(field(one.body, "backups"))) {
            if (field(item, "destinationId") === destinationId) {
              children.push({ kind: "backup", id: String(field(item, "backupId")) });
            }
          }
        }
        const volumes = await call("GET", "volumeBackups.list", { id, volumeBackupType: kind });
        if (volumes.status !== 200) return undefined;
        for (const item of asArray(volumes.body)) {
          if (field(item, "destinationId") === destinationId) {
            children.push({ kind: "volume backup", id: String(field(item, "volumeBackupId")) });
          }
        }
      }
    }
  }
  return children;
};

/**
 * What removing a server row would delete with it: services (Dokploy
 * refuses those itself), certificates, networks, sandboxes and schedules
 * (`onDelete: "cascade"` on `serverId` in packages/server/src/db/schema/).
 */
const serverChildren = async (serverId: string): Promise<ReadonlyArray<Child> | undefined> => {
  const all = await call("GET", "server.all");
  const certificates = await call("GET", "certificate.all");
  const networks = await call("GET", "network.all", { serverId });
  const sandboxes = await call("GET", "sandbox.list", { serverId });
  const schedules = await call("GET", "schedule.list", { id: serverId, scheduleType: "server" });
  if ([all, certificates, networks, sandboxes, schedules].some((read) => read.status !== 200)) {
    return undefined;
  }
  const row = asArray(all.body).find((item) => field(item, "serverId") === serverId);
  const total = Number(field(row, "totalSum") ?? 0);
  return [
    ...(total > 0 ? [{ kind: "service", id: "unlisted" }] : []),
    ...idsOf(
      asArray(certificates.body).filter((item) => field(item, "serverId") === serverId),
      "certificateId",
      "certificate",
    ),
    ...idsOf(networks.body, "networkId", "network"),
    ...idsOf(sandboxes.body, "sandboxId", "sandbox"),
    ...idsOf(schedules.body, "scheduleId", "schedule"),
  ];
};

const WORKLOADS = ["application", "compose", "postgres"] as const;
const DELETE_OPERATION = {
  application: "application.delete",
  compose: "compose.delete",
  postgres: "postgres.remove",
} as const;

const cleanup = async (): Promise<CleanupResult> => {
  const failures: Array<string> = [];
  let removed = 0;
  const finish = (): CleanupResult => ({ removed, failures, left: leftText() });
  if (sshLost || journal.disruptions.sshBlock !== undefined) {
    failures.push("SSH from the panel is not restored, so nothing was removed");
    return finish();
  }
  failures.push(...(await recoverIntents()));
  const live = (kind: RowKind) =>
    journal.rows.filter((row) => row.kind === kind && row.state === "created");
  /** Send a removal, then prove the row gone; a failed read is not absence. */
  const remove = async (
    entry: RowEntry,
    operation: string,
    send: () => Promise<Timed>,
  ): Promise<void> => {
    let sent: Timed;
    try {
      sent = await send();
    } catch (error) {
      failures.push(`${entry.kind} ${entry.marker}: ${kept(error)}`);
      return;
    }
    const absence = await absenceOf(entry);
    if (absence === "gone") {
      markRemoved(entry);
      removed++;
      return;
    }
    failures.push(
      `${entry.kind} ${entry.marker}: ${operation} ${timedText(sent)}, and the row then read ${absence}`,
    );
  };
  /** Mark a row gone when it already is; answers whether it was. */
  const goneAlready = async (entry: RowEntry): Promise<boolean> => {
    if ((await absenceOf(entry)) !== "gone") return false;
    markRemoved(entry);
    return true;
  };
  /** Remove a row only when nothing this script did not create depends on it, and nothing of its own still does. */
  const removeParent = async (
    entry: RowEntry,
    what: string,
    operation: string,
    children: () => Promise<ReadonlyArray<Child> | undefined>,
    timeoutMs = 120_000,
  ): Promise<void> => {
    if (await goneAlready(entry)) return;
    const listed = await children();
    if (listed === undefined) {
      failures.push(`${what}: what depends on it could not be read, so it is not removed`);
      return;
    }
    const refused = cascadeRefusal(what, listed, journal);
    if (refused !== undefined) {
      failures.push(refused);
      return;
    }
    await remove(entry, operation, () =>
      timed("POST", operation, { [OWNED_KEY[entry.kind]]: idOf(entry) }, timeoutMs),
    );
  };

  for (const entry of live("backup")) {
    if (await goneAlready(entry)) continue;
    await remove(entry, "backup.remove", () =>
      timed("POST", "backup.remove", { backupId: idOf(entry) }),
    );
  }
  for (const kind of WORKLOADS) {
    for (const entry of live(kind)) {
      const one = await timed("GET", ONE[kind], { [OWNED_KEY[kind]]: idOf(entry) });
      if (rowAbsence(idOf(entry), readOf(one)) === "gone") {
        markRemoved(entry);
        continue;
      }
      if (one.exchange?.status !== 200) {
        failures.push(`${kind} ${entry.marker}: its row could not be read`);
        continue;
      }
      const refused = placementRefusal(
        entry,
        {
          serverId: field(one.exchange.body, "serverId"),
          environmentId: field(one.exchange.body, "environmentId"),
        },
        journal,
      );
      if (refused !== undefined) {
        failures.push(`${kind} ${entry.marker}: ${refused}, so it is not deleted`);
        continue;
      }
      await remove(entry, DELETE_OPERATION[kind], () =>
        kind === "compose"
          ? deleteCompose(entry)
          : timed("POST", DELETE_OPERATION[kind], { [OWNED_KEY[kind]]: idOf(entry) }, LONG_MS),
      );
    }
  }
  const dependents = journal.rows.filter(
    (row) =>
      (row.kind === "backup" || (WORKLOADS as ReadonlyArray<string>).includes(row.kind)) &&
      row.state !== "removed",
  );
  if (dependents.length > 0) {
    failures.push("workloads or backups remain, so nothing they depend on is removed");
    return finish();
  }

  const pending = unresolved(journal).host.map(({ kind, name }) => ({ kind, name }));
  if (pending.length > 0) {
    const refused = await hostKeyRefusal();
    let script: string | undefined;
    try {
      script = refused === undefined ? hostSweepScript(pending) : undefined;
    } catch (error) {
      failures.push(`the host sweep did not run: ${kept(error)}`);
    }
    if (refused !== undefined) failures.push(`the host sweep did not run: ${refused}`);
    if (script !== undefined) {
      if ((await operator(script, LONG_MS)).ok) save(hostRemoved(journal, pending));
      else
        failures.push(
          "the host sweep left something on the server, could not read it, or could not run",
        );
    }
  }

  for (const entry of live("project")) {
    await removeParent(entry, `the project ${entry.marker}`, "project.remove", () =>
      projectChildren(entry),
    );
  }
  for (const entry of live("destination")) {
    await removeParent(entry, `the destination ${entry.marker}`, "destination.remove", () =>
      destinationChildren(idOf(entry)),
    );
  }
  for (const entry of live("server")) {
    await removeParent(
      entry,
      `the server row ${entry.marker}`,
      "server.remove",
      () => serverChildren(idOf(entry)),
      LONG_MS,
    );
  }
  for (const entry of live("sshKey")) {
    // Removing a key row clears the key of every server that uses it (packages/server/src/db/schema/server.ts:58-60).
    await removeParent(entry, `the SSH key row ${entry.marker}`, "sshKey.remove", async () => {
      const servers = await call("GET", "server.all");
      if (servers.status !== 200) return undefined;
      return idsOf(
        asArray(servers.body).filter((row) => field(row, "sshKeyId") === idOf(entry)),
        "serverId",
        "server",
      );
    });
  }
  return finish();
};

// ---------------------------------------------------------------------------
// Results.

const notesPath = (part: Part): string => join(DIR, part, "notes.json");

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  return remoteResultsText({
    heading: REMOTE_HEADING,
    notes,
    version: target.dokployVersion,
    redact,
  });
};

// ---------------------------------------------------------------------------
// Running a part.

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rmSync(join(DIR, part), { recursive: true, force: true });
  const book = new GateBook(redact);
  let failure: unknown;
  try {
    if (part === "main") await runMain(book);
    else await runIdentity(book);
  } catch (error) {
    failure = error;
  }
  const recovered = await recoverDisruptions();
  let result: CleanupResult;
  try {
    result = await cleanup();
  } catch (error) {
    result = { removed: 0, failures: [kept(error)], left: leftText() };
  }
  const text = cleanupText(result);
  console.log(`remote probes: ${part}: ${printable(text)}`);
  if (failure !== undefined) {
    console.error(`remote probes: ${part} stopped: ${printable(kept(failure))}`);
    console.error(`remote probes: the last request sent was ${lastSent}`);
  }
  if (!recovered) printRecovery();
  const notes: Notes = {
    part,
    date: new Date().toISOString().slice(0, 10),
    version: target.dokployVersion,
    disruptive,
    gates: book.report(),
    operations: [...called].toSorted(),
    cleanup: redact(text),
    ...(failure === undefined ? {} : { failure: kept(failure) }),
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const report of notes.gates) {
    console.log(
      `remote probes: ${report.gate} ${report.status}: ${report.findings.map((item) => `${item.id} ${item.verdict}`).join(", ") || "no findings"}`,
    );
  }
  return (
    failure === undefined &&
    book.failed() === 0 &&
    recovered &&
    result.failures.length === 0 &&
    isResolved(journal) &&
    !sshLost
  );
};

const main = async (): Promise<number> => {
  if (!disruptive) {
    console.log(
      `remote probes: ${DISRUPT_FLAG} is not 1, so the steps that cut SSH, stop Traefik or run a failing install are skipped.`,
    );
  }
  // An earlier run's journal is acted on first: what it left disrupted is put back before any other check.
  if (!isResolved(journal)) {
    console.log(
      `remote probes: ${rel(JOURNAL_PATH)} holds what an earlier run left; putting it back and removing it first.`,
    );
    if (!(await recoverDisruptions())) {
      printRecovery();
      return 1;
    }
    console.log(`remote probes: ${printable(cleanupText(await cleanup()))}`);
    if (!isResolved(journal)) {
      console.error(
        `remote probes: refusing to start while the journal still holds ${printable(list(leftText()))}.`,
      );
      return 1;
    }
  }
  const registration = await recordedRegistrationRefusal();
  if (registration !== undefined) {
    console.error(`remote probes: Refusing to run against the remote test server: ${registration}`);
    return 1;
  }
  if (!(await portOpen(REMOTE_TRAEFIK_PORT))) {
    console.error(
      `remote probes: nothing listens on ${LOCAL}:${REMOTE_TRAEFIK_PORT}; open the remote tunnel with infra/remote-tunnel.sh start.`,
    );
    return 1;
  }
  const parts =
    asked.length === 0 ? (["main"] as const) : PARTS.filter((part) => asked.includes(part));
  let clean = true;
  for (const part of parts) {
    const finished = await runPart(part);
    clean = finished && clean;
    if (!finished) break;
  }
  writeSafe(RESULTS_PATH, joinResults({ ...readResults(), remote: resultText() }));
  const scan = scanForSecrets(DIR);
  console.log(
    `remote probes: secret scan of ${scan.files} files under probes/fixtures/remote/: ${scan.withSecret === 0 ? "no secret found" : `secrets in ${scan.withSecret} file(s)`}.`,
  );
  if (isResolved(journal)) rmSync(JOURNAL_PATH, { force: true });
  return clean && scan.withSecret === 0 ? 0 : 1;
};

process.exitCode = await main();
