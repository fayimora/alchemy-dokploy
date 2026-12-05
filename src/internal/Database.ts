import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Duration, Effect, Redacted } from "effect";
import * as DatabaseApi from "../api/database.ts";
import type { DatabaseDetail, Engine } from "../api/database.ts";
import * as DockerApi from "../api/docker.ts";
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
  checkSupport,
  DatabaseAdoptionWithdrawn,
  DatabaseConfigChanged,
  DatabaseDeleteUnconfirmed,
  DatabaseHasDependents,
  DatabaseIdChanged,
  DatabaseImageChangeRefused,
  DatabaseManagedElsewhere,
  DatabaseNotInEnvironment,
  DatabaseNotInOrganization,
  DatabaseOwnedElsewhere,
  DatabaseOwnershipAmbiguous,
  DatabaseOwnershipChanged,
  DatabasePasswordUnconfirmed,
  DatabasePortUnpublished,
  DatabaseRenameUnsupported,
  DatabaseReplacementRefused,
  DatabaseServiceLeft,
  DatabaseServicesRemain,
  DatabaseSingleNodeRequired,
  DatabaseTypeChanged,
  DatabaseUnsupported,
  imageChange,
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
  databaseReads,
  databaseRollout,
  runsConfig,
  withDatabaseLock,
  type DatabaseRolloutSucceeded,
  type ExpectedSpec,
} from "./DatabaseDeploy.ts";
import { isOwnImage } from "./Deploy.ts";
import { prepareEnv, sameEnv, swarmEnv, type EnvMap } from "./Env.ts";
import { confirmedExists, existsNow, ObjectGone } from "./Gone.ts";
import { checkNukeOrigin } from "./NukeOrigin.ts";
import { decodeMarker, type Owner } from "./ProjectMarker.ts";
import { requireFullView } from "./References.ts";
import { refuseRename } from "./Rename.ts";
import { managedServices } from "./ServiceApplication.ts";
import {
  beginReconcile,
  checkpointAttempt,
  duringReplacement,
  failGone,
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
  /** Set from the create until the first deploy is sent. */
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

/** Fail unless Swarm lists exactly one node, which holds the data volume. */
const checkSingleNode = Effect.fn(function* (
  engine: Engine,
  databaseId: string | undefined,
  placement: DockerApi.Placement,
) {
  const nodes = yield* DockerApi.nodes(placement);
  if (nodes?.length !== 1) {
    return yield* new DatabaseSingleNodeRequired({ engine, databaseId, nodes: nodes?.length });
  }
});

/**
 * The service of the database, or `undefined` when it has none. One that
 * can be neither found nor shown absent fails before `withheld` is done.
 */
const findService = Effect.fn(function* (
  engine: Engine,
  query: Omit<DockerApi.ServiceQuery, "workload">,
  withheld: DockerApi.ServiceUnverifiable["withheld"],
) {
  const resolved = yield* DockerApi.resolveService({ ...query, workload: engine }, DockerApi.LOCAL);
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
 * The image a declared one is compared with when no service runs: what
 * the last verified deploy ran, else the row's. Even a database that never
 * ran is held to it: no read proves its volume is empty.
 */
const recordedImage = (current: DatabaseAttributes) => current.rollout?.image ?? current.image;

// ---------------------------------------------------------------------------
// Attributes.

type Bookkeeping = Pick<
  DatabaseAttributes,
  | "envRevision"
  | "passwordRevision"
  | "rollout"
  | "serviceId"
  | "rolloutPending"
  | "neverDeployed"
  | "markerValue"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: DatabaseAttributes): Bookkeeping => ({
  envRevision: attributes.envRevision,
  passwordRevision: attributes.passwordRevision,
  rollout: attributes.rollout,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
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
 * Read the database again and fail, before anything more is sent, unless
 * its label is exactly `witness`, or still absent when that is `undefined`.
 */
const guardWitness = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  witness: string | undefined,
) {
  const live = yield* DatabaseApi.one(engine, databaseId);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new DatabaseOwnershipChanged({ engine, databaseId });
  }
  return live;
});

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
    ports:
      port === null
        ? []
        : [{ published: port, target: engine.port, protocol: "tcp", publishMode: "host" }],
    mount: { source: `${live.appName}-data`, target: engine.dataTarget(desired.parsed) },
    marker,
  };
};

/**
 * The database an interrupted create of this resource made: in the
 * environment, with the intended name, an `appName` that is this
 * resource's base plus Dokploy's six characters, and no label but this
 * resource's own `created` marker.
 */
