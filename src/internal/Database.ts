import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Duration, Effect, Option, Redacted, Schedule } from "effect";
import * as DatabaseApi from "../api/database.ts";
import type { DatabaseDetail, Engine } from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
import { RequestFailed } from "../api/errors.ts";
import * as ProjectApi from "../api/project.ts";
import * as VolumeBackupApi from "../api/volumeBackup.ts";
import { appNameBase } from "../Application.ts";
import { keptOnDestroy } from "./Adoption.ts";
import { finalClaim, recordedElsewhere, releaseClaim } from "./Claim.ts";
import { refuseBindingCycles } from "./Connect.ts";
import {
  identityChange,
  checkAdmission,
  checkEnvKeysNamed,
  checkProps,
  checkDeclared,
  checkRow,
  checkService,
  checkSupport,
  DatabaseAdoptionWithdrawn,
  DatabaseAppNameChanged,
  DatabaseConfigChanged,
  DatabaseCreateUnrecorded,
  DatabaseDeleteUnconfirmed,
  DatabaseHasDependents,
  DatabaseIdChanged,
  DatabaseImageChangeRefused,
  DatabaseManagedElsewhere,
  DatabaseNodeChanged,
  DatabaseNotInEnvironment,
  DatabaseNotInOrganization,
  DatabaseNotOnServer,
  DatabaseOwnedElsewhere,
  DatabaseOwnershipAmbiguous,
  DatabaseOwnershipChanged,
  DatabasePasswordUnconfirmed,
  DatabasePasswordUnsettled,
  DatabasePortStillPublished,
  DatabasePortUnknown,
  DatabasePortUnpublished,
  DatabaseRenameUnsupported,
  DatabaseRepairNeedsDeploy,
  DatabaseReplacementRefused,
  DatabaseNodeUnverified,
  DatabaseNukeRefused,
  DatabaseServiceLeft,
  DatabaseServiceRemains,
  DatabaseStillDeploying,
  DatabaseServiceRemovalUnconfirmed,
  DatabaseServiceRollingOut,
  DatabaseServicesRemain,
  DatabaseSingleNodeRequired,
  DatabaseTypeChanged,
  DatabaseVolumeMissing,
  imageChange,
  parseImage,
  type ParsedImage,
  isStopFirst,
  plain,
  sameSecret,
  type AnyEngine,
  type DatabaseEngine,
  type DatabaseProps,
  type DesiredDatabase,
  type ReplacementReason,
} from "./DatabaseChecks.ts";
import {
  DatabaseDeployFailed,
  databaseRollout,
  placedDatabaseReads,
  runsConfig,
  withDatabaseLock,
  type DatabaseRolloutSucceeded,
  type ExpectedSpec,
} from "./DatabaseDeploy.ts";
import { isOwnImage } from "./Deploy.ts";
import { outcomeUnknown } from "./DeployQueue.ts";
import { prepareEnv, sameEnv, swarmEnv, type EnvMap } from "./Env.ts";
import { confirmedExists, existsNow, ObjectGone } from "./Gone.ts";
import { checkNukeOrigin } from "./NukeOrigin.ts";
import { decodeMarker, type Owner } from "./ProjectMarker.ts";
import { requireFullView } from "./References.ts";
import { requireRelease } from "./Release.ts";
import { refuseRename } from "./Rename.ts";
import {
  serverPlacement,
  WorkloadServerUnusable,
  type ServerPlacement,
} from "./ServerPlacement.ts";
import { managedServices } from "./ServiceApplication.ts";
import {
  beginReconcile,
  checkpointAttempt,
  createIntent,
  duringReplacement,
  failGone,
  inFlight,
  recordCreateIntent,
  refuseTypeChange,
  stateRow,
} from "./StateRow.ts";
import { Target, type TargetStamp } from "./Target.ts";
import {
  markerLabel,
  matchesBase,
  readMarker,
  withMarker,
  withoutMarker,
  workloadMarker,
} from "./WorkloadMarker.ts";

// The lifecycle every database engine shares. An engine is a descriptor
// (`DatabaseChecks.ts`): its props, image rules, the columns fixed when the
// database is first initialized, how its password changes, where its data
// lives and what its container is given. The engine's own resource file
// names the descriptor and its props; everything that talks to Dokploy is
// here.

export interface DatabaseRollout {
  readonly image: string;
  /** An opaque revision of the env, or `unmanaged`. */
  readonly env: string;
  readonly externalPort: number | null;
  /** For an engine whose password only a deploy changes: an opaque revision of it. */
  readonly password?: string;
}

/** The attributes every database engine records, besides its id. */
export interface DatabaseAttributes {
  /** Dokploy's name for the Swarm service: the generated base plus six characters. */
  appName: string;
  name: string;
  description: string | null;
  environmentId: string;
  projectId: string;
  /** The remote server the database runs on; absent on the Dokploy host. */
  serverId?: string;
  /**
   * The Swarm node of that server, recorded when the server was first
   * checked for the database. Every later Docker read and write requires
   * it, so another machine that takes the server's address is never read
   * or written as the database's.
   */
  nodeId?: string;
  /** The image the database row holds. */
  image: string;
  databaseName?: string;
  databaseUser?: string;
  /** The published port the row holds, or `null`. */
  externalPort: number | null;
  /** The host other services in the Dokploy network reach the database by. */
  host: string;
  /** The database's port inside the Dokploy network. */
  port: number;
  /** The Docker volume holding the data. Destroy keeps it. */
  dataVolume: string;
  /** An opaque, random revision of the env, present while `env` is managed and applied. */
  envRevision?: string;
  /** An opaque, random revision of the password, present while the row holds the declared one. */
  passwordRevision?: string;
  /** What the last successful deploy ran. */
  rollout?: DatabaseRollout;
  /** The full id of the Swarm service the last successful deploy ran on. Only a hint. */
  serviceId?: string;
  /** Set while a reconcile that deploys is part way through. */
  rolloutPending?: boolean;
  /**
   * Set right before a password change is sent, until one is confirmed. The
   * command runs outside the transaction that writes the row, so a change
   * whose answer was lost, or that failed, may have reached the database
   * while the row kept the old password.
   */
  passwordPending?: true;
  /**
   * Set from the create until the first deploy is sent, and again when
   * that deploy was refused before Dokploy touched the service. Cleared
   * for good once a service of the database is found.
   */
  neverDeployed?: true;
  /** The exact ownership label value. */
  markerValue?: string;
  /** The Dokploy instance and organization the database lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing database rather than creating it. */
  adopted: boolean;
  /** Whether the claim is complete. */
  claimed: boolean;
}

/** The props of an engine, with its id field, as the hooks read them. */
type PropsOf<Id extends string, P> = P & { readonly [K in Id]?: string };
/** The attributes of an engine, with its id field. */
export type AttributesOf<Id extends string> = DatabaseAttributes & { readonly [K in Id]: string };

/**
 * The rollback config written before a deploy. For a `null` column Dokploy
 * writes its own, which is start-first and would run two copies on one
 * volume. A `null` update column is fine: Dokploy writes stop-first for a
 * database.
 */
const STOP_FIRST_ROLLBACK = { Parallelism: 1, Order: "stop-first" } as const;

/**
 * Fail unless Swarm lists exactly one node, which holds the data volume.
 * A remote server's placement was checked for that already.
 */
const checkSingleNode = Effect.fn(function* (
  engine: Engine,
  databaseId: string | undefined,
  placement: DockerApi.Placement,
) {
  if (placement._tag === "Server") return;
  const nodes = yield* DockerApi.nodes(placement);
  if (nodes?.length !== 1) {
    return yield* new DatabaseSingleNodeRequired({ engine, databaseId, nodes: nodes?.length });
  }
});

/**
 * The service of the database on the Docker of `placement`, or
 * `undefined` when it has none. One that can be neither found nor shown
 * absent fails before `withheld` is done. On a server, absence counts only
 * when proven between two reads of the recorded node (`resolveService`).
 */
const findService = Effect.fn(function* (
  engine: Engine,
  query: Omit<DockerApi.ServiceQuery, "workload">,
  withheld: DockerApi.ServiceUnverifiable["withheld"],
  placement: DockerApi.Placement,
) {
  const resolved = yield* DockerApi.resolveService({ ...query, workload: engine }, placement);
  if (resolved._tag === "Unverifiable") {
    return yield* new DockerApi.ServiceUnverifiable({
      applicationId: query.applicationId,
      appName: query.appName,
      workload: engine,
      reason: resolved.reason,
      withheld,
    });
  }
  return resolved._tag === "Found" ? resolved.service : undefined;
});

/**
 * Whether the service of the database is shown absent on the Docker of
 * `placement`: on a server, between two reads of the recorded node. The
 * proof is the one any database needs, not the empty reads that suffice
 * on the Dokploy host for one never deployed: this asks whether a deploy
 * made the service. A service found, one that cannot be read, or a node
 * that changed or cannot be read, is `false`.
 */
const shownAbsent = (
  engine: Engine,
  databaseId: string,
  appName: string,
  placement: DockerApi.Placement,
) =>
  Effect.gen(function* () {
    yield* recheckNode(placement);
    const resolved = yield* DockerApi.resolveService(
      { applicationId: databaseId, appName, workload: engine, neverDeployed: false },
      placement,
    );
    yield* recheckNode(placement);
    return resolved._tag === "Absent";
  }).pipe(Effect.orElseSucceed(() => false));

/**
 * Whether the row reads as not deploying: Dokploy marks it `running` from
 * the start of a deploy until it ends. A row that cannot be read is
 * `false`.
 */
const notDeploying = (engine: Engine, databaseId: string) =>
  DatabaseApi.one(engine, databaseId).pipe(
    Effect.map((row) => row.applicationStatus !== "running"),
    Effect.orElseSucceed(() => false),
  );

/**
 * Whether the database may hold data from before: anything but a row this
 * stack created and has never sent a deploy. An adopted row, or one with
 * no verified deploy of this stack, may have run before, and a transfer in
 * the dashboard that fails after it removed the source service and volume
 * puts the row back on the source (`services/transfer.ts:499-518,545-581`,
 * v0.31.4). Its gone service is made again only while Docker lists its
 * data volume, as for one this stack deployed: Docker would create the
 * volume empty.
 */
const mayHoldData = (current: Pick<DatabaseAttributes, "adopted" | "neverDeployed">) =>
  current.adopted || current.neverDeployed !== true;

/**
 * The image a declared one is compared with when no service runs: what
 * the last verified deploy ran, else the row's. Even a database that never
 * ran is held to it: no read proves its volume is empty.
 */
const recordedImage = (current: DatabaseAttributes) => current.rollout?.image ?? current.image;

/**
 * The host port `service` publishes the database's port on, or `null`:
 * only a TCP publication of the engine's port counts, since a client
 * reaches the database over TCP. A service shown absent publishes none.
 * Read, plan, admission and the final attributes all use this.
 */
const publishedTcp = (
  engine: { readonly port: number },
  service: DockerApi.Service | undefined,
): number | null =>
  service?.ports.find((item) => item.target === engine.port && item.protocol === "tcp")
    ?.published ?? null;

// ---------------------------------------------------------------------------
// Attributes.

type Bookkeeping = Pick<
  DatabaseAttributes,
  | "nodeId"
  | "envRevision"
  | "passwordRevision"
  | "rollout"
  | "serviceId"
  | "rolloutPending"
  | "passwordPending"
  | "neverDeployed"
  | "markerValue"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: DatabaseAttributes): Bookkeeping => ({
  ...(attributes.nodeId === undefined ? {} : { nodeId: attributes.nodeId }),
  envRevision: attributes.envRevision,
  passwordRevision: attributes.passwordRevision,
  rollout: attributes.rollout,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
  ...(attributes.passwordPending === true ? { passwordPending: true as const } : {}),
  neverDeployed: attributes.neverDeployed,
  markerValue: attributes.markerValue,
  target: attributes.target,
  adopted: attributes.adopted,
  claimed: attributes.claimed,
});

