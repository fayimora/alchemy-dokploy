import { cached } from "alchemy/Artifacts";
import { isResolved } from "alchemy/Diff";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Duration, Effect, Redacted } from "effect";
import * as DatabaseApi from "../api/database.ts";
import { DatabaseNotFound } from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
import { RequestFailed } from "../api/errors.ts";
import * as LibSQLApi from "../api/libsql.ts";
import {
  LIBSQL_COMMAND,
  LIBSQL_DATA_PATH,
  LIBSQL_HTTP_PORT,
  LIBSQL_IMAGE,
  libsqlArgs,
  libsqlEnv,
  type LibSQLDetail,
} from "../api/libsql.ts";
import * as ScheduleApi from "../api/schedule.ts";
import * as VolumeBackupApi from "../api/volumeBackup.ts";
import { appNameBase } from "../Application.ts";
import { keptOnDestroy } from "./Adoption.ts";
import {
  DatabaseAppNameChanged,
  DatabaseConfigChanged,
  DatabaseDeleteUnconfirmed,
  DatabaseHasDependents,
  DatabaseNotInEnvironment,
  DatabaseNotInOrganization,
  DatabaseNotOnServer,
  DatabaseOwnedElsewhere,
  DatabaseOwnershipAmbiguous,
  DatabaseOwnershipChanged,
  DatabaseRenameUnsupported,
  DatabaseRepairNeedsDeploy,
  DatabaseReplacementRefused,
  DatabaseServiceLeft,
  DatabaseServiceRemains,
  DatabaseSingleNodeRequired,
  DatabaseStillDeploying,
  DatabaseTypeChanged,
  DatabaseVolumeMissing,
  isStopFirst,
  sameSecret,
} from "./DatabaseChecks.ts";
import {
  DatabaseDeployFailed,
  databaseReads,
  databaseRollout,
  runsConfig,
  withDatabaseLock,
  type DatabaseRolloutSucceeded,
  type ExpectedSpec,
} from "./DatabaseDeploy.ts";
import { outcomeUnknown } from "./DeployQueue.ts";
import { swarmEnv } from "./Env.ts";
import {
  checkCredentials,
  checkDeclared,
  checkProps,
  checkRow,
  checkService,
  fixedChange,
  LibSQLAbsenceUnconfirmed,
  LibSQLChangeUnsupported,
  LibSQLCreateUnconfirmed,
  LibSQLRowLost,
  type DesiredLibSQL,
  type LibSQLProps,
} from "./LibSQLChecks.ts";
import type { Owner } from "./ProjectMarker.ts";
import { refuseRename } from "./Rename.ts";
import {
  beginReconcile,
  checkpointAttempt,
  inFlight,
  refuseTypeChange,
  stateRow,
} from "./StateRow.ts";
import { Target, type TargetStamp } from "./Target.ts";
import {
  MARKER_LABEL,
  markerLabel,
  matchesBase,
  readMarker,
  withMarker,
  workloadMarker,
} from "./WorkloadMarker.ts";

// The lifecycle of `Dokploy.LibSQL`: create, deploy, read, drift repair
// and remove of a primary LibSQL database on the Dokploy server, keeping
// its data volume. It follows the other database engines (`Database.ts`)
// where LibSQL lets it, with these differences:
//
// - `create` answers `true`, so the row is found again in its
//   environment, as an interrupted create is: the name and generated app
//   name base, with no label but this resource's own.
// - Dokploy runs a fixed image (`LIBSQL_IMAGE`) whatever the row names, so
//   the row is given that image and the deploy is verified against it.
// - Every update sends the image and `enableNamespaces`, which Dokploy
//   resets when they are left out.
// - Dokploy builds the env from the row: `SQLD_NODE` and `SQLD_HTTP_AUTH`,
//   the base64 basic auth of the user and password. The arguments gain
//   `--enable-namespaces` when the row enables them. A deploy is verified
//   against both. No password change is made.
// - The deploy sends no `ForceUpdate`, so Docker sets it to 0 and an
//   update that leaves the task template as it was restarts nothing. The
//   waiter verifies it by its spec and tasks instead (`DatabaseDeploy.ts`).
// - A row that is gone after a deploy is never made again: the new one
//   would start on a new, empty volume (`LibSQLRowLost`).
// - No adoption, remote server, published port, env, backup or Service
//   binding: the props refuse them (`LibSQLChecks.ts`).

export const LIBSQL_TYPE = "Dokploy.LibSQL";

const KIND = "libsql" as const;

