import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as Dokploy from "@distilled.cloud/dokploy";
import { unzipFiles } from "alchemy/Util/zip";
import { Cause, Clock, Data, Duration, Effect, Exit, Redacted, Schedule, Schema } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as ComposeApi from "../../src/api/compose.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { mutation, query, type SdkFailure } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import {
  checkDependents,
  checkProjectFiles,
  ComposeHasDependents,
  ComposeProjectFilesAtRisk,
} from "../../src/Compose.ts";
import {
  ComposeContainersUnverifiable,
  placedComposeReads,
  projectAbsence,
  projectInventory,
} from "../../src/internal/ComposeDeploy.ts";
import { drain } from "../../src/internal/DeployQueue.ts";
import { decodeMarker } from "../../src/internal/ProjectMarker.ts";
import { SERVICE_BUNDLE_LABEL } from "../../src/internal/ServiceBundle.ts";
import { markerLabel } from "../../src/internal/WorkloadMarker.ts";
import { TestTargetRefused } from "../guard.ts";
import { isTestName } from "./testRows.ts";

// What a live fixture builds, kept in a file outside the repository so a
// later run can remove it when the one that built it died, and how it is
// removed: never anything the file names but no longer is the fixture's.

/** Where live tests list what their fixtures build. */
export const LEDGER_DIR = join(homedir(), ".local/state/alchemy-dokploy/fixtures");

/** The instance a ledger was written for, as the target record names it. */
export interface LedgerTarget {
  readonly origin: string;
  readonly organizationId: string;
  readonly marker: string;
}

/** An application a fixture deployed, and where it was when its upload was recorded. */
export interface LedgerApplication {
  readonly applicationId: string;
  readonly appName: string;
  readonly projectId: string;
  readonly environmentId: string;
  /** The Service marker label the application carried then. */
  readonly marker: string;
  /** The server it runs on; `null` or left out for the Dokploy host. */
  readonly serverId?: string | null;
  /** The server it builds on when that is set apart (`buildServerId`); `null` or left out for none. */
  readonly buildServerId?: string | null;
  /** The Swarm node of its server when it was recorded; read and removed only while that node runs it. */
  readonly nodeId?: string;
  /**
   * Recorded as its create answered, before any label: the row may carry no
   * marker or a `created` marker naming its own id, and `marker` is empty.
   */
  readonly markedOnDeploy?: boolean;
}

/** A database a fixture created, recorded as its create answered, before its deploy. */
export interface LedgerDatabase {
  readonly engine: DatabaseApi.Engine;
  readonly databaseId: string;
  readonly appName: string;
  readonly environmentId: string;
  /** The data volume Dokploy keeps after the database's delete. */
  readonly volume: string;
  /** The server it runs on; `null` or left out for the Dokploy host. */
  readonly serverId?: string | null;
}

/** A Compose recorded before its delete, so that its containers are shown gone even after the row is. */
export interface LedgerCompose {
  readonly composeId: string;
  readonly appName: string;
  readonly environmentId: string;
  /** The server it runs on; `null` or left out for the Dokploy host. */
  readonly serverId?: string | null;
  /**
   * The Swarm node that ran the server when the Compose was recorded. A
   * Compose on a server is read and removed only while that node runs it,
   * and not at all without one.
   */
  readonly nodeId?: string;
  /**
   * The named volumes its file makes, recorded before its first deploy.
   * Dokploy's delete keeps them. Each is removed once the project is shown
   * gone, and only while it carries {@link VOLUME_RUN_LABEL} with `run`.
   */
  readonly volumes?: ReadonlyArray<string>;
  /** The value of {@link VOLUME_RUN_LABEL} on each of `volumes`. */
  readonly run?: string;
}

/**
 * A domain a fixture's Compose made, recorded as its create answered. The
 * cleanup lets a Compose's delete take only the domains recorded this
 * way, by id.
 */
export interface LedgerComposeDomain {
  readonly composeId: string;
  readonly domainId: string;
}

/**
 * The label a live test's Compose file puts on each named volume, with a
 * value of the test's run. A volume of that name without it is not the
 * test's, so it is never removed.
 */
export const VOLUME_RUN_LABEL = "alchemy.test.run";

/**
 * The bundle label of an upload and the server it was built on, `null` for
 * the Dokploy host. Dokploy builds an application, and unpacks its upload,
 * on `buildServerId || serverId` (`deployApplication` in
 * `services/application.ts`, `unzipDrop` in `utils/builders/drop.ts`,
 * v0.31.4), so its images are there.
 */
export interface LedgerBundle {
  readonly bundle: string;
  readonly serverId: string | null;
}

/** Where an application's images are built: `buildServerId || serverId`, `null` for the Dokploy host. */
const buildServer = (entry: LedgerApplication) => (entry.buildServerId || entry.serverId) ?? null;

/** Where a placement is, for a message. */
const where = (serverId: string | null) =>
  serverId === null ? "the Dokploy host" : `server ${serverId}`;

/** The server a placement names, `null` for the Dokploy host. */
const serverOf = (placement: DockerApi.Placement) =>
  placement._tag === "Server" ? placement.serverId : null;

/** The remote test server as the remote guard checked it. */
export interface RemoteServer {
  readonly serverId: string;
  readonly nodeId: string;
}

/** No remote test server is recorded, so none was checked. */
export class NoRemoteServer extends Data.TaggedError("NoRemoteServer")<{}> {
  override get message() {
    return "No remote test server was checked for this cleanup.";
  }
}

/**
 * The remote test server, checked when first needed, or why it cannot be
 * used: {@link NoRemoteServer} when none is recorded, or the refusal of
 * its guard.
 */
export type RemoteLookup = Effect.Effect<RemoteServer, TestTargetRefused | NoRemoteServer>;

/** No remote test server: a row on any server is refused. */
export const NO_REMOTE: RemoteLookup = Effect.fail(new NoRemoteServer());

/**
 * Whether the remote record at `recordPath` names a registered server. A
 * record that cannot be read or parsed counts as registered, so its guard
 * decides.
 */
const recordsRegisteredServer = (recordPath: string): boolean => {
  if (!existsSync(recordPath)) return false;
  try {
    const record: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
    return (
      typeof record !== "object" ||
      record === null ||
      (record as Record<string, unknown>)["serverId"] !== undefined
    );
  } catch {
    return true;
  }
};

/**
 * The remote test server a cleanup uses: `check` while the remote record
 * names a registered server, so a server that fails its guard fails
 * whatever needs it, and {@link NO_REMOTE} when there is no record or the
 * record's server is not registered yet, since no test row can be on it.
 */
export const remoteFor = (
  recordPath: string,
  check: Effect.Effect<RemoteServer, TestTargetRefused>,
): RemoteLookup => (recordsRegisteredServer(recordPath) ? check : NO_REMOTE);

/** A test row on a server the cleanup may not read or remove. Nothing of it was changed. */
export class RowOnOtherServer extends Data.TaggedError("RowOnOtherServer")<{
  readonly row: string;
  readonly serverId: string;
  /** Why, completing "which ...". */
  readonly reason: string;
}> {
  override get message() {
    return `The test row ${this.row} is on server ${this.serverId}, which ${this.reason}, so nothing was removed. Check the server, and remove the row by hand if it is a leftover.`;
  }
}

/**
 * Where a test row's Docker objects are: the Dokploy host for a row with
 * no server, the remote test server for a row on it. A row on any other
 * server fails naming the row, and so does a row on a server while the
 * remote test server does not pass its guard.
 */
export const placementOf = (
  row: string,
  serverId: string | null | undefined,
  remote: RemoteLookup,
  nodeId?: string,
): Effect.Effect<DockerApi.Placement, RowOnOtherServer> =>
  serverId === null || serverId === undefined
    ? Effect.succeed(DockerApi.LOCAL)
    : remote.pipe(
        Effect.mapError(
          (refused) =>
            new RowOnOtherServer({
              row,
              serverId,
              reason: `cannot be checked as the remote test server (${refused.message})`,
            }),
        ),
        Effect.flatMap((server) =>
          server.serverId !== serverId
            ? Effect.fail(
                new RowOnOtherServer({
                  row,
                  serverId,
                  reason: "is not the recorded remote test server",
                }),
              )
            : nodeId !== undefined && server.nodeId !== nodeId
              ? Effect.fail(
                  new RowOnOtherServer({
                    row,
                    serverId,
                    reason: `now runs the Swarm node ${server.nodeId}, not the node ${nodeId} the row was recorded on`,
                  }),
                )
              : Effect.succeed(DockerApi.onServer(server.serverId, server.nodeId)),
        ),
      );

/**
 * A test row now runs on another server than the one recorded or planned
 * for it. Nothing of it was removed.
 */
export class RowMoved extends Data.TaggedError("RowMoved")<{
  readonly row: string;
  readonly recorded: string | null;
  readonly live: string | null;
  /** The ledger that recorded it, if one did. */
  readonly path?: string;
}> {
  override get message() {
    const source = this.path === undefined ? "" : ` in ${this.path}`;
    return `The test row ${this.row} was recorded${source} on ${where(this.recorded)} and is now on ${where(this.live)}, so nothing of it was removed. Its Docker objects may be on either; check both and remove them by hand.`;
  }
}

/**
 * A test row is no longer in the environment, or under the app name, the
 * sweep planned to remove it from. Nothing of it was removed.
 */
export class RowChanged extends Data.TaggedError("RowChanged")<{
  readonly row: string;
}> {
  override get message() {
    return `The test row ${this.row} is no longer in the environment, or under the app name, it was planned to be removed with, so nothing of it was removed. Check it, and remove it by hand if it is a leftover.`;
  }
}

/**
 * A test application's Swarm service could not be shown absent or its own
 * right before its row's delete, so the row was not deleted.
 */