/** A candidate, adopted or looked up: nothing is managed yet. */
const unmanaged = (target: TargetStamp, adopted: boolean): Bookkeeping => ({
  target,
  adopted,
  claimed: false,
});

/** The attributes of `live`: no password, env value or label but the marker reaches them. */
const toAttributes = <Id extends string>(
  engine: { readonly idField: Id; readonly port: number },
  live: DatabaseDetail,
  book: Bookkeeping,
): AttributesOf<Id> =>
  ({
    [engine.idField]: live.databaseId,
    appName: live.appName,
    name: live.name,
    description: live.description,
    environmentId: live.environmentId,
    projectId: live.environment.projectId,
    ...(live.serverId === null ? {} : { serverId: live.serverId }),
    image: live.dockerImage,
    ...(live.databaseName === undefined ? {} : { databaseName: live.databaseName }),
    ...(live.databaseUser === undefined ? {} : { databaseUser: live.databaseUser }),
    externalPort: live.externalPort,
    host: live.appName,
    port: engine.port,
    dataVolume: `${live.appName}-data`,
    ...book,
  }) as AttributesOf<Id>;

const sameRollout = (a: DatabaseRollout, b: DatabaseRollout | undefined) =>
  b !== undefined &&
  a.image === b.image &&
  a.env === b.env &&
  a.externalPort === b.externalPort &&
  a.password === b.password;

/** A fresh opaque revision, unrelated to any value. */
const randomRevision = Effect.sync(() =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""),
);

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/** The id the props name, a string once resolved, or `undefined`. */
const propId = (engine: AnyEngine, props: object | undefined): unknown =>
  props === undefined ? undefined : (props as Record<string, unknown>)[engine.idField];

const idOf = (engine: AnyEngine, attributes: DatabaseAttributes) =>
  (attributes as unknown as Record<string, string>)[engine.idField]!;

// ---------------------------------------------------------------------------
// Reads.

const findDatabase = (engine: Engine, databaseId: string) =>
  DatabaseApi.one(engine, databaseId).pipe(
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.undefined),
  );

const environmentDatabases = (environmentId: string, engine: Engine) =>
  DatabaseApi.inEnvironment(environmentId, engine).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

/** Whether the database exists, with a reported absence confirmed by its environment's list. */
const databaseExistsNow = (engine: Engine, databaseId: string, environmentId: string) =>
  existsNow(
    engine,
    databaseId,
    Effect.map(findDatabase(engine, databaseId), (live) => live !== undefined),
    Effect.map(environmentDatabases(environmentId, engine), (entries) =>
      entries.some((entry) => entry.databaseId === databaseId),
    ),
  );

const readLive = (engine: AnyEngine, current: DatabaseAttributes, news: object) => {
  const databaseId = idOf(engine, current);
  return Effect.flatMap(findDatabase(engine.engine, databaseId), (live) =>
    live === undefined
      ? Effect.fail(
          new ObjectGone({
            object: engine.engine,
            id: databaseId,
            replaceable: !current.adopted && propId(engine, news) === undefined,
          }),
        )
      : Effect.succeed(live),
  );
};

/**
 * Fail with {@link DatabaseAppNameChanged} unless `live` still names the
 * service state records: Dokploy deploys and removes the service its row
 * names, so a row renamed since is neither reported nor removed as the
 * recorded database.
 */
const sameAppName = (
  engine: Engine,
  live: Pick<DatabaseDetail, "databaseId" | "appName">,
  recorded: string,
  withheld: DatabaseAppNameChanged["withheld"],
) =>
  live.appName === recorded
    ? Effect.void
    : Effect.fail(
        new DatabaseAppNameChanged({
          engine,
          databaseId: live.databaseId,
          appName: recorded,
          live: live.appName,
          withheld,
        }),
      );

/**
 * `live`, or {@link DatabaseNotOnServer} unless it runs where `serverId`
 * says, the Dokploy host for `null`. Dokploy's `move` changes only the
 * environment (`routers/postgres.ts:482-517`, v0.31.4), but every read
 * that a write, a deploy, a delete or state follows is checked.
 */
const onServer = <L extends Pick<DatabaseDetail, "databaseId" | "serverId">>(
  engine: Engine,
  live: L,
  serverId: string | null,
): Effect.Effect<L, DatabaseNotOnServer> =>
  live.serverId === serverId
    ? Effect.succeed(live)
    : Effect.fail(
        new DatabaseNotOnServer({
          engine,
          databaseId: live.databaseId,
          serverId,
          live: live.serverId,
        }),
      );

/**
 * Fail unless the live database runs where `serverId` says, the Dokploy
 * host for `null`, and return the placement its Docker reads go to. On a
 * server, the server must take workloads and run one Swarm node: `nodeId`
 * when one was recorded.
 */
const placementOf = Effect.fn(function* (
  engine: Engine,
  live: Pick<DatabaseDetail, "databaseId" | "serverId">,
  serverId: string | null,
  nodeId: string | undefined,
) {
  yield* onServer(engine, live, serverId);
  return serverId === null ? DockerApi.LOCAL : yield* serverPlacement(serverId, nodeId);
});

/** The node id state records for `placement`: none on the Dokploy host. */
const nodeOf = (placement: DockerApi.Placement): Pick<Bookkeeping, "nodeId"> =>
  placement._tag === "Server" ? { nodeId: placement.nodeId } : {};

/**
 * On a server, read its Swarm again and fail with
 * {@link WorkloadServerUnusable} unless it is still the one node recorded:
 * run right before every write is sent, and after a deploy is verified, so
 * the Docker reads in between came from the recorded machine.
 */
const recheckNode = (placement: DockerApi.Placement) =>
  placement._tag === "Server"
    ? Effect.asVoid(serverPlacement(placement.serverId, placement.nodeId))
    : Effect.void;

/**
 * Fail as {@link DatabaseNodeUnverified} when `check`, a read of the
 * database's server, fails: before a remove, or after a deploy was sent.
 */
const nodeUnverified =
  (fields: Omit<ConstructorParameters<typeof DatabaseNodeUnverified>[0], "reason">) =>
  <A, E, R>(check: Effect.Effect<A, E, R>) =>
    Effect.mapError(
      check,
      (error: E) =>
        new DatabaseNodeUnverified({
          ...fields,
          reason: error instanceof WorkloadServerUnusable ? error.reason : ("unread" as const),
        }),
    );

/** Where a database must be: its server, `null` for the Dokploy host, environment and organization. */
interface Where {
  readonly serverId: string | null;
  readonly environmentId: string;
  readonly stamp: TargetStamp;
}

/**
 * Read the database again and fail, before anything more is sent, unless
 * it is still where `where` says, its environment and organization
 * included, and its label is exactly `witness`, or still absent when
 * that is `undefined`. Dokploy's `move` keeps the row's id and label
 * (`routers/postgres.ts:482-517`, v0.31.4).
 */
const guardWitness = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  witness: string | undefined,
  where: Where,
) {
  const live = yield* DatabaseApi.one(engine, databaseId);
  yield* checkWhere(engine, live, where);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new DatabaseOwnershipChanged({ engine, databaseId });
  }
  return live;
});

/** Fail unless `live` is where `where` says. */
const checkWhere = Effect.fn(function* (engine: Engine, live: DatabaseDetail, where: Where) {
  yield* onServer(engine, live, where.serverId);
  yield* checkPlacement(engine, live, where.environmentId, where.stamp);
});

/**
 * Where `live` is now, for a message, when it left the organization or the
 * environment `recorded` names, or `undefined`.
 */
const movedFrom = (live: DatabaseDetail, recorded: DatabaseAttributes) =>
  live.environment.project.organizationId !== recorded.target.organizationId
    ? `organization ${live.environment.project.organizationId}`
    : live.environmentId !== recorded.environmentId
      ? `environment ${live.environmentId} of project ${live.environment.projectId}`
      : undefined;

/** Fail unless the organization and environment are the target's and the declared one. */
const checkPlacement = (
  engine: Engine,
  live: DatabaseDetail,
  environmentId: string,
  stamp: TargetStamp,
) => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(new DatabaseNotInOrganization({ engine, databaseId: live.databaseId }));
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new DatabaseNotInEnvironment({ engine, databaseId: live.databaseId, environmentId }),
    );
  }
  return Effect.void;
};

/**
 * What the database's service must run after a deploy of `live` that
 * publishes `port`: the container env and arguments Dokploy builds from
 * the row, the data volume on the declared image's data directory, and
 * the owner label.
 */
const expectedSpec = (
  engine: AnyEngine,
  live: DatabaseDetail,
  desired: DesiredDatabase,
  port: number | null,
  marker: string,
): ExpectedSpec => {
  const env = live.env === null ? "" : Redacted.value(live.env);
  return {
    image: live.dockerImage,
    env: swarmEnv(Redacted.make(`${engine.containerEnv(live)}${env === "" ? "" : `\n${env}`}`)),
    command: engine.command,
    args: Redacted.make(engine.args(live)),
    ...(engine.otherArgs === undefined ? {} : { otherArgs: Redacted.make(engine.otherArgs(live)) }),
    ports:
      port === null
        ? []
        : [{ published: port, target: engine.port, protocol: "tcp", publishMode: "host" }],
    mount: { source: `${live.appName}-data`, target: engine.dataTarget(desired.parsed) },
    ...(engine.dataInWorkingDir === true ? { workingDir: engine.dataTarget(desired.parsed) } : {}),
    marker,
  };
};

/**
 * What state records before a create is sent to a remote server: the
 * server and the Swarm node checked for it. A create whose answer is lost
 * is recovered only there, and only while that node runs the server.
 */
interface CreateIntent {
  readonly serverId: string;
  readonly nodeId: string;
}

/** The {@link CreateIntent} state records for the generation `instanceId` at `fqn`, or `undefined`. */
const recordedIntent = Effect.fn(function* (fqn: string, type: string, instanceId: string) {
  const intent = (yield* createIntent(fqn, type, instanceId)) as Partial<CreateIntent> | undefined;
  return typeof intent?.serverId === "string" && typeof intent.nodeId === "string"
    ? { serverId: intent.serverId, nodeId: intent.nodeId }
    : undefined;
});

/**
 * The database an interrupted create of this resource made: in the
 * environment, with the intended name, an `appName` that is this
 * resource's base plus Dokploy's six characters, and no label but this
 * resource's own `created` marker. It must run on the server the create
 * was sent for, the Dokploy host when `serverId` is left out: one found
 * elsewhere fails with {@link DatabaseNotOnServer}, so it is neither
 * managed nor taken as a reason to create another.
 */
