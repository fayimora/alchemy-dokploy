/**
 * The pure parts of probes/remote.ts: the check of the remote record, the
 * redaction every fixture and note goes through, the write guard and the
 * gate bookkeeping. Nothing here sends a request.
 */
import { isIPv6 } from "node:net";
import { type Exchange, fieldTypes, pick } from "./lib.ts";

/** Every name the remote probes create starts with this. */
export const REMOTE_PREFIX = "alchemy-test-rprobe-";

/** The steps that cut SSH or run a failing install run only when this is `1`. */
export const DISRUPT_FLAG = "ALCHEMY_PROBE_ALLOW_REMOTE_DISRUPT";

export const disruptAllowed = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env[DISRUPT_FLAG] === "1";

// ---------------------------------------------------------------------------
// The remote record against the panel.

export interface RemoteTargetInput {
  readonly remote: {
    readonly origin: string;
    readonly organizationId: string;
    readonly address: string;
  };
  readonly target: { readonly origin: string; readonly organizationId: string };
  /** What `settings.getIp` answered: the panel host's own address. */
  readonly panelAddress: unknown;
}

const octets = (address: string): ReadonlyArray<number> => address.split(".").map(Number);

const isIpv4 = (address: string): boolean => {
  const parts = octets(address);
  return parts.length === 4 && parts.every((part) => Number.isInteger(part) && part <= 255);
};

/** Addresses text may keep: loopback, unspecified and 192.0.2.0/24, kept for documentation. */
const isHarmlessIpv4 = (address: string): boolean => {
  const [a, b, c] = octets(address);
  return a === 127 || address === "0.0.0.0" || (a === 192 && b === 0 && c === 2);
};

const isPublicIpv4 = (address: string): boolean =>
  /^(?:\d{1,3}\.){3}\d{1,3}$/.test(address) && isIpv4(address) && !isHarmlessIpv4(address);

/**
 * Why the probes must not use this remote record, or undefined when they may.
 * The record must belong to the checked panel and organization, and its
 * address must be a public IPv4 address that is not the panel's own.
 */
export const remoteTargetRefusal = (input: RemoteTargetInput): string | undefined => {
  const { remote, target, panelAddress } = input;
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
  return undefined;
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

const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
// A run of hex digits and colons that does not start inside a word.
const IPV6_CANDIDATE = /(?<![0-9A-Za-z])[0-9A-Fa-f]*:[0-9A-Fa-f:]*/g;
// A key type, then white space as it is or as JSON writes it, then the key.
const OPENSSH_KEY =
  /(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-[a-z0-9@.-]+)(?:\s|\\[nt])+AAAA[0-9A-Za-z+/]+=*/g;
// The base64 of an OpenSSH public key without its type, as `AAAAC3NzaC1lZDI1NTE5...`.
const BARE_KEY = /AAAA[A-E][0-9A-Za-z+/]{12,}=*/g;
const PEM_PRIVATE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SHA256_FINGERPRINT = /SHA256:[0-9A-Za-z+/]{43}=?/g;

/**
 * A function that removes from text everything a fixture, a note or a log
 * line must not hold: the remote's and the panel's addresses (as
 * placeholders that still tell them apart), every other IPv4 or IPv6 address
 * except loopback, unspecified and documentation ones, SSH public and
 * private keys and SHA-256 key fingerprints. It works on JSON text too, and
 * keeps it JSON.
 */
export const makeRedactor =
  (addresses: { readonly remote: string; readonly panel: string }) =>
  (text: string): string =>
    text
      .replace(PEM_PRIVATE, PRIVATE_KEY)
      .replace(OPENSSH_KEY, PUBLIC_KEY)
      // Before bare keys: a fingerprint's base64 may itself start like one.
      .replace(SHA256_FINGERPRINT, FINGERPRINT)
      .replace(BARE_KEY, PUBLIC_KEY)
      .replace(IPV4, (match) => {
        if (match === addresses.remote) return REMOTE_ADDRESS;
        if (match === addresses.panel) return PANEL_ADDRESS;
        return isIpv4(match) && !isHarmlessIpv4(match) ? OTHER_IPV4 : match;
      })
      .replace(IPV6_CANDIDATE, (match) =>
        (match.match(/:/g) ?? []).length >= 2 && isIPv6(match) && match !== "::" && match !== "::1"
          ? OTHER_IPV6
          : match,
      );

/**
 * The fixture text for one exchange, redacted: the request and status, the
 * kept paths of the body, and every other path by JSON type only. The shape
 * is the one `writeFixture` in probes/lib.ts writes.
 */
export const remoteFixtureText = (
  exchange: Exchange,
  keep: ReadonlyArray<string>,
  redact: (text: string) => string,
  variant?: string,
): string => {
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
    kept: keep,
    sample: exchange.body === undefined ? null : (pick(exchange.body, keep) ?? null),
    fields: fieldTypes(exchange.body),
  };
  return redact(`${JSON.stringify(fixture, null, 2)}\n`);
};

