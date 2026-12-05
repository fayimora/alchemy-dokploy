/**
 * The journal of what the remote probes create and disrupt, kept under
 * `.alchemy/` per panel origin, organization and remote address. Each create
 * is written down before it is sent, with a marker unique to the attempt in
 * the row's name, and again with the id it answered. A later run recovers
 * only rows the journal names, and refuses to remove a row that holds rows
 * the journal does not name. Nothing here sends a request.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { REMOTE_PREFIX, probeError } from "./remote-lib.ts";

export const ROW_KINDS = [
  "sshKey",
  "server",
  "project",
  "application",
  "compose",
  "postgres",
  "destination",
  "backup",
] as const;
export type RowKind = (typeof ROW_KINDS)[number];

/**
 * `intent`: the create was about to be sent, and its answer may be lost.
 * `created`: Dokploy answered the id. `removed`: a read proved the row
 * absent, or no row carries the marker.
 */
export type RowState = "intent" | "created" | "removed";

export interface RowEntry {
  readonly kind: RowKind;
  /** Unique to the attempt: the row's name (a backup's prefix). */
  readonly marker: string;
  readonly state: RowState;
  readonly id?: string;
  /** Where a workload or server row was placed. */
  readonly serverId?: string;
  readonly projectId?: string;
  readonly environmentId?: string;
  /** A backup's database. */
  readonly postgresId?: string;
  /** The app name Dokploy generated, which names the row's files and Docker objects. */
  readonly appName?: string;
  /** A server row's user and key row. */
  readonly username?: string;
  readonly sshKeyId?: string;
}

/** What a row leaves on the remote host, by name. */
export type HostKind = "service" | "composeProject" | "volume" | "path" | "user";

export interface HostEntry {
  readonly kind: HostKind;
  readonly name: string;
  readonly state: "pending" | "removed";
}

/** Changes to the remote that must be put back before anything else runs. */
export interface Disruptions {
  /** The panel's SSH rule was being removed from the remote's firewall. */
  readonly sshBlock?: { readonly at: string };
  /** The remote's Traefik container was being stopped through this server row. */
  readonly traefikStop?: { readonly serverId: string; readonly at: string };
}

export interface JournalScope {
  readonly origin: string;
  readonly organizationId: string;
  readonly address: string;
}

export interface Journal {
  readonly version: 1;
  readonly scope: JournalScope;
  readonly rows: ReadonlyArray<RowEntry>;
  readonly host: ReadonlyArray<HostEntry>;
  readonly disruptions: Disruptions;
}

export const emptyJournal = (scope: JournalScope): Journal => ({
  version: 1,
  scope,
  rows: [],
  host: [],
  disruptions: {},
});

/** The journal's file name for one panel, organization and remote address. */
export const journalFileName = (scope: JournalScope): string => {
  const digest = createHash("sha256")
    .update([scope.origin, scope.organizationId, scope.address].join("\n"))
    .digest("hex");
  return `probe-journal-${digest.slice(0, 16)}.json`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The journal in a file's text, or why it cannot be used. */
export const parseJournal = (
  text: string,
  scope: JournalScope,
): { readonly journal: Journal } | { readonly refusal: string } => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { refusal: "the journal is not JSON" };
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.scope) ||
    !Array.isArray(value.rows) ||
    !Array.isArray(value.host) ||
    !isRecord(value.disruptions)
  ) {
    return { refusal: "the journal does not have the expected form" };
  }
  const { origin, organizationId, address } = value.scope;
  if (
    origin !== scope.origin ||
    organizationId !== scope.organizationId ||
    address !== scope.address
  ) {
    return { refusal: "the journal belongs to another panel, organization or address" };
  }
  const rowsValid = value.rows.every(
    (row) =>
      isRecord(row) &&
      (ROW_KINDS as ReadonlyArray<unknown>).includes(row.kind) &&
      typeof row.marker === "string" &&
      ["intent", "created", "removed"].includes(String(row.state)),
  );
  const hostValid = value.host.every(
    (entry) =>
      isRecord(entry) &&
      ["service", "composeProject", "volume", "path", "user"].includes(String(entry.kind)) &&
      typeof entry.name === "string" &&
      (entry.state === "pending" || entry.state === "removed"),
  );
  if (!rowsValid || !hostValid) return { refusal: "the journal holds an entry of unknown form" };
  return { journal: value as unknown as Journal };
};