const findInterrupted = Effect.fn(function* <Id extends string>(
  engine: DatabaseEngine<Engine, Id, DatabaseProps>,
  input: {
    readonly id: string;
    readonly instanceId: string;
    readonly environmentId: unknown;
    readonly serverId: unknown;
    readonly name: string | undefined;
    readonly owner: Owner;
    readonly stamp: TargetStamp;
    /** The server and node the create was sent for, as state records them before it. */
    readonly intent: CreateIntent | undefined;
  },
) {
  if (typeof input.environmentId !== "string") return undefined;
  if (input.serverId !== undefined && typeof input.serverId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId);
  const name = input.name ?? base;
  const entries = (yield* environmentDatabases(input.environmentId, engine.engine)).filter(
    (entry) => entry.name === name && matchesBase(entry.appName, base),
  );
  const found = yield* Effect.forEach(entries, (entry) =>
    findDatabase(engine.engine, entry.databaseId),
  );
  const owned = found.filter((live): live is DatabaseDetail => {
    if (live === undefined) return false;
    const value = markerLabel(live.labelsSwarm);
    return value === undefined || value === workloadMarker(input.owner, "created", live.databaseId);
  });
  if (owned.length > 1) {
    return yield* new DatabaseOwnershipAmbiguous({
      engine: engine.engine,
      databaseIds: owned.map((live) => live.databaseId),
    });
  }
  const [live] = owned;
  if (live === undefined) return undefined;
  // On a server, only where state says the create was sent, and with the
  // node checked for it, which every later Docker read and write requires.
  const { intent } = input;
  if (intent !== undefined) yield* onServer(engine.engine, live, intent.serverId);
  yield* onServer(engine.engine, live, (input.serverId as string | undefined) ?? null);
  if (live.serverId !== null && intent === undefined) {
    return yield* new DatabaseCreateUnrecorded({
      engine: engine.engine,
      databaseId: live.databaseId,
      serverId: live.serverId,
    });
  }
  return toAttributes(engine, live, {
    ...(intent === undefined ? {} : { nodeId: intent.nodeId }),
    // The label goes on before any deploy this resource sends, so a row
    // without it never had one.
    ...(markerLabel(live.labelsSwarm) === undefined ? { neverDeployed: true as const } : {}),
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
});

/**
 * Fail with `DokployReleaseRequired` unless the connected release can
 * create a database of `image`. Only for a create that is about to be
 * sent: a row that exists shows its own data mount, which every deploy and
 * adoption checks.
 */
const checkCreateRelease = Effect.fn(function* (engine: AnyEngine, image: ParsedImage) {
  const feature = engine.createNeeds?.(image);
  if (feature !== undefined) yield* requireRelease(feature);
});

/** The revision to record for a prop: the last one while its value is the same as last time, else a new one. */
const nextRevision = Effect.fn(function* (
  value: string | undefined,
  previous: string | undefined,
  recorded: string | undefined,
) {
  if (value === undefined) return undefined;
  return recorded !== undefined && previous === value ? recorded : yield* randomRevision;
});

const envText = Effect.fn(function* (env: EnvMap | undefined) {
  const prepared = yield* prepareEnv(env);
  return prepared === undefined ? undefined : Redacted.value(prepared.text);
});

const passwordText = (props: DatabaseProps | undefined) =>
  props?.password === undefined ? undefined : plain(props.password);

// A failure that is Dokploy's answer: nothing was done.
const REFUSED = new Set(["BadRequest", "NotFound", "Unauthorized", "Forbidden", "Conflict"]);

interface Converge<Id extends string, P extends DatabaseProps> {
  readonly engine: DatabaseEngine<Engine, Id, P>;
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: PropsOf<Id, P>;
  readonly olds: PropsOf<Id, P> | undefined;
  readonly current: AttributesOf<Id>;
  readonly desired: DesiredDatabase;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly session: { readonly note: (note: string) => Effect.Effect<void> };
}

/**
 * Whether the service's last update settled and a task of its current
 * generation and image runs. Only then does its spec say what runs: a
 * paused or unfinished update leaves a spec no task may run.
 */
const runsCurrentGeneration = Effect.fn(function* (
  appName: string,
  service: DockerApi.Service,
  placement: DockerApi.Placement,
) {
  if (service.updateState !== undefined && service.updateState !== "completed") return false;
  for (const task of yield* DockerApi.tasks(appName, placement)) {
    if (task.desired !== "running" || task.state !== "running") continue;
    const spec = yield* DockerApi.taskSpec(task.taskId, placement);
    if (
      spec?.serviceId === service.id &&
      spec.forceUpdate === service.forceUpdate &&
      isOwnImage(spec.image, service.image)
    ) {
      return true;
    }
  }
  return false;
});

/**
 * Whether the service's rollout settled: it was never updated, or its last
 * update, or the rollback of one, completed. Only then does its spec say
 * which port its tasks publish. Dokploy publishes in host mode and answers
 * once the service is updated, not once its tasks are
 * (`utils/databases/postgres.ts:112-147`, v0.31.4), so while an update
 * runs or is paused a task of the version before may still publish
 * another port. A rollback puts the spec before the update back.
 */
const rolloutSettled = (service: DockerApi.Service) =>
  service.updateState === undefined ||
  service.updateState === "completed" ||
  service.updateState === "rollback_completed";

/**
 * The port to report for `service`: the one its spec publishes once its
 * rollout settled, else `verified`, the last port verified.
 */
const settledPort = (
  engine: { readonly port: number },
  service: DockerApi.Service | undefined,
  verified: number | null,
) => (service === undefined || rolloutSettled(service) ? publishedTcp(engine, service) : verified);

/** The first reconcile of an adoption: checks, then the label and nothing else. */
const claim = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, news, desired, owner, stamp } = input;
  const live = yield* readLive(engine, current, news);
  const databaseId = live.databaseId;
  yield* checkPlacement(engine.engine, live, news.environmentId, stamp);
  // Its Docker reads go to the server it runs on, which must be the one
  // declared and take workloads.
  const serverId = news.serverId ?? null;
  const placement = yield* placementOf(engine.engine, live, serverId, current.nodeId);
  const where: Where = { serverId, environmentId: news.environmentId, stamp };
  const reading = readMarker(markerLabel(live.labelsSwarm), databaseId, owner);
  if (reading.kind === "foreign") {
    return yield* new DatabaseOwnedElsewhere({
      engine: engine.engine,
      databaseId,
      owner: reading.owner,
    });
  }
  if (news.env !== undefined) yield* checkEnvKeysNamed(engine.engine, live, [news.env]);
  // The service must be the database's own, or shown absent, and one this
  // provider deploys over, before anything is reserved or written.
  yield* checkSingleNode(engine.engine, databaseId, placement);
  const service = yield* findService(
    engine.engine,
    { applicationId: databaseId, appName: live.appName, neverDeployed: false },
    "writes",
    placement,
  );
  yield* checkAdmission(engine, live, service, desired, news.env, live.dockerImage);
  // Its spec shows what publishes the port only once its rollout settled.
  if (service !== undefined && !rolloutSettled(service)) {
    return yield* new DatabaseServiceRollingOut({
      engine: engine.engine,
      databaseId,
      appName: live.appName,
      ...(serverId === null ? {} : { serverId }),
    });
  }
  // Another declaration may have claimed the same database in this deploy
  // since the plan offered it to both.
  const holder = yield* finalClaim<AttributesOf<Id>>(
    engine.type,
    input.fqn,
    stamp,
    databaseId,
    (attr) => idOf(engine, attr),
  );
  if (holder !== undefined) {
    return yield* new DatabaseManagedElsewhere({ engine: engine.engine, databaseId, fqn: holder });
  }

  const value = workloadMarker(owner, "adopted", databaseId);
  const marker = markerLabel(live.labelsSwarm);
  let row = live;
  if (marker !== value) {
    yield* (yield* Target).assertWritable;
    // On a server, state records the candidate's server and verified node,
    // still unclaimed, before the label is written, so finishing or
    // abandoning the claim later goes to that node only.
    if (placement._tag === "Server" && current.nodeId !== placement.nodeId) {
      const recorded = yield* checkpointAttempt(
        input.fqn,
        engine.type,
        input.instanceId,
        toAttributes(engine, live, { ...bookkeeping(current), ...nodeOf(placement) }),
      );
      if (!recorded) {
        return yield* new DatabaseRepairNeedsDeploy({
          engine: engine.engine,
          action: "adopt",
          serverId: placement.serverId,
          databaseId,
        });
      }
    }
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guardWitness(engine.engine, databaseId, marker, where);
    yield* recheckNode(placement);
    yield* DatabaseApi.update(engine.engine, databaseId, {
      labelsSwarm: withMarker(fresh.labelsSwarm, value),
    });
    // The claim is complete only once a read shows the marker.
    row = yield* guardWitness(engine.engine, databaseId, value, where);
  }
  // The claim deploys nothing and changes no password. A revision stands
  // for a value only when the row holds it; what runs counts as deployed
  // only when the service runs what a deploy of the row would, and a task
  // of it runs. Otherwise the next reconcile deploys and verifies it.
  const envRevision =
    news.env !== undefined && sameEnv(row.env ?? Redacted.make(""), news.env)
      ? yield* randomRevision
      : undefined;
  const passwordRevision = sameSecret(row.databasePassword, desired.password)
    ? yield* randomRevision
    : undefined;
  const runs =
    service !== undefined &&
    runsConfig(service, expectedSpec(engine, row, desired, row.externalPort, value)) &&
    (yield* runsCurrentGeneration(row.appName, service, placement));
  const attributes = toAttributes(engine, row, {
    ...nodeOf(placement),
    envRevision,
    passwordRevision,
    rollout: runs
      ? {
          image: row.dockerImage,
          env: envRevision ?? "unmanaged",
          externalPort: row.externalPort,
          ...(engine.rotation === "deploy" ? { password: passwordRevision ?? "unmanaged" } : {}),
        }
      : undefined,
    serviceId: service?.id,
    markerValue: value,
    target: stamp,
    adopted: current.adopted,
    claimed: true,
  });
  // The port reported is the one the service publishes, not the number the row stores.
  return { ...attributes, externalPort: publishedTcp(engine, service) };
});