export class ServiceUnverified extends Data.TaggedError("ServiceUnverified")<{
  readonly row: string;
  readonly reason: string;
}> {
  override get message() {
    return `The Swarm service of test row ${this.row} could not be shown absent or its own (${this.reason}), so the row was not deleted. Check the service where the row runs, and remove the row by hand if it is a leftover.`;
  }
}

/** A test workload's deploy still runs, so its row was not deleted. Its record is kept. */
export class StillDeploying extends Data.TaggedError("StillDeploying")<{
  readonly row: string;
  readonly kind: "database" | "Compose";
}> {
  override get message() {
    return `A deploy of the test ${this.kind} ${this.row} still runs, so its row was not deleted: the deploy could bring its service or containers up again once the row is gone. Its record is kept, and a later sweep removes it once the deploy has ended.`;
  }
}

/** A test Compose that is not a plain Docker Compose project, such as a stack. It was kept. */
export class ComposeTypeRefused extends Data.TaggedError("ComposeTypeRefused")<{
  readonly composeId: string;
  readonly appName: string;
  readonly composeType: string;
}> {
  override get message() {
    return `The test Compose ${this.composeId} (${this.appName}) is of type ${this.composeType}, and the cleanup can show only a docker-compose project's containers gone, so it was not deleted. Remove it, and its services, by hand.`;
  }
}

/** What a live fixture builds on one target. It holds no secret. */
interface Ledger {
  readonly target: LedgerTarget;
  /**
   * Set on a ledger the sweep writes from what it found. Such a ledger
   * never shows what a create made: the sweep takes that only from the
   * ledgers written as each create answered.
   */
  readonly discovery?: true;
  readonly applications: ReadonlyArray<LedgerApplication>;
  readonly databases: ReadonlyArray<LedgerDatabase>;
  readonly composes: ReadonlyArray<LedgerCompose>;
  readonly composeDomains: ReadonlyArray<LedgerComposeDomain>;
  /** The bundle label of each upload, recorded before it was sent, with where it was built. */
  readonly bundles: ReadonlyArray<LedgerBundle>;
}

/** A ledger file a live test keeps up to date while its fixture builds. */
export interface FixtureLedger {
  readonly path: string;
  /**
   * Add entries; the file is replaced at once when that changes it. An
   * application already listed as built elsewhere throws, adding nothing.
   */
  readonly add: (entries: {
    readonly applications?: ReadonlyArray<LedgerApplication>;
    readonly databases?: ReadonlyArray<LedgerDatabase>;
    readonly composes?: ReadonlyArray<LedgerCompose>;
    readonly composeDomains?: ReadonlyArray<LedgerComposeDomain>;
    readonly bundles?: ReadonlyArray<LedgerBundle>;
  }) => void;
}

/** Replace the file at `path` with `text`, mode 0600, so a kill leaves the old file or the new one. */
const replaceFile = (path: string, text: string) => {
  const sibling = `${path}.${process.pid}.tmp`;
  writeFileSync(sibling, text, { mode: 0o600 });
  chmodSync(sibling, 0o600);
  renameSync(sibling, path);
};

/**
 * Write the ledger `name` in `dir` for `target`, empty, before the
 * fixture builds anything, or before the sweep removes what it found, with
 * `discovery`.
 */