/**
 * Read the journal at `path`; only an absent file is an empty journal. Throws
 * on a journal that cannot be read or used: what it holds is unknown.
 */
export const loadJournal = (path: string, scope: JournalScope): Journal => {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return emptyJournal(scope);
    }
    throw probeError(`the probe journal at ${path} cannot be read, so what it holds is unknown.`);
  }
  const parsed = parseJournal(text, scope);
  if ("refusal" in parsed) {
    throw probeError(`the probe journal at ${path} cannot be used: ${parsed.refusal}.`);
  }
  return parsed.journal;
};

/** Write the journal at `path` through a file renamed into place, readable by its owner only. */
export const saveJournal = (path: string, journal: Journal): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.new`;
  writeFileSync(next, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, path);
};

// ---------------------------------------------------------------------------
// Changes.

/** Add a row entry. Each marker is used once. */
export const withRow = (journal: Journal, entry: RowEntry): Journal => {
  if (journal.rows.some((row) => row.marker === entry.marker)) {
    throw probeError(`the marker ${entry.marker} is already in the journal.`);
  }
  return { ...journal, rows: [...journal.rows, entry] };
};

type RowPatch = Partial<Omit<RowEntry, "kind" | "marker">>;

/** Change the row entry with this marker. */
export const updateRow = (journal: Journal, marker: string, patch: RowPatch): Journal => {
  if (!journal.rows.some((row) => row.marker === marker)) {
    throw probeError(`the marker ${marker} is not in the journal.`);
  }
  return {
    ...journal,
    rows: journal.rows.map((row) => (row.marker === marker ? { ...row, ...patch } : row)),
  };
};

/** Add host entries that are not already pending. */
export const withHost = (
  journal: Journal,
  entries: ReadonlyArray<Omit<HostEntry, "state">>,
): Journal => {
  const pending = (entry: Omit<HostEntry, "state">) =>
    journal.host.some(
      (item) => item.kind === entry.kind && item.name === entry.name && item.state === "pending",
    );
  const added = entries
    .filter((entry) => !pending(entry))
    .map((entry) => ({ ...entry, state: "pending" as const }));
  return { ...journal, host: [...journal.host, ...added] };
};

/** Mark these host entries removed. */
export const hostRemoved = (
  journal: Journal,
  entries: ReadonlyArray<Omit<HostEntry, "state">>,
): Journal => ({
  ...journal,
  host: journal.host.map((item) =>
    entries.some((entry) => entry.kind === item.kind && entry.name === item.name)
      ? { ...item, state: "removed" as const }
      : item,
  ),
});

/** Set or clear (with `undefined`) a disruption. */
export const withDisruption = (journal: Journal, patch: Partial<Disruptions>): Journal => {
  const disruptions: Record<string, unknown> = { ...journal.disruptions, ...patch };
  for (const key of Object.keys(disruptions)) {
    if (disruptions[key] === undefined) delete disruptions[key];
  }
  return { ...journal, disruptions: disruptions as Disruptions };
};

/** What the journal still holds: rows not removed, host entries pending and disruptions. */
export const unresolved = (journal: Journal) => ({
  rows: journal.rows.filter((row) => row.state !== "removed"),
  host: journal.host.filter((entry) => entry.state === "pending"),
  disruptions: Object.keys(journal.disruptions),
});

export const isResolved = (journal: Journal): boolean => {
  const left = unresolved(journal);
  return left.rows.length === 0 && left.host.length === 0 && left.disruptions.length === 0;
};

/** The ids of the journal's rows of one kind that were created and not yet removed. */
export const liveIds = (journal: Journal, kind: RowKind): ReadonlyArray<string> =>
  journal.rows.flatMap((row) =>
    row.kind === kind && row.state === "created" && row.id !== undefined ? [row.id] : [],
  );

// ---------------------------------------------------------------------------
// Recovery and the checks before a delete.

export interface Listed {
  readonly id: string;
  /** The field that carries the marker: a name, or a backup's prefix. */
  readonly name: string;
}

export type Recovery =
  | { readonly action: "adopt"; readonly id: string }
  | { readonly action: "absent" }
  | { readonly action: "refuse"; readonly reason: string };

/**
 * What a successful listing says about a row whose create answer was lost:
 * one row named with its marker is the row, none means it was never
 * created, and more than one cannot be told apart.
 */
export const recoverIntent = (entry: RowEntry, listing: ReadonlyArray<Listed>): Recovery => {
  const matches = listing.filter((item) => item.name === entry.marker);
  if (matches.length === 1 && matches[0] !== undefined)
    return { action: "adopt", id: matches[0].id };
  if (matches.length === 0) return { action: "absent" };
  return {
    action: "refuse",
    reason: `${matches.length} rows are named ${entry.marker}, so none is taken over`,
  };
};

export interface Child {
  readonly kind: string;
  readonly id: string;
}

/**
 * Why a row must not be removed while these rows depend on it (a project's
 * services, a destination's backups, a server's certificates, networks and
 * schedules, a key's servers), or undefined when nothing does. Dokploy would
 * delete or detach them with it.
 */
export const cascadeRefusal = (
  what: string,
  children: ReadonlyArray<Child>,
  journal: Journal,
): string | undefined => {
  if (children.length === 0) return undefined;
  const journaled = (child: Child) => journal.rows.some((row) => row.id === child.id);
  const foreign = children.filter((child) => !journaled(child));
  if (foreign.length > 0) {
    const kinds = [...new Set(foreign.map((child) => child.kind))].join(", ");
    return `${what} holds ${foreign.length} row(s) this script did not create (${kinds}), so it is not removed`;
  }
  return `${what} still holds ${children.length} of this script's own row(s), so it is not removed yet`;
};