/** Every later reconcile: config, then the deploy, then the password, under the database's lock. */
const converge = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, desired, news, olds, owner, stamp, session } = input;
  const databaseId = idOf(engine, current);
  const kind = engine.engine;
  const target = yield* Target;
  // A deploy still running, such as one whose answer an earlier run lost,
  // builds the service from the row it read when it began and may finish
  // after anything this run sends, so nothing is written or deployed until
  // it ends.
  const live = yield* Effect.flatMap(settledDatabase(kind, databaseId), (found) =>
    found === undefined ? readLive(engine, current, news) : Effect.succeed(found),
  );
  yield* checkPlacement(kind, live, news.environmentId, stamp);
  // Dokploy deploys the service the row names, which must be the one state
  // records.
  yield* sameAppName(kind, live, current.appName, "read");
  // Every Docker read goes to the server the database runs on, which must
  // still be the machine recorded.
  const serverId = news.serverId ?? null;
  const placement = yield* placementOf(kind, live, serverId, current.nodeId);
  const where: Where = { serverId, environmentId: news.environmentId, stamp };

  // The label is the ownership witness, checked again on every write.
  const liveMarker = markerLabel(live.labelsSwarm);
  const reading = readMarker(liveMarker, databaseId, owner);
  if (reading.kind === "foreign") {
    return yield* new DatabaseOwnedElsewhere({ engine: kind, databaseId, owner: reading.owner });
  }
  // A database this resource just created, or found after an interrupted
  // create or an interrupted label write, has no recorded value; its label
  // is then absent or exactly the one this resource writes.
  const expected = workloadMarker(owner, current.adopted ? "adopted" : "created", databaseId);
  const witnessed =
    current.markerValue === undefined
      ? liveMarker === undefined || liveMarker === expected
      : current.markerValue === expected && liveMarker === expected;
  if (!witnessed) return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });

  // Everything is planned before the first write.
  const env = yield* prepareEnv(news.env);
  const envRevision = yield* nextRevision(
    env === undefined ? undefined : Redacted.value(env.text),
    yield* envText(olds?.env),
    current.envRevision,
  );
  const passwordRevision = yield* nextRevision(
    plain(desired.password),
    passwordText(olds),
    current.passwordRevision,
  );
  const passwordDiffers = !sameSecret(live.databasePassword, desired.password);
  const name = news.name ?? current.name;
  const inputs = {
    ...(live.dockerImage === desired.image ? {} : { dockerImage: desired.image }),
    // Compared by value: a rewrite of the same env would only restart the database.
    ...(env === undefined || sameEnv(live.env ?? Redacted.make(""), news.env!)
      ? {}
      : { env: env.text }),
    ...(engine.rotation === "deploy" && passwordDiffers ? { password: desired.password } : {}),
  };
  const port = desired.externalPort === undefined ? live.externalPort : desired.externalPort;
  const writesPort = port !== live.externalPort;
  const rollout: DatabaseRollout = {
    image: desired.image,
    env: envRevision ?? current.rollout?.env ?? "unmanaged",
    externalPort: port,
    ...(engine.rotation === "deploy" ? { password: passwordRevision } : {}),
  };
  // The service is found, or shown absent, before anything is written: it
  // must be the database's own, and one this provider deploys over. Its
  // published port is what the attributes report.
  const service = yield* findService(
    kind,
    {
      applicationId: databaseId,
      appName: live.appName,
      serviceId: current.serviceId,
      neverDeployed: current.neverDeployed === true,
    },
    "writes",
    placement,
  );
  // State records the marker the row carries now; the new one only once
  // the row is seen to carry it.
  let book: Bookkeeping = {
    ...bookkeeping(current),
    ...nodeOf(placement),
    markerValue: liveMarker,
  };
  let witness = liveMarker;
  // Right before every write: the row, still where it runs and labelled as
  // this run left it, and on a server, the recorded node.
  const guard = Effect.suspend(() => guardWitness(kind, databaseId, witness, where)).pipe(
    Effect.tap(() => recheckNode(placement)),
  );
  // State never takes another name than the one it records.
  const recordable = (row: DatabaseDetail) => sameAppName(kind, row, current.appName, "record");
  const checkpoint = (row: DatabaseDetail) =>
    Effect.andThen(
      recordable(row),
      Effect.suspend(() =>
        checkpointAttempt(
          input.fqn,
          engine.type,
          input.instanceId,
          toAttributes(engine, row, book),
        ),
      ),
    );
  // A service found for the database was deployed, by this stack or
  // another hand, so the database may hold data from now on, whatever
  // becomes of the service. State records that before anything else.
  const deployedSeen = (row: DatabaseDetail) =>
    Effect.gen(function* () {
      if (book.neverDeployed !== true) return;
      book = { ...book, neverDeployed: undefined };
      yield* checkpoint(row);
    });
  if (service !== undefined) yield* deployedSeen(live);
  // A database that may hold data and whose service is shown absent runs
  // nothing: a rollout against its row and volume makes the service again,
  // but only while Docker lists that volume, since it would create a
  // missing one empty. Only a database this stack created and never
  // deployed starts on a new volume.
  const serviceGone = service === undefined && mayHoldData(book);
  if (serviceGone) yield* volumeShown(kind, databaseId, current, placement);
  // Whether something besides the port needs a deploy.
  const deploysOther =
    current.rolloutPending === true ||
    serviceGone ||
    Object.keys(inputs).length > 0 ||
    !sameRollout(
      { ...rollout, externalPort: current.rollout?.externalPort ?? null },
      current.rollout,
    );
  // With the port left out, a port changed in the dashboard that the
  // service already publishes, its update completed and a task of its
  // current version running, needs no rollout of its own: state records
  // it as published.
  const refreshesPort =
    desired.externalPort === undefined &&
    !deploysOther &&
    !writesPort &&
    service !== undefined &&
    port !== current.rollout?.externalPort &&
    publishedTcp(engine, service) === port &&
    (yield* runsCurrentGeneration(live.appName, service, placement));
  const deploying =
    deploysOther || writesPort || (!refreshesPort && !sameRollout(rollout, current.rollout));
  // A service made, or made again, publishes the port the row stores,
  // which a plain deploy would publish without checking that it is free.
  // It goes through `saveExternalPort`, which refuses a port another
  // container publishes (`routers/postgres.ts:197-229`,
  // `services/settings.ts:455-495`, v0.31.4), so a service shown absent
  // need not publish it. That includes a first deploy: Dokploy stores the
  // port before it deploys, so one whose pull failed leaves it stored.
  // Whether the volume must be listed is decided above, apart from this.
  const restoresPort = service === undefined && port !== null && !writesPort;
  const sendsPort = writesPort || restoresPort;
  // A change that may have reached the database without the row is sent
  // again, even when the row holds the declared password.
  const rotating =
    engine.rotation === "changePassword" && (passwordDiffers || current.passwordPending === true);
  const config = {
    ...(live.name === name ? {} : { name }),
    ...(news.description === undefined || news.description === live.description
      ? {}
      : { description: news.description }),
    ...inputs,
    ...(deploying && live.rollbackConfigSwarm === null
      ? { rollbackConfigSwarm: STOP_FIRST_ROLLBACK }
      : {}),
  };
  const relabel = liveMarker !== expected;
  const writes = relabel || Object.keys(config).length > 0;

  if (writes || deploying) yield* checkSingleNode(kind, databaseId, placement);
  yield* checkAdmission(engine, live, service, desired, news.env, recordedImage(current));
  // A plain deploy publishes the stored port without Dokploy's check that
  // it is free, so it never goes out while the service does not publish it.
  const checkPublished = (stored: number | null, found: DockerApi.Service | undefined) =>
    stored !== null && publishedTcp(engine, found) !== stored
      ? Effect.fail(new DatabasePortUnpublished({ engine: kind, databaseId, port: stored }))
      : Effect.void;
  // Nor is a stored port reported published while the service does not
  // publish it.
  if (!sendsPort) yield* checkPublished(live.externalPort, service);
  // Nor a port declared closed reported closed while the service still
  // publishes one. Only a deploy, which publishes what the row stores,
  // would close it, and none is due.
  const observed = publishedTcp(engine, service);
  if (desired.externalPort === null && !deploying && observed !== null) {
    return yield* new DatabasePortStillPublished({
      engine: kind,
      databaseId,
      appName: live.appName,
      port: observed,
      ...(serverId === null ? {} : { serverId }),
    });
  }
  // Without a deploy, the port reported is the one the service publishes
  // once its rollout settled, else the last one verified.
  const reported = deploying ? port : settledPort(engine, service, current.externalPort);
  // An adopted env is written whole, so a key added in Dokploy after the
  // claim, which neither these props nor the last ones name, is not
  // dropped. Checked here, before anything is written, and again on the
  // read right before the write.
  const dropsNoKey = (row: DatabaseDetail) =>
    current.adopted && inputs.env !== undefined
      ? checkEnvKeysNamed(kind, row, [news.env, olds?.env])
      : Effect.void;
  yield* dropsNoKey(live);

  if (writes || deploying || rotating) {
    yield* target.assertWritable;
    // Until this reconcile returns, the state row records the marker and,
    // when it deploys, that a deploy is due, so a run that stops part way
    // deploys again next time.
    if (deploying) book = { ...book, rolloutPending: true };
    const recorded = yield* checkpoint(live);
    // Dokploy stores the image, env, password and port before it deploys
    // them, so a change to them goes out only once state records that a
    // deploy is due. Drift repair's row is not in flight and cannot.
    if (!recorded && (Object.keys(inputs).length > 0 || writesPort || rotating)) {
      return yield* new DatabaseRepairNeedsDeploy({
        engine: kind,
        action: "repair",
        databaseId,
        ...(serverId === null ? {} : { serverId }),
      });
    }
  }
  if (relabel) {
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guard;
    yield* DatabaseApi.update(kind, databaseId, {
      labelsSwarm: withMarker(fresh.labelsSwarm, expected),
    });
    witness = expected;
    const labeled = yield* guard;
    book = { ...book, markerValue: expected };
    yield* checkpoint(labeled);
  }
  if (Object.keys(config).length > 0) {
    yield* dropsNoKey(yield* guard);
    yield* DatabaseApi.update(kind, databaseId, config);
  }

  let deployed: DatabaseRolloutSucceeded | undefined;
  if (deploying) {
    // Right before the rollout, the row must still be one this provider
    // deploys and hold what this run wrote.
    const holdsWrite = Effect.fn(function* (row: DatabaseDetail) {
      yield* sameAppName(kind, row, current.appName, "deploy");
      yield* checkRow(engine, row, desired, news.env);
      if (
        row.dockerImage !== desired.image ||
        (!writesPort && row.externalPort !== port) ||
        (news.env !== undefined && !sameEnv(row.env ?? Redacted.make(""), news.env)) ||
        (engine.rotation === "deploy" && !sameSecret(row.databasePassword, desired.password)) ||
        !isStopFirst(row.rollbackConfigSwarm)
      ) {
        return yield* new DatabaseConfigChanged({ engine: kind, databaseId });
      }
    });
    const fresh = yield* guard;
    yield* holdsWrite(fresh);
    // Dokploy builds the service from the row it reads when the deploy
    // starts, so the row read last before the send must be the one the
    // rollout is judged against: the same service name, inputs, data mount
    // and port.
    const unchanged = Effect.fn(function* (row: DatabaseDetail) {
      if (row.appName !== fresh.appName) {
        return yield* new DatabaseAppNameChanged({
          engine: kind,
          databaseId,
          appName: fresh.appName,
          live: row.appName,
          withheld: "deploy",
        });
      }
      yield* holdsWrite(row);
      if (row.applicationStatus === "running") {
        return yield* new DatabaseStillDeploying({ engine: kind, databaseId });
      }
      if (
        row.externalPort !== fresh.externalPort ||
        (row.env === null ? "" : Redacted.value(row.env)) !==
          (fresh.env === null ? "" : Redacted.value(fresh.env)) ||
        !sameSecret(row.databasePassword, fresh.databasePassword) ||
        engine.containerEnv(row) !== engine.containerEnv(fresh) ||
        engine.args(row).join("\n") !== engine.args(fresh).join("\n")
      ) {
        return yield* new DatabaseConfigChanged({ engine: kind, databaseId });
      }
    });
    const firstDeploy = book.neverDeployed === true;
    // Whether the read the send is judged against showed the service absent.
    let admittedAbsent = false;
    // Whether Dokploy refused the send itself at its permission check,
    // which each engine's deploy and `saveExternalPort` run before they
    // write or deploy anything (`routers/postgres.ts:197-229,255-270`,
    // v0.31.4, and each engine's router). Its permission and access checks
    // refuse with 401 (`services/permission.ts:115-137,349-365`), and a 403
    // is read the same way. Only its own JSON error of the procedure reads
    // as either; a gateway's page fails as an answer that never arrived
    // (`onlyDokployDenials`).
    let sendDenied = false;
    const sending = (
      sendsPort
        ? DatabaseApi.saveExternalPort(kind, databaseId, port)
        : DatabaseApi.deploy(kind, databaseId)
    ).pipe(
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
    deployed = yield* databaseRollout(placedDatabaseReads(placement), {
      engine: kind,
      databaseId,
      appName: fresh.appName,
      serviceId: service?.id ?? current.serviceId,
      neverDeployed: book.neverDeployed === true,
      // A service found was deployed: state records that before the
      // service is checked, since any check may refuse it.
      found: () => deployedSeen(fresh),
      // The service read last before the send, which the rollout is then
      // judged against, must be one this provider deploys over. The row,
      // its placement and on a server the node, are read again after those
      // Docker reads, right before the send, and must still hold what the
      // rollout is judged against.
      admit: (serviceNow) =>
        Effect.gen(function* () {
          admittedAbsent = serviceNow === undefined;
          yield* checkAdmission(
            engine,
            fresh,
            serviceNow,
            desired,
            news.env,
            recordedImage(current),
          );
          if (!sendsPort) yield* checkPublished(port, serviceNow);
          if (serviceNow === undefined && mayHoldData(book)) {
            yield* volumeShown(kind, databaseId, current, placement);
          }
          const last = yield* guard;
          yield* unchanged(last);
          if (serviceNow !== undefined) yield* checkService(engine, last, serviceNow, desired);
        }),
      send: Effect.andThen(sent, sending),
      expected: expectedSpec(engine, fresh, desired, port, expected),
      timeout: desired.timeout,
      settle: desired.settle,
    }).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          // A first deploy that Dokploy refused before it wrote anything,
          // for its permission or the port, or whose image pull failed,
          // made no service and no volume while its service was shown
          // absent right before the send, its row reads as no longer
          // deploying and its service is shown absent after, so the
          // database is still one this stack never deployed. Any other
          // failure, a server error or a lost answer among them, may have
          // made both.
          if (
            firstDeploy &&
            admittedAbsent &&
            (sendDenied ||
              error._tag === "Dokploy.DatabaseExternalPortInUse" ||
              (error instanceof DatabaseDeployFailed && error.reason === "rejected")) &&
            (yield* notDeploying(kind, databaseId)) &&
            (yield* shownAbsent(kind, databaseId, fresh.appName, placement))
          ) {
            book = { ...book, neverDeployed: true };
            yield* checkpoint(fresh);
          }
          // A refusal before Dokploy wrote the port leaves nothing to
          // deploy when the port was all that changed.
          if (error._tag === "Dokploy.DatabaseExternalPortInUse" && !deploysOther) {
            book = { ...book, rolloutPending: current.rolloutPending };
            yield* checkpoint(fresh);
          } else if (sendsPort) {
            yield* portReport(
              engine,
              databaseId,
              fresh.appName,
              port,
              session,
              placement,
              deployedSeen(fresh),
            );
          }
        }),
      ),
    );
    // On a server the node read before the send and again here brackets
    // every Docker read that verified the deploy.
    if (placement._tag === "Server") {
      yield* recheckNode(placement).pipe(
        nodeUnverified({
          engine: kind,
          databaseId,
          appName: fresh.appName,
          serverId: placement.serverId,
          nodeId: placement.nodeId,
          ...(deployed.serviceId === undefined ? {} : { serviceId: deployed.serviceId }),
          phase: "deploy-sent",
        }),
      );
    }
    book = { ...book, serviceId: deployed.serviceId };
  }

  if (rotating) {
    // State records that the change may be under way before it is sent,
    // and keeps it so until a change is confirmed.
    let marked = false;
    const markPending = (row: DatabaseDetail) =>
      Effect.gen(function* () {
        if (book.passwordPending === true) return;
        book = { ...book, passwordPending: true };
        marked = true;
        if (!(yield* checkpoint(row))) {
          return yield* new DatabaseRepairNeedsDeploy({
            engine: kind,
            action: "repair",
            databaseId,
            ...(serverId === null ? {} : { serverId }),
          });
        }
      });
    // A change Dokploy refused before it ran the command reached nothing,
    // so the mark this run set goes; an earlier one stays.
    const withdrawPending = (row: DatabaseDetail) =>
      Effect.gen(function* () {
        if (!marked) return;
        book = { ...book, passwordPending: undefined };
        marked = false;
        yield* checkpoint(row);
      });
    yield* rotate(engine, databaseId, desired, guard, news.env, {
      pending: current.passwordPending === true,
      markPending,
      withdrawPending,
    });
  }

  const after =
    writes || deploying || rotating
      ? yield* Effect.tap(DatabaseApi.one(kind, databaseId), (row) =>
          Effect.andThen(checkWhere(kind, row, where), recordable(row)),
        )
      : live;
  const attributes = toAttributes(engine, after, {
    ...book,
    envRevision,
    passwordRevision: sameSecret(after.databasePassword, desired.password)
      ? passwordRevision
      : undefined,
    rollout: deployed === undefined && !refreshesPort ? current.rollout : rollout,
    rolloutPending: undefined,
    passwordPending: undefined,
  });
  // The port reported is the one the service publishes: the one the
  // rollout verified, else the settled one read before the writes.
  return { ...attributes, externalPort: deployed === undefined ? reported : port };
});

