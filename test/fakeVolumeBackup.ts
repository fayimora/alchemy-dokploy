import { readFileSync } from "node:fs";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { composeRow, fakeCompose, lost, type Intercept } from "./fakeCompose.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { ok } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps volume backups of Compose services, their
// S3 destinations and the Compose rows they read in memory, and answers as
// Dokploy v0.31.4 does (`probes/fixtures/backups/volume/`,
// `routers/volume-backups.ts`, `services/volume-backups.ts`). Compose rows
// are those of `fakeCompose.ts`, so a `Compose` resource can run beside a
// `VolumeBackup`. `volumeBackups.one` nests the Compose with its env, its
// file and its webhook token, and the destination with its keys, as
// Dokploy does; each holds {@link CANARY}. Like Dokploy's process, the fake
// keeps a job for each enabled volume backup: a create registers one for an
// enabled row, an update cancels the row's job and registers it again while
// enabled, and a delete cancels nothing, so the job of a row deleted while
// enabled stays. A manual run tars and uploads on the Compose's server, as
// Dokploy does: it ends in `error` when that server cannot be reached, or
// cannot reach the destination (`blocked`), and answers an empty body
// either way.

export const CANARY = "alchemy-test-volume-canary-91f4";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../probes/fixtures/backups/${name}.json`, import.meta.url), "utf8"),
  ).sample;

const DESTINATION = fixture("destination/destination.one");
const RUN = fixture("volume/deployment.allByType.compose")[0];

/** A run row of a volume backup, as `deployment.allByType` lists it. */
export interface VolumeRunRecord {
  readonly deploymentId: string;
  status: "running" | "done" | "error";
}

/** A tar a run uploaded: which volume, from which server. */
export interface Upload {
  readonly volumeBackupId: string;
  readonly volumeName: string;
  /** The server the tar was taken and uploaded on, `null` for the Dokploy server. */
  readonly serverId: string | null;
  readonly destinationId: string;
}

/** A volume backup row as Dokploy stores it, without its relations. */
export type VolumeBackupRecord = Record<string, any> & {
  volumeBackupId: string;
  name: string;
  volumeName: string;
  prefix: string;
  serviceType: string;
  serviceName: string | null;
  turnOff: boolean;
  keepLatestCount: number | null;
  enabled: boolean | null;
  composeId: string | null;
  destinationId: string;
};

const SERVICE_IDS = [
  "applicationId",
  "postgresId",
  "mysqlId",
  "mariadbId",
  "mongoId",
  "redisId",
  "libsqlId",
  "composeId",
] as const;

const SERVICES = [
  "application",
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "redis",
  "libsql",
  "compose",
] as const;

const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const SERVICE_NAME = /^[a-zA-Z0-9._-]*$/;

/** The Compose app name of {@link addCompose}'s rows. */
export const appNameOf = (composeId: string) => `${composeId}-x1y2z3`;

/** A Compose file with a service `box` that mounts `data` (short syntax), `long` (long syntax) and the external `ext`, and a service `other` that mounts `spare`. */
export const FILE = [
  "services:",
  "  box:",
  "    image: busybox:1.37",
  "    environment:",
  `      TOKEN: ${CANARY}`,
  "    volumes:",
  "      - data:/data",
  "      - ext:/ext",
  "      - type: volume",
  "        source: long",
  "        target: /long",
  "  other:",
  "    image: busybox:1.37",
  "    volumes:",
  "      - spare:/spare",
  "volumes:",
  "  data: {}",
  "  long: {}",
  "  spare: {}",
  "  ext:",
  "    external: true",
  "",
].join("\n");

/** The marker another stack's Compose resource left on Compose `id`. */
export const managedBy = (id: string) =>
  workloadMarker({ stack: "other-stack", stage: "prod", logicalId: "App" }, "created", id);

export const fakeVolumeBackup = () => {
  const rows = new Map<string, VolumeBackupRecord>();
  const destinations = new Map<string, Record<string, any>>();
  /** Web-server backups of the calling user. */
  const webServerBackups: Array<Record<string, unknown>> = [];
  /** The ids of the volume backups Dokploy holds a job for. */
  const jobs = new Set<string>();
  /** The run rows of each volume backup, oldest first. */
  const runs = new Map<string, Array<VolumeRunRecord>>();
  const uploads: Array<Upload> = [];
  /**
   * The keys of the tars uploaded, in the bucket of the destination's bucket
   * field and in upload order, as the release in `state.version` builds
   * them: `<service folder>/<prefix>/` through v0.31.7, and
   * `<prefix>/<service folder>/` from v0.31.8 (`backupVolume` in
   * `utils/volume-backups/backup.ts`, v0.31.4 and v0.31.8). Never deleted:
   * nothing here sets retention.
   */
  const files: Array<string> = [];
  /**
   * The destinations a server cannot reach, as `<destinationId>@<serverId>`,
   * with `dokploy` for the Dokploy server.
   */
  const blocked = new Set<string>();
  const state = {
    ids: 0,
    role: "owner",
    cloud: false,
    /**
     * Whether the next update stops once it has saved the row and
     * cancelled the job, before it schedules the job again, and its answer
     * is lost.
     */
    stopBeforeJob: false,
    /** The release `settings.getDokployVersion` answers. */
    version: "v0.31.4",
  };

  /** The row, unless it or its Compose is gone; a gone Compose took it with it. */
  const live = (volumeBackupId: string) => {
    const row = rows.get(volumeBackupId);
    if (row === undefined) return undefined;
    if (row.composeId !== null && !compose.rows.has(row.composeId)) {
      rows.delete(volumeBackupId);
      return undefined;
    }
    return row;
  };

  const register = (row: VolumeBackupRecord) => {
    jobs.delete(row.volumeBackupId);
    if (row.enabled === true) jobs.add(row.volumeBackupId);
  };

  const nestedCompose = (composeId: string | null) => {
    const row = composeId === null ? undefined : compose.rows.get(composeId);
    return row === undefined ? null : { composeId, appName: row.appName, serverId: row.serverId };
  };

  /** The row as `volumeBackups.list` nests it: each service as its `appName` and server. */
  const listed = (row: VolumeBackupRecord) => ({
    ...row,
    ...Object.fromEntries(SERVICES.map((service) => [service, null])),
    compose: nestedCompose(row.composeId),
  });

  /** The row as `volumeBackups.one` answers it: the whole Compose and destination nested. */
  const detail = (row: VolumeBackupRecord) => {
    const nested = compose.rows.get(row.composeId ?? "");
    return {
      ...listed(row),
      compose:
        nested === undefined ? null : { ...nested, env: `SECRET=${CANARY}`, refreshToken: CANARY },
      destination: destinations.get(row.destinationId) ?? null,
    };
  };

  const missing = (procedure: string) => refusal(procedure, 404, "Volume backup not found");

  const invalidInput = (procedure: string, body: Record<string, any>) =>
    ["name", "prefix", "cronExpression", "destinationId"].some(
      (field) => typeof body[field] !== "string",
    ) ||
    typeof body.volumeName !== "string" ||
    !VOLUME_NAME.test(body.volumeName) ||
    (body.serviceName != null && !SERVICE_NAME.test(body.serviceName))
      ? refusal(procedure, 400, "Input validation failed")
      : undefined;

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "volumeBackups.create": (body) => {
      const refused = invalidInput("volumeBackups.create", body);
      if (refused !== undefined) return refused;
      const targets = SERVICE_IDS.filter((field) => body[field]);
      if (targets.length !== 1) {
        return refusal(
          "volumeBackups.create",
          400,
          "A volume backup must target exactly one service",
        );
      }
      const owner = compose.rows.get(body.composeId);
      if (owner === undefined) return refusal("volumeBackups.create", 404, "Service not found");
      if (!body.volumeName.startsWith(`${owner.appName}_`)) {
        return fixtureReply("backups/volume/volumeBackups.create.foreign-volume");
      }
      if (!destinations.has(body.destinationId)) {
        return refusal("volumeBackups.create", 404, "Destination not found");
      }
      const volumeBackupId = `vb${++state.ids}`;
      const row: VolumeBackupRecord = {
        ...Object.fromEntries(SERVICE_IDS.map((field) => [field, null])),
        serviceType: "application",
        serviceName: null,
        turnOff: false,
        keepLatestCount: null,
        enabled: true,
        ...body,
        volumeBackupId,
        appName: `volumeBackup-hack-solid-state-${volumeBackupId}`,
        createdAt: "2026-12-01T06:08:48.831Z",
      };
      rows.set(volumeBackupId, row);
      register(row);
      return ok({ ...row });
    },
    "volumeBackups.one": (_body, url) => {
      const row = live(url.searchParams.get("volumeBackupId") ?? "");
      return row === undefined ? missing("volumeBackups.one") : ok(detail(row));
    },
    "volumeBackups.update": (body) => {
      const row = live(body.volumeBackupId);
      if (row === undefined) return missing("volumeBackups.update");
      const refused = invalidInput("volumeBackups.update", body);
      if (refused !== undefined) return refused;
      if (SERVICE_IDS.some((field) => body[field] !== undefined && body[field] !== row[field])) {
        return refusal(
          "volumeBackups.update",
          400,
          "A volume backup cannot be moved to another service",
        );
      }
      const { volumeBackupId: _, ...fields } = body;
      // Dokploy saves the row, then cancels the job and schedules it again.
      Object.assign(row, fields);
      if (state.stopBeforeJob) {
        state.stopBeforeJob = false;
        jobs.delete(row.volumeBackupId);
        return lost;
      }
      register(row);
      return ok({ ...row });
    },
    "volumeBackups.delete": (body) => {
      const row = live(body.volumeBackupId);
      if (row === undefined) return missing("volumeBackups.delete");
      // Dokploy deletes the row and cancels no job.
      rows.delete(body.volumeBackupId);
      return fixtureReply("backups/volume/volumeBackups.delete.enabled");
    },
    "volumeBackups.runManually": (body) => {
      const row = live(body.volumeBackupId);
      if (row === undefined) return missing("volumeBackups.runManually");
      const serverId = compose.rows.get(row.composeId ?? "")?.serverId ?? null;
      if (!destinations.has(row.destinationId)) return ok(false);
      const reached =
        (serverId === null || compose.servers.get(serverId)?.up === true) &&
        !blocked.has(`${row.destinationId}@${serverId ?? "dokploy"}`);
      const list = runs.get(row.volumeBackupId) ?? [];
      const deploymentId = `run-${row.volumeBackupId}-${list.length + 1}`;
      list.push({ deploymentId, status: reached ? "done" : "error" });
      runs.set(row.volumeBackupId, list);
      if (reached) {
        uploads.push({
          volumeBackupId: row.volumeBackupId,
          volumeName: row.volumeName,
          serverId,
          destinationId: row.destinationId,
        });
        const service = `${compose.rows.get(row.composeId ?? "")?.appName}_${row.serviceName}`;
        const trimmed = String(row.prefix ?? "")
          .trim()
          .replace(/^\/+|\/+$/g, "");
        const prefix = trimmed === "" ? "" : `${trimmed}/`;
        const folder =
          Number(state.version.split(".")[2]) >= 8
            ? `${prefix}${service}/`
            : `${service}/${prefix}`;
        files.push(`${folder}${row.volumeName}-${list.length}.tar`);
      }
      return fixtureReply("backups/volume/volumeBackups.runManually.compose");
    },
    "deployment.allByType": (_body, url) => {
      const volumeBackupId = url.searchParams.get("id") ?? "";
      if (url.searchParams.get("type") !== "volumeBackup" || live(volumeBackupId) === undefined) {
        return missing("deployment.allByType");
      }
      return ok(
        (runs.get(volumeBackupId) ?? [])
          .map((run) => ({ ...RUN, ...run, volumeBackupId }))
          .reverse(),
      );
    },
    "volumeBackups.list": (_body, url) => {
      const id = url.searchParams.get("id") ?? "";
      if (url.searchParams.get("volumeBackupType") !== "compose" || !compose.rows.has(id)) {
        return refusal("volumeBackups.list", 404, "Service not found");
      }
      return ok(
        [...rows.keys()]
          .map(live)
          .filter((row) => row !== undefined && row.composeId === id)
          .map((row) => listed(row!)),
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
    "settings.getDokployVersion": () => ok(state.version),
    "user.getBackups": () =>
      ok({ userId: "u1", apiKeys: [{ key: CANARY }], backups: webServerBackups }),
  };

  const wired = Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        const intercept = compose.intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );
  const compose = fakeCompose(wired);

  /** Every request that changes a volume backup, by procedure. */
  const writes = () =>
    compose.sent
      .filter((call) => /^volumeBackups\.(create|update|delete|runManually)$/.test(call.procedure))
      .map((call) => call.procedure);

  /** A destination like the probe's, with its keys set to the canary. */
  const addDestination = (destinationId: string, change: Record<string, unknown> = {}) => {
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

  /**
   * Run the Compose's file as its deploy would, each container labelled
   * with the marker the row's description holds, as the provider's
   * rendered file labels them.
   */
  const rollOut = (composeId: string) => {
    const row = compose.rows.get(composeId)!;
    compose.up(row, "Deploy");
    for (const container of compose.project(row)) {
      if (row.description !== null) container.labels[MARKER_LABEL] = row.description;
    }
  };

  /** A deployed Compose with {@link FILE}, local and managed by another stack unless `change` says otherwise. */
  const addCompose = (composeId: string, change: Record<string, unknown> = {}) => {
    compose.rows.set(
      composeId,
      composeRow({
        composeId,
        appName: appNameOf(composeId),
        description: managedBy(composeId),
        composeFile: FILE,
        ...change,
      }),
    );
    rollOut(composeId);
  };

  /** A volume backup made in the dashboard, on volume `data` of Compose `composeId`. */
  const addVolumeBackup = (
    volumeBackupId: string,
    composeId: string,
    change: Partial<VolumeBackupRecord> = {},
  ) => {
    const row: VolumeBackupRecord = {
      ...Object.fromEntries(SERVICE_IDS.map((field) => [field, null])),
      volumeBackupId,
      appName: `volumeBackup-${volumeBackupId}`,
      name: "nightly",
      volumeName: `${appNameOf(composeId)}_data`,
      prefix: "/",
      serviceType: "compose",
      serviceName: "box",
      turnOff: false,
      cronExpression: "0 3 * * *",
      keepLatestCount: null,
      enabled: true,
      composeId,
      destinationId: "dest1",
      ...change,
    };
    rows.set(volumeBackupId, row);
    register(row);
  };

  /** Forget everything, as a fresh instance. */
  const reset = () => {
    compose.reset();
    rows.clear();
    destinations.clear();
    jobs.clear();
    runs.clear();
    uploads.length = 0;
    files.length = 0;
    blocked.clear();
    webServerBackups.length = 0;
    Object.assign(state, {
      ids: 0,
      role: "owner",
      cloud: false,
      stopBeforeJob: false,
      version: "v0.31.4",
    });
  };

  return {
    ...compose,
    compose,
    volumeBackups: rows,
    destinations,
    webServerBackups,
    jobs,
    runs,
    uploads,
    files,
    blocked,
    volumeBackupState: state,
    writes,
    addDestination,
    addCompose,
    rollOut,
    addVolumeBackup,
    reset,
  };
};

export type FakeVolumeBackup = ReturnType<typeof fakeVolumeBackup>;
