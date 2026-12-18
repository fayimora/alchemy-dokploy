import { rmSync } from "node:fs";
import * as DokployNetwork from "@distilled.cloud/dokploy/network";
import * as DokployProject from "@distilled.cloud/dokploy/project";
import { Clock, Data, Effect, Schedule, Schema } from "effect";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { WORKLOAD_LISTS } from "../../src/api/environment.ts";
import * as NetworkApi from "../../src/api/network.ts";
import { decodeResponse, query, whenNotFound } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { served } from "../../src/internal/CertificateChain.ts";
import { servedHosts } from "../../src/internal/CertificateCoverage.ts";
import {
  cleanLedgerFor,
  composeCreateRecords,
  createRecordGap,
  createLedger,
  fileJournal,
  LedgerCleanupFailed,
  ledgerJournal,
  ledgersListing,
  type LedgerDatabase,
  type LedgerTarget,
  placementOf,
  recordedCertificateIds,
  recordedPlacements,
  removeApplication,
  removeSweptCompose,
  removeSweptDatabase,
  type RemoteLookup,
  RowChanged,
  RowMoved,
  RowOnOtherServer,
} from "./ledger.ts";
import { isTestCertificate, isTestName } from "./testRows.ts";

// The part of the sweep of leftovers that removes the workloads of test
// projects and the test networks, and the checks it makes first: every
// row it would remove, and every test certificate, is placed on the
// Dokploy host or the remote test server, and matches where a fixture
// ledger recorded it, before anything is written.

/** A test project holds a workload the sweep cannot remove. Nothing was removed. */
export class UnsupportedWorkload extends Data.TaggedError("UnsupportedWorkload")<{
  readonly projectId: string;
  /** The list `project.one` names it in, such as `libsql`. */
  readonly kind: string;
  readonly id: string;
  readonly serverId: string | null;
}> {
  override get message() {
    const where = this.serverId === null ? "the Dokploy host" : `server ${this.serverId}`;
    return `The test project ${this.projectId} holds the ${this.kind} row ${this.id} on ${where}, which the sweep cannot remove, so nothing was removed. Removing the project would delete the row and leave its service running. Remove it by hand.`;
  }
}

/** Dokploy listed a network of another server than the one asked for. Nothing was removed. */
export class NetworkListingMisplaced extends Data.TaggedError("NetworkListingMisplaced")<{
  readonly networkId: string;
  readonly asked: string;
  readonly listed: string | null;
}> {
  override get message() {
    return `Dokploy listed the network ${this.networkId} for server ${this.asked}, but it is on ${this.listed === null ? "the Dokploy host" : `server ${this.listed}`}, so nothing was removed.`;
  }
}

/** A test project the sweep was to remove no longer holds only what it removed. It was kept. */
export class ProjectKept extends Data.TaggedError("ProjectKept")<{
  readonly projectId: string;
  /** Why, completing "which ...". */
  readonly reason: string;
}> {
  override get message() {
    return `The test project ${this.projectId}, which ${this.reason}, was kept: removing it would delete every row it holds and leave their services running. Check it, and remove it by hand once it is empty.`;
  }
}

/**
 * A Compose on a server that the sweep would remove does not match what a
 * fixture ledger recorded as its create answered, or none records it.
 * Nothing was removed.
 */
export class ComposeHistoryUnproven extends Data.TaggedError("ComposeHistoryUnproven")<{
  readonly composeId: string;
  readonly serverId: string;
  /** Why, completing "which ...". */
  readonly reason: string;
}> {
  override get message() {
    return `The sweep found the Compose ${this.composeId} on server ${this.serverId}, which ${this.reason}, so the sweep removed nothing and kept every fixture ledger. Only the record of its create shows which project and node ran it. Check the Compose, remove it by hand if it is a leftover, then delete its ledger.`;
  }
}

/** The server a row runs on, as `project.one` lists it (`serviceColumns`, v0.31.4). */
const ServerColumn = { appName: Schema.String, serverId: Schema.NullOr(Schema.String) };

const SweptApplication = Schema.Struct({ applicationId: Schema.String, ...ServerColumn });

const sweptDatabase = (engine: DatabaseApi.Engine) =>
  Schema.Struct({ databaseId: Schema.String, ...ServerColumn }).pipe(
    Schema.encodeKeys({ databaseId: DatabaseApi.ID_FIELDS[engine] }),
  );

const SweptCompose = Schema.Struct({ composeId: Schema.String, ...ServerColumn });

/** A workload row of a test project, with its environment. */
interface Row {
  readonly environmentId: string;
  readonly appName: string;
  readonly serverId: string | null;
}

