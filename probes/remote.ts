/**
 * Probe a remote server Dokploy deploys to over SSH: what setup, validation,
 * the Docker reads, domains, deletes, one workload of each kind and a backup
 * do on the remote test server, with SSH up and with SSH cut. Writes
 * fixtures under `probes/fixtures/remote/<part>/` and the part of
 * `probes/RESULTS.md` from "Remote server probes".
 *
 * Run with `mise exec -- pnpm probes:remote [part]`, holding the shared live
 * lock, with the remote tunnel open (`infra/remote-tunnel.sh start`). Before
 * any request it reads the remote record that infra/remote-up.sh writes;
 * then it refuses to run unless test/guard.ts accepts DOKPLOY_URL and
 * DOKPLOY_API_KEY, the record belongs to that panel and organization, and the
 * record's address is not the panel's own.
 *
 * It registers the server itself with raw calls, under an SSH key row made
 * from the key at `.alchemy/test-server/remote/dokploy_ed25519`, and
 * removes in `finally` what it created: the workloads and their leftovers on
 * the host, then the server rows, then the key row. Docker, Swarm and
 * Traefik, once installed, stay on the server.
 *
 * The answers are grouped by gate, G1 to G8. The parts:
 *
 * - `main` (the default): G1 to G7, and the shape of the node listing for G8.
 * - `identity`: G8 again, to run after the server was rebooted. It compares
 *   the Swarm node id with the one the last run kept in
 *   `.alchemy/test-server/remote/probe-identity.json`.
 *
 * Steps that cut the panel's SSH with `infra/remote-block.sh`, or that run an
 * install bound to fail, run only with ALCHEMY_PROBE_ALLOW_REMOTE_DISRUPT=1.
 * Without it they are recorded as skipped. SSH is always restored in
 * `finally`, and on Ctrl-C.
 *
 * No fixture or note holds the remote's or the panel's address, a key, a
 * token or command output: addresses become placeholders, and logs are
 * recorded as sizes and the known lines they contain.
 */
import { execFile, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import postgresClient from "postgres";
import { assertTestTarget, readRemoteRecord } from "../test/guard.ts";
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
  CLUSTER_NODE_KEEP,
  DISRUPT_FLAG,
  ERROR_PATHS,
  GATES,
  GateBook,
  type GateId,
  type GateReport,
  INSPECT_KEEP,
  type Owned,
  PANEL_ADDRESS,
  REMOTE_ADDRESS,
  REMOTE_PREFIX as PREFIX,
  SERVER_KEEP,
  SWARM_NODE_KEEP,
  disruptAllowed,
  emptyOwned,
  gateStatus,
  makeRedactor,
  remoteFixtureText,
  remoteTargetRefusal,
  writeRefusal,
} from "./remote-lib.ts";

const PARTS = ["main", "identity"] as const;
type Part = (typeof PARTS)[number];

const ROOT = resolve(PROBES_DIR, "..");
const DIR = join(FIXTURES_DIR, "remote");
const INSTANCE = testInstance();
const REMOTE_DIR = join(ROOT, INSTANCE.serverDir, "remote");
const KEY_PATH = join(REMOTE_DIR, "dokploy_ed25519");
const IDENTITY_PATH = join(REMOTE_DIR, "probe-identity.json");
const BLOCK_SCRIPT = join(ROOT, "infra", "remote-block.sh");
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
/** A user the install script refuses: no root, no passwordless sudo. */
const NOSUDO_USER = "alchemy-test-nosudo";
/** A cron expression for rows that never run on their own: they stay disabled too. */
const NEVER = "0 0 1 1 *";
const FINAL = new Set(["done", "error", "cancelled"]);
/** How long the setup call may stay open: it holds the request for the whole install. */
const SETUP_MS = 1_800_000;
const LONG_MS = 900_000;
/** A read or delete with SSH cut waits for Dokploy's SSH timeouts. */
const CUT_MS = 600_000;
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

const fail = (message: string): never => {
  console.error(`remote probes: ${message}`);
  process.exit(1);
};

// ---------------------------------------------------------------------------
// The guard: the record first, then the panel, then the record against the panel.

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
const panelIp = await client.call("GET", "settings.getIp");
const panelAddress = panelIp.status === 200 ? panelIp.body : undefined;
const refused = remoteTargetRefusal({ remote, target, panelAddress });
if (refused !== undefined) fail(`Refusing to run against the remote test server: ${refused}`);
const redact = makeRedactor({ remote: remote.address, panel: String(panelAddress) });
// The redaction removes both addresses; these stop any write that still holds one.
registerSecret(remote.address);
registerSecret(String(panelAddress));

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
// The guarded client.

const owned = emptyOwned(remote.address);
const called = new Set<string>();
let lastSent = "nothing yet";
/** Set while the panel's SSH rule is out of the remote's firewall. */
let blocked = false;
/** Set when SSH could not be put back: from then on nothing is written. */
let sshLost = false;

const call = async (
  method: Method,
  operation: string,
  input: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<Exchange> => {
  if (method === "POST") {
    if (sshLost) {
      throw new Error(`refusing to send ${operation}: SSH from the panel could not be restored.`);
    }
    const reason = writeRefusal(operation, input, owned);
    if (reason !== undefined) throw new Error(`refusing to send ${operation}: ${reason}.`);
  }
  called.add(operation);
  lastSent = `${method} ${operation} at ${new Date().toISOString()}`;
  return client.call(method, operation, input, { timeoutMs });
};

const ok = (exchange: Exchange): Exchange => {
  if (exchange.status !== 200) {
    const message = field(exchange.body, "message");
    throw new Error(
      `${exchange.operation} answered ${exchange.status}${typeof message === "string" ? `: ${firstLine(message)}` : ""}.`,
    );
  }
  return exchange;
};

/** One call and how long it took; a call that throws (a timeout) answers no exchange. */
interface Timed {
  readonly exchange: Exchange | undefined;
  readonly ms: number;
  readonly error: string | undefined;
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
    return { exchange: undefined, ms: Date.now() - started, error: errorText(error) };
  }
};

// ---------------------------------------------------------------------------
// Text, fixtures and small waits.

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const suffix = (): string => randomBytes(3).toString("hex");
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error);
const firstLine = (text: string): string => {
  const line = text.split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
};
const seconds = (ms: number | undefined): string =>
  ms === undefined ? "never" : `${(ms / 1000).toFixed(1)} s`;
const code = (value: unknown): string => {
  if (value === undefined) return "(absent)";
  const text = typeof value === "string" && value !== "" ? value : JSON.stringify(value);
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
};
const yesNo = (value: boolean): string => (value ? "yes" : "no");
const list = (items: ReadonlyArray<string>): string =>
  items.length === 0 ? "none" : items.join(", ");
const printable = (text: string): string => {
  try {
    return safeText(redact(text), "the console");
  } catch {
    return "(withheld: the text holds a secret)";
  }
};

/** What a call answered, in a few words. */
const answer = (exchange: Exchange): string => {
  const message = field(exchange.body, "message");
  if (exchange.status !== 200 && typeof message === "string") {
    return `${exchange.status} ${code(firstLine(message))}`;
  }
  if (exchange.emptyBody) return `${exchange.status} with an empty body`;
  if (exchange.body === null) return `${exchange.status} with null`;
  if (Array.isArray(exchange.body)) {
    return `${exchange.status} with an array of ${exchange.body.length}`;
  }
  if (typeof exchange.body === "object") {
    const keys = Object.keys(exchange.body as object).length;
    return `${exchange.status} with ${keys === 0 ? "an empty object" : "an object"}`;
  }
  return `${exchange.status} with a ${typeof exchange.body}`;
};
const timedText = (item: Timed): string =>
  item.exchange === undefined
    ? `no answer after ${seconds(item.ms)} (${firstLine(item.error ?? "")})`
    : `${answer(item.exchange)} after ${seconds(item.ms)}`;

/** Whether a read answered 200 with nothing in it: no body, null, [] or {}. */
const emptyAnswer = (item: Timed): boolean => {
  const exchange = item.exchange;
  if (exchange === undefined || exchange.status !== 200) return false;
  const body = exchange.body;
  if (exchange.emptyBody || body === null || body === undefined) return true;
  if (Array.isArray(body)) return body.length === 0;
  return typeof body === "object" && Object.keys(body).length === 0;
};
const failedAnswer = (item: Timed): boolean =>
  item.exchange === undefined || item.exchange.status !== 200;
const listedNames = (item: Timed, key: string): ReadonlyArray<string> =>
  asArray(item.exchange?.body).map((entry) => String(field(entry, key)));

let currentPart: Part = "main";
/** Write a redacted fixture under the current part and name it for the evidence text. */
const fx = (exchange: Exchange, keep: ReadonlyArray<string>, variant?: string): string => {
  const name = fixtureName(exchange.operation, variant);
  writeSafe(join(DIR, currentPart, name), remoteFixtureText(exchange, keep, redact, variant));
  return `\`${currentPart}/${name}\``;
};
const fxTimed = (item: Timed, keep: ReadonlyArray<string>, variant: string): string =>
  item.exchange === undefined ? "no fixture: no answer" : fx(item.exchange, keep, variant);
const withBody = (exchange: Exchange, body: unknown): Exchange => ({ ...exchange, body });
const withRequest = (exchange: Exchange, request: Record<string, unknown>): Exchange => ({
  ...exchange,
  request,
});
const ALL_KEEP = ["$", ...ERROR_PATHS] as const;

const pollUntil = async <T>(input: {
  readonly read: () => Promise<T>;
  readonly done: (value: T) => boolean;
  readonly timeoutMs: number;
  readonly intervalMs?: number;
}): Promise<{ ms: number | undefined; last: T }> => {
  const started = Date.now();
  for (;;) {
    const value = await input.read();
    if (input.done(value)) return { ms: Date.now() - started, last: value };
    if (Date.now() - started > input.timeoutMs) return { ms: undefined, last: value };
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

/** GET / on a local port with a `Host` header; `fetch` cannot set one. Only the status and whoami's `Name:` line are kept. */
const hostGet = (port: number, host: string): Promise<{ status: number; name?: string }> =>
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
          done({ status: response.statusCode ?? 0, ...(name === undefined ? {} : { name }) });
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => done({ status: -1 }));
    req.end();
  });
