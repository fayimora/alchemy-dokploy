import { readFileSync } from "node:fs";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { ENVIRONMENT_ID, fakeDatabase, lost, PROJECT_ID, type Intercept } from "./fakeDatabase.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { pgRow } from "./fakePostgres.ts";
import { ok } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps database backups, the databases they dump,
// their S3 destinations, run rows and dump files in memory, and answers as
// Dokploy v0.31.4 does (`probes/fixtures/backups/`, `routers/backup.ts`,
// `services/backup.ts`). Postgres rows are those of `fakeDatabase.ts`, so a
// `Postgres` resource can run beside a `Backup`; MySQL, MariaDB and Mongo
// rows are kept here, with only what a backup reads. Every answer that
// Dokploy fills with a secret carries {@link CANARY} there: the database's
// passwords in `backup.one` and `<engine>.one`, the destination's keys in
// `destination.one` and `destination.all`. Like Dokploy's process, the fake
// keeps a job for each enabled backup: a create registers one only for an
// enabled row, an update cancels the row's job and registers it again while
// enabled, and a delete cancels it. Deleting a database deletes its backups.
// A manual run and a file listing run where the backup row's database runs,
// as Dokploy runs them over SSH on its server (`utils/backups/postgres.ts:48-52`,
// `utils/backups/files.ts:34-41,112-134`): one there fails while that
// server cannot be reached or its destination does not answer from there.

export const CANARY = "alchemy-test-backup-canary-5e2a";

