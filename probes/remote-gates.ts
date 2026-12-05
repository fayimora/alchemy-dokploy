/**
 * How the remote probes turn what they read into checks for each gate's
 * claims. A check is `undefined` when the reads cannot tell the cases apart,
 * which makes the claim inconclusive (see `verdictOf` in
 * probes/remote-lib.ts). Nothing here sends a request.
 */
import { type Check, type ErrorCategory, type Read, safeName } from "./remote-lib.ts";

const fieldOf = (value: unknown, ...path: ReadonlyArray<string>): unknown => {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

// ---------------------------------------------------------------------------
// G1, setup.

export type Freshness = "fresh" | "existing" | "partial" | "unknown";

/**
 * Whether `server.validate` found a fresh host (Docker, Swarm,
 * `dokploy-network`, `/etc/dokploy` and Traefik all missing), an existing
 * installation (all present), something in between, or could not tell.
 */
export const freshnessOf = (read: Read): Freshness => {
  if (read.status !== 200) return "unknown";
  const flags = [
    fieldOf(read.body, "docker", "enabled"),
    fieldOf(read.body, "isSwarmInstalled"),
    fieldOf(read.body, "isDokployNetworkInstalled"),
    fieldOf(read.body, "isMainDirectoryInstalled"),
    fieldOf(read.body, "traefik", "enabled"),
  ];
  if (!flags.every((flag) => typeof flag === "boolean")) return "unknown";
  if (flags.every((flag) => flag === false)) return "fresh";
  if (flags.every((flag) => flag === true)) return "existing";
  return "partial";
};

/** One read of `deployment.allByServer` while or after `server.setup` was open. */
export interface SetupSample {
  readonly startedAt: number;
  readonly endedAt: number;
  /** The rows, or undefined when the read failed. */
  readonly rows: unknown;
}

export interface SetupCorrelation {
  /** The one `Setup Server` row that was not there before the request, if exactly one appeared. */
  readonly deploymentId: string | undefined;
  readonly newRows: number;
  /** The row's statuses in reads that ended before the answer came. */
  readonly whileOpen: ReadonlyArray<string>;
  /** The row's status in the first read that started after the answer came. */
  readonly afterAnswer: string | undefined;
}

/**
 * Tie the setup request to the one deployment row it created, and to what
 * that row read while the request was open and right after it answered.
 * `settledAt` is when the HTTP answer came, undefined when none came (a
 * transport timeout is not an answer): then nothing is known of the row
 * before or after it.
 */
export const setupCorrelation = (input: {
  readonly knownIds: ReadonlySet<string>;
  readonly samples: ReadonlyArray<SetupSample>;
  readonly settledAt: number | undefined;
}): SetupCorrelation => {
  const setupRows = (rows: unknown) =>
    list(rows).filter((row) => fieldOf(row, "title") === "Setup Server");
  const fresh = new Set<string>();
  for (const sample of input.samples) {
    for (const row of setupRows(sample.rows)) {
      const id = fieldOf(row, "deploymentId");
      if (typeof id === "string" && !input.knownIds.has(id)) fresh.add(id);
    }
  }
  const deploymentId = fresh.size === 1 ? [...fresh][0] : undefined;
  const statusIn = (sample: SetupSample): string | undefined => {
    const row = setupRows(sample.rows).find(
      (item) => fieldOf(item, "deploymentId") === deploymentId,
    );
    const status = fieldOf(row, "status");
    return typeof status === "string" ? status : undefined;
  };
  const settledAt = input.settledAt;
  if (settledAt === undefined) {
    return { deploymentId, newRows: fresh.size, whileOpen: [], afterAnswer: undefined };
  }
  const whileOpen: Array<string> = [];
  for (const sample of input.samples.filter((item) => item.endedAt <= settledAt)) {
    const status = statusIn(sample);
    if (status !== undefined && whileOpen.at(-1) !== status) whileOpen.push(status);
  }
  const after = input.samples.find(
    (item) => item.startedAt >= settledAt && item.rows !== undefined,
  );
  return {
    deploymentId,
    newRows: fresh.size,
    whileOpen,
    afterAnswer: deploymentId === undefined || after === undefined ? undefined : statusIn(after),
  };
};

/**
 * Checks for "the request stays open for the whole install": one new row,
 * still `running` in the last read before the request answered, and final
 * right after it answered. A row already final before the answer refutes
 * it. Without a read on either side, that check cannot be told.
 */
export const setupHeldOpen = (correlation: SetupCorrelation): ReadonlyArray<Check> => [
  correlation.newRows === 1 ? true : correlation.newRows === 0 ? undefined : false,
  correlation.whileOpen.length === 0 ? undefined : correlation.whileOpen.at(-1) === "running",
  correlation.afterAnswer === undefined
    ? undefined
    : ["done", "error", "cancelled"].includes(correlation.afterAnswer),
];

// ---------------------------------------------------------------------------
// G2, absence.

/** What a read answered, by status and the form of its body only. */
export const shapeOf = (
  read: Read & { readonly emptyBody?: boolean },
  category?: ErrorCategory,
): string => {
  if (read.status === undefined) return "no answer";
  if (read.status !== 200) {
    const code = fieldOf(read.body, "data", "code") ?? fieldOf(read.body, "code");
    return [String(read.status), typeof code === "string" ? code : "", category ?? ""]
      .filter((part) => part !== "")
      .join(" ");
  }
  const body = read.body;
  if (read.emptyBody === true) return "200 empty";
  // A body that is there but could not be parsed is not an empty one.
  if (body === undefined) return "200 unparsed";
  if (body === null) return "200 null";
  if (Array.isArray(body)) return body.length === 0 ? "200 array of 0" : "200 array";
  if (typeof body === "object")
    return Object.keys(body).length === 0 ? "200 empty object" : "200 object";
  if (typeof body === "string") return body === "" ? "200 empty string" : "200 string";
  return `200 ${typeof body}`;
};

const EMPTY_SHAPES: ReadonlyArray<string> = [
  "200 empty",
  "200 null",
  "200 array of 0",
  "200 empty object",
  "200 empty string",
];

/** A missing baseline counts when it answered 200 with nothing, or the specific not-found error. */
const isMissingBaseline = (shape: string): boolean =>
  EMPTY_SHAPES.includes(shape) || shape.endsWith(" not found");

/** A present baseline counts when it answered 200 with something that was parsed. */
const isPresentBaseline = (shape: string): boolean =>
  shape.startsWith("200 ") && !EMPTY_SHAPES.includes(shape) && shape !== "200 unparsed";

/**
 * Whether a read with SSH cut answered exactly as the same read answers for
 * a missing object with SSH up: true when it matches the missing baseline,
 * false when it matches the present one. Undefined when the cut read got no
 * answer, when either baseline is absent or not of its expected form (a
 * generic error proves nothing missing), or when the cut read matches
 * neither.
 */
export const absenceCheck = (input: {
  readonly cut: string;
  readonly missing: string | undefined;
  readonly present: string | undefined;
}): Check => {
  const { cut, missing, present } = input;
  if (cut === "no answer" || missing === undefined || present === undefined) return undefined;
  if (!isMissingBaseline(missing) || !isPresentBaseline(present)) return undefined;
  if (cut === missing) return true;
  return cut === present ? false : undefined;
};

/** Whether a read answered 200 with nothing in it. Undefined without an answer. */
export const emptyCheck = (shape: string): Check => {
  if (shape === "no answer") return undefined;
  return EMPTY_SHAPES.includes(shape);
};

/** One sample of `cluster.getNodes`: `ok` when it answered 200, otherwise its error category. */
export type NodeSample = "ok" | ErrorCategory;

export const MIN_CUT_SAMPLES = 5;

export interface CutEvidence {
  /** What `infra/remote-block.sh status` read once the block was in place. */
  readonly firewall: "open" | "blocked" | "unknown";
  /** Whether the operator's own SSH to the remote still worked. */
  readonly witness: boolean;
  /** Whether a panel read that needs no SSH answered before and after the cut. */
  readonly controlBefore: boolean;
  readonly controlAfter: boolean;
  /** `cluster.getNodes` through the cut, from the first failed read on. */
  readonly samples: ReadonlyArray<NodeSample>;
}

/**
 * Why the cut itself is not established independently of Dokploy's answers,
 * or undefined: the firewall must read blocked, the remote must still answer
 * the operator, and the panel must answer a control read before and after.
 */
export const cutNotEstablished = (evidence: CutEvidence): string | undefined => {
  if (evidence.firewall !== "blocked") {
    return `the firewall status read ${evidence.firewall}, not blocked`;
  }
  if (!evidence.witness)
    return "the operator's own SSH to the server failed, so the server itself may be down";
  if (!evidence.controlBefore || !evidence.controlAfter) {
    return "a panel read that needs no SSH failed, so the panel itself may have been failing";
  }
  return undefined;
};

/**
 * Why reads inside a cut cannot count as reads with SSH cut, or undefined:
 * the cut must be established, and at least five samples of
 * `cluster.getNodes` spread across it must each fail with an SSH error.
 */
export const cutRefusal = (evidence: CutEvidence): string | undefined => {
  const established = cutNotEstablished(evidence);
  if (established !== undefined) return established;
  if (evidence.samples.length < MIN_CUT_SAMPLES) {
    return `only ${evidence.samples.length} node read(s) were sampled through the cut`;
  }
  const other = evidence.samples.filter((sample) => sample !== "ssh").length;
  return other === 0
    ? undefined
    : `${other} of ${evidence.samples.length} node reads through the cut did not fail with an SSH error`;
};

/**
 * Every node sample taken through every cut as one check of "fails with an
 * SSH error every time": it holds when each sample failed with an SSH
 * error, and is refuted when each answered. Any mix, a failure that names
 * no SSH error, or no sample at all cannot be told.
 */
export const nodeSamplesCheck = (samples: ReadonlyArray<NodeSample>): Check => {
  if (samples.length === 0) return undefined;
  if (samples.every((sample) => sample === "ssh")) return true;
  return samples.every((sample) => sample === "ok") ? false : undefined;
};

// ---------------------------------------------------------------------------
// G3, routing.

/** Hosts in a Traefik file's router rules. */
export const routedHosts = (text: unknown): ReadonlyArray<string> | undefined =>
  typeof text === "string"
    ? [...text.matchAll(/Host\(\x60([^\x60]+)\x60\)/g)].map((match) => safeName(match[1]))
    : undefined;

/** An answer through the tunnel: `status` -1 for no answer. */
export interface HostAnswer {
  readonly status: number;
  /** whoami's `Name:` line. */
  readonly name?: string;
  /** Whether the body was Traefik's own `404 page not found`. */
  readonly traefikNotFound?: boolean;
}

/**
 * Checks for "a domain created with SSH cut never reaches the route file".
 * A read of the route file counts only when it succeeded and still names the
 * original host; a request for the new host counts only while the original
 * host serves this run's marker, and only Traefik's own 404 counts as
 * unrouted.
 */
export const routeChecks = (input: {
  readonly panelRead: Read;
  readonly operatorHosts: ReadonlyArray<string> | undefined;
  readonly originalHost: string;
  readonly newHost: string;
  readonly marker: string;
  readonly original: HostAnswer;
  readonly fresh: HostAnswer;
}) => {
  const panelHosts = input.panelRead.status === 200 ? routedHosts(input.panelRead.body) : undefined;
  const readable = (hosts: ReadonlyArray<string> | undefined) =>
    hosts !== undefined && hosts.includes(input.originalHost);
  const originalServes: Check =
    input.original.status === -1
      ? undefined
      : input.original.status === 200 && input.original.name === input.marker;
  let freshUnrouted: Check;
  if (originalServes !== true || input.fresh.status === -1) freshUnrouted = undefined;
  else if (input.fresh.status === 404 && input.fresh.traefikNotFound === true) freshUnrouted = true;
  else if (input.fresh.status === 200 && input.fresh.name === input.marker) freshUnrouted = false;
  else freshUnrouted = undefined;
  return {
    panelFileAbsent: readable(panelHosts) ? !panelHosts?.includes(input.newHost) : undefined,
    operatorFileAbsent: readable(input.operatorHosts)
      ? !input.operatorHosts?.includes(input.newHost)
      : undefined,
    originalServes,
    freshUnrouted,
  } satisfies Record<string, Check>;
};

// ---------------------------------------------------------------------------
// G4, deletes.

export type RowAbsence = "gone" | "present" | "unknown";

/**
 * Whether a row is gone: its `one` read answered the specific not-found
 * error (404 with code `NOT_FOUND`), or a successful read of its parent does
 * not list it. Any other failure says nothing.
 */
export const rowAbsence = (
  id: string,
  one: Read,
  parent?: { readonly read: Read; readonly ids: ReadonlyArray<string> },
): RowAbsence => {
  const code = fieldOf(one.body, "data", "code") ?? fieldOf(one.body, "code");
  if (one.status === 404 && code === "NOT_FOUND") return "gone";
  if (one.status === 200) return "present";
  if (parent?.read.status === 200) return parent.ids.includes(id) ? "present" : "gone";
  return "unknown";
};

export type HostState = "running" | "stopped" | "missing" | "unknown";

/** A container from Dokploy's container listings: its name and state. */
export interface Container {
  readonly name: string;
  readonly state: string;
}

export const containersOf = (body: unknown): ReadonlyArray<Container> =>
  list(body).map((item) => ({
    name: safeName(fieldOf(item, "name")),
    state: typeof fieldOf(item, "state") === "string" ? String(fieldOf(item, "state")) : "",
  }));

/**
 * A workload's state on the host from the full container listing. The
 * listing counts only when it answered 200 and holds the
 * `dokploy-traefik` container, which proves it came from the remote's
 * daemon; then a running container of the workload is `running`, others
 * are `stopped`, and none is `missing`.
 */
export const workloadState = (listing: Read, owns: (name: string) => boolean): HostState => {
  if (listing.status !== 200) return "unknown";
  const containers = containersOf(listing.body);
  if (!containers.some((item) => item.name === "dokploy-traefik")) return "unknown";
  const ours = containers.filter((item) => owns(item.name));
  if (ours.length === 0) return "missing";
  return ours.some((item) => item.state === "running") ? "running" : "stopped";
};

/** Each workload a state read did not show running, as "<kind> <state>"; none when all run. */
export const notRunning = (states: Readonly<Record<string, HostState>>): ReadonlyArray<string> =>
  Object.entries(states).flatMap(([kind, state]) =>
    state === "running" ? [] : [`${kind} ${state}`],
  );

/** The task containers of a Swarm service are named `<service>.<slot>.<task id>`. */
export const serviceContainer = (service: string) => (name: string) =>
  name.startsWith(`${service}.`);

/** Compose names its containers `<project>-<service>-<n>`. */
export const composeContainer = (project: string) => (name: string) =>
  name.startsWith(`${project}-`);

/** Dokploy's warning from `server.remove` as a category; its text is not kept. */
export const warningCategory = (value: unknown): "none" | "present" =>
  value === undefined || value === null || value === "" || value === false ? "none" : "present";

// ---------------------------------------------------------------------------
// G5, workloads.

/**
 * Whether the queued job of this deploy carried both placement fields. A job
 * not seen in the sample (Dokploy removes finished jobs) cannot be told.
 */
export const queueCheck = (
  jobs: unknown,
  expected: { readonly applicationId: string; readonly title: string; readonly serverId: string },
): Check => {
  const ours = list(jobs).filter(
    (job) =>
      fieldOf(job, "data", "applicationId") === expected.applicationId &&
      fieldOf(job, "data", "titleLog") === expected.title,
  );
  if (ours.length === 0) return undefined;
  return ours.every(
    (job) =>
      fieldOf(job, "data", "server") === true &&
      fieldOf(job, "data", "serverId") === expected.serverId,
  );
};

export type PgOutcome = "ok" | "auth rejected" | "other failure";

/** A Postgres login error as an outcome: SQLSTATE 28P01 or 28000 is the server refusing the credential. */
export const pgOutcomeOf = (error: unknown): PgOutcome => {
  const code = fieldOf(error, "code");
  return code === "28P01" || code === "28000" ? "auth rejected" : "other failure";
};

/** A Postgres outcome as a check: rejected or accepted as expected, otherwise not told. */
export const pgCheck = (outcome: PgOutcome, expected: "ok" | "auth rejected"): Check =>
  outcome === "other failure" ? undefined : outcome === expected;

// ---------------------------------------------------------------------------
// G8, identity.

export type RebootCase = "rebooted" | "same boot" | "rebuilt" | "another server" | "unknown";

/**
 * Whether the remote rebooted since the identity was kept: the same Hetzner
 * server and host key with another boot id. A new host key is a rebuild, not
 * a reboot.
 */
export const rebootCase = (
  kept: {
    readonly hetznerServerId: number;
    readonly hostKeyFingerprint: string;
    readonly bootId: string;
  },
  now: {
    readonly hetznerServerId: number;
    readonly hostKeyFingerprint: string;
    readonly bootId: string | undefined;
  },
): RebootCase => {
  if (now.hetznerServerId !== kept.hetznerServerId) return "another server";
  if (now.hostKeyFingerprint !== kept.hostKeyFingerprint) return "rebuilt";
  if (now.bootId === undefined) return "unknown";
  return now.bootId === kept.bootId ? "same boot" : "rebooted";
};