/** The attributes of `Dokploy.LibSQL`. */
export interface LibSQLAttributes {
  libsqlId: string;
  /** Dokploy's name for the Swarm service: the generated base plus six characters. */
  appName: string;
  name: string;
  description: string | null;
  environmentId: string;
  projectId: string;
  /** The user clients log in as over HTTP. */
  databaseUser: string;
  /** Whether `sqld` serves several namespaces; fixed at create. */
  enableNamespaces: boolean;
  /** The image the row holds; {@link LIBSQL_IMAGE} once the provider wrote it. */
  image: string;
  /** The host other services in the Dokploy network reach the database by. */
  host: string;
  /** The HTTP port `sqld` listens on inside the Dokploy network. */
  port: number;
  /** The HTTP URL of the database inside the Dokploy network. */
  url: string;
  /** The Docker volume holding the data. Destroy keeps it. */
  dataVolume: string;
  /** What the last verified deploy ran. */
  rollout?: { readonly image: string };
  /** The full id of the Swarm service the last read or deploy found. Only a hint. */
  serviceId?: string;
  /** Set while a reconcile that deploys is part way through. */
  rolloutPending?: boolean;
  /**
   * Set from the create until the first deploy is sent, and again when
   * that deploy was refused before Dokploy touched the service.
   */
  neverDeployed?: true;
  /** The exact ownership label value. */
  markerValue?: string;
  /** The Dokploy instance and organization the database lives in. */
  target: TargetStamp;
  /** Always `false`: this release adopts nothing. */
  adopted: boolean;
  /** Whether the claim is complete. */
  claimed: boolean;
}

/** The rollback order written before a deploy; Dokploy's own is start-first. */
const STOP_FIRST_ROLLBACK = { Parallelism: 1, Order: "stop-first" } as const;

type Bookkeeping = Pick<
  LibSQLAttributes,
  | "rollout"
  | "serviceId"
  | "rolloutPending"
  | "neverDeployed"
  | "markerValue"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: LibSQLAttributes): Bookkeeping => ({
  rollout: attributes.rollout,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
  neverDeployed: attributes.neverDeployed,
  markerValue: attributes.markerValue,
  target: attributes.target,
  adopted: false,
  claimed: attributes.claimed,
});

/** The attributes of `live`: no password, env value or label but the marker reaches them. */
const toAttributes = (live: LibSQLDetail, book: Bookkeeping): LibSQLAttributes => ({
  libsqlId: live.databaseId,
  appName: live.appName,
  name: live.name,
  description: live.description,
  environmentId: live.environmentId,
  projectId: live.environment.projectId,
  databaseUser: live.databaseUser,
  enableNamespaces: live.enableNamespaces,
  image: live.dockerImage,
  host: live.appName,
  port: LIBSQL_HTTP_PORT,
  url: `http://${live.appName}:${LIBSQL_HTTP_PORT}`,
  dataVolume: `${live.appName}-data`,
  ...book,
});

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/**
 * Whether the database may hold data: anything but a row this stack
 * created and has never sent a deploy. Its gone service is made again only
 * while Docker lists its data volume: Docker would create it empty.
 */
const mayHoldData = (book: Pick<LibSQLAttributes, "neverDeployed">) => book.neverDeployed !== true;

/**
 * What the database's service must run after a deploy of `live`:
 * Dokploy's fixed image and entrypoint, the arguments and env it builds
 * from the row, no published port, the data volume on
 * {@link LIBSQL_DATA_PATH}, and the owner label.
 */
const expectedSpec = (live: LibSQLDetail, marker: string): ExpectedSpec => ({
  image: LIBSQL_IMAGE,
  env: swarmEnv(libsqlEnv(live.databaseUser, live.databasePassword)),
  command: LIBSQL_COMMAND,
  args: Redacted.make(libsqlArgs(live.enableNamespaces)),
  ports: [],
  mount: { source: `${live.appName}-data`, target: LIBSQL_DATA_PATH },
  marker,
});

/** Whether `service` runs what a deploy of `live` would, labelled `marker`, its update settled. */
const runsExpected = (service: DockerApi.Service, live: LibSQLDetail, marker: string) =>
  (service.updateState === undefined || service.updateState === "completed") &&
  runsConfig(service, expectedSpec(live, marker)) &&
  service.labels[MARKER_LABEL] === marker;

// ---------------------------------------------------------------------------
// Reads.

const findLibsql = (databaseId: string) =>
  LibSQLApi.one(databaseId).pipe(
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.undefined),
  );

const environmentLibsql = (environmentId: string) =>
  LibSQLApi.inEnvironment(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

/**
 * Whether the database exists: a read that finds it settles it, and one
 * that reports it gone must agree with its environment's list.
 */
const existsNow = <E, R>(
  databaseId: string,
  environmentId: string,
  found: Effect.Effect<boolean, E, R>,
) =>
  Effect.flatMap(found, (exists) =>
    exists
      ? Effect.succeed(true)
      : Effect.flatMap(environmentLibsql(environmentId), (entries) =>
          entries.some((entry) => entry.databaseId === databaseId)
            ? Effect.fail(new LibSQLAbsenceUnconfirmed({ databaseId }))
            : Effect.succeed(false),
        ),
  );

/** Fail unless `live` runs on the Dokploy server, the only place this release supports. */
const onHost = <L extends Pick<LibSQLDetail, "databaseId" | "serverId">>(live: L) =>
  live.serverId === null
    ? Effect.succeed(live)
    : Effect.fail(
        new DatabaseNotOnServer({
          engine: KIND,
          databaseId: live.databaseId,
          serverId: null,
          live: live.serverId,
        }),
      );

/** Fail unless `live` still names the service state records. */
const sameAppName = (
  live: Pick<LibSQLDetail, "databaseId" | "appName">,
  recorded: string,
  withheld: DatabaseAppNameChanged["withheld"],
) =>
  live.appName === recorded
    ? Effect.void
    : Effect.fail(
        new DatabaseAppNameChanged({
          engine: KIND,
          databaseId: live.databaseId,
          appName: recorded,
          live: live.appName,
          withheld,
        }),
      );

/** Fail unless the organization and environment are the target's and the declared one. */
const checkPlacement = (
  live: LibSQLDetail,
  environmentId: string,
  stamp: TargetStamp,
): Effect.Effect<void, DatabaseNotInOrganization | DatabaseNotInEnvironment> => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(
      new DatabaseNotInOrganization({ engine: KIND, databaseId: live.databaseId }),
    );
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new DatabaseNotInEnvironment({ engine: KIND, databaseId: live.databaseId, environmentId }),
    );
  }
  return Effect.void;
};