export type BackupEngine = "postgres" | "mysql" | "mariadb" | "mongo";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../probes/fixtures/backups/${name}.json`, import.meta.url), "utf8"),
  ).sample;

/** A backup row as Dokploy stores it, without its relations. */
export type BackupRecord = Record<string, any> & {
  backupId: string;
  customName: string | null;
  prefix: string;
  enabled: boolean | null;
  keepLatestCount: number | null;
  destinationId: string;
  databaseType: BackupEngine;
};

/** A database row of an engine other than Postgres, with what a backup reads. */
export interface DatabaseRecord {
  readonly appName: string;
  serverId: string | null;
  labelsSwarm: Record<string, string> | null;
  readonly databaseName?: string;
}

/**
 * A destination as Dokploy stores it, keys included, and, for the fake
 * alone, the places its endpoint answers from: `null` for the Dokploy
 * server, a server id for a remote server. Left out, it answers from
 * everywhere. `bucketMissing`: the endpoint answers, but has no such
 * bucket, so rclone says "directory not found" for every path in it.
 */
export type DestinationRecord = Record<string, any> & {
  destinationId: string;
  additionalFlags: Array<string>;
  reachableFrom?: ReadonlyArray<string | null>;
  bucketMissing?: boolean;
};

/** A run row, as `deployment.allByType` lists it. */
export interface RunRecord {
  readonly deploymentId: string;
  readonly status: "done" | "error";
  readonly createdAt: string;
  readonly finishedAt: string;
}

const RUN = fixture("backup/deployment.allByType.after-manual")[0];
const DESTINATION = fixture("destination/destination.one");
const BACKUP = fixture("backup/backup.one.defaults");

const RELATIONS = ["postgres", "mysql", "mariadb", "mongo", "libsql", "compose"] as const;
const ENGINES: ReadonlyArray<BackupEngine> = ["postgres", "mysql", "mariadb", "mongo"];

const MANUAL: Record<string, BackupEngine> = {
  "backup.manualBackupPostgres": "postgres",
  "backup.manualBackupMySql": "mysql",
  "backup.manualBackupMariadb": "mariadb",
  "backup.manualBackupMongo": "mongo",
};

const CUSTOM_NAME = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)?$/;

/** The marker another stack's resource left on database `id`. */
export const managedBy = (id: string) => ({
  [MARKER_LABEL]: workloadMarker(
    { stack: "other-stack", stage: "prod", logicalId: "Db" },
    "created",
    id,
  ),
});

/** Dokploy's `normalizeS3Path` of a prefix. */
const normalize = (prefix: string) => {
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "" : `${trimmed}/`;
};

export const fakeBackup = () => {
  const others = new Map<string, DatabaseRecord & { engine: BackupEngine }>();
  const backups = new Map<string, BackupRecord>();
  const destinations = new Map<string, DestinationRecord>();
  const runs = new Map<string, Array<RunRecord>>();
  /** Objects in the bucket, by key; never deleted, as nothing here sets retention. */
  const files = new Map<string, number>();
  /** Web-server backups of the calling user. */
  const webServerBackups: Array<Record<string, unknown>> = [];
  /** The ids of the backups Dokploy holds a job for. */
  const jobs = new Set<string>();
  /** Each manual run and file listing, with the server it ran on, `null` for the Dokploy server. */
  const ranOn: Array<{ readonly procedure: string; readonly serverId: string | null }> = [];
  const state = {
    version: "v0.31.4",
    ids: 0,
    runs: 0,
    role: "owner",
    /** How the next manual runs end. */
    runOutcome: "done" as "done" | "error",
    cloud: false,
    /**
     * Whether the next update stops once it has saved the row and
     * cancelled the job, before it schedules the job again, and its answer
     * is lost.
     */
    stopBeforeJob: false,
  };

  const database = (engine: BackupEngine, id: string) => {
    if (engine === "postgres") {
      const row = pg.rows.get(id);
      return row === undefined
        ? undefined
        : {
            appName: row.appName as string,
            serverId: row.serverId as string | null,
            labelsSwarm: row.labelsSwarm as Record<string, string> | null,
            databaseName: row.databaseName as string,
          };
    }
    const row = others.get(id);
    return row?.engine === engine ? row : undefined;
  };

  /** The backup, unless it or its database is gone; a gone database took it with it. */
  const live = (backupId: string) => {
    const row = backups.get(backupId);
    if (row === undefined) return undefined;
    if (database(row.databaseType, row[`${row.databaseType}Id`]) === undefined) {
      backups.delete(backupId);
      jobs.delete(backupId);
      return undefined;
    }
    return row;
  };

  const register = (row: BackupRecord) => {
    jobs.delete(row.backupId);
    if (row.enabled === true) jobs.add(row.backupId);
  };

  /** The destination as a backup nests it: without the keys. */
  const nestedDestination = (destinationId: string) => {
    const row = destinations.get(destinationId);
    if (row === undefined) return { destinationId };
    const { accessKey: _a, secretAccessKey: _s, ...rest } = row;
    return rest;
  };

  // `<engine>.one` nests the database's backups with their destination.
  const databaseOne = (engine: BackupEngine) => (_body: unknown, url: URL) => {
    const id = url.searchParams.get(`${engine}Id`) ?? "";
    const row = database(engine, id);
    if (row === undefined) return refusal(`${engine}.one`, 404, "Service not found");
    const base =
      engine === "postgres"
        ? structuredClone(pg.rows.get(id)!)
        : { ...row, databasePassword: CANARY };
    return ok({
      ...base,
      [`${engine}Id`]: id,
      environment: {
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        project: { projectId: PROJECT_ID, organizationId: "org-1" },
      },
      backups: [...backups.keys()]
        .map(live)
        .filter((backup) => backup !== undefined && backup[`${engine}Id`] === id)
        .map((backup) => ({
          ...backup,
          destination: nestedDestination(backup!.destinationId),
          deployments: [],
        })),
    });
  };

  const detail = (row: BackupRecord) => ({
    ...row,
    ...Object.fromEntries(
      RELATIONS.map((relation) => {
        const id = row[`${relation}Id`];
        const nested =
          relation === "libsql" || relation === "compose" || id === null
            ? undefined
            : database(relation, id);
        return [
          relation,
          nested === undefined
            ? null
            : {
                [`${relation}Id`]: id,
                appName: nested.appName,
                serverId: nested.serverId,
                databaseUser: "app",
                databasePassword: CANARY,
                databaseRootPassword: CANARY,
              },
        ];
      }),
    ),
    destination: nestedDestination(row.destinationId),
  });

  const missingBackup = (procedure: string, status: 400 | 404) =>
    refusal(procedure, status, "Backup not found");

  const invalidInput = (procedure: string, body: Record<string, any>, required: Array<string>) =>
    required.some((field) => !(field in body)) ||
    ["schedule", "prefix", "destinationId", "database", "databaseType"].some(
      (field) => typeof body[field] !== "string",
    ) ||
    (body.customName != null &&
      (body.customName.length > 100 || !CUSTOM_NAME.test(body.customName.trim())))
      ? refusal(procedure, 400, "Input validation failed")
      : undefined;

  /**
   * Where the backup's rclone runs, which is its database's server, and
   * whether its destination answers from there: never while that server
   * cannot be reached.
   */
  const runPlace = (procedure: string, row: BackupRecord) => {
    const { appName, serverId } = database(row.databaseType, row[`${row.databaseType}Id`])!;
    ranOn.push({ procedure, serverId });
    return { appName, ...reach(row.destinationId, serverId) };
  };

  /** Whether rclone on `serverId` reaches the destination, and finds its bucket there. */
  const reach = (destinationId: string, serverId: string | null) => {
    const destination = destinations.get(destinationId);
    const reachableFrom = destination?.reachableFrom;
    const reaches =
      (serverId === null || pg.servers.get(serverId)?.up === true) &&
      (reachableFrom === undefined || reachableFrom.includes(serverId));
    return { reaches, bucket: reaches && destination?.bucketMissing !== true };
  };

  // Model the server independently of the provider's folder checks.
  const prefixFirst = () => Number(state.version.split(".")[2]) >= 8;
  const folderFor = (appName: string, prefix: string) =>
    prefixFirst() ? `${normalize(prefix)}${appName}/` : `${appName}/${normalize(prefix)}`;

  const manualRun = (procedure: string) => (body: any) => {
    const row = live(body.backupId);
    if (row === undefined) return missingBackup(procedure, 404);
    const { appName, bucket } = runPlace(procedure, row);
    const time = new Date(Date.UTC(2026, 11, 1, 6, 0, ++state.runs)).toISOString();
    const status = bucket ? state.runOutcome : "error";
    runs.set(row.backupId, [
      { deploymentId: `run${state.runs}`, status, createdAt: time, finishedAt: time },
      ...(runs.get(row.backupId) ?? []),
    ]);
    if (status === "error") {
      return refusal(
        procedure,
        400,
        "Command execution failed: Command failed: [command omitted]\n",
      );
    }
    const extension = row.databaseType === "mongo" ? "bson.gz" : "sql.gz";
    const name = `${row.customName ?? ""}${row.customName ? "-" : ""}${time.replaceAll(/[:.]/g, "-")}.${extension}`;
    files.set(
      `${folderFor(appName, row.prefix)}${prefixFirst() ? `${row.appName}-` : ""}${name}`,
      386,
    );
    return ok(true);
  };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "settings.getDokployVersion": () => ok(state.version),
    "postgres.one": databaseOne("postgres"),
    "mysql.one": databaseOne("mysql"),
    "mariadb.one": databaseOne("mariadb"),
    "mongo.one": databaseOne("mongo"),
    "backup.create": (body) => {
      const refused = invalidInput("backup.create", body, []);
      if (refused !== undefined) return refused;
      const backupId = `bk${++state.ids}`;
      const row: BackupRecord = {
        ...BACKUP,
        ...Object.fromEntries(RELATIONS.map((relation) => [`${relation}Id`, null])),
        enabled: null,
        keepLatestCount: null,
        customName: null,
        serviceName: null,
        metadata: null,
        ...body,
        backupId,
        appName: `backup-hack-neural-card-${backupId}`,
        backupType: "database",
      };
      delete row.postgres;
      delete row.destination;
      backups.set(backupId, row);
      register(row);
      return ["v0.31.11", "v0.31.12", "v0.31.13", "v0.32.0"].includes(state.version)
        ? ok(row)
        : fixtureReply("backups/backup/backup.create");
    },
    "backup.one": (_body, url) => {
      const row = live(url.searchParams.get("backupId") ?? "");
      return row === undefined ? missingBackup("backup.one", 404) : ok(detail(row));
    },
    "backup.update": (body) => {
      const row = live(body.backupId);
      if (row === undefined) return missingBackup("backup.update", 400);
      const refused = invalidInput("backup.update", body, [
        "enabled",
        "keepLatestCount",
        "serviceName",
        "metadata",
      ]);
      if (refused !== undefined) return refused;
      const { backupId: _, ...fields } = body;
      // Dokploy saves the row, then cancels the job and schedules it again.
      Object.assign(row, fields);
      if (state.stopBeforeJob) {
        state.stopBeforeJob = false;
        jobs.delete(row.backupId);
        return lost;
      }
      register(row);
      return fixtureReply("backups/backup/backup.update.null-keep-latest-count");
    },
    "backup.remove": (body) => {
      const row = live(body.backupId);
      if (row === undefined) return missingBackup("backup.remove", 400);
      backups.delete(body.backupId);
      jobs.delete(body.backupId);
      return ok(row);
    },
    ...Object.fromEntries(
      Object.keys(MANUAL).map((procedure) => [procedure, manualRun(procedure)]),
    ),
    "backup.listBackupFilesByBackupId": (_body, url) => {
      const row = live(url.searchParams.get("backupId") ?? "");
      if (row === undefined) return missingBackup("backup.listBackupFilesByBackupId", 404);
      const { appName, reaches, bucket } = runPlace("backup.listBackupFilesByBackupId", row);
      if (!reaches) {
        return refusal("backup.listBackupFilesByBackupId", 400, "Error listing backup files");
      }
      // Dokploy reads rclone's "directory not found" as an empty folder.
      if (!bucket) return ok([]);
      const folder = folderFor(appName, row.prefix);
      return ok(
        [...files.entries()]
          .filter(([key]) => key.startsWith(folder) && !key.slice(folder.length).includes("/"))
          .map(([key, size]) => ({
            Path: key.slice(folder.length),
            Name: key.slice(folder.length),
            Size: size,
            IsDir: false,
            ModTime: "2026-12-01T06:08:13.012000000Z",
          }))
          .reverse(),
      );
    },
    // `rclone lsjson` of a folder of the destination's bucket field, run
    // on `serverId`, or on the Dokploy server without one: `search` up to
    // its last `/` names the folder, and the rest filters the paths. Any
    // failure is a 400 with the error's text. The entries have rclone's
    // shape with `--no-mimetype --no-modtime`; an empty folder answers `[]`.
    "backup.listBackupFiles": (_body, url) => {
      const destinationId = url.searchParams.get("destinationId") ?? "";
      const serverId = url.searchParams.get("serverId") || null;
      const failed = (message: string) => refusal("backup.listBackupFiles", 400, message);
      // Dokploy's OpenAPI adapter drops an empty query value, and the
      // route requires `search`.
      const search = url.searchParams.get("search");
      if (!search) return failed("Input validation failed");
      if (!destinations.has(destinationId)) return failed("Destination not found");
      if (serverId !== null && !pg.servers.has(serverId)) return failed("Server not found");
      ranOn.push({ procedure: "backup.listBackupFiles", serverId });
      if (!reach(destinationId, serverId).bucket) {
        return failed("Remote command failed with exit code 3");
      }
      const slash = search.lastIndexOf("/");
      const folder = slash === -1 ? "" : normalize(search.slice(0, slash + 1));
      const term = search.slice(slash + 1).toLowerCase();
      const entries = new Map<string, boolean>();
      for (const key of files.keys()) {
        if (!key.startsWith(folder)) continue;
        const [name, ...below] = key.slice(folder.length).split("/");
        entries.set(name!, below.length > 0);
      }
      // rclone's "directory not found" for a folder that holds nothing.
      if (folder !== "" && entries.size === 0) {
        return failed("Remote command failed with exit code 3");
      }
      return ok(
        [...entries]
          .map(([name, isDir]) => ({
            Path: `${folder}${name}`,
            Name: name,
            Size: isDir ? -1 : (files.get(`${folder}${name}`) ?? 0),
            IsDir: isDir,
          }))
          .filter((entry) => entry.Path.toLowerCase().includes(term))
          .slice(0, 100),
      );
    },
    "deployment.allByType": (_body, url) => {
      const backupId = url.searchParams.get("id") ?? "";
      if (live(backupId) === undefined) return missingBackup("deployment.allByType", 404);
      return ok(
        (runs.get(backupId) ?? []).map((run) => ({
          ...RUN,
          deploymentId: run.deploymentId,
          status: run.status,
          createdAt: run.createdAt,
          startedAt: run.createdAt,
          finishedAt: run.finishedAt,
          backupId,
        })),
      );
    },
    "destination.one": (_body, url) => {
      const row = destinations.get(url.searchParams.get("destinationId") ?? "");
      return row === undefined
        ? refusal("destination.one", 404, "Destination not found")
        : ok({ ...row });
    },
    "destination.all": () => ok([...destinations.values()]),
    "user.get": () => ok({ organizationId: "org-1", role: state.role }),
    "settings.isCloud": () => ok(state.cloud),
    "user.getBackups": () =>
      ok({ userId: "u1", apiKeys: [{ key: CANARY }], backups: webServerBackups }),
    "project.all": () =>
      ok([
        {
          projectId: PROJECT_ID,
          name: "app",
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: ENVIRONMENT_ID,
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
              ...Object.fromEntries(
                ENGINES.map((engine) => [
                  engine,
                  [...(engine === "postgres" ? pg.rows.keys() : others.keys())]
                    .filter((id) => database(engine, id) !== undefined)
                    .map((id) => ({
                      [`${engine}Id`]: id,
                      appName: database(engine, id)!.appName,
                      name: id,
                    })),
                ]),
              ),
            },
          ],
        },
      ]),
  };

  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        const intercept = pg.intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );
  const pg = fakeDatabase("postgres", wired);

  /** Every request that changes a backup or runs one, by procedure. */
  const writes = () =>
    pg.sent
      .filter((call) => /^backup\.(create|update|remove|manualBackup\w+)$/.test(call.procedure))
      .map((call) => call.procedure);

  /** A destination like the probe's, with its keys set to the canary. */
  const addDestination = (destinationId: string, change: Partial<DestinationRecord> = {}) => {
    destinations.set(destinationId, {
      ...DESTINATION,
      destinationId,
      name: `alchemy-test-${destinationId}`,
      accessKey: CANARY,
      secretAccessKey: CANARY,
      endpoint: "http://minio.invalid:9000",
      bucket: "alchemy-test-bucket",
      additionalFlags: [],
      organizationId: "org-1",
      ...change,
    });
  };

  /** A database of `engine`, local and managed by another stack unless `change` says otherwise. */
  const addDatabase = (engine: BackupEngine, id: string, change: Partial<DatabaseRecord> = {}) => {
    const record = {
      appName: `${id}-x1y2z3`,
      serverId: null,
      labelsSwarm: managedBy(id),
      ...(engine === "mongo" ? {} : { databaseName: "app" }),
      ...change,
    };
    if (engine === "postgres") {
      pg.rows.set(id, pgRow({ postgresId: id, databasePassword: CANARY, ...record }));
    } else {
      others.set(id, { engine, ...record });
    }
  };

  /**
   * Deploy the Swarm service of database `id` of `engine` where its row
   * says it runs, labelled with its id as Dokploy labels it. The service
   * is a Postgres one whatever the engine: a backup reads only its name and
   * its label.
   */
  const addService = (engine: BackupEngine, id: string) => {
    const { appName, serverId } = database(engine, id)!;
    pg.deploy(pgRow({ postgresId: id, appName, serverId, databasePassword: CANARY }));
  };

  /** A backup made in the dashboard, on database `id` of `engine`. */
  const addBackup = (backupId: string, engine: BackupEngine, id: string, change = {}) => {
    backups.set(backupId, {
      ...BACKUP,
      ...Object.fromEntries(RELATIONS.map((relation) => [`${relation}Id`, null])),
      backupId,
      appName: `backup-${backupId}`,
      schedule: "0 3 * * *",
      enabled: true,
      database: "app",
      prefix: "/",
      customName: null,
      destinationId: "dest1",
      keepLatestCount: null,
      databaseType: engine,
      [`${engine}Id`]: id,
      ...change,
    });
  };

  /** Forget everything, as a fresh instance. */
  const reset = () => {
    pg.reset();
    others.clear();
    backups.clear();
    destinations.clear();
    runs.clear();
    files.clear();
    jobs.clear();
    ranOn.length = 0;
    webServerBackups.length = 0;
    Object.assign(state, {
      version: "v0.31.4",
      ids: 0,
      runs: 0,
      role: "owner",
      runOutcome: "done",
      cloud: false,
      stopBeforeJob: false,
    });
  };

  return {
    ...pg,
    pg,
    others,
    backups,
    destinations,
    runs,
    files,
    jobs,
    ranOn,
    webServerBackups,
    backupState: state,
    writes,
    addDestination,
    addDatabase,
    addService,
    addBackup,
    reset,
  };
};

export type FakeBackup = ReturnType<typeof fakeBackup>;
