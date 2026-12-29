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
import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployDockerImage from "@distilled.cloud/dokploy/docker_image";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import * as DokployMariadb from "@distilled.cloud/dokploy/mariadb";
import * as DokployMongo from "@distilled.cloud/dokploy/mongo";
import * as DokployMysql from "@distilled.cloud/dokploy/mysql";
import * as DokployPostgres from "@distilled.cloud/dokploy/postgres";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import * as DokployRedis from "@distilled.cloud/dokploy/redis";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as DokployVolumeBackups from "@distilled.cloud/dokploy/volume_backups";
import { unzipFiles } from "alchemy/Util/zip";
import {
  Cause,
  Clock,
  Data,
  Duration,
  Effect,
  Exit,
  Option,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as BackupApi from "../../src/api/backup.ts";
import * as CertificateApi from "../../src/api/certificate.ts";
import * as ComposeApi from "../../src/api/compose.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DestinationApi from "../../src/api/destination.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { mutation, query, type SdkFailure } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as ScheduleApi from "../../src/api/schedule.ts";
import * as SettingsApi from "../../src/api/settings.ts";
import * as VolumeBackupApi from "../../src/api/volumeBackup.ts";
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
import { isAttemptName } from "../../src/VolumeBackup.ts";
import {
  isRemoteWitness,
  REMOTE_VOLUME_WITNESS,
  REMOTE_WITNESS_LABEL,
  TestTargetRefused,
} from "../guard.ts";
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
  /** The Swarm node of its server when it was recorded; read and removed only while that node runs it. */
  readonly nodeId?: string;
  /**
   * The full id of the database's own Swarm service, seen mounting
   * `volume` before a remove was sent. Only then is the volume removed: a
   * name alone could be a volume made again since, or another's. It is
   * dropped before the volume's remove is sent, so it is used once.
   */
  readonly volumeUser?: string;
  /**
   * Set when a remove of `volume` was sent: a volume of that name seen
   * later may be another's, so it is never removed by the cleanup.
   */
  readonly volumeRemoveSent?: boolean;
  /** The backups the fixture made of the database, removed before it. */
  readonly backupIds?: ReadonlyArray<string>;
  /** The volume backups the fixture made of the database, removed before it. */
  readonly volumeBackupIds?: ReadonlyArray<string>;
  /** The schedules the fixture made in the database, removed before it. */
  readonly scheduleIds?: ReadonlyArray<string>;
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
  /**
   * The volume backups the fixture made of the Compose, recorded as each
   * create answered, before the row was enabled. Each is disabled, shown
   * disabled, deleted and shown gone before the Compose is removed.
   */
  readonly volumeBackupIds?: ReadonlyArray<string>;
  /**
   * The `name` each volume backup create of the fixture sent for the
   * Compose, recorded before it was sent: a random token only that create
   * knows, which the row holds until the provider writes its marker. A
   * row of the Compose that still holds one is removed as a recorded
   * volume backup, as when a stop came after a create whose answer was
   * lost.
   */
  readonly volumeBackupAttempts?: ReadonlyArray<string>;
}

/**
 * A certificate a fixture created, recorded as its create answered. The
 * cleanup removes it only while its row is still in that folder on that
 * server, and lets a certificate on a server go only once its folder is
 * shown gone on the recorded node: by a delete Dokploy answered between
 * two reads of that node, or by a listing of the server's Traefik
 * directory that shows the folder that would hold it was read.
 */
export interface LedgerCertificate {
  readonly certificateId: string;
  /** Its folder under Traefik's `dynamic/certificates/`. */
  readonly certificatePath: string;
  /** The server whose Traefik serves it; `null` or left out for the Dokploy host. */
  readonly serverId?: string | null;
  /** The Swarm node of its server when it was recorded. */
  readonly nodeId?: string;
  /**
   * Set once Dokploy answered a delete of it with success while its
   * server reported the recorded node right before and right after.
   * Dokploy's delete removes the folder over SSH before the row, and
   * fails when that fails (`removeCertificateById` in
   * `P/services/certificate.ts`).
   */
  readonly removed?: true;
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
  /** The Swarm node of that server when the upload was recorded; images there are removed only while it runs. */
  readonly nodeId?: string;
}

/**
 * The image a verified rollout of a Service ran, recorded before the next
 * upload can move its tag: its exact id and the tag `<appName>:latest`
 * Dokploy built it as, on the server its containers ran on (`null` for
 * the Dokploy host) with that server's Swarm node. The cleanup removes
 * only these, and only while the server still shows them as recorded.
 */
export interface LedgerImage {
  readonly applicationId: string;
  readonly serverId: string | null;
  readonly nodeId?: string;
  /** The bundle label the rollout's containers ran. */
  readonly bundle: string;
  /** The image id, `sha256:` and 64 hex digits. */
  readonly id: string;
  /** `<appName>:latest`. */
  readonly tag: string;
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
  readonly certificates: ReadonlyArray<LedgerCertificate>;
  /** The bundle label of each upload, recorded before it was sent, with where it was built. */
  readonly bundles: ReadonlyArray<LedgerBundle>;
  /** The image of each verified rollout, the only images the cleanup removes. */
  readonly images: ReadonlyArray<LedgerImage>;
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
    readonly certificates?: ReadonlyArray<LedgerCertificate>;
    readonly bundles?: ReadonlyArray<LedgerBundle>;
    readonly images?: ReadonlyArray<LedgerImage>;
  }) => void;
  /** The database entry of `databaseId`, if one is listed. */
  readonly database: (databaseId: string) => LedgerDatabase | undefined;
  /** Record that the database's own service `serviceId` was seen mounting its volume. */
  readonly noteVolumeUser: (databaseId: string, serviceId: string) => void;
  /** Drop the database's permission to remove its volume, and record that a remove is sent. */
  readonly consumeVolume: (databaseId: string) => void;
  /** Record a volume backup the fixture made of the Compose, which the cleanup removes before it. */
  readonly noteComposeVolumeBackup: (composeId: string, volumeBackupId: string) => void;
  /** Record the `name` a volume backup create of the Compose is about to send. */
  readonly noteComposeVolumeBackupAttempt: (composeId: string, name: string) => void;
  /** The names {@link noteComposeVolumeBackupAttempt} recorded for the Compose. */
  readonly composeVolumeBackupAttempts: (composeId: string) => ReadonlyArray<string>;
  /** Record a backup the fixture made of the database, which the cleanup removes before it. */
  readonly noteBackup: (databaseId: string, backupId: string) => void;
  /** Record a schedule the fixture made in the database, which the cleanup removes before it. */
  readonly noteSchedule: (databaseId: string, scheduleId: string) => void;
  /** The certificate entry of `certificateId`, if one is listed. */
  readonly certificate: (certificateId: string) => LedgerCertificate | undefined;
  /** Record that a delete of the certificate was answered as {@link LedgerCertificate.removed} says. */
  readonly noteCertificateRemoved: (certificateId: string) => void;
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
    certificates: [],
    bundles: [],
    images: [],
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
  const write = () => {
    const text = JSON.stringify(ledger, null, 2);
    if (text === written) return;
    replaceFile(path, text);
    written = text;
  };
  return {
    path,
    database: (databaseId) => ledger.databases.find((entry) => entry.databaseId === databaseId),
    noteVolumeUser: (databaseId, serviceId) => {
      ledger = { ...ledger, databases: withVolumeUser(ledger.databases, databaseId, serviceId) };
      write();
    },
    consumeVolume: (databaseId) => {
      ledger = { ...ledger, databases: withVolumeConsumed(ledger.databases, databaseId) };
      write();
    },
    noteComposeVolumeBackup: (composeId, volumeBackupId) => {
      ledger = {
        ...ledger,
        composes: ledger.composes.map((entry) =>
          entry.composeId !== composeId || entry.volumeBackupIds?.includes(volumeBackupId) === true
            ? entry
            : { ...entry, volumeBackupIds: [...(entry.volumeBackupIds ?? []), volumeBackupId] },
        ),
      };
      write();
    },
    noteComposeVolumeBackupAttempt: (composeId, name) => {
      ledger = {
        ...ledger,
        composes: ledger.composes.map((entry) =>
          entry.composeId !== composeId || entry.volumeBackupAttempts?.includes(name) === true
            ? entry
            : { ...entry, volumeBackupAttempts: [...(entry.volumeBackupAttempts ?? []), name] },
        ),
      };
      write();
    },
    composeVolumeBackupAttempts: (composeId) =>
      ledger.composes.find((entry) => entry.composeId === composeId)?.volumeBackupAttempts ?? [],
    noteBackup: (databaseId, backupId) => {
      ledger = {
        ...ledger,
        databases: ledger.databases.map((entry) =>
          entry.databaseId !== databaseId || entry.backupIds?.includes(backupId) === true
            ? entry
            : { ...entry, backupIds: [...(entry.backupIds ?? []), backupId] },
        ),
      };
      write();
    },
    noteSchedule: (databaseId, scheduleId) => {
      ledger = {
        ...ledger,
        databases: ledger.databases.map((entry) =>
          entry.databaseId !== databaseId || entry.scheduleIds?.includes(scheduleId) === true
            ? entry
            : { ...entry, scheduleIds: [...(entry.scheduleIds ?? []), scheduleId] },
        ),
      };
      write();
    },
    certificate: (certificateId) =>
      ledger.certificates.find((entry) => entry.certificateId === certificateId),
    noteCertificateRemoved: (certificateId) => {
      ledger = {
        ...ledger,
        certificates: ledger.certificates.map((entry) =>
          entry.certificateId === certificateId ? { ...entry, removed: true as const } : entry,
        ),
      };
      write();
    },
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
        certificates: newOnly(
          ledger.certificates,
          entries.certificates ?? [],
          (entry) => entry.certificateId,
        ),
        bundles: newOnly(
          ledger.bundles,
          entries.bundles ?? [],
          (entry) => `${entry.bundle}@${entry.serverId}`,
        ),
        images: newOnly(
          ledger.images,
          entries.images ?? [],
          (entry) => `${entry.id}@${entry.tag}@${entry.serverId}`,
        ),
      };
      write();
    },
  };
};

/** `databases` with `serviceId` recorded as the volume user of `databaseId`. */
const withVolumeUser = (
  databases: ReadonlyArray<LedgerDatabase>,
  databaseId: string,
  serviceId: string,
) =>
  databases.map((entry) =>
    entry.databaseId === databaseId ? { ...entry, volumeUser: serviceId } : entry,
  );