/**
 * Read the row again and fail, before anything more is sent, unless it is
 * still on the Dokploy server, in the environment and organization, and
 * labelled exactly `witness`, or still unlabelled for `undefined`.
 */
const guardWitness = Effect.fn(function* (
  databaseId: string,
  witness: string | undefined,
  environmentId: string,
  stamp: TargetStamp,
) {
  const live = yield* LibSQLApi.one(databaseId);
  yield* onHost(live);
  yield* checkPlacement(live, environmentId, stamp);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new DatabaseOwnershipChanged({ engine: KIND, databaseId });
  }
  return live;
});

/**
 * The database a create of this resource made, interrupted or answered
 * with `true`: in the environment, with the intended name, an `appName`
 * that is this resource's base plus Dokploy's six characters, and no label
 * but this resource's own `created` marker. It must run on the Dokploy
 * server.
 */
const findCreated = Effect.fn(function* (input: {
  readonly id: string;
  readonly instanceId: string;
  readonly environmentId: unknown;
  readonly name: string | undefined;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
}) {
  if (typeof input.environmentId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId);
  const name = input.name ?? base;
  const entries = (yield* environmentLibsql(input.environmentId)).filter(
    (entry) => entry.name === name && matchesBase(entry.appName, base),
  );
  const found = yield* Effect.forEach(entries, (entry) => findLibsql(entry.databaseId));
  const owned = found.filter((live): live is LibSQLDetail => {
    if (live === undefined) return false;
    const value = markerLabel(live.labelsSwarm);
    return value === undefined || value === workloadMarker(input.owner, "created", live.databaseId);
  });
  if (owned.length > 1) {
    return yield* new DatabaseOwnershipAmbiguous({
      engine: KIND,
      databaseIds: owned.map((live) => live.databaseId),
    });
  }
  const [live] = owned;
  if (live === undefined) return undefined;
  yield* onHost(live);
  return toAttributes(live, {
    // The label goes on before the first deploy, so a row without it
    // never had one this resource sent.
    ...(markerLabel(live.labelsSwarm) === undefined ? { neverDeployed: true as const } : {}),
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
});

const serviceQuery = (
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
  neverDeployed: boolean,
): DockerApi.ServiceQuery => ({
  applicationId: databaseId,
  appName,
  ...(serviceId === undefined ? {} : { serviceId }),
  neverDeployed,
});

/**
 * The service of the database on the Dokploy server, or `undefined` when
 * it is shown absent. One that can be neither fails before `withheld`.
 */
const findService = Effect.fn(function* (
  query: DockerApi.ServiceQuery,
  withheld: DockerApi.ServiceUnverifiable["withheld"],
) {
  const resolved = yield* DockerApi.resolveService(query, DockerApi.LOCAL);
  if (resolved._tag === "Unverifiable") {
    return yield* new DockerApi.ServiceUnverifiable({
      applicationId: query.applicationId,
      appName: query.appName,
      reason: resolved.reason,
      withheld,
    });
  }
  return resolved._tag === "Found" ? resolved.service : undefined;
});

/** Fail unless Swarm lists exactly one node, which holds the data volume. */
const checkSingleNode = Effect.fn(function* (databaseId: string | undefined) {
  const nodes = yield* DockerApi.nodes(DockerApi.LOCAL);
  if (nodes?.length !== 1) {
    return yield* new DatabaseSingleNodeRequired({
      engine: KIND,
      databaseId,
      nodes: nodes?.length,
    });
  }
});

/** Fail with {@link DatabaseVolumeMissing} unless Docker lists the data volume. */
const volumeShown = Effect.fn(function* (
  databaseId: string,
  recorded: Pick<LibSQLAttributes, "appName" | "dataVolume">,
) {
  if (yield* DockerApi.volumeListed(recorded.dataVolume, DockerApi.LOCAL)) return;
  return yield* new DatabaseVolumeMissing({
    engine: KIND,
    databaseId,
    appName: recorded.appName,
    dataVolume: recorded.dataVolume,
  });
});

/** How long a run waits for a running deploy of the database to end, in seconds. */
const DEPLOY_SETTLES_WITHIN = 120;

/**
 * The database, read once no deploy of it runs, or `undefined` once its
 * row is gone. A deploy builds the service from the row it read when it
 * began, so nothing is written or removed while one runs.
 */
const settled = Effect.fn(function* (databaseId: string) {
  for (let waited = 0; ; waited += 2) {
    const live = yield* findLibsql(databaseId);
    if (live?.applicationStatus !== "running") return live;
    if (waited >= DEPLOY_SETTLES_WITHIN) {
      return yield* new DatabaseStillDeploying({ engine: KIND, databaseId });
    }
    yield* Effect.sleep(Duration.seconds(2));
  }
});

/** Whether the row reads as not deploying; a row that cannot be read is `false`. */
const notDeploying = (databaseId: string) =>
  LibSQLApi.one(databaseId).pipe(
    Effect.map((row) => row.applicationStatus !== "running"),
    Effect.orElseSucceed(() => false),
  );

/** Whether the service is shown absent now; any failure is `false`. */
const shownAbsent = (databaseId: string, appName: string) =>
  DockerApi.resolveService(
    serviceQuery(databaseId, appName, undefined, false),
    DockerApi.LOCAL,
  ).pipe(
    Effect.map((resolved) => resolved._tag === "Absent"),
    Effect.orElseSucceed(() => false),
  );

/** How long destroy waits for a removed database's service to be shown gone, in seconds. */
const SERVICE_GONE_WITHIN = 60;

/** Wait until the service of a removed database is shown gone, or fail naming it. */
const awaitServiceGone = Effect.fn(function* (
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
) {
  for (let second = 0; second < SERVICE_GONE_WITHIN; second++) {
    const resolved = yield* DockerApi.resolveService(
      serviceQuery(databaseId, appName, serviceId, false),
      DockerApi.LOCAL,
    );
    if (resolved._tag === "Absent") return;
    if (resolved._tag === "Found") serviceId = resolved.service.id;
    yield* Effect.sleep(Duration.seconds(1));
  }
  return yield* new DatabaseServiceLeft({ engine: KIND, databaseId, appName, serviceId });
});

/**
 * Fail with {@link DatabaseServiceRemains} unless the service of a
 * database whose row is gone is shown absent: a replacement would start
 * empty beside it.
 */
const oldServiceGone = Effect.fn(function* (databaseId: string, output: LibSQLAttributes) {
  const remains = (
    reason: DatabaseServiceRemains["reason"],
    serviceId: string | undefined = output.serviceId,
  ) =>
    new DatabaseServiceRemains({
      engine: KIND,
      databaseId,
      appName: output.appName,
      dataVolume: output.dataVolume,
      ...(serviceId === undefined || serviceId === "" ? {} : { serviceId }),
      reason,
    });
  const resolved = yield* DockerApi.resolveService(
    serviceQuery(databaseId, output.appName, output.serviceId, output.neverDeployed === true),
    DockerApi.LOCAL,
  ).pipe(
    Effect.mapError((error) =>
      remains(error._tag === "Dokploy.ServiceOwnershipUnclear" ? "foreign" : "unverifiable"),
    ),
  );
  if (resolved._tag === "Found") return yield* remains("found", resolved.service.id);
  if (resolved._tag === "Unverifiable") return yield* remains("unverifiable");
});

/**
 * Before an update is planned for a database that may hold data, fail with
 * {@link DatabaseVolumeMissing} when its service is shown absent and Docker
 * does not list its data volume. Anything that cannot tell is left to the
 * reconcile, which checks again before it writes.
 */
const planRecovery = Effect.fn(function* (databaseId: string, output: LibSQLAttributes) {
  if (output.claimed !== true || !mayHoldData(output)) return;
  const absent = yield* Effect.gen(function* () {
    const row = yield* findLibsql(databaseId);
    if (row === undefined || row.applicationStatus === "running") return false;
    const resolved = yield* DockerApi.resolveService(
      serviceQuery(databaseId, output.appName, output.serviceId, false),
      DockerApi.LOCAL,
    );
    return resolved._tag === "Absent";
  }).pipe(Effect.orElseSucceed(() => false));
  if (absent) yield* volumeShown(databaseId, output);
});

/**
 * Fail with {@link DatabaseHasDependents} while backups, volume backups or
 * schedules reference the database: Dokploy would delete them with it.
 */
const checkDependents = Effect.fn(function* (databaseId: string) {
  // At once, since the delete's last check follows that of the service.
  const [backupIds, volumeBackupIds, scheduleIds] = yield* Effect.all(
    [
      Effect.map(DatabaseApi.backupsOf(KIND, databaseId), ({ backups }) =>
        backups.map((backup) => backup.backupId),
      ),
      VolumeBackupApi.idsOf(KIND, databaseId),
      ScheduleApi.idsOf(KIND, databaseId),
    ],
    { concurrency: "unbounded" },
  );
  if (backupIds.length + volumeBackupIds.length + scheduleIds.length > 0) {
    return yield* new DatabaseHasDependents({
      engine: KIND,
      databaseId,
      backupIds,
      volumeBackupIds,
      scheduleIds,
      nuke: false,
    });
  }
});

// A failure that is Dokploy's answer: nothing was done.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden", "Conflict"]);

type Session = { readonly note: (note: string) => Effect.Effect<void> };

interface Converge {
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: LibSQLProps;
  readonly current: LibSQLAttributes;
  readonly desired: DesiredLibSQL;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
}

/** Every reconcile after the create: label, config, then the deploy, under the database's lock. */
const converge = Effect.fn(function* (input: Converge) {
  const { fqn, instanceId, news, current, desired, owner, stamp } = input;
  const databaseId = current.libsqlId;
  const target = yield* Target;
  // A deploy still running builds the service from the row it read when it
  // began, so nothing is written or deployed until it ends.
  const live = yield* Effect.flatMap(settled(databaseId), (found) =>
    found === undefined
      ? Effect.fail(new DatabaseNotFound({ engine: KIND, databaseId }))
      : Effect.succeed(found),
  );
  yield* checkPlacement(live, news.environmentId, stamp);
  yield* sameAppName(live, current.appName, "read");
  yield* onHost(live);

  // The label is the ownership witness, checked again on every write.
  const liveMarker = markerLabel(live.labelsSwarm);
  const reading = readMarker(liveMarker, databaseId, owner);
  if (reading.kind === "foreign") {
    return yield* new DatabaseOwnedElsewhere({ engine: KIND, databaseId, owner: reading.owner });
  }
  const expected = workloadMarker(owner, "created", databaseId);
  const witnessed =
    current.markerValue === undefined
      ? liveMarker === undefined || liveMarker === expected
      : current.markerValue === expected && liveMarker === expected;
  if (!witnessed) return yield* new DatabaseOwnershipChanged({ engine: KIND, databaseId });
  yield* checkRow(live, desired);

  // The service is found, or shown absent, before anything is written.
  const service = yield* findService(
    serviceQuery(databaseId, live.appName, current.serviceId, current.neverDeployed === true),
    "writes",
  );
  let book: Bookkeeping = {
    ...bookkeeping(current),
    markerValue: liveMarker,
    ...(service === undefined ? {} : { serviceId: service.id }),
  };
  let witness = liveMarker;
  // Right before every write: the row, still where it runs and labelled
  // as this run left it.
  const guard = Effect.suspend(() => guardWitness(databaseId, witness, news.environmentId, stamp));
  const recordable = (row: LibSQLDetail) => sameAppName(row, current.appName, "record");
  // `enableNamespaces` is fixed at create, so state keeps the recorded
  // value whatever the row reads: a repair of a dashboard reset that stops
  // part way must not record the reset as the setting.
  const attributes = (row: LibSQLDetail, book: Bookkeeping) => ({
    ...toAttributes(row, book),
    enableNamespaces: current.enableNamespaces,
  });
  const checkpoint = (row: LibSQLDetail) =>
    Effect.andThen(
      recordable(row),
      Effect.suspend(() => checkpointAttempt(fqn, LIBSQL_TYPE, instanceId, attributes(row, book))),
    );
  // A service found was deployed, so the database may hold data from now on.
  const deployedSeen = (row: LibSQLDetail) =>
    Effect.gen(function* () {
      if (book.neverDeployed !== true) return;
      book = { ...book, neverDeployed: undefined };
      yield* checkpoint(row);
    });
  if (service !== undefined) {
    yield* deployedSeen(live);
    yield* checkService(live, service);
  }
  // A database that may hold data and whose service is shown absent is
  // made again only on its listed volume.
  if (service === undefined && mayHoldData(book)) yield* volumeShown(databaseId, current);

  // Dokploy resets the image and `enableNamespaces` on an update that
  // leaves them out, as the dashboard's may; they are written back.
  const repairs =
    live.dockerImage !== LIBSQL_IMAGE || live.enableNamespaces !== desired.enableNamespaces;
  const preserved = { dockerImage: LIBSQL_IMAGE, enableNamespaces: desired.enableNamespaces };
  const deploying =
    current.rolloutPending === true ||
    current.rollout === undefined ||
    repairs ||
    service === undefined ||
    !runsExpected(service, live, expected);
  const name = news.name ?? current.name;
  const config = {
    ...(live.name === name ? {} : { name }),
    ...(news.description === undefined || news.description === live.description
      ? {}
      : { description: news.description }),
    ...(deploying && live.rollbackConfigSwarm === null
      ? { rollbackConfigSwarm: STOP_FIRST_ROLLBACK }
      : {}),
  };
  const relabel = liveMarker !== expected;
  const writes = relabel || repairs || Object.keys(config).length > 0;

  if (writes || deploying) {
    yield* checkSingleNode(databaseId);
    yield* target.assertWritable;
    // Until this reconcile returns, state records that a deploy is due, so
    // a run that stops part way deploys again next time.
    if (deploying) book = { ...book, rolloutPending: true };
    const recorded = yield* checkpoint(live);
    // Drift repair's row is not in flight, so a repair of what runs, which
    // needs a deploy, cannot be recorded first.
    if (!recorded && repairs) {
      return yield* new DatabaseRepairNeedsDeploy({ engine: KIND, action: "repair", databaseId });
    }
  }
  if (relabel) {
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guard;
    yield* LibSQLApi.update(databaseId, {
      ...preserved,
      labelsSwarm: withMarker(fresh.labelsSwarm, expected),
    });
    witness = expected;
    const labeled = yield* guard;
    book = { ...book, markerValue: expected };
    yield* checkpoint(labeled);
  }
  if (Object.keys(config).length > 0 || (repairs && !relabel)) {
    yield* guard;
    yield* LibSQLApi.update(databaseId, { ...preserved, ...config });
  }

  let deployed: DatabaseRolloutSucceeded | undefined;
  if (deploying) {
    // The row must still hold what this run wrote.
    const holdsWrite = Effect.fn(function* (row: LibSQLDetail) {
      yield* sameAppName(row, current.appName, "deploy");
      yield* checkRow(row, desired);
      if (
        row.dockerImage !== LIBSQL_IMAGE ||
        row.enableNamespaces !== desired.enableNamespaces ||
        !isStopFirst(row.rollbackConfigSwarm)
      ) {
        return yield* new DatabaseConfigChanged({ engine: KIND, databaseId });
      }
    });
    const fresh = yield* guard;
    yield* holdsWrite(fresh);
    // Dokploy builds the service from the row it reads when the deploy
    // starts, so the row read last before the send must be the one the
    // rollout is judged against.
    const unchanged = Effect.fn(function* (row: LibSQLDetail) {
      if (row.appName !== fresh.appName) {
        return yield* new DatabaseAppNameChanged({
          engine: KIND,
          databaseId,
          appName: fresh.appName,
          live: row.appName,
          withheld: "deploy",
        });
      }
      yield* holdsWrite(row);
      if (row.applicationStatus === "running") {
        return yield* new DatabaseStillDeploying({ engine: KIND, databaseId });
      }
      if (
        !sameSecret(row.databasePassword, fresh.databasePassword) ||
        row.databaseUser !== fresh.databaseUser
      ) {
        return yield* new DatabaseConfigChanged({ engine: KIND, databaseId });
      }
    });
    const firstDeploy = book.neverDeployed === true;
    let admittedAbsent = false;
    // Whether Dokploy refused the send itself at its permission check.
    let sendDenied = false;
    const sending = LibSQLApi.deploy(databaseId).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          sendDenied =
            error._tag === "Dokploy.RequestFailed" &&
            (error.reason === "Forbidden" || error.reason === "Unauthorized");
        }),
      ),
    );
    // Once the deploy is sent, state no longer says there was none.
    const sent =
      book.neverDeployed === true
        ? Effect.suspend(() => {
            book = { ...book, neverDeployed: undefined };
            return checkpoint(fresh);
          })
        : Effect.void;
    deployed = yield* databaseRollout(databaseReads, {
      engine: KIND,
      databaseId,
      appName: fresh.appName,
      serviceId: service?.id ?? current.serviceId,
      neverDeployed: book.neverDeployed === true,
      found: () => deployedSeen(fresh),
      admit: (serviceNow) =>
        Effect.gen(function* () {
          admittedAbsent = serviceNow === undefined;
          if (serviceNow !== undefined) yield* checkService(fresh, serviceNow);
          else if (mayHoldData(book)) yield* volumeShown(databaseId, current);
          yield* unchanged(yield* guard);
        }),
      send: Effect.andThen(sent, sending),
      expected: expectedSpec(fresh, expected),
      timeout: desired.timeout,
      settle: desired.settle,
    }).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          // A first deploy refused before Dokploy touched anything, whose
          // service is still shown absent, leaves a database that never
          // ran: the next run may start it on a new volume.
          if (
            firstDeploy &&
            admittedAbsent &&
            (sendDenied ||
              (error instanceof DatabaseDeployFailed && error.reason === "rejected")) &&
            (yield* notDeploying(databaseId)) &&
            (yield* shownAbsent(databaseId, fresh.appName))
          ) {
            book = { ...book, neverDeployed: true };
            yield* checkpoint(fresh);
          }
        }),
      ),
    );
    book = { ...book, serviceId: deployed.serviceId };
  }

  const after =
    writes || deploying
      ? yield* Effect.tap(LibSQLApi.one(databaseId), (row) =>
          Effect.andThen(
            Effect.andThen(checkPlacement(row, news.environmentId, stamp), onHost(row)),
            recordable(row),
          ),
        )
      : live;
  return attributes(after, {
    ...book,
    rollout: deployed === undefined ? current.rollout : { image: LIBSQL_IMAGE },
    rolloutPending: undefined,
  });
});