const routeText = (answerSeen: { status: number; name?: string }): string =>
  answerSeen.status === -1 ? "no answer" : String(answerSeen.status);

// ---------------------------------------------------------------------------
// SSH: cut and restore through infra/remote-block.sh.

const execFileAsync = promisify(execFile);

/** Run infra/remote-block.sh. Its output names both addresses, so none of it is kept. */
const runBlockScript = async (action: "block" | "restore"): Promise<void> => {
  try {
    await execFileAsync(BLOCK_SCRIPT, [action], {
      cwd: ROOT,
      timeout: 900_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    const exit = field(error, "code");
    throw new Error(
      `infra/remote-block.sh ${action} failed (exit ${String(exit)}); run it by hand to see why.`,
    );
  }
};

/** Poll `cluster.getNodes` until it answers a node (`up`) or fails; how long that took. */
const waitSsh = async (serverId: string, up: boolean, timeoutMs: number) => {
  const started = Date.now();
  for (;;) {
    const read = await timed("GET", "cluster.getNodes", { serverId }, 60_000);
    const reachable = read.exchange?.status === 200 && asArray(read.exchange.body).length > 0;
    if (reachable === up) return Date.now() - started;
    if (Date.now() - started > timeoutMs) return undefined;
    await sleep(3_000);
  }
};

/** Put the panel's SSH rule back, three tries, then wait until Dokploy reaches the server. */
const restoreSsh = async (serverId: string | undefined): Promise<number | undefined> => {
  if (!blocked) return undefined;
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
  if (serverId === undefined) {
    blocked = false;
    return undefined;
  }
  const back = await waitSsh(serverId, true, 180_000);
  if (back === undefined) {
    sshLost = true;
    throw new Error("the panel's SSH rule is back, but Dokploy still cannot reach the server.");
  }
  blocked = false;
  return back;
};

/** Cut the panel's SSH, wait until Dokploy sees it, run `work`, and always put SSH back. */
const withSshCut = async <T>(
  serverId: string,
  work: (cutMs: number) => Promise<T>,
): Promise<{ readonly result: T; readonly restoredMs: number | undefined }> => {
  blocked = true;
  let result: T;
  let restoredMs: number | undefined;
  try {
    await runBlockScript("block");
    const cut = await waitSsh(serverId, false, 120_000);
    if (cut === undefined) {
      throw new Error(
        "cluster.getNodes still answered two minutes after the panel's SSH rule was removed.",
      );
    }
    result = await work(cut);
  } finally {
    // A failure to restore replaces any error from `work`: it is the one that matters.
    restoredMs = await restoreSsh(serverId);
  }
  return { result, restoredMs };
};

process.once("SIGINT", () => {
  if (blocked) spawnSync(BLOCK_SCRIPT, ["restore"], { cwd: ROOT, stdio: "ignore" });
  process.exit(130);
});

// ---------------------------------------------------------------------------
// Rows this script creates.

interface Server {
  readonly serverId: string;
  readonly name: string;
  readonly username: string;
}
interface App {
  readonly applicationId: string;
  readonly appName: string;
}
interface Compose {
  readonly composeId: string;
  readonly appName: string;
}
interface Pg {
  readonly postgresId: string;
  readonly appName: string;
  readonly password: string;
}

const servers: Array<Server> = [];
let mainServer: Server | undefined;

const createKeyRow = async (): Promise<string> => {
  const name = `${PREFIX}key-${suffix()}`;
  const created = await call("POST", "sshKey.create", {
    name,
    description: "remote probes",
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicLine,
    organizationId: target.organizationId,
  });
  // The request holds the private key; the fixture records what was sent instead.
  fx(withRequest(created, { name, privateKey: "<the remote's Dokploy key>" }), ERROR_PATHS);
  ok(created);
  const row = asArray(ok(await call("GET", "sshKey.all")).body).find(
    (item) => field(item, "name") === name,
  );
  const sshKeyId = field(row, "sshKeyId");
  if (typeof sshKeyId !== "string") throw new Error("the new SSH key row is not listed.");
  owned.ids.sshKeyId.add(sshKeyId);
  return sshKeyId;
};

/** Register the remote under a name of its own: two names that slug alike share a setup log directory. */
const createServer = async (
  sshKeyId: string,
  username: string,
  role: string,
): Promise<{ server: Server; exchange: Exchange }> => {
  const name = `${PREFIX}${role}-${suffix()}`;
  const exchange = ok(
    await call("POST", "server.create", {
      name,
      description: "remote probes",
      ipAddress: remote.address,
      port: 22,
      username,
      sshKeyId,
      serverType: "deploy",
      enableDockerCleanup: false,
    }),
  );
  const serverId = field(exchange.body, "serverId");
  if (typeof serverId !== "string") throw new Error("server.create answered no serverId.");
  owned.ids.serverId.add(serverId);
  const server = { serverId, name, username };
  servers.push(server);
  return { server, exchange };
};

const removeServer = async (server: Server, timeoutMs = 120_000): Promise<Timed> => {
  const removed = await timed("POST", "server.remove", { serverId: server.serverId }, timeoutMs);
  if (removed.exchange?.status === 200) {
    owned.ids.serverId.delete(server.serverId);
    servers.splice(servers.indexOf(server), 1);
  }
  return removed;
};

/**
 * Run a script on the server, as the server row's SSH user, through a
 * disabled server schedule, then delete the schedule; answers the run's
 * final status. Dokploy runs a server schedule's script over SSH and keeps
 * its output in the schedule's log on the server
 * (packages/server/src/utils/schedules/utils.ts); none of it is read here.
 */
const runOnServer = async (serverId: string, label: string, script: string): Promise<string> => {
  const created = ok(
    await call("POST", "schedule.create", {
      name: `${PREFIX}${label}`,
      description: "remote probes",
      cronExpression: NEVER,
      scheduleType: "server",
      serverId,
      command: "",
      script,
      shellType: "bash",
      enabled: false,
    }),
  );
  const scheduleId = field(created.body, "scheduleId");
  if (typeof scheduleId !== "string") throw new Error("schedule.create answered no scheduleId.");
  owned.ids.scheduleId.add(scheduleId);
  try {
    const ran = await call("POST", "schedule.runManually", { scheduleId }, LONG_MS);
    if (ran.status !== 200) return `not run: ${answer(ran)}`;
    const runs = await pollUntil({
      read: async () =>
        asArray(
          (await call("GET", "deployment.allByType", { id: scheduleId, type: "schedule" })).body,
        ),
      done: (rows) => rows.some((row) => FINAL.has(String(field(row, "status")))),
      timeoutMs: LONG_MS,
    });
    const status = field(runs.last[0], "status");
    return typeof status === "string" ? status : "no row";
  } finally {
    const deleted = await timed("POST", "schedule.delete", { scheduleId });
    if (deleted.exchange?.status === 200) owned.ids.scheduleId.delete(scheduleId);
  }
};

/**
 * Remove from the server every service, container, volume, network,
 * directory and route file whose name starts with this script's prefix, and
 * the user without sudo. Leftovers of a delete with SSH cut, and of a
 * crashed run, go this way.
 */
const HOST_SWEEP = [
  "set -u",
  `p='${PREFIX}'`,
  'docker service ls --format "{{.Name}}" | grep "^$p" | xargs -r docker service rm >/dev/null 2>&1',
  "sleep 10",
  'docker ps -a --format "{{.Names}}" | grep "^$p" | xargs -r docker rm -f >/dev/null 2>&1',
  'docker volume ls --format "{{.Name}}" | grep "^$p" | xargs -r docker volume rm >/dev/null 2>&1',
  'docker network ls --format "{{.Name}}" | grep "^$p" | xargs -r docker network rm >/dev/null 2>&1',
  'rm -rf /etc/dokploy/applications/"$p"* /etc/dokploy/compose/"$p"* /etc/dokploy/logs/"$p"* /etc/dokploy/traefik/dynamic/"$p"*.yml',
  `if id -u ${NOSUDO_USER} >/dev/null 2>&1; then userdel --remove ${NOSUDO_USER} >/dev/null 2>&1; fi`,
  "true",
].join("\n");

/** Add a user that can log in with the Dokploy key and has no sudo. */
const nosudoScript = (): string =>
  [
    "set -eu",
    `u=${NOSUDO_USER}`,
    'id -u "$u" >/dev/null 2>&1 || useradd --create-home --shell /bin/bash "$u"',
    'install -d -m 700 -o "$u" -g "$u" "/home/$u/.ssh"',
    `printf '%s\\n' '${keyPair.publicLine}' > "/home/$u/.ssh/authorized_keys"`,
    'chown "$u:$u" "/home/$u/.ssh/authorized_keys"',
    'chmod 600 "/home/$u/.ssh/authorized_keys"',
  ].join("\n");

const createProject = async (): Promise<string> => {
  const created = ok(
    await call("POST", "project.create", {
      name: `${PREFIX}${currentPart}`,
      description: "remote probes",
    }),
  );
  const projectId = field(created.body, "project", "projectId");
  const environmentId = field(created.body, "environment", "environmentId");
  if (typeof projectId !== "string" || typeof environmentId !== "string") {
    throw new Error("project.create answered no project or environment id.");
  }
  owned.ids.projectId.add(projectId);
  owned.ids.environmentId.add(environmentId);
  return environmentId;
};

const apps: Array<App> = [];
const composes: Array<Compose> = [];
const pgs: Array<Pg> = [];

/** Wait for a deployment row the caller did not know before to be final. */
const waitNewRow = async (
  rows: () => Promise<ReadonlyArray<unknown>>,
  known: ReadonlySet<unknown>,
  timeoutMs = LONG_MS,
): Promise<{ row: unknown; ms: number | undefined }> => {
  const waited = await pollUntil({
    read: rows,
    done: (listed) =>
      listed.some(
        (row) => !known.has(field(row, "deploymentId")) && FINAL.has(String(field(row, "status"))),
      ),
    timeoutMs,
  });
  return {
    row: waited.last.find((row) => !known.has(field(row, "deploymentId"))),
    ms: waited.ms,
  };
};
const appRows = async (applicationId: string) =>
  asArray((await call("GET", "deployment.all", { applicationId })).body);
const composeRows = async (composeId: string) =>
  asArray((await call("GET", "deployment.allByCompose", { composeId })).body);
/** Application and Compose deployment rows hold no server id (createDeployment and createDeploymentCompose in packages/server/src/services/deployment.ts); setup rows do. */
const DEPLOYMENT_KEEP = [
  ...ERROR_PATHS,
  "$[].title",
  "$[].status",
  "$[].createdAt",
  "$[].startedAt",
  "$[].finishedAt",
  "$[].serverId",
] as const;

/** A deployment's log as its size and whether it is empty; the text itself is never kept. */
const readLog = async (deploymentId: unknown): Promise<{ exchange: Exchange; lines: number }> => {
  const exchange = await call("GET", "deployment.readLogs", { deploymentId, tail: 10_000 });
  const text = typeof exchange.body === "string" ? exchange.body : "";
  const lines = text.split("\n").filter((line) => line.trim() !== "").length;
  return { exchange: withBody(exchange, { lines, bytes: text.length }), lines };
};

const whoamiCompose = (): string =>
  ["services:", "  whoami:", `    image: ${WHOAMI}`, "    restart: unless-stopped", ""].join("\n");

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

const createCompose = async (
  environmentId: string,
  serverId: string,
  role: string,
  composeFile: string,
): Promise<Compose> => {
  const created = ok(
    await call("POST", "compose.create", {
      environmentId,
      serverId,
      name: `${PREFIX}${role}`,
      appName: `${PREFIX}${role}`,
      composeType: "docker-compose",
      sourceType: "raw",
      composeFile,
    }),
  );
  const composeId = field(created.body, "composeId");
  const appName = field(created.body, "appName");
  if (typeof composeId !== "string" || typeof appName !== "string") {
    throw new Error("compose.create answered no id or app name.");
  }
  owned.ids.composeId.add(composeId);
  const compose = { composeId, appName };
  composes.push(compose);
  return compose;
};

const deployCompose = async (compose: Compose) => {
  const known = new Set(
    (await composeRows(compose.composeId)).map((row) => field(row, "deploymentId")),
  );
  const started = Date.now();
  ok(
    await call("POST", "compose.deploy", {
      composeId: compose.composeId,
      title: `${PREFIX}deploy`,
    }),
  );
  const waited = await waitNewRow(() => composeRows(compose.composeId), known);
  return { ...waited, ms: waited.ms === undefined ? undefined : Date.now() - started };
};

/** Delete a Compose project and its volumes with SSH up. */
const deleteCompose = async (compose: Compose): Promise<Timed> => {
  const deleted = await timed(
    "POST",
    "compose.delete",
    { composeId: compose.composeId, deleteVolumes: true },
    LONG_MS,
  );
  if (deleted.exchange?.status === 200) {
    owned.ids.composeId.delete(compose.composeId);
    composes.splice(composes.indexOf(compose), 1);
  }
  return deleted;
};

// S3 for the one request that creates the MinIO bucket, as in probes/backups.ts.
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const hmac = (key: string | Buffer, text: string): Buffer =>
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
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), REGION), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const response = await fetch(`http://${host}/${bucket}`, {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": payload,
      "x-amz-date": amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${access}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body: "",
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  return response.status;
};

/** Whether the Postgres on the remote answers a query through the tunnel with this password. */
const pgQuery = async (password: string): Promise<boolean> => {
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
    return rows.length === 1;
  } catch {
    return false;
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
  readonly allContainers: Timed;
  /** `docker.getContainers`, which leaves out names holding `dokploy`. */
  readonly listed: Timed;
  readonly traefik: Timed;
  readonly missing: Timed;
  readonly app?: {
    readonly inspect: Timed;
    readonly tasks: Timed;
    readonly labelled: Timed;
    readonly route: Timed;
  };
}

/** Hosts in a Traefik file's router rules; the file itself is not kept. */
const routedHosts = (body: unknown): ReadonlyArray<string> =>
  typeof body === "string"
    ? [...body.matchAll(/Host\(\x60([^\x60]+)\x60\)/g)].map((m) => m[1] ?? "")
    : [];

const names = (item: Timed, key = "name"): ReadonlyArray<string> => listedNames(item, key);
const namesFixture = (item: Timed, key: string, variant: string): string =>
  item.exchange === undefined
    ? "no fixture: no answer"
    : fx(
        withBody(
          item.exchange,
          item.exchange.body === undefined
            ? undefined
            : {
                count: asArray(item.exchange.body).length,
                names: names(item, key),
              },
        ),
        ["$", ...ERROR_PATHS],
        variant,
      );

/** Every read in question, sent to the server in turn; `variant` names the fixtures. */
const readAll = async (
  serverId: string,
  variant: string,
  timeoutMs: number,
  app?: App,
): Promise<ReadSet> => {
  const read = (operation: string, input: Record<string, unknown>) =>
    timed("GET", operation, { ...input, serverId }, timeoutMs);
  const cluster = await read("cluster.getNodes", {});
  const swarmNodes = await read("swarm.getNodes", {});
  const services = await read("swarm.getNodeApps", {});
  const allContainers = await read("docker.getContainersByAppNameMatch", { appName: "." });
  const listed = await read("docker.getContainers", {});
  const traefik = await read("docker.getConfig", { containerId: "dokploy-traefik" });
  const missing = await read("docker.getConfig", { containerId: `${PREFIX}missing` });
  const appReads =
    app === undefined
      ? undefined
      : {
          inspect: await read("docker.getConfig", { containerId: app.appName }),
          tasks: await read("docker.getServiceContainersByAppName", { appName: app.appName }),
          labelled: await read("docker.getContainersByAppLabel", {
            appName: app.appName,
            type: "swarm",
          }),
          route: await timed(
            "GET",
            "application.readTraefikConfig",
            { applicationId: app.applicationId },
            timeoutMs,
          ),
        };
  fxTimed(cluster, CLUSTER_NODE_KEEP, variant);
  fxTimed(swarmNodes, SWARM_NODE_KEEP, variant);
  namesFixture(services, "Name", variant);
  namesFixture(allContainers, "name", `${variant}-all`);
  namesFixture(listed, "name", variant);
  fxTimed(traefik, INSPECT_KEEP, `${variant}-traefik`);
  fxTimed(missing, INSPECT_KEEP, `${variant}-missing`);
  if (appReads !== undefined) {
    fxTimed(appReads.inspect, INSPECT_KEEP, `${variant}-app`);
    namesFixture(appReads.tasks, "name", variant);
    namesFixture(appReads.labelled, "name", variant);
    if (appReads.route.exchange !== undefined) {
      const body = appReads.route.exchange.body;
      fx(
        withBody(appReads.route.exchange, {
          present: typeof body === "string" && body !== "",
          hosts: routedHosts(body),
        }),
        ["$", ...ERROR_PATHS],
        variant,
      );
    }
  }
  return {
    cluster,
    swarmNodes,
    services,
    allContainers,
    listed,
    traefik,
    missing,
    ...(appReads === undefined ? {} : { app: appReads }),
  };
};

const readsText = (reads: ReadSet, variant: string): string => {
  const parts = [
    `\`cluster.getNodes\` ${timedText(reads.cluster)}`,
    `\`swarm.getNodes\` ${timedText(reads.swarmNodes)}`,
    `\`swarm.getNodeApps\` ${timedText(reads.services)}, names ${list(names(reads.services, "Name").map(code))}`,
    `the full container listing ${timedText(reads.allContainers)}, \`dokploy-traefik\` in it: ${yesNo(names(reads.allContainers).includes("dokploy-traefik"))}`,
    `\`docker.getContainers\` ${timedText(reads.listed)}, \`dokploy-traefik\` in it: ${yesNo(names(reads.listed).includes("dokploy-traefik"))}`,
    `\`docker.getConfig\` of \`dokploy-traefik\` ${timedText(reads.traefik)}, of a name nothing has ${timedText(reads.missing)}`,
  ];
  if (reads.app !== undefined) {
    parts.push(
      `\`docker.getConfig\` of the app name ${timedText(reads.app.inspect)}`,
      `\`docker.getServiceContainersByAppName\` ${timedText(reads.app.tasks)}`,
      `\`docker.getContainersByAppLabel\` ${timedText(reads.app.labelled)}`,
      `\`application.readTraefikConfig\` ${timedText(reads.app.route)}`,
    );
  }
  return `${parts.join("; ")} (fixtures \`${currentPart}/*.${variant}*.json\`)`;
};

/** Every `cluster.getNodes` sent while SSH was cut, for the one finding about all of them. */
const clusterWhileCut: Array<Timed> = [];

// ---------------------------------------------------------------------------
// Setup and validation.

interface Validation {
  readonly read: Timed;
  /** Docker, Swarm, the network, the main directory and Traefik are all there. */
  readonly ready: boolean;
  readonly text: string;
  readonly fixture: string;
}

const validate = async (server: Server, variant: string): Promise<Validation> => {
  const read = await timed("GET", "server.validate", { serverId: server.serverId }, 120_000);
  const fixture = fxTimed(read, ALL_KEEP, variant);
  const body = read.exchange?.status === 200 ? read.exchange.body : undefined;
  const flag = (...path: ReadonlyArray<string>) => field(body, ...path) === true;
  const ready =
    flag("docker", "enabled") &&
    flag("isSwarmInstalled") &&
    flag("isDokployNetworkInstalled") &&
    flag("isMainDirectoryInstalled") &&
    flag("traefik", "enabled");
  const text =
    body === undefined
      ? timedText(read)
      : `Docker ${code(field(body, "docker"))}, Traefik ${code(field(body, "traefik"))}, rclone ${code(field(body, "rclone", "enabled"))}, Swarm ${code(field(body, "isSwarmInstalled"))}, \`dokploy-network\` ${code(field(body, "isDokployNetworkInstalled"))}, \`/etc/dokploy\` ${code(field(body, "isMainDirectoryInstalled"))}, privilege ${code(field(body, "privilegeMode"))}, Docker group ${code(field(body, "dockerGroupMember"))} after ${seconds(read.ms)}`;
  return { read, ready, text, fixture };
};

/** The newest `Setup Server` row of a server. */
const setupRow = (rows: unknown): unknown =>
  asArray(rows)
    .filter((row) => field(row, "title") === "Setup Server")
    .toSorted((left, right) =>
      String(field(right, "createdAt")).localeCompare(String(field(left, "createdAt"))),
    )[0];

interface SetupRun {
  readonly setup: Timed;
  readonly setupFixture: string;
  /** Each status the setup row went through while the call was open. */
  readonly seen: ReadonlyArray<string>;
  readonly rowStatus: unknown;
  readonly rowsFixture: string;
  readonly markers: ReadonlyArray<string>;
  readonly logStatus: unknown;
  readonly logFixture: string;
}

/** Send `server.setup` and read the setup rows every 5 s while it stays open. */
const runSetup = async (server: Server, variant: string): Promise<SetupRun> => {
  const seen: Array<string> = [];
  let settled = false;
  const pending = timed("POST", "server.setup", { serverId: server.serverId }, SETUP_MS).finally(
    () => {
      settled = true;
    },
  );
  while (!settled) {
    await Promise.race([sleep(5_000), pending]);
    const rows = await timed("GET", "deployment.allByServer", { serverId: server.serverId });
    const read = field(setupRow(rows.exchange?.body), "status");
    const status = typeof read === "string" ? read : "no row";
    if (seen.at(-1) !== status) seen.push(status);
  }
  const setup = await pending;
  const rows = await call("GET", "deployment.allByServer", { serverId: server.serverId });
  const log = await call("GET", "server.setupLog", { serverId: server.serverId });
  const text = field(log.body, "log");
  const logText = typeof text === "string" ? text : "";
  const markers = SETUP_MARKERS.filter((marker) => logText.includes(marker));
  return {
    setup,
    setupFixture: fxTimed(setup, ALL_KEEP, variant),
    seen,
    rowStatus: field(setupRow(rows.body), "status"),
    rowsFixture: fx(rows, DEPLOYMENT_KEEP, variant),
    markers,
    logStatus: field(log.body, "status"),
    logFixture: fx(
      withBody(log, { status: field(log.body, "status"), bytes: logText.length, markers }),
      ["$", ...ERROR_PATHS],
      variant,
    ),
  };
};

const setupText = (run: SetupRun): string =>
  `\`server.setup\` ${timedText(run.setup)} (${run.setupFixture}); while it was open the \`Setup Server\` row read ${list(run.seen.map(code))}, and afterwards ${code(run.rowStatus)} (${run.rowsFixture}). \`server.setupLog\` read status ${code(run.logStatus)} and holds ${list(run.markers.map(code))} (${run.logFixture})`;

/** The node from `cluster.getNodes`, with what identifies it and when Traefik last started. */
const identity = async (serverId: string, variant: string) => {
  const nodes = await timed("GET", "cluster.getNodes", { serverId });
  const nodesFixture = fxTimed(nodes, CLUSTER_NODE_KEEP, variant);
  const listedNodes = asArray(nodes.exchange?.body);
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
    traefikStartedAt: field(traefik.exchange?.body, "State", "StartedAt"),
    traefikFixture,
  };
};