/** `databases` with the volume permission of `databaseId` dropped, and its remove recorded as sent. */
const withVolumeConsumed = (databases: ReadonlyArray<LedgerDatabase>, databaseId: string) =>
  databases.map((entry) => {
    if (entry.databaseId !== databaseId) return entry;
    const { volumeUser: _, ...rest } = entry;
    return { ...rest, volumeRemoveSent: true };
  });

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
        nodeId: Schema.optional(Schema.String),
        volumeUser: Schema.optional(Schema.String),
        volumeRemoveSent: Schema.optional(Schema.Boolean),
        backupIds: Schema.optional(Schema.Array(Schema.String)),
        volumeBackupIds: Schema.optional(Schema.Array(Schema.String)),
        scheduleIds: Schema.optional(Schema.Array(Schema.String)),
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
        volumeBackupIds: Schema.optional(Schema.Array(Schema.String)),
        volumeBackupAttempts: Schema.optional(Schema.Array(Schema.String)),
      }),
    ),
  ),
  composeDomains: Schema.optional(
    Schema.Array(Schema.Struct({ composeId: Schema.String, domainId: Schema.String })),
  ),
  certificates: Schema.optional(
    Schema.Array(
      Schema.Struct({
        certificateId: Schema.String,
        certificatePath: Schema.String,
        serverId: Schema.optional(Schema.NullOr(Schema.String)),
        nodeId: Schema.optional(Schema.String),
        removed: Schema.optional(Schema.Literal(true)),
      }),
    ),
  ),
  // A ledger written before bundles carried their server lists bare labels,
  // all built on the Dokploy host.
  bundles: Schema.Array(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        bundle: Schema.String,
        serverId: Schema.NullOr(Schema.String),
        nodeId: Schema.optional(Schema.String),
      }),
    ]),
  ),
  // A ledger written before images were recorded lists none.
  images: Schema.optional(
    Schema.Array(
      Schema.Struct({
        applicationId: Schema.String,
        serverId: Schema.NullOr(Schema.String),
        nodeId: Schema.optional(Schema.String),
        bundle: Schema.String,
        id: Schema.String,
        tag: Schema.String,
      }),
    ),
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
      certificates: file.certificates ?? [],
      bundles: file.bundles.map((entry) =>
        typeof entry === "string" ? { bundle: entry, serverId: null } : entry,
      ),
      images: file.images ?? [],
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

/**
 * The fixture ledgers of `target` in `dir` that list one of the
 * applications `applicationIds`, or, written by a fixture and not by the
 * sweep ({@link sweptLedger}), one of the Composes `composeIds`, in name
 * order. While there is a row to look for, a ledger that cannot be read
 * fails with {@link LedgerUnreadable}: it may list one, and the sweep must
 * not remove a row whose ledger cleanup it skipped.
 */
export const ledgersListing = (
  dir: string,
  target: LedgerTarget,
  applicationIds: ReadonlySet<string>,
  composeIds: ReadonlySet<string> = new Set(),
) =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    if (applicationIds.size === 0 && composeIds.size === 0) return paths;
    for (const path of ledgerPaths(dir)) {
      const ledger = yield* readLedger(path);
      if (!sameTarget(ledger.target, target)) continue;
      if (
        ledger.applications.some((entry) => applicationIds.has(entry.applicationId)) ||
        (!sweptLedger(path, ledger) &&
          ledger.composes.some((entry) => composeIds.has(entry.composeId)))
      ) {
        paths.push(path);
      }
    }
    return paths;
  });

/** Two fixture ledgers record the same row differently. Nothing was removed. */
export class RecordsConflict extends Data.TaggedError("RecordsConflict")<{
  readonly row: string;
  readonly paths: ReadonlyArray<string>;
}> {
  override get message() {
    return `The fixture ledgers ${this.paths.join(" and ")} record the test row ${this.row} differently, so nothing was removed. Check the row, remove it by hand if it is a leftover, then delete the entries.`;
  }
}

/** Where a ledger recorded a row: its path, server and node, and for a database, the whole entry. */
export interface RecordedRow {
  readonly path: string;
  readonly serverId: string | null;
  readonly nodeId?: string;
  readonly database?: LedgerDatabase;
}

/** The fields of a database entry, in a fixed order, as two records of it are compared. */
const databaseIdentity = (entry: LedgerDatabase) =>
  JSON.stringify([
    entry.engine,
    entry.appName,
    entry.environmentId,
    entry.volume,
    entry.serverId ?? null,
    entry.nodeId ?? null,
    entry.volumeUser ?? null,
    entry.volumeRemoveSent ?? false,
    entry.backupIds ?? [],
    entry.volumeBackupIds ?? [],
    entry.scheduleIds ?? [],
  ]);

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
 * recorded to run, by the row's id, with the ledger's path, and for a
 * database the whole entry: its node, its own service using its volume
 * and the jobs recorded with it. Two ledgers that record a row on
 * different servers or nodes, or a database with any field different,
 * fail with {@link RecordsConflict}. A Compose entry with no node in a
 * ledger the sweep wrote ({@link sweptLedger}), as an earlier revision of
 * the sweep wrote them, says nothing of its node, so it conflicts with
 * no record's node, and a record with a node stands for the row. A
 * ledger that cannot be read is left to {@link cleanLedgersIn}, which
 * fails on it.
 */
/**
 * The id of every certificate a fixture ledger of `target` in `dir`
 * records. Each is removed by its ledger's cleanup, which checks where it
 * runs and that nothing it serves is left, and by nothing else.
 */
export const recordedCertificateIds = (dir: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const ids = new Set<string>();
    for (const path of ledgerPaths(dir)) {
      const ledger = yield* Effect.option(readLedger(path));
      if (ledger._tag === "None" || !sameTarget(ledger.value.target, target)) continue;
      for (const entry of ledger.value.certificates) ids.add(entry.certificateId);
    }
    return ids;
  });

export const recordedPlacements = (dir: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const recorded = new Map<string, RecordedRow>();
    // The rows recorded so far only by a sweep's Compose entry with no node.
    const nodeUnsaid = new Set<string>();
    for (const path of ledgerPaths(dir)) {
      const ledger = yield* Effect.option(readLedger(path));
      if (ledger._tag === "None" || !sameTarget(ledger.value.target, target)) continue;
      const { applications, databases, composes } = ledger.value;
      const swept = sweptLedger(path, ledger.value);
      for (const [id, serverId, nodeId, database, silent] of [
        ...applications.map(
          (entry) => [entry.applicationId, entry.serverId, entry.nodeId, undefined, false] as const,
        ),
        ...databases.map(
          (entry) => [entry.databaseId, entry.serverId, entry.nodeId, entry, false] as const,
        ),
        ...composes.map(
          (entry) =>
            [
              entry.composeId,
              entry.serverId,
              entry.nodeId,
              undefined,
              swept && entry.nodeId === undefined,
            ] as const,
        ),
      ]) {
        const row: RecordedRow = {
          path,
          serverId: serverId ?? null,
          ...(nodeId === undefined ? {} : { nodeId }),
          ...(database === undefined ? {} : { database }),
        };
        const known = recorded.get(id);
        if (
          known !== undefined &&
          (known.serverId !== row.serverId ||
            (known.nodeId !== row.nodeId && !silent && !nodeUnsaid.has(id)) ||
            (known.database === undefined) !== (row.database === undefined) ||
            (known.database !== undefined &&
              databaseIdentity(known.database) !== databaseIdentity(row.database!)))
        ) {
          return yield* new RecordsConflict({ row: id, paths: [known.path, path] });
        }
        if (known !== undefined && silent) continue;
        recorded.set(id, row);
        if (silent) nodeUnsaid.add(id);
        else nodeUnsaid.delete(id);
      }
    }
    yield* refuseDuplicatePermissions(dir, target);
    return recorded;
  });

/** Whether a database entry still grants its volume's one remove. */
const grantsVolumeRemove = (entry: LedgerDatabase) =>
  entry.volumeUser !== undefined && entry.volumeRemoveSent !== true;

/**
 * Two database entries in the ledgers of `target` in `dir`, in one ledger
 * or two, identical or not, each grant the one remove of the same volume.
 * A volume's remove is sent once, and each entry could send it, so none
 * is used and every entry is kept.
 */
export class VolumePermissionDuplicated extends Data.TaggedError("VolumePermissionDuplicated")<{
  readonly volume: string;
  readonly serverId: string | null;
  readonly paths: ReadonlyArray<string>;
}> {
  override get message() {
    return `The fixture ledger entries in ${[...new Set(this.paths)].join(" and ")} each grant the one remove of the volume ${this.volume} on ${where(this.serverId)}. A volume's remove is sent once, so nothing was removed and every entry is kept. Check the volume, remove it by hand if it is a leftover, then delete the duplicate entries.`;
  }
}

/**
 * Fail with {@link VolumePermissionDuplicated} when two database entries
 * in the readable ledgers of `target` in `dir` grant the remove of one
 * volume on one Docker, or, given `path`, when one of them is in that
 * ledger.
 */
const refuseDuplicatePermissions = (dir: string, target: LedgerTarget, path?: string) =>
  Effect.gen(function* () {
    const holders = new Map<string, Array<string>>();
    for (const at of ledgerPaths(dir)) {
      const ledger = yield* Effect.option(readLedger(at));
      if (ledger._tag === "None" || !sameTarget(ledger.value.target, target)) continue;
      for (const entry of ledger.value.databases.filter(grantsVolumeRemove)) {
        const key = JSON.stringify([entry.serverId ?? null, entry.volume]);
        holders.set(key, [...(holders.get(key) ?? []), at]);
      }
    }
    for (const [key, paths] of holders) {
      if (paths.length < 2 || (path !== undefined && !paths.includes(path))) continue;
      const [serverId, volume] = JSON.parse(key) as [string | null, string];
      return yield* new VolumePermissionDuplicated({ volume, serverId, paths });
    }
  });

const sameTarget = (a: LedgerTarget, b: LedgerTarget) =>
  a.origin === b.origin && a.organizationId === b.organizationId && a.marker === b.marker;

/** An application or database a ledger lists is no longer the fixture's to remove. It was not changed. */
export class LedgerCleanupRefused extends Data.TaggedError("LedgerCleanupRefused")<{
  readonly path: string;
  readonly applicationId?: string;
  readonly databaseId?: string;
  readonly composeId?: string;
  readonly certificateId?: string;
  readonly reason: string;
}> {
  override get message() {
    const what =
      this.databaseId !== undefined
        ? `database ${this.databaseId}`
        : this.composeId !== undefined
          ? `Compose ${this.composeId}`
          : this.certificateId !== undefined
            ? `certificate ${this.certificateId}`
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
  DokployApplication.getApplication({ applicationId }).pipe(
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
      // With the row gone, its service may be shutting down, or go
      // between the listing and its inspect: wait, reading only, for it
      // to be shown gone. One another workload owns still fails at once.
      if (live === undefined) {
        const gone = yield* serviceGone(entry, placement).pipe(
          Effect.as(true),
          Effect.catchTag("Dokploy.ServiceOwnershipUnclear", () =>
            refuse("has a Swarm service of its name that another workload owns"),
          ),
          Effect.catchIf(
            (error) => !(error instanceof LedgerCleanupRefused),
            () => Effect.succeed(false),
          ),
        );
        if (gone) return false;
      }
      return yield* refuse("has a Swarm service that could not be shown to be its own");
    }
    return live !== undefined;
  });

/**
 * Delete each schedule of an application the ledger at `path` lists, with
 * Dokploy's own `schedule.delete`, and show each gone. Dokploy's delete of
 * the application takes its schedule rows with it, but neither cancels
 * their jobs nor removes their log folders; only `schedule.delete` does
 * both (`apps/dokploy/server/api/routers/schedule.ts:164-201`,
 * `apps/dokploy/server/api/routers/application.ts:350-404`, v0.31.4). Each
 * row is read right before its delete and must name no server of its own,
 * where Dokploy's delete would act instead, and nest the application on
 * the server it was recorded on. A schedule not shown gone fails with
 * {@link LedgerCleanupRefused}, so the application and the ledger stay.
 */
const removeSchedules = (path: string, entry: LedgerApplication) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      new LedgerCleanupRefused({ path, applicationId: entry.applicationId, reason });
    const list = ScheduleApi.list("application", entry.applicationId).pipe(
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed([])),
    );
    const one = (scheduleId: string) =>
      ScheduleApi.one(scheduleId).pipe(
        Effect.catchTag("Dokploy.ScheduleNotFound", () => Effect.undefined),
      );
    for (const { scheduleId } of yield* list) {
      const live = yield* one(scheduleId);
      if (live === undefined) continue;
      if (live.serverId !== null) {
        return yield* refuse(
          `has schedule ${scheduleId}, which names server ${live.serverId} of its own, where Dokploy's delete would act`,
        );
      }
      if ((live.application?.serverId ?? null) !== (entry.serverId ?? null)) {
        return yield* refuse("is no longer on the server it was recorded on");
      }
      yield* ScheduleApi.remove(scheduleId).pipe(
        Effect.catchTag("Dokploy.ScheduleNotFound", () => Effect.void),
      );
      if ((yield* one(scheduleId)) !== undefined) {
        return yield* refuse(`still has schedule ${scheduleId} after its delete`);
      }
    }
    const left = yield* list;
    if (left.length > 0) {
      return yield* refuse(`still has schedules ${left.map((row) => row.scheduleId).join(", ")}`);
    }
  });

/**
 * Remove an application the ledger at `path` lists, checked as
 * {@link stillTheFixtures} checks it before the drain and again after it.
 * Its schedules go next, as {@link removeSchedules} removes them. Then its
 * row is read once more, with nothing read between that and the delete,
 * and must still be where it was recorded.
 */