export const createLedger = (
  dir: string,
  name: string,
  target: LedgerTarget,
  options: { readonly discovery?: boolean } = {},
): FixtureLedger => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${name}.json`);
  let ledger: Ledger = {
    target,
    ...(options.discovery === true ? { discovery: true as const } : {}),
    applications: [],
    databases: [],
    composes: [],
    composeDomains: [],
    bundles: [],
  };
  let written = JSON.stringify(ledger, null, 2);
  replaceFile(path, written);
  // The images of an application are cleaned up only where its recorded
  // entry says it builds, so an upload built anywhere else is refused.
  const checkBuilds = (added: ReadonlyArray<LedgerApplication>) => {
    for (const entry of added) {
      const known = ledger.applications.find((row) => row.applicationId === entry.applicationId);
      if (known !== undefined && buildServer(known) !== buildServer(entry)) {
        throw new Error(
          `The fixture ledger ${path} records application ${entry.applicationId} as built on ${where(buildServer(known))}, and it now builds on ${where(buildServer(entry))}, whose images the cleanup would not remove, so the upload is not recorded or sent.`,
        );
      }
    }
  };
  const newOnly = <A>(
    known: ReadonlyArray<A>,
    added: ReadonlyArray<A>,
    key: (entry: A) => string,
  ) => {
    const keys = new Set(known.map(key));
    return [
      ...known,
      ...added.filter((entry) => {
        if (keys.has(key(entry))) return false;
        keys.add(key(entry));
        return true;
      }),
    ];
  };
  return {
    path,
    add: (entries) => {
      checkBuilds(entries.applications ?? []);
      ledger = {
        ...ledger,
        applications: newOnly(
          ledger.applications,
          entries.applications ?? [],
          (entry) => entry.applicationId,
        ),
        databases: newOnly(ledger.databases, entries.databases ?? [], (entry) => entry.databaseId),
        composes: newOnly(ledger.composes, entries.composes ?? [], (entry) => entry.composeId),
        composeDomains: newOnly(
          ledger.composeDomains,
          entries.composeDomains ?? [],
          (entry) => entry.domainId,
        ),
        bundles: newOnly(
          ledger.bundles,
          entries.bundles ?? [],
          (entry) => `${entry.bundle}@${entry.serverId}`,
        ),
      };
      const text = JSON.stringify(ledger, null, 2);
      if (text === written) return;
      replaceFile(path, text);
      written = text;
    },
  };
};

const LedgerFile = Schema.Struct({
  target: Schema.Struct({
    origin: Schema.String,
    organizationId: Schema.String,
    marker: Schema.String,
  }),
  discovery: Schema.optional(Schema.Literal(true)),
  applications: Schema.Array(
    Schema.Struct({
      applicationId: Schema.String,
      appName: Schema.String,
      projectId: Schema.String,
      environmentId: Schema.String,
      marker: Schema.String,
      serverId: Schema.optional(Schema.NullOr(Schema.String)),
      buildServerId: Schema.optional(Schema.NullOr(Schema.String)),
      nodeId: Schema.optional(Schema.String),
      markedOnDeploy: Schema.optional(Schema.Boolean),
    }),
  ),
  // A ledger written before databases were recorded lists none.
  databases: Schema.optional(
    Schema.Array(
      Schema.Struct({
        engine: Schema.Literals(DatabaseApi.ENGINES),
        databaseId: Schema.String,
        appName: Schema.String,
        environmentId: Schema.String,
        volume: Schema.String,
        serverId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  composes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        composeId: Schema.String,
        appName: Schema.String,
        environmentId: Schema.String,
        serverId: Schema.optional(Schema.NullOr(Schema.String)),
        nodeId: Schema.optional(Schema.String),
        volumes: Schema.optional(Schema.Array(Schema.String)),
        run: Schema.optional(Schema.String),
      }),
    ),
  ),
  composeDomains: Schema.optional(
    Schema.Array(Schema.Struct({ composeId: Schema.String, domainId: Schema.String })),
  ),
  // A ledger written before bundles carried their server lists bare labels,
  // all built on the Dokploy host.
  bundles: Schema.Array(
    Schema.Union([
      Schema.String,
      Schema.Struct({ bundle: Schema.String, serverId: Schema.NullOr(Schema.String) }),
    ]),
  ),
});

/** A ledger file that is not a ledger, as a write cut short could leave one. It is kept. */
export class LedgerUnreadable extends Data.TaggedError("LedgerUnreadable")<{
  readonly path: string;
}> {
  override get message() {
    return `The fixture ledger ${this.path} cannot be read as a ledger, so nothing it may list was removed. Check what it lists, remove that by hand, then delete the file.`;
  }
}

/** The ledger at `path`, or {@link LedgerUnreadable}. */
const readLedger = (path: string) =>
  Effect.try({
    try: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
    catch: () => new LedgerUnreadable({ path }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(LedgerFile)),
    Effect.mapError(() => new LedgerUnreadable({ path })),
    Effect.map((file): Ledger => ({
      target: file.target,
      ...(file.discovery === true ? { discovery: true as const } : {}),
      applications: file.applications,
      databases: file.databases ?? [],
      composes: file.composes ?? [],
      composeDomains: file.composeDomains ?? [],
      bundles: file.bundles.map((entry) =>
        typeof entry === "string" ? { bundle: entry, serverId: null } : entry,
      ),
    })),
  );

/** The ledger files in `dir`, in name order. */
const ledgerPaths = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .toSorted()
        .map((file) => join(dir, file))
    : [];

/** The name the sweep gives the ledger it writes, in every revision of it. */
const SWEEP_LEDGER = /^sweep-\d+-\d+\.json$/;

/**
 * Whether `ledger`, read at `path`, is one the sweep wrote: one flagged
 * {@link Ledger.discovery}, or one named as the sweep names its ledgers,
 * as an earlier revision of the sweep wrote them without the flag.
 */
const sweptLedger = (path: string, ledger: Ledger) =>
  ledger.discovery === true || SWEEP_LEDGER.test(basename(path));

/** What a ledger written as a create answered recorded of a Compose, with the ledger's path. */
export interface ComposeCreateRecord extends LedgerCompose {
  readonly path: string;
}

/**
 * Why the create records `records` do not show that the Compose `row`,
 * found on the Swarm node `nodeId` of its server, is the one a fixture
 * made there, or `undefined` when each matches its app name,
 * environment, server and node.
 */
export const createRecordGap = (
  row: {
    readonly appName: string;
    readonly environmentId: string;
    readonly serverId: string | null;
  },
  nodeId: string,
  records: ReadonlyArray<ComposeCreateRecord>,
) => {
  if (records.length === 0) return "no fixture ledger written as its create answered records";
  for (const record of records) {
    const recorded = `its create recorded in ${record.path}`;
    if (record.appName !== row.appName) {
      return `has the app name ${row.appName}, not ${record.appName} as ${recorded}`;
    }
    if (record.environmentId !== row.environmentId) {
      return `is in the environment ${row.environmentId}, not ${record.environmentId} as ${recorded}`;
    }
    if ((record.serverId ?? null) !== row.serverId) {
      return `is on server ${row.serverId}, not ${record.serverId ?? "the Dokploy host"} as ${recorded}`;
    }
    if (record.nodeId === undefined) return `has no Swarm node in ${recorded}`;
    if (record.nodeId !== nodeId) {
      return `now runs the Swarm node ${nodeId}, not the node ${record.nodeId} of ${recorded}`;
    }
  }
  return undefined;
};

/**
 * The create records of each Compose in the ledgers of `target` in `dir`
 * written as a create answered, by its id, and the domains they record
 * for it. A ledger the sweep wrote ({@link sweptLedger}), flagged or
 * not, records no create, and a ledger that cannot be read is left to
 * {@link cleanLedgersIn}, which fails on it.
 */
export const composeCreateRecords = (dir: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const records = new Map<string, Array<ComposeCreateRecord>>();
    const domains = new Map<string, Array<string>>();
    for (const path of ledgerPaths(dir)) {
      const ledger = yield* Effect.option(readLedger(path));
      if (ledger._tag === "None" || !sameTarget(ledger.value.target, target)) continue;
      if (sweptLedger(path, ledger.value)) continue;
      for (const entry of ledger.value.composes) {
        records.set(entry.composeId, [...(records.get(entry.composeId) ?? []), { ...entry, path }]);
      }
      for (const { composeId, domainId } of ledger.value.composeDomains) {
        domains.set(composeId, [...(domains.get(composeId) ?? []), domainId]);
      }
    }
    return { records, domains };
  });

/**
 * Where each row that a readable ledger of `target` in `dir` lists was
 * recorded to run, by the row's id, with the ledger's path. A ledger that
 * cannot be read is left to {@link cleanLedgersIn}, which fails on it.
 */
export const recordedPlacements = (dir: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const recorded = new Map<
      string,
      { readonly path: string; readonly serverId: string | null; readonly nodeId?: string }
    >();
    for (const path of ledgerPaths(dir)) {
      const ledger = yield* Effect.option(readLedger(path));
      if (ledger._tag === "None" || !sameTarget(ledger.value.target, target)) continue;
      const { applications, databases, composes } = ledger.value;
      for (const [id, serverId, nodeId] of [
        ...applications.map(
          (entry) => [entry.applicationId, entry.serverId, entry.nodeId] as const,
        ),
        ...databases.map((entry) => [entry.databaseId, entry.serverId, undefined] as const),
        ...composes.map((entry) => [entry.composeId, entry.serverId, entry.nodeId] as const),
      ]) {
        recorded.set(id, {
          path,
          serverId: serverId ?? null,
          ...(nodeId === undefined ? {} : { nodeId }),
        });
      }
    }
    return recorded;
  });

const sameTarget = (a: LedgerTarget, b: LedgerTarget) =>
  a.origin === b.origin && a.organizationId === b.organizationId && a.marker === b.marker;

/** An application or database a ledger lists is no longer the fixture's to remove. It was not changed. */
export class LedgerCleanupRefused extends Data.TaggedError("LedgerCleanupRefused")<{
  readonly path: string;
  readonly applicationId?: string;
  readonly databaseId?: string;
  readonly composeId?: string;
  readonly reason: string;
}> {
  override get message() {
    const what =
      this.databaseId !== undefined
        ? `database ${this.databaseId}`
        : this.composeId !== undefined
          ? `Compose ${this.composeId}`
          : `application ${this.applicationId}`;
    return `The fixture ledger ${this.path} lists ${what}, which ${this.reason}, so it was not removed and the ledger is kept. Check it, remove it by hand if it is a leftover, then delete the file.`;
  }
}

/** A fixture's cleanup did not finish; its ledger stays for the next sweep. */
export class LedgerCleanupFailed extends Data.TaggedError("LedgerCleanupFailed")<{
  readonly path: string;
  readonly cause: string;
}> {
  override get message() {
    return `The cleanup of the fixtures listed in ${this.path} failed (${this.cause}). The ledger is kept; the next live run cleans it up.`;
  }
}

/** Ledgers the sweep could not clean up, each kept. The sweep's other steps ran. */
export class LedgersNotCleaned extends Data.TaggedError("LedgersNotCleaned")<{
  readonly failures: ReadonlyArray<string>;
}> {
  override get message() {
    return `Some fixture ledgers were kept: ${this.failures.join(" ")}`;
  }
}

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : String(error);

/** How long the drain waits for an application's deploy jobs, by the wall clock. */
export const DRAIN_TIMEOUT = "4 minutes";

/** How long the drain waits for an application's Swarm service to go, by the wall clock. */
const SERVICE_GONE_TIMEOUT = "2 minutes";

/** Wait until Dokploy's deploy queue holds no job of the application, interrupting a stalled read. */
const drainJobs = (applicationId: string) =>
  DeploymentApi.queue().pipe(
    Effect.flatMap((jobs) =>
      jobs.some((job) => job.data.applicationId === applicationId)
        ? Effect.fail("queued" as const)
        : Effect.void,
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "queued",
    }),
    Effect.timeout(DRAIN_TIMEOUT),
  );

/**
 * Wait until the application's Swarm service is shown gone, interrupting a
 * stalled read. A service of its name that another workload owns fails at
 * once: nothing is waited for on it.
 */
const serviceGone = (
  application: { readonly applicationId: string; readonly appName: string },
  placement: DockerApi.Placement,
) =>
  DockerApi.resolveService(
    {
      applicationId: application.applicationId,
      appName: application.appName,
      neverDeployed: false,
    },
    placement,
  ).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Absent" ? Effect.void : Effect.fail("present" as const),
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "present",
    }),
    Effect.timeout(SERVICE_GONE_TIMEOUT),
  );

/** Where a workload row is: what its read right before its delete is compared with. */
interface Identity {
  readonly appName: string;
  readonly environmentId: string;
  /** `null` or left out for the Dokploy host. */
  readonly serverId?: string | null;
}

const IdentityFields = {
  appName: Schema.String,
  environmentId: Schema.String,
  serverId: Schema.NullOr(Schema.String),
};

/** Why the row read as `live` is not the one `expected` describes, or `undefined`. */
const changed = (expected: Identity, live: Identity) =>
  live.appName !== expected.appName || live.environmentId !== expected.environmentId
    ? "is no longer in the environment it was recorded in"
    : (live.serverId ?? null) !== (expected.serverId ?? null)
      ? "is no longer on the server it was recorded on"
      : undefined;

/**
 * Fail unless the row `row`, read as `live` right before its delete, is
 * still where the sweep planned it: on `placement`, else
 * {@link RowMoved}, and in its environment under its app name, else
 * {@link RowChanged}.
 */
const stillPlanned = (
  row: string,
  planned: Identity,
  placement: DockerApi.Placement,
  live: Identity,
): Effect.Effect<void, RowMoved | RowChanged> =>
  (live.serverId ?? null) !== serverOf(placement)
    ? Effect.fail(new RowMoved({ row, recorded: serverOf(placement), live: live.serverId ?? null }))
    : live.appName !== planned.appName || live.environmentId !== planned.environmentId
      ? Effect.fail(new RowChanged({ row }))
      : Effect.void;

/** An application's place, read right before its delete; `undefined` once its row is gone. */
const applicationNow = (applicationId: string) =>
  Dokploy.application.getApplication({ applicationId }).pipe(
    query(
      "application.one",
      Schema.Struct(IdentityFields),
      ApplicationApi.missingApplication(applicationId),
    ),
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

/**
 * Fail unless the application's Swarm service, resolved where `placement`
 * says it runs, is absent or its own: named for it and labelled with its
 * id, and, when a `serviceId` was recorded, that exact service. One
 * another workload owns fails with `ServiceOwnershipUnclear`, and one
 * that could not be checked, or found under another id than the recorded
 * one, as a service made again from the same row is, with
 * {@link ServiceUnverified}.
 */
const serviceAbsentOrOwned = (
  application: {
    readonly applicationId: string;
    readonly appName: string;
    readonly serviceId?: string;
  },
  placement: DockerApi.Placement,
) =>
  DockerApi.resolveService(
    {
      applicationId: application.applicationId,
      appName: application.appName,
      neverDeployed: false,
      ...(application.serviceId === undefined ? {} : { serviceId: application.serviceId }),
    },
    placement,
  ).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Unverifiable"
        ? Effect.fail(
            new ServiceUnverified({ row: application.applicationId, reason: resolved.reason }),
          )
        : resolved._tag === "Found" &&
            application.serviceId !== undefined &&
            resolved.service.id !== application.serviceId
          ? Effect.fail(
              new ServiceUnverified({
                row: application.applicationId,
                reason: `the service of its name is ${resolved.service.id}, not the recorded ${application.serviceId}`,
              }),
            )
          : Effect.void,
    ),
  );

/**
 * Take an application down for good: let its queued and running jobs
 * finish, since a running build can still create the Swarm service after
 * the row is gone, then read the row again and delete it, and wait until
 * the service is gone. Each wait has its own wall-clock bound. The service
 * is read where `placement` says the application runs. A row that by
 * then runs anywhere else, or is in another environment or under another
 * app name than `application` names, as a change during the drain leaves
 * it, fails as {@link stillPlanned} decides, before the delete. So does a
 * service of its name that is not shown absent or its own there, or that
 * is not the service `serviceId` records when one is given
 * ({@link serviceAbsentOrOwned}), since Dokploy's delete removes the
 * service of that name whoever owns it
 * (`apps/dokploy/server/api/routers/application.ts:397`).
 */
export const removeApplication = (
  application: Identity & { readonly applicationId: string; readonly serviceId?: string },
  placement: DockerApi.Placement = DockerApi.LOCAL,
) =>
  drainJobs(application.applicationId).pipe(
    Effect.andThen(applicationNow(application.applicationId)),
    Effect.flatMap((live) =>
      live === undefined
        ? Effect.void
        : stillPlanned(application.applicationId, application, placement, live).pipe(
            Effect.andThen(serviceAbsentOrOwned(application, placement)),
            Effect.andThen(
              ApplicationApi.remove(application.applicationId).pipe(
                Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
              ),
            ),
          ),
    ),
    Effect.andThen(serviceGone(application, placement)),
  );

/**
 * Whether the application the ledger at `path` lists still exists, failing
 * with {@link LedgerCleanupRefused} unless it is still in the environment
 * and the test project it was recorded in, on the server it was recorded
 * on, carries the marker recorded (or, for one recorded as its create
 * answered, no marker or the created marker of its own id) and has no
 * Swarm service of its name that
 * another workload owns where `placement` says it runs.
 */
const stillTheFixtures = (path: string, entry: LedgerApplication, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, applicationId: entry.applicationId, reason }));
    const live = yield* ApplicationApi.serviceDetail(entry.applicationId).pipe(
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
    );
    if (live !== undefined) {
      if (
        live.appName !== entry.appName ||
        live.environmentId !== entry.environmentId ||
        live.environment.projectId !== entry.projectId
      ) {
        return yield* refuse("is no longer in the environment it was recorded in");
      }
      if ((live.serverId ?? null) !== (entry.serverId ?? null)) {
        return yield* refuse("is no longer on the server it was recorded on");
      }
      const project = (yield* ProjectApi.all()).find((row) => row.projectId === entry.projectId);
      if (project === undefined || !isTestName(project.name)) {
        return yield* refuse("is no longer in a test project");
      }
      const label = markerLabel(live.labelsSwarm);
      if (entry.markedOnDeploy === true) {
        const marker = label === undefined ? undefined : decodeMarker(label);
        if (
          label !== undefined &&
          (marker?.origin !== "created" || marker.projectId !== entry.applicationId)
        ) {
          return yield* refuse("carries a marker other than the created marker of its own id");
        }
      } else if (label !== entry.marker) {
        return yield* refuse("no longer carries the fixture's Service marker");
      }
    }
    const resolved = yield* DockerApi.resolveService(
      { applicationId: entry.applicationId, appName: entry.appName, neverDeployed: false },
      placement,
    ).pipe(
      Effect.catchTag("Dokploy.ServiceOwnershipUnclear", () =>
        refuse("has a Swarm service of its name that another workload owns"),
      ),
    );
    if (resolved._tag === "Unverifiable") {
      return yield* refuse("has a Swarm service that could not be shown to be its own");
    }
    return live !== undefined;
  });

/**
 * Remove an application the ledger at `path` lists, checked as
 * {@link stillTheFixtures} checks it before the drain and again after it.
 * Then its row is read once more, with nothing read between that and the
 * delete, and must still be where it was recorded.
 */
const removeListed = (path: string, entry: LedgerApplication, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    yield* stillTheFixtures(path, entry, placement);
    yield* drainJobs(entry.applicationId);
    if (yield* stillTheFixtures(path, entry, placement)) {
      const live = yield* applicationNow(entry.applicationId);
      if (live !== undefined) {
        const reason = changed(entry, live);
        if (reason !== undefined) {
          return yield* new LedgerCleanupRefused({
            path,
            applicationId: entry.applicationId,
            reason,
          });
        }
        yield* ApplicationApi.remove(entry.applicationId).pipe(
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
        );
      }
    }
    yield* serviceGone(entry, placement);
  });

/**
 * Whether the database the ledger at `path` lists still exists, failing
 * with {@link LedgerCleanupRefused} unless it still has the recorded name
 * and environment, in a test project, and carries no label or the created
 * marker of its own id.
 */
const stillTheFixturesDatabase = (path: string, entry: LedgerDatabase) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, databaseId: entry.databaseId, reason }));
    const live = yield* DatabaseApi.one(entry.engine, entry.databaseId).pipe(
      Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.undefined),
    );
    if (live === undefined) return false;
    if (live.appName !== entry.appName || live.environmentId !== entry.environmentId) {
      return yield* refuse("is no longer in the environment it was recorded in");
    }
    if ((live.serverId ?? null) !== (entry.serverId ?? null)) {
      return yield* refuse("is no longer on the server it was recorded on");
    }
    const project = (yield* ProjectApi.all()).find(
      (row) => row.projectId === live.environment.projectId,
    );
    if (project === undefined || !isTestName(project.name)) {
      return yield* refuse("is no longer in a test project");
    }
    const value = markerLabel(live.labelsSwarm);
    const marker = value === undefined ? undefined : decodeMarker(value);
    if (
      value !== undefined &&
      (marker?.origin !== "created" || marker.projectId !== entry.databaseId)
    ) {
      return yield* refuse("carries another marker than its own");
    }
    return true;
  });

/**
 * A line of `docker volume ls --format '{{json .}}'` as Dokploy answers it,
 * with the labels in Docker's text form, `key=value,key=value`, not a map
 * (`getVolumes` in `P/services/docker-volume.ts:8-18,23-37`, Dokploy
 * v0.31.4).
 */
const VolumeLine = Schema.Struct({
  Name: Schema.String,
  Labels: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * The volume `infra/remote-witness.sh` keeps on the remote test server,
 * labelled {@link WITNESS_LABEL}`=true`. A listing of that server's
 * volumes counts as answered only when it shows this one with that label,
 * and no cleanup removes a volume of this name.
 */
export const WITNESS_VOLUME = "alchemy-test-volume-witness";

/** The label `infra/remote-witness.sh` gives {@link WITNESS_VOLUME}, with the value `true`. */
export const WITNESS_LABEL = "alchemy-dokploy.test-witness";

/** The labels of a volume listing's line, from Docker's text form `key=value,key=value`. */
const listedLabels = (text: string | null | undefined) =>
  new Map(
    (text ?? "")
      .split(",")
      .filter((pair) => pair !== "")
      .map((pair) => {
        const at = pair.indexOf("=");
        return at < 0 ? ([pair, ""] as const) : ([pair.slice(0, at), pair.slice(at + 1)] as const);
      }),
  );

/** Whether a volume listing's line is {@link WITNESS_VOLUME} with its label. */
const isWitness = (line: typeof VolumeLine.Type) =>
  line.Name === WITNESS_VOLUME && listedLabels(line.Labels).get(WITNESS_LABEL) === "true";

/** How to bring back the witness volume, for a message. */
const RESTORE_WITNESS = `If the server can be reached, run infra/remote-witness.sh to restore the witness volume ${WITNESS_VOLUME} there, then run the cleanup again.`;

/**
 * Dokploy listed the Docker volumes of a server without
 * {@link WITNESS_VOLUME} carrying {@link WITNESS_LABEL}, as it lists none
 * when it cannot reach the server over SSH, so nothing can be concluded
 * from the listing.
 */
export class RemoteVolumeListEmpty extends Data.TaggedError("RemoteVolumeListEmpty")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy listed the Docker volumes on server ${this.serverId} without the witness volume ${WITNESS_VOLUME} labelled ${WITNESS_LABEL}=true, as it does when it cannot reach the server over SSH, so no volume could be shown gone. ${RESTORE_WITNESS}`;
  }
}