interface KeptIdentity {
  readonly hetznerServerId: number;
  readonly nodeId: string;
  readonly traefikStartedAt: string;
  readonly readAt: string;
}

const readKeptIdentity = (): KeptIdentity | undefined => {
  if (!existsSync(IDENTITY_PATH)) return undefined;
  try {
    const kept = JSON.parse(readFileSync(IDENTITY_PATH, "utf8")) as Partial<KeptIdentity>;
    return typeof kept.nodeId === "string" &&
      typeof kept.traefikStartedAt === "string" &&
      kept.hetznerServerId === remote.hetznerServerId
      ? (kept as KeptIdentity)
      : undefined;
  } catch {
    return undefined;
  }
};

const keepIdentity = (nodeId: unknown, traefikStartedAt: unknown): void => {
  if (typeof nodeId !== "string" || typeof traefikStartedAt !== "string") return;
  mkdirSync(REMOTE_DIR, { recursive: true, mode: 0o700 });
  const kept: KeptIdentity = {
    hetznerServerId: remote.hetznerServerId,
    nodeId,
    traefikStartedAt,
    readAt: new Date().toISOString(),
  };
  writeFileSync(IDENTITY_PATH, `${JSON.stringify(kept, null, 2)}\n`, { mode: 0o600 });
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
 * Memory and disk from `docker.getServerHealth`, which runs `free -b` and
 * `df -B1 /` on the server (`buildHealthScript` in
 * packages/server/src/services/server-health.ts:107-118). A failed SSH call
 * answers zeros there, so zero totals count as no reading.
 */
const health = async (serverId: string, variant: string) => {
  const read = await timed("GET", "docker.getServerHealth", { serverId, sinceHours: 1 }, 120_000);
  const body = read.exchange?.status === 200 ? read.exchange.body : undefined;
  const memTotal = field(body, "resources", "memTotalBytes");
  const diskTotal = field(body, "disk", "totalBytes");
  const readable =
    typeof memTotal === "number" && memTotal > 0 && typeof diskTotal === "number" && diskTotal > 0;
  const text = readable
    ? `memory ${mib(field(body, "resources", "memUsedBytes"))} of ${mib(memTotal)}, disk ${mib(field(body, "disk", "usedBytes"))} of ${mib(diskTotal)}, ${code(field(body, "containers", "containerCount"))} containers and ${code(field(body, "containers", "serviceCount"))} services (${fxTimed(read, HEALTH_KEEP, variant)})`
    : `no reading: ${timedText(read)} (${fxTimed(read, HEALTH_KEEP, variant)})`;
  return { readable, text };
};

// ---------------------------------------------------------------------------
// The main part.

const runMain = async (book: GateBook): Promise<void> => {
  const sshKeyId = await createKeyRow();
  const created = await createServer(sshKeyId, "root", "main");
  const server = created.server;
  mainServer = server;
  const serverId = server.serverId;
  const createdFixture = fx(created.exchange, SERVER_KEEP);

  // G1: validation before setup, then setup itself.
  const before = await validate(server, "before-setup");
  book.find(
    "G1",
    "validate-before",
    "Before setup, `server.validate` reaches the server over SSH and reports Docker, Swarm, `dokploy-network`, `/etc/dokploy` and Traefik missing on a freshly built server",
    [before.read.exchange?.status === 200, !before.ready],
    `\`server.create\` answered ${answer(created.exchange)} (${createdFixture}). \`server.validate\`: ${before.text} (${before.fixture})`,
  );
  const first = await runSetup(server, "first");
  book.find(
    "G1",
    "setup",
    "`server.setup` holds the request open for the whole install, answers 200 with no body, and leaves the `Setup Server` row `done` with `Setup Server: ✅` in the log",
    [
      first.setup.exchange?.status === 200,
      first.setup.exchange?.emptyBody === true || first.setup.exchange?.body === null,
      first.rowStatus === "done",
      first.markers.includes("Setup Server: ✅"),
    ],
    setupText(first),
  );
  const after = await validate(server, "after-setup");
  book.find(
    "G1",
    "validate-after",
    "After setup, `server.validate` reports Docker, Swarm, `dokploy-network`, `/etc/dokploy` and Traefik present",
    [after.ready],
    `${after.text} (${after.fixture})`,
  );
  if (!after.ready) {
    throw new Error("setup did not leave the server ready, and every later step needs it.");
  }

  // G7: size after setup, and the setup time.
  const sizeSetup = await health(serverId, "after-setup");
  book.find(
    "G7",
    "after-setup",
    "After setup the server has memory and disk to spare, read through `docker.getServerHealth`",
    [sizeSetup.readable],
    `The first setup took ${seconds(first.setup.ms)}. After it: ${sizeSetup.text}`,
  );

  // G8: the node as Dokploy lists it.
  const node = await identity(serverId, "after-setup");
  keepIdentity(node.nodeId, node.traefikStartedAt);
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
    `${timedText(node.nodes)}: role ${code(node.role)}, state ${code(node.state)}, leader ${code(node.leader)}; the node id${remote.nodeId === undefined ? "" : ` is the one in the remote record: ${yesNo(remote.nodeId === node.nodeId)};`} is kept outside the repository for the \`identity\` part (${node.nodesFixture})`,
  );

  // G2 on an empty Swarm.
  await book.step("G2", "reads on an empty Swarm", async () => {
    const reads = await readAll(serverId, "up-empty", 120_000);
    const traefikListed = names(reads.allContainers).includes("dokploy-traefik");
    book.find(
      "G2",
      "up-empty",
      "With SSH up on an empty Swarm, the service listing is empty, both node listings list the node, and `dokploy-traefik` is in the full container listing but not in `docker.getContainers`",
      [
        emptyAnswer(reads.services),
        asArray(reads.cluster.exchange?.body).length === 1,
        asArray(reads.swarmNodes.exchange?.body).length === 1,
        traefikListed,
        !names(reads.listed).includes("dokploy-traefik"),
      ],
      readsText(reads, "up-empty"),
    );
  });
  if (disruptive) {
    await book.step("G2", "reads on an empty Swarm with SSH cut", async () => {
      const cut = await withSshCut(serverId, async (cutMs) => ({
        cutMs,
        reads: await readAll(serverId, "cut-empty", CUT_MS),
      }));
      const { reads, cutMs } = cut.result;
      clusterWhileCut.push(reads.cluster);
      book.find(
        "G2",
        "cut-empty",
        "With SSH cut on an empty Swarm, the listings answer empty, `docker.getConfig` answers the same for Traefik as for a missing name, and `cluster.getNodes` fails",
        [
          emptyAnswer(reads.services),
          emptyAnswer(reads.allContainers),
          failedAnswer(reads.cluster),
          reads.traefik.exchange?.status === reads.missing.exchange?.status &&
            emptyAnswer(reads.traefik) === emptyAnswer(reads.missing),
        ],
        `Dokploy stopped reaching the server ${seconds(cutMs)} after the panel's SSH rule was removed. ${readsText(reads, "cut-empty")}. It reached the server again ${seconds(cut.restoredMs)} after the rule was back`,
      );
    });
  } else {
    book.skipDisruptive("G2", "reads on an empty Swarm with SSH cut");
  }

  // G5 and G3: one application with a domain, deployed to the server.
  const environmentId = await createProject();
  const app = await createApp(environmentId, serverId);
  const upHost = `${PREFIX}up-${suffix()}.invalid`;
  const upDomain = await call("POST", "domain.create", {
    host: upHost,
    applicationId: app.applicationId,
    port: 80,
    path: "/",
    https: false,
    certificateType: "none",
    domainType: "application",
  });
  const upDomainFixture = fx(upDomain, ["$.host", "$.https", "$.port", ...ERROR_PATHS], "ssh-up");
  ok(upDomain);
  await book.step("G5", "application deploy", async () => {
    const known = new Set(
      (await appRows(app.applicationId)).map((row) => field(row, "deploymentId")),
    );
    const started = Date.now();
    ok(
      await call("POST", "application.deploy", {
        applicationId: app.applicationId,
        title: `${PREFIX}deploy`,
        description: "",
      }),
    );
    const queue = await call("GET", "deployment.queueList");
    const ours = asArray(queue.body).filter(
      (job) => field(job, "data", "applicationId") === app.applicationId,
    );
    const queueFixture = fx(
      withBody(
        queue,
        ours.map((job) => ({
          state: field(job, "state"),
          server: field(job, "data", "server"),
          serverIdIsTheServer: field(job, "data", "serverId") === serverId,
        })),
      ),
      ["$", ...ERROR_PATHS],
      "application",
    );
    const waited = await waitNewRow(() => appRows(app.applicationId), known);
    const rows = await call("GET", "deployment.all", { applicationId: app.applicationId });
    const rowsFixture = fx(rows, DEPLOYMENT_KEEP, "application");
    const log = await readLog(field(waited.row, "deploymentId"));
    const logFixture = fx(log.exchange, ["$", ...ERROR_PATHS], "application");
    book.find(
      "G5",
      "application",
      "An application deploys on the server: its queued job carries the server's id, its row ends `done`, and `deployment.readLogs` answers the log, which it reads from the server over SSH",
      [
        ours.some((job) => field(job, "data", "serverId") === serverId),
        field(waited.row, "status") === "done",
        log.exchange.status === 200 && log.lines > 0,
      ],
      `Right after \`application.deploy\`, \`deployment.queueList\` held ${ours.length} job(s) for it, states ${list(ours.map((job) => code(field(job, "state"))))} (${queueFixture}). The row read ${code(field(waited.row, "status"))} ${seconds(waited.ms === undefined ? undefined : Date.now() - started)} after the request (${rowsFixture}). \`deployment.readLogs\` answered ${answer(log.exchange)} with ${log.lines} non-empty line(s) (${logFixture})`,
    );
  });
  await book.step("G3", "routing with SSH up", async () => {
    const routed = await pollUntil({
      read: () => hostGet(REMOTE_TRAEFIK_PORT, upHost),
      done: (seen) => seen.status === 200,
      timeoutMs: 90_000,
    });
    const route = await timed("GET", "application.readTraefikConfig", {
      applicationId: app.applicationId,
    });
    book.find(
      "G3",
      "ssh-up",
      "A domain created with SSH up is written to the server: `application.readTraefikConfig` holds its host, and a request through the tunnel with that Host header reaches the application",
      [
        routedHosts(route.exchange?.body).includes(upHost),
        routed.last.status === 200,
        routed.last.name !== undefined,
      ],
      `\`domain.create\` answered ${answer(upDomain)} (${upDomainFixture}). \`application.readTraefikConfig\` ${timedText(route)} naming hosts ${list(routedHosts(route.exchange?.body).map(code))}. Through the tunnel the host answered ${routeText(routed.last)} after ${seconds(routed.ms)}${routed.last.name === undefined ? "" : ", from a whoami task"}`,
    );
  });

  // G2 with one service, and G3 with SSH cut.
  await book.step("G2", "reads with one service", async () => {
    const reads = await readAll(serverId, "up-one", 120_000, app);
    book.find(
      "G2",
      "up-one",
      "With SSH up and the application as the only service, the service listing names it, `docker.getConfig` inspects it, and its task container is listed",
      [
        names(reads.services, "Name").includes(app.appName),
        reads.app?.inspect.exchange?.status === 200 && !emptyAnswer(reads.app.inspect),
        names(reads.allContainers).some((name) => name.startsWith(`${app.appName}.`)),
        names(reads.allContainers).includes("dokploy-traefik"),
      ],
      readsText(reads, "up-one"),
    );
  });
  const cutHost = `${PREFIX}cut-${suffix()}.invalid`;
  if (disruptive) {
    await book.step("G2", "reads with one service and SSH cut", async () => {
      const cut = await withSshCut(serverId, async (cutMs) => {
        const reads = await readAll(serverId, "cut-one", CUT_MS, app);
        const domain = await timed(
          "POST",
          "domain.create",
          {
            host: cutHost,
            applicationId: app.applicationId,
            port: 80,
            path: "/",
            https: false,
            certificateType: "none",
            domainType: "application",
          },
          CUT_MS,
        );
        const routeCut = await timed(
          "GET",
          "application.readTraefikConfig",
          { applicationId: app.applicationId },
          CUT_MS,
        );
        return { cutMs, reads, domain, routeCut };
      });
      const { reads, cutMs, domain, routeCut } = cut.result;
      clusterWhileCut.push(reads.cluster);
      book.find(
        "G2",
        "cut-one",
        "With SSH cut and one service, the service listing, the container listing and the inspect of that service answer as if it did not exist, and `cluster.getNodes` fails",
        [
          emptyAnswer(reads.services),
          emptyAnswer(reads.allContainers),
          reads.app !== undefined && emptyAnswer(reads.app.inspect) === emptyAnswer(reads.missing),
          failedAnswer(reads.cluster),
        ],
        `Dokploy stopped reaching the server ${seconds(cutMs)} after the rule was removed. ${readsText(reads, "cut-one")}`,
      );
      const rows = await call("GET", "domain.byApplicationId", {
        applicationId: app.applicationId,
      });
      const rowsFixture = fx(rows, ["$[].host", "$[].https", ...ERROR_PATHS], "after-cut");
      const routeAfter = await timed("GET", "application.readTraefikConfig", {
        applicationId: app.applicationId,
      });
      const routed = await pollUntil({
        read: () => hostGet(REMOTE_TRAEFIK_PORT, cutHost),
        done: (seen) => seen.status === 200,
        timeoutMs: 60_000,
      });
      const rowKept = asArray(rows.body).some((row) => field(row, "host") === cutHost);
      book.find(
        "G3",
        "ssh-cut",
        // Reading and writing the server's route file swallow SSH errors
        // (loadOrCreateConfigRemote and writeTraefikConfigRemote in
        // packages/server/src/utils/traefik/application.ts:124-146,314-327),
        // so the transaction in createDomain (services/domain.ts:21-48) commits.
        "A domain created with SSH cut answers 200 and keeps its row, yet the server's route file never gets the host, and `application.readTraefikConfig` answers null while SSH is cut",
        [
          domain.exchange?.status === 200,
          rowKept,
          !routedHosts(routeAfter.exchange?.body).includes(cutHost),
          routed.last.status !== 200,
          routeCut.exchange?.status === 200 &&
            (routeCut.exchange.body === null || routeCut.exchange.emptyBody),
        ],
        `With SSH cut \`domain.create\` ${timedText(domain)} (${fxTimed(domain, ["$.host", "$.https", ...ERROR_PATHS], "ssh-cut")}) and \`application.readTraefikConfig\` ${timedText(routeCut)}. With SSH back (after ${seconds(cut.restoredMs)}), \`domain.byApplicationId\` lists the host: ${yesNo(rowKept)} (${rowsFixture}); the route file names ${list(routedHosts(routeAfter.exchange?.body).map(code))}; through the tunnel the host answered ${routeText(routed.last)}`,
      );
    });
  } else {
    book.skipDisruptive("G2", "reads with one service and SSH cut");
    book.skipDisruptive("G3", "a domain created with SSH cut");
  }

  // G5: a Compose project and a Postgres database.
  await book.step("G5", "Compose deploy", async () => {
    const compose = await createCompose(environmentId, serverId, "compose", whoamiCompose());
    const deployed = await deployCompose(compose);
    const rows = await call("GET", "deployment.allByCompose", { composeId: compose.composeId });
    const rowsFixture = fx(rows, DEPLOYMENT_KEEP, "compose");
    const log = await readLog(field(deployed.row, "deploymentId"));
    const logFixture = fx(log.exchange, ["$", ...ERROR_PATHS], "compose");
    const containers = await timed("GET", "docker.getContainersByAppNameMatch", {
      serverId,
      appName: compose.appName,
      appType: "docker-compose",
    });
    book.find(
      "G5",
      "compose",
      "A Compose project deploys on the server: its row ends `done`, `deployment.readLogs` answers the log, and its container is listed on the server",
      [
        field(deployed.row, "status") === "done",
        log.exchange.status === 200 && log.lines > 0,
        asArray(containers.exchange?.body).length > 0,
      ],
      `The row read ${code(field(deployed.row, "status"))} ${seconds(deployed.ms)} after the request (${rowsFixture}). \`deployment.readLogs\` answered ${answer(log.exchange)} with ${log.lines} non-empty line(s) (${logFixture}). The project's containers: ${timedText(containers)} (${namesFixture(containers, "name", "compose")})`,
    );
  });
  await book.step("G5", "Postgres deploy, port and password", async () => {
    const pg = await createPg(environmentId, serverId);
    const deployed = await timed("POST", "postgres.deploy", { postgresId: pg.postgresId }, LONG_MS);
    const deployFixture = fxTimed(deployed, ["$.applicationStatus", ...ERROR_PATHS], "postgres");
    const opened = await timed(
      "POST",
      "postgres.saveExternalPort",
      { postgresId: pg.postgresId, externalPort: PG_PORT },
      LONG_MS,
    );
    const first = await pollUntil({
      read: () => pgQuery(pg.password),
      done: Boolean,
      timeoutMs: 180_000,
      intervalMs: 3_000,
    });
    const rotated = makeCanary();
    const changed = await timed(
      "POST",
      "postgres.changePassword",
      { postgresId: pg.postgresId, password: rotated },
      120_000,
    );
    const newWorks = await pgQuery(rotated);
    const oldWorks = await pgQuery(pg.password);
    const one = await call("GET", "postgres.one", { postgresId: pg.postgresId });
    book.find(
      "G5",
      "postgres",
      "A Postgres database deploys on the server, publishes its external port there, and `postgres.changePassword` changes the password inside the running database",
      [
        deployed.exchange?.status === 200,
        opened.exchange?.status === 200,
        first.last,
        changed.exchange?.status === 200,
        newWorks,
        !oldWorks,
      ],
      `\`postgres.deploy\` ${timedText(deployed)} (${deployFixture}), \`applicationStatus\` now ${code(field(one.body, "applicationStatus"))}. \`postgres.saveExternalPort\` with ${PG_PORT} ${timedText(opened)}; a query through the tunnel first succeeded ${seconds(first.ms)} later. \`postgres.changePassword\` ${timedText(changed)} (${fxTimed(changed, ERROR_PATHS, "postgres")}); then the new password worked: ${yesNo(newWorks)}, the old one: ${yesNo(oldWorks)}`,
    );
  });
  const sizeWork = await health(serverId, "after-workloads");
  book.find(
    "G7",
    "after-workloads",
    "With one application, one Compose project and one Postgres running, the server still has memory and disk to spare",
    [sizeWork.readable],
    sizeWork.text,
  );

  // G6: a backup of the remote's Postgres to a MinIO on the same server.
  await book.step("G6", "Postgres backup to MinIO", async () => {
    await backupGate(book, environmentId, serverId);
  });

  // G1: a second setup with Traefik running, then validation with Traefik stopped.
  await book.step("G1", "second setup", async () => {
    const startedBefore = (await identity(serverId, "before-second-setup")).traefikStartedAt;
    let probing = true;
    const seen = { ok: 0, failed: 0 };
    const probe = (async () => {
      while (probing) {
        const routed = await hostGet(REMOTE_TRAEFIK_PORT, upHost);
        if (routed.status === 200) seen.ok++;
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
      "A second setup on a set-up server finds Traefik and leaves it running: the container is not restarted and requests keep being answered",
      [
        second.rowStatus === "done",
        second.markers.includes("Traefik already exists"),
        typeof startedBefore === "string" && startedBefore === startedAfter,
        seen.failed === 0 && seen.ok > 0,
      ],
      `${setupText(second)}. Traefik's \`StartedAt\` was the same before and after: ${yesNo(startedBefore === startedAfter)}. Requests through the tunnel once a second while it ran: ${seen.ok} answered 200, ${seen.failed} did not. Setup took ${seconds(second.setup.ms)}`,
    );
  });
  await book.step("G1", "validate with Traefik stopped", async () => {
    const stopped = await timed("POST", "docker.stopContainer", {
      containerId: "dokploy-traefik",
      serverId,
    });
    const check = await validate(server, "traefik-stopped").finally(async () => {
      const started = await timed("POST", "docker.startContainer", {
        containerId: "dokploy-traefik",
        serverId,
      });
      if (started.exchange?.status !== 200) {
        throw new Error(
          `docker.startContainer for Traefik ${timedText(started)}; start it on the server by hand.`,
        );
      }
    });
    book.find(
      "G1",
      "validate-traefik-stopped",
      "With Traefik's container stopped, `server.validate` still reports Traefik enabled: it reads the container's image, not whether it runs",
      [
        stopped.exchange?.status === 200,
        field(check.read.exchange?.body, "traefik", "enabled") === true,
      ],
      `\`docker.stopContainer\` ${timedText(stopped)}. Then \`server.validate\`: ${check.text} (${check.fixture})`,
    );
  });

  // G2 across both cuts: whether the node read failed every time.
  if (clusterWhileCut.length > 0) {
    book.find(
      "G2",
      "cluster-always-fails",
      "`cluster.getNodes` failed every time it was read with SSH cut",
      [clusterWhileCut.every(failedAnswer)],
      `${clusterWhileCut.length} read(s) with SSH cut: ${clusterWhileCut.map(timedText).join("; ")}. The cut itself was detected by \`cluster.getNodes\` failing, so each window began with a failed read`,
    );
  }

  // G4: deletes with SSH cut. They come last: they may leave things on the host.
  if (disruptive) {
    await book.step("G4", "deletes with SSH cut", async () => {
      await deleteGate(book, sshKeyId, serverId);
    });
  } else {
    book.skipDisruptive("G4", "deletes with SSH cut");
  }

  // G1: an install bound to fail, as a user without sudo.
  if (disruptive) {
    await book.step("G1", "setup as a user without sudo", async () => {
      await failedSetupGate(book, sshKeyId, serverId);
    });
  } else {
    book.skipDisruptive("G1", "setup as a user without sudo");
  }
};

const createApp = async (environmentId: string, serverId: string): Promise<App> => {
  const created = ok(
    await call("POST", "application.create", {
      environmentId,
      serverId,
      name: `${PREFIX}app`,
      appName: `${PREFIX}app`,
      description: "remote probes",
    }),
  );
  const applicationId = field(created.body, "applicationId");
  const appName = field(created.body, "appName");
  if (typeof applicationId !== "string" || typeof appName !== "string") {
    throw new Error("application.create answered no id or app name.");
  }
  owned.ids.applicationId.add(applicationId);
  const app = { applicationId, appName };
  apps.push(app);
  ok(
    await call("POST", "application.saveDockerProvider", {
      applicationId,
      dockerImage: WHOAMI,
      username: "",
      password: "",
      registryUrl: "",
    }),
  );
  return app;
};

const createPg = async (environmentId: string, serverId: string): Promise<Pg> => {
  const password = makeCanary();
  const created = ok(
    await call("POST", "postgres.create", {
      environmentId,
      serverId,
      name: `${PREFIX}pg`,
      appName: `${PREFIX}pg`,
      databaseName: DB_NAME,
      databaseUser: DB_USER,
      databasePassword: password,
      dockerImage: PG_IMAGE,
    }),
  );
  const postgresId = field(created.body, "postgresId");
  const appName = field(created.body, "appName");
  if (typeof postgresId !== "string" || typeof appName !== "string") {
    throw new Error("postgres.create answered no id or app name.");
  }
  owned.ids.postgresId.add(postgresId);
  const pg = { postgresId, appName, password };
  pgs.push(pg);
  return pg;
};

/** Rows of one backup's runs. */
const backupRuns = async (backupId: string) =>
  asArray((await call("GET", "deployment.allByType", { id: backupId, type: "backup" })).body);

/**
 * G6. The dump and the upload run on the database's server
 * (packages/server/src/utils/backups/postgres.ts), so the destination's
 * endpoint is MinIO's port on that server's loopback, where rclone runs.
 * `backup.listBackupFiles` runs rclone on the server it is given
 * (apps/dokploy/server/api/routers/backup.ts:523-560).
 */
const backupGate = async (
  book: GateBook,
  environmentId: string,
  serverId: string,
): Promise<void> => {
  const pg = pgs[0];
  if (pg === undefined) throw new Error("there is no Postgres to back up.");
  const minio = { access: makeCanary(), secret: makeCanary(), alias: `${PREFIX}minio` };
  const store = await createCompose(environmentId, serverId, "minio", minioCompose(minio));
  const bucket = `${PREFIX}bucket`;
  let destinationId: string | undefined;
  let backupId: string | undefined;
  try {
    const deployed = await deployCompose(store);
    if (field(deployed.row, "status") !== "done") {
      throw new Error(`MinIO's deploy ended ${String(field(deployed.row, "status"))}.`);
    }
    const made = await pollUntil({
      read: () => createBucket(minio.access, minio.secret, bucket).catch(() => 0),
      done: (status) => status === 200,
      timeoutMs: 120_000,
      intervalMs: 3_000,
    });
    if (made.ms === undefined)
      throw new Error(`MinIO did not create the bucket: last answer ${made.last}.`);
    const destination = ok(
      await call("POST", "destination.create", {
        name: `${PREFIX}dest`,
        provider: "Minio",
        accessKey: minio.access,
        secretAccessKey: minio.secret,
        bucket,
        region: REGION,
        endpoint: `http://${LOCAL}:${MINIO_PORT}`,
        additionalFlags: [],
      }),
    );
    const madeId = field(destination.body, "destinationId");
    if (typeof madeId !== "string") throw new Error("destination.create answered no id.");
    destinationId = madeId;
    owned.ids.destinationId.add(madeId);
    const prefix = `${PREFIX}pg`;
    ok(
      await call("POST", "backup.create", {
        postgresId: pg.postgresId,
        databaseType: "postgres",
        database: DB_NAME,
        destinationId: madeId,
        prefix,
        schedule: NEVER,
        enabled: false,
        keepLatestCount: 3,
      }),
    );
    const one = ok(await call("GET", "postgres.one", { postgresId: pg.postgresId }));
    const found = field(
      asArray(field(one.body, "backups")).find((item) => field(item, "prefix") === prefix),
      "backupId",
    );
    if (typeof found !== "string") throw new Error("the new backup is not listed on the database.");
    backupId = found;
    owned.ids.backupId.add(found);
    const manual = await timed("POST", "backup.manualBackupPostgres", { backupId: found }, LONG_MS);
    const manualFixture = fxTimed(manual, ["$", ...ERROR_PATHS], "postgres");
    const runs = await pollUntil({
      read: () => backupRuns(found),
      done: (rows) => rows.some((row) => FINAL.has(String(field(row, "status")))),
      timeoutMs: 120_000,
    });
    const run = runs.last[0];
    const runLog = await readLog(field(run, "deploymentId"));
    const search = `${pg.appName}/${prefix}/`;
    const listed = await timed(
      "GET",
      "backup.listBackupFiles",
      { destinationId: madeId, search, serverId },
      120_000,
    );
    const files = asArray(listed.exchange?.body)
      .map((item) => String(field(item, "Path")))
      .filter((path) => path.startsWith(search));
    const listedFixture =
      listed.exchange === undefined
        ? "no fixture: no answer"
        : fx(
            withBody(
              listed.exchange,
              listed.exchange.status === 200
                ? {
                    count: asArray(listed.exchange.body).length,
                    gzipped: files.filter((path) => path.endsWith(".sql.gz")).length,
                  }
                : listed.exchange.body,
            ),
            ["$", ...ERROR_PATHS],
            "with-server",
          );
    const fromPanel = await timed(
      "GET",
      "backup.listBackupFiles",
      { destinationId: madeId, search },
      120_000,
    );
    book.find(
      "G6",
      "postgres-backup",
      "A manual backup of the server's Postgres to a MinIO on the same server succeeds, and `backup.listBackupFiles` with the server's id lists the dump; without it the listing runs on the panel, which cannot reach that endpoint",
      [
        manual.exchange?.status === 200,
        field(run, "status") === "done",
        files.some((path) => path.endsWith(".sql.gz")),
        failedAnswer(fromPanel) || asArray(fromPanel.exchange?.body).length === 0,
      ],
      `\`backup.manualBackupPostgres\` ${timedText(manual)} (${manualFixture}). The run row read ${code(field(run, "status"))} (${fx(withBody(runLog.exchange, runLog.exchange.body), ["$", ...ERROR_PATHS], "backup")}, ${runLog.lines} log line(s)). \`backup.listBackupFiles\` with \`serverId\` ${timedText(listed)}, ${files.length} file(s) under the backup's folder (${listedFixture}); without \`serverId\` ${timedText(fromPanel)} (${fxTimed(fromPanel, ERROR_PATHS, "without-server")})`,
    );
  } finally {
    if (backupId !== undefined) {
      const removed = await timed("POST", "backup.remove", { backupId });
      if (removed.exchange?.status === 200) owned.ids.backupId.delete(backupId);
    }
    if (destinationId !== undefined) {
      const removed = await timed("POST", "destination.remove", { destinationId });
      if (removed.exchange?.status === 200) owned.ids.destinationId.delete(destinationId);
    }
    await deleteCompose(store);
  }
};

/** Whether a row is gone: its `one` read answers 404 (or another failure). */
const gone = async (operation: string, input: Record<string, unknown>): Promise<boolean> =>
  (await call("GET", operation, input)).status !== 200;

/**
 * G4. From source, each delete removes its row first, or runs every host
 * step in its own try block and swallows the error, so none should fail;
 * the open question is how long the SSH timeouts hold each request and what
 * stays on the host (application.ts:353-404, compose.ts:247-279 and
 * postgres.ts:306-336 under apps/dokploy/server/api/routers/;
 * `server.remove` in server.ts:594-634).
 */
const deleteGate = async (book: GateBook, sshKeyId: string, serverId: string): Promise<void> => {
  const app = apps[0];
  const compose = composes[0];
  const pg = pgs[0];
  const spare = (await createServer(sshKeyId, "root", "spare")).server;
  const cut = await withSshCut(serverId, async (cutMs) => {
    const sent: Array<{ readonly label: string; readonly item: Timed }> = [];
    if (app !== undefined) {
      sent.push({
        label: "application.delete",
        item: await timed(
          "POST",
          "application.delete",
          { applicationId: app.applicationId },
          CUT_MS,
        ),
      });
    }
    if (compose !== undefined) {
      sent.push({
        label: "compose.delete",
        item: await timed(
          "POST",
          "compose.delete",
          { composeId: compose.composeId, deleteVolumes: true },
          CUT_MS,
        ),
      });
    }
    if (pg !== undefined) {
      sent.push({
        label: "postgres.remove",
        item: await timed("POST", "postgres.remove", { postgresId: pg.postgresId }, CUT_MS),
      });
    }
    sent.push({
      label: "server.remove",
      item: await timed("POST", "server.remove", { serverId: spare.serverId }, CUT_MS),
    });
    return { cutMs, sent };
  });
  const { sent } = cut.result;
  const rowsGone = {
    app: app === undefined || (await gone("application.one", { applicationId: app.applicationId })),
    compose: compose === undefined || (await gone("compose.one", { composeId: compose.composeId })),
    pg: pg === undefined || (await gone("postgres.one", { postgresId: pg.postgresId })),
    spare: await gone("server.one", { serverId: spare.serverId }),
  };
  // Rows that are gone are no longer this script's to remove; their leftovers on the host are swept.
  if (app !== undefined && rowsGone.app) {
    owned.ids.applicationId.delete(app.applicationId);
    apps.splice(apps.indexOf(app), 1);
  }
  if (compose !== undefined && rowsGone.compose) {
    owned.ids.composeId.delete(compose.composeId);
    composes.splice(composes.indexOf(compose), 1);
  }
  if (pg !== undefined && rowsGone.pg) {
    owned.ids.postgresId.delete(pg.postgresId);
    pgs.splice(pgs.indexOf(pg), 1);
  }
  if (rowsGone.spare) {
    owned.ids.serverId.delete(spare.serverId);
    servers.splice(servers.indexOf(spare), 1);
  }
  const reads = await readAll(serverId, "after-cut-deletes", 120_000);
  const leftServices = names(reads.services, "Name").filter((name) => name.startsWith(PREFIX));
  const leftContainers = names(reads.allContainers).filter((name) => name.startsWith(PREFIX));
  book.find(
    "G4",
    "deletes-ssh-cut",
    "With SSH cut, `application.delete`, `compose.delete`, `postgres.remove` and `server.remove` each answer 200 once Dokploy's SSH attempts time out, remove their rows, and leave the workloads running on the server",
    [
      sent.every(({ item }) => item.exchange?.status === 200),
      rowsGone.app && rowsGone.compose && rowsGone.pg && rowsGone.spare,
      leftServices.length > 0 || leftContainers.length > 0,
    ],
    `${sent.map(({ label, item }) => `\`${label}\` ${timedText(item)} (${fxTimed(item, ERROR_PATHS, "ssh-cut")})`).join("; ")}. Rows gone afterwards: application ${yesNo(rowsGone.app)}, Compose ${yesNo(rowsGone.compose)}, Postgres ${yesNo(rowsGone.pg)}, server ${yesNo(rowsGone.spare)}. With SSH back (after ${seconds(cut.restoredMs)}) the server still runs services ${list(leftServices.map(code))} and containers ${list(leftContainers.map(code))}; the cleanup sweep removes them`,
  );
};

/**
 * G1, a failed install. The install script exits 1 for a user that is not
 * root and has no passwordless sudo (packages/server/src/setup/server-setup.ts:147-157),
 * but `installRequirements` resolves when the SSH stream closes, whatever the
 * exit code (server-setup.ts:314-336), and `serverSetup` then marks the row
 * `done` (server-setup.ts:108-111).
 */
const failedSetupGate = async (
  book: GateBook,
  sshKeyId: string,
  serverId: string,
): Promise<void> => {
  const made = await runOnServer(serverId, "nosudo-user", nosudoScript());
  const { server } = await createServer(sshKeyId, NOSUDO_USER, "nosudo");
  try {
    const run = await runSetup(server, "nosudo");
    const check = await validate(server, "nosudo");
    book.find(
      "G1",
      "setup-without-sudo",
      "Setup as a user without passwordless sudo stops at the sudo check, yet the request answers 200 and the `Setup Server` row ends `done`: the install script's exit code is never read",
      [
        run.setup.exchange?.status === 200,
        run.markers.includes("Non-root user requires passwordless sudo access"),
        run.rowStatus === "done",
      ],
      `The user was added by a server schedule whose run ended ${code(made)}. ${setupText(run)}. \`server.validate\` as that user: ${check.text} (${check.fixture})`,
    );
  } finally {
    await removeServer(server);
  }
};