/**
 * Why a workload must not be deleted, or undefined: its live row must still
 * be on the journaled server, in the journaled environment.
 */
export const placementRefusal = (
  entry: RowEntry,
  live: { readonly serverId: unknown; readonly environmentId: unknown },
  journal: Journal,
): string | undefined => {
  if (entry.serverId === undefined || live.serverId !== entry.serverId) {
    return "its live row is placed on another server than the journal says";
  }
  if (!liveIds(journal, "server").includes(entry.serverId)) {
    return "its server is not one this script created";
  }
  if (entry.environmentId === undefined || live.environmentId !== entry.environmentId) {
    return "its live row is in another environment than the journal says";
  }
  return undefined;
};

// ---------------------------------------------------------------------------
// The host.

const DOKPLOY = "/etc/dokploy";

/**
 * What a row leaves on a remote host, by the paths Dokploy v0.31.4 uses
 * (`paths(true)` in packages/server/src/constants/index.ts:125-147): an
 * application's service, its directory, deployment logs and route file; a
 * Compose project's containers, volumes and networks under its project
 * label, its directory and logs; a Postgres service and its `<appName>-data`
 * volume (apps/dokploy/server/api/routers/postgres.ts:107); and a backup's
 * log directory, named for the backup's own `backup-…` app name
 * (packages/server/src/services/deployment.ts:388-404,
 * packages/server/src/db/schema/backups.ts:40-42). Removing the row leaves
 * that directory.
 */
export const hostEntriesFor = (
  kind: "application" | "compose" | "postgres" | "backup",
  appName: string,
): ReadonlyArray<Omit<HostEntry, "state">> => {
  switch (kind) {
    case "application":
      return [
        { kind: "service", name: appName },
        { kind: "path", name: `${DOKPLOY}/applications/${appName}` },
        { kind: "path", name: `${DOKPLOY}/logs/${appName}` },
        { kind: "path", name: `${DOKPLOY}/traefik/dynamic/${appName}.yml` },
      ];
    case "compose":
      return [
        { kind: "composeProject", name: appName },
        { kind: "path", name: `${DOKPLOY}/compose/${appName}` },
        { kind: "path", name: `${DOKPLOY}/logs/${appName}` },
      ];
    case "postgres":
      return [
        { kind: "service", name: appName },
        { kind: "volume", name: `${appName}-data` },
      ];
    case "backup":
      return [{ kind: "path", name: `${DOKPLOY}/logs/${appName}` }];
  }
};

const DOCKER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const USER_NAME = /^alchemy-test-[a-z0-9-]{1,19}$/;
// This script's names, and the names Dokploy generates for backups.
const OWN_NAME = new RegExp(`^(?:${REMOTE_PREFIX}|backup-)`);
const PATH_FORM =
  /^\/etc\/dokploy\/(?:applications|compose|logs)\/([A-Za-z0-9][A-Za-z0-9_.-]*)$|^\/etc\/dokploy\/traefik\/dynamic\/([A-Za-z0-9][A-Za-z0-9_.-]*)\.yml$/;