/**
 * A listing of a server's volumes did not run between two reads of its
 * recorded Swarm node within {@link DockerApi.BRACKET_BUDGET}
 * ({@link DockerApi.bracketed}), so it may come from another machine or
 * from a server that dropped in between, and nothing can be concluded.
 */
export class RemoteVolumeUnproven extends Data.TaggedError("RemoteVolumeUnproven")<{
  readonly serverId: string;
  readonly nodeId: string;
}> {
  override get message() {
    return `The volumes on server ${this.serverId} could not be read between two reads of its Swarm node ${this.nodeId}: the server did not answer, or reports another node, so no volume could be shown gone.`;
  }
}

/**
 * The volumes Docker lists where `placement` says, read once. Dokploy
 * answers `[]` when Docker fails, so an empty list proves nothing, and on
 * a server only a listing that shows {@link WITNESS_VOLUME} with its label
 * counts: another fails with {@link RemoteVolumeListEmpty}. Read it again
 * with {@link untilWitnessed}.
 */
const volumeNames = (placement: DockerApi.Placement) =>
  Dokploy.dockerVolume.getDockerVolumes({ ...DockerApi.serverField(placement) }).pipe(
    query("dockerVolume.getVolumes", Schema.Array(VolumeLine)),
    Effect.flatMap(
      (lines): Effect.Effect<Set<string>, RemoteVolumeListEmpty | "VolumeListEmpty"> => {
        const names = new Set(lines.map((line) => line.Name));
        if (placement._tag === "Server") {
          return lines.some(isWitness)
            ? Effect.succeed(names)
            : Effect.fail(new RemoteVolumeListEmpty({ serverId: placement.serverId }));
        }
        return names.size > 0 ? Effect.succeed(names) : Effect.fail("VolumeListEmpty" as const);
      },
    ),
  );