/**
 * Note where a port that failed to deploy stands: stored on the row,
 * published by the service, or unknown. A service found runs `found`
 * before the note.
 */
const portReport = <E, R>(
  engine: AnyEngine,
  databaseId: string,
  appName: string,
  port: number | null,
  session: { readonly note: (note: string) => Effect.Effect<void> },
  placement: DockerApi.Placement,
  found: Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    const row = yield* Effect.option(DatabaseApi.one(engine.engine, databaseId));
    const service = yield* Effect.option(
      DockerApi.resolveService(
        {
          applicationId: databaseId,
          appName,
          workload: engine.engine,
          neverDeployed: false,
        },
        placement,
      ),
    );
    if (service._tag === "Some" && service.value._tag === "Found") yield* found;
    const stored = row._tag === "None" ? "unknown" : row.value.externalPort === port ? "yes" : "no";
    const published =
      service._tag === "None" || service.value._tag === "Unverifiable"
        ? "unknown"
        : service.value._tag === "Absent"
          ? port === null
            ? "yes"
            : "no"
          : publishedTcp(engine, service.value.service) === port
            ? "yes"
            : "no";
    const what = port === null ? "closing the external port" : `external port ${port}`;
    yield* session.note(
      `${engine.engine} database ${databaseId}, ${what}: stored by Dokploy: ${stored}; published by the service: ${published}.`,
    );
  });

/**
 * Change the database user's password in the running database. The
 * row's identity must still be the declared one, since Dokploy changes
 * the account the row names. The row, which Dokploy writes in the same
 * request, decides the outcome, also when the answer is lost. On a remote
 * server Dokploy finds the container and runs the change there over SSH,
 * inside the transaction that writes the row, and a failed command rolls
 * the row back (`routers/postgres.ts:440-471`, `mysql.ts:430-467`,
 * `mariadb.ts:412-449`, `mongo.ts:433-467`, `utils/process/execAsync.ts:204-221`,
 * v0.31.4), so a row that changed decides there too.
 *
 * The command takes effect outside that transaction, though: when the
 * answer is lost after it ran, or the exit status never arrives, the row
 * is rolled back while the database took the password. So state records
 * the change as pending before it is sent (`markPending`), and while it
 * is pending the change is sent again even when the row holds the
 * declared password, and only an answered change, or a row that took the
 * declared password from another one, confirms it. Postgres, MySQL and
 * MariaDB change it as a user the database lets in whatever the password
 * (`psql` over the container's socket, the root account), so sending the
 * same change again is safe. Mongo's change logs in with the password the
 * row holds, so while a change is pending a failed one fails with
 * {@link DatabasePasswordUnsettled}. A change Dokploy refused before it
 * ran the command, at its permission check, input validation or
 * container lookup, reached nothing, so a mark this run set is withdrawn
 * (`withdrawPending`); a mark from an earlier run stays.
 */
const rotate = Effect.fn(function* <E, R, E2, R2>(
  engine: AnyEngine,
  databaseId: string,
  desired: DesiredDatabase,
  guard: Effect.Effect<DatabaseDetail, E, R>,
  env: EnvMap | undefined,
  pending: {
    /** Whether an earlier change is still pending. */
    readonly pending: boolean;
    /** Record the change as pending, before it is sent. */
    readonly markPending: (row: DatabaseDetail) => Effect.Effect<void, E2, R2>;
    /** Record the change as not pending again, unless it was before this run. */
    readonly withdrawPending: (row: DatabaseDetail) => Effect.Effect<void, E2, R2>;
  },
) {
  const kind = engine.engine as Exclude<Engine, "redis">;
  const fresh = yield* guard;
  yield* checkRow(engine, fresh, desired, env);
  const rowHeld = sameSecret(fresh.databasePassword, desired.password);
  if (rowHeld && !pending.pending) return;
  yield* pending.markPending(fresh);
  const answered = yield* DatabaseApi.changePassword(kind, databaseId, desired.password).pipe(
    Effect.as(true),
    Effect.catchTags({
      "Dokploy.RequestFailed": (error) =>
        REFUSED.has(error.reason) ? Effect.fail(error) : Effect.succeed(false),
      "Dokploy.DatabasePasswordChangeFailed": (error) =>
        Effect.fail(
          kind === "mongo" && pending.pending
            ? new DatabasePasswordUnsettled({ engine: kind, databaseId })
            : error,
        ),
    }),
    Effect.tapError((error) =>
      refusedBeforeCommand(error) ? pending.withdrawPending(fresh) : Effect.void,
    ),
  );
  const after = yield* DatabaseApi.one(kind, databaseId);
  if (sameSecret(after.databasePassword, desired.password) && (answered || !rowHeld)) return;
  return yield* new DatabasePasswordUnconfirmed({
    engine: kind,
    databaseId,
    row:
      !answered && sameSecret(after.databasePassword, fresh.databasePassword)
        ? "unchanged"
        : "other",
  });
});

// Failures of a password change that Dokploy answers before it runs the
// command: its permission check, input validation, and the running
// container it looks up (`routers/postgres.ts:424-448`, v0.31.4, and each
// engine's router).
const NOT_RUN = new Set(["BadRequest", "Unauthorized", "Forbidden"]);

const refusedBeforeCommand = (error: { readonly _tag: string }) =>
  error._tag === "Dokploy.DatabaseNotRunning" ||
  (error instanceof RequestFailed && NOT_RUN.has(error.reason));

/** Fail unless `labels` still carry exactly `value`. */
const checkWitness = (engine: Engine, live: DatabaseDetail, value: string | undefined) =>
  value !== undefined && markerLabel(live.labelsSwarm) === value
    ? Effect.void
    : Effect.fail(new DatabaseOwnershipChanged({ engine, databaseId: live.databaseId }));

/**
 * Fail with {@link DatabaseHasDependents} while backups or volume backups
 * reference the database. Dokploy keeps no backups for Redis.
 */
const checkDependents = Effect.fn(function* (kind: Engine, databaseId: string) {
  const backupIds =
    kind === "redis"
      ? []
      : (yield* DatabaseApi.backupsOf(kind, databaseId)).backups.map((backup) => backup.backupId);
  const volumeBackupIds = yield* VolumeBackupApi.idsOf(kind, databaseId);
  if (backupIds.length > 0 || volumeBackupIds.length > 0) {
    return yield* new DatabaseHasDependents({
      engine: kind,
      databaseId,
      backupIds,
      volumeBackupIds,
    });
  }
});

/**
 * Fail with {@link DatabaseServiceRemains} unless the service of a
 * database whose row is gone is shown absent where state records it: on
 * the recorded node of its server, or on the Dokploy server. Dokploy
 * deletes the row even when it could not remove the service, so a
 * replacement made meanwhile would start empty beside the old one.
 */
const oldServiceGone = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  output: DatabaseAttributes,
) {
  const remains = (
    reason: DatabaseServiceRemains["reason"],
    serviceId: string | undefined = output.serviceId,
  ) =>
    new DatabaseServiceRemains({
      engine,
      databaseId,
      appName: output.appName,
      dataVolume: output.dataVolume,
      ...(output.serverId === undefined ? {} : { serverId: output.serverId }),
      ...(output.nodeId === undefined ? {} : { nodeId: output.nodeId }),
      ...(serviceId === undefined || serviceId === "" ? {} : { serviceId }),
      reason,
    });
  let placement: DockerApi.Placement = DockerApi.LOCAL;
  if (output.serverId !== undefined) {
    if (output.nodeId === undefined) return yield* remains("node-unknown");
    placement = yield* serverPlacement(output.serverId, output.nodeId).pipe(
      Effect.mapError((error) =>
        remains(
          error instanceof WorkloadServerUnusable && error.reason === "node-changed"
            ? "node-changed"
            : "unverifiable",
        ),
      ),
    );
  }
  const resolved = yield* DockerApi.resolveService(
    {
      applicationId: databaseId,
      appName: output.appName,
      workload: engine,
      serviceId: output.serviceId,
      neverDeployed: output.neverDeployed === true,
    },
    placement,
  ).pipe(
    Effect.mapError((error) =>
      remains(error._tag === "Dokploy.ServiceOwnershipUnclear" ? "foreign" : "unverifiable"),
    ),
  );
  if (resolved._tag === "Found") return yield* remains("found", resolved.service.id);
  if (resolved._tag === "Unverifiable") return yield* remains("unverifiable");
});