/** Why a host entry must not go into a sweep, or undefined. Only names of the expected form are removed. */
export const hostEntryRefusal = (entry: Omit<HostEntry, "state">): string | undefined => {
  switch (entry.kind) {
    case "user":
      return USER_NAME.test(entry.name) ? undefined : "a user name of another form";
    case "path": {
      const match = PATH_FORM.exec(entry.name);
      const name = match?.[1] ?? match?.[2];
      return name !== undefined && OWN_NAME.test(name) && !name.includes("..")
        ? undefined
        : "a path outside this script's directories";
    }
    default:
      return DOCKER_NAME.test(entry.name) && OWN_NAME.test(entry.name)
        ? undefined
        : "a Docker name of another form";
  }
};

/** The exit status of the host scripts when a read failed: nothing is known of what is there. */
export const HOST_READ_FAILED = 3;

/** Set `found` when `name` is a whole line of the listing; a failed listing exits. */
const inListing = (listing: string, name: string): string =>
  `out=$(${listing}) || exit ${HOST_READ_FAILED}; for n in $out; do [ "$n" = '${name}' ] && found=1; done`;

/**
 * Bash that sets `found` to 1 when the entry exists on the host and to 0
 * when a read proved it absent, and exits {@link HOST_READ_FAILED} when a
 * read failed: a Docker that does not answer, or a path that cannot be
 * looked at, is not an absent one. A dangling symlink is present.
 */
const presenceRead = (entry: Omit<HostEntry, "state">): string => {
  const { name } = entry;
  switch (entry.kind) {
    case "service":
      return `found=0; ${inListing("docker service ls --format '{{.Name}}'", name)}`;
    case "volume":
      return `found=0; ${inListing("docker volume ls -q", name)}`;
    case "composeProject":
      return [
        "found=0",
        ...["ps -aq", "volume ls -q", "network ls -q"].map(
          (type) =>
            `out=$(docker ${type} --filter 'label=com.docker.compose.project=${name}') || exit ${HOST_READ_FAILED}; [ -n "$out" ] && found=1`,
        ),
      ].join("; ");
    case "path":
      return `found=0; if [ -e '${name}' ] || [ -L '${name}' ]; then found=1; else case "$(LC_ALL=C ls -d -- '${name}' 2>&1 >/dev/null)" in *'No such file or directory'*) ;; *) exit ${HOST_READ_FAILED} ;; esac; fi`;
    case "user":
      return `found=0; getent passwd '${name}' >/dev/null; s=$?; if [ "$s" -eq 0 ]; then found=1; elif [ "$s" -ne 2 ]; then exit ${HOST_READ_FAILED}; fi`;
  }
};

/**
 * A bash script that removes exactly these host entries, then checks that
 * each is gone: it exits 1 when any is left, and {@link HOST_READ_FAILED}
 * when a check could not read. Services go first, then their task
 * containers are waited for, so their volumes can be removed. Throws when
 * an entry is not of the expected form.
 */
export const hostSweepScript = (entries: ReadonlyArray<Omit<HostEntry, "state">>): string => {
  for (const entry of entries) {
    const refused = hostEntryRefusal(entry);
    if (refused !== undefined) throw probeError(`refusing to sweep ${entry.kind}: ${refused}.`);
  }
  const names = (kind: HostKind) =>
    entries.filter((entry) => entry.kind === kind).map((entry) => entry.name);
  const label = (name: string) => `label=com.docker.compose.project=${name}`;
  const lines = ["set -u", "left=0"];
  for (const name of names("service")) {
    lines.push(
      `if docker service inspect '${name}' >/dev/null 2>&1; then docker service rm '${name}' >/dev/null; fi`,
      `for _ in $(seq 1 30); do [ -z "$(docker ps -aq --filter 'label=com.docker.swarm.service.name=${name}')" ] && break; sleep 2; done`,
    );
  }
  for (const name of names("composeProject")) {
    lines.push(
      `docker ps -aq --filter '${label(name)}' | xargs -r docker rm -f >/dev/null`,
      `docker volume ls -q --filter '${label(name)}' | xargs -r docker volume rm >/dev/null`,
      `docker network ls -q --filter '${label(name)}' | xargs -r docker network rm >/dev/null`,
    );
  }
  for (const name of names("volume")) {
    lines.push(
      `if docker volume inspect '${name}' >/dev/null 2>&1; then docker volume rm '${name}' >/dev/null; fi`,
    );
  }
  for (const name of names("path")) lines.push(`rm -rf -- '${name}'`);
  for (const name of names("user")) {
    lines.push(
      `if id -u '${name}' >/dev/null 2>&1; then userdel --remove '${name}' >/dev/null 2>&1; fi`,
    );
  }
  for (const entry of entries) lines.push(`${presenceRead(entry)}; [ "$found" = 1 ] && left=1`);
  lines.push('exit "$left"');
  return lines.join("\n");
};

