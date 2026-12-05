/**
 * The pure parts of probes/remote.ts: the checks that bind the remote record
 * to the machine the probe writes to, the redaction and error summaries every
 * fixture, note and log line goes through, the write guard and the gate
 * bookkeeping. Nothing here sends a request.
 */
import { createHash } from "node:crypto";
import { isIPv6 } from "node:net";
import { type Exchange, fieldTypes, pick } from "./lib.ts";

/** Every name the remote probes create starts with this. */
export const REMOTE_PREFIX = "alchemy-test-rprobe-";

/** The steps that cut SSH, stop Traefik or run a failing install run only when this is `1`. */
export const DISRUPT_FLAG = "ALCHEMY_PROBE_ALLOW_REMOTE_DISRUPT";

export const disruptAllowed = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env[DISRUPT_FLAG] === "1";

// ---------------------------------------------------------------------------
// Addresses.

const octets = (address: string): ReadonlyArray<number> => address.split(".").map(Number);

const isIpv4 = (address: string): boolean =>
  /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) &&
  octets(address).every((part) => Number.isInteger(part) && part <= 255);

const asNumber = (address: string): number =>
  octets(address).reduce((total, part) => total * 256 + part, 0);

/**
 * Ranges that are not one public machine: this network, private, shared
 * (CGNAT), loopback, link-local, protocol assignments, documentation, relay,
 * benchmarking, multicast and reserved.
 */
const NOT_PUBLIC: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

const inRange = (address: string, [base, bits]: readonly [string, number]): boolean =>
  Math.floor(asNumber(address) / 2 ** (32 - bits)) ===
  Math.floor(asNumber(base) / 2 ** (32 - bits));

/** Whether `address` is a dotted IPv4 address outside every private, shared, loopback, link-local, documentation and reserved range. */
export const isPublicIpv4 = (address: string): boolean =>
  isIpv4(address) && !NOT_PUBLIC.some((range) => inRange(address, range));

/** Addresses text may keep: loopback, unspecified and 192.0.2.0/24, kept for documentation. */
const isHarmlessIpv4 = (address: string): boolean => {
  const [a, b, c] = octets(address);
  return a === 127 || address === "0.0.0.0" || (a === 192 && b === 0 && c === 2);
};

// ---------------------------------------------------------------------------
// The remote record against the panel and the machine.

export interface RemoteTargetInput {
  readonly remote: {
    readonly origin: string;
    readonly organizationId: string;
    readonly address: string;
    readonly sshHostKeyFingerprint: string;
  };
  readonly target: { readonly origin: string; readonly organizationId: string };
  /** What `settings.getIp` answered: the address the panel has stored for itself. */
  readonly panelAddress: unknown;
  /** The panel host's address as the infra scripts recorded it, or undefined when unreadable. */
  readonly panelHost: string | undefined;
  /** SHA-256 fingerprints of the host keys the remote's address offers now. */
  readonly scannedFingerprints: ReadonlyArray<string>;
}

/**
 * Why the probes must not use this remote record, or undefined when they may.
 * The record must belong to the checked panel and organization, its address
 * must be a public IPv4 address that is neither the panel's stored address
 * nor the panel host's recorded one, and the machine at that address must
 * offer the host key the record pinned.
 */
export const remoteTargetRefusal = (input: RemoteTargetInput): string | undefined => {
  const { remote, target, panelAddress, panelHost } = input;
  if (remote.origin !== target.origin) return "the remote record belongs to another panel.";
  if (remote.organizationId !== target.organizationId) {
    return "the remote record belongs to another organization.";
  }
  if (!isPublicIpv4(remote.address)) {
    return "the remote record's address is not a public IPv4 address.";
  }
  if (typeof panelAddress !== "string" || panelAddress === "") {
    return "the panel does not report its own address, so it cannot be told apart.";
  }
  if (panelAddress === remote.address) return "the remote record's address is the panel's own.";
  if (panelHost === undefined || !isIpv4(panelHost)) {
    return "the panel host's recorded address cannot be read, so it cannot be told apart.";
  }
  if (panelHost === remote.address) {
    return "the remote record's address is the panel host's recorded address.";
  }
  if (input.scannedFingerprints.length === 0) return "the remote's host key could not be read.";
  if (!input.scannedFingerprints.includes(remote.sshHostKeyFingerprint)) {
    return "the machine at the remote record's address offers another host key than the one recorded.";
  }
  return undefined;
};

/** A read as the checks below need it: its status, undefined for no answer, and its body. */
export interface Read {
  readonly status: number | undefined;
  readonly body: unknown;
}

const fieldOf = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

/**
 * Why a remote record that names a Dokploy server and Swarm node must not be
 * used, or undefined. `server.one` must answer the row in the recorded
 * organization at the recorded address, and `cluster.getNodes` for it must
 * list the recorded node. A record with neither id passes.
 */