// ---------------------------------------------------------------------------
// The identity part.

const runIdentity = async (book: GateBook): Promise<void> => {
  const kept = readKeptIdentity();
  if (kept === undefined) {
    book.skip(
      "G8",
      "node id after a reboot",
      `there is no node id kept for this server at ${IDENTITY_PATH}; run the main part first`,
    );
    return;
  }
  const sshKeyId = await createKeyRow();
  const { server } = await createServer(sshKeyId, "root", "identity");
  const now = await identity(server.serverId, "after-reboot");
  const restarted =
    typeof now.traefikStartedAt === "string" && now.traefikStartedAt !== kept.traefikStartedAt;
  book.find(
    "G8",
    "after-reboot",
    "After the server is rebooted, `cluster.getNodes` lists the same node id, read through a new server row",
    [restarted, now.nodeId === kept.nodeId, now.state === "ready"],
    `The node id kept on ${kept.readAt.slice(0, 10)} ${now.nodeId === kept.nodeId ? "is" : "is not"} the one listed now (${now.nodesFixture}), state ${code(now.state)}. Traefik's \`StartedAt\` changed since then: ${yesNo(restarted)}, which is how a reboot shows (${now.traefikFixture}); if it did not change, the server was not rebooted and this does not answer the question`,
  );
};