/** How long a cleanup reads a server's volumes again until a listing shows the witness, from its first read. */
const WITNESS_WITHIN = Duration.seconds(10);

/** How long a cleanup waits between two reads of a server's volumes. */
const WITNESS_SPACING = Duration.seconds(2);

/**
 * Run `observe`, a whole observation of a server's volumes with the node
 * reads around it, again every {@link WITNESS_SPACING} while it fails
 * with {@link RemoteVolumeListEmpty} or {@link RemoteVolumeUnproven}, until
 * {@link WITNESS_WITHIN} has passed on the clock since the first. The
 * last such failure is the result: a missing witness stays apart from a
 * node that was not shown.
 */
const untilWitnessed = <A, E, R>(observe: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(WITNESS_WITHIN);
    while (true) {
      const result = yield* Effect.result(observe);
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      const unanswered =
        error instanceof RemoteVolumeListEmpty || error instanceof RemoteVolumeUnproven;
      const next = (yield* Clock.currentTimeMillis) + Duration.toMillis(WITNESS_SPACING);
      if (!unanswered || next > deadline) return yield* Effect.fail(error);
      yield* Effect.sleep(WITNESS_SPACING);
    }
  });

/** Remove the volume `volumeName` where `placement` says, never {@link WITNESS_VOLUME}. */
const removeVolume = (volumeName: string, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    if (volumeName === WITNESS_VOLUME) return yield* Effect.fail("WitnessVolume" as const);
    yield* Dokploy.dockerVolume.removeDockerVolume({
      volumeName,
      ...DockerApi.serverField(placement),
    });
  });

/**
 * Finish a database whose row is gone or was just deleted: read it again
 * to confirm the row is gone, since Dokploy answers a remove whose steps
 * failed as one that worked, wait until its Swarm service is shown gone,
 * then remove its recorded data volume. Dokploy's remove catches the
 * error of taking the service down and deletes the row anyway
 * (`removeService` in `utils/docker/utils.ts`, `routers/postgres.ts`,
 * v0.31.4), and a service scaled to zero holds no volume, so the volume
 * goes only once the service is shown gone. Docker refuses that until the
 * service's last container is gone, so it is retried for a minute. A
 * volume list read again afterwards must not show it. Its service and
 * volume are read where `placement` says the database ran.
 */
const databaseGone = (entry: LedgerDatabase, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    const left = yield* DatabaseApi.one(entry.engine, entry.databaseId).pipe(
      Effect.as(true),
      Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.succeed(false)),
    );
    if (left) return yield* Effect.fail("DatabaseLeft" as const);
    yield* DockerApi.resolveService(
      {
        applicationId: entry.databaseId,
        appName: entry.appName,
        workload: entry.engine,
        neverDeployed: false,
      },
      placement,
    ).pipe(
      Effect.flatMap((resolved) =>
        resolved._tag === "Absent" ? Effect.void : Effect.fail("present" as const),
      ),
      Effect.retry({
        schedule: Schedule.spaced("2 seconds"),
        while: (error) => error === "present",
      }),
      Effect.timeout(SERVICE_GONE_TIMEOUT),
    );
    if ((yield* untilWitnessed(volumeNames(placement))).has(entry.volume)) {
      yield* removeVolume(entry.volume, placement).pipe(
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 60,
          while: (error) => error !== "WitnessVolume",
        }),
      );
    }
    if ((yield* untilWitnessed(volumeNames(placement))).has(entry.volume)) {
      return yield* Effect.fail("VolumeLeft" as const);
    }
  });

/** Each engine's `one`, read for a database's place and deploy status only. */
const DATABASE_READS: Record<
  DatabaseApi.Engine,
  (id: string) => Effect.Effect<unknown, SdkFailure, Dokploy.DokployOpContext>
> = {
  postgres: (postgresId) => Dokploy.postgres.getPostgres({ postgresId }),
  mysql: (mysqlId) => Dokploy.mysql.getMysql({ mysqlId }),
  mariadb: (mariadbId) => Dokploy.mariadb.getMariadb({ mariadbId }),
  mongo: (mongoId) => Dokploy.mongo.getMongo({ mongoId }),
  redis: (redisId) => Dokploy.redis.getRedis({ redisId }),
};

const DatabaseNow = Schema.Struct({ ...IdentityFields, applicationStatus: Schema.String });

/** How long a database's running deploy is waited for before its delete, by the wall clock. */
const DEPLOY_SETTLE_TIMEOUT = "2 minutes";

/**
 * A database's place, read once no deploy of it runs, or `undefined` once
 * its row is gone. A deploy sets the row's `applicationStatus` to
 * `running` until it ends, and builds the service from the row it read
 * when it began, so a delete meanwhile leaves a service that the deploy
 * may still create (`deployPostgres` in `services/postgres.ts`, and each
 * engine's own, v0.31.4). The row is read again every two seconds; one
 * still `running` after {@link DEPLOY_SETTLE_TIMEOUT} fails with
 * {@link StillDeploying}. The read that shows it settled is the one its
 * delete follows.
 */
const settledDatabase = (entry: LedgerDatabase) =>
  DATABASE_READS[entry.engine](entry.databaseId).pipe(
    query(
      `${entry.engine}.one`,
      DatabaseNow,
      DatabaseApi.missingDatabase(entry.engine, entry.databaseId),
    ),
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.undefined),
    Effect.flatMap((live) =>
      live?.applicationStatus === "running"
        ? Effect.fail("deploying" as const)
        : Effect.succeed(live),
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "deploying",
    }),
    Effect.timeoutOrElse({
      duration: DEPLOY_SETTLE_TIMEOUT,
      orElse: () => Effect.fail("deploying" as const),
    }),
    Effect.mapError((error) =>
      error === "deploying"
        ? new StillDeploying({ row: entry.databaseId, kind: "database" })
        : error,
    ),
  );

/**
 * Remove a database the ledger at `path` lists, checked as
 * {@link stillTheFixturesDatabase} checks it. Then its row is read as
 * {@link settledDatabase} reads it, with nothing read between that and the
 * delete, and must still be where it was recorded. Then it is finished as
 * {@link databaseGone} does where `placement` says it runs.
 */
const removeListedDatabase = (
  path: string,
  entry: LedgerDatabase,
  placement: DockerApi.Placement,
) =>
  Effect.gen(function* () {
    if (yield* stillTheFixturesDatabase(path, entry)) {
      const live = yield* settledDatabase(entry);
      if (live !== undefined) {
        const reason = changed(entry, live);
        if (reason !== undefined) {
          return yield* new LedgerCleanupRefused({ path, databaseId: entry.databaseId, reason });
        }
        yield* DatabaseApi.remove(entry.engine, entry.databaseId).pipe(
          Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.void),
        );
      }
    }
    yield* databaseGone(entry, placement);
  });

/**
 * Remove a database the sweep found in a test project and recorded in a
 * ledger first. Its row is read again right before the delete, as
 * {@link settledDatabase} reads it, and must still be where the sweep
 * planned it (see {@link stillPlanned}). Then it is finished as
 * {@link databaseGone} does.
 */
export const removeSweptDatabase = (entry: LedgerDatabase, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    const live = yield* settledDatabase(entry);
    if (live !== undefined) {
      yield* stillPlanned(entry.databaseId, entry, placement, live);
      yield* DatabaseApi.remove(entry.engine, entry.databaseId).pipe(
        Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.void),
      );
    }
    yield* databaseGone(entry, placement);
  });

/**
 * The suffix Dokploy appends to the app name of every Compose it creates:
 * `-` and six of `[a-z0-9]` (`buildAppName` in `db/schema/utils.ts` with
 * `generatePassword` in `templates/index.ts`, or the nanoid part of
 * `generateAppName`, v0.31.4).
 */
const GENERATED_SUFFIX = /-[a-z0-9]{6}$/;

/** A test Compose on a server whose delete could remove a directory on the Dokploy host. It was kept. */
export class ComposeDeleteRefused extends Data.TaggedError("ComposeDeleteRefused")<{
  readonly composeId: string;
  readonly appName: string;
  readonly serverId: string;
}> {
  override get message() {
    return `The test Compose ${this.composeId} on server ${this.serverId} has the app name ${this.appName}, which lacks the suffix Dokploy generates, so it was not deleted: its delete would remove the Dokploy host's directory of that name. Check it and remove it by hand.`;
  }
}

/**
 * Delete a Compose row. In v0.31.4 `compose.delete` removes the project's
 * directory with `removeComposeDirectory(appName)` and no server id
 * (`routers/compose.ts`), which then removes the Dokploy host's directory
 * of that name even for a row on a server (`utils/filesystem/directory.ts`).
 * Dokploy gives every Compose's app name a random suffix, and the provider
 * never moves a row between hosts, so the host holds a directory of the
 * same name only if the row was moved in the dashboard. A row on a server
 * is deleted only while its app name still carries that suffix.
 */
const deleteCompose = (entry: LedgerCompose, placement: DockerApi.Placement) =>
  placement._tag === "Server" && !GENERATED_SUFFIX.test(entry.appName)
    ? Effect.fail(
        new ComposeDeleteRefused({
          composeId: entry.composeId,
          appName: entry.appName,
          serverId: placement.serverId,
        }),
      )
    : ComposeApi.remove(entry.composeId).pipe(
        Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.void),
      );

/** How long a deleted Compose's containers may take to be shown gone, by the wall clock. */
const COMPOSE_GONE_TIMEOUT = "1 minute";

/**
 * Wait until the project of a deleted Compose is shown gone where
 * `placement` says it ran, as the provider's destroy shows it
 * ({@link projectAbsence}): no container there carries the project's
 * label, read between two reads of the recorded node on a server. Then
 * fail with `ComposeContainersLeft`, or with `ComposeContainersUnproven`
 * when no read was shown to come from there. Dokploy deletes the row
 * first and swallows every error taking the project down
 * (`R/compose.ts:247-277`, Dokploy v0.31.4), so the delete's answer
 * proves nothing.
 */