export const registrationRefusal = (input: {
  readonly remote: {
    readonly organizationId: string;
    readonly address: string;
    readonly serverId?: string;
    readonly nodeId?: string;
  };
  readonly server: Read | undefined;
  readonly nodes: Read | undefined;
}): string | undefined => {
  const { remote, server, nodes } = input;
  if (remote.serverId === undefined && remote.nodeId === undefined) return undefined;
  if (remote.serverId === undefined || remote.nodeId === undefined) {
    return "the remote record names only one of a Dokploy server and a Swarm node.";
  }
  if (server?.status !== 200) return "the recorded Dokploy server cannot be read.";
  if (fieldOf(server.body, "organizationId") !== remote.organizationId) {
    return "Dokploy reports the recorded server in another organization.";
  }
  if (fieldOf(server.body, "ipAddress") !== remote.address) {
    return "Dokploy reports the recorded server at another address.";
  }
  if (nodes?.status !== 200 || !Array.isArray(nodes.body)) {
    return "the recorded server's Swarm nodes cannot be read.";
  }
  if (!nodes.body.some((node) => fieldOf(node, "ID") === remote.nodeId)) {
    return "the recorded server's Swarm does not list the recorded node.";
  }
  return undefined;
};

/**
 * Why a server row must not be used for setup or a sweep, or undefined. The
 * live row must still be this run's registration of the remote: the same
 * organization, address, user and key row, and the remote must still offer
 * the recorded host key.
 */
export const rowIdentityRefusal = (input: {
  readonly row: Read;
  readonly expected: {
    readonly organizationId: string;
    readonly address: string;
    readonly username: string;
    readonly sshKeyId: string;
    readonly fingerprint: string;
  };
  readonly scannedFingerprints: ReadonlyArray<string>;
}): string | undefined => {
  const { row, expected } = input;
  if (row.status !== 200) return "the server row cannot be read.";
  if (fieldOf(row.body, "organizationId") !== expected.organizationId) {
    return "the server row is in another organization.";
  }
  if (fieldOf(row.body, "ipAddress") !== expected.address) {
    return "the server row names another address.";
  }
  if (fieldOf(row.body, "username") !== expected.username) {
    return "the server row names another user.";
  }
  if (fieldOf(row.body, "sshKeyId") !== expected.sshKeyId) {
    return "the server row uses another SSH key row.";
  }
  if (!input.scannedFingerprints.includes(expected.fingerprint)) {
    return "the remote no longer offers the recorded host key.";
  }
  return undefined;
};

/**
 * The SHA-256 fingerprints, as `ssh-keygen -l -E sha256` prints them, of
 * every key in `ssh-keyscan` output. Comment and malformed lines are skipped.
 */
export const keyscanFingerprints = (output: string): ReadonlyArray<string> =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .flatMap((line) => {
      const data = line.split(/\s+/)[2];
      if (data === undefined || !/^AAAA[0-9A-Za-z+/]+=*$/.test(data)) return [];
      const digest = createHash("sha256").update(Buffer.from(data, "base64")).digest("base64");
      return [`SHA256:${digest.replace(/=+$/, "")}`];
    });

/** The firewall state `infra/remote-block.sh` printed last: `open`, `blocked` or `unknown`. */
export const blockStateOf = (output: string): "open" | "blocked" | "unknown" => {
  const match = /\bis (open|blocked)\.$/.exec(output.trimEnd());
  return match?.[1] === "open" || match?.[1] === "blocked" ? match[1] : "unknown";
};

// ---------------------------------------------------------------------------
// Redaction.

export const REMOTE_ADDRESS = "<remote-address>";
export const PANEL_ADDRESS = "<panel-address>";
export const OTHER_IPV4 = "<ipv4>";
export const OTHER_IPV6 = "<ipv6>";
export const PUBLIC_KEY = "<ssh-public-key>";
export const PRIVATE_KEY = "<ssh-private-key>";
export const FINGERPRINT = "<ssh-fingerprint>";
export const TOKEN = "<token>";

const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
// A run of hex digits and colons that does not start inside a word.
const IPV6_CANDIDATE = /(?<![0-9A-Za-z])[0-9A-Fa-f]*:[0-9A-Fa-f:]*/g;
// A key type, then white space as it is or as JSON writes it, then the key.
const OPENSSH_KEY =
  /(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+)(?:\s|\\[nt])+AAAA[0-9A-Za-z+/]+=*/g;
// The base64 of an OpenSSH public key without its type, as `AAAAC3NzaC1lZDI1NTE5...`.
const BARE_KEY = /AAAA[A-E][0-9A-Za-z+/]{12,}=*/g;
// A private key, also one cut off before its end line.
const PEM_PRIVATE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
// SHA-256 fingerprints, also cut short, and MD5 ones as sixteen hex pairs.
const SHA256_FINGERPRINT = /SHA256:[0-9A-Za-z+/]{8,}=?/g;
const MD5_FINGERPRINT = /(?:MD5:)?(?:[0-9a-f]{2}:){15}[0-9a-f]{2}/gi;