const removeListed = (path: string, entry: LedgerApplication, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    yield* stillTheFixtures(path, entry, placement);
    yield* drainJobs(entry.applicationId);
    if (yield* stillTheFixtures(path, entry, placement)) {
      yield* removeSchedules(path, entry);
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
 * v0.31.4), as {@link isRemoteWitness} reads them.
 */
const VolumeLine = Schema.Struct({
  Name: Schema.String,
  Labels: Schema.optional(Schema.NullOr(Schema.String)),
});

/** How to bring back the witness volume, for a message. */
const RESTORE_WITNESS = `If the server can be reached, run infra/remote-witness.sh to restore the volume ${REMOTE_VOLUME_WITNESS} there, then run the cleanup again.`;

/**
 * Dokploy listed the Docker volumes of a server without
 * {@link REMOTE_VOLUME_WITNESS} carrying {@link REMOTE_WITNESS_LABEL}, also
 * each time it was asked again within {@link WITNESS_WITHIN}. Dokploy lists
 * none when it cannot reach the server over SSH, so nothing can be
 * concluded from such a listing.
 */
export class RemoteVolumeListUnwitnessed extends Data.TaggedError("RemoteVolumeListUnwitnessed")<{
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy listed the Docker volumes of server ${this.serverId} without the volume ${REMOTE_VOLUME_WITNESS}, labelled ${REMOTE_WITNESS_LABEL}=true, that the server always holds, each time it was asked. Dokploy answers an empty list when it cannot reach the server over SSH, so no volume there could be shown gone. ${RESTORE_WITNESS}`;
  }
}

/**
 * A server did not list exactly the Swarm node a test row was recorded
 * on, as a ready and active manager, around a read or before a remove
 * there. Nothing more was sent to it.
 */
export class RemoteNodeUnverified extends Data.TaggedError("RemoteNodeUnverified")<{
  readonly serverId: string;
  readonly nodeId: string;
}> {
  override get message() {
    return `Server ${this.serverId} was not shown running exactly the Swarm node ${this.nodeId} its test row was recorded on, so nothing more was removed there. Another machine may have its address; check the server, and remove what is left by hand.`;
  }
}

/**
 * Fail unless `placement`, when it is a server, lists exactly its recorded
 * node as a ready and active manager, read now with no retry.
 */
const nodeStill = (placement: DockerApi.Placement) =>
  placement._tag === "Local"
    ? Effect.void
    : DockerApi.clusterNodes(placement).pipe(
        Retry.none,
        Effect.option,
        Effect.flatMap((nodes) => {
          const [node, ...others] = Option.getOrElse(nodes, (): Array<DockerApi.ClusterNode> => []);
          return others.length === 0 &&
            node?.id === placement.nodeId &&
            node.role === "manager" &&
            node.availability === "active" &&
            node.state === "ready"
            ? Effect.void
            : Effect.fail(
                new RemoteNodeUnverified({
                  serverId: placement.serverId,
                  nodeId: placement.nodeId,
                }),
              );
        }),
      );

/** The volumes Docker lists where `placement` says, read once, as Dokploy answers. */
const listVolumes = (placement: DockerApi.Placement) =>
  DokployDockerVolume.getDockerVolumes({ ...DockerApi.serverField(placement) }).pipe(
    query("dockerVolume.getVolumes", Schema.Array(VolumeLine)),
  );

/**
 * Run `use` on the names of the volumes Docker lists where `placement`
 * says, read once. Dokploy answers `[]` when Docker fails, so an empty
 * list proves nothing, and on a server only a listing that shows
 * {@link REMOTE_VOLUME_WITNESS} with its label ({@link isRemoteWitness})
 * counts. On a server the listing and `use` run between two reads of the
 * recorded node within {@link DockerApi.BRACKET_BUDGET}
 * ({@link DockerApi.bracketed}). A listing without the witness leaves the
 * bracket as a value, so `use` never runs on it and the closing node read
 * still does. Then a node that did not frame the reads fails with
 * {@link RemoteNodeUnverified}, since they may come from another machine
 * or from a server that dropped in between, and only after that check a
 * listing without the witness fails with {@link RemoteVolumeListUnwitnessed}.
 * Run it inside {@link untilWitnessed}.
 */
const observeVolumes = <A, E, R>(
  placement: DockerApi.Placement,
  use: (names: Set<string>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    if (placement._tag === "Local") {
      const names = new Set((yield* listVolumes(placement)).map((line) => line.Name));
      if (names.size === 0) return yield* Effect.fail("VolumeListEmpty" as const);
      return yield* use(names);
    }
    const outcome = yield* DockerApi.bracketed(
      placement,
      Effect.gen(function* () {
        const lines = yield* listVolumes(placement);
        if (!lines.some(isRemoteWitness)) return "unwitnessed" as const;
        return { value: yield* use(new Set(lines.map((line) => line.Name))) };
      }),
    );
    if (outcome === undefined) {
      return yield* new RemoteNodeUnverified({
        serverId: placement.serverId,
        nodeId: placement.nodeId,
      });
    }
    if (outcome === "unwitnessed") {
      return yield* new RemoteVolumeListUnwitnessed({ serverId: placement.serverId });
    }
    return outcome.value;
  });

/** How long a cleanup reads a server's volumes again until a listing shows the witness, from its first read. */
const WITNESS_WITHIN = Duration.seconds(10);

/** How long a cleanup waits between two reads of a server's volumes. */
const WITNESS_SPACING = Duration.seconds(2);

/**
 * Run `observe`, a whole observation of a server's volumes with the node
 * reads around it, again every {@link WITNESS_SPACING} while it fails
 * with {@link RemoteVolumeListUnwitnessed} or {@link RemoteNodeUnverified},
 * until {@link WITNESS_WITHIN} has passed on the clock since the first.
 * The last such failure is the result: a missing witness stays apart from
 * a node that was not shown.
 */
const untilWitnessed = <A, E, R>(observe: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(WITNESS_WITHIN);
    while (true) {
      const result = yield* Effect.result(observe);
      if (result._tag === "Success") return result.success;
      const error = result.failure;
      const unanswered =
        error instanceof RemoteVolumeListUnwitnessed || error instanceof RemoteNodeUnverified;
      const next = (yield* Clock.currentTimeMillis) + Duration.toMillis(WITNESS_SPACING);
      if (!unanswered || next > deadline) return yield* Effect.fail(error);
      yield* Effect.sleep(WITNESS_SPACING);
    }
  });

/**
 * The volume names on `placement`, read as {@link observeVolumes} reads
 * them, the whole read made again as {@link untilWitnessed} makes it.
 */
const volumeNames = (placement: DockerApi.Placement) =>
  untilWitnessed(observeVolumes(placement, Effect.succeed));

/**
 * The remote test server's {@link REMOTE_VOLUME_WITNESS} was about to be
 * removed for the test row `row`. Nothing was sent.
 */
export class WitnessRemoveRefused extends Data.TaggedError("WitnessRemoveRefused")<{
  readonly row: string;
}> {
  override get message() {
    return `The test row ${this.row} names the volume ${REMOTE_VOLUME_WITNESS}, which the remote test server keeps to show its volume listings answered, so it was not removed.`;
  }
}

/**
 * Remove the volume `volumeName` of the test row `row` where `placement`
 * says, never {@link REMOTE_VOLUME_WITNESS}: that fails with
 * {@link WitnessRemoveRefused} and sends nothing.
 */
const removeVolume = (volumeName: string, placement: DockerApi.Placement, row: string) =>
  Effect.gen(function* () {
    if (volumeName === REMOTE_VOLUME_WITNESS) return yield* new WitnessRemoveRefused({ row });
    yield* DokployDockerVolume.removeDockerVolume({
      volumeName,
      ...DockerApi.serverField(placement),
    });
  });

/** Whether `service` mounts the Docker volume `volume`. */
const mountsVolume = (service: DockerApi.Service, volume: string) =>
  service.mounts.some((mount) => mount.type === "volume" && mount.source === volume);

/**
 * The database's own Swarm service on `placement`, or `undefined` when it
 * is shown absent there, read between two checks of the recorded node: a
 * service of its exact name that carries its id as owner and, when the
 * ledger recorded one, is that exact service. One another workload owns
 * fails with `ServiceOwnershipUnclear`, and one that cannot be shown
 * absent or its own with {@link ServiceUnverified}.
 */
const ownServiceOrNone = (entry: LedgerDatabase, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    yield* nodeStill(placement);
    const resolved = yield* DockerApi.resolveService(
      {
        applicationId: entry.databaseId,
        appName: entry.appName,
        workload: entry.engine,
        neverDeployed: false,
        ...(entry.volumeUser === undefined ? {} : { serviceId: entry.volumeUser }),
      },
      placement,
    );
    if (resolved._tag === "Unverifiable") {
      return yield* new ServiceUnverified({ row: entry.databaseId, reason: resolved.reason });
    }
    if (
      resolved._tag === "Found" &&
      entry.volumeUser !== undefined &&
      resolved.service.id !== entry.volumeUser
    ) {
      return yield* new ServiceUnverified({
        row: entry.databaseId,
        reason: `the service of its name is ${resolved.service.id}, not the recorded ${entry.volumeUser}`,
      });
    }
    yield* nodeStill(placement);
    return resolved._tag === "Found" ? resolved.service : undefined;
  });

/**
 * Where a database's cleanup records what it learns before it acts: its
 * own service using its volume, and that its volume's one remove is sent.
 */
export interface Journal {
  readonly note: (databaseId: string, serviceId: string) => Effect.Effect<void, LedgerUnreadable>;
  readonly consume: (databaseId: string) => Effect.Effect<void, LedgerUnreadable>;
}

/** The journal of an open ledger. */
export const ledgerJournal = (ledger: FixtureLedger): Journal => ({
  note: (databaseId, serviceId) => Effect.sync(() => ledger.noteVolumeUser(databaseId, serviceId)),
  consume: (databaseId) => Effect.sync(() => ledger.consumeVolume(databaseId)),
});

/** The journal of the ledger file at `path`. */
export const fileJournal = (path: string): Journal => ({
  note: (databaseId, serviceId) => noteVolumeUserAt(path, databaseId, serviceId),
  consume: (databaseId) => consumeVolumeAt(path, databaseId),
});

/** A journal that keeps nothing, for a finalizer that removes in one go. */
const noJournal: Journal = { note: () => Effect.void, consume: () => Effect.void };

/**
 * A test database still has backups, volume backups or schedules that its
 * ledger entry does not record, or they could not be listed. Dokploy
 * deletes them with the database (the `remove` of `R/postgres.ts`, and the
 * `onDelete: "cascade"` of `db/schema/backups.ts`, `volume-backups.ts` and
 * `schedule.ts`), so it was not removed.
 */
export class DependentsRemain extends Data.TaggedError("DependentsRemain")<{
  readonly databaseId: string;
  readonly backupIds: ReadonlyArray<string>;
  readonly volumeBackupIds: ReadonlyArray<string>;
  readonly scheduleIds: ReadonlyArray<string>;
}> {
  get ids() {
    return [...this.backupIds, ...this.volumeBackupIds, ...this.scheduleIds].join(", ");
  }
  override get message() {
    return `The test database ${this.databaseId} still has backups, volume backups or schedules its ledger does not record (${this.ids}), which Dokploy would delete with it, so it was not removed and its record is kept. Check them, and remove them or the database by hand.`;
  }
}

/**
 * Remove the backups, volume backups and schedules `entry` records, then
 * fail with {@link DependentsRemain} while any other is left. A listing
 * that fails fails this too, so nothing is removed on a guess.
 */
const dependentsCleared = (entry: LedgerDatabase) =>
  Effect.gen(function* () {
    const list = Effect.all(
      [
        entry.engine === "redis"
          ? Effect.succeed([] as Array<string>)
          : Effect.map(DatabaseApi.backupsOf(entry.engine, entry.databaseId), (row) =>
              row.backups.map((backup) => backup.backupId),
            ),
        VolumeBackupApi.idsOf(entry.engine, entry.databaseId),
        ScheduleApi.idsOf(entry.engine, entry.databaseId),
      ],
      { concurrency: "unbounded" },
    );
    let [backupIds, volumeBackupIds, scheduleIds] = yield* list;
    const ownBackups = backupIds.filter((id) => entry.backupIds?.includes(id));
    const ownVolumeBackups = volumeBackupIds.filter((id) => entry.volumeBackupIds?.includes(id));
    const ownSchedules = scheduleIds.filter((id) => entry.scheduleIds?.includes(id));
    if (ownBackups.length + ownVolumeBackups.length + ownSchedules.length > 0) {
      // A remove that failed, or whose answer was lost, shows in the list read after.
      yield* Effect.forEach(ownBackups, (id) => Effect.ignore(BackupApi.remove(id)));
      yield* Effect.forEach(ownVolumeBackups, (id) => Effect.ignore(VolumeBackupApi.remove(id)));
      yield* Effect.forEach(ownSchedules, (id) => Effect.ignore(ScheduleApi.remove(id)));
      [backupIds, volumeBackupIds, scheduleIds] = yield* list;
    }
    if (backupIds.length + volumeBackupIds.length + scheduleIds.length > 0) {
      return yield* new DependentsRemain({
        databaseId: entry.databaseId,
        backupIds,
        volumeBackupIds,
        scheduleIds,
      });
    }
  });

/**
 * Remove the jobs the entry records and check that no other is left, as
 * {@link dependentsCleared} does, before and after checking the database's
 * service as {@link ownServiceOrNone} does, then send its remove: Dokploy's
 * remove takes down the service of its name whoever owns it
 * (`R/postgres.ts:324-337`, v0.31.4), and deletes the database's jobs with
 * it. When the service is its own and mounts its volume, `journal` records
 * its id before the remove is sent. Returns the entry to finish with,
 * carrying that record.
 */
const removeChecked = (entry: LedgerDatabase, placement: DockerApi.Placement, journal: Journal) =>
  Effect.gen(function* () {
    if (entry.volume === REMOTE_VOLUME_WITNESS) {
      return yield* new WitnessRemoveRefused({ row: entry.databaseId });
    }
    yield* dependentsCleared(entry);
    const service = yield* ownServiceOrNone(entry, placement);
    // A volume whose one remove was sent gets no new permission.
    const finished =
      service !== undefined &&
      mountsVolume(service, entry.volume) &&
      entry.volumeRemoveSent !== true
        ? { ...entry, volumeUser: service.id }
        : entry;
    // Again, for one made during the Docker reads. The record below permits
    // the volume's remove, so it waits until nothing withholds the database's.
    yield* dependentsCleared(entry);
    if (finished.volumeUser !== entry.volumeUser) {
      yield* journal.note(entry.databaseId, finished.volumeUser!);
    }
    yield* DatabaseApi.remove(entry.engine, entry.databaseId).pipe(
      Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.void),
    );
    return finished;
  });

/**
 * The volume of a test database was left: no record shows the database's
 * own service using it, so the name alone could be a volume made again
 * since, or another's. Its record is kept.
 */
export class VolumeOwnerUnrecorded extends Data.TaggedError("VolumeOwnerUnrecorded")<{
  readonly databaseId: string;
  readonly volume: string;
  readonly serverId: string | null;
  /** Whether a remove of the volume was sent before, by this cleanup or an earlier one. */
  readonly removeSent?: boolean;
}> {
  override get message() {
    const why = this.removeSent
      ? "a remove of that name was already sent once, so the volume there now may be another's"
      : "no record shows the database's own service using it, so it may not be the fixture's";
    return `The volume ${this.volume} of test database ${this.databaseId} on ${where(this.serverId)} was left: ${why}. Its record is kept; check the volume, and remove it and the record by hand.`;
  }
}

/**
 * A test database's volume was still listed after its one remove was sent.
 * Its record is kept, and no later cleanup removes a volume of that name.
 */
export class VolumeLeft extends Data.TaggedError("VolumeLeft")<{
  readonly databaseId: string;
  readonly volume: string;
  readonly serverId: string | null;
}> {
  override get message() {
    return `The volume ${this.volume} of test database ${this.databaseId} on ${where(this.serverId)} was still listed after its remove was sent. No cleanup removes a volume of that name again, since a volume made since could be another's; its record is kept for a cleanup by hand.`;
  }
}