// ---------------------------------------------------------------------------
// Leftovers and cleanup.

const named = (item: unknown): boolean => String(field(item, "name")).startsWith(PREFIX);

/**
 * Take over the rows an earlier run left: everything named with this
 * script's prefix, and servers only at the remote's address. They are then
 * removed like this run's own. Returns how many were found.
 */
const adoptLeftovers = async (): Promise<number> => {
  let found = 0;
  const adopt = (key: keyof Owned["ids"], id: unknown): boolean => {
    if (typeof id !== "string") return false;
    owned.ids[key].add(id);
    found++;
    return true;
  };
  for (const project of asArray(ok(await call("GET", "project.all")).body).filter(named)) {
    adopt("projectId", field(project, "projectId"));
    for (const environment of asArray(field(project, "environments"))) {
      adopt("environmentId", field(environment, "environmentId"));
      for (const item of asArray(field(environment, "applications"))) {
        const id = field(item, "applicationId");
        if (adopt("applicationId", id)) apps.push({ applicationId: String(id), appName: "" });
      }
      for (const item of asArray(field(environment, "compose"))) {
        const id = field(item, "composeId");
        if (adopt("composeId", id)) composes.push({ composeId: String(id), appName: "" });
      }
      for (const item of asArray(field(environment, "postgres"))) {
        const id = field(item, "postgresId");
        if (adopt("postgresId", id))
          pgs.push({ postgresId: String(id), appName: "", password: "" });
      }
    }
  }
  for (const item of asArray(ok(await call("GET", "destination.all")).body).filter(named)) {
    adopt("destinationId", field(item, "destinationId"));
  }
  for (const item of asArray(ok(await call("GET", "server.all")).body).filter(named)) {
    if (field(item, "ipAddress") !== remote.address) continue;
    const id = field(item, "serverId");
    if (adopt("serverId", id)) {
      servers.push({
        serverId: String(id),
        name: String(field(item, "name")),
        username: String(field(item, "username")),
      });
    }
  }
  for (const item of asArray(ok(await call("GET", "sshKey.all")).body).filter(named)) {
    adopt("sshKeyId", field(item, "sshKeyId"));
  }
  return found;
};