/**
 * A function that removes from text everything a fixture, a note or a log
 * line must not hold: the remote's and the panel's addresses (as
 * placeholders that still tell them apart), every other IPv4 or IPv6 address
 * except loopback, unspecified and documentation ones, SSH public and
 * private keys, even cut short, and SSH key fingerprints. It works on JSON
 * text too, and keeps it JSON.
 */
export const makeRedactor =
  (addresses: { readonly remote: string; readonly panel: ReadonlyArray<string> }) =>
  (text: string): string =>
    text
      .replace(PEM_PRIVATE, PRIVATE_KEY)
      .replace(OPENSSH_KEY, PUBLIC_KEY)
      // Before bare keys: a fingerprint's base64 may itself start like one.
      .replace(SHA256_FINGERPRINT, FINGERPRINT)
      .replace(MD5_FINGERPRINT, FINGERPRINT)
      .replace(BARE_KEY, PUBLIC_KEY)
      .replace(IPV4, (match) => {
        if (match === addresses.remote) return REMOTE_ADDRESS;
        if (addresses.panel.includes(match)) return PANEL_ADDRESS;
        return isIpv4(match) && !isHarmlessIpv4(match) ? OTHER_IPV4 : match;
      })
      .replace(IPV6_CANDIDATE, (match) =>
        (match.match(/:/g) ?? []).length >= 2 && isIPv6(match) && match !== "::" && match !== "::1"
          ? OTHER_IPV6
          : match,
      );

// A run that could be a token, a password or encoded key material.
const TOKEN_LIKE = /[A-Za-z0-9+/_=.~-]{20,}/g;

/** Replace every run of twenty or more token characters. */
export const scrubTokens = (text: string): string => text.replace(TOKEN_LIKE, TOKEN);

// ---------------------------------------------------------------------------
// Errors. A message from Dokploy or a library can quote command output, so
// none is kept whole: only a status, a category, a code of the expected form,
// the message's length and, for a message that starts with a known prefix, a
// short scrubbed prefix.

/** Message prefixes whose start may be kept; `tail: false` keeps only the prefix itself. */
export const KNOWN_ERROR_PREFIXES: ReadonlyArray<{
  readonly text: string;
  readonly tail: boolean;
}> = [
  { text: "SSH connection error", tail: true },
  { text: "Authentication failed", tail: false },
  { text: "You need to use a server", tail: true },
  { text: "Timed out while waiting for handshake", tail: false },
  { text: "connect ETIMEDOUT", tail: false },
  { text: "connect ECONNREFUSED", tail: false },
  { text: "connect EHOSTUNREACH", tail: false },
  { text: "connect ENETUNREACH", tail: false },
  { text: "read ECONNRESET", tail: false },
  { text: "All configured authentication methods failed", tail: false },
  { text: "Remote command failed with exit code", tail: true },
  { text: "Remote command execution failed", tail: false },
  { text: "Failed to parse output", tail: false },
  { text: "Server has active services", tail: true },
  { text: "No SSH key available for this server", tail: false },
  { text: "Application not found", tail: false },
  { text: "Compose not found", tail: false },
  { text: "Postgres not found", tail: false },
  { text: "Server not found", tail: false },
  { text: "Project not found", tail: false },
  { text: "Destination not found", tail: false },
  { text: "SSH Key not found", tail: false },
  { text: "Backup not found", tail: false },
  { text: "Schedule not found", tail: false },
];

/** Messages that name a failed SSH connection, as ssh2 and Dokploy word them. */
const SSH_ERROR =
  /SSH connection error|Timed out while waiting for handshake|connect E(?:TIMEDOUT|CONNREFUSED|HOSTUNREACH|NETUNREACH)|read ECONNRESET|All configured authentication methods failed|Connection lost before handshake/;

export type ErrorCategory =
  | "no answer"
  | "not found"
  | "ssh"
  | "unauthorized"
  | "bad request"
  | "conflict"
  | "server error"
  | "other";

export interface SafeError {
  readonly category: ErrorCategory;
  readonly status?: number;
  readonly code?: string;
  /** The redacted, scrubbed start of a message with a known prefix, at most 80 characters. */
  readonly prefix?: string;
  readonly length?: number;
}

const MAX_PREFIX = 80;

/** The start of a message that may be kept, or undefined. It is redacted before it is cut. */
export const knownPrefix = (
  message: string,
  redact: (text: string) => string,
): string | undefined => {
  const known = KNOWN_ERROR_PREFIXES.find((item) => message.startsWith(item.text));
  if (known === undefined) return undefined;
  if (!known.tail) return known.text;
  const line = redact(message).split("\n")[0] ?? "";
  return scrubTokens(line).slice(0, MAX_PREFIX);
};