/**
 * No container listing showed every container of a test database's Swarm
 * service gone within a minute after the service was, and Docker refuses
 * to remove a volume in use, so the volume's one remove was not sent. Its
 * record and permission are kept.
 */
export class VolumeStillUsed extends Data.TaggedError("VolumeStillUsed")<{
  readonly databaseId: string;
  readonly volume: string;
  readonly appName: string;
  readonly serverId: string | null;
}> {
  override get message() {
    return `No container listing on ${where(this.serverId)} showed every container of the service ${this.appName} of test database ${this.databaseId} gone within a minute, so the remove of its volume ${this.volume}, which is sent only once, was not sent. Its record is kept; run the cleanup again once the containers are gone.`;
  }
}

/** How many times in all the containers of a removed database's service are listed, a second apart. */
const CONTAINERS_GONE_TRIES = 60;

/**
 * Whether no container of the Swarm service `appName` is left on
 * `placement`: the full container listing, which must show that Docker
 * was read (`DockerApi.listingWitnessed`), holds none named
 * `<appName>.<slot>.<task id>`. On a server it is read between two reads
 * of the recorded node.
 */
const serviceContainersGone = (appName: string, placement: DockerApi.Placement) => {
  const reads = Effect.map(
    DockerApi.serverContainers(placement),
    (listed) =>
      DockerApi.listingWitnessed(placement, listed) &&
      !listed.some((container) => container.name.startsWith(`${appName}.`)),
  );
  return placement._tag === "Local"
    ? reads
    : Effect.map(DockerApi.bracketed(placement, reads), (gone) => gone === true);
};

/**
 * Finish a database whose row is gone or was just deleted: read it again
 * to confirm the row is gone, since Dokploy answers a remove whose steps
 * failed as one that worked, wait until its Swarm service is shown gone,
 * then remove its recorded data volume. Dokploy's remove catches the
 * error of taking the service down and deletes the row anyway
 * (`removeService` in `utils/docker/utils.ts`, `routers/postgres.ts`,
 * v0.31.4), and a service scaled to zero holds no volume, so the volume
 * goes only once the service is shown gone, and only when the entry
 * records the database's own service using it; otherwise it fails with
 * {@link VolumeOwnerUnrecorded}. That permission is used once: `journal`
 * drops it before the remove is sent, so a later cleanup only reads
 * whether the volume is gone and never removes a volume of that name
 * again. Docker refuses the remove while a container uses the volume, so
 * it waits up to a minute for the service's last container to be shown
 * gone ({@link VolumeStillUsed} otherwise, the permission kept), checks
 * the recorded node, and sends the remove once, with no retry by this
 * code or the client: after a remove whose answer was lost, a new volume
 * may already have the name. Whatever the answer, a volume list read
 * afterwards decides, and one that still shows it fails with
 * {@link VolumeLeft}. {@link REMOTE_VOLUME_WITNESS} is never removed. Its
 * service and volume are read where `placement` says the database ran,
 * pinned to its recorded node.
 */
const databaseGone = (entry: LedgerDatabase, placement: DockerApi.Placement, journal: Journal) =>
  Effect.gen(function* () {
    if (entry.volume === REMOTE_VOLUME_WITNESS) {
      return yield* new WitnessRemoveRefused({ row: entry.databaseId });
    }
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
    if (!(yield* volumeNames(placement)).has(entry.volume)) return;
    if (entry.volumeUser === undefined) {
      return yield* new VolumeOwnerUnrecorded({
        databaseId: entry.databaseId,
        volume: entry.volume,
        serverId: serverOf(placement),
        ...(entry.volumeRemoveSent === true ? { removeSent: true } : {}),
      });
    }
    yield* serviceContainersGone(entry.appName, placement).pipe(
      Effect.flatMap((gone) => (gone ? Effect.void : Effect.fail("used" as const))),
      Effect.retry({ schedule: Schedule.spaced("1 second"), times: CONTAINERS_GONE_TRIES - 1 }),
      Effect.mapError((error) =>
        error === "used"
          ? new VolumeStillUsed({
              databaseId: entry.databaseId,
              volume: entry.volume,
              appName: entry.appName,
              serverId: serverOf(placement),
            })
          : error,
      ),
    );
    yield* nodeStill(placement);
    yield* journal.consume(entry.databaseId);
    // Sent once: its answer only says whether to look, and the list decides.
    yield* removeVolume(entry.volume, placement, entry.databaseId).pipe(
      Retry.none,
      Effect.catchIf(
        (error) => !(error instanceof WitnessRemoveRefused),
        () => Effect.void,
      ),
    );
    if ((yield* volumeNames(placement)).has(entry.volume)) {
      return yield* new VolumeLeft({
        databaseId: entry.databaseId,
        volume: entry.volume,
        serverId: serverOf(placement),
      });
    }
  });

/** Drop in the ledger file at `path` the database's volume permission, recording its remove as sent. */
const consumeVolumeAt = (path: string, databaseId: string) =>
  Effect.map(readLedger(path), (ledger) =>
    replaceFile(
      path,
      JSON.stringify(
        { ...ledger, databases: withVolumeConsumed(ledger.databases, databaseId) },
        null,
        2,
      ),
    ),
  );

/**
 * Record in the ledger file at `path` that the database's own service
 * `serviceId` was seen mounting its volume.
 */
const noteVolumeUserAt = (path: string, databaseId: string, serviceId: string) =>
  Effect.map(readLedger(path), (ledger) =>
    replaceFile(
      path,
      JSON.stringify(
        { ...ledger, databases: withVolumeUser(ledger.databases, databaseId, serviceId) },
        null,
        2,
      ),
    ),
  );

/** The check a fixture makes right before a database's remove failed, so the remove was not sent. */
export class RemoveWithheld extends Data.TaggedError("RemoveWithheld")<{
  readonly databaseId: string;
  readonly reason: string;
}> {
  override get message() {
    return `The fixture withheld the remove of test database ${this.databaseId}: ${this.reason}. Nothing was sent; check the database and its service, and remove them by hand if they are leftovers.`;
  }
}

/**
 * Before the remove of a database `open` lists is sent, by the stack or a
 * test: check that it runs where the entry says, on its recorded node, and
 * that its Swarm service there, read as {@link ownServiceOrNone} reads it,
 * is its own or absent, else fail with {@link RemoveWithheld}, since
 * Dokploy's remove takes down the service of its name whoever owns it.
 * When the service mounts its data volume, record it in `open`: the
 * ledger's cleanup removes that volume only with such a record. A database
 * `open` does not list is left to the caller.
 */
export const recordRemove = (open: FixtureLedger, databaseId: string, remote: RemoteLookup) =>
  Effect.gen(function* () {
    const entry = open.database(databaseId);
    if (entry === undefined) return;
    const withheld = (reason: string) => new RemoveWithheld({ databaseId, reason });
    const placement = yield* databasePlacement(entry, remote).pipe(
      Effect.mapError((error) => withheld(error.message)),
    );
    const service = yield* ownServiceOrNone(entry, placement).pipe(
      Effect.mapError((error) =>
        withheld(
          error._tag === "Dokploy.ServiceOwnershipUnclear"
            ? "a Swarm service of its name is another workload's"
            : error._tag === "ServiceUnverified"
              ? `its Swarm service could not be shown absent or its own (${error.reason})`
              : error._tag === "RemoteNodeUnverified"
                ? error.message
                : `its Swarm service could not be read (${tagOf(error)})`,
        ),
      ),
    );
    if (
      service !== undefined &&
      mountsVolume(service, entry.volume) &&
      entry.volumeUser === undefined &&
      entry.volumeRemoveSent !== true
    ) {
      open.noteVolumeUser(databaseId, service.id);
    }
  });

/**
 * For a request a fixture's fetch is about to send: when it removes a
 * database `open` lists, run {@link recordRemove}, and when that fails,
 * the answer to give instead of sending the request, a refusal naming why.
 * `undefined` lets the request go.
 */