/**
 * The database's service now, read on the Docker state records, between
 * two reads of the recorded node on a server, or `undefined` when it is
 * shown absent, and the port to report for it (`settledPort`). A service
 * that cannot be read, or is not the database's own, fails with
 * {@link DatabasePortUnknown}: the port it publishes is unknown.
 */
const observedService = Effect.fn(function* (
  engine: AnyEngine,
  databaseId: string,
  output: DatabaseAttributes,
) {
  const placement =
    output.serverId === undefined
      ? DockerApi.LOCAL
      : yield* serverPlacement(output.serverId, output.nodeId);
  const resolved = yield* DockerApi.resolveService(
    {
      applicationId: databaseId,
      appName: output.appName,
      workload: engine.engine,
      serviceId: output.serviceId,
      neverDeployed: false,
    },
    placement,
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (resolved?._tag !== "Found" && resolved?._tag !== "Absent") {
    return yield* new DatabasePortUnknown({
      engine: engine.engine,
      databaseId,
      appName: output.appName,
      ...(output.serverId === undefined ? {} : { serverId: output.serverId }),
    });
  }
  const service = resolved._tag === "Found" ? resolved.service : undefined;
  yield* recheckNode(placement);
  return { service, port: settledPort(engine, service, output.externalPort) };
});

/**
 * Fail with {@link DatabaseVolumeMissing} unless the Docker the database
 * ran on lists its data volume: on a server, between two reads of the
 * recorded node. Run before a deployed database whose service is gone is
 * deployed again, which would otherwise start it on a new, empty volume.
 */
const volumeShown = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  recorded: Pick<DatabaseAttributes, "appName" | "dataVolume">,
  placement: DockerApi.Placement,
) {
  if (yield* DockerApi.volumeListed(recorded.dataVolume, placement)) return;
  return yield* new DatabaseVolumeMissing({
    engine,
    databaseId,
    appName: recorded.appName,
    dataVolume: recorded.dataVolume,
    ...(placement._tag === "Server"
      ? { serverId: placement.serverId, nodeId: placement.nodeId }
      : {}),
  });
});

/**
 * Before an update is planned, or the plan of props not known yet is left
 * to their diff, for a claimed database that may hold data
 * (`mayHoldData`), fail with {@link DatabaseVolumeMissing} when its
 * service is shown absent and the Docker it ran on does not list its data
 * volume: the deploy would make the service again on an empty one. A
 * deploy of it that still runs may yet make the service, and a service
 * that cannot be read, or a server that cannot be checked, cannot tell, so
 * these leave the decision to the deploy, which waits for a running deploy
 * and checks again before its first write and right before the send.
 */
const planRecovery = Effect.fn(function* (
  engine: AnyEngine,
  databaseId: string,
  output: DatabaseAttributes,
) {
  if (output.claimed !== true || !mayHoldData(output)) return;
  const absentOn = yield* Effect.gen(function* () {
    const row = yield* findDatabase(engine.engine, databaseId);
    if (row === undefined || row.applicationStatus === "running") return undefined;
    const placement =
      output.serverId === undefined
        ? DockerApi.LOCAL
        : yield* serverPlacement(output.serverId, output.nodeId);
    const resolved = yield* DockerApi.resolveService(
      {
        applicationId: databaseId,
        appName: output.appName,
        workload: engine.engine,
        serviceId: output.serviceId,
        neverDeployed: false,
      },
      placement,
    );
    return resolved._tag === "Absent" ? placement : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (absentOn !== undefined) yield* volumeShown(engine.engine, databaseId, output, absentOn);
});

/** How long destroy waits for a running deploy of the database to end, in seconds. */
const DEPLOY_SETTLES_WITHIN = 120;

/**
 * The database, read once no deploy of it runs, or `undefined` once its row
 * is gone. A deploy sets the row's `applicationStatus` to `running` until
 * it ends and builds the service from the row it read when it began, so a
 * remove meanwhile leaves a service the deploy may still create
 * (`deployPostgres` in `services/postgres.ts`, and each engine's own,
 * v0.31.4). The row is read every two seconds; one still running after
 * {@link DEPLOY_SETTLES_WITHIN} fails with {@link DatabaseStillDeploying}.
 */
const settledDatabase = Effect.fn(function* (engine: Engine, databaseId: string) {
  for (let waited = 0; ; waited += 2) {
    const live = yield* findDatabase(engine, databaseId);
    if (live?.applicationStatus !== "running") return live;
    if (waited >= DEPLOY_SETTLES_WITHIN) {
      return yield* new DatabaseStillDeploying({ engine, databaseId });
    }
    yield* Effect.sleep(Duration.seconds(2));
  }
});

/** How long destroy waits for a removed database's service to be shown gone. */
const SERVICE_GONE_WITHIN = 60;

/**
 * Wait until the service of a removed database on a remote server is shown
 * gone, or fail with {@link DatabaseServiceRemovalUnconfirmed} naming the
 * server, its node and the service. Dokploy removes it over SSH, swallows
 * the failure and deletes the row anyway, for every engine
 * (`routers/postgres.ts:326-337`, `mysql.ts:350-360`, `mariadb.ts:300-310`,
 * `mongo.ts:354-364`, `redis.ts:342-351`, v0.31.4;
 * `remote/main/postgres.remove.ssh-cut.json`), and an empty
 * answer from a server proves nothing, so only the absence proof between
 * two reads of the recorded node counts. A service found, or one neither
 * found nor shown absent, keeps the wait going; one with the name that is
 * not the database's ends it.
 */
const awaitServerServiceGone = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
  placement: ServerPlacement,
) {
  const shown = DockerApi.resolveService(
    { applicationId: databaseId, appName, workload: engine, serviceId, neverDeployed: false },
    placement,
  ).pipe(
    Effect.map((resolved) => (resolved._tag === "Absent" ? ("absent" as const) : undefined)),
    Effect.catchTag("Dokploy.ServiceOwnershipUnclear", (unclear) =>
      Effect.succeed({ foreign: unclear.serviceId }),
    ),
    Effect.orElseSucceed(() => undefined),
  );
  const seen = yield* shown.pipe(
    Effect.repeat({
      until: (result) => result !== undefined,
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.timeoutOption(Duration.seconds(SERVICE_GONE_WITHIN)),
  );
  const result = Option.getOrUndefined(seen);
  if (result === "absent") return;
  return yield* new DatabaseServiceRemovalUnconfirmed({
    engine,
    databaseId,
    appName,
    serverId: placement.serverId,
    nodeId: placement.nodeId,
    ...(serviceId === undefined || serviceId === "" ? {} : { serviceId }),
    ...(result === undefined ? {} : { foreignServiceId: result.foreign }),
  });
});

/**
 * Wait until the service of a removed database is shown gone from the
 * Docker of `placement`, or fail naming it.
 */
const awaitServiceGone = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
  placement: DockerApi.Placement,
) {
  if (placement._tag === "Server") {
    return yield* awaitServerServiceGone(engine, databaseId, appName, serviceId, placement);
  }
  for (let second = 0; second < SERVICE_GONE_WITHIN; second++) {
    const resolved = yield* DockerApi.resolveService(
      {
        applicationId: databaseId,
        appName,
        workload: engine,
        serviceId,
        neverDeployed: false,
      },
      DockerApi.LOCAL,
    );
    if (resolved._tag === "Absent") return;
    if (resolved._tag === "Found") serviceId = resolved.service.id;
    yield* Effect.sleep(Duration.seconds(1));
  }
  return yield* new DatabaseServiceLeft({ engine, databaseId, appName, serviceId });
});

type Session = { readonly note: (note: string) => Effect.Effect<void> };

/**
 * The provider of one database engine. The engine's resource file passes
 * it to `Provider.succeed` with its resource.
 */