/** Remove everything this run owns: workloads, then the host's leftovers, then server rows, then the key row. */
const cleanup = async (): Promise<string> => {
  const steps: Array<string> = [];
  if (blocked) {
    try {
      await restoreSsh(mainServer?.serverId ?? servers[0]?.serverId);
      steps.push("put the panel's SSH rule back");
    } catch (error) {
      steps.push(`could not put SSH back: ${errorText(error)}`);
    }
  }
  if (sshLost) {
    return `${steps.join("; ")}. Nothing was removed: run \`infra/remote-block.sh restore\`, then this part again, which removes what this run left.`;
  }
  const failed: Array<string> = [];
  const remove = async (
    label: string,
    operation: string,
    input: Record<string, unknown>,
    timeoutMs = LONG_MS,
  ): Promise<boolean> => {
    const removed = await timed("POST", operation, input, timeoutMs);
    if (removed.exchange?.status === 200) return true;
    failed.push(`${label}: ${timedText(removed)}`);
    return false;
  };
  let count = 0;
  // Each loop removes from what it walks, so it walks a copy.
  for (const backupId of Array.from(owned.ids.backupId)) {
    if (await remove("a backup", "backup.remove", { backupId })) {
      owned.ids.backupId.delete(backupId);
      count++;
    }
  }
  for (const destinationId of Array.from(owned.ids.destinationId)) {
    if (await remove("a destination", "destination.remove", { destinationId })) {
      owned.ids.destinationId.delete(destinationId);
      count++;
    }
  }
  for (const pg of Array.from(pgs)) {
    if (await remove("a database", "postgres.remove", { postgresId: pg.postgresId })) {
      owned.ids.postgresId.delete(pg.postgresId);
      pgs.splice(pgs.indexOf(pg), 1);
      count++;
    }
  }
  for (const compose of Array.from(composes)) {
    const deleted = await deleteCompose(compose);
    if (deleted.exchange?.status === 200) count++;
    else failed.push(`a Compose project: ${timedText(deleted)}`);
  }
  for (const app of Array.from(apps)) {
    if (
      await remove("an application", "application.delete", { applicationId: app.applicationId })
    ) {
      owned.ids.applicationId.delete(app.applicationId);
      apps.splice(apps.indexOf(app), 1);
      count++;
    }
  }
  for (const projectId of Array.from(owned.ids.projectId)) {
    if (await remove("a project", "project.remove", { projectId })) {
      owned.ids.projectId.delete(projectId);
      count++;
    }
  }
  steps.push(`removed ${count} workload row(s)`);
  const sweeper = servers.find((server) => server.username === "root");
  if (sweeper !== undefined) {
    try {
      steps.push(
        `swept the server's prefixed services, containers, volumes, networks, files and user (the run ended ${code(await runOnServer(sweeper.serverId, "sweep", HOST_SWEEP))})`,
      );
    } catch (error) {
      failed.push(`the host sweep: ${errorText(error)}`);
    }
  }
  for (const server of Array.from(servers)) {
    const removed = await removeServer(server);
    if (removed.exchange?.status !== 200) failed.push(`a server row: ${timedText(removed)}`);
  }
  for (const sshKeyId of Array.from(owned.ids.sshKeyId)) {
    if (await remove("the SSH key row", "sshKey.remove", { sshKeyId }, 60_000))
      owned.ids.sshKeyId.delete(sshKeyId);
  }
  const left = [
    ...asArray((await call("GET", "project.all")).body).filter(named),
    ...asArray((await call("GET", "server.all")).body).filter(named),
    ...asArray((await call("GET", "sshKey.all")).body).filter(named),
    ...asArray((await call("GET", "destination.all")).body).filter(named),
  ].length;
  steps.push(`then ${left} prefixed project, server, key or destination row(s) remained`);
  if (failed.length > 0) steps.push(`failures: ${failed.join("; ")}`);
  return `${steps.join("; ")}.`;
};