/** The provider of `Dokploy.LibSQL`. */
export const libsqlProvider = () => {
  const refusals = (fqn: string) =>
    Effect.andThen(
      refuseRename(fqn, (formerFqns) => new DatabaseRenameUnsupported({ fqn, formerFqns })),
      refuseTypeChange(fqn, LIBSQL_TYPE, DatabaseTypeChanged),
    );

  return {
    stables: ["libsqlId", "appName"] as Array<"libsqlId" | "appName">,

    diff: Effect.fn(function* (input: {
      readonly fqn: string;
      readonly olds: LibSQLProps | undefined;
      readonly news: unknown;
      readonly output: LibSQLAttributes | undefined;
    }) {
      const { fqn, olds, output } = input;
      yield* refusals(fqn);
      yield* checkDeclared(input.news);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const databaseId = output.libsqlId;
      const environmentId = (input.news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        return yield* new DatabaseReplacementRefused({
          engine: KIND,
          databaseId,
          reason: "environment",
        });
      }
      // The answer is kept for the plan and its apply, so every diff of
      // this deploy gets the same one.
      const exists = yield* existsNow(
        databaseId,
        output.environmentId,
        Effect.flatMap(findLibsql(databaseId), (live) =>
          live === undefined
            ? Effect.succeed(false)
            : onHost(live).pipe(
                Effect.andThen(sameAppName(live, output.appName, "read")),
                Effect.as(true),
              ),
        ),
      ).pipe(
        cached(
          JSON.stringify([
            "exists",
            KIND,
            output.target.origin,
            output.target.organizationId,
            output.target.instanceId,
            databaseId,
          ]),
        ),
      );
      if (!exists) {
        // A database that may hold data is never made again on a new volume.
        if (mayHoldData(output)) {
          return yield* new LibSQLRowLost({
            databaseId,
            appName: output.appName,
            dataVolume: output.dataVolume,
          });
        }
        yield* oldServiceGone(databaseId, output);
        return { action: "replace" as const };
      }
      if (!isResolved(input.news)) {
        yield* planRecovery(databaseId, output);
        return output.rolloutPending === true ? { action: "update" as const } : undefined;
      }
      const news = input.news as LibSQLProps;
      const desired = yield* checkProps(news);
      const changed = fixedChange(desired, output, olds);
      if (changed !== undefined) {
        return yield* new LibSQLChangeUnsupported({ databaseId, field: changed });
      }
      if (
        output.rolloutPending === true ||
        output.rollout === undefined ||
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description)
      ) {
        yield* planRecovery(databaseId, output);
        return { action: "update" as const };
      }
      // The row and the service as they are now.
      const row = yield* findLibsql(databaseId);
      if (row === undefined) return { action: "update" as const };
      yield* onHost(row);
      yield* sameAppName(row, output.appName, "read");
      // A service built from changed credentials matches the changed row,
      // so the row is checked against the declaration first.
      yield* checkCredentials(row, desired);
      if (row.dockerImage !== LIBSQL_IMAGE || row.enableNamespaces !== output.enableNamespaces) {
        return { action: "update" as const };
      }
      const service = yield* findService(
        serviceQuery(databaseId, output.appName, output.serviceId, false),
        "writes",
      );
      if (service === undefined) {
        yield* volumeShown(databaseId, output);
        return { action: "update" as const };
      }
      const marker = output.markerValue ?? markerLabel(row.labelsSwarm) ?? "";
      return runsExpected(service, row, marker) ? undefined : { action: "update" as const };
    }),

    read: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly olds: LibSQLProps | undefined;
      readonly output: LibSQLAttributes | undefined;
      readonly previous?: LibSQLAttributes;
    }) {
      const { id, fqn, instanceId, olds, output, previous } = input;
      yield* refusals(fqn);
      if (output === undefined) yield* checkDeclared(olds);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findLibsql(output.libsqlId);
        if (live === undefined) return undefined;
        yield* onHost(live);
        yield* sameAppName(live, output.appName, "read");
        const resolved = yield* DockerApi.resolveService(
          serviceQuery(output.libsqlId, output.appName, output.serviceId, false),
          DockerApi.LOCAL,
        ).pipe(Effect.orElseSucceed(() => undefined));
        // The service id is the one Docker reports now; one that cannot be
        // read keeps the hint. A service found ends the first deploy.
        return toAttributes(live, {
          ...bookkeeping(output),
          serviceId:
            resolved?._tag === "Found"
              ? resolved.service.id
              : resolved?._tag === "Absent"
                ? undefined
                : output.serviceId,
          ...(resolved?._tag === "Found" ? { neverDeployed: undefined } : {}),
        });
      }
      if (olds === undefined) return undefined;
      return yield* findCreated({
        id,
        instanceId,
        environmentId: olds.environmentId,
        name: olds.name,
        owner: yield* currentOwner(fqn),
        stamp,
      });
    }),

    reconcile: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly news: LibSQLProps;
      readonly olds: LibSQLProps | undefined;
      readonly output: LibSQLAttributes | undefined;
      readonly session: Session;
    }) {
      const { id, fqn, instanceId, news } = input;
      const { olds, output } = yield* beginReconcile(
        fqn,
        LIBSQL_TYPE,
        instanceId,
        input.olds,
        input.output,
      );
      yield* refusals(fqn);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(news);
      if (output !== undefined) {
        if (news.environmentId !== output.environmentId) {
          return yield* new DatabaseReplacementRefused({
            engine: KIND,
            databaseId: output.libsqlId,
            reason: "environment",
          });
        }
        const changed = fixedChange(desired, output, olds);
        if (changed !== undefined) {
          return yield* new LibSQLChangeUnsupported({
            databaseId: output.libsqlId,
            field: changed,
          });
        }
      }
      const owner = yield* currentOwner(fqn);
      const lookup = {
        id,
        instanceId,
        environmentId: news.environmentId,
        name: news.name,
        owner,
        stamp,
      };
      // Props that were unresolved during the plan skip `read`, so the
      // lookup for an interrupted create runs here too.
      let current = output ?? (yield* findCreated(lookup));
      if (current === undefined) {
        // Drift repair hands reconcile no output, but its row still records
        // the database it lost, whose service may remain beside a new one.
        const recorded = (yield* stateRow(fqn, LIBSQL_TYPE))?.attr as
          | Partial<LibSQLAttributes>
          | undefined;
        if (
          typeof recorded?.libsqlId === "string" &&
          typeof recorded.appName === "string" &&
          !(yield* inFlight(fqn, LIBSQL_TYPE, instanceId))
        ) {
          const dataVolume = recorded.dataVolume ?? `${recorded.appName}-data`;
          if (mayHoldData(recorded)) {
            return yield* new LibSQLRowLost({
              databaseId: recorded.libsqlId,
              appName: recorded.appName,
              dataVolume,
            });
          }
          return yield* new DatabaseRepairNeedsDeploy({
            engine: KIND,
            action: "create",
            databaseId: recorded.libsqlId,
            appName: recorded.appName,
            dataVolume,
          });
        }
        yield* checkSingleNode(undefined);
        const base = yield* appNameBase(id, instanceId);
        yield* target.assertWritable;
        // Dokploy answers `true` with no id, so the row is found again
        // either way; a lost answer may still have made it.
        const lost = yield* LibSQLApi.create({
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          description: news.description ?? null,
          databaseUser: desired.databaseUser,
          password: desired.password,
          enableNamespaces: desired.enableNamespaces,
        }).pipe(
          Effect.as(undefined),
          Effect.catchIf(outcomeUnknown, (error) => Effect.succeed(error)),
        );
        const made = yield* findCreated(lookup);
        if (made === undefined) {
          return yield* (
            lost ??
            new LibSQLCreateUnconfirmed({
              environmentId: news.environmentId,
              databaseName: news.name ?? base,
            })
          );
        }
        current = { ...made, neverDeployed: true };
        yield* checkpointAttempt(fqn, LIBSQL_TYPE, instanceId, {
          ...current,
          rolloutPending: true,
        });
      }
      const converging: Converge = { fqn, instanceId, news, current, desired, owner, stamp };
      return yield* converge(converging).pipe(
        withDatabaseLock(stamp.origin, KIND, current.libsqlId),
      );
    }),

    delete: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly output: LibSQLAttributes;
      readonly session: Session;
    }) {
      const { id, fqn, instanceId, output, session } = input;
      yield* refuseTypeChange(fqn, LIBSQL_TYPE, DatabaseTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const databaseId = output.libsqlId;
      const kept = keptOnDestroy(output);
      yield* Effect.gen(function* () {
        const live = yield* settled(databaseId);
        if (live === undefined) {
          // A delete that removed the row may have left the service.
          if (kept === undefined)
            yield* awaitServiceGone(databaseId, output.appName, output.serviceId);
          return;
        }
        // A database moved to another environment or organization is no
        // longer this stack's to remove.
        if (
          live.environment.project.organizationId !== output.target.organizationId ||
          live.environmentId !== output.environmentId
        ) {
          yield* session.note(
            `Kept libsql database ${output.name} (${databaseId}): it is no longer in the environment ${output.environmentId} state records. Nothing was sent.`,
          );
          return;
        }
        yield* sameAppName(live, output.appName, "remove");
        if (kept !== undefined) {
          yield* session.note(
            `Left libsql database ${output.name} alone: this stack never claimed it.`,
          );
          return;
        }
        // The label this resource must find on the row, or `undefined` for
        // a create interrupted before its label.
        let witness: string | undefined;
        if (output.markerValue !== undefined || markerLabel(live.labelsSwarm) !== undefined) {
          const expected = workloadMarker(yield* currentOwner(fqn), "created", databaseId);
          if (
            (output.markerValue !== undefined && output.markerValue !== expected) ||
            markerLabel(live.labelsSwarm) !== expected
          ) {
            return yield* new DatabaseOwnershipChanged({ engine: KIND, databaseId });
          }
          witness = expected;
        } else if (!matchesBase(live.appName, yield* appNameBase(id, instanceId))) {
          return yield* new DatabaseOwnershipChanged({ engine: KIND, databaseId });
        }
        yield* onHost(live);
        // Before the dependents: an older release refuses to list a database's schedules.
        yield* target.assertDeletable;
        yield* checkDependents(databaseId);
        // Dokploy removes the service by name, so the delete goes ahead only
        // when a service of that name is the database's own, or none is.
        const service = yield* findService(
          serviceQuery(databaseId, output.appName, output.serviceId, output.neverDeployed === true),
          "delete",
        );
        // Again, for one made during the Docker reads.
        yield* checkDependents(databaseId);
        const last = yield* guardWitness(databaseId, witness, output.environmentId, output.target);
        if (last.applicationStatus === "running") {
          return yield* new DatabaseStillDeploying({ engine: KIND, databaseId });
        }
        yield* sameAppName(last, output.appName, "remove");
        // Dokploy swallows the errors of every step of a remove, and its
        // answer may be lost, so a fresh read decides.
        yield* LibSQLApi.remove(databaseId).pipe(
          Effect.catchTags({
            "Dokploy.DatabaseNotFound": () => Effect.void,
            "Dokploy.RequestFailed": (error: RequestFailed) =>
              REFUSED.has(error.reason) ? Effect.fail(error) : Effect.void,
          }),
        );
        if (
          yield* existsNow(
            databaseId,
            live.environmentId,
            Effect.map(findLibsql(databaseId), (row) => row !== undefined),
          )
        ) {
          return yield* new DatabaseDeleteUnconfirmed({ engine: KIND, databaseId });
        }
        yield* awaitServiceGone(databaseId, output.appName, service?.id ?? output.serviceId);
        yield* session.note(
          `Kept the data volume ${output.appName}-data of libsql database ${output.name}. Remove it by hand when the data is no longer needed.`,
        );
      }).pipe(withDatabaseLock(output.target.origin, KIND, databaseId));
    }),
  };
};