const composeGone = (entry: LedgerCompose, placement: DockerApi.Placement) => {
  let last: "ComposeContainersLeft" | "ComposeContainersUnproven" = "ComposeContainersUnproven";
  return projectAbsence(placedComposeReads(placement), {
    composeId: entry.composeId,
    appName: entry.appName,
    // The ledger records no marker, so no container left is shown to be the
    // Compose's; any of them keeps the project from being shown gone.
    marker: "",
    recorded: [],
  }).pipe(
    Effect.flatMap((absence) => {
      if (absence._tag === "Gone") return Effect.void;
      last = absence._tag === "Left" ? "ComposeContainersLeft" : "ComposeContainersUnproven";
      return Effect.fail(last);
    }),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "ComposeContainersLeft" || error === "ComposeContainersUnproven",
    }),
    Effect.timeoutOrElse({ duration: COMPOSE_GONE_TIMEOUT, orElse: () => Effect.fail(last) }),
  );
};

/**
 * Wait until no deploy of the Compose is queued or running, as the
 * provider's own delete does (`drainCompose`), for at most four minutes,
 * or fail with {@link StillDeploying}. Dokploy's delete drops only the
 * Compose's waiting jobs (`cleanQueuesByCompose` in
 * `server/queues/queueSetup.ts`, v0.31.4), and a `docker compose up`
 * already running can start containers after the delete answered, so a
 * job of a Compose whose row is gone is waited for too. Its deployment
 * rows go with its row (`db/schema/deployment.ts`).
 */
const drainCompose = (composeId: string) =>
  drain(
    {
      rows: () =>
        DeploymentApi.allByCompose(composeId).pipe(
          Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.succeed([])),
        ),
      queue: DeploymentApi.queue,
    },
    { field: "composeId", id: composeId },
    Duration.minutes(4),
  ).pipe(
    Effect.flatMap((drained) =>
      drained._tag === "Drained"
        ? Effect.void
        : Effect.fail(new StillDeploying({ row: composeId, kind: "Compose" })),
    ),
  );

/**
 * Fail unless the Compose read as `live` is a docker-compose project.
 * Dokploy takes a stack down with `docker stack rm` (`services/compose.ts`,
 * v0.31.4), whose services {@link composeGone} does not read.
 */
const plainCompose = (
  live: { readonly appName: string; readonly composeType: string },
  composeId: string,
) =>
  live.composeType === "docker-compose"
    ? Effect.void
    : Effect.fail(
        new ComposeTypeRefused({ composeId, appName: live.appName, composeType: live.composeType }),
      );

/** A Compose's row, read in full; `undefined` once it is gone. */
const composeRowOf = (composeId: string) =>
  ComposeApi.one(composeId).pipe(
    Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.undefined),
  );

/**
 * Why a cleanup may not delete the Compose read as `live`, as the
 * provider's destroy refuses it, or `undefined`. It must carry no marker,
 * as a create cut short leaves it, or the provider's created marker naming
 * its own id. On a server it must take its file from its row: one from Git
 * deploys the file of its checkout (`P/utils/docker/domain.ts:281-291`,
 * Dokploy v0.31.4), which no check here reads.
 */
const deleteRefusal = (composeId: string, live: ComposeApi.ComposeDetail) => {
  if ((live.description ?? "") !== "") {
    const marker = decodeMarker(live.description!);
    if (marker?.origin !== "created" || marker.projectId !== composeId) {
      return "carries another marker than its own";
    }
  }
  if (live.serverId !== null && live.sourceType !== "raw") {
    return `takes its file from its ${live.sourceType} source rather than its row`;
  }
  return undefined;
};

/** Whether `final` still holds what the checks before a delete read on `checked`. */
const sameRow = (checked: ComposeApi.ComposeDetail, final: ComposeApi.ComposeDetail) =>
  final.description === checked.description &&
  final.environmentId === checked.environmentId &&
  final.serverId === checked.serverId &&
  final.appName === checked.appName &&
  final.composeType === checked.composeType &&
  final.sourceType === checked.sourceType &&
  Redacted.value(final.composeFile) === Redacted.value(checked.composeFile) &&
  final.mountCount === checked.mountCount;

/**
 * `reads` on `placement`: on a server between two reads of the recorded
 * node ({@link DockerApi.bracketed}), failing with
 * {@link RemoteVolumeUnproven} when the node does not frame them.
 */
const framedVolumeReads = <A, E, R>(
  placement: DockerApi.Placement,
  reads: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | RemoteVolumeUnproven, R | Dokploy.DokployOpContext> =>
  placement._tag === "Server"
    ? Effect.flatMap(DockerApi.bracketed(placement, reads), (outcome) =>
        outcome === undefined
          ? Effect.fail(
              new RemoteVolumeUnproven({ serverId: placement.serverId, nodeId: placement.nodeId }),
            )
          : Effect.succeed(outcome),
      )
    : reads;

const VolumeInspect = Schema.Struct({
  Name: Schema.String,
  Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
});

/**
 * Remove from `placement` each volume `entry` records, once its project is
 * shown gone. Each attempt lists the volumes, inspects the volume and
 * removes it, all between two reads of the recorded node on a server, and
 * removes it only while it carries {@link VOLUME_RUN_LABEL} with the
 * recorded run. A volume of that name without it is another's: it stays,
 * and the cleanup fails keeping the ledger. An attempt whose listing
 * lacks the witness volume, or that the node does not frame, is made again
 * whole, node reads included, as {@link untilWitnessed} does, and fails
 * with the last of those causes. Docker refuses to remove a volume a
 * container still holds, so an attempt whose removal fails is made again,
 * with the same checks, for a minute. A listing read afterwards, on the
 * node and in the same way, must not show it.
 */
const removeVolumes = (path: string, entry: LedgerCompose, placement: DockerApi.Placement) =>
  Effect.forEach(entry.volumes ?? [], (volume) =>
    Effect.gen(function* () {
      const field = DockerApi.serverField(placement);
      const attempt = framedVolumeReads(
        placement,
        Effect.gen(function* () {
          if (!(yield* volumeNames(placement)).has(volume)) return "gone" as const;
          const inspected = yield* Dokploy.dockerVolume
            .getDockerVolumeConfig({ volumeName: volume, ...field })
            .pipe(query("dockerVolume.getVolumeConfig", VolumeInspect));
          if (
            entry.run === undefined ||
            inspected.Name !== volume ||
            inspected.Labels?.[VOLUME_RUN_LABEL] !== entry.run
          ) {
            return "foreign" as const;
          }
          yield* removeVolume(volume, placement);
          return "removed" as const;
        }),
      ).pipe(
        Effect.flatMap((outcome): Effect.Effect<"gone" | "removed", LedgerCleanupRefused> =>
          outcome === "foreign"
            ? Effect.fail(
                new LedgerCleanupRefused({
                  path,
                  composeId: entry.composeId,
                  reason: `made the volume ${volume}, which now lacks the label ${VOLUME_RUN_LABEL} of its run`,
                }),
              )
            : Effect.succeed(outcome),
        ),
        untilWitnessed,
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 60,
          while: (error) =>
            !(
              error instanceof LedgerCleanupRefused ||
              error instanceof RemoteVolumeListEmpty ||
              error instanceof RemoteVolumeUnproven ||
              error === "WitnessVolume"
            ),
        }),
      );
      if ((yield* attempt) === "gone") return;
      const left = yield* untilWitnessed(
        framedVolumeReads(
          placement,
          volumeNames(placement).pipe(Effect.map((names) => names.has(volume))),
        ),
      );
      if (left) return yield* Effect.fail("VolumeLeft" as const);
    }),
  );

/** The ids of the domains `domains` records for the Compose `composeId`. */
const ownedDomains = (domains: ReadonlyArray<LedgerComposeDomain>, composeId: string) =>
  domains.filter((domain) => domain.composeId === composeId).map((domain) => domain.domainId);

/**
 * Delete the Compose `entry` as the provider's destroy does, then show its
 * project gone and remove its recorded volumes. Its deploys are waited for
 * first, as {@link drainCompose} waits. While its row exists, the row read
 * then must pass `admit`, be a docker-compose project
 * ({@link plainCompose}), pass {@link deleteRefusal} and have no row its
 * delete would take with it but the domains `owned` names, as the
 * provider's destroy checks (`checkDependents`). Every container
 * with the project's label is then read on `placement`, between two reads
 * of the recorded node on a server, and each must carry the Compose's
 * owner and marker labels ({@link projectInventory}), with no file mounts
 * and no bind into the project directory ({@link checkProjectFiles}). The
 * row is read once more right before the delete and must still hold what
 * was checked, with no dependent but `owned` again. Anything else fails,
 * deleting nothing. Then its containers
 * must be shown gone as {@link composeGone} shows them, and its volumes go
 * as {@link removeVolumes} removes them.
 */
const removeCompose = <E, R>(
  path: string,
  entry: LedgerCompose,
  placement: DockerApi.Placement,
  owned: ReadonlyArray<string>,
  admit: (live: ComposeApi.ComposeDetail) => Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, composeId: entry.composeId, reason }));
    yield* drainCompose(entry.composeId);
    const checked = yield* composeRowOf(entry.composeId);
    if (checked !== undefined) {
      yield* admit(checked);
      yield* plainCompose(checked, entry.composeId);
      const reason = deleteRefusal(entry.composeId, checked);
      if (reason !== undefined) return yield* refuse(reason);
      yield* checkDependents(checked, owned, false);
      const containers = yield* projectInventory(placedComposeReads(placement), {
        composeId: entry.composeId,
        appName: checked.appName,
        marker: checked.description ?? "",
        neverDeployed: false,
        withheld: "delete",
      });
      yield* checkProjectFiles(checked, containers, "delete");
      const final = yield* composeRowOf(entry.composeId);
      if (final !== undefined) {
        if (!sameRow(checked, final))
          return yield* refuse("changed while its containers were read");
        yield* checkDependents(final, owned, false);
        yield* deleteCompose(entry, placement);
      }
    }
    yield* composeGone(entry, placement);
    yield* removeVolumes(path, entry, placement);
  });