/** The workloads of the test projects, by kind. */
interface Inventory {
  readonly applications: ReadonlyArray<Row & { readonly applicationId: string }>;
  readonly databases: ReadonlyArray<
    Row & { readonly engine: DatabaseApi.Engine; readonly databaseId: string }
  >;
  readonly composes: ReadonlyArray<Row & { readonly composeId: string }>;
}

const isEngine = (kind: string): kind is DatabaseApi.Engine =>
  (DatabaseApi.ENGINES as ReadonlyArray<string>).includes(kind);

/** Whether a list in `project.one`'s environment holds workload rows: each has an app name and a server column. */
const isWorkloadList = (value: unknown): value is ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(
    (item) => typeof item === "object" && item !== null && "appName" in item && "serverId" in item,
  );

/** A project's name and environments as `project.one` answers them, or `undefined` once it is gone. */
const readProject = (projectId: string) =>
  DokployProject.getProject({ projectId }).pipe(
    query(
      "project.one",
      Schema.Struct({
        name: Schema.String,
        environments: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
      }),
      whenNotFound(/^Project not found$/, () => new ProjectApi.ProjectNotFound({ projectId })),
    ),
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

/**
 * Every workload of the project `projectId`, of every kind `project.one`
 * lists (`findProjectById` in `services/project.ts`, v0.31.4). A kind the
 * sweep cannot remove, such as libSQL, fails with {@link UnsupportedWorkload}
 * naming the row. A project gone meanwhile holds nothing.
 */
const inventoryOf = (projectId: string) =>
  Effect.gen(function* () {
    const project = (yield* readProject(projectId)) ?? { environments: [] };
    const inventory = { applications: [], databases: [], composes: [] } as {
      -readonly [K in keyof Inventory]: Array<Inventory[K][number]>;
    };
    for (const environment of project.environments) {
      const environmentId = String(environment.environmentId);
      for (const [kind, list] of Object.entries(environment)) {
        if (!isWorkloadList(list)) continue;
        if (kind === "applications") {
          const rows = yield* decodeResponse("project.one", Schema.Array(SweptApplication))(list);
          inventory.applications.push(...rows.map((row) => ({ ...row, environmentId })));
        } else if (kind === "compose") {
          const rows = yield* decodeResponse("project.one", Schema.Array(SweptCompose))(list);
          inventory.composes.push(...rows.map((row) => ({ ...row, environmentId })));
        } else if (isEngine(kind)) {
          const rows = yield* decodeResponse(
            "project.one",
            Schema.Array(sweptDatabase(kind)),
          )(list);
          inventory.databases.push(...rows.map((row) => ({ ...row, engine: kind, environmentId })));
        } else {
          const row = list[0]!;
          return yield* new UnsupportedWorkload({
            projectId,
            kind,
            id: String(row[`${kind}Id`] ?? row.appName),
            serverId: typeof row.serverId === "string" ? row.serverId : null,
          });
        }
      }
    }
    return inventory as Inventory;
  });

/** A row with the Docker it runs on. */
export interface Placed<A> {
  readonly row: A;
  readonly placement: DockerApi.Placement;
}

/** A database with the Docker it runs on, and the entry and path of a ledger that recorded it, if one did. */
export interface PlacedDatabase extends Placed<Inventory["databases"][number]> {
  readonly recorded?: { readonly path: string; readonly entry: LedgerDatabase };
}

/** What the sweep removes, each where it runs, checked before anything is written. */
export interface SweepPlan {
  readonly applications: ReadonlyArray<Placed<Inventory["applications"][number]>>;
  readonly databases: ReadonlyArray<PlacedDatabase>;
  readonly composes: ReadonlyArray<Placed<Inventory["composes"][number]>>;
  /** The test networks on the Dokploy host, and on the remote test server when one is recorded. */
  readonly networks: ReadonlyArray<NetworkApi.NetworkRow>;
  /** The test certificates whose server was checked, by id. */
  readonly certificates: ReadonlySet<string>;
  /** The domains a create record names for each Compose, by its id: the only ones its delete may take. */
  readonly composeDomains: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * The test networks: the Dokploy host's, which `network.all` lists when
 * asked for no server, and, when a remote test server is recorded, that
 * server's, which it lists only when asked by id (`routers/network.ts`,
 * v0.31.4). A recorded server must pass its guard, or the plan fails with
 * its refusal. A network listed for the server must be on it, or the plan
 * fails with {@link NetworkListingMisplaced}.
 */
const testNetworks = (remote: RemoteLookup) =>
  Effect.gen(function* () {
    const local = yield* NetworkApi.all();
    // Only a server that is not recorded leaves the Dokploy host's alone to
    // sweep; one recorded that fails its guard fails the plan.
    const server = yield* remote.pipe(Effect.catchTag("NoRemoteServer", () => Effect.undefined));
    if (server === undefined) return local.filter((row) => isTestName(row.name));
    const { serverId } = server;
    const listed = yield* DokployNetwork.listNetworks({ serverId }).pipe(
      query("network.all", Schema.Array(NetworkApi.NetworkRow)),
    );
    const misplaced = listed.find((row) => row.serverId !== serverId);
    if (misplaced !== undefined) {
      return yield* new NetworkListingMisplaced({
        networkId: misplaced.networkId,
        asked: serverId,
        listed: misplaced.serverId,
      });
    }
    return [...local, ...listed].filter((row) => isTestName(row.name));
  });

/**
 * Plan the sweep of the test projects `projects` before anything is
 * written: list their workloads of every kind (see {@link inventoryOf}),
 * place each on the Dokploy host or the remote test server as
 * {@link placementOf} decides with `remote`, and fail with {@link RowMoved}
 * on a row a fixture ledger of `target` in `dir` recorded on another
 * server. A Compose on a server must match its create record in each such
 * ledger written as the create answered, or the plan fails with
 * {@link ComposeHistoryUnproven}. Then check the server of each test certificate the removal
 * would select now, the same way, since its delete removes its files on
 * that server, and list the test networks (see {@link testNetworks}).
 */
export const planSweep = (
  projects: ReadonlyArray<{ readonly projectId: string }>,
  remote: RemoteLookup,
  ledgers: { readonly dir: string; readonly target: LedgerTarget },
) =>
  Effect.gen(function* () {
    const inventories = yield* Effect.forEach(projects, (project) =>
      inventoryOf(project.projectId),
    );
    const place = <A extends Row>(rows: ReadonlyArray<A>, id: (row: A) => string) =>
      Effect.forEach(rows, (row) =>
        Effect.map(placementOf(id(row), row.serverId, remote), (placement): Placed<A> => ({
          row,
          placement,
        })),
      );
    const applications = yield* place(
      inventories.flatMap((inventory) => inventory.applications),
      (row) => row.applicationId,
    );
    const placedDatabases = yield* place(
      inventories.flatMap((inventory) => inventory.databases),
      (row) => row.databaseId,
    );
    const composes = yield* place(
      inventories.flatMap((inventory) => inventory.composes),
      (row) => row.composeId,
    );
    // A Compose on a server is removed only as its create recorded it: what
    // the sweep finds there now cannot show which project ran it.
    const history = yield* composeCreateRecords(ledgers.dir, ledgers.target);
    for (const { row, placement } of composes) {
      if (placement._tag !== "Server") continue;
      const reason = createRecordGap(
        row,
        placement.nodeId,
        history.records.get(row.composeId) ?? [],
      );
      if (reason !== undefined) {
        return yield* new ComposeHistoryUnproven({
          composeId: row.composeId,
          serverId: placement.serverId,
          reason,
        });
      }
    }
    const recorded = yield* recordedPlacements(ledgers.dir, ledgers.target);
    for (const [id, serverId, placement] of [
      ...applications.map(
        ({ row, placement }) => [row.applicationId, row.serverId, placement] as const,
      ),
      ...placedDatabases.map(
        ({ row, placement }) => [row.databaseId, row.serverId, placement] as const,
      ),
      ...composes.map(({ row, placement }) => [row.composeId, row.serverId, placement] as const),
    ]) {
      const entry = recorded.get(id);
      if (entry !== undefined && entry.serverId !== serverId) {
        return yield* new RowMoved({
          row: id,
          recorded: entry.serverId,
          live: serverId,
          path: entry.path,
        });
      }
      // A row a ledger recorded with its server's node is read and removed
      // only while that node runs the server.
      if (
        entry?.nodeId !== undefined &&
        placement._tag === "Server" &&
        placement.nodeId !== entry.nodeId
      ) {
        return yield* new RowOnOtherServer({
          row: id,
          serverId: placement.serverId,
          reason: `now runs the Swarm node ${placement.nodeId}, not the node ${entry.nodeId} the fixture ledger ${entry.path} recorded`,
        });
      }
    }
    // A database a ledger recorded is removed with that whole entry: its
    // node, its own service using its volume and the jobs recorded with
    // it. One recorded on a server with no node, or under another name or
    // engine than it has now, cannot be tied to what the ledger saw.
    const databases: Array<PlacedDatabase> = [];
    for (const placed of placedDatabases) {
      const { row, placement } = placed;
      const known = recorded.get(row.databaseId);
      const entry = known?.database;
      if (known === undefined || entry === undefined) {
        databases.push(placed);
        continue;
      }
      if (placement._tag === "Server" && entry.nodeId === undefined) {
        return yield* new RowOnOtherServer({
          row: row.databaseId,
          serverId: placement.serverId,
          reason: `the fixture ledger ${known.path} recorded with no Swarm node, so no read there can be tied to the machine the row ran on`,
        });
      }
      if (entry.appName !== row.appName || entry.engine !== row.engine) {
        return yield* new RowChanged({ row: row.databaseId });
      }
      databases.push({ ...placed, recorded: { path: known.path, entry } });
    }
    // Only what the removal would select now, with the same routed hosts
    // excluded. A certificate that becomes free once the test projects'
    // routes are gone is not in the plan, so the next sweep checks it first.
    // One a fixture ledger records is left to that ledger's cleanup.
    const hosts = yield* servedHosts();
    const journaled = yield* recordedCertificateIds(ledgers.dir, ledgers.target);
    const certificates = (yield* served()).filter(
      (row) => isTestCertificate(row, hosts) && !journaled.has(row.certificateId),
    );
    yield* Effect.forEach(certificates, (row) =>
      placementOf(`certificate ${row.name} (${row.certificateId})`, row.serverId, remote),
    );
    return {
      applications,
      databases,
      composes,
      networks: yield* testNetworks(remote),
      certificates: new Set(certificates.map((row) => row.certificateId)),
      composeDomains: history.domains,
    } satisfies SweepPlan;
  });

/**
 * Plan the sweep as {@link planSweep} does, after replaying each fixture
 * ledger of `target` in `dir` that lists an application the plan would
 * remove, or a Compose it would remove in a ledger a fixture wrote. The
 * sweep's removal of an application drops its schedules with its row and
 * leaves their jobs and log folders, while the ledger's own cleanup
 * deletes each with Dokploy's `schedule.delete` first, under its checks
 * (`cleanLedgerFor` in `ledger.ts`). The sweep's removal of a Compose
 * refuses one with volume backups, which a stop after their create
 * leaves, while the fixture's ledger records them and its cleanup removes
 * them, disabled first. Only that ledger gives that authority: never the
 * Compose's live list of volume backups, nor a ledger the sweep wrote. A
 * replay that fails stops the sweep, and nothing else is removed. After
 * each successful replay, which removes its ledger file, the sweep is
 * planned again, so it never acts on a plan made before the replay. Rows
 * no ledger lists are planned as before. Returns the plan and the number
 * of ledgers replayed.
 */
export const planSweepAfterLedgers = (
  projects: ReadonlyArray<{ readonly projectId: string }>,
  remote: RemoteLookup,
  ledgers: { readonly dir: string; readonly target: LedgerTarget },
) =>
  Effect.gen(function* () {
    let replayed = 0;
    for (;;) {
      const plan = yield* planSweep(projects, remote, ledgers);
      const ids = new Set(plan.applications.map(({ row }) => row.applicationId));
      const composeIds = new Set(plan.composes.map(({ row }) => row.composeId));
      const paths = yield* ledgersListing(ledgers.dir, ledgers.target, ids, composeIds);
      if (paths.length === 0) return { plan, replayed };
      yield* Effect.forEach(paths, (path) => cleanLedgerFor(path, ledgers.target, remote), {
        discard: true,
      });
      replayed += paths.length;
    }
  });

/**
 * Remove what `plan` lists, each where it runs. Removing a project drops
 * its applications' rows but leaves their Swarm services running, so the
 * applications go first (see {@link removeApplication}). Then the databases
 * and the Composes, each recorded in a ledger of `target` in `dir` before
 * its row goes, since what proves it gone is read where it ran after the
 * row is gone: a database's service must be shown gone before its volume
 * goes (see {@link removeSweptDatabase}), and a Compose's containers after
 * its delete, which keeps its named volumes (see {@link removeSweptCompose}).
 * The ledger goes once all of them are; otherwise the next sweep finishes
 * them. Then the test networks, each once no container uses it, which a
 * Compose's removal leaves to Dokploy to bring about after it answers.
 */
export const sweepWorkloads = (
  plan: SweepPlan,
  ledgers: { readonly dir: string; readonly target: LedgerTarget },
) =>
  Effect.gen(function* () {
    yield* Effect.forEach(plan.applications, ({ row, placement }) =>
      removeApplication(row, placement),
    );
    if (plan.databases.length + plan.composes.length > 0) {
      const ledger = createLedger(
        ledgers.dir,
        `sweep-${yield* Clock.currentTimeMillis}-${process.pid}`,
        ledgers.target,
        { discovery: true },
      );
      // A database a ledger recorded keeps that entry, and that ledger as
      // its journal; only one no ledger recorded is a new entry here.
      const databases = plan.databases.map(({ row, placement, recorded }) => ({
        entry:
          recorded?.entry ??
          ({
            engine: row.engine,
            databaseId: row.databaseId,
            appName: row.appName,
            environmentId: row.environmentId,
            volume: `${row.appName}-data`,
            serverId: row.serverId,
            ...(placement._tag === "Server" ? { nodeId: placement.nodeId } : {}),
          } satisfies LedgerDatabase),
        recordedAt: recorded?.path,
        placement,
      }));
      const composes = plan.composes.map(({ row, placement }) => ({
        entry: {
          composeId: row.composeId,
          appName: row.appName,
          environmentId: row.environmentId,
          serverId: row.serverId,
          ...(placement._tag === "Server" ? { nodeId: placement.nodeId } : {}),
        },
        placement,
      }));
      const kept = (cause: string) =>
        Effect.fail(new LedgerCleanupFailed({ path: ledger.path, cause }));
      ledger.add({
        databases: databases.flatMap(({ entry, recordedAt }) =>
          recordedAt === undefined ? [entry] : [],
        ),
        composes: composes.map(({ entry }) => entry),
      });
      yield* Effect.forEach(databases, ({ entry, recordedAt, placement }) =>
        removeSweptDatabase(
          recordedAt === undefined ? ledgerJournal(ledger) : fileJournal(recordedAt),
          entry,
          placement,
        ),
      ).pipe(
        Effect.catchTags({
          RemoteVolumeListUnwitnessed: (error) => kept(error.message),
          DependentsRemain: (error) => kept(error.message),
          VolumeLeft: (error) => kept(error.message),
          VolumeStillUsed: (error) => kept(error.message),
          RemoteNodeUnverified: (error) => kept(error.message),
          VolumeOwnerUnrecorded: (error) => kept(error.message),
        }),
      );
      yield* Effect.forEach(composes, ({ entry, placement }) =>
        removeSweptCompose(
          ledger.path,
          entry,
          placement,
          plan.composeDomains.get(entry.composeId) ?? [],
        ),
      );
      rmSync(ledger.path);
    }
    yield* Effect.forEach(plan.networks, (network) =>
      NetworkApi.remove(network.networkId).pipe(
        Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.void),
        Effect.retry({
          schedule: Schedule.spaced("1 second"),
          times: 60,
          while: (error) => error._tag === "Dokploy.NetworkInUse",
        }),
      ),
    );
  });