export const withheldRemove = (
  open: FixtureLedger,
  procedure: string,
  init: RequestInit | undefined,
  remote: RemoteLookup,
) => {
  const removed = removedDatabase(procedure, init);
  if (removed === undefined) return Effect.undefined;
  return recordRemove(open, removed.databaseId, remote).pipe(
    Effect.as(undefined),
    Effect.catchTag("RemoveWithheld", (error) =>
      Effect.succeed(
        new Response(JSON.stringify({ message: error.message, code: "FORBIDDEN" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
};

/** Each engine's `one`, read for a database's place and deploy status only. */
const DATABASE_READS: Record<
  DatabaseApi.Engine,
  (id: string) => Effect.Effect<unknown, SdkFailure, DokployOpContext>
> = {
  postgres: (postgresId) => DokployPostgres.getPostgres({ postgresId }),
  mysql: (mysqlId) => DokployMysql.getMysql({ mysqlId }),
  mariadb: (mariadbId) => DokployMariadb.getMariadb({ mariadbId }),
  mongo: (mongoId) => DokployMongo.getMongo({ mongoId }),
  redis: (redisId) => DokployRedis.getRedis({ redisId }),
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
 * {@link settledDatabase} reads it and must still be where it was
 * recorded, and its service is checked and the remove sent as
 * {@link removeChecked} does; a service another workload owns, or one
 * that cannot be shown absent or its own, refuses the remove and keeps
 * the ledger. Then it is finished as {@link databaseGone} does where
 * `placement` says it runs.
 */
const removeListedDatabase = (
  path: string,
  entry: LedgerDatabase,
  placement: DockerApi.Placement,
) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      new LedgerCleanupRefused({ path, databaseId: entry.databaseId, reason });
    let finished = entry;
    if (yield* stillTheFixturesDatabase(path, entry)) {
      const live = yield* settledDatabase(entry);
      if (live !== undefined) {
        const reason = changed(entry, live);
        if (reason !== undefined) return yield* refuse(reason);
        finished = yield* removeChecked(entry, placement, fileJournal(path)).pipe(
          Effect.catchTags({
            DependentsRemain: (error) =>
              Effect.fail(
                refuse(
                  `still has backups, volume backups or schedules the ledger does not record (${error.ids}), which Dokploy would delete with it`,
                ),
              ),
            "Dokploy.ServiceOwnershipUnclear": () =>
              Effect.fail(refuse("has a Swarm service of its name that another workload owns")),
            ServiceUnverified: (error) =>
              Effect.fail(
                refuse(
                  `has a Swarm service that could not be shown absent or its own (${error.reason})`,
                ),
              ),
          }),
        );
      }
    }
    yield* databaseGone(finished, placement, fileJournal(path));
  });

/**
 * Remove a database the sweep found in a test project, recorded in a
 * ledger first: its own entry, from a fixture ledger or the sweep's.
 * Its row is read again as {@link settledDatabase} reads it and must still
 * be where the sweep planned it (see {@link stillPlanned}), and its
 * service is checked and the remove sent as {@link removeChecked} does,
 * recording in `journal` its own service using its volume. Then it is
 * finished as {@link databaseGone} does.
 */
export const removeSweptDatabase = (
  journal: Journal,
  entry: LedgerDatabase,
  placement: DockerApi.Placement,
) =>
  Effect.gen(function* () {
    let finished = entry;
    const live = yield* settledDatabase(entry);
    if (live !== undefined) {
      yield* stillPlanned(entry.databaseId, entry, placement, live);
      finished = yield* removeChecked(entry, placement, journal);
    }
    yield* databaseGone(finished, placement, journal);
  });

/**
 * Remove a test database a live test made on the Dokploy host, and its
 * data volume, which Dokploy keeps, as the ledger's cleanup does: once no
 * deploy of it runs, only while its row still has `appName` on the
 * Dokploy host, its backups are none and its Swarm service is its own or
 * absent, and its volume only while a record shows its own service using
 * it: the service read here, or `serviceId`, the one the stack recorded
 * when the row is already gone. A row gone with no such record leaves the
 * volume to the ledger cleanup and fails with {@link VolumeOwnerUnrecorded}.
 * `jobs` are the backups, volume backups and schedules the test made of it,
 * which go first; any other keeps the row.
 */
export const removeTestDatabase = (
  engine: DatabaseApi.Engine,
  databaseId: string,
  appName: string,
  serviceId?: string,
  jobs: Pick<LedgerDatabase, "backupIds" | "volumeBackupIds" | "scheduleIds"> = {},
) =>
  Effect.gen(function* () {
    const entry: LedgerDatabase = {
      engine,
      databaseId,
      appName,
      environmentId: "",
      volume: `${appName}-data`,
      serverId: null,
      ...jobs,
    };
    let finished: LedgerDatabase = entry;
    const live = yield* settledDatabase(entry);
    if (live !== undefined) {
      yield* stillPlanned(
        databaseId,
        { ...entry, environmentId: live.environmentId },
        DockerApi.LOCAL,
        live,
      );
      finished = yield* removeChecked(entry, DockerApi.LOCAL, noJournal);
    } else if (serviceId !== undefined) {
      finished = { ...entry, volumeUser: serviceId };
    }
    yield* databaseGone(finished, DockerApi.LOCAL, noJournal);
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
 * lacks the witness volume inspects and removes nothing ({@link observeVolumes}).
 * It, or one that the node does not frame, is made again whole, node reads included, as {@link untilWitnessed} does, and fails
 * with the last of those causes. Docker refuses to remove a volume a
 * container still holds, so an attempt whose removal fails is made again,
 * with the same checks, for a minute. A listing read afterwards, on the
 * node and in the same way, must not show it.
 */
const removeVolumes = (path: string, entry: LedgerCompose, placement: DockerApi.Placement) =>
  Effect.forEach(entry.volumes ?? [], (volume) =>
    Effect.gen(function* () {
      const field = DockerApi.serverField(placement);
      const attempt = observeVolumes(placement, (names) =>
        Effect.gen(function* () {
          if (!names.has(volume)) return "gone" as const;
          const inspected = yield* DokployDockerVolume.getDockerVolumeConfig({
            volumeName: volume,
            ...field,
          }).pipe(query("dockerVolume.getVolumeConfig", VolumeInspect));
          if (
            entry.run === undefined ||
            inspected.Name !== volume ||
            inspected.Labels?.[VOLUME_RUN_LABEL] !== entry.run
          ) {
            return "foreign" as const;
          }
          yield* removeVolume(volume, placement, entry.composeId);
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
              error instanceof RemoteVolumeListUnwitnessed ||
              error instanceof RemoteNodeUnverified ||
              error instanceof WitnessRemoveRefused
            ),
        }),
      );
      if ((yield* attempt) === "gone") return;
      const left = (yield* volumeNames(placement)).has(volume);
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
 * A volume backup the ledger records for a test Compose could not be shown
 * disabled and then gone, or the Compose still has one the ledger does
 * not record. Dokploy's delete of the Compose, or of the destination,
 * would take the row and leave an enabled one's job running, so neither
 * was removed and the ledger is kept.
 */
export class VolumeBackupLeft extends Data.TaggedError("VolumeBackupLeft")<{
  readonly composeId: string;
  readonly volumeBackupIds: ReadonlyArray<string>;
  readonly reason: string;
}> {
  override get message() {
    return `The test Compose ${this.composeId} still has the volume backups ${this.volumeBackupIds.join(", ")}, which ${this.reason}, so the Compose and any destination the fixture made were kept, with the ledger. Disable and delete them by hand, or check whose they are.`;
  }
}

/** The volume backup `volumeBackupId`, or `undefined` once a read shows it gone. */
const volumeBackupOrNone = (volumeBackupId: string) =>
  VolumeBackupApi.one(volumeBackupId).pipe(
    Effect.map((row): VolumeBackupApi.VolumeBackupRow | undefined => row),
    Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.undefined),
  );

/** The volume backups of a Compose by id, each with its `name`; none once the Compose is gone. */
const composeVolumeBackupNames = (composeId: string) =>
  DokployVolumeBackups.listVolumeBackups({ id: composeId, volumeBackupType: "compose" }).pipe(
    query(
      "volumeBackups.list",
      Schema.Array(
        Schema.Struct({
          volumeBackupId: Schema.String,
          name: Schema.optional(Schema.NullOr(Schema.String)),
          composeId: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
      ComposeApi.missingCompose(composeId),
    ),
    Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.succeed([])),
  );

/**
 * The ids of the volume backups `entry` records: those recorded as their
 * create answered, and each row of the Compose that still holds a create
 * name recorded before that create was sent, whose answer may have been
 * lost. A row that holds no recorded name is not one of them, whatever
 * else it holds.
 */
const recordedVolumeBackups = (entry: LedgerCompose) =>
  Effect.gen(function* () {
    const ids = [...(entry.volumeBackupIds ?? [])];
    const attempts = entry.volumeBackupAttempts ?? [];
    if (attempts.length === 0) return ids;
    for (const row of yield* composeVolumeBackupNames(entry.composeId)) {
      if (
        row.composeId === entry.composeId &&
        typeof row.name === "string" &&
        attempts.includes(row.name) &&
        !ids.includes(row.volumeBackupId)
      ) {
        ids.push(row.volumeBackupId);
      }
    }
    return ids;
  });

/**
 * Remove each volume backup `entry` records ({@link recordedVolumeBackups}),
 * as the provider's destroy does: Dokploy's delete leaves an enabled row's
 * job running. The row is written disabled, also when it reads disabled
 * already, then must read disabled; it is deleted, then must read gone,
 * since a delete's answer does not show the row went. A row that reads
 * another Compose is left. Anything else fails with
 * {@link VolumeBackupLeft}. A read that fails fails this too, so nothing
 * is deleted on a guess.
 */
const removeComposeVolumeBackups = (entry: LedgerCompose) =>
  Effect.flatMap(recordedVolumeBackups(entry), (volumeBackupIds) =>
    Effect.forEach(
      volumeBackupIds,
      (volumeBackupId) =>
        Effect.gen(function* () {
          const left = (reason: string) =>
            Effect.fail(
              new VolumeBackupLeft({
                composeId: entry.composeId,
                volumeBackupIds: [volumeBackupId],
                reason,
              }),
            );
          const found = yield* volumeBackupOrNone(volumeBackupId);
          if (found === undefined) return;
          if (found.composeId !== entry.composeId) return yield* left("now reads another service");
          // A disable whose answer was lost may have saved the row, so only the read decides.
          yield* Effect.ignore(
            VolumeBackupApi.update(volumeBackupId, {
              name: found.name,
              volumeName: found.volumeName,
              prefix: found.prefix,
              serviceName: found.serviceName ?? "",
              cronExpression: found.cronExpression,
              destinationId: found.destinationId,
              enabled: false,
            }),
          );
          const disabled = yield* volumeBackupOrNone(volumeBackupId);
          if (disabled === undefined) return;
          if (disabled.enabled !== false)
            return yield* left("still reads enabled after its disable");
          if (disabled.composeId !== entry.composeId)
            return yield* left("now reads another service");
          yield* Effect.ignore(VolumeBackupApi.remove(volumeBackupId));
          if ((yield* volumeBackupOrNone(volumeBackupId)) !== undefined) {
            return yield* left("still reads after its delete");
          }
        }),
      { discard: true },
    ),
  );

/**
 * Remove the volume backups each Compose in the ledger at `path` records,
 * as {@link removeComposeVolumeBackups} does, then fail with
 * {@link VolumeBackupLeft} while a Compose still has any, the ones the
 * ledger does not record included, which are left alone. A step that
 * fails does not stop the others.
 */
const clearLedgerVolumeBackups = (path: string) =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(path);
    const results = yield* Effect.forEach(ledger.composes, (entry) =>
      Effect.result(
        Effect.gen(function* () {
          yield* removeComposeVolumeBackups(entry);
          const remaining = yield* ComposeApi.volumeBackupIds(entry.composeId).pipe(
            Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.succeed([] as Array<string>)),
          );
          if (remaining.length > 0) {
            return yield* new VolumeBackupLeft({
              composeId: entry.composeId,
              volumeBackupIds: remaining,
              reason: "the ledger does not record",
            });
          }
        }),
      ),
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure] : [],
    );
    if (failures.length > 0) {
      return yield* new LedgerCleanupFailed({
        path,
        cause: failures.map(describeFailure).join("; "),
      });
    }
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
 * Remove the certificate `entry` records, while its row is still in the
 * recorded folder on the recorded server, and on a server only while that
 * server runs the recorded node. A certificate on a server goes from the
 * ledger only once its folder is shown gone on that node: Dokploy's
 * delete removes the files first and fails when that fails, so a delete
 * it answered between two reads of the node shows it, whether this
 * cleanup sent it or the fixture did ({@link LedgerCertificate.removed}).
 * A row can also go without its files, as with the server's
 * registration, and then only a listing of the server's Traefik
 * directory between two reads of the node shows the folder gone, and
 * only while the folder that would hold it lists something else
 * (`SettingsApi.certificateListing`).
 */
const removeListedCertificate = (path: string, entry: LedgerCertificate, remote: RemoteLookup) =>
  Effect.gen(function* () {
    const { certificateId, certificatePath } = entry;
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, certificateId, reason }));
    if (entry.serverId != null && entry.nodeId === undefined) {
      return yield* refuse(
        "was recorded on a server with no Swarm node, so it cannot be read there",
      );
    }
    const placement = yield* placementOf(certificateId, entry.serverId, remote, entry.nodeId);
    const removeRow = CertificateApi.remove(certificateId).pipe(
      Effect.as("removed" as const),
      Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.succeed("missing" as const)),
    );
    const live = yield* CertificateApi.one(certificateId).pipe(
      Effect.map((row): CertificateApi.CertificateRow | undefined => row),
      Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.succeed(undefined)),
    );
    if (live !== undefined) {
      if ((live.serverId ?? null) !== (entry.serverId ?? null)) {
        return yield* refuse(`is now on ${where(live.serverId ?? null)}`);
      }
      if (live.certificatePath !== certificatePath) {
        return yield* refuse(`now writes its files to the folder ${live.certificatePath}`);
      }
      if (placement._tag === "Server") {
        const sent = yield* DockerApi.bracketed(placement, removeRow);
        if (sent === undefined) {
          return yield* refuse(
            `was not removed: its server no longer runs the node ${placement.nodeId}`,
          );
        }
        if (sent === "removed") return;
      } else {
        yield* removeRow;
      }
    }
    if (placement._tag !== "Server" || entry.removed === true) return;
    const listed = yield* DockerApi.bracketed(
      placement,
      SettingsApi.certificateListing(placement.serverId, certificatePath).pipe(
        Effect.map((listing) => listing.folder),
        Effect.orElseSucceed(() => "unknown" as const),
      ),
    );
    if (listed !== "absent") {
      return yield* refuse(
        listed === "present"
          ? `has no row, but its folder ${certificatePath} is still on server ${placement.serverId}`
          : listed === "unproven"
            ? `has no row, and the listing of server ${placement.serverId} shows nothing where its folder ${certificatePath} would be, which Dokploy also shows for a folder it cannot read; check the server by hand, then delete this ledger`
            : `has no row, and the Traefik directory of server ${placement.serverId} could not be listed between two reads of its node ${placement.nodeId}`,
      );
    }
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
  DokployDockerImage.getDockerImages({ ...DockerApi.serverField(placement) }).pipe(
    query("dockerImage.getImages", Schema.Array(ImageLine)),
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
 * The images on `placement`, as {@link inventory} reads them. Dokploy
 * answers an image listing it could not make over SSH with nothing, as it
 * does a volume listing, so on a server the listing counts only between
 * two volume listings that each show {@link REMOTE_VOLUME_WITNESS} with
 * its label, all between two reads of the recorded node
 * ({@link observeVolumes}), the whole read made again as
 * {@link untilWitnessed} makes it.
 */
const imageLines = (placement: DockerApi.Placement) =>
  placement._tag === "Local"
    ? inventory(placement)
    : untilWitnessed(
        observeVolumes(placement, () =>
          Effect.gen(function* () {
            const lines = yield* inventory(placement);
            if (!(yield* listVolumes(placement)).some(isRemoteWitness)) {
              return yield* new RemoteVolumeListUnwitnessed({ serverId: placement.serverId });
            }
            return lines;
          }),
        ),
      );

/**
 * Whether the listed image id `listed` is the recorded id `recorded`. A
 * listing may show an id short, 12 hex digits or more, and without
 * `sha256:`.
 */
const sameImage = (listed: string, recorded: string) => {
  const short = listed.replace(/^sha256:/, "");
  const full = recorded.replace(/^sha256:/, "");
  return short === full || (short.length >= 12 && full.startsWith(short));
};

/** An image the cleanup left on a server, and why. */
interface ImageLeft {
  readonly serverId: string | null;
  /** The tag, the image id, or the bundle of an upload whose image was never recorded. */
  readonly image: string;
  readonly reason: string;
}

/** What `docker image inspect` shows of an image: its full id and its tags. */
const ImageInspect = Schema.Struct({
  Id: Schema.String,
  RepoTags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

/**
 * The image `ref` names on `placement`, as `docker image inspect` shows
 * it, or `undefined` when it could not be read. Dokploy fails the read
 * both for an image Docker does not have and for a server it cannot reach
 * (`getImageConfig` in `packages/server/src/services/docker-image.ts`,
 * v0.31.4), so a failure says nothing about the image.
 */
const inspectImage = (placement: DockerApi.Placement, ref: string) =>
  DokployDockerImage.getDockerImageConfig({
    imageRef: ref,
    ...DockerApi.serverField(placement),
  }).pipe(
    Retry.none,
    query("dockerImage.getImageConfig", ImageInspect),
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );

/** Whether two image ids are the same full id, with or without `sha256:`. */
const sameFullImage = (left: string, right: string) =>
  left.replace(/^sha256:/, "") === right.replace(/^sha256:/, "");

/**
 * What a read made after a remove shows of the removed image: still there,
 * gone, or not known, as when no inspection could tell it from another.
 */
type ImageReadBack = "Present" | "Gone" | "Unknown";

/**
 * Whether the image of full id `id` is still on `placement`, where a
 * listing shows `candidates` with ids like it. An inspection by the full
 * id that shows it says it is there. Otherwise each listed id is inspected:
 * Docker resolves first digits only when they name one image, so one that
 * shows another full id proves no image with those digits is the removed
 * one. A listed id that cannot be inspected leaves it not known.
 */
const readBackId = (
  placement: DockerApi.Placement,
  id: string,
  candidates: ReadonlyArray<ImageLine>,
) =>
  Effect.gen(function* () {
    const own = yield* inspectImage(placement, id);
    if (own !== undefined && sameFullImage(own.Id, id)) return "Present" as const;
    for (const ref of new Set(candidates.map((line) => line.ID))) {
      const inspected = yield* inspectImage(placement, ref);
      if (inspected === undefined) return "Unknown" as const;
      if (sameFullImage(inspected.Id, id)) return "Present" as const;
    }
    return "Gone" as const;
  });

/**
 * How many times a cleanup sends one image's remove again after a failed
 * answer. The images are read once more after the last.
 */
const IMAGE_REMOVE_RETRIES = 30;

/** What to do next about one recorded tag or id, from the images read right before. */
type ImageStep =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Left"; readonly reason: string }
  | {
      readonly _tag: "Send";
      readonly request: { readonly repository: string; readonly tag: string; readonly id: string };
    };

/**
 * Remove, on `placement`, the images `images` records there, each as a
 * verified rollout ran it: each recorded tag while it still names an id
 * recorded with it, then each recorded id once no tag names it. Every
 * step reads the images again, as {@link imageLines} reads them, right
 * before it. A listing may show an id short, so it only finds candidates:
 * a tag is then inspected by name and removed only while its full id is
 * one recorded with it, and an id is inspected and removed by its recorded
 * full id, only once the inspection shows no tag. A recorded id that
 * inspects as nothing counts as gone once each image listed like it
 * inspects as another full id. Each remove is sent only right after the server
 * lists its recorded node ({@link nodeStill}). A tag that now names
 * another image, an image a tag the ledger did not record still names, as
 * another build or workload may need it, and a candidate that could not be
 * inspected as a recorded id stay, each in `left` with why. After a
 * remove that failed, the images are read and inspected again before it is
 * sent again, and an image they no longer show counts as removed; after
 * the last remove it may send, they are read once more and nothing is
 * sent, and the failure stays unless that read shows the image gone.
 * Nothing else is read or removed. A list read again afterwards must show
 * no tag or id that was removed: a listed tag or id like a removed one
 * counts only once its inspection shows a removed full id
 * ({@link readBackId}), and one no inspection could tell apart fails as
 * not known. It assumes no other service on the instance uses a fixture's
 * tag, as the live tests run on dedicated test instances: Docker removes a
 * tag that only a service's spec names, such as one scaled to zero.
 */
const removeImagesOn = (placement: DockerApi.Placement, images: ReadonlyArray<LedgerImage>) =>
  Effect.gen(function* () {
    const serverId = serverOf(placement);
    const left: Array<ImageLeft> = [];
    const removedTags = new Set<string>();
    const removedIds = new Set<string>();
    const nameOf = (line: ImageLine) => `${line.Repository}:${line.Tag}`;
    // Settle one tag or id: read, then send its remove while the read says
    // to, reading again after each failed answer. Whether it went.
    const settle = <E, R>(image: string, step: Effect.Effect<ImageStep, E, R>) =>
      Effect.gen(function* () {
        let sent = false;
        for (let attempt = 0; ; attempt++) {
          const next = yield* step;
          if (next._tag === "Absent") return sent;
          if (next._tag === "Left") {
            left.push({ serverId, image, reason: next.reason });
            return false;
          }
          yield* nodeStill(placement);
          sent = true;
          const result = yield* Effect.result(
            DokployDockerImage.removeDockerImage({
              ...next.request,
              ...DockerApi.serverField(placement),
            }).pipe(mutation("dockerImage.removeImage", Schema.Unknown)),
          );
          if (result._tag === "Success") return true;
          yield* Effect.sleep("2 seconds");
          // After the last remove it may send, read once more and send
          // nothing: only a read showing the image gone settles it.
          if (attempt >= IMAGE_REMOVE_RETRIES) {
            if ((yield* step)._tag === "Absent") return true;
            return yield* result.failure;
          }
        }
      });
    for (const tag of new Set(images.map((entry) => entry.tag))) {
      const ids = images.filter((entry) => entry.tag === tag).map((entry) => entry.id);
      const step = Effect.gen(function* () {
        const line = (yield* imageLines(placement)).find((listed) => nameOf(listed) === tag);
        if (line === undefined) return { _tag: "Absent" } as const;
        if (!ids.some((id) => sameImage(line.ID, id))) {
          return {
            _tag: "Left",
            reason: `it now names image ${line.ID}, which no verified rollout recorded`,
          } as const;
        }
        const inspected = yield* inspectImage(placement, tag);
        if (inspected === undefined) {
          return {
            _tag: "Left",
            reason: `it lists as image ${line.ID}, but could not be inspected to compare its full id with the recorded one`,
          } as const;
        }
        if (!ids.some((id) => sameFullImage(inspected.Id, id))) {
          return {
            _tag: "Left",
            reason: `it now names image ${inspected.Id}, which no verified rollout recorded`,
          } as const;
        }
        return {
          _tag: "Send",
          request: { repository: line.Repository, tag: line.Tag, id: inspected.Id },
        } as const;
      });
      if (yield* settle(tag, step)) removedTags.add(tag);
    }
    for (const id of new Set(images.map((entry) => entry.id))) {
      const step = Effect.gen(function* () {
        const lines = (yield* imageLines(placement)).filter((listed) => sameImage(listed.ID, id));
        if (lines.length === 0) return { _tag: "Absent" } as const;
        const inspected = yield* inspectImage(placement, id);
        if (inspected === undefined || !sameFullImage(inspected.Id, id)) {
          // Only other images listed like it: gone once each inspects as
          // another full id. A listing alone never sends a remove.
          const others = yield* Effect.forEach(new Set(lines.map((line) => line.ID)), (ref) =>
            inspectImage(placement, ref),
          );
          if (others.every((other) => other !== undefined && !sameFullImage(other.Id, id))) {
            return { _tag: "Absent" } as const;
          }
          return {
            _tag: "Left",
            reason: `the listing shows ${lines.map((line) => line.ID).join(", ")}, which could not be inspected as this id`,
          } as const;
        }
        const names = (inspected.RepoTags ?? []).filter(
          (name) => name !== `${DANGLING}:${DANGLING}`,
        );
        if (names.length > 0) {
          return {
            _tag: "Left",
            reason: `${names.join(", ")} still names it, which the ledger did not record, so another build or workload may need it`,
          } as const;
        }
        return {
          _tag: "Send",
          request: { repository: DANGLING, tag: DANGLING, id: inspected.Id },
        } as const;
      });
      if (yield* settle(id, step)) removedIds.add(id);
    }
    // Read again: a listed id only finds candidates, each resolved to its
    // full id before it counts as a removed image still there.
    const lines = yield* imageLines(placement);
    const found: Array<ImageReadBack> = [];
    for (const tag of removedTags) {
      const ids = images.filter((entry) => entry.tag === tag).map((entry) => entry.id);
      if (!lines.some((line) => nameOf(line) === tag && ids.some((id) => sameImage(line.ID, id)))) {
        continue;
      }
      const inspected = yield* inspectImage(placement, tag);
      found.push(
        inspected === undefined
          ? "Unknown"
          : ids.some((id) => sameFullImage(inspected.Id, id))
            ? "Present"
            : "Gone",
      );
    }
    for (const id of removedIds) {
      const candidates = lines.filter((line) => sameImage(line.ID, id));
      if (candidates.length > 0) found.push(yield* readBackId(placement, id, candidates));
    }
    yield* nodeStill(placement);
    if (found.includes("Present")) return yield* Effect.fail("ImagesLeft" as const);
    if (found.includes("Unknown")) return yield* Effect.fail("ImagesUnverified" as const);
    return { removed: removedTags.size + removedIds.size, left };
  });

/**
 * Remove the images a ledger's fixture ran, each where a verified rollout
 * recorded it, as {@link removeImagesOn} does, and log each image left
 * and why. An upload whose image no verified rollout recorded is logged
 * as left too: no image is removed for its bundle label alone, since
 * another build or derived image can carry it. A server that is not the
 * remote test server fails as {@link placementOf} decides, and so does
 * one whose images do not all name the node it now runs
 * ({@link imagePlacement}). Each server is cleaned whatever became of the
 * others, and the cleanup fails unless every one is clean.
 */
const removeImages = (
  images: ReadonlyArray<LedgerImage>,
  bundles: ReadonlyArray<LedgerBundle>,
  remote: RemoteLookup,
) =>
  Effect.gen(function* () {
    const unrecorded = bundles
      .filter(
        (entry) =>
          !images.some(
            (image) => image.bundle === entry.bundle && image.serverId === entry.serverId,
          ),
      )
      .map((entry): ImageLeft => ({
        serverId: entry.serverId,
        image: `of bundle ${entry.bundle}`,
        reason: "no verified rollout recorded the image its upload built, so none was removed",
      }));
    const servers = [...new Set(images.map((entry) => entry.serverId))];
    const results = yield* Effect.forEach(servers, (serverId) =>
      Effect.result(
        Effect.flatMap(imagePlacement(images, serverId, remote), (placement) =>
          removeImagesOn(
            placement,
            images.filter((entry) => entry.serverId === serverId),
          ),
        ),
      ),
    );
    const left = [
      ...unrecorded,
      ...results.flatMap((result) => (result._tag === "Success" ? result.success.left : [])),
    ];
    yield* Effect.forEach(left, (entry) =>
      Effect.logWarning(
        `Left the image ${entry.image} on ${where(entry.serverId)}: ${entry.reason}.`,
      ),
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure] : [],
    );
    if (failures.length === 1) return yield* Effect.fail(failures[0]!);
    if (failures.length > 1) return yield* Effect.fail(failures.map(describeFailure).join("; "));
    return results.reduce(
      (sum, result) => sum + (result._tag === "Success" ? result.success.removed : 0),
      0,
    );
  });

/**
 * Where the images recorded on `serverId` are, as {@link placementOf}
 * decides with the node recorded with them. On a server, an image
 * recorded with no node, or with another node than the others, fails
 * naming the server: no read there could be tied to the machine the
 * rollout ran on.
 */
const imagePlacement = (
  images: ReadonlyArray<LedgerImage>,
  serverId: string | null,
  remote: RemoteLookup,
) => {
  const nodes = new Set(
    images.filter((entry) => entry.serverId === serverId).map((entry) => entry.nodeId),
  );
  const [nodeId] = nodes;
  return serverId !== null && (nodes.size !== 1 || nodeId === undefined)
    ? Effect.fail(
        new RowOnOtherServer({
          row: "of the rollout images",
          serverId,
          reason:
            "the ledger recorded with no single Swarm node, so no read there can be tied to the machine the rollouts ran on",
        }),
      )
    : placementOf("of the rollout images", serverId, remote, nodeId);
};

/** What a cleanup step failed with: a refusal or a placement failure as it is, anything else by its tag. */
const describeFailure = (error: unknown) =>
  error instanceof LedgerCleanupRefused ||
  error instanceof RowOnOtherServer ||
  error instanceof RowMoved ||
  error instanceof RemoteVolumeListUnwitnessed ||
  error instanceof RemoteNodeUnverified ||
  error instanceof RecordsConflict ||
  error instanceof VolumePermissionDuplicated ||
  error instanceof VolumeStillUsed ||
  error instanceof DependentsRemain ||
  error instanceof VolumeBackupLeft ||
  error instanceof VolumeLeft ||
  error instanceof WitnessRemoveRefused ||
  (error instanceof VolumeOwnerUnrecorded && error.removeSent === true) ||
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
 * Where a database entry's Docker objects are, as {@link placementOf}
 * decides with its recorded node. An entry on a server with no recorded
 * node fails naming it: no read there could be tied to the machine it ran
 * on.
 */
const databasePlacement = (entry: LedgerDatabase, remote: RemoteLookup) =>
  entry.serverId !== null && entry.serverId !== undefined && entry.nodeId === undefined
    ? Effect.fail(
        new RowOnOtherServer({
          row: entry.databaseId,
          serverId: entry.serverId,
          reason:
            "the ledger recorded with no Swarm node, so no read there can be tied to the machine the row ran on",
        }),
      )
    : placementOf(entry.databaseId, entry.serverId, remote, entry.nodeId);

/**
 * Remove what the ledger at `path` lists, on its own five-minute budget:
 * each application as {@link removeListed} does, then each database and
 * its volume as {@link removeListedDatabase} does, then each Compose as
 * {@link removeListedCompose} does, then the images as
 * {@link removeImages} does. A step that fails does not stop the others,
 * except that the certificates, as {@link removeListedCertificate} removes
 * them, go only once every workload step succeeded.
 * Each entry is read and removed where its recorded `serverId` says it
 * runs, and each image where a verified rollout recorded it, as {@link placementOf}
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
    // Another entry that could spend one of this ledger's volume
    // permissions keeps them all.
    yield* refuseDuplicatePermissions(dirname(path), target, path);
    // An earlier revision of the sweep wrote its ledger without the
    // discovery flag, and could record a Compose on a server with the node
    // it found then, which no create shows ran it. Such a Compose is
    // removed only as a create record in `dir` shows it.
    const unproven =
      ledger.discovery !== true && sweptLedger(path, ledger)
        ? (yield* composeCreateRecords(dirname(path), target)).records
        : undefined;
    const workloads = [
      ...(yield* Effect.forEach(ledger.applications, (entry) =>
        Effect.result(
          Effect.flatMap(
            placementOf(entry.applicationId, entry.serverId, remote, entry.nodeId),
            (placement) => removeListed(path, entry, placement),
          ),
        ),
      )),
      ...(yield* Effect.forEach(ledger.databases, (entry) =>
        Effect.result(
          Effect.flatMap(databasePlacement(entry, remote), (placement) =>
            removeListedDatabase(path, entry, placement),
          ),
        ),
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
        // Its volume backups go first, whatever becomes of the Compose. A
        // ledger the sweep wrote recorded none as a create answered, so it
        // removes none: one it lists keeps the Compose.
        return Effect.result(
          Effect.andThen(
            sweptLedger(path, ledger) ? Effect.void : removeComposeVolumeBackups(entry),
            Effect.flatMap(placement, (placed) => removeListedCompose(path, entry, placed, owned)),
          ),
        );
      })),
    ];
    // Last, once the domains that route their hosts went with the
    // applications and Composes. While one of those is not shown gone,
    // its routes may still need the certificates, which stay.
    const certificates = workloads.every((result) => result._tag === "Success")
      ? yield* Effect.forEach(ledger.certificates, (entry) =>
          Effect.result(removeListedCertificate(path, entry, remote)),
        )
      : [];
    const failures = [...workloads, ...certificates].flatMap((result) =>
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
    const removed = yield* removeImages(ledger.images, ledger.bundles, remote);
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
 * Destinations a fixture made could not be shown deleted. The ledger was
 * kept, and nothing it lists was removed.
 */
export class DestinationsLeft extends Data.TaggedError("DestinationsLeft")<{
  readonly path: string;
  /** Each destination's id, with what showed it left. */
  readonly destinations: ReadonlyArray<string>;
}> {
  override get message() {
    return `The test destinations ${this.destinations.join(", ")} could not be shown deleted, so the fixture ledger ${this.path} is kept and nothing it lists was removed. Delete them by hand; the next live run cleans the ledger up.`;
  }
}

/**
 * Delete each of `destinationIds` and show it gone, since a delete's
 * answer does not show the row went. A delete or a read that fails, or a
 * destination still there, fails with {@link DestinationsLeft}, naming
 * each, after the others were tried.
 */
const removeDestinations = (path: string, destinationIds: Iterable<string>) =>
  Effect.gen(function* () {
    const kept: Array<string> = [];
    for (const id of destinationIds) {
      const reason = yield* DestinationApi.remove(id).pipe(
        Effect.catchTag("Dokploy.DestinationNotFound", () => Effect.void),
        Effect.andThen(DestinationApi.one(id)),
        Effect.as("still there after its delete"),
        Effect.catchTag("Dokploy.DestinationNotFound", () => Effect.undefined),
        Effect.catch((error) => Effect.succeed(tagOf(error))),
      );
      if (reason !== undefined) kept.push(`${id} (${reason})`);
    }
    if (kept.length > 0) return yield* new DestinationsLeft({ path, destinations: kept });
  });

/**
 * Clean up the ledger at `path` of a fixture that also made the
 * destinations `destinationIds` outside its stack. Dokploy's destination
 * delete takes the destination's volume backups with it and leaves their
 * jobs running, so first the volume backups each Compose records go, and
 * no other may be left on one ({@link clearLedgerVolumeBackups}); then the
 * destinations go, each shown gone; then the ledger is cleaned up as
 * {@link cleanLedgerFor} does. A step that fails stops the ones after it,
 * and the ledger is kept.
 */
export const cleanLedgerAndDestinationsFor = (
  path: string,
  target: LedgerTarget,
  destinationIds: Iterable<string>,
  remote: RemoteLookup = NO_REMOTE,
) =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(path);
    if (!sameTarget(ledger.target, target)) {
      return yield* new LedgerCleanupFailed({ path, cause: "AnotherTarget" });
    }
    yield* clearLedgerVolumeBackups(path);
    yield* removeDestinations(path, destinationIds);
    return yield* cleanLedgerFor(path, target, remote);
  });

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
 * sent. On a server, the node `nodes` names for it is recorded with
 * both; one `nodes` does not know is recorded with no node, which the
 * cleanup refuses.
 */
export const recordUpload = (
  open: FixtureLedger,
  applicationId: string,
  zip: Uint8Array,
  nodes: ReadonlyMap<string, string> = new Map(),
) =>
  Effect.gen(function* () {
    const live = yield* ApplicationApi.serviceDetail(applicationId);
    const serverId = liveServer(applicationId, live.serverId);
    const buildServerId = liveServer(applicationId, live.buildServerId);
    const builtOn = buildServerId || serverId;
    const nodeOf = (server: string | null) => (server === null ? undefined : nodes.get(server));
    const nodeId = nodeOf(serverId);
    const builtNode = nodeOf(builtOn);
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
          ...(nodeId === undefined ? {} : { nodeId }),
        },
      ],
      bundles: [
        {
          bundle: yield* uploadBundle(zip),
          serverId: builtOn,
          ...(builtNode === undefined ? {} : { nodeId: builtNode }),
        },
      ],
    });
  }).pipe(Effect.orDie);

/**
 * Record in `open` the image a verified rollout of `appName` ran on
 * `placement`, where its containers were read, with the server's node:
 * its exact id and the tag `<appName>:latest` Dokploy builds it as.
 */
export const recordRollout = (
  open: FixtureLedger,
  placement: DockerApi.Placement,
  rollout: {
    readonly applicationId: string;
    readonly appName: string;
    readonly proof: { readonly bundleHash: string; readonly imageId: string };
  },
) =>
  Effect.sync(() =>
    open.add({
      images: [
        {
          applicationId: rollout.applicationId,
          ...(placement._tag === "Local"
            ? { serverId: null }
            : { serverId: placement.serverId, nodeId: placement.nodeId }),
          bundle: rollout.proof.bundleHash,
          id: rollout.proof.imageId,
          tag: `${rollout.appName}:latest`,
        },
      ],
    }),
  );

/**
 * Record in `open` the database a create answered with, where its row says
 * it runs and, on a server, that server's node from `nodes`, before the
 * answer reaches the provider. One on a server `nodes` does not know is
 * recorded with no node, which the cleanup refuses.
 */
export const recordCreate = async (
  open: FixtureLedger,
  engine: DatabaseApi.Engine,
  response: Response,
  nodes: ReadonlyMap<string, string> = new Map(),
) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const databaseId = row[`${engine}Id`];
  const { appName, environmentId } = row;
  if (typeof databaseId !== "string" || typeof appName !== "string") return;
  const serverId = liveServer(databaseId, row.serverId);
  const nodeId = serverId === null ? undefined : nodes.get(serverId);
  open.add({
    databases: [
      {
        engine,
        databaseId,
        appName,
        environmentId: String(environmentId),
        volume: `${appName}-data`,
        serverId,
        ...(nodeId === undefined ? {} : { nodeId }),
      },
    ],
  });
};