export const databaseProvider = <E extends Engine, Id extends string, P extends DatabaseProps>(
  engine: DatabaseEngine<E, Id, P>,
) => {
  const kind = engine.engine;
  const managedElsewhere = (fqn: string, databaseId: string, stamp: TargetStamp) =>
    recordedElsewhere<AttributesOf<Id>>(
      engine.type,
      fqn,
      stamp,
      (attr) => idOf(engine, attr) === databaseId,
    );
  const refusals = (fqn: string) =>
    Effect.andThen(
      refuseRename(fqn, (formerFqns) => new DatabaseRenameUnsupported({ fqn, formerFqns })),
      refuseTypeChange(fqn, engine.type, DatabaseTypeChanged),
    );

  return {
    // Physical ids only, as for every resource here.
    stables: [engine.idField, "appName"] as Array<Id | "appName">,

    diff: Effect.fn(function* (input: {
      readonly fqn: string;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly news: unknown;
      readonly output: AttributesOf<Id> | undefined;
    }) {
      const { fqn, olds, output } = input;
      yield* refusals(fqn);
      yield* refuseBindingCycles(fqn);
      yield* checkDeclared(engine, input.news);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const databaseId = idOf(engine, output);
      const news = input.news as PropsOf<Id, P>;
      const id = propId(engine, news);
      if (typeof id === "string" && id !== databaseId) {
        return yield* new DatabaseIdChanged({ engine: kind, from: databaseId, to: id });
      }
      const refuse = (reason: ReplacementReason) =>
        new DatabaseReplacementRefused({ engine: kind, databaseId, reason });
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        if (output.claimed !== true && typeof environmentId === "string") {
          return yield* new DatabaseNotInEnvironment({ engine: kind, databaseId, environmentId });
        }
        return yield* refuse("environment");
      }
      // Nor to another server: its data volume stays on the machine it
      // runs on, so a database made elsewhere would start empty. One whose
      // server is not known yet is refused too.
      const serverId = (news as { readonly serverId?: unknown }).serverId;
      if (!isResolved(serverId) || serverId !== output.serverId) {
        if (output.claimed !== true && isResolved(serverId)) {
          return yield* new DatabaseNotOnServer({
            engine: kind,
            databaseId,
            serverId: typeof serverId === "string" ? serverId : null,
            live: output.serverId ?? null,
          });
        }
        return yield* refuse("server");
      }
      // One that exists must run where state records it: a transfer in the
      // dashboard keeps the row's id and switches its server
      // (`services/transfer.ts:545-551`, v0.31.4).
      const exists = yield* confirmedExists(
        kind,
        output.target,
        databaseId,
        Effect.flatMap(findDatabase(kind, databaseId), (live) =>
          live === undefined
            ? Effect.succeed(false)
            : onServer(kind, live, output.serverId ?? null).pipe(
                Effect.andThen(sameAppName(kind, live, output.appName, "read")),
                Effect.as(true),
              ),
        ),
        Effect.map(environmentDatabases(output.environmentId, kind), (entries) =>
          entries.some((entry) => entry.databaseId === databaseId),
        ),
      );
      if (!exists) {
        if (output.adopted || id !== undefined) return yield* refuse("gone");
        yield* oldServiceGone(kind, databaseId, output);
        return { action: "replace" as const };
      }
      // The refusals come first: a pending deploy does not skip them.
      if (!isResolved(news)) {
        // Props not known yet leave the plan to the diff of the props,
        // which may still be an update: the recorded database and
        // placement are checked first, as for any update.
        yield* planRecovery(engine, databaseId, output);
        if (output.rolloutPending !== true && output.passwordPending !== true) return undefined;
        return { action: "update" as const };
      }
      const desired = yield* checkProps(engine, news);
      if (output.claimed === true) {
        const changed = identityChange(engine, desired, output, olds);
        if (changed !== undefined) return yield* refuse(changed);
        // Without a verified deploy, only the service shows what runs: a
        // failed pull leaves the row naming an image that never ran. The
        // reconcile reads the service and decides.
        const reason =
          output.rollout === undefined
            ? undefined
            : imageChange(engine, output.rollout.image, desired.image);
        if (reason !== undefined) {
          return yield* new DatabaseImageChangeRefused({ engine: kind, databaseId, reason });
        }
      }
      const env = yield* envText(news.env);
      const declared =
        output.rolloutPending === true ||
        output.passwordPending === true ||
        output.rollout === undefined ||
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        desired.image !== output.image ||
        desired.image !== output.rollout.image ||
        (env !== undefined &&
          (output.envRevision === undefined || env !== (yield* envText(olds?.env)))) ||
        output.passwordRevision === undefined ||
        plain(desired.password) !== passwordText(olds) ||
        (desired.externalPort !== undefined && desired.externalPort !== output.externalPort);
      if (declared) {
        yield* planRecovery(engine, databaseId, output);
        return { action: "update" as const };
      }
      // The row and the service as they are now, read here rather than kept
      // from the existence check, which the engine caches across diffs. The
      // env and the password are not compared: a change of them in the
      // dashboard is not detected.
      const row = yield* findDatabase(kind, databaseId);
      if (row === undefined) return { action: "update" as const };
      yield* onServer(kind, row, output.serverId ?? null);
      yield* sameAppName(kind, row, output.appName, "read");
      const { service } = yield* observedService(engine, databaseId, output);
      // A deployed database whose service is shown absent runs nothing; the
      // update deploys its row again, on its volume, which Docker must list.
      if (service === undefined) {
        const placement =
          output.serverId === undefined
            ? DockerApi.LOCAL
            : yield* serverPlacement(output.serverId, output.nodeId);
        yield* volumeShown(kind, databaseId, output, placement);
        return { action: "update" as const };
      }
      const published = publishedTcp(engine, service);
      const changed =
        row.dockerImage !== desired.image ||
        // The port as the dashboard left it, and as the service publishes it.
        (desired.externalPort !== undefined && row.externalPort !== desired.externalPort) ||
        (row.externalPort !== null && published !== row.externalPort) ||
        published !== output.externalPort;
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly output: AttributesOf<Id> | undefined;
      readonly previous?: AttributesOf<Id>;
    }) {
      const { id, fqn, instanceId, olds, output, previous } = input;
      yield* refusals(fqn);
      // A fresh read gets the declared props, which the plan shows next.
      if (output === undefined) yield* checkDeclared(engine, olds);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findDatabase(kind, idOf(engine, output));
        if (live === undefined) return undefined;
        // A database transferred in the dashboard is not recorded on its new
        // server, nor one renamed as the recorded one.
        yield* onServer(kind, live, output.serverId ?? null);
        yield* sameAppName(kind, live, output.appName, "read");
        const { service, port } = yield* observedService(engine, idOf(engine, output), output);
        // The port reported is the one the service publishes once its
        // rollout settled, else the last one verified, not the number the
        // row stores. The service id is the one Docker reports
        // now: none for a service shown absent, and the new one for a
        // service made again, as by a deploy whose answer was lost. A
        // deploy still due stays due. A service found ends the first
        // deploy for good, as in the reconcile.
        return {
          ...toAttributes(engine, live, {
            ...bookkeeping(output),
            serviceId: service?.id,
            ...(service === undefined ? {} : { neverDeployed: undefined }),
          }),
          externalPort: port,
        };
      }
      if (olds === undefined) return undefined;
      const owner = yield* currentOwner(fqn);
      const named = propId(engine, olds);
      if (typeof named === "string") {
        // A replacement never takes over an existing database.
        if (yield* duringReplacement(fqn, engine.type, previous)) return undefined;
        const elsewhere = yield* managedElsewhere(fqn, named, stamp);
        if (elsewhere !== undefined) {
          return yield* new DatabaseManagedElsewhere({
            engine: kind,
            databaseId: named,
            fqn: elsewhere,
          });
        }
        const live = yield* findDatabase(kind, named);
        // A fresh declaration cannot create a database it names by id.
        if (live === undefined) {
          if ((yield* stateRow(fqn, engine.type)) !== undefined) return undefined;
          return yield* new DatabaseApi.DatabaseNotFound({ engine: kind, databaseId: named });
        }
        // The declaration names the database, so this resource's own marker
        // proves it is this resource's, as after lost state.
        const reading = readMarker(markerLabel(live.labelsSwarm), live.databaseId, owner);
        if (
          reading.kind === "own" &&
          live.environment.project.organizationId === stamp.organizationId &&
          live.environmentId === olds.environmentId
        ) {
          return toAttributes(engine, live, {
            markerValue: reading.value,
            target: stamp,
            adopted: reading.origin === "adopted",
            claimed: true,
          });
        }
        yield* checkSupport(engine, live);
        return Unowned(toAttributes(engine, live, unmanaged(stamp, true)));
      }
      const interrupted = yield* findInterrupted(engine, {
        id,
        instanceId,
        environmentId: olds.environmentId,
        serverId: olds.serverId,
        name: olds.name,
        owner,
        stamp,
        intent: yield* recordedIntent(fqn, engine.type, instanceId),
      });
      // With no state row the declaration is new, and the plan refuses what
      // its create would. A read that recovers an interrupted create, for a
      // destroy too, has a row.
      if (interrupted === undefined && (yield* stateRow(fqn, engine.type)) === undefined) {
        const parsed = typeof olds.image === "string" ? parseImage(engine, olds.image) : undefined;
        if (parsed !== undefined) yield* checkCreateRelease(engine, parsed);
      }
      return interrupted;
    }),

    lookup: Effect.fn(function* (lookup: { readonly [K in Id]: string }) {
      const databaseId = lookup[engine.idField];
      const stamp = yield* (yield* Target).bind();
      const live = yield* findDatabase(kind, databaseId);
      if (live === undefined) return undefined;
      if (live.environment.project.organizationId !== stamp.organizationId) {
        return yield* new DatabaseNotInOrganization({ engine: kind, databaseId });
      }
      return toAttributes(engine, live, unmanaged(stamp, false));
    }),

    /**
     * Every database of the engine an Alchemy stack created on the target:
     * those whose label is a `created` marker naming the database's own id.
     * Refuses unless `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const entries = (yield* Effect.forEach(environments, (environment) =>
        environmentDatabases(environment.environmentId, kind),
      )).flat();
      const found = yield* Effect.forEach(entries, (entry) => findDatabase(kind, entry.databaseId));
      return found.flatMap((live) => {
        if (live === undefined) return [];
        const value = markerLabel(live.labelsSwarm);
        const marker = value === undefined ? undefined : decodeMarker(value);
        if (marker?.origin !== "created" || marker.projectId !== live.databaseId) return [];
        return [
          toAttributes(engine, live, {
            markerValue: value,
            target: stamp,
            adopted: false,
            claimed: true,
          }),
        ];
      });
    }),

    // Databases go before the environments and projects that hold them.
    nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Environment"] },

    reconcile: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly news: PropsOf<Id, P>;
      readonly olds: PropsOf<Id, P> | undefined;
      readonly output: AttributesOf<Id> | undefined;
      readonly session: Session;
    }) {
      const { id, fqn, instanceId, news, session } = input;
      const { olds, output } = yield* beginReconcile(
        fqn,
        engine.type,
        instanceId,
        input.olds,
        input.output,
      );
      yield* refusals(fqn);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(engine, news);
      const named = propId(engine, news) as string | undefined;
      // The ids and the identity cannot change in place. Checked against the
      // resolved props before anything is written.
      if (output !== undefined) {
        const databaseId = idOf(engine, output);
        if (named !== undefined && named !== databaseId) {
          return yield* new DatabaseIdChanged({ engine: kind, from: databaseId, to: named });
        }
        if (news.environmentId !== output.environmentId) {
          return yield* new DatabaseReplacementRefused({
            engine: kind,
            databaseId,
            reason: "environment",
          });
        }
        if (news.serverId !== output.serverId) {
          return output.claimed === true
            ? yield* new DatabaseReplacementRefused({ engine: kind, databaseId, reason: "server" })
            : yield* new DatabaseNotOnServer({
                engine: kind,
                databaseId,
                serverId: news.serverId ?? null,
                live: output.serverId ?? null,
              });
        }
        const changed =
          output.claimed === true ? identityChange(engine, desired, output, olds) : undefined;
        if (changed !== undefined) {
          return yield* new DatabaseReplacementRefused({
            engine: kind,
            databaseId,
            reason: changed,
          });
        }
        if (output.claimed !== true && output.adopted && named === undefined) {
          return yield* new DatabaseAdoptionWithdrawn({ engine: kind, databaseId });
        }
      }
      const owner = yield* currentOwner(fqn);

      let current = output;
      if (current === undefined) {
        if (named !== undefined) {
          // Drift repair hands reconcile no output, but its row still
          // records the database it lost: what may remain of it is named.
          const recorded = (yield* stateRow(fqn, engine.type))?.attr as
            | Partial<DatabaseAttributes & Record<Id, string>>
            | undefined;
          if (
            recorded?.[engine.idField] === named &&
            typeof recorded.appName === "string" &&
            !(yield* inFlight(fqn, engine.type, instanceId))
          ) {
            return yield* new DatabaseRepairNeedsDeploy({
              engine: kind,
              action: "create",
              databaseId: named,
              appName: recorded.appName,
              dataVolume: recorded.dataVolume ?? `${recorded.appName}-data`,
              ...(recorded.serverId === undefined ? {} : { serverId: recorded.serverId }),
              byId: { adopted: recorded.adopted === true },
            });
          }
          return yield* new DatabaseApi.DatabaseNotFound({ engine: kind, databaseId: named });
        }
        // Props that were unresolved during the plan skip `read`, so the
        // lookup for an interrupted create runs here too.
        current = yield* findInterrupted(engine, {
          id,
          instanceId,
          environmentId: news.environmentId,
          serverId: news.serverId,
          name: news.name,
          owner,
          stamp,
          intent: yield* recordedIntent(fqn, engine.type, instanceId),
        });
      }
      if (current === undefined) {
        // Nothing of an earlier attempt was found, so a create goes out.
        yield* checkCreateRelease(engine, desired.parsed);
        // A remote server must take workloads and run one Swarm node,
        // which holds the data volume.
        const placement =
          news.serverId === undefined
            ? DockerApi.LOCAL
            : yield* serverPlacement(news.serverId, undefined);
        yield* checkSingleNode(kind, undefined, placement);
        const base = yield* appNameBase(id, instanceId);
        // A create whose answer is lost may still have made the database.
        // State records the server and node checked above before the
        // create is sent, and a later process recovers it only there.
        const intent =
          placement._tag === "Server"
            ? { serverId: placement.serverId, nodeId: placement.nodeId }
            : undefined;
        // Drift repair hands reconcile no output, but its row still records
        // the database it lost, and the node it ran on.
        const recorded = (yield* stateRow(fqn, engine.type))?.attr as
          | Partial<DatabaseAttributes & Record<Id, string>>
          | undefined;
        const recordedId = recorded?.[engine.idField];
        // A create on another machine would not have its data volume.
        if (
          intent !== undefined &&
          recorded?.serverId === intent.serverId &&
          typeof recordedId === "string" &&
          typeof recorded.nodeId === "string" &&
          recorded.nodeId !== intent.nodeId
        ) {
          return yield* new DatabaseNodeChanged({
            engine: kind,
            databaseId: recordedId,
            serverId: intent.serverId,
            recordedNodeId: recorded.nodeId,
            nodeId: intent.nodeId,
          });
        }
        // Dokploy deletes the row even when it could not remove the
        // service, and only a deploy shows the old service gone before it
        // makes a new database, whose volume starts empty.
        if (
          typeof recordedId === "string" &&
          typeof recorded?.appName === "string" &&
          !(yield* inFlight(fqn, engine.type, instanceId))
        ) {
          return yield* new DatabaseRepairNeedsDeploy({
            engine: kind,
            action: "create",
            databaseId: recordedId,
            appName: recorded.appName,
            dataVolume: recorded.dataVolume ?? `${recorded.appName}-data`,
            ...(recorded.serverId === undefined ? {} : { serverId: recorded.serverId }),
          });
        }
        if (intent !== undefined) {
          // An earlier attempt whose create found no row made nothing, so
          // its intent gives way to this one.
          const earlier = yield* recordedIntent(fqn, engine.type, instanceId);
          if (!(yield* recordCreateIntent(fqn, engine.type, instanceId, intent))) {
            return yield* new DatabaseRepairNeedsDeploy({
              engine: kind,
              action: "create",
              serverId: intent.serverId,
            });
          }
          if (
            earlier !== undefined &&
            (earlier.serverId !== intent.serverId || earlier.nodeId !== intent.nodeId)
          ) {
            yield* session.note(
              `Replaced an earlier create intent for server ${earlier.serverId} with node ${earlier.nodeId}: no ${kind} database of it was found, so the create goes to server ${intent.serverId} with node ${intent.nodeId}.`,
            );
          }
        }
        yield* target.assertWritable;
        const createdId = yield* DatabaseApi.create(kind, {
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          dockerImage: desired.image,
          description: news.description,
          password: desired.password,
          ...(news.serverId === undefined ? {} : { serverId: news.serverId }),
          ...engine.credentials(news),
        }).pipe(
          Effect.map((row) => row.databaseId),
          // On a server, a lost answer is recovered at once, with the node
          // checked for the create.
          Effect.catchIf(
            (error) => intent !== undefined && outcomeUnknown(error),
            (lostAnswer) =>
              Effect.flatMap(
                findInterrupted(engine, {
                  id,
                  instanceId,
                  environmentId: news.environmentId,
                  serverId: news.serverId,
                  name: news.name,
                  owner,
                  stamp,
                  intent,
                }),
                (found) =>
                  found === undefined
                    ? Effect.fail(lostAnswer)
                    : Effect.succeed(idOf(engine, found)),
              ),
          ),
        );
        // State records the row only once it is where the create was sent.
        const live = yield* DatabaseApi.one(kind, createdId);
        yield* checkPlacement(kind, live, news.environmentId, stamp);
        yield* onServer(kind, live, news.serverId ?? null);
        current = toAttributes(engine, live, {
          ...nodeOf(placement),
          target: stamp,
          adopted: false,
          claimed: true,
          neverDeployed: true,
        });
        yield* checkpointAttempt(fqn, engine.type, instanceId, {
          ...current,
          rolloutPending: true,
        });
      }
      const converging: Converge<Id, P> = {
        engine,
        fqn,
        instanceId,
        news,
        olds,
        current,
        desired,
        owner,
        stamp,
        session,
      };
      const claimed = current.claimed === true;
      return yield* Effect.gen(function* () {
        return claimed ? yield* converge(converging) : yield* claim(converging);
      }).pipe(
        withDatabaseLock(stamp.origin, kind, idOf(engine, current)),
        Effect.catchTag("Dokploy.ObjectGone", (gone) =>
          failGone(fqn, engine.type, instanceId, gone),
        ),
      );
    }),

    delete: Effect.fn(function* (input: {
      readonly id: string;
      readonly fqn: string;
      readonly instanceId: string;
      readonly output: AttributesOf<Id>;
      readonly session: Session;
      readonly force?: boolean;
    }) {
      const { id, fqn, instanceId, output, session, force } = input;
      yield* refuseTypeChange(fqn, engine.type, DatabaseTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const databaseId = idOf(engine, output);
      yield* releaseClaim(engine.type, fqn, output.target, databaseId);
      const kept = keptOnDestroy(output);
      yield* Effect.gen(function* () {
        // Every check below reads this row, read once no deploy runs.
        const live = yield* settledDatabase(kind, databaseId);
        if (force === true) {
          // Nuke reads no state, so it has no node to show a service on a
          // server gone on. It leaves such a database, where it was listed
          // or where it is now, failing, so the environment and project
          // that hold it stay too, even once it moved or its row is gone.
          const remote = live?.serverId ?? output.serverId;
          if (remote !== null && remote !== undefined) {
            return yield* new DatabaseNukeRefused({
              engine: kind,
              databaseId,
              appName: live?.appName ?? output.appName,
              serverId: remote,
              reason: "node-unrecorded",
            });
          }
        }
        // A database moved to another environment or organization is no
        // longer this stack's to remove or relabel. Dokploy's `move` keeps
        // its id and label (`routers/postgres.ts:482-517`, v0.31.4).
        const movedTo = live === undefined ? undefined : movedFrom(live, output);
        if (movedTo !== undefined) {
          yield* session.note(
            `Kept ${kind} database ${output.name} (${databaseId}) and its label: it is now in ${movedTo}, not in the environment ${output.environmentId} state records. Nothing was sent.`,
          );
          return;
        }
        if (live === undefined) {
          // A delete that removed the row may have left the service, which
          // only its stored name and id still lead to, on the server and
          // node state records.
          if (kept === undefined) {
            const placement =
              output.serverId === undefined
                ? DockerApi.LOCAL
                : output.nodeId === undefined
                  ? yield* serverPlacement(output.serverId, undefined)
                  : (DockerApi.onServer(output.serverId, output.nodeId) as ServerPlacement);
            yield* awaitServiceGone(kind, databaseId, output.appName, output.serviceId, placement);
          }
          return;
        }
        // Dokploy removes the service the row names, so the row must still
        // name the one state records, whose absence the checks below prove.
        yield* sameAppName(kind, live, output.appName, "remove");
        // A label goes only from the server and node state records: on a
        // server, the claim recorded its node before writing the label, so
        // one with no node recorded was not written by it.
        const labelServer = output.serverId ?? null;
        if (kept !== undefined && labelServer !== null && output.nodeId === undefined) {
          yield* onServer(kind, live, labelServer);
          yield* session.note(
            `Left ${kind} database ${output.name} and its labels alone: state records no Swarm node of server ${labelServer} for it.`,
          );
          return;
        }
        const labelPlacement = placementOf(kind, live, labelServer, output.nodeId);
        if (kept === "unclaimed") {
          // An adoption interrupted after its label write leaves the label
          // with no state to prove it. Only that exact label goes.
          const owner = yield* currentOwner(fqn);
          if (markerLabel(live.labelsSwarm) === workloadMarker(owner, "adopted", databaseId)) {
            yield* labelPlacement;
            yield* target.assertDeletable;
            yield* DatabaseApi.update(kind, databaseId, {
              labelsSwarm: withoutMarker(live.labelsSwarm),
            });
          }
          yield* session.note(
            `Left ${kind} database ${output.name} alone: its adoption never completed.`,
          );
          return;
        }
        if (kept === "adopted") {
          if (markerLabel(live.labelsSwarm) === undefined) return;
          yield* checkWitness(kind, live, output.markerValue);
          yield* labelPlacement;
          yield* target.assertDeletable;
          yield* DatabaseApi.update(kind, databaseId, {
            labelsSwarm: withoutMarker(live.labelsSwarm),
          });
          yield* session.note(
            `Kept adopted ${kind} database ${output.name} and removed its label.`,
          );
          return;
        }
        // The label this resource must find on the row, or `undefined` for
        // a create interrupted before its label.
        let witness: string | undefined;
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            output.markerValue === undefined ? undefined : decodeMarker(output.markerValue);
          if (listed?.origin !== "created" || listed.projectId !== databaseId) {
            return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
          }
          yield* checkWitness(kind, live, output.markerValue);
          witness = output.markerValue;
          // Nuke orders only the Services it listed, so a Service it could
          // not list may still use this database. A read that fails stops
          // the delete too, and so does a key Dokploy shows only some of them.
          yield* requireFullView();
          const services = yield* managedServices();
          if (services.length > 0) {
            return yield* new DatabaseServicesRemain({
              engine: kind,
              databaseId,
              applicationIds: services.map(({ live }) => live.applicationId),
            });
          }
        } else if (
          output.markerValue !== undefined ||
          markerLabel(live.labelsSwarm) !== undefined
        ) {
          const owner = yield* currentOwner(fqn);
          const expected = workloadMarker(owner, "created", databaseId);
          if (output.markerValue !== undefined && output.markerValue !== expected) {
            return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
          }
          yield* checkWitness(kind, live, expected);
          witness = expected;
        } else if (!matchesBase(live.appName, yield* appNameBase(id, instanceId))) {
          // A create interrupted before its label leaves no witness but the
          // generated name.
          return yield* new DatabaseOwnershipChanged({ engine: kind, databaseId });
        }
        // Its Docker reads go to the server it runs on, which must still be
        // the machine recorded.
        const serverId = output.serverId ?? null;
        // A server that cannot be checked fails the destroy naming what it
        // was about to remove.
        const unverified =
          (serviceId: string | undefined) =>
          <A, E, R>(
            check: Effect.Effect<A, E, R>,
          ): Effect.Effect<A, E | DatabaseNodeUnverified, R> =>
            serverId === null
              ? check
              : nodeUnverified({
                  engine: kind,
                  databaseId,
                  appName: output.appName,
                  serverId,
                  ...(output.nodeId === undefined ? {} : { nodeId: output.nodeId }),
                  ...(serviceId === undefined || serviceId === "" ? {} : { serviceId }),
                  phase: "remove-not-sent",
                })(check);
        yield* onServer(kind, live, serverId);
        const placement = yield* placementOf(kind, live, serverId, output.nodeId).pipe(
          unverified(output.serviceId),
        );
        yield* checkDependents(kind, databaseId);
        yield* target.assertDeletable;
        // Dokploy removes the service by name, so the delete goes ahead only
        // when a service of that name is the database's own, or none is.
        const service = yield* findService(
          kind,
          {
            applicationId: databaseId,
            appName: output.appName,
            serviceId: output.serviceId,
            neverDeployed: output.neverDeployed === true,
          },
          "delete",
          placement,
        );
        const last = yield* guardWitness(kind, databaseId, witness, {
          serverId,
          environmentId: output.environmentId,
          stamp: output.target,
        });
        if (last.applicationStatus === "running") {
          return yield* new DatabaseStillDeploying({ engine: kind, databaseId });
        }
        // Dokploy removes the service the row names when the remove runs,
        // so it must still be the one the checks above found or found gone.
        yield* sameAppName(kind, last, output.appName, "remove");
        yield* recheckNode(placement).pipe(unverified(service?.id ?? output.serviceId));
        // Dokploy swallows the errors of every step of a remove, and its
        // answer may be lost, so a fresh read decides.
        yield* DatabaseApi.remove(kind, databaseId).pipe(
          Effect.catchTags({
            "Dokploy.DatabaseNotFound": () => Effect.void,
            "Dokploy.RequestFailed": (error) =>
              REFUSED.has(error.reason) ? Effect.fail(error) : Effect.void,
          }),
        );
        if (yield* databaseExistsNow(kind, databaseId, live.environmentId)) {
          return yield* new DatabaseDeleteUnconfirmed({ engine: kind, databaseId });
        }
        yield* awaitServiceGone(
          kind,
          databaseId,
          output.appName,
          service?.id ?? output.serviceId,
          placement,
        );
        yield* session.note(
          `Kept the data volume ${output.appName}-data of ${kind} database ${output.name}. Remove it by hand when the data is no longer needed.`,
        );
      }).pipe(withDatabaseLock(output.target.origin, kind, databaseId));
    }),
  };
};