/**
 * Remove the test projects `projects` once {@link sweepWorkloads} emptied
 * them. Removing a project deletes every row it holds and leaves their
 * services running (`db/schema/environment.ts` and each workload's
 * schema, v0.31.4), so each is read again right before its delete: one
 * that is no longer a test project, or holds a row in any list
 * `project.one` gives, as one added since the plan would, fails with
 * {@link ProjectKept}. A project gone meanwhile is skipped.
 */
export const removeSweptProjects = (projects: ReadonlyArray<{ readonly projectId: string }>) =>
  Effect.forEach(projects, ({ projectId }) =>
    Effect.gen(function* () {
      const project = yield* readProject(projectId);
      if (project === undefined) return;
      const kept = (reason: string) => Effect.fail(new ProjectKept({ projectId, reason }));
      if (!isTestName(project.name)) return yield* kept("is no longer a test project");
      for (const environment of project.environments) {
        const lists = new Set<string>(WORKLOAD_LISTS);
        for (const kind of lists) {
          if (!Array.isArray(environment[kind])) {
            return yield* kept(`was listed without its ${kind} list`);
          }
        }
        for (const [kind, list] of Object.entries(environment)) {
          if (
            lists.has(kind) ? (list as ReadonlyArray<unknown>).length > 0 : isWorkloadList(list)
          ) {
            const row = (list as ReadonlyArray<Record<string, unknown>>)[0]!;
            const id = row[`${kind}Id`] ?? row.appName;
            return yield* kept(`now holds the ${kind} row ${String(id)}`);
          }
        }
      }
      yield* ProjectApi.remove(projectId).pipe(
        Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
      );
    }),
  );