/** The text of a request body, or `undefined` for one that is not text. */
const bodyText = (body: unknown) =>
  typeof body === "string"
    ? body
    : body instanceof Uint8Array
      ? new TextDecoder().decode(body)
      : undefined;

/** The certificate id a `certificates.remove` request names, or `undefined`. */
export const removedCertificate = (procedure: string, init: RequestInit | undefined) => {
  const text = bodyText(init?.body);
  if (procedure !== "certificates.remove" || text === undefined) return undefined;
  try {
    const certificateId = (JSON.parse(text) as Record<string, unknown>).certificateId;
    return typeof certificateId === "string" ? certificateId : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether `response` answers a success whose body is the literal JSON
 * `true`, as Dokploy answers a delete it applied (`certificates.remove.json`).
 * Read from a copy, so the caller still gets the whole body.
 */
const answeredTrue = (response: Response) =>
  response.ok
    ? Effect.promise(() =>
        response
          .clone()
          .text()
          .then(
            (text) => {
              try {
                return JSON.parse(text) === true;
              } catch {
                return false;
              }
            },
            () => false,
          ),
      )
    : Effect.succeed(false);

/**
 * Send with `send`, exactly once, a `certificates.remove` a fixture's
 * fetch is about to send. When it removes a certificate `open` lists on a
 * server with its node, the node is read right before and right after it,
 * each read on its own within {@link DockerApi.BRACKET_BUDGET}, and the
 * delete is recorded in `open` ({@link LedgerCertificate.removed}) only
 * when Dokploy answers the literal `true`, the server reports that node
 * on both sides, and the whole took no longer than that budget. Anything
 * else, such as another node, a body that is not `true`, or a send slow
 * enough that the server could have dropped and come back, leaves it
 * unrecorded for the checked cleanup to settle: the provider checked the
 * node right before it sent the request.
 */
export const sendCertificateRemove = <E, R>(
  open: FixtureLedger,
  procedure: string,
  init: RequestInit | undefined,
  send: Effect.Effect<Response, E, R>,
) =>
  Effect.gen(function* () {
    const certificateId = removedCertificate(procedure, init);
    const entry = certificateId === undefined ? undefined : open.certificate(certificateId);
    if (entry?.serverId == null || entry.nodeId === undefined) return yield* send;
    const placement = { _tag: "Server" as const, serverId: entry.serverId, nodeId: entry.nodeId };
    const started = yield* Clock.currentTimeMillis;
    const before = yield* DockerApi.nodeShown(placement);
    const response = yield* send;
    if (!before || !(yield* answeredTrue(response))) return response;
    const after = yield* DockerApi.nodeShown(placement);
    const took = (yield* Clock.currentTimeMillis) - started;
    if (after && took <= Duration.toMillis(DockerApi.BRACKET_BUDGET)) {
      open.noteCertificateRemoved(entry.certificateId);
    }
    return response;
  });

/**
 * The database id a remove request names, for the engine whose remove
 * `procedure` is, or `undefined` for any other request.
 */
export const removedDatabase = (
  procedure: string,
  init: RequestInit | undefined,
): { readonly engine: DatabaseApi.Engine; readonly databaseId: string } | undefined => {
  const engine = DatabaseApi.ENGINES.find((item) => procedure === `${item}.remove`);
  const body = init?.body;
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : undefined;
  if (engine === undefined || text === undefined) return undefined;
  try {
    const databaseId = (JSON.parse(text) as Record<string, unknown>)[`${engine}Id`];
    return typeof databaseId === "string" ? { engine, databaseId } : undefined;
  } catch {
    return undefined;
  }
};
/** The JSON object a request sends, or `undefined`. */
const requestBody = (init: RequestInit | undefined): Record<string, unknown> | undefined => {
  const body = init?.body;
  const text =
    typeof body === "string"
      ? body
      : body instanceof Uint8Array
        ? new TextDecoder().decode(body)
        : undefined;
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Keep in `tokens` the `customName` a `backup.create` request sends: the
 * Backup provider's random token, the only thing that tells the row the
 * create makes until its marker is written. Any other request is ignored.
 */
export const noteBackupCreate = (
  tokens: Set<string>,
  procedure: string,
  init: RequestInit | undefined,
) => {
  if (procedure !== "backup.create") return;
  const customName = requestBody(init)?.customName;
  if (typeof customName === "string" && customName !== "") tokens.add(customName);
};

/**
 * Record in `open` each backup that a database read (`<engine>.one`)
 * answers holding one of `tokens`, against that database when `open`
 * lists it, before the answer reaches the provider, which finds a create's
 * row this way. Its cleanup then deletes the backup with Dokploy's own
 * backup delete before the database's remove; a backup it does not record
 * keeps the database from being removed.
 */
export const recordBackups = async (
  open: FixtureLedger,
  tokens: ReadonlySet<string>,
  procedure: string,
  response: Response,
) => {
  const engine = DatabaseApi.ENGINES.find((item) => procedure === `${item}.one`);
  if (engine === undefined || tokens.size === 0 || !response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const databaseId = row[`${engine}Id`];
  if (typeof databaseId !== "string" || open.database(databaseId) === undefined) return;
  const backups = Array.isArray(row.backups) ? (row.backups as Array<Record<string, unknown>>) : [];
  for (const backup of backups) {
    const { backupId, customName } = backup;
    if (typeof backupId === "string" && typeof customName === "string" && tokens.has(customName)) {
      open.noteBackup(databaseId, backupId);
    }
  }
};

/**
 * Record in `open` the schedule a `schedule.create` answer made in a
 * database `open` lists, against that database, before the answer reaches
 * the provider. Its cleanup then deletes the schedule before the database;
 * one it does not record keeps the database from being removed.
 */
export const recordScheduleCreate = async (
  open: FixtureLedger,
  procedure: string,
  response: Response,
) => {
  if (procedure !== "schedule.create" || !response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const databaseId = DatabaseApi.ENGINES.map((engine) => row[`${engine}Id`]).find(
    (id) => typeof id === "string",
  );
  if (typeof databaseId === "string" && typeof row.scheduleId === "string") {
    open.noteSchedule(databaseId, row.scheduleId);
  }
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
 * Record in `open` the `name` a `volumeBackups.create` request for a
 * Compose `open` lists is about to send, against that Compose, before it
 * is sent: the provider sends a random create token there
 * (`isAttemptName`), and a row that holds it is that create's even when
 * its answer is lost. Any other request is ignored.
 */
export const recordVolumeBackupAttempt = (
  open: FixtureLedger,
  procedure: string,
  body: unknown,
) => {
  if (procedure !== "volumeBackups.create") return;
  const text = bodyText(body);
  if (text === undefined) return;
  let sent: Record<string, unknown>;
  try {
    sent = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return;
  }
  const { composeId, name } = sent;
  if (typeof composeId !== "string" || typeof name !== "string" || !isAttemptName(name)) return;
  open.noteComposeVolumeBackupAttempt(composeId, name);
};

/**
 * Record in `open` the volume backup a `volumeBackups.create` answer made
 * of a Compose `open` lists, against that Compose, before the answer
 * reaches the provider and so before the row is enabled: the provider
 * creates it disabled. A create whose answer is lost is found by the
 * provider in the Compose's `volumeBackups.list` by the create name
 * {@link recordVolumeBackupAttempt} recorded, so a row of that answer
 * that holds such a name for its Compose is recorded the same way, before
 * the provider enables it. Its cleanup then disables and deletes the
 * volume backup before the Compose's removal; one it does not record
 * keeps the Compose. Any other request is ignored.
 */
export const recordVolumeBackupCreate = async (
  open: FixtureLedger,
  procedure: string,
  response: Response,
) => {
  if (!response.ok) return;
  if (procedure === "volumeBackups.list") {
    const rows = (await response.clone().json()) as unknown;
    if (!Array.isArray(rows)) return;
    for (const row of rows as ReadonlyArray<Record<string, unknown>>) {
      const { composeId, volumeBackupId, name } = row ?? {};
      if (
        typeof composeId === "string" &&
        typeof volumeBackupId === "string" &&
        typeof name === "string" &&
        open.composeVolumeBackupAttempts(composeId).includes(name)
      ) {
        open.noteComposeVolumeBackup(composeId, volumeBackupId);
      }
    }
    return;
  }
  if (procedure !== "volumeBackups.create") return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const { composeId, volumeBackupId } = row;
  if (typeof composeId !== "string" || typeof volumeBackupId !== "string") return;
  open.noteComposeVolumeBackup(composeId, volumeBackupId);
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
 * Record in `open` the certificate a `certificates.create` answer made,
 * before the answer reaches the provider: its id, its folder, its server
 * and that server's node from `nodes`. One on a server `nodes` does not
 * know is recorded with no node, which the cleanup refuses.
 */
export const recordCertificateCreate = async (
  open: FixtureLedger,
  nodes: ReadonlyMap<string, string>,
  response: Response,
) => {
  if (!response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const { certificateId, certificatePath } = row;
  if (typeof certificateId !== "string" || typeof certificatePath !== "string") return;
  const serverId = liveServer(certificateId, row.serverId ?? null);
  const nodeId = serverId === null ? undefined : nodes.get(serverId);
  open.add({
    certificates: [
      { certificateId, certificatePath, serverId, ...(nodeId === undefined ? {} : { nodeId }) },
    ],
  });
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