/**
 * Remove a Compose the ledger at `path` lists, as {@link removeCompose}
 * does with the domains `owned` names, only while its row, if it has one,
 * is still in the environment it was recorded in, in a test project, on
 * the server it was recorded on. That is checked before its deploys are
 * waited for and again after.
 */
const removeListedCompose = (
  path: string,
  entry: LedgerCompose,
  placement: DockerApi.Placement,
  owned: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, composeId: entry.composeId, reason }));
    const admit = (live: ComposeApi.ComposeDetail) =>
      Effect.gen(function* () {
        const reason = changed(entry, live);
        if (reason !== undefined) return yield* refuse(reason);
        const project = (yield* ProjectApi.all()).find(
          (row) => row.projectId === live.environment.projectId,
        );
        if (project === undefined || !isTestName(project.name)) {
          return yield* refuse("is no longer in a test project");
        }
      });
    const live = yield* composeRowOf(entry.composeId);
    if (live !== undefined) yield* admit(live);
    yield* removeCompose(path, entry, placement, owned, admit);
  });

/**
 * Remove a Compose the sweep found in a test project and recorded in the
 * ledger at `path` first, as {@link removeCompose} does with the domains
 * `owned` names, only while its row is still where the sweep planned it
 * (see {@link stillPlanned}). Its named volumes are kept.
 */
export const removeSweptCompose = (
  path: string,
  entry: LedgerCompose,
  placement: DockerApi.Placement,
  owned: ReadonlyArray<string> = [],
) =>
  removeCompose(path, entry, placement, owned, (live) =>
    stillPlanned(entry.composeId, entry, placement, live),
  );

const ImageLine = Schema.Struct({
  Repository: Schema.String,
  Tag: Schema.String,
  ID: Schema.String,
});
type ImageLine = typeof ImageLine.Type;

/** The images on `placement`, as `docker images` lists them. */
const listImages = (placement: DockerApi.Placement) =>
  Dokploy.dockerImage
    .getDockerImages({ ...DockerApi.serverField(placement) })
    .pipe(query("dockerImage.getImages", Schema.Array(ImageLine)));

/** The bundle label of the image `id` on `placement`, as `docker image inspect` shows it. */
const bundleOf = (id: string, placement: DockerApi.Placement) =>
  Dokploy.dockerImage
    .getDockerImageConfig({ imageRef: id, ...DockerApi.serverField(placement) })
    .pipe(
      query(
        "dockerImage.getImageConfig",
        Schema.Struct({
          Config: Schema.Struct({
            Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
          }),
        }),
      ),
      Effect.map((image) => image.Config.Labels?.[SERVICE_BUNDLE_LABEL]),
    );

const DANGLING = "<none>";

/** Dokploy answers `[]` when Docker fails, so an empty list proves nothing. */
const inventory = (placement: DockerApi.Placement) =>
  listImages(placement).pipe(
    Effect.flatMap((lines) =>
      lines.length === 0 ? Effect.fail("ImageListEmpty" as const) : Effect.succeed(lines),
    ),
  );

/**
 * Remove, on `placement`, the tags of each repository in `names` and each
 * untagged image whose bundle label is in `bundles`. A tag of another
 * repository stays, even on the same image. A list read again afterwards
 * must show none of them.
 */
const removeImagesOn = (
  placement: DockerApi.Placement,
  names: ReadonlySet<string>,
  bundles: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const isOurs = (line: ImageLine) =>
      names.has(line.Repository)
        ? Effect.succeed(true)
        : line.Repository === DANGLING
          ? Effect.map(bundleOf(line.ID, placement), (bundle) =>
              bundle === undefined ? false : bundles.includes(bundle),
            )
          : Effect.succeed(false);
    const ours = yield* Effect.filter(yield* inventory(placement), isOurs);
    yield* Effect.forEach(ours, (line) =>
      Dokploy.dockerImage
        .removeDockerImage({
          repository: line.Repository,
          tag: line.Tag,
          id: line.ID,
          ...DockerApi.serverField(placement),
        })
        .pipe(
          mutation("dockerImage.removeImage", Schema.Unknown),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
        ),
    );
    const removed = new Set(ours.map((line) => line.ID));
    const left = (yield* inventory(placement)).filter(
      (line) =>
        names.has(line.Repository) || (line.Repository === DANGLING && removed.has(line.ID)),
    );
    if (left.length > 0) return yield* Effect.fail("ImagesLeft" as const);
    return ours.length;
  });

/**
 * Remove the images a ledger's fixture built, where each was built: on
 * each server its bundles name, the tags of the repository `<appName>` of
 * each application built there and the untagged images whose bundle label
 * the ledger recorded for that server, as {@link removeImagesOn} does. A
 * server that is not the remote test server fails as {@link placementOf}
 * decides. Each server is cleaned whatever became of the others, and the
 * cleanup fails unless every one is clean.
 */
const removeImages = (
  applications: ReadonlyArray<LedgerApplication>,
  bundles: ReadonlyArray<LedgerBundle>,
  remote: RemoteLookup,
) =>
  Effect.gen(function* () {
    const servers = [...new Set(bundles.map((entry) => entry.serverId))];
    const results = yield* Effect.forEach(servers, (serverId) =>
      Effect.result(
        Effect.flatMap(placementOf("of the bundle images", serverId, remote), (placement) =>
          removeImagesOn(
            placement,
            new Set(
              applications
                .filter((entry) => buildServer(entry) === serverId)
                .map((entry) => entry.appName),
            ),
            bundles.filter((entry) => entry.serverId === serverId).map((entry) => entry.bundle),
          ),
        ),
      ),
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure] : [],
    );
    if (failures.length === 1) return yield* Effect.fail(failures[0]!);
    if (failures.length > 1) return yield* Effect.fail(failures.map(describeFailure).join("; "));
    return results.reduce(
      (sum, result) => sum + (result._tag === "Success" ? result.success : 0),
      0,
    );
  });

/** What a cleanup step failed with: a refusal or a placement failure as it is, anything else by its tag. */
const describeFailure = (error: unknown) =>
  error instanceof LedgerCleanupRefused ||
  error instanceof RowOnOtherServer ||
  error instanceof RowMoved ||
  error instanceof RemoteVolumeListEmpty ||
  error instanceof RemoteVolumeUnproven ||
  error instanceof ComposeDeleteRefused ||
  error instanceof RowChanged ||
  error instanceof StillDeploying ||
  error instanceof ComposeTypeRefused ||
  error instanceof ComposeContainersUnverifiable ||
  error instanceof ComposeProjectFilesAtRisk ||
  error instanceof ComposeHasDependents
    ? error.message
    : tagOf(error);

/**
 * Remove what the ledger at `path` lists, on its own five-minute budget:
 * each application as {@link removeListed} does, then each database and
 * its volume as {@link removeListedDatabase} does, then each Compose as
 * {@link removeListedCompose} does, then the images as
 * {@link removeImages} does. A step that fails does not stop the others.
 * Each entry is read and removed where its recorded `serverId` says it
 * runs, and each image where its bundle was built, as {@link placementOf}
 * decides with `remote`. The file goes only once every step succeeded;
 * otherwise it stays, and the cleanup fails naming it and each failure.
 */
export const cleanLedgerFor = (
  path: string,
  target: LedgerTarget,
  remote: RemoteLookup = NO_REMOTE,
) =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(path);
    if (!sameTarget(ledger.target, target)) {
      return yield* Effect.fail("AnotherTarget" as const);
    }
    // An earlier revision of the sweep wrote its ledger without the
    // discovery flag, and could record a Compose on a server with the node
    // it found then, which no create shows ran it. Such a Compose is
    // removed only as a create record in `dir` shows it.
    const unproven =
      ledger.discovery !== true && sweptLedger(path, ledger)
        ? (yield* composeCreateRecords(dirname(path), target)).records
        : undefined;
    const placed = <A, E, R>(
      entries: ReadonlyArray<A>,
      id: (entry: A) => string,
      serverId: (entry: A) => string | null | undefined,
      remove: (entry: A, placement: DockerApi.Placement) => Effect.Effect<unknown, E, R>,
    ) =>
      Effect.forEach(entries, (entry) =>
        Effect.result(
          Effect.flatMap(placementOf(id(entry), serverId(entry), remote), (placement) =>
            remove(entry, placement),
          ),
        ),
      );
    const results = [
      ...(yield* Effect.forEach(ledger.applications, (entry) =>
        Effect.result(
          Effect.flatMap(
            placementOf(entry.applicationId, entry.serverId, remote, entry.nodeId),
            (placement) => removeListed(path, entry, placement),
          ),
        ),
      )),
      ...(yield* placed(
        ledger.databases,
        (entry) => entry.databaseId,
        (entry) => entry.serverId,
        (entry, placement) => removeListedDatabase(path, entry, placement),
      )),
      ...(yield* Effect.forEach(ledger.composes, (entry) => {
        const placement: Effect.Effect<
          DockerApi.Placement,
          LedgerCleanupRefused | RowOnOtherServer
        > =
          entry.serverId != null && entry.nodeId === undefined
            ? Effect.fail(
                new LedgerCleanupRefused({
                  path,
                  composeId: entry.composeId,
                  reason: "was recorded on a server with no Swarm node, so it cannot be read there",
                }),
              )
            : placementOf(entry.composeId, entry.serverId, remote, entry.nodeId);
        const gap =
          unproven === undefined || entry.serverId == null || entry.nodeId === undefined
            ? undefined
            : createRecordGap(
                { ...entry, serverId: entry.serverId },
                entry.nodeId,
                unproven.get(entry.composeId) ?? [],
              );
        if (gap !== undefined) {
          return Effect.result(
            Effect.fail(
              new LedgerCleanupRefused({
                path,
                composeId: entry.composeId,
                reason: `a sweep of an earlier revision recorded on a server, and ${gap}`,
              }),
            ),
          );
        }
        const owned = ownedDomains(ledger.composeDomains, entry.composeId);
        return Effect.result(
          Effect.flatMap(placement, (placed) => removeListedCompose(path, entry, placed, owned)),
        );
      })),
    ];
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure] : [],
    );
    if (failures.length === 1 && failures[0] instanceof LedgerCleanupRefused) {
      return yield* failures[0];
    }
    if (failures.length > 0) {
      return yield* new LedgerCleanupFailed({
        path,
        cause: failures.map(describeFailure).join("; "),
      });
    }
    // Images go only once every application is gone, as no build can then make another.
    const removed = yield* removeImages(ledger.applications, ledger.bundles, remote);
    rmSync(path);
    return removed;
  }).pipe(
    Effect.timeout("5 minutes"),
    Effect.mapError((error): LedgerCleanupRefused | LedgerUnreadable | LedgerCleanupFailed =>
      error instanceof LedgerCleanupRefused ||
      error instanceof LedgerUnreadable ||
      error instanceof LedgerCleanupFailed
        ? error
        : new LedgerCleanupFailed({ path, cause: describeFailure(error) }),
    ),
  );