const CODE = /^[A-Z_]{1,40}$/;

const categoryOf = (
  status: number | undefined,
  code: string | undefined,
  text: string | undefined,
): ErrorCategory => {
  if (text !== undefined && SSH_ERROR.test(text)) return "ssh";
  if (status === undefined) return "no answer";
  if (status === 404 || code === "NOT_FOUND") return "not found";
  if (status === 401 || status === 403 || code === "UNAUTHORIZED" || code === "FORBIDDEN") {
    return "unauthorized";
  }
  if (status === 409 || code === "CONFLICT") return "conflict";
  if (status === 400 || code === "BAD_REQUEST") return "bad request";
  return status >= 500 ? "server error" : "other";
};

/**
 * What may be kept of a failed call: its status (undefined for no answer), a
 * category, a tRPC code of the expected form, the message's length and, when
 * the message starts with a known prefix, a short scrubbed prefix.
 */
export const safeError = (
  input: {
    readonly status: number | undefined;
    readonly body?: unknown;
    readonly message?: unknown;
  },
  redact: (text: string) => string,
): SafeError => {
  const message = input.message ?? fieldOf(input.body, "message");
  const text = typeof message === "string" ? message : undefined;
  const rawCode = fieldOf(input.body, "data", "code") ?? fieldOf(input.body, "code");
  const code = typeof rawCode === "string" && CODE.test(rawCode) ? rawCode : undefined;
  const prefix = text === undefined ? undefined : knownPrefix(text, redact);
  return {
    category: categoryOf(input.status, code, text),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(code === undefined ? {} : { code }),
    ...(prefix === undefined ? {} : { prefix }),
    ...(text === undefined ? {} : { length: text.length }),
  };
};

/** A {@link SafeError} in a few words. */
export const safeErrorText = (error: SafeError): string =>
  [
    error.status === undefined ? "no answer" : String(error.status),
    error.category,
    ...(error.code === undefined ? [] : [error.code]),
    ...(error.prefix === undefined ? [] : [`"${error.prefix}"`]),
  ].join(", ");

const probeErrors = new WeakSet<Error>();

/**
 * An error whose message this script wrote from safe parts, so it may be kept
 * whole in notes and results. Every other error is kept as a {@link SafeError}.
 */
export const probeError = (message: string): Error => {
  const error = new Error(message);
  probeErrors.add(error);
  return error;
};

/** The text of a thrown error that may be kept: a {@link probeError}'s message, otherwise its safe summary. */
export const keptErrorText = (error: unknown, redact: (text: string) => string): string => {
  if (error instanceof Error && probeErrors.has(error)) return redact(error.message);
  const message = error instanceof Error ? error.message : undefined;
  return safeErrorText(safeError({ status: undefined, message }, redact));
};

// ---------------------------------------------------------------------------
// Fixtures.

/**
 * The fixture text for one exchange, redacted: the request and status, the
 * kept paths of the body, every other path by JSON type only and, for a
 * failed call, the {@link SafeError} in place of its message. The shape is
 * the one `writeFixture` in probes/lib.ts writes, plus `error`. A message
 * path or the whole body is never kept, even when asked for.
 */
export const remoteFixtureText = (
  exchange: Exchange,
  keep: ReadonlyArray<string>,
  redact: (text: string) => string,
  variant?: string,
): string => {
  const kept = keep.filter((path) => path !== "$" && !path.endsWith(".message"));
  const fixture = {
    operation: exchange.operation,
    ...(variant !== undefined ? { variant } : {}),
    method: exchange.method,
    path: exchange.path,
    request: exchange.request,
    status: exchange.status,
    contentType: exchange.contentType,
    emptyBody: exchange.emptyBody,
    bodyBytes: exchange.bodyBytes,
    kept,
    sample: exchange.body === undefined ? null : (pick(exchange.body, kept) ?? null),
    ...(exchange.status === 200
      ? {}
      : { error: safeError({ status: exchange.status, body: exchange.body }, redact) }),
    fields: fieldTypes(exchange.body),
  };
  return redact(`${JSON.stringify(fixture, null, 2)}\n`);
};

/** Paths of a tRPC error body that hold no text. The message goes through {@link safeError}. */
export const ERROR_PATHS = ["$.code", "$.data.code", "$.data.httpStatus", "$.data.path"] as const;

const VERSION = /^v?\d[0-9A-Za-z.+-]{0,39}$/;
const PRIVILEGE = /^[a-z_-]{1,20}$/;

const boolOrNull = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);
const versionOrNull = (value: unknown): string | null =>
  typeof value === "string" && VERSION.test(value) ? value : null;