// ---------------------------------------------------------------------------
// Kept paths. None names a key, a token, an environment or a log.

export const ERROR_PATHS = [
  "$.message",
  "$.code",
  "$.data.code",
  "$.data.httpStatus",
  "$.data.path",
] as const;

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
  "$.vectorAgentRemovalWarning",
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
  "schedule.create",
  "schedule.runManually",
  "schedule.delete",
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

/** The ids this run created, by the input key that names them. */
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
 * the list, every id it names must be one this run created, every name it
 * sets must carry this script's prefix, a new server must be a deploy server
 * at the remote's address with Docker cleanup off, a domain must be an
 * `.invalid` host without HTTPS, a script must be a disabled server
 * schedule, and only Traefik may be stopped and started.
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
    case "schedule.create":
      return input.scheduleType === "server" && input.enabled === false && "serverId" in input
        ? undefined
        : "only a disabled script on this script's server may be created";
    default:
      return undefined;
  }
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

export type Verdict = "confirmed" | "refuted" | "partly" | "observed";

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

export type GateStatus = "answered" | "partly answered" | "skipped" | "failed" | "not run";

export interface GateReport {
  readonly gate: GateId;
  readonly title: string;
  readonly status: GateStatus;
  readonly findings: ReadonlyArray<Finding>;
  readonly skips: ReadonlyArray<Skip>;
  readonly failures: ReadonlyArray<Failure>;
}

/** A gate failed when any step failed; it is answered only when no step was skipped. */
export const gateStatus = (findings: number, skips: number, failures: number): GateStatus => {
  if (failures > 0) return "failed";
  if (findings > 0) return skips > 0 ? "partly answered" : "answered";
  return skips > 0 ? "skipped" : "not run";
};

/** A claim is confirmed when every check holds and refuted when none does; with no checks it is an observation. */
export const verdictOf = (checks: ReadonlyArray<boolean>): Verdict => {
  if (checks.length === 0) return "observed";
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

  find(
    gate: GateId,
    id: string,
    claim: string,
    checks: ReadonlyArray<boolean>,
    evidence: string,
  ): void {
    this.findings.push({
      gate,
      id,
      claim: this.redact(claim),
      verdict: verdictOf(checks),
      evidence: this.redact(evidence),
    });
  }

  skip(gate: GateId, step: string, reason: string): void {
    this.skips.push({ gate, step, reason: this.redact(reason) });
  }

  /** Record a step that needs {@link DISRUPT_FLAG} as skipped. */
  skipDisruptive(gate: GateId, step: string): void {
    this.skip(gate, step, `it cuts SSH or runs a failing install; set ${DISRUPT_FLAG}=1 to run it`);
  }

  fail(gate: GateId, step: string, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error);
    this.failures.push({ gate, step, error: this.redact(text) });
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

  report(): ReadonlyArray<GateReport> {
    return GATE_IDS.map((gate) => {
      const findings = this.findings.filter((item) => item.gate === gate);
      const skips = this.skips.filter((item) => item.gate === gate);
      const failures = this.failures.filter((item) => item.gate === gate);
      return {
        gate,
        title: GATES[gate],
        status: gateStatus(findings.length, skips.length, failures.length),
        findings,
        skips,
        failures,
      };
    });
  }
}