/**
 * Clean up every ledger in `dir` written for `target` (see
 * {@link cleanLedgerFor}), each whatever became of the others, and fail
 * naming every one that was kept. A ledger of another target is left alone.
 */
export const cleanLedgersIn = (
  dir: string,
  target: LedgerTarget,
  remote: RemoteLookup = NO_REMOTE,
) =>
  Effect.gen(function* () {
    const results = yield* Effect.forEach(ledgerPaths(dir), (path) =>
      readLedger(path).pipe(
        Effect.flatMap((ledger) =>
          sameTarget(ledger.target, target)
            ? Effect.as(cleanLedgerFor(path, target, remote), true)
            : Effect.succeed(false),
        ),
        Effect.result,
      ),
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure.message] : [],
    );
    if (failures.length > 0) return yield* new LedgersNotCleaned({ failures });
    return results.filter((result) => result._tag === "Success" && result.success).length;
  });

/**
 * The server a live row names, `null` for the Dokploy host. A row that
 * names neither fails, so no row is recorded as the Dokploy host's for
 * want of a value.
 */
const liveServer = (row: string, value: unknown): string | null => {
  if (value === null) return null;
  if (typeof value === "string" && value !== "") return value;
  throw new Error(
    `The live row ${row} names neither a server nor the Dokploy host, so where it runs cannot be recorded.`,
  );
};

/** The bundle label the Dockerfile in an upload's archive sets. */
const uploadBundle = (zip: Uint8Array) =>
  Effect.map(unzipFiles(zip), (files) => {
    const dockerfile = new TextDecoder().decode(files.Dockerfile!);
    return new RegExp(`${SERVICE_BUNDLE_LABEL}="([0-9a-f]{64})"`).exec(dockerfile)![1]!;
  });

/**
 * Record in `open` the application an upload goes to, where it runs and
 * builds and what it is marked with, as its live row says, and the
 * upload's bundle with the server it is built on, before the upload is
 * sent.
 */
export const recordUpload = (open: FixtureLedger, applicationId: string, zip: Uint8Array) =>
  Effect.gen(function* () {
    const live = yield* ApplicationApi.serviceDetail(applicationId);
    const serverId = liveServer(applicationId, live.serverId);
    const buildServerId = liveServer(applicationId, live.buildServerId);
    open.add({
      applications: [
        {
          applicationId,
          appName: live.appName,
          projectId: live.environment.projectId,
          environmentId: live.environmentId,
          marker: markerLabel(live.labelsSwarm) ?? "",
          serverId,
          buildServerId,
        },
      ],
      bundles: [{ bundle: yield* uploadBundle(zip), serverId: buildServerId || serverId }],
    });
  }).pipe(Effect.orDie);

/**
 * Record in `open` the database a create answered with, where its row says
 * it runs, before the answer reaches the provider.
 */
export const recordCreate = async (
  open: FixtureLedger,
  engine: DatabaseApi.Engine,
  response: Response,
) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const databaseId = row[`${engine}Id`];
  const { appName, environmentId } = row;
  if (typeof databaseId !== "string" || typeof appName !== "string") return;
  open.add({
    databases: [
      {
        engine,
        databaseId,
        appName,
        environmentId: String(environmentId),
        volume: `${appName}-data`,
        serverId: liveServer(databaseId, row.serverId),
      },
    ],
  });
};
/**
 * Finish a fixture whose body ended as `ran` and whose stack destroy ended
 * as `destroyed`: clean up its ledger with `clean` only once the destroy
 * succeeded, then end as the body did. A destroy that failed refused, or
 * could not prove, a delete, and the ledger's cleanup must not then be
 * the one to send it: the ledger stays for a later cleanup, which checks
 * each entry again, and the fixture fails with the body's failure and the
 * destroy's.
 */
export const settleFixture = <A, E, E2, E3, R>(
  ran: Exit.Exit<A, E>,
  destroyed: Exit.Exit<unknown, E2>,
  clean: Effect.Effect<unknown, E3, R>,
): Effect.Effect<A, E | E2 | E3, R> =>
  Exit.isFailure(destroyed)
    ? Effect.failCause(
        Exit.isFailure(ran) ? Cause.combine(ran.cause, destroyed.cause) : destroyed.cause,
      )
    : Effect.flatMap(clean, () => ran);

/**
 * Record in `open` the Compose a `compose.create` answer made, where its
 * row says it runs, before the answer reaches the provider and so before
 * its first deploy: on a server, with the node `nodes` names for it. The
 * named volumes its file declares by the keys in `volumes` are recorded
 * as Docker Compose names them, `<appName>_<key>`, with the run their
 * {@link VOLUME_RUN_LABEL} label carries.
 */
export const recordComposeCreate = async (
  open: FixtureLedger,
  response: Response,
  nodes: ReadonlyMap<string, string> = new Map(),
  volumes?: { readonly keys: ReadonlyArray<string>; readonly run: string },
) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const { composeId, appName, environmentId } = row;
  if (typeof composeId !== "string" || typeof appName !== "string") return;
  const serverId = liveServer(composeId, row.serverId ?? null);
  const nodeId = serverId === null ? undefined : nodes.get(serverId);
  open.add({
    composes: [
      {
        composeId,
        appName,
        environmentId: String(environmentId),
        serverId,
        ...(nodeId === undefined ? {} : { nodeId }),
        ...(volumes === undefined
          ? {}
          : { volumes: volumes.keys.map((key) => `${appName}_${key}`), run: volumes.run }),
      },
    ],
  });
};

/**
 * Record in `open` the domain a `domain.create` answer made for a Compose,
 * before the answer reaches the provider, so the cleanup lets that
 * Compose's delete take it. A domain of an application is not recorded.
 */
export const recordComposeDomain = async (open: FixtureLedger, response: Response) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const { composeId, domainId } = row;
  if (typeof composeId !== "string" || typeof domainId !== "string") return;
  open.add({ composeDomains: [{ composeId, domainId }] });
};

/**
 * Note in `projects` the default environment of each project a
 * `project.create` answer made, by environment id, so an application
 * created in it can be recorded with its project.
 */
export const noteProjectCreate = async (projects: Map<string, string>, response: Response) => {
  if (!response.ok) return;
  const body = (await response.clone().json()) as {
    readonly project?: { readonly projectId?: unknown };
    readonly environment?: { readonly environmentId?: unknown };
  };
  const projectId = body.project?.projectId;
  const environmentId = body.environment?.environmentId;
  if (typeof projectId === "string" && typeof environmentId === "string") {
    projects.set(environmentId, projectId);
  }
};

/**
 * Record in `open` the application an `application.create` answer made,
 * before the answer reaches the provider and so before its first deploy:
 * its id, app name, environment and project, from `projects`, the server
 * it runs on and that server's node from `nodes`. It carries no marker
 * yet. It is recorded whatever is unknown, since the row exists: with no
 * project when `projects` does not know its environment, which the
 * cleanup refuses while the row is there, and with no node when `nodes`
 * does not know its server, which is then not the remote test server and
 * which the cleanup refuses too.
 */
export const recordApplicationCreate = async (
  open: FixtureLedger,
  projects: ReadonlyMap<string, string>,
  nodes: ReadonlyMap<string, string>,
  response: Response,
) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const { applicationId, appName, environmentId } = row;
  if (typeof applicationId !== "string" || typeof appName !== "string") return;
  const projectId = typeof environmentId === "string" ? projects.get(environmentId) : undefined;
  const serverId = liveServer(applicationId, row.serverId ?? null);
  const nodeId = serverId === null ? undefined : nodes.get(serverId);
  open.add({
    applications: [
      {
        applicationId,
        appName,
        projectId: projectId ?? "",
        environmentId: String(environmentId),
        marker: "",
        markedOnDeploy: true,
        serverId,
        ...(nodeId === undefined ? {} : { nodeId }),
      },
    ],
  });
};