/**
 * `server.validate`'s answer as its known scalar fields only
 * (apps/dokploy/server/api/routers/server.ts:444-494): versions that look
 * like versions, flags as booleans, and the privilege mode when it is one
 * short word. Anything else becomes null.
 */
export const projectValidation = (body: unknown) => {
  const tool = (name: string) => ({
    enabled: boolOrNull(fieldOf(body, name, "enabled")),
    version: versionOrNull(fieldOf(body, name, "version")),
  });
  const privilege = fieldOf(body, "privilegeMode");
  return {
    docker: tool("docker"),
    rclone: tool("rclone"),
    nixpacks: tool("nixpacks"),
    buildpacks: tool("buildpacks"),
    railpack: tool("railpack"),
    traefik: tool("traefik"),
    isSwarmInstalled: boolOrNull(fieldOf(body, "isSwarmInstalled")),
    isDokployNetworkInstalled: boolOrNull(fieldOf(body, "isDokployNetworkInstalled")),
    isMainDirectoryInstalled: boolOrNull(fieldOf(body, "isMainDirectoryInstalled")),
    privilegeMode: typeof privilege === "string" && PRIVILEGE.test(privilege) ? privilege : null,
    dockerGroupMember: boolOrNull(fieldOf(body, "dockerGroupMember")),
  };
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** A Docker or route name to keep, or `(other)` when it does not look like one. */
export const safeName = (value: unknown): string =>
  typeof value === "string" && NAME.test(value) ? value : "(other)";

// ---------------------------------------------------------------------------
// Kept paths. None names a key, a token, an environment, a log or a message.

/** A server row. `ipAddress` is kept and redacted, so the fixture shows which host it names. */
export const SERVER_KEEP = [
  ...ERROR_PATHS,
  "$.serverId",
  "$.name",
  "$.ipAddress",
  "$.port",
  "$.username",
  "$.sshKeyId",
  "$.serverType",
  "$.serverStatus",
  "$.enableDockerCleanup",
  "$.buildsConcurrency",
] as const;

/** Docker's node objects from `cluster.getNodes`. */
export const CLUSTER_NODE_KEEP = [
  ...ERROR_PATHS,
  "$[].ID",
  "$[].CreatedAt",
  "$[].Spec.Role",
  "$[].Spec.Availability",
  "$[].Description.Hostname",
  "$[].Description.Resources",
  "$[].Description.Engine.EngineVersion",
  "$[].Status.State",
  "$[].Status.Addr",
  "$[].ManagerStatus.Leader",
  "$[].ManagerStatus.Reachability",
  "$[].ManagerStatus.Addr",
] as const;

/** `docker node ls` lines from `swarm.getNodes`. */
export const SWARM_NODE_KEEP = [
  ...ERROR_PATHS,
  "$[].ID",
  "$[].Hostname",
  "$[].Status",
  "$[].Availability",
  "$[].ManagerStatus",
  "$[].EngineVersion",
] as const;

/** A container or service inspect, without its environment, mounts or network settings. */
export const INSPECT_KEEP = [
  ...ERROR_PATHS,
  "$.Id",
  "$.ID",
  "$.Name",
  "$.Spec.Name",
  "$.Spec.TaskTemplate.ContainerSpec.Image",
  "$.Config.Image",
  "$.State.Status",
  "$.State.Running",
  "$.State.StartedAt",
] as const;

// ---------------------------------------------------------------------------
// The write guard.

/** Every write the remote probes send. */
export const REMOTE_WRITES: ReadonlySet<string> = new Set([
  "sshKey.create",
  "sshKey.remove",
  "server.create",
  "server.setup",
  "server.remove",
  "project.create",
  "project.remove",
  "application.create",
  "application.saveDockerProvider",
  "application.saveEnvironment",
  "application.deploy",
  "application.delete",
  "domain.create",
  "compose.create",
  "compose.deploy",
  "compose.delete",
  "postgres.create",
  "postgres.deploy",
  "postgres.saveExternalPort",
  "postgres.changePassword",
  "postgres.remove",
  "destination.create",
  "destination.remove",
  "backup.create",
  "backup.manualBackupPostgres",
  "backup.remove",
  "docker.stopContainer",
  "docker.startContainer",
]);

export const OWNED_KEYS = [
  "serverId",
  "sshKeyId",
  "projectId",
  "environmentId",
  "applicationId",
  "composeId",
  "postgresId",
  "destinationId",
  "backupId",
  "scheduleId",
] as const;
export type OwnedKey = (typeof OWNED_KEYS)[number];

/** The ids this run created or took over from its journal, by the input key that names them. */
export interface Owned {
  readonly remoteAddress: string;
  readonly ids: Readonly<Record<OwnedKey, Set<string>>>;
}

export const emptyOwned = (remoteAddress: string): Owned => ({
  remoteAddress,
  ids: Object.fromEntries(OWNED_KEYS.map((key) => [key, new Set<string>()])) as Record<
    OwnedKey,
    Set<string>
  >,
});

const INVALID_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.invalid$/;

/**
 * Why a write must not be sent, or undefined when it may. A write must be on
 * the list, every id it names must be one this run owns, every name it
 * sets must carry this script's prefix, a new server must be a deploy server
 * at the remote's address with Docker cleanup off, a domain must be an
 * `.invalid` host without HTTPS, and only Traefik may be stopped and
 * started.
 */
export const writeRefusal = (
  operation: string,
  input: Readonly<Record<string, unknown>>,
  owned: Owned,
): string | undefined => {
  if (!REMOTE_WRITES.has(operation)) return "it is not on this script's list of writes";
  for (const key of OWNED_KEYS) {
    if (!(key in input)) continue;
    const value = input[key];
    if (typeof value !== "string" || !owned.ids[key].has(value)) {
      return `its ${key} was not created by this script`;
    }
  }
  const name = input.name;
  if (name !== undefined && !(typeof name === "string" && name.startsWith(REMOTE_PREFIX))) {
    return `its name does not start with ${REMOTE_PREFIX}`;
  }
  switch (operation) {
    case "server.create":
      if (input.ipAddress !== owned.remoteAddress) return "it names another address";
      if (input.serverType !== "deploy") return "it is not a deploy server";
      return input.enableDockerCleanup === false ? undefined : "it turns Docker cleanup on";
    case "domain.create": {
      const host = input.host;
      if (!(typeof host === "string" && INVALID_HOST.test(host))) {
        return "the host does not end in .invalid";
      }
      return input.https === false ? undefined : "it turns HTTPS on";
    }
    case "docker.stopContainer":
    case "docker.startContainer":
      return input.containerId === "dokploy-traefik" && "serverId" in input
        ? undefined
        : "only the remote's Traefik may be stopped and started";
    default:
      return undefined;
  }
};

/**
 * Why a Compose project must not be deleted, or undefined. Dokploy's delete
 * also runs `rm -rf` on the panel's own Compose directory of that app name
 * (`removeComposeDirectory(appName)` without a server id,
 * apps/dokploy/server/api/routers/compose.ts:269-271 and
 * packages/server/src/utils/filesystem/directory.ts:66-82), so the app name
 * must be the one Dokploy generated for this run's request: the requested
 * name, a dash and six random letters or digits (`buildAppName`,
 * packages/server/src/db/schema/utils.ts:86-91).
 */
export const composeDeleteRefusal = (requested: string, appName: unknown): string | undefined => {
  if (!requested.startsWith(REMOTE_PREFIX)) return "the requested app name is not this script's";
  if (typeof appName !== "string") return "the Compose project's app name is unknown";
  if (!appName.startsWith(`${requested}-`)) {
    return "the Compose project's app name is not the requested one";
  }
  return /^[A-Za-z0-9]{6}$/.test(appName.slice(requested.length + 1))
    ? undefined
    : "the Compose project's app name does not carry Dokploy's random suffix";
};

/**
 * The panel directory a server's setup clears and logs to: `server <name>`
 * with everything but letters, digits and white space removed, then
 * slugged (`slugify` and `serverSetup` in
 * packages/server/src/setup/server-setup.ts:34-58).
 */
export const setupLogSlug = (name: string): string =>
  `server ${name}`
    .trim()
    .replace(/[^a-zA-Z0-9\s]/g, "")
    .toLowerCase()
    .split(/\s+/)
    .filter((part) => part !== "")
    .join("-");

/**
 * Why a server row must not be set up under this name, or undefined: no
 * other server row may share its setup log directory, which setup clears.
 */
export const setupNameRefusal = (
  name: string,
  otherNames: ReadonlyArray<unknown>,
): string | undefined => {
  const slug = setupLogSlug(name);
  return otherNames.some((other) => typeof other === "string" && setupLogSlug(other) === slug)
    ? "another server row shares its setup log directory"
    : undefined;
};

// ---------------------------------------------------------------------------
// Gates.

export const GATES = {
  G1: "Setup",
  G2: "Absence",
  G3: "Routing",
  G4: "Deletes with the host unreachable",
  G5: "One workload of each kind",
  G6: "Backup",
  G7: "Size",
  G8: "Identity",
} as const;
export type GateId = keyof typeof GATES;
export const GATE_IDS = Object.keys(GATES) as ReadonlyArray<GateId>;

export type Verdict = "confirmed" | "refuted" | "partly" | "observed" | "inconclusive";

/** One check of a claim: held, did not hold, or could not be told (`undefined`). */
export type Check = boolean | undefined;

export interface Finding {
  readonly gate: GateId;
  readonly id: string;
  readonly claim: string;
  readonly verdict: Verdict;
  readonly evidence: string;
}

export interface Skip {
  readonly gate: GateId;
  readonly step: string;
  readonly reason: string;
}

export interface Failure {
  readonly gate: GateId;
  readonly step: string;
  readonly error: string;
}

export type GateStatus =
  | "answered"
  | "partly answered"
  | "inconclusive"
  | "skipped"
  | "failed"
  | "not run";

export interface GateReport {
  readonly gate: GateId;
  readonly title: string;
  readonly status: GateStatus;
  readonly findings: ReadonlyArray<Finding>;
  readonly skips: ReadonlyArray<Skip>;
  readonly failures: ReadonlyArray<Failure>;
}

/**
 * A gate failed when any step failed. It is answered only when every finding
 * has a verdict other than inconclusive and no step was skipped, and it is
 * inconclusive when every finding is.
 */
export const gateStatus = (
  findings: ReadonlyArray<{ readonly verdict: Verdict }>,
  skips: number,
  failures: number,
): GateStatus => {
  if (failures > 0) return "failed";
  if (findings.length === 0) return skips > 0 ? "skipped" : "not run";
  const inconclusive = findings.filter((item) => item.verdict === "inconclusive").length;
  if (inconclusive === findings.length) return "inconclusive";
  return skips > 0 || inconclusive > 0 ? "partly answered" : "answered";
};

/**
 * A claim is inconclusive when any check could not be told, confirmed when
 * every check holds and refuted when none does; with no checks it is an
 * observation.
 */
export const verdictOf = (checks: ReadonlyArray<Check>): Verdict => {
  if (checks.length === 0) return "observed";
  if (checks.includes(undefined)) return "inconclusive";
  const passed = checks.filter(Boolean).length;
  if (passed === checks.length) return "confirmed";
  return passed === 0 ? "refuted" : "partly";
};

/** What each gate found, skipped and failed in one run. Every text is redacted as it is recorded. */
export class GateBook {
  private readonly findings: Array<Finding> = [];
  private readonly skips: Array<Skip> = [];
  private readonly failures: Array<Failure> = [];
  private readonly redact: (text: string) => string;

  constructor(redact: (text: string) => string) {
    this.redact = redact;
  }

  /**
   * Record a claim. With `inconclusive` set the claim is inconclusive
   * whatever the checks say, and the reason is added to the evidence.
   */
  find(
    gate: GateId,
    id: string,
    claim: string,
    checks: ReadonlyArray<Check>,
    evidence: string,
    inconclusive?: string,
  ): void {
    this.findings.push({
      gate,
      id,
      claim: this.redact(claim),
      verdict: inconclusive === undefined ? verdictOf(checks) : "inconclusive",
      evidence: this.redact(
        inconclusive === undefined ? evidence : `${evidence}. Inconclusive: ${inconclusive}`,
      ),
    });
  }

  skip(gate: GateId, step: string, reason: string): void {
    this.skips.push({ gate, step, reason: this.redact(reason) });
  }

  /** Record a step that needs {@link DISRUPT_FLAG} as skipped. */
  skipDisruptive(gate: GateId, step: string): void {
    this.skip(
      gate,
      step,
      `it cuts SSH, stops Traefik or runs a failing install; set ${DISRUPT_FLAG}=1 to run it`,
    );
  }

  /** Record a failed step. Only a {@link probeError}'s message is kept whole. */
  fail(gate: GateId, step: string, error: unknown): void {
    this.failures.push({ gate, step, error: keptErrorText(error, this.redact) });
  }

  /** Run one step. A thrown error is recorded against the gate, and the step answers undefined. */
  async step<T>(gate: GateId, step: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      this.fail(gate, step, error);
      return undefined;
    }
  }

  /** How many steps failed. Each is an operational error of the run. */
  failed(): number {
    return this.failures.length;
  }

  report(): ReadonlyArray<GateReport> {
    return GATE_IDS.map((gate) => {
      const findings = this.findings.filter((item) => item.gate === gate);
      const skips = this.skips.filter((item) => item.gate === gate);
      const failures = this.failures.filter((item) => item.gate === gate);
      return {
        gate,
        title: GATES[gate],
        status: gateStatus(findings, skips.length, failures.length),
        findings,
        skips,
        failures,
      };
    });
  }
}