const findInterrupted = Effect.fn(function* <Id extends string>(
  engine: DatabaseEngine<Engine, Id, DatabaseProps>,
  input: {
    readonly id: string;
    readonly instanceId: string;
    readonly environmentId: unknown;
    readonly name: string | undefined;
    readonly owner: Owner;
    readonly stamp: TargetStamp;
  },
) {
  if (typeof input.environmentId !== "string") return undefined;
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
  return toAttributes(engine, live, {
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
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
const runsCurrentGeneration = Effect.fn(function* (appName: string, service: DockerApi.Service) {
  if (service.updateState !== undefined && service.updateState !== "completed") return false;
  for (const task of yield* DockerApi.tasks(appName, DockerApi.LOCAL)) {
    if (task.desired !== "running" || task.state !== "running") continue;
    const spec = yield* DockerApi.taskSpec(task.taskId, DockerApi.LOCAL);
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

/** The first reconcile of an adoption: checks, then the label and nothing else. */
const claim = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, news, desired, owner, stamp } = input;
  const live = yield* readLive(engine, current, news);
  const databaseId = live.databaseId;
  yield* checkPlacement(engine.engine, live, news.environmentId, stamp);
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
  yield* checkSingleNode(engine.engine, databaseId, DockerApi.LOCAL);
  const service = yield* findService(
    engine.engine,
    { applicationId: databaseId, appName: live.appName, neverDeployed: false },
    "writes",
  );
  yield* checkAdmission(engine, live, service, desired, news.env, live.dockerImage);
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
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guardWitness(engine.engine, databaseId, marker);
    yield* DatabaseApi.update(engine.engine, databaseId, {
      labelsSwarm: withMarker(fresh.labelsSwarm, value),
    });
    // The claim is complete only once a read shows the marker.
    row = yield* guardWitness(engine.engine, databaseId, value);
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
    (yield* runsCurrentGeneration(row.appName, service));
  return toAttributes(engine, row, {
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
});

/** Every later reconcile: config, then the deploy, then the password, under the database's lock. */
const converge = Effect.fn(function* <Id extends string, P extends DatabaseProps>(
  input: Converge<Id, P>,
) {
  const { engine, current, desired, news, olds, owner, stamp, session } = input;
  const databaseId = idOf(engine, current);
  const kind = engine.engine;
  const target = yield* Target;
  const live = yield* readLive(engine, current, news);
  yield* checkPlacement(kind, live, news.environmentId, stamp);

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
  // Whether something besides the port needs a deploy.
  const deploysOther =
    current.rolloutPending === true ||
    Object.keys(inputs).length > 0 ||
    !sameRollout(
      { ...rollout, externalPort: current.rollout?.externalPort ?? null },
      current.rollout,
    );
  const deploying = deploysOther || writesPort || !sameRollout(rollout, current.rollout);
  const rotating = engine.rotation === "changePassword" && passwordDiffers;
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

  // The service is found, or shown absent, before anything is written: it
  // must be the database's own, and one this provider deploys over.
  const service =
    writes || deploying || rotating
      ? yield* findService(
          kind,
          {
            applicationId: databaseId,
            appName: live.appName,
            serviceId: current.serviceId,
            neverDeployed: current.neverDeployed === true,
          },
          "writes",
        )
      : undefined;
  if (writes || deploying) yield* checkSingleNode(kind, databaseId, DockerApi.LOCAL);
  yield* checkAdmission(engine, live, service, desired, news.env, recordedImage(current));
  // A plain deploy publishes the stored port without Dokploy's check that
  // it is free, so it never goes out while the service does not publish it.
  const checkPublished = (stored: number | null, found: DockerApi.Service | undefined) =>
    stored !== null &&
    (found?.ports.find((item) => item.target === engine.port)?.published ?? null) !== stored
      ? Effect.fail(new DatabasePortUnpublished({ engine: kind, databaseId, port: stored }))
      : Effect.void;
  if (deploying && !writesPort) yield* checkPublished(live.externalPort, service);
  // An adopted env is written whole, so a key added in Dokploy after the
  // claim, which neither these props nor the last ones name, is not
  // dropped. Checked here, before anything is written, and again on the
  // read right before the write.
  const dropsNoKey = (row: DatabaseDetail) =>
    current.adopted && inputs.env !== undefined
      ? checkEnvKeysNamed(kind, row, [news.env, olds?.env])
      : Effect.void;
  yield* dropsNoKey(live);

  // State records the marker the row carries now; the new one only once
  // the row is seen to carry it.
  let book: Bookkeeping = { ...bookkeeping(current), markerValue: liveMarker };
  let witness = liveMarker;
  const guard = Effect.suspend(() => guardWitness(kind, databaseId, witness));
  const checkpoint = (row: DatabaseDetail) =>
    checkpointAttempt(input.fqn, engine.type, input.instanceId, toAttributes(engine, row, book));
  if (writes || deploying || rotating) {
    yield* target.assertWritable;
    // Until this reconcile returns, the state row records the marker and,
    // when it deploys, that a deploy is due, so a run that stops part way
    // deploys again next time.
    if (deploying) book = { ...book, rolloutPending: true };
    yield* checkpoint(live);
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
    // Right before the send, the row and the service must still be ones
    // this provider deploys, and the row must hold what this run wrote.
    const fresh = yield* guard;
    const serviceNow = yield* findService(
      kind,
      {
        applicationId: databaseId,
        appName: fresh.appName,
        serviceId: service?.id ?? current.serviceId,
        neverDeployed: book.neverDeployed === true,
      },
      "deploy",
    );
    yield* checkAdmission(engine, fresh, serviceNow, desired, news.env, recordedImage(current));
    if (
      fresh.dockerImage !== desired.image ||
      (!writesPort && fresh.externalPort !== port) ||
      (news.env !== undefined && !sameEnv(fresh.env ?? Redacted.make(""), news.env)) ||
      (engine.rotation === "deploy" && !sameSecret(fresh.databasePassword, desired.password)) ||
      !isStopFirst(fresh.rollbackConfigSwarm)
    ) {
      return yield* new DatabaseConfigChanged({ engine: kind, databaseId });
    }
    if (!writesPort) yield* checkPublished(port, serviceNow);
    // Once the deploy is sent, state no longer says there was none.
    const sent =
      book.neverDeployed === true
        ? Effect.suspend(() => {
            book = { ...book, neverDeployed: undefined };
            return checkpoint(fresh);
          })
        : Effect.void;
    deployed = yield* databaseRollout(databaseReads, {
      engine: kind,
      databaseId,
      appName: fresh.appName,
      serviceId: serviceNow?.id ?? current.serviceId,
      neverDeployed: book.neverDeployed === true,
      send: Effect.andThen(
        sent,
        writesPort
          ? DatabaseApi.saveExternalPort(kind, databaseId, port)
          : DatabaseApi.deploy(kind, databaseId),
      ),
      expected: expectedSpec(engine, fresh, desired, port, expected),
      timeout: desired.timeout,
      settle: desired.settle,
    }).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          // A refusal before Dokploy wrote the port leaves nothing to
          // deploy when the port was all that changed.
          if (error._tag === "Dokploy.DatabaseExternalPortInUse" && !deploysOther) {
            book = { ...book, rolloutPending: current.rolloutPending };
            yield* checkpoint(fresh);
          } else if (writesPort) {
            yield* portReport(engine, databaseId, fresh.appName, port, session);
          }
        }),
      ),
    );
    book = { ...book, serviceId: deployed.serviceId };
  }

  if (rotating) yield* rotate(engine, databaseId, desired, guard, news.env);

  const after = writes || deploying || rotating ? yield* DatabaseApi.one(kind, databaseId) : live;
  return toAttributes(engine, after, {
    ...book,
    envRevision,
    passwordRevision: sameSecret(after.databasePassword, desired.password)
      ? passwordRevision
      : undefined,
    rollout: deployed === undefined ? current.rollout : rollout,
    rolloutPending: undefined,
  });
});

/** Note where a port that failed to deploy stands: stored on the row, published by the service, or unknown. */
const portReport = (
  engine: AnyEngine,
  databaseId: string,
  appName: string,
  port: number | null,
  session: { readonly note: (note: string) => Effect.Effect<void> },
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
        DockerApi.LOCAL,
      ),
    );
    const stored = row._tag === "None" ? "unknown" : row.value.externalPort === port ? "yes" : "no";
    const published =
      service._tag === "None" || service.value._tag === "Unverifiable"
        ? "unknown"
        : service.value._tag === "Absent"
          ? port === null
            ? "yes"
            : "no"
          : (service.value.service.ports.find((item) => item.target === engine.port)?.published ??
                null) === port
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
 * request, decides the outcome, also when the answer is lost.
 */
const rotate = Effect.fn(function* <E, R>(
  engine: AnyEngine,
  databaseId: string,
  desired: DesiredDatabase,
  guard: Effect.Effect<DatabaseDetail, E, R>,
  env: EnvMap | undefined,
) {
  const kind = engine.engine as Exclude<Engine, "redis">;
  const fresh = yield* guard;
  yield* checkRow(engine, fresh, desired, env);
  if (sameSecret(fresh.databasePassword, desired.password)) return;
  const lost = yield* DatabaseApi.changePassword(kind, databaseId, desired.password).pipe(
    Effect.as(false),
    Effect.catchTag("Dokploy.RequestFailed", (error) =>
      REFUSED.has(error.reason) ? Effect.fail(error) : Effect.succeed(true),
    ),
  );
  const after = yield* DatabaseApi.one(kind, databaseId);
  if (sameSecret(after.databasePassword, desired.password)) return;
  return yield* new DatabasePasswordUnconfirmed({
    engine: kind,
    databaseId,
    row: lost && sameSecret(after.databasePassword, fresh.databasePassword) ? "unchanged" : "other",
  });
});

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

/** How long destroy waits for a removed database's service to be shown gone. */
const SERVICE_GONE_WITHIN = 60;

/** Wait until the service of a removed database is shown gone, or fail naming it. */
const awaitServiceGone = Effect.fn(function* (
  engine: Engine,
  databaseId: string,
  appName: string,
  serviceId: string | undefined,
) {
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
      const exists = yield* confirmedExists(
        kind,
        output.target,
        databaseId,
        Effect.map(findDatabase(kind, databaseId), (live) => live !== undefined),
        Effect.map(environmentDatabases(output.environmentId, kind), (entries) =>
          entries.some((entry) => entry.databaseId === databaseId),
        ),
      );
      if (!exists) {
        if (output.adopted || id !== undefined) return yield* refuse("gone");
        return { action: "replace" as const };
      }
      // The refusals come first: a pending deploy does not skip them.
      if (!isResolved(news)) {
        return output.rolloutPending === true ? { action: "update" as const } : undefined;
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
      const changed =
        output.rolloutPending === true ||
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
        return live === undefined ? undefined : toAttributes(engine, live, bookkeeping(output));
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
      return yield* findInterrupted(engine, {
        id,
        instanceId,
        environmentId: olds.environmentId,
        name: olds.name,
        owner,
        stamp,
      });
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
          return yield* new DatabaseApi.DatabaseNotFound({ engine: kind, databaseId: named });
        }
        // Props that were unresolved during the plan skip `read`, so the
        // lookup for an interrupted create runs here too.
        current = yield* findInterrupted(engine, {
          id,
          instanceId,
          environmentId: news.environmentId,
          name: news.name,
          owner,
          stamp,
        });
      }
      if (current === undefined) {
        yield* checkSingleNode(kind, undefined, DockerApi.LOCAL);
        const base = yield* appNameBase(id, instanceId);
        yield* target.assertWritable;
        const created = yield* DatabaseApi.create(kind, {
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          dockerImage: desired.image,
          description: news.description,
          password: desired.password,
          ...engine.credentials(news),
        });
        const live = yield* DatabaseApi.one(kind, created.databaseId);
        current = toAttributes(engine, live, {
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
        const live = yield* findDatabase(kind, databaseId);
        if (live === undefined) {
          // A delete that removed the row may have left the service, which
          // only its stored name and id still lead to.
          if (kept === undefined) {
            yield* awaitServiceGone(kind, databaseId, output.appName, output.serviceId);
          }
          return;
        }
        if (kept === "unclaimed") {
          // An adoption interrupted after its label write leaves the label
          // with no state to prove it. Only that exact label goes.
          const owner = yield* currentOwner(fqn);
          if (markerLabel(live.labelsSwarm) === workloadMarker(owner, "adopted", databaseId)) {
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
        // Absence of the service on this Docker host proves something only
        // for a database on Dokploy's own server.
        if (live.serverId !== null) {
          return yield* new DatabaseUnsupported({ engine: kind, databaseId, field: "serverId" });
        }
        yield* checkDependents(kind, databaseId);
        yield* target.assertDeletable;
        // Dokploy removes the service by name, so the delete goes ahead only
        // when a service of that name is the database's own, or none is.
        const service = yield* findService(
          kind,
          {
            applicationId: databaseId,
            appName: live.appName,
            serviceId: output.serviceId,
            neverDeployed: output.neverDeployed === true,
          },
          "delete",
        );
        yield* guardWitness(kind, databaseId, witness);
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
        yield* awaitServiceGone(kind, databaseId, live.appName, service?.id ?? output.serviceId);
        yield* session.note(
          `Kept the data volume ${live.appName}-data of ${kind} database ${output.name}. Remove it by hand when the data is no longer needed.`,
        );
      }).pipe(withDatabaseLock(output.target.origin, kind, databaseId));
    }),
  };
};