/**
 * A bash script that prints, one line per entry and in order, `1` when the
 * entry exists on the host and `0` when a read proved it absent, and exits
 * {@link HOST_READ_FAILED} when a read failed. Throws when an entry is not
 * of the expected form.
 */
export const hostPresenceScript = (entries: ReadonlyArray<Omit<HostEntry, "state">>): string =>
  entries
    .map((entry) => {
      const refused = hostEntryRefusal(entry);
      if (refused !== undefined) throw probeError(`refusing to read ${entry.kind}: ${refused}.`);
      return `${presenceRead(entry)}; echo "$found"`;
    })
    .join("\n");

const userRefusal = (user: string): void => {
  const refused = hostEntryRefusal({ kind: "user", name: user });
  if (refused !== undefined) throw probeError(`refusing to use the user: ${refused}.`);
};

/**
 * A bash script that prints `free` when neither the user nor its home
 * directory exists, `taken` when either does, and exits
 * {@link HOST_READ_FAILED} when that cannot be read. Throws when the name is
 * not of the expected form.
 */
export const userFreeScript = (user: string): string => {
  userRefusal(user);
  return [
    `${presenceRead({ kind: "user", name: user })}; [ "$found" = 1 ] && { echo taken; exit 0; }`,
    `${presenceRead({ kind: "path", name: `/home/${user}` })}; [ "$found" = 1 ] && { echo taken; exit 0; }`,
    "echo free",
  ].join("\n");
};

/**
 * A bash script that adds a user who logs in with this public key and has
 * no sudo. It changes nothing, prints `exists` and exits
 * {@link HOST_READ_FAILED} when the user or its home directory already
 * exists: an account it did not add is never reused.
 */
export const addUserScript = (user: string, publicLine: string): string => {
  userRefusal(user);
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+=*$/.test(publicLine)) {
    throw probeError("refusing to add the user: the public key is not an ed25519 key line.");
  }
  return [
    "set -eu",
    `u='${user}'`,
    `if getent passwd "$u" >/dev/null || [ -e "/home/$u" ] || [ -L "/home/$u" ]; then echo exists; exit ${HOST_READ_FAILED}; fi`,
    'useradd --create-home --shell /bin/bash "$u"',
    'install -d -m 700 -o "$u" -g "$u" "/home/$u/.ssh"',
    `printf '%s\\n' '${publicLine}' > "/home/$u/.ssh/authorized_keys"`,
    'chown "$u:$u" "/home/$u/.ssh/authorized_keys"',
    'chmod 600 "/home/$u/.ssh/authorized_keys"',
  ].join("\n");
};

/** The output of {@link hostPresenceScript} for `count` entries, or undefined when it is not that. */
export const parsePresence = (
  stdout: string,
  count: number,
): ReadonlyArray<boolean> | undefined => {
  const lines = stdout.trim() === "" ? [] : stdout.trim().split("\n");
  if (lines.length !== count || !lines.every((line) => line === "0" || line === "1"))
    return undefined;
  return lines.map((line) => line === "1");
};

/**
 * Why the remote must not be set up, or undefined: the VM is dedicated to
 * these tests, so no server row at its address may exist that the journal
 * does not name.
 */
export const foreignRegistrationRefusal = (
  servers: ReadonlyArray<unknown>,
  address: string,
  journal: Journal,
): string | undefined => {
  const own = new Set(
    journal.rows.flatMap((row) => (row.kind === "server" && row.id !== undefined ? [row.id] : [])),
  );
  const foreign = servers.filter((server) => {
    if (typeof server !== "object" || server === null) return false;
    const row = server as Record<string, unknown>;
    return (
      row.ipAddress === address && !(typeof row.serverId === "string" && own.has(row.serverId))
    );
  });
  return foreign.length === 0
    ? undefined
    : `${foreign.length} server row(s) at the remote's address were not created by this script`;
};