// ---------------------------------------------------------------------------
// Notes and the results text.

export interface Notes {
  readonly part: string;
  readonly date: string;
  readonly version: string;
  readonly disruptive: boolean;
  readonly gates: ReadonlyArray<GateReport>;
  readonly operations: ReadonlyArray<string>;
  readonly cleanup: string;
  readonly failure?: string;
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** The "Remote server probes" part of RESULTS.md from each part's notes, redacted once more. */
export const remoteResultsText = (input: {
  readonly heading: string;
  readonly notes: ReadonlyArray<Notes>;
  readonly version: string;
  readonly redact: (text: string) => string;
}): string => {
  const { notes } = input;
  const runs = notes
    .map(
      (item) =>
        `\`${item.part}\` on ${item.date}${item.disruptive ? ` with ${DISRUPT_FLAG}=1` : ""}`,
    )
    .join(", ");
  const lines = [
    input.heading,
    "",
    `Written by \`probes/remote.ts\` (\`mise exec -- pnpm probes:remote [part]\`) against Dokploy ${notes[0]?.version ?? input.version}, self-hosted, with the remote test server registered as a deploy server. Parts run: ${runs === "" ? "none" : runs}. Names start with \`${REMOTE_PREFIX}\`, hosts end in \`.invalid\`, and fixtures, under \`probes/fixtures/remote/<part>/\`, hold \`${REMOTE_ADDRESS}\` and \`${PANEL_ADDRESS}\` in place of the two addresses. SSH was cut by removing the panel's rule from the server's firewall. An inconclusive verdict means the run could not tell the cases apart; it says nothing for or against the claim.`,
  ];
  for (const gate of GATE_IDS) {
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
      notes.length === 0 ? "not run" : gateStatus(findings, skips.length, failures.length);
    lines.push("", `### ${gate}. ${GATES[gate]}: ${status}`, "");
    if (findings.length > 0) {
      lines.push("| # | Claim | Verdict | Evidence |", "|---|---|---|---|");
      for (const item of findings) {
        lines.push(
          `| ${item.part}/${item.id} | ${cell(item.claim)} | ${item.verdict} | ${cell(item.evidence)} |`,
        );
      }
    }
    for (const item of skips) {
      lines.push(`- Skipped (${item.part}): ${item.step}, because ${item.reason}.`);
    }
    for (const item of failures) {
      lines.push(`- Failed (${item.part}): ${item.step}: ${item.error}`);
    }
    if (findings.length === 0 && skips.length === 0 && failures.length === 0) {
      lines.push("Not answered yet.");
    }
  }
  lines.push("", "### Cleanup", "");
  for (const item of notes) {
    lines.push(
      `- \`${item.part}\`: ${item.cleanup}${item.failure === undefined ? "" : ` The part stopped early: ${item.failure}`}`,
    );
  }
  if (notes.length === 0) lines.push("No part has run.");
  return input.redact(lines.join("\n"));
};

// ---------------------------------------------------------------------------
// The identity file.

/** What the main part keeps outside the repository for the identity part. */
export interface KeptIdentity {
  readonly hetznerServerId: number;
  readonly hostKeyFingerprint: string;
  readonly bootId: string;
  readonly nodeId: string;
  readonly readAt: string;
}

const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NODE_ID = /^[a-z0-9]{25}$/;
const FINGERPRINT_FORM = /^SHA256:[0-9A-Za-z+/]{43}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** Why these values must not be kept as an identity, or undefined. Each must have its exact form. */
export const identityRefusal = (value: unknown): string | undefined => {
  const hetzner = fieldOf(value, "hetznerServerId");
  if (typeof hetzner !== "number" || !Number.isSafeInteger(hetzner) || hetzner <= 0) {
    return "the Hetzner server id is not a positive integer";
  }
  const forms: ReadonlyArray<readonly [string, RegExp]> = [
    ["hostKeyFingerprint", FINGERPRINT_FORM],
    ["bootId", BOOT_ID],
    ["nodeId", NODE_ID],
    ["readAt", ISO_TIME],
  ];
  for (const [key, form] of forms) {
    const item = fieldOf(value, key);
    if (typeof item !== "string" || !form.test(item)) return `the ${key} does not have its form`;
  }
  return undefined;
};

/** The identity file's text. Throws when any value is not of its form. */
export const identityFileText = (identity: KeptIdentity): string => {
  const refused = identityRefusal(identity);
  if (refused !== undefined) throw probeError(`refusing to keep the identity: ${refused}.`);
  const kept: KeptIdentity = {
    hetznerServerId: identity.hetznerServerId,
    hostKeyFingerprint: identity.hostKeyFingerprint,
    bootId: identity.bootId,
    nodeId: identity.nodeId,
    readAt: identity.readAt,
  };
  return `${JSON.stringify(kept, null, 2)}\n`;
};

/** The kept identity in a file's text, or undefined when it is not one. */
export const parseIdentity = (text: string): KeptIdentity | undefined => {
  try {
    const value = JSON.parse(text) as unknown;
    return identityRefusal(value) === undefined ? (value as KeptIdentity) : undefined;
  } catch {
    return undefined;
  }
};

/** Whether text is a boot id as `/proc/sys/kernel/random/boot_id` prints it. */
export const isBootId = (text: string): boolean => BOOT_ID.test(text);