// ---------------------------------------------------------------------------
// Results.

interface Notes {
  readonly part: Part;
  readonly date: string;
  readonly version: string;
  readonly disruptive: boolean;
  readonly gates: ReadonlyArray<GateReport>;
  readonly operations: ReadonlyArray<string>;
  readonly cleanup: string;
  readonly failure?: string;
}

const notesPath = (part: Part): string => join(DIR, part, "notes.json");
const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

const resultText = (): string => {
  const notes: Array<Notes> = [];
  for (const part of PARTS) {
    const path = notesPath(part);
    if (existsSync(path)) notes.push(JSON.parse(readFileSync(path, "utf8")) as Notes);
  }
  const runs = notes
    .map(
      (item) =>
        `\`${item.part}\` on ${item.date}${item.disruptive ? ` with ${DISRUPT_FLAG}=1` : ""}`,
    )
    .join(", ");
  const lines = [
    REMOTE_HEADING,
    "",
    `Written by \`probes/remote.ts\` (\`mise exec -- pnpm probes:remote [part]\`) against Dokploy ${notes[0]?.version ?? target.dokployVersion}, self-hosted, with the remote test server registered as a deploy server. Parts run: ${runs === "" ? "none" : runs}. Names start with \`${PREFIX}\`, hosts end in \`.invalid\`, and fixtures, under \`probes/fixtures/remote/<part>/\`, hold \`${REMOTE_ADDRESS}\` and \`${PANEL_ADDRESS}\` in place of the two addresses. SSH was cut by removing the panel's rule from the server's firewall.`,
  ];
  for (const gate of Object.keys(GATES) as ReadonlyArray<GateId>) {
    const reports = notes.map((item) => ({
      part: item.part,
      report: item.gates.find((g) => g.gate === gate),
    }));
    const findings = reports.flatMap(({ part, report }) =>
      (report?.findings ?? []).map((f) => ({ part, ...f })),
    );
    const skips = reports.flatMap(({ part, report }) =>
      (report?.skips ?? []).map((s) => ({ part, ...s })),
    );
    const failures = reports.flatMap(({ part, report }) =>
      (report?.failures ?? []).map((f) => ({ part, ...f })),
    );
    const status =
      notes.length === 0 ? "not run" : gateStatus(findings.length, skips.length, failures.length);
    lines.push("", `### ${gate}. ${GATES[gate]}: ${status}`, "");
    if (findings.length > 0) {
      lines.push("| # | Claim | Verdict | Evidence |", "|---|---|---|---|");
      for (const item of findings) {
        lines.push(
          `| ${item.part}/${item.id} | ${cell(item.claim)} | ${item.verdict} | ${cell(item.evidence)} |`,
        );
      }
    }
    for (const item of skips)
      lines.push(`- Skipped (${item.part}): ${item.step}, because ${item.reason}.`);
    for (const item of failures) lines.push(`- Failed (${item.part}): ${item.step}: ${item.error}`);
    if (findings.length === 0 && skips.length === 0 && failures.length === 0)
      lines.push("Not answered yet.");
  }
  lines.push("", "### Cleanup", "");
  for (const item of notes)
    lines.push(
      `- \`${item.part}\`: ${item.cleanup}${item.failure === undefined ? "" : ` The part stopped early: ${item.failure}`}`,
    );
  if (notes.length === 0) lines.push("No part has run.");
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Running a part.

const runPart = async (part: Part): Promise<boolean> => {
  currentPart = part;
  rmSync(join(DIR, part), { recursive: true, force: true });
  const book = new GateBook(redact);
  let failure: unknown;
  let cleanupText = "";
  try {
    const leftovers = await adoptLeftovers();
    if (leftovers > 0) {
      console.log(
        `remote probes: ${part}: removing ${leftovers} row(s) an earlier run left: ${printable(await cleanup())}`,
      );
    }
    if (part === "main") await runMain(book);
    else await runIdentity(book);
  } catch (error) {
    failure = error;
  } finally {
    try {
      cleanupText = await cleanup();
    } catch (error) {
      cleanupText = `The cleanup failed: ${errorText(error)}`;
      failure ??= error;
    }
  }
  console.log(`remote probes: ${part}: ${printable(cleanupText)}`);
  if (failure !== undefined) {
    console.error(`remote probes: ${part} stopped: ${printable(errorText(failure))}`);
    console.error(`remote probes: the last request sent was ${lastSent}`);
  }
  const notes: Notes = {
    part,
    date: new Date().toISOString().slice(0, 10),
    version: target.dokployVersion,
    disruptive,
    gates: book.report(),
    operations: [...called].toSorted(),
    cleanup: redact(cleanupText),
    ...(failure === undefined ? {} : { failure: redact(errorText(failure)) }),
  };
  writeSafe(notesPath(part), `${JSON.stringify(notes, null, 2)}\n`);
  for (const report of notes.gates) {
    console.log(
      `remote probes: ${report.gate} ${report.status}: ${report.findings.map((item) => `${item.id} ${item.verdict}`).join(", ") || "no findings"}`,
    );
  }
  return failure === undefined && !sshLost;
};

const main = async (): Promise<number> => {
  if (!disruptive) {
    console.log(
      `remote probes: ${DISRUPT_FLAG} is not 1, so the steps that cut SSH or run a failing install are skipped.`,
    );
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
  return clean && scan.withSecret === 0 ? 0 : 1;
};

process.exitCode = await main();
