import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { credentials } from "@distilled.cloud/dokploy/Credentials";
import * as DokployDockerImage from "@distilled.cloud/dokploy/docker_image";
import * as DokployPostgres from "@distilled.cloud/dokploy/postgres";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import { zipFiles } from "alchemy/Util/zip";
import { Effect, Exit, Fiber, Layer, Logger, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { OWNER_LABEL } from "../src/api/docker.ts";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { PROJECT_LABEL } from "../src/internal/ComposeDeploy.ts";
import { MARKER_LABEL, serviceMarker, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { composeRow } from "./fakeCompose.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { pgRow } from "./fakePostgres.ts";
import { DATABASES, scheduleRow } from "./fakeSchedule.ts";
import { blankRow } from "./fakeService.ts";
import { REMOTE_VOLUME_WITNESS, REMOTE_WITNESS_LABEL, TestTargetRefused } from "./guard.ts";
import {
  cleanLedgerAndDestinationsFor,
  cleanLedgerFor,
  cleanLedgersIn,
  createLedger,
  DRAIN_TIMEOUT,
  type LedgerApplication,
  type LedgerBundle,
  type LedgerCompose,
  type LedgerDatabase,
  type LedgerImage,
  NO_REMOTE,
  noteBackupCreate,
  recordApplicationCreate,
  recordBackups,
  recordScheduleCreate,
  recordCertificateCreate,
  recordCreate,
  recordRemove,
  recordRollout,
  recordComposeCreate,
  recordUpload,
  recordVolumeBackupAttempt,
  recordVolumeBackupCreate,
  removeTestDatabase,
  sendCertificateRemove,
  withheldRemove,
  removedDatabase,
  remoteFor,
  settleFixture,
  VOLUME_RUN_LABEL,
  removeApplication,
} from "./live/ledger.ts";
import { recording, tracked } from "./live/serviceFixtures.ts";
import {
  planSweep,
  planSweepAfterLedgers,
  removeSweptProjects,
  sweepWorkloads,
} from "./live/sweep.ts";
import { selfSigned } from "./live/tls.ts";
import { ok, recordingDokploy } from "./recordingDokploy.ts";

// The fixture ledgers of the live tests and the cleanup that removes what
// they list, against a fake Dokploy that holds applications, projects, the
// deploy queue, Swarm services and Docker images.

const target = { origin: "https://dokploy.test", organizationId: "org-1", marker: "m-1" };
const owner = { stack: "service-test", stage: "test", logicalId: "Api" };
const MARKER = serviceMarker(owner, "app1");
const APP_NAME = "alchemy-test-api-k2m9xq";
const BUNDLE = "b".repeat(64);

const listed: LedgerApplication = {
  applicationId: "app1",
  appName: APP_NAME,
  projectId: "p1",
  environmentId: "e1",
  marker: MARKER,
};

const DB_NAME = "alchemy-test-db-w1theu";
const DB_MARKER = workloadMarker({ ...owner, logicalId: "Db" }, "created", "pg1");

/** The full id of `pg1`'s own Swarm service. */
const DB_SERVICE = "pgsvc1a2b3c4d5e6f7g8h9i0j";

/** `pg1`, with its own service recorded using its volume before a remove was sent. */
const database: LedgerDatabase = {
  engine: "postgres",
  databaseId: "pg1",
  appName: DB_NAME,
  environmentId: "e1",
  volume: `${DB_NAME}-data`,
  volumeUser: DB_SERVICE,
};

interface Image {
  readonly Repository: string;
  readonly Tag: string;
  readonly ID: string;
  readonly bundle?: string;
}

/** A Swarm service named `name` that another workload owns. */
const foreignService = (name: string): Reply => {
  const reply = fixtureReply("service/docker.getConfig.docker-by-name");
  const body = structuredClone(reply.body) as any;
  body.Spec.Name = name;
  return { ...reply, body };
};

/** A Swarm service named `name` that the workload `owner` owns. */
const ownedService = (name: string, owner: string): Reply => {
  const reply = foreignService(name);
  const body = reply.body as any;
  body.Spec.TaskTemplate.ContainerSpec.Labels = { [OWNER]: owner };
  return reply;
};
const OWNER = "dokploy.application.id";

/** `pg1`'s own Swarm service, {@link DB_SERVICE}, mounting its data volume. */
const databaseService = (): Reply => {
  const reply = ownedService(DB_NAME, "pg1");
  const body = reply.body as any;
  body.ID = DB_SERVICE;
  body.Spec.TaskTemplate.ContainerSpec.Mounts = [
    { Type: "volume", Source: `${DB_NAME}-data`, Target: "/var/lib/postgresql/data" },
  ];
  return reply;
};

/** Give `fake` `pg1`'s own service, which its remove takes down, as Dokploy's does. */
const withDatabaseService = (fake: ReturnType<typeof fakeInstance>) => {
  fake.state.services.set(DB_NAME, databaseService());
  const remove = fake.state.remove;
  fake.state.remove = (postgresId) => {
    fake.state.services.delete(DB_NAME);
    return remove(postgresId);
  };
};

/** Run `effect` under a test clock that moves two seconds per turn of the event loop. */
const advancing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    while (fiber.pollUnsafe() === undefined) {
      yield* TestClock.adjust("2 seconds");
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    }
    return yield* Effect.flatten(Fiber.join(fiber));
  }).pipe(Effect.provide(TestClock.layer()));

/** The remote test server, as its guard checked it. */
const SERVER = "srv-1";

const remote = Effect.succeed({ serverId: SERVER, nodeId: "node-1" });

/** The images every Docker of the fake starts with. */
const startingImages = (): Array<Image> => [
  { Repository: APP_NAME, Tag: "latest", ID: "sha256:aaa", bundle: BUNDLE },
  // Another repository's tag of the same image.
  { Repository: "registry.invalid/copy", Tag: "keep", ID: "sha256:aaa", bundle: BUNDLE },
  { Repository: "<none>", Tag: "<none>", ID: "sha256:bbb", bundle: BUNDLE },
  { Repository: "<none>", Tag: "<none>", ID: "sha256:ccc", bundle: "c".repeat(64) },
  { Repository: "dokploy/dokploy", Tag: "latest", ID: "sha256:ddd" },
];

/** A line of `docker ps -a`, with the labels `docker inspect` shows. */
interface ListedContainer {
  readonly containerId: string;
  readonly name: string;
  readonly state: string;
  readonly labels?: Readonly<Record<string, string>>;
}

/** A Docker volume, as `docker volume ls` lists it and `docker volume inspect` labels it. */
interface Volume {
  readonly Name: string;
  readonly Labels?: Readonly<Record<string, string>>;
}

const PANEL_CONTAINER = {
  containerId: "d0d0d0d0d0d0",
  name: "dokploy.1.abcdefghijklmnopqrstuvwxy",
  state: "running",
};
const TRAEFIK = { containerId: "e0e0e0e0e0e0", name: "dokploy-traefik", state: "running" };

const COMPOSE_NAME = "alchemy-test-stack-k7q2xz";

/** The volume the remote test server keeps, so that a listing that answered shows one. */
const WITNESS: Volume = {
  Name: REMOTE_VOLUME_WITNESS,
  Labels: { [REMOTE_WITNESS_LABEL]: "true" },
};

/** A certificate row as `certificates.all` lists it, with no chain to read. */
const certificate = (
  certificateId: string,
  name: string,
  serverId: string | null,
  certificateData = "",
) => ({
  certificateId,
  name,
  certificatePath: certificateId,
  serverId,
  certificateData,
});

/** The names two volume backup creates sent, each with its own token. */
const ATTEMPT = "alchemy-create-attempt/v1/0c6f0c8e-5b1d-4d7e-9a43-2f1b7d3e8a10";
const OTHER_ATTEMPT = "alchemy-create-attempt/v1/7e2a9b14-c3d5-4f60-8b71-9d0e1f2a3b4c";

/** A volume backup of the Compose `composeId`'s volume `data`, enabled. */
const volumeBackupRow = (volumeBackupId: string, composeId: string) => ({
  volumeBackupId,
  name: "alchemy:marker",
  volumeName: `${COMPOSE_NAME}_data`,
  prefix: "prefix-1",
  serviceType: "compose",
  appName: `volumeBackup-${volumeBackupId}`,
  serviceName: "web",
  turnOff: false,
  cronExpression: "0 3 * * *",
  keepLatestCount: null,
  enabled: true as boolean | null,
  applicationId: null,
  postgresId: null,
  mysqlId: null,
  mariadbId: null,
  mongoId: null,
  redisId: null,
  libsqlId: null,
  composeId,
  destinationId: "dest-1",
});

/** A destination row of id `destinationId`. */
const destinationRow = (destinationId: string) => ({
  ...(fixtureReply("backups/destination/destination.one").body as Record<string, unknown>),
  destinationId,
});

const fakeInstance = () => {
  const state = {
    rows: new Map<string, Record<string, unknown>>([
      [
        "app1",
        blankRow({
          applicationId: "app1",
          name: "api",
          appName: APP_NAME,
          environmentId: "e1",
          labelsSwarm: { [MARKER_LABEL]: MARKER },
        }),
      ],
    ]),
    projectName: "alchemy-test-service-1",
    databases: new Map<string, Record<string, unknown>>([
      [
        "pg1",
        pgRow({
          postgresId: "pg1",
          appName: DB_NAME,
          environmentId: "e1",
          labelsSwarm: { [MARKER_LABEL]: DB_MARKER },
          applicationStatus: "done",
          environment: {
            environmentId: "e1",
            projectId: "p1",
            project: { projectId: "p1", organizationId: "org-1" },
          },
        }),
      ],
    ]),
    volumes: [{ Name: `${DB_NAME}-data` }, { Name: "dokploy-postgres" }] as Array<Volume>,
    queue: (): Reply | Effect.Effect<Reply> => ok([]),
    remove: (postgresId: string): Reply => {
      const row = state.databases.get(postgresId)!;
      state.databases.delete(postgresId);
      return ok(row);
    },
    services: new Map<string, Reply>(),
    /** The service listing of each remote server, by server id. */
    serverServices: new Map<string, ReadonlyArray<{ ID: string; Name: string }>>(),
    /** The `serverId` of each Docker read, `null` for the Dokploy host. */
    readServers: [] as Array<string | null>,
    images: startingImages(),
    /** Each server's volumes and images, by server id; the fields above are the Dokploy host's. */
    serverVolumes: new Map<string, Array<Volume>>(),
    serverImages: new Map<string, Array<Image>>(),
    /** `docker ps -a` of each Docker, `null` for the Dokploy host. */
    containers: new Map<string | null, Array<ListedContainer>>([
      [null, [PANEL_CONTAINER]],
      [SERVER, [TRAEFIK]],
    ]),
    /** The Swarm node each server's `cluster.getNodes` lists. */
    nodes: new Map<string, string>([[SERVER, "node-1"]]),
    composes: new Map<string, Record<string, unknown>>(),
    /** libSQL rows of the test project, as `project.one` lists them. */
    libsql: [] as Array<Record<string, unknown>>,
    /** Network rows by the server `network.all` lists them for, `null` for the Dokploy host. */
    networks: new Map<string | null, Array<Record<string, unknown>>>(),
    certificates: [] as Array<ReturnType<typeof certificate>>,
    /** The certificate folders in each server's Traefik directory, by server id. */
    certificateFolders: new Map<string, Set<string>>(),
    /** Whether `settings.readDirectories` fails, as when SSH does. */
    directoriesFail: false,
    /** The panel's own host, which Traefik routes. */
    panelHost: null as string | null,
    /** The deployment rows of each Compose, by id. */
    composeDeployments: new Map<string, Array<Record<string, unknown>>>(),
    /** Called on each read of the project list or of Docker, before it answers. */
    onRead: (_procedure: string) => {},
    /** The volume backups of each database, by its id. */
    volumeBackups: new Map<string, Array<string>>(),
    /** Run once Docker removed a volume, before Dokploy answers; its reply replaces the answer. */
    afterVolumeRemove: undefined as ((volume: string) => Reply | undefined) | undefined,
    /** Whether Docker fails the label filter, so Dokploy lists no container of any project. */
    filterFails: false,
    /** Whether a server's volume listing shows the witness volume, as one that answered does. */
    witness: true,
    /** Schedule rows of applications and databases, by id, and the ids Dokploy's process holds a job for. */
    schedules: new Map<string, Record<string, any>>(),
    jobs: new Set<string>(),
    /** Whether `schedule.delete` answers `true` and keeps the row. */
    scheduleDeleteKeeps: false,
    /** Volume backup rows, by id, as `volumeBackups.one` reads them; each Compose lists its own. */
    volumeBackupRows: new Map<string, ReturnType<typeof volumeBackupRow>>(),
    /** Whether `volumeBackups.update` answers without saving the row. */
    disableIgnored: false,
    /** Whether `volumeBackups.delete` answers without deleting the row. */
    deleteIgnored: false,
    /** Destination rows, by id. */
    destinations: new Map<string, Record<string, unknown>>(),
    /** How `destination.remove` answers: deleting, answering without deleting, or failing. */
    destinationRemove: "deletes" as "deletes" | "ignored" | "fails",
    /** The image each `docker image inspect` was asked for, in order. */
    inspected: [] as Array<string>,
    /** How many image removes from now fail before Docker acts on them. */
    refusedImageRemoves: 0,
    /** How many image removes from now Docker acts on and whose answer is then lost. */
    lostImageRemoves: 0,
    /** The rows a Compose's delete would take with it, by kind and the Compose's id. */
    composeDependents: {
      schedules: new Map<string, Array<string>>(),
      volumeBackups: new Map<string, Array<string>>(),
      patches: new Map<string, Array<string>>(),
      domains: new Map<string, Array<string>>(),
    },
  };
  const volumesOf = (serverId: string | null | undefined) =>
    serverId === null || serverId === undefined
      ? state.volumes
      : (state.serverVolumes.get(serverId) ?? []);
  /** The volumes Docker has where `serverId` says: a server keeps its witness volume. */
  const listedVolumes = (serverId: string | null) => [
    ...(serverId !== null && state.witness ? [WITNESS] : []),
    ...volumesOf(serverId),
  ];
  const imagesOf = (serverId: string | null | undefined) =>
    serverId === null || serverId === undefined
      ? state.images
      : (state.serverImages.get(serverId) ?? []);
  const setImages = (serverId: string | null | undefined, images: Array<Image>) => {
    if (serverId === null || serverId === undefined) state.images = images;
    else state.serverImages.set(serverId, images);
  };
  const listOf = <A extends { serverId?: unknown }>(rows: Iterable<A>, idField: string) =>
    [...rows].map((row: any) => ({
      [idField]: row[idField],
      appName: row.appName,
      serverId: row.serverId ?? null,
    }));
  const http = recordingDokploy({
    "application.one": (_body, url) => {
      const row = state.rows.get(url.searchParams.get("applicationId") ?? "");
      return row === undefined
        ? refusal("application.one", 404, "Service not found")
        : ok({ ...structuredClone(row), domains: [] });
    },
    "application.delete": (body) => {
      state.rows.delete(body.applicationId);
      // The rows cascade; their jobs and log folders stay, as in Dokploy.
      for (const [scheduleId, row] of state.schedules) {
        if (row.applicationId === body.applicationId) state.schedules.delete(scheduleId);
      }
      return ok({ applicationId: body.applicationId, name: "api" });
    },
    "project.all": () => {
      state.onRead("project.all");
      return ok([
        {
          projectId: "p1",
          name: state.projectName,
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: "e1",
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
            },
          ],
        },
      ]);
    },
    "postgres.one": (_body, url) => {
      const row = state.databases.get(url.searchParams.get("postgresId") ?? "");
      return row === undefined
        ? refusal("postgres.one", 404, "Postgres not found")
        : ok(structuredClone(row));
    },
    "postgres.remove": (body) => state.remove(body.postgresId),
    // A database's volume backups, or a Compose's, by the id the listing names.
    "volumeBackups.list": (_body, url) => {
      const id = url.searchParams.get("id") ?? "";
      return ok([
        ...[
          ...(state.volumeBackups.get(id) ?? []),
          ...(state.composeDependents.volumeBackups.get(id) ?? []),
        ].map((volumeBackupId) => ({ volumeBackupId })),
        ...[...state.volumeBackupRows.values()]
          .filter((row) => row.composeId === id)
          .map(({ volumeBackupId, name, composeId }) => ({ volumeBackupId, name, composeId })),
      ]);
    },
    "volumeBackups.one": (_body, url) => {
      const row = state.volumeBackupRows.get(url.searchParams.get("volumeBackupId") ?? "");
      return row === undefined
        ? refusal("volumeBackups.one", 404, "Volume backup not found")
        : ok(structuredClone(row));
    },
    "volumeBackups.update": (body) => {
      const row = state.volumeBackupRows.get(body.volumeBackupId);
      if (row === undefined) return refusal("volumeBackups.update", 404, "Volume backup not found");
      if (!state.disableIgnored) row.enabled = body.enabled;
      return ok(structuredClone(row));
    },
    "volumeBackups.delete": (body) => {
      for (const [id, list] of state.volumeBackups) {
        state.volumeBackups.set(
          id,
          list.filter((item) => item !== body.volumeBackupId),
        );
      }
      if (!state.deleteIgnored) state.volumeBackupRows.delete(body.volumeBackupId);
      return ok({});
    },
    "destination.one": (_body, url) => {
      const row = state.destinations.get(url.searchParams.get("destinationId") ?? "");
      return row === undefined
        ? refusal("destination.one", 404, "Destination not found")
        : ok(structuredClone(row));
    },
    "destination.remove": (body) => {
      if (state.destinationRemove === "fails") {
        return {
          status: 500,
          body: { message: "connect ECONNRESET", code: "INTERNAL_SERVER_ERROR" },
        };
      }
      const row = state.destinations.get(body.destinationId);
      if (row === undefined) return refusal("destination.remove", 404, "Destination not found");
      if (state.destinationRemove === "deletes") state.destinations.delete(body.destinationId);
      return ok(row);
    },
    "backup.remove": (body) => {
      for (const row of state.databases.values()) {
        row.backups = (row.backups as Array<{ backupId: string }>).filter(
          (item) => item.backupId !== body.backupId,
        );
      }
      return ok({ backupId: body.backupId });
    },
    "dockerVolume.getVolumes": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      state.onRead("dockerVolume.getVolumes");
      // The remote test server keeps its witness volume. Dokploy passes on
      // `docker volume ls --format '{{json .}}'`, whose labels are text.
      return ok(
        listedVolumes(serverId).map((volume) => ({
          Name: volume.Name,
          Labels: Object.entries(volume.Labels ?? {})
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
        })),
      );
    },
    "dockerVolume.getVolumeConfig": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      const volume = listedVolumes(serverId).find(
        (item) => item.Name === url.searchParams.get("volumeName"),
      );
      return volume === undefined
        ? { status: 500, body: { message: "no such volume", code: "INTERNAL_SERVER_ERROR" } }
        : ok({ Name: volume.Name, Labels: volume.Labels ?? null });
    },
    "dockerVolume.removeVolume": (body) => {
      const left = volumesOf(body.serverId).filter((volume) => volume.Name !== body.volumeName);
      if (body.serverId === undefined) state.volumes = left;
      else state.serverVolumes.set(body.serverId, left);
      return state.afterVolumeRemove?.(body.volumeName) ?? ok(null);
    },
    "cluster.getNodes": (_body, url) => {
      state.onRead("cluster.getNodes");
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      const node = serverId === null ? "host-node" : state.nodes.get(serverId);
      return node === undefined
        ? { status: 500, body: { message: "connect ECONNREFUSED", code: "INTERNAL_SERVER_ERROR" } }
        : ok([
            {
              ID: node,
              Spec: { Role: "manager", Availability: "active" },
              Status: { State: "ready" },
            },
          ]);
    },
    "docker.getContainersByAppNameMatch": (_body, url) => {
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      const appName = url.searchParams.get("appName") ?? "";
      const listed = state.containers.get(serverId) ?? [];
      // Dokploy lists a Compose project by its label
      // (`docker ps -a --filter label=com.docker.compose.project=<appName>`).
      return ok(
        (url.searchParams.get("appType") === "docker-compose"
          ? listed.filter((line) => !state.filterFails && line.labels?.[PROJECT_LABEL] === appName)
          : listed.filter((line) => new RegExp(appName).test(line.name))
        ).map(({ containerId, name, state }) => ({ containerId, name, state })),
      );
    },
    "compose.one": (_body, url) => {
      const row = state.composes.get(url.searchParams.get("composeId") ?? "");
      return row === undefined
        ? refusal("compose.one", 404, "Service not found")
        : ok({
            ...structuredClone(row),
            environment: {
              environmentId: row.environmentId,
              projectId: "p1",
              project: { projectId: "p1", organizationId: "org-1" },
            },
            backups: (row.backups as Array<string>).map((backupId) => ({ backupId })),
            domains: (state.composeDependents.domains.get(String(row.composeId)) ?? []).map(
              (domainId) => ({ domainId }),
            ),
          });
    },
    "schedule.list": (_body, url) => {
      const id = url.searchParams.get("id") ?? "";
      if (url.searchParams.get("scheduleType") === "application") {
        return state.rows.has(id)
          ? ok([...state.schedules.values()].filter((row) => row.applicationId === id))
          : refusal("schedule.list", 404, "Service not found");
      }
      if (url.searchParams.get("scheduleType") === "postgres") {
        return ok([...state.schedules.values()].filter((row) => row.postgresId === id));
      }
      return ok(
        (state.composeDependents.schedules.get(id) ?? []).map((scheduleId) => ({ scheduleId })),
      );
    },
    "schedule.one": (_body, url) => {
      const row = state.schedules.get(url.searchParams.get("scheduleId") ?? "");
      if (row === undefined) return refusal("schedule.one", 404, "Schedule not found");
      const application = state.rows.get(row.applicationId);
      return ok({
        ...row,
        application:
          application === undefined
            ? null
            : { applicationId: row.applicationId, serverId: application.serverId ?? null },
        compose: null,
        ...Object.fromEntries(DATABASES.map((kind) => [kind, null])),
      });
    },
    "schedule.delete": (body) => {
      if (!state.schedules.has(body.scheduleId)) {
        return refusal("schedule.delete", 404, "Schedule not found");
      }
      if (!state.scheduleDeleteKeeps) state.schedules.delete(body.scheduleId);
      state.jobs.delete(body.scheduleId);
      return ok(true);
    },
    "patch.byEntityId": (_body, url) =>
      ok(
        (state.composeDependents.patches.get(url.searchParams.get("id") ?? "") ?? []).map(
          (patchId) => ({ patchId }),
        ),
      ),
    "domain.byComposeId": (_body, url) => {
      const composeId = url.searchParams.get("composeId") ?? "";
      return ok(
        (state.composeDependents.domains.get(composeId) ?? []).map((domainId) => ({
          domainId,
          composeId,
          serviceName: "web",
          host: `${domainId}.invalid`,
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
          uniqueConfigKey: 1,
          enabled: true,
        })),
      );
    },
    "compose.delete": (body) => {
      const row = state.composes.get(body.composeId);
      state.composes.delete(body.composeId);
      return row === undefined ? refusal("compose.delete", 404, "Service not found") : ok(row);
    },
    "project.one": () =>
      ok({
        projectId: "p1",
        name: state.projectName,
        environments: [
          {
            environmentId: "e1",
            name: "production",
            applications: listOf(state.rows.values(), "applicationId"),
            compose: listOf(state.composes.values(), "composeId"),
            postgres: listOf(state.databases.values(), "postgresId"),
            libsql: state.libsql,
            mariadb: [],
            mongo: [],
            mysql: [],
            redis: [],
          },
        ],
      }),
    "network.all": (_body, url) => ok(state.networks.get(url.searchParams.get("serverId")) ?? []),
    "network.remove": (body) => {
      for (const [key, rows] of state.networks) {
        state.networks.set(
          key,
          rows.filter((row) => row.networkId !== body.networkId),
        );
      }
      return ok({ networkId: body.networkId });
    },
    "certificates.all": () => ok(state.certificates),
    "certificates.one": (_body, url) => {
      const row = state.certificates.find(
        (item) => item.certificateId === url.searchParams.get("certificateId"),
      );
      return row === undefined
        ? refusal("certificates.one", 404, "Certificate not found")
        : ok({ ...row });
    },
    "certificates.remove": (body) => {
      const row = state.certificates.find((item) => item.certificateId === body.certificateId);
      if (row === undefined) return refusal("certificates.remove", 404, "Certificate not found");
      if (row.serverId !== null)
        state.certificateFolders.get(row.serverId)?.delete(row.certificatePath);
      state.certificates = state.certificates.filter((item) => item !== row);
      return ok(true);
    },
    "settings.readDirectories": (_body, url) => {
      const serverId = url.searchParams.get("serverId") ?? "";
      if (state.directoriesFail) {
        return {
          status: 500,
          body: { message: "SSH connection error", code: "INTERNAL_SERVER_ERROR" },
        };
      }
      const folders = [...(state.certificateFolders.get(serverId) ?? [])].map((name) => ({
        id: `/etc/dokploy/traefik/dynamic/certificates/${name}`,
        name,
        type: "directory",
        children: [],
      }));
      return ok([
        { id: "/etc/dokploy/traefik/traefik.yml", name: "traefik.yml", type: "file" },
        {
          id: "/etc/dokploy/traefik/dynamic",
          name: "dynamic",
          type: "directory",
          children: [
            {
              id: "/etc/dokploy/traefik/dynamic/certificates",
              name: "certificates",
              type: "directory",
              children: folders,
            },
          ],
        },
      ]);
    },
    "settings.getWebServerSettings": () => ok({ id: "instance-1", host: state.panelHost }),
    "server.all": () => ok([]),
    "project.remove": (body) =>
      ok({ projectId: body.projectId, name: state.projectName, description: null }),
    "deployment.allByCompose": (_body, url) =>
      ok(state.composeDeployments.get(url.searchParams.get("composeId") ?? "") ?? []),
    "deployment.queueList": () => state.queue(),
    "docker.getConfig": (_body, url) => {
      state.onRead("docker.getConfig");
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      const asked = url.searchParams.get("containerId") ?? "";
      const container = (state.containers.get(serverId) ?? []).find(
        (line) => asked !== "" && line.containerId.startsWith(asked),
      );
      if (container !== undefined) {
        return ok({
          Id: container.containerId.padEnd(64, "0"),
          Created: "2026-11-30T09:00:00.000Z",
          State: { Status: container.state, ExitCode: 0 },
          RestartCount: 0,
          Mounts: [],
          Config: { Labels: container.labels ?? {} },
        });
      }
      return state.services.get(asked) ?? ok({});
    },
    "docker.getServiceContainersByAppName": (_body, url) => {
      state.readServers.push(url.searchParams.get("serverId"));
      return ok([]);
    },
    "swarm.getNodeApps": (_body, url) => {
      state.onRead("swarm.getNodeApps");
      const serverId = url.searchParams.get("serverId");
      state.readServers.push(serverId);
      return ok(
        serverId === null
          ? [{ ID: "dokploy00000", Name: "dokploy" }]
          : (state.serverServices.get(serverId) ?? []),
      );
    },
    "dockerImage.getImages": (_body, url) => {
      state.onRead("dockerImage.getImages");
      return ok(
        // `docker images` shows a full id short: 12 hex digits, no `sha256:`.
        imagesOf(url.searchParams.get("serverId")).map(({ Repository, Tag, ID }) => ({
          Repository,
          Tag,
          ID: /^sha256:[0-9a-f]{64}$/.test(ID) ? ID.slice(7, 19) : ID,
        })),
      );
    },
    // `docker image inspect` by tag, full id or an id's first digits, which
    // Docker resolves only when they name one image; Dokploy fails the read
    // for an image Docker does not have or cannot tell from another.
    "dockerImage.getImageConfig": (_body, url) => {
      state.onRead("dockerImage.getImageConfig");
      const ref = url.searchParams.get("imageRef") ?? "";
      state.inspected.push(ref);
      const listed = imagesOf(url.searchParams.get("serverId"));
      const candidates = listed.filter(
        (item) =>
          item.ID === ref ||
          `${item.Repository}:${item.Tag}` === ref ||
          (/^[0-9a-f]{12,}$/.test(ref) && item.ID.startsWith(`sha256:${ref}`)),
      );
      const image =
        new Set(candidates.map((item) => item.ID)).size === 1 ? candidates[0] : undefined;
      if (image === undefined) {
        return { status: 500, body: { message: "No such image", code: "INTERNAL_SERVER_ERROR" } };
      }
      return ok({
        Id: image.ID,
        RepoTags: listed
          .filter((item) => item.ID === image.ID && item.Repository !== "<none>")
          .map((item) => `${item.Repository}:${item.Tag}`),
        Config: {
          Labels:
            image.bundle === undefined ? null : { "run.alchemy.service.bundle": image.bundle },
        },
      });
    },
    // `docker rmi` of the tag when both its repository and tag are given,
    // else of the id, which fails for an image Docker does not have and for
    // first digits that name more than one image.
    "dockerImage.removeImage": (body) => {
      const failed = (message: string) => ({
        status: 500,
        body: { message, code: "INTERNAL_SERVER_ERROR" },
      });
      if (state.refusedImageRemoves > 0) {
        state.refusedImageRemoves -= 1;
        return failed("remove failed");
      }
      const tagged = Boolean(
        body.repository && body.tag && body.repository !== "<none>" && body.tag !== "<none>",
      );
      const before = imagesOf(body.serverId);
      const matches = [...new Set(before.map((item) => item.ID))].filter(
        (id) =>
          id === body.id || (/^[0-9a-f]{12,}$/.test(body.id) && id.startsWith(`sha256:${body.id}`)),
      );
      if (!tagged && matches.length !== 1) return failed("absent or ambiguous image id");
      const named = (item: Image) =>
        tagged
          ? item.Repository === body.repository && item.Tag === body.tag
          : item.ID === matches[0];
      if (!before.some(named)) return failed("No such image");
      setImages(
        body.serverId,
        before.filter((item) => !named(item)),
      );
      if (state.lostImageRemoves > 0) {
        state.lostImageRemoves -= 1;
        return failed("connection reset");
      }
      return ok(null);
    },
  });
  return { ...http, state };
};

/**
 * A ledger written as the create of the Compose `c1` answered, in `dir`:
 * `COMPOSE_NAME` in `e1` on `SERVER`, run by `node-1`, unless `changes`
 * says otherwise.
 */
const recordCreated = (dir: string, changes: Partial<LedgerCompose> = {}) => {
  const ledger = createLedger(dir, `create-${randomUUID().slice(0, 8)}`, target);
  ledger.add({
    composes: [
      {
        composeId: "c1",
        appName: COMPOSE_NAME,
        environmentId: "e1",
        serverId: SERVER,
        nodeId: "node-1",
        ...changes,
      },
    ],
  });
  return ledger;
};

/**
 * Let a forked cleanup run until `started`, then move the test clock
 * `seconds` on, one second at a time, letting it run after each.
 */
const advanceUntil = (started: () => boolean, seconds: number) =>
  Effect.gen(function* () {
    const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    while (!started()) yield* settle;
    for (let elapsed = 0; elapsed <= seconds; elapsed++) {
      yield* TestClock.adjust("1 second");
      yield* settle;
    }
  });

/**
 * The images two verified rollouts of `app1` ran where `serverId` says:
 * an earlier one, `sha256:bbb`, untagged once the later one, `sha256:aaa`,
 * took `<APP_NAME>:latest`.
 */
const rolloutImages = (serverId: string | null = null): Array<LedgerImage> =>
  ["sha256:bbb", "sha256:aaa"].map((id) => ({
    applicationId: "app1",
    serverId,
    ...(serverId === null ? {} : { nodeId: "node-1" }),
    bundle: BUNDLE,
    id,
    tag: `${APP_NAME}:latest`,
  }));

/**
 * A ledger in a fresh folder that lists `app1`, by default `pg1`, one
 * upload of `BUNDLE`, and the images of its verified rollouts.
 */
const ledgerOf = (
  name = "service-1",
  ledgerTarget = target,
  databases: ReadonlyArray<LedgerDatabase> = [database],
  application: LedgerApplication = listed,
) => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-"));
  const ledger = createLedger(dir, name, ledgerTarget);
  ledger.add({
    applications: [application],
    databases,
    bundles: [
      {
        bundle: BUNDLE,
        serverId: application.serverId ?? null,
        ...(application.serverId ? { nodeId: "node-1" } : {}),
      },
    ],
    images: rolloutImages(application.serverId ?? null),
  });
  return { dir, ...ledger };
};

/** Each image as `<repository>:<id>`. */
const names = (images: ReadonlyArray<Image>) =>
  images.map((image) => `${image.Repository}:${image.ID}`);

/** An upload archive whose Dockerfile sets the bundle label `bundle`. */
const upload = (bundle: string) =>
  zipFiles([
    {
      path: "Dockerfile",
      content: `FROM scratch\nLABEL run.alchemy.service.bundle="${bundle}"\n`,
    },
  ]);

const run = <A, E>(fake: ReturnType<typeof fakeInstance>, effect: Effect.Effect<A, E, any>) =>
  effect.pipe(Effect.provide(fake.layer)) as Effect.Effect<A, E>;

describe("a fixture ledger", () => {
  it("is written whole, mode 0600, and only when it changes", () => {
    const { dir, path, add } = ledgerOf();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      target,
      applications: [listed],
      databases: [database],
      composes: [],
      composeDomains: [],
      certificates: [],
      bundles: [{ bundle: BUNDLE, serverId: null }],
      images: rolloutImages(),
    });
    // A change replaces the file rather than rewriting it in place.
    const before = statSync(path).ino;
    add({ bundles: [{ bundle: "d".repeat(64), serverId: null }] });
    expect(statSync(path).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["service-1.json"]);
    // Nothing new: no write at all.
    writeFileSync(path, "untouched");
    add({
      applications: [listed],
      databases: [database],
      bundles: [{ bundle: BUNDLE, serverId: null }],
    });
    expect(readFileSync(path, "utf8")).toBe("untouched");
  });
});

describe("the cleanup of a fixture ledger", () => {
  it.live("removes the application, its own tags and its untagged images, then the file", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { path, dir } = ledgerOf();
      expect(yield* run(fake, cleanLedgerFor(path, target))).toBe(2);
      expect(fake.state.rows.size).toBe(0);
      // The database goes with its recorded volume, and no other volume.
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(fake.state.images.map((image) => `${image.Repository}:${image.ID}`)).toEqual([
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the ledger when the image list is empty, as on a Docker error", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.images = [];
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "ImageListEmpty" });
      expect(readFileSync(path, "utf8")).toContain(BUNDLE);
    }),
  );

  it.live("refuses an application no longer the fixture's, deleting and waiting on nothing", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<(fake: ReturnType<typeof fakeInstance>) => void> = [
        (fake) => void (fake.state.projectName = "production"),
        (fake) => void (fake.state.rows.get("app1")!.environmentId = "e2"),
        (fake) => void (fake.state.rows.get("app1")!.labelsSwarm = null),
        (fake) => void fake.state.services.set(APP_NAME, foreignService(APP_NAME)),
      ];
      for (const change of cases) {
        const fake = fakeInstance();
        change(fake);
        const { path } = ledgerOf("service-1", target, []);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, applicationId: "app1" });
        expect(error.message).toContain(path);
        expect(fake.count("deployment.queueList")).toBe(0);
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("dockerImage.removeImage")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("app1");
      }
    }),
  );

  it.live("leaves a volume no record shows its own service using, and keeps the ledger", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.databases.clear();
      const { volumeUser: _, ...unrecorded } = database;
      const { path } = ledgerOf("service-1", target, [unrecorded]);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({
        _tag: "LedgerCleanupFailed",
        path,
        cause: "VolumeOwnerUnrecorded",
      });
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("records the database's own service using its volume before it sends the remove", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      const { volumeUser: _, ...unrecorded } = database;
      const { path, dir } = ledgerOf("service-1", target, [unrecorded]);
      const remove = fake.state.remove;
      let recorded: unknown;
      fake.state.remove = (id) => {
        recorded = JSON.parse(readFileSync(path, "utf8")).databases[0].volumeUser;
        return remove(id);
      };
      yield* run(fake, cleanLedgerFor(path, target));
      expect(recorded).toBe(DB_SERVICE);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("removes the volume of a database already gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.databases.clear();
      const { path, dir } = ledgerOf();
      yield* run(fake, cleanLedgerFor(path, target));
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(fake.count("postgres.remove")).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the volume and the ledger when a delete answered but left the row", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // Dokploy answers the row after any step of its remove fails.
      fake.state.remove = (postgresId) => ok(structuredClone(fake.state.databases.get(postgresId)));
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "DatabaseLeft" });
      expect(fake.count("postgres.remove")).toBe(1);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("keeps the ledger when the volume list is empty, as on a Docker error", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.volumes = [];
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path, cause: "VolumeListEmpty" });
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("refuses a database no longer the fixture's, deleting nothing of it", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        (row: Record<string, any>, fake: ReturnType<typeof fakeInstance>) => void
      > = [
        (_row, fake) => void (fake.state.projectName = "production"),
        (row) => void (row.environmentId = "e2"),
        (row) => void (row.appName = "alchemy-test-db-other"),
        (row) => void (row.labelsSwarm = { [MARKER_LABEL]: MARKER }),
      ];
      for (const change of cases) {
        const fake = fakeInstance();
        // The application goes, so only the database is refused.
        change(fake.state.databases.get("pg1")!, fake);
        const { path } = ledgerOf();
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        if (fake.state.projectName === "production") {
          expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path });
          expect(error.message).toContain("database pg1");
        } else {
          expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, databaseId: "pg1" });
        }
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(fake.count("dockerImage.removeImage")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("pg1");
      }
    }),
  );

  it.live("removes the database when its application cannot go, and keeps the ledger", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.get("app1")!.environmentId = "e2";
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      // Images go only once every application has gone.
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );

  it.live("refuses a ledger of another target", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { path } = ledgerOf("service-1", { ...target, marker: "m-2" });
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", cause: "AnotherTarget" });
      expect(fake.count("application.delete")).toBe(0);
    }),
  );

  it.live("cleans every other ledger past an unreadable one, and names it", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path } = ledgerOf("b-good");
      const broken = join(dir, "a-broken.json");
      writeFileSync(broken, '{"target": {"origin"');
      createLedger(dir, "c-elsewhere", { ...target, origin: "https://other.invalid" });
      const error = yield* Effect.flip(run(fake, cleanLedgersIn(dir, target)));
      expect(error._tag).toBe("LedgersNotCleaned");
      expect(error.message).toContain(broken);
      expect(error.message).not.toContain(path);
      expect(readdirSync(dir).toSorted()).toEqual(["a-broken.json", "c-elsewhere.json"]);
      expect(fake.state.rows.size).toBe(0);
    }),
  );
});

describe("the cleanup of a fixture ledger's rows on a server", () => {
  const onServer = (fake: ReturnType<typeof fakeInstance>) => {
    fake.state.rows.get("app1")!.serverId = SERVER;
    fake.state.databases.get("pg1")!.serverId = SERVER;
    // Another service on the server shows that its listing was read.
    fake.state.serverServices.set(SERVER, [{ ID: "mdkuso4hooxv", Name: "alchemy-test-other" }]);
    fake.state.services.set("mdkuso4hooxv", foreignService("alchemy-test-other"));
  };
  const ledgerOn = (serverId: string | undefined) =>
    ledgerOf(
      "service-1",
      target,
      [{ ...database, ...(serverId && { serverId, nodeId: "node-1" }) }],
      {
        ...listed,
        ...(serverId && { serverId }),
      },
    );

  it.live("waits, reading only, for the service of a row already gone to be shown gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      fake.state.rows.delete("app1");
      // The listing names the service under an id that no longer inspects
      // as it, as when it goes between the two reads.
      const other = { ID: "mdkuso4hooxv", Name: "alchemy-test-other" };
      fake.state.serverServices.set(SERVER, [other, { ID: "stale0000001", Name: APP_NAME }]);
      let listings = 0;
      fake.state.onRead = (procedure) => {
        if (procedure === "swarm.getNodeApps" && ++listings === 2) {
          fake.state.serverServices.set(SERVER, [other]);
        }
      };
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "service-1", target);
      ledger.add({ applications: [{ ...listed, serverId: SERVER }] });
      yield* run(fake, cleanLedgerFor(ledger.path, target, remote));
      expect(fake.count("application.delete")).toBe(0);
      expect(listings).toBeGreaterThan(2);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("reads and removes a row on the remote test server there", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path, dir } = ledgerOn(SERVER);
      fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
      fake.state.serverImages.set(SERVER, startingImages());
      expect(yield* run(fake, cleanLedgerFor(path, target, remote))).toBe(2);
      expect(fake.state.rows.size).toBe(0);
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.readServers.length).toBeGreaterThan(0);
      expect(new Set(fake.state.readServers)).toEqual(new Set([SERVER]));
      expect(fake.bodies("dockerVolume.removeVolume")).toEqual([
        { volumeName: `${DB_NAME}-data`, serverId: SERVER },
      ]);
      // The application built on the server, so its images go there and the
      // Dokploy host's images of the same names stay.
      expect(names(fake.state.serverImages.get(SERVER)!)).toEqual([
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      expect(names(fake.state.images)).toEqual(names(startingImages()));
      expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.effect(
    "names the ledger, and why nothing follows, when the server lists no witness volume",
    () =>
      Effect.gen(function* () {
        // The server cannot be reached, or lacks the witness: a listing of
        // its other volumes cannot tell the two apart. A volume of the
        // witness's name without its label does not count either.
        for (const others of [
          [],
          [{ Name: REMOTE_VOLUME_WITNESS }],
          [
            {
              Name: REMOTE_VOLUME_WITNESS,
              Labels: { [REMOTE_WITNESS_LABEL]: "false", other: "1" },
            },
          ],
        ]) {
          const fake = fakeInstance();
          onServer(fake);
          fake.state.witness = false;
          const listed: Array<Volume> = [{ Name: `${DB_NAME}-data` }, ...others];
          fake.state.serverVolumes.set(SERVER, listed);
          const { path } = ledgerOn(SERVER);
          const fiber = yield* Effect.forkChild(
            Effect.flip(run(fake, cleanLedgerFor(path, target, remote))),
          );
          yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
          const error = yield* Fiber.join(fiber);
          expect(error._tag).toBe("LedgerCleanupFailed");
          expect(error.message).toContain(path);
          expect(error.message).toContain(`without the volume ${REMOTE_VOLUME_WITNESS}`);
          expect(error.message).toContain("infra/remote-witness.sh");
          expect(error.message).toContain("cannot reach the server over SSH");
          // Read again before it gives up.
          expect(fake.count("dockerVolume.getVolumes")).toBe(6);
          expect(fake.count("dockerVolume.removeVolume")).toBe(0);
          expect(fake.state.serverVolumes.get(SERVER)).toEqual(listed);
          expect(readFileSync(path, "utf8")).toContain("pg1");
        }
      }),
  );

  it.effect("names the node when it changes during a volume listing without the witness", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      fake.state.witness = false;
      fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }]);
      // The first five listings lack the witness; another node answers the sixth.
      let lists = 0;
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerVolume.getVolumes" && ++lists === 6) {
          fake.state.nodes.set(SERVER, "node-2");
        }
      };
      const { path } = ledgerOn(SERVER);
      const fiber = yield* Effect.forkChild(
        Effect.flip(run(fake, cleanLedgerFor(path, target, remote))),
      );
      yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toBe("LedgerCleanupFailed");
      expect(error.message).toContain("Swarm node node-1");
      expect(error.message).not.toContain(REMOTE_VOLUME_WITNESS);
      expect(fake.count("dockerVolume.getVolumes")).toBe(6);
      // Each listing, the failed ones too, was followed by its closing node read.
      const order = fake.sent.map((call) => call.procedure);
      order.forEach((procedure, index) => {
        if (procedure !== "dockerVolume.getVolumes") return;
        expect(order[index + 1]).toBe("cluster.getNodes");
      });
      expect(fake.count("dockerVolume.getVolumeConfig")).toBe(0);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("refuses a database whose service name another workload holds, sending no remove", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path } = ledgerOn(SERVER);
      fake.state.services.set(DB_NAME, foreignService(DB_NAME));
      fake.state.serverImages.set(SERVER, startingImages());
      // Dokploy's remove takes down the service of its name, whoever owns it.
      const remove = fake.state.remove;
      fake.state.remove = (id) => {
        fake.state.services.delete(DB_NAME);
        return remove(id);
      };
      fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, databaseId: "pg1" });
      expect(error.message).toContain("another workload owns");
      expect(fake.bodies("postgres.remove")).toHaveLength(0);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(fake.state.services.has(DB_NAME)).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("never removes the witness volume, even one carrying the run's label", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.serverVolumes.set(SERVER, []);
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "compose-1", target);
      ledger.add({
        composes: [
          {
            composeId: "c1",
            appName: COMPOSE_NAME,
            environmentId: "e1",
            serverId: SERVER,
            nodeId: "node-1",
            volumes: [REMOTE_VOLUME_WITNESS],
            run: "true",
          },
        ],
      });
      // Labelled as if this run had made it.
      (WITNESS.Labels as Record<string, string>)[VOLUME_RUN_LABEL] = "true";
      const exit = yield* Effect.exit(run(fake, cleanLedgerFor(ledger.path, target, remote)));
      delete (WITNESS.Labels as Record<string, string>)[VOLUME_RUN_LABEL];
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(readdirSync(dir)).toEqual(["compose-1.json"]);
    }),
  );

  it.live("refuses a database whose own service is not the one recorded, sending no remove", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path } = ledgerOn(SERVER);
      const remade = databaseService();
      (remade.body as any).ID = "pgsvcremade00000000000000";
      fake.state.services.set(DB_NAME, remade);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, databaseId: "pg1" });
      expect(error.message).toContain(`not the recorded ${DB_SERVICE}`);
      expect(fake.count("postgres.remove")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("pg1");
    }),
  );

  it.live("removes nothing of a database while its server runs another node than recorded", () =>
    Effect.gen(function* () {
      for (const [entry, reason] of [
        [{ ...database, serverId: SERVER, nodeId: "node-1" }, "not the node node-1"],
        [{ ...database, serverId: SERVER }, "recorded with no Swarm node"],
      ] as const) {
        const fake = fakeInstance();
        onServer(fake);
        const { path } = ledgerOf("service-1", target, [entry], listed);
        // A newer remote record names a replacement node under the same registration.
        fake.state.nodes.set(SERVER, "new-manager");
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        const replaced = Effect.succeed({ serverId: SERVER, nodeId: "new-manager" });
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, replaced)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path });
        expect(error.message).toContain("test row pg1 is on server srv-1");
        expect(error.message).toContain(reason);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.bodies("dockerVolume.removeVolume")).toEqual([]);
        expect(fake.state.serverVolumes.get(SERVER)).toEqual([
          { Name: `${DB_NAME}-data` },
          WITNESS,
        ]);
        expect(readFileSync(path, "utf8")).toContain("pg1");
      }
    }),
  );

  it.live("reads an empty volume list on the server again, between reads of its node", () =>
    advancing(
      Effect.gen(function* () {
        const fake = fakeInstance();
        onServer(fake);
        fake.state.databases.clear();
        const { path, dir } = ledgerOn(SERVER);
        fake.state.serverImages.set(SERVER, startingImages());
        // The first two lists answer empty, as Dokploy answers an SSH failure,
        // so the server's volumes, the witness too, are only those set here.
        let empties = 2;
        fake.state.witness = false;
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        const listed = fake.state.serverVolumes;
        const get = listed.get.bind(listed);
        listed.get = (serverId) => (empties-- > 0 ? [] : get(serverId));
        yield* run(fake, cleanLedgerFor(path, target, remote));
        expect(get(SERVER)).toEqual([WITNESS]);
        // Three lists before the remove, one after, then those of the images.
        const procedures = fake.sent.map((call) => call.procedure);
        // The image listing's own node and witness reads come right before it.
        const volumeReads = procedures.slice(0, procedures.indexOf("dockerImage.getImages") - 2);
        expect(
          volumeReads.filter((procedure) => procedure === "dockerVolume.getVolumes"),
        ).toHaveLength(4);
        const reads = volumeReads.filter((procedure) => /getVolumes|getNodes/.test(procedure));
        expect(reads.slice(-3)).toEqual([
          "cluster.getNodes",
          "dockerVolume.getVolumes",
          "cluster.getNodes",
        ]);
        expect(readdirSync(dir)).toEqual([]);
      }),
    ),
  );

  it.live("refuses a row on another server, or with no remote server checked, by name", () =>
    Effect.gen(function* () {
      const cases = [
        { lookup: Effect.succeed({ serverId: "srv-2", nodeId: "node-2" }), reason: "srv-2" },
        { lookup: undefined, reason: "No remote test server was checked" },
      ];
      for (const { lookup, reason } of cases) {
        const fake = fakeInstance();
        onServer(fake);
        const { path } = ledgerOn(SERVER);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, lookup)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path });
        expect(error.message).toContain("test row app1 is on server srv-1");
        expect(error.message).toContain("test row pg1 is on server srv-1");
        if (lookup === undefined) expect(error.message).toContain(reason);
        expect(fake.state.readServers).toEqual([]);
        expect(fake.count("deployment.queueList")).toBe(0);
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(readFileSync(path, "utf8")).toContain("app1");
      }
    }),
  );

  /** A ledger in a fresh folder holding `app1` on {@link SERVER} as its create answered. */
  const recordedAtCreate = (nodeId: string) =>
    Effect.promise(async () => {
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "remote-app-1", target);
      await recordApplicationCreate(
        ledger,
        new Map([["e1", "p1"]]),
        new Map([[SERVER, nodeId]]),
        Response.json({
          applicationId: "app1",
          appName: APP_NAME,
          environmentId: "e1",
          serverId: SERVER,
        }),
      );
      return { dir, ...ledger };
    });

  it.live("records an application as its create answers, with its server's node", () =>
    Effect.gen(function* () {
      const { path } = yield* recordedAtCreate("node-1");
      expect(JSON.parse(readFileSync(path, "utf8")).applications).toEqual([
        {
          applicationId: "app1",
          appName: APP_NAME,
          projectId: "p1",
          environmentId: "e1",
          marker: "",
          markedOnDeploy: true,
          serverId: SERVER,
          nodeId: "node-1",
        },
      ]);
      // An environment or server the recorder does not know is still recorded.
      const open = createLedger(mkdtempSync(join(tmpdir(), "ledger-")), "unknown", target);
      const answer = {
        applicationId: "app2",
        appName: APP_NAME,
        environmentId: "e9",
        serverId: null,
      };
      yield* Effect.promise(() =>
        recordApplicationCreate(open, new Map(), new Map(), Response.json(answer)),
      );
      expect(JSON.parse(readFileSync(open.path, "utf8")).applications).toMatchObject([
        { applicationId: "app2", projectId: "", serverId: null },
      ]);
    }),
  );

  it.live("reads and removes a row recorded with a node only while that node runs the server", () =>
    Effect.gen(function* () {
      for (const [label, removed] of [
        [undefined, true],
        [workloadMarker(owner, "created", "app1"), true],
        [workloadMarker(owner, "adopted", "app1"), false],
        [workloadMarker(owner, "created", "app9"), false],
      ] as const) {
        const fake = fakeInstance();
        onServer(fake);
        fake.state.rows.get("app1")!.labelsSwarm =
          label === undefined ? null : { [MARKER_LABEL]: label };
        const { path } = yield* recordedAtCreate("node-1");
        const result = yield* Effect.result(run(fake, cleanLedgerFor(path, target, remote)));
        if (removed) {
          expect(result._tag).toBe("Success");
          expect(fake.state.rows.size).toBe(0);
        } else {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "LedgerCleanupRefused" },
          });
          expect(String(result._tag === "Failure" && result.failure.message)).toContain(
            "carries a marker other than the created marker of its own id",
          );
          expect(fake.count("application.delete")).toBe(0);
          expect(readFileSync(path, "utf8")).toContain("app1");
        }
      }
      // The server's address now reaches another machine.
      const fake = fakeInstance();
      onServer(fake);
      const { path } = yield* recordedAtCreate("node-old");
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error.message).toContain("now runs the Swarm node node-1, not the node node-old");
      expect(fake.state.readServers).toEqual([]);
      expect(fake.count("application.delete")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("app1");
      // The sweep reads and removes nothing of it either.
      const sweep = yield* Effect.flip(
        run(fake, planSweep([{ projectId: "p1" }], remote, { dir: dirname(path), target })),
      );
      expect(sweep).toMatchObject({ _tag: "RowOnOtherServer", row: "app1", serverId: SERVER });
      expect(fake.count("application.delete")).toBe(0);
    }),
  );

  it.live("refuses a row whose server is not the one recorded", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const { path } = ledgerOn(undefined);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error.message).toContain("is no longer on the server it was recorded on");
      expect(fake.state.readServers).toEqual([]);
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.count("postgres.remove")).toBe(0);
    }),
  );
});

describe("the drain of an application", () => {
  it.effect("ends at its wall-clock bound while the queue does not answer", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.queue = () => Effect.never;
      const fiber = yield* Effect.forkChild(Effect.exit(run(fake, removeApplication(listed))));
      while (fake.count("deployment.queueList") === 0) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      yield* TestClock.adjust(DRAIN_TIMEOUT);
      const exit = yield* Fiber.join(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(fake.count("application.delete")).toBe(0);
    }),
  );

  it.live("deletes only the service the recorded service id names", () =>
    Effect.gen(function* () {
      const owned = ownedService(APP_NAME, "app1");
      const actual = (owned.body as { ID: string }).ID;
      const placement = { _tag: "Server", serverId: SERVER, nodeId: "node-1" } as const;
      for (const [serviceId, deletes] of [
        ["prior-service", 0],
        [actual, 1],
      ] as const) {
        const fake = fakeInstance();
        fake.state.rows.get("app1")!.serverId = SERVER;
        fake.state.services.set(APP_NAME, owned);
        const result = yield* Effect.result(
          run(fake, removeApplication({ ...listed, serverId: SERVER, serviceId }, placement)).pipe(
            Effect.timeout("200 millis"),
          ),
        );
        if (deletes === 0) {
          expect(result).toMatchObject({ failure: { _tag: "ServiceUnverified" } });
        }
        expect(fake.count("application.delete")).toBe(deletes);
      }
    }),
  );

  it.live("fails at once on a Swarm service another workload owns", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.services.set(APP_NAME, foreignService(APP_NAME));
      const error = yield* Effect.flip(
        run(fake, removeApplication(listed)).pipe(Effect.timeout("1 second")),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipUnclear" });
      expect(fake.count("application.delete")).toBe(0);
    }),
  );
});

describe("the writers of a fixture ledger", () => {
  it.live(
    "record where each live row runs, so the cleanup finds it there once the rows are gone",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.rows.get("app1")!.serverId = SERVER;
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const ledger = createLedger(dir, "service-1", target);
        yield* run(
          fake,
          recordUpload(ledger, "app1", yield* upload(BUNDLE), new Map([[SERVER, "node-1"]])),
        );
        // Two verified rollouts on the server; the second took the tag.
        const placement = { _tag: "Server", serverId: SERVER, nodeId: "node-1" } as const;
        for (const imageId of ["sha256:bbb", "sha256:aaa"]) {
          yield* recordRollout(ledger, placement, {
            applicationId: "app1",
            appName: APP_NAME,
            proof: { bundleHash: BUNDLE, imageId },
          });
        }
        yield* Effect.promise(() =>
          recordCreate(
            ledger,
            "postgres",
            Response.json({
              postgresId: "pg1",
              appName: DB_NAME,
              environmentId: "e1",
              serverId: SERVER,
            }),
            new Map([[SERVER, "node-1"]]),
          ),
        );
        expect(JSON.parse(readFileSync(ledger.path, "utf8"))).toMatchObject({
          applications: [
            { applicationId: "app1", serverId: SERVER, buildServerId: null, nodeId: "node-1" },
          ],
          databases: [{ databaseId: "pg1", serverId: SERVER, nodeId: "node-1" }],
          bundles: [{ bundle: BUNDLE, serverId: SERVER, nodeId: "node-1" }],
          images: rolloutImages(SERVER),
        });
        // Before the destroy's remove is sent, its own service is recorded
        // using its volume.
        fake.state.services.set(DB_NAME, databaseService());
        yield* run(fake, recordRemove(ledger, "pg1", remote));
        expect(JSON.parse(readFileSync(ledger.path, "utf8")).databases).toEqual([
          expect.objectContaining({ databaseId: "pg1", volumeUser: DB_SERVICE }),
        ]);
        // Both rows are gone, as a destroy or the sweep leaves them, and each
        // Docker holds a volume and images of the same names.
        fake.state.services.delete(DB_NAME);
        fake.state.rows.clear();
        fake.state.databases.clear();
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        fake.state.serverImages.set(SERVER, startingImages());
        yield* run(fake, cleanLedgerFor(ledger.path, target, remote));
        expect(fake.state.serverVolumes.get(SERVER)).toEqual([WITNESS]);
        expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
        expect(names(fake.state.serverImages.get(SERVER)!)).toEqual([
          "registry.invalid/copy:sha256:aaa",
          "<none>:sha256:ccc",
          "dokploy/dokploy:sha256:ddd",
        ]);
        expect(names(fake.state.images)).toEqual(names(startingImages()));
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it("read the database a remove request names, as a string or as bytes", () => {
    const body = JSON.stringify({ mysqlId: "my1" });
    expect(removedDatabase("mysql.remove", { body })).toEqual({
      engine: "mysql",
      databaseId: "my1",
    });
    expect(removedDatabase("mysql.remove", { body: new TextEncoder().encode(body) })).toEqual({
      engine: "mysql",
      databaseId: "my1",
    });
    expect(removedDatabase("postgres.remove", { body })).toBeUndefined();
    expect(removedDatabase("mysql.stop", { body })).toBeUndefined();
  });

  it.live("record the Dokploy host only from an explicit null", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "service-1", target);
      const create = (row: Record<string, unknown>) =>
        Effect.promise(() =>
          recordCreate(ledger, "postgres", Response.json(row)).then(
            () => "recorded",
            () => "refused",
          ),
        );
      const local = { postgresId: "pg1", appName: DB_NAME, environmentId: "e1", serverId: null };
      expect(yield* create(local)).toBe("recorded");
      expect(yield* create({ ...local, postgresId: "pg2", serverId: undefined })).toBe("refused");
      expect(yield* create({ ...local, postgresId: "pg3", serverId: "" })).toBe("refused");
      const file = JSON.parse(readFileSync(ledger.path, "utf8"));
      expect(file.databases).toEqual([
        expect.objectContaining({ databaseId: "pg1", serverId: null }),
      ]);
    }),
  );
});

describe("the images of a fixture ledger", () => {
  it.live("keeps the ledger until every server its images were recorded on is clean", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { path, dir, add } = ledgerOf("service-1", target, []);
      add({ images: rolloutImages(SERVER) });
      // The server's image list answers empty, as Dokploy answers an SSH failure.
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", cause: "ImageListEmpty" });
      expect(readdirSync(dir)).toEqual(["service-1.json"]);
      // The Dokploy host was cleaned all the same.
      expect(names(fake.state.images)).toEqual([
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      fake.state.serverImages.set(SERVER, startingImages());
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(names(fake.state.serverImages.get(SERVER)!)).toEqual([
        "registry.invalid/copy:sha256:aaa",
        "<none>:sha256:ccc",
        "dokploy/dokploy:sha256:ddd",
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  /** A ledger of the two rollout images on the server, with `change` over each record. */
  const serverRollouts = (change: Partial<LedgerImage> = {}, images = startingImages()) => {
    const fake = fakeInstance();
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const { path, add } = createLedger(dir, "service-1", target);
    add({ images: rolloutImages(SERVER).map((entry) => ({ ...entry, ...change })) });
    fake.state.serverImages.set(SERVER, images);
    return { fake, path, dir };
  };

  /** Run `effect`, collecting each warning it logs. */
  const warnings = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const logger = Logger.make((options) => {
        if (options.logLevel === "Warn") logged.push(String(options.message));
      });
      const exit = yield* Effect.exit(effect.pipe(Effect.provide(Logger.layer([logger]))));
      return { exit, logged };
    });

  it.live(
    "removes only the tags and ids verified rollouts recorded, and says why it left one",
    () =>
      Effect.gen(function* () {
        // Neither id came from a verified rollout: a tag that is not latest,
        // and an untagged image that carries the bundle label, as a separate
        // build of the same input or an image built FROM it would.
        const other = [
          { Repository: APP_NAME, Tag: "retain", ID: "sha256:other-build" },
          { Repository: "<none>", Tag: "<none>", ID: "sha256:other-derived", bundle: BUNDLE },
        ];
        const { fake, path, dir } = serverRollouts({}, [...startingImages(), ...other]);
        const { exit, logged } = yield* warnings(run(fake, cleanLedgerFor(path, target, remote)));
        expect(exit).toMatchObject({ _tag: "Success", value: 2 });
        expect(names(fake.state.serverImages.get(SERVER)!)).toEqual([
          "registry.invalid/copy:sha256:aaa",
          "<none>:sha256:ccc",
          "dokploy/dokploy:sha256:ddd",
          `${APP_NAME}:sha256:other-build`,
          "<none>:sha256:other-derived",
        ]);
        expect(fake.bodies("dockerImage.removeImage")).toEqual([
          { repository: APP_NAME, tag: "latest", id: "sha256:aaa", serverId: SERVER },
          { repository: "<none>", tag: "<none>", id: "sha256:bbb", serverId: SERVER },
        ]);
        // The image another repository still tags stays, and the log says why.
        expect(logged).toEqual([
          `Left the image sha256:aaa on server ${SERVER}: registry.invalid/copy:keep still names it, which the ledger did not record, so another build or workload may need it.`,
        ]);
        // The tag is inspected by name, the untagged image by its recorded id.
        expect(fake.state.inspected).toEqual([`${APP_NAME}:latest`, "sha256:bbb", "sha256:aaa"]);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.live("leaves a recorded tag that now names an image no rollout recorded", () =>
    Effect.gen(function* () {
      // A later build took the tag, and no verified rollout recorded it.
      const { fake, path } = serverRollouts({}, [
        { Repository: APP_NAME, Tag: "latest", ID: "sha256:eee" },
        { Repository: "<none>", Tag: "<none>", ID: "sha256:aaa", bundle: BUNDLE },
      ]);
      const { exit, logged } = yield* warnings(run(fake, cleanLedgerFor(path, target, remote)));
      expect(exit).toMatchObject({ _tag: "Success", value: 1 });
      expect(names(fake.state.serverImages.get(SERVER)!)).toEqual([`${APP_NAME}:sha256:eee`]);
      expect(logged).toEqual([
        `Left the image ${APP_NAME}:latest on server ${SERVER}: it now names image sha256:eee, which no verified rollout recorded.`,
      ]);
    }),
  );

  /** A full image id, as a verified rollout records it, and another with the same first 12 digits. */
  const RECORDED = `sha256:123456789abc${"0".repeat(52)}`;
  const LOOKALIKE = `sha256:123456789abc${"1".repeat(52)}`;
  const TRAEFIK_IMAGE = { Repository: "traefik", Tag: "latest", ID: `sha256:${"e".repeat(64)}` };

  /** A ledger of one rollout of `RECORDED` on the server, which holds `images`. */
  const recordedRollout = (images: Array<Image>) => {
    const fake = fakeInstance();
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const { path, add } = createLedger(dir, "service-1", target);
    add({
      images: [
        {
          applicationId: "app1",
          serverId: SERVER,
          nodeId: "node-1",
          bundle: BUNDLE,
          id: RECORDED,
          tag: `${APP_NAME}:latest`,
        },
      ],
    });
    fake.state.serverImages.set(SERVER, images);
    return { fake, path, dir };
  };

  for (const refusals of [0, 30]) {
    it.effect(
      `settles a lost dangling remove with a surviving short-id collision after ${refusals} refusals`,
      () =>
        Effect.gen(function* () {
          const survivor = { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE };
          const { fake, path, dir } = recordedRollout([
            { Repository: "<none>", Tag: "<none>", ID: RECORDED },
            survivor,
            TRAEFIK_IMAGE,
          ]);
          fake.state.refusedImageRemoves = refusals;
          fake.state.lostImageRemoves = 1;
          const { exit, logged } = yield* warnings(
            advancing(run(fake, cleanLedgerFor(path, target, remote))),
          );
          expect(fake.count("dockerImage.removeImage")).toBe(refusals + 1);
          expect(fake.state.serverImages.get(SERVER)).toEqual([survivor, TRAEFIK_IMAGE]);
          expect(exit).toMatchObject({ _tag: "Success", value: 1 });
          expect(logged).toEqual([]);
          expect(readdirSync(dir)).toEqual([]);
        }),
    );
  }

  it.effect("uses the id when a repository has no usable tag, rejecting ambiguous ids", () =>
    Effect.gen(function* () {
      const own = { Repository: "<none>", Tag: "<none>", ID: RECORDED };
      const other = { ...own, ID: LOOKALIKE };
      const fake = fakeInstance();
      const short = RECORDED.slice(7, 19);
      const remove = (id: string) =>
        run(
          fake,
          DokployDockerImage.removeDockerImage({
            repository: APP_NAME,
            tag: "<none>",
            id,
            serverId: SERVER,
          }).pipe(Retry.none, Effect.result),
        );
      fake.state.serverImages.set(SERVER, [own, other]);
      expect((yield* remove(short))._tag).toBe("Failure");
      expect(fake.state.serverImages.get(SERVER)).toEqual([own, other]);
      expect((yield* remove(LOOKALIKE))._tag).toBe("Success");
      expect((yield* remove(short))._tag).toBe("Success");
      expect(fake.state.serverImages.get(SERVER)).toEqual([]);
    }),
  );

  it.live("leaves a recorded tag whose image only lists like the recorded one", () =>
    Effect.gen(function* () {
      // The listing shows both ids as 123456789abc.
      const images = [{ Repository: APP_NAME, Tag: "latest", ID: LOOKALIKE }, TRAEFIK_IMAGE];
      const { fake, path, dir } = recordedRollout(images);
      const { exit, logged } = yield* warnings(run(fake, cleanLedgerFor(path, target, remote)));
      expect(exit).toMatchObject({ _tag: "Success", value: 0 });
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(fake.state.serverImages.get(SERVER)).toEqual(images);
      // The recorded id inspects as nothing, and its first digits as the
      // other image alone, so the recorded image is shown gone.
      expect(fake.state.inspected).toEqual([`${APP_NAME}:latest`, RECORDED, "123456789abc"]);
      expect(logged).toEqual([
        `Left the image ${APP_NAME}:latest on server ${SERVER}: it now names image ${LOOKALIKE}, which no verified rollout recorded.`,
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("removes an untagged image by its recorded full id, never another that lists alike", () =>
    Effect.gen(function* () {
      const own = recordedRollout([
        { Repository: "<none>", Tag: "<none>", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      expect(yield* run(own.fake, cleanLedgerFor(own.path, target, remote))).toBe(1);
      expect(own.fake.bodies("dockerImage.removeImage")).toEqual([
        { repository: "<none>", tag: "<none>", id: RECORDED, serverId: SERVER },
      ]);
      expect(own.fake.state.serverImages.get(SERVER)).toEqual([TRAEFIK_IMAGE]);
      // The recorded image is gone; another image lists with its first digits.
      const images = [{ Repository: "<none>", Tag: "<none>", ID: LOOKALIKE }, TRAEFIK_IMAGE];
      const { fake, path } = recordedRollout(images);
      const { exit, logged } = yield* warnings(run(fake, cleanLedgerFor(path, target, remote)));
      expect(exit).toMatchObject({ _tag: "Success", value: 0 });
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(fake.state.serverImages.get(SERVER)).toEqual(images);
      expect(fake.state.inspected).toEqual([RECORDED, "123456789abc"]);
      expect(logged).toEqual([]);
      // Two other images share the first digits, so they inspect as neither
      // and the recorded image is not shown gone: it is left, never sent.
      const twins = [
        ...images,
        { Repository: "<none>", Tag: "<none>", ID: `sha256:123456789abc${"2".repeat(52)}` },
      ];
      const both = recordedRollout(twins);
      const second = yield* warnings(run(both.fake, cleanLedgerFor(both.path, target, remote)));
      expect(second.exit).toMatchObject({ _tag: "Success", value: 0 });
      expect(both.fake.count("dockerImage.removeImage")).toBe(0);
      expect(both.fake.state.serverImages.get(SERVER)).toEqual(twins);
      expect(second.logged).toEqual([
        `Left the image ${RECORDED} on server ${SERVER}: the listing shows 123456789abc, 123456789abc, which could not be inspected as this id.`,
      ]);
    }),
  );

  it.effect("reads and inspects the images again before it sends a failed remove again", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = recordedRollout([
        { Repository: APP_NAME, Tag: "latest", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      fake.state.refusedImageRemoves = 1;
      expect(yield* advancing(run(fake, cleanLedgerFor(path, target, remote)))).toBe(1);
      const order = fake.sent.map((call) => call.procedure);
      const first = order.indexOf("dockerImage.removeImage");
      const second = order.lastIndexOf("dockerImage.removeImage");
      expect(second).toBeGreaterThan(first);
      expect(order.slice(first + 1, second)).toEqual(
        expect.arrayContaining(["dockerImage.getImages", "dockerImage.getImageConfig"]),
      );
      expect(order.slice(second - 2, second)).toEqual([
        "dockerImage.getImageConfig",
        "cluster.getNodes",
      ]);
      expect(fake.state.serverImages.get(SERVER)).toEqual([TRAEFIK_IMAGE]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.effect("takes a remove whose answer was lost as done once the images no longer show it", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = recordedRollout([
        { Repository: APP_NAME, Tag: "latest", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      fake.state.lostImageRemoves = 1;
      expect(yield* advancing(run(fake, cleanLedgerFor(path, target, remote)))).toBe(1);
      expect(fake.count("dockerImage.removeImage")).toBe(1);
      expect(fake.state.serverImages.get(SERVER)).toEqual([TRAEFIK_IMAGE]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("counts no image that lists like a removed one as left once it inspects as another", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = recordedRollout([
        { Repository: "<none>", Tag: "<none>", ID: RECORDED },
        { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE },
        TRAEFIK_IMAGE,
      ]);
      expect(yield* run(fake, cleanLedgerFor(path, target, remote))).toBe(1);
      expect(fake.bodies("dockerImage.removeImage")).toEqual([
        { repository: "<none>", tag: "<none>", id: RECORDED, serverId: SERVER },
      ]);
      expect(fake.state.serverImages.get(SERVER)).toEqual([
        { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE },
        TRAEFIK_IMAGE,
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the ledger when the server runs another node after its last inspections", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = recordedRollout([
        { Repository: "<none>", Tag: "<none>", ID: RECORDED },
        { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE },
        TRAEFIK_IMAGE,
      ]);
      fake.state.onRead = (procedure) => {
        if (
          procedure === "dockerImage.getImageConfig" &&
          fake.count("dockerImage.removeImage") === 1
        ) {
          fake.state.nodes.set(SERVER, "node-2");
        }
      };
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error.message).toContain("Swarm node node-1");
      expect(readdirSync(dir)).toEqual(["service-1.json"]);
    }),
  );

  it.live("keeps the ledger, not sure, when images left list alike and none inspects alone", () =>
    Effect.gen(function* () {
      const other = `sha256:123456789abc${"2".repeat(52)}`;
      const survivors = [
        { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE },
        { Repository: "<none>", Tag: "<none>", ID: other },
        TRAEFIK_IMAGE,
      ];
      const { fake, path, dir } = recordedRollout([
        { Repository: "<none>", Tag: "<none>", ID: RECORDED },
        ...survivors,
      ]);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", cause: "ImagesUnverified" });
      expect(fake.count("dockerImage.removeImage")).toBe(1);
      expect(fake.state.serverImages.get(SERVER)).toEqual(survivors);
      expect(readdirSync(dir)).toEqual(["service-1.json"]);
    }),
  );

  it.live("keeps the ledger when the image it removed inspects by its full id again", () =>
    Effect.gen(function* () {
      const images = [
        { Repository: "<none>", Tag: "<none>", ID: RECORDED },
        { Repository: "<none>", Tag: "<none>", ID: LOOKALIKE },
        TRAEFIK_IMAGE,
      ];
      const { fake, path, dir } = recordedRollout(images);
      // The remove answers, but the next listing shows the image again.
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerImage.getImages" && fake.count("dockerImage.removeImage") === 1) {
          fake.state.serverImages.set(SERVER, images);
        }
      };
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", cause: "ImagesLeft" });
      expect(readdirSync(dir)).toEqual(["service-1.json"]);
    }),
  );

  it.live("counts a removed tag as gone once another build gave it an image that lists alike", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = recordedRollout([
        { Repository: APP_NAME, Tag: "latest", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      const rebuilt = [{ Repository: APP_NAME, Tag: "latest", ID: LOOKALIKE }, TRAEFIK_IMAGE];
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerImage.getImages" && fake.count("dockerImage.removeImage") === 1) {
          fake.state.serverImages.set(SERVER, rebuilt);
        }
      };
      expect(yield* run(fake, cleanLedgerFor(path, target, remote))).toBe(1);
      expect(fake.state.serverImages.get(SERVER)).toEqual(rebuilt);
      expect(fake.state.inspected.at(-1)).toBe(`${APP_NAME}:latest`);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("removes no tag by a full id recorded only for another tag", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const { path, add } = createLedger(dir, "service-1", target);
      add({
        images: [
          { ...rolloutImages(SERVER)[0]!, id: RECORDED, tag: `${APP_NAME}:latest` },
          { ...rolloutImages(SERVER)[1]!, id: LOOKALIKE, tag: "another:latest" },
        ],
      });
      const images = [{ Repository: APP_NAME, Tag: "latest", ID: LOOKALIKE }, TRAEFIK_IMAGE];
      fake.state.serverImages.set(SERVER, images);
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(fake.state.serverImages.get(SERVER)).toEqual(images);
    }),
  );

  it.effect("sends no remove again once the tag names a full id no rollout recorded", () =>
    Effect.gen(function* () {
      const { fake, path } = recordedRollout([
        { Repository: APP_NAME, Tag: "latest", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      fake.state.lostImageRemoves = 1;
      // Another build takes the tag while the lost remove's answer is awaited.
      const replacement = [{ Repository: APP_NAME, Tag: "latest", ID: LOOKALIKE }, TRAEFIK_IMAGE];
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerImage.getImages" && fake.count("dockerImage.removeImage") === 1) {
          fake.state.serverImages.set(SERVER, replacement);
        }
      };
      yield* advancing(run(fake, cleanLedgerFor(path, target, remote)));
      expect(fake.count("dockerImage.removeImage")).toBe(1);
      expect(fake.state.serverImages.get(SERVER)).toEqual(replacement);
    }),
  );

  it.effect("removes the tag again once it names the image another recorded rollout ran", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const { path, add } = createLedger(dir, "service-1", target);
      add({
        images: rolloutImages(SERVER).map((entry, index) => ({
          ...entry,
          id: index === 0 ? RECORDED : LOOKALIKE,
        })),
      });
      fake.state.serverImages.set(SERVER, [
        { Repository: APP_NAME, Tag: "latest", ID: RECORDED },
        TRAEFIK_IMAGE,
      ]);
      fake.state.lostImageRemoves = 1;
      // The tag comes back on the other recorded rollout's image, once.
      let returned = false;
      fake.state.onRead = (procedure) => {
        if (
          !returned &&
          procedure === "dockerImage.getImages" &&
          fake.count("dockerImage.removeImage") === 1
        ) {
          returned = true;
          fake.state.serverImages.set(SERVER, [
            { Repository: APP_NAME, Tag: "latest", ID: LOOKALIKE },
            TRAEFIK_IMAGE,
          ]);
        }
      };
      yield* advancing(run(fake, cleanLedgerFor(path, target, remote)));
      expect(fake.bodies("dockerImage.removeImage").map((body) => body.id)).toEqual([
        RECORDED,
        LOOKALIKE,
      ]);
      expect(fake.state.serverImages.get(SERVER)).toEqual([TRAEFIK_IMAGE]);
    }),
  );

  it.effect("reads once more, sending nothing, after the last remove it may send fails", () =>
    Effect.gen(function* () {
      const images = [{ Repository: APP_NAME, Tag: "latest", ID: RECORDED }, TRAEFIK_IMAGE];
      // The last allowed remove takes effect, but its answer is lost.
      const lost = recordedRollout(images);
      lost.fake.state.refusedImageRemoves = 30;
      lost.fake.state.lostImageRemoves = 1;
      expect(yield* advancing(run(lost.fake, cleanLedgerFor(lost.path, target, remote)))).toBe(1);
      expect(lost.fake.count("dockerImage.removeImage")).toBe(31);
      expect(lost.fake.state.serverImages.get(SERVER)).toEqual([TRAEFIK_IMAGE]);
      expect(readdirSync(lost.dir)).toEqual([]);
      // Every allowed remove is refused: the read after the last shows the tag.
      const refused = recordedRollout(images);
      refused.fake.state.refusedImageRemoves = 31;
      const error = yield* Effect.flip(
        advancing(run(refused.fake, cleanLedgerFor(refused.path, target, remote))),
      );
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed" });
      expect(refused.fake.count("dockerImage.removeImage")).toBe(31);
      const order = refused.fake.sent.map((call) => call.procedure);
      expect(order.slice(order.lastIndexOf("dockerImage.removeImage") + 1)).toContain(
        "dockerImage.getImages",
      );
      expect(refused.fake.state.serverImages.get(SERVER)).toEqual(images);
      expect(readdirSync(refused.dir)).toEqual(["service-1.json"]);
    }),
  );

  it.live("removes no image for an upload whose rollout was never verified, and says so", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const { path, add } = createLedger(dir, "service-1", target);
      add({ bundles: [{ bundle: BUNDLE, serverId: SERVER, nodeId: "node-1" }] });
      fake.state.serverImages.set(SERVER, startingImages());
      const { exit, logged } = yield* warnings(run(fake, cleanLedgerFor(path, target, remote)));
      expect(exit).toMatchObject({ _tag: "Success", value: 0 });
      expect(fake.count("dockerImage.getImages")).toBe(0);
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(logged).toEqual([
        `Left the image of bundle ${BUNDLE} on server ${SERVER}: no verified rollout recorded the image its upload built, so none was removed.`,
      ]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("reads a server's images again, witnessed, right before each remove", () =>
    Effect.gen(function* () {
      const { fake, path } = serverRollouts();
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(names(fake.state.serverImages.get(SERVER)!)).not.toContain("<none>:sha256:bbb");
      const order = fake.sent.map((call) => call.procedure);
      // Each image listing on the server: the node, the witness, the
      // images, the witness again, the node.
      order.forEach((procedure, index) => {
        if (procedure !== "dockerImage.getImages") return;
        expect(order.slice(index - 2, index + 3)).toEqual([
          "cluster.getNodes",
          "dockerVolume.getVolumes",
          "dockerImage.getImages",
          "dockerVolume.getVolumes",
          "cluster.getNodes",
        ]);
      });
      // Each remove right after a listing, an inspection and the node shown once more.
      order.forEach((procedure, index) => {
        if (procedure !== "dockerImage.removeImage") return;
        expect(order.slice(index - 4, index)).toEqual([
          "dockerVolume.getVolumes",
          "cluster.getNodes",
          "dockerImage.getImageConfig",
          "cluster.getNodes",
        ]);
      });
      expect(fake.count("dockerImage.removeImage")).toBe(2);
    }),
  );

  it.effect("removes no image of a server whose listings lack the witness", () =>
    Effect.gen(function* () {
      const { fake, path, dir } = serverRollouts();
      fake.state.witness = false;
      const fiber = yield* Effect.forkChild(
        Effect.flip(run(fake, cleanLedgerFor(path, target, remote))),
      );
      yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
      const error = yield* Fiber.join(fiber);
      expect(error.message).toContain(`without the volume ${REMOTE_VOLUME_WITNESS}`);
      expect(fake.count("dockerImage.getImages")).toBe(0);
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(names(fake.state.serverImages.get(SERVER)!)).toEqual(names(startingImages()));
      expect(readdirSync(dir)).toEqual(["service-1.json"]);
    }),
  );

  it.live("removes no image once the server runs another node", () =>
    Effect.gen(function* () {
      // Recorded on another node than the server runs now.
      const recorded = serverRollouts({ nodeId: "node-0" });
      const error = yield* Effect.flip(
        run(recorded.fake, cleanLedgerFor(recorded.path, target, remote)),
      );
      expect(error.message).toContain("not the node node-0");
      expect(recorded.fake.count("dockerImage.getImages")).toBe(0);
      // Recorded with no node.
      const noNode = fakeInstance();
      const unrecorded = createLedger(mkdtempSync(join(tmpdir(), "ledger-")), "service-1", target);
      unrecorded.add({
        images: rolloutImages(SERVER).map(({ nodeId: _, ...entry }) => entry),
      });
      noNode.state.serverImages.set(SERVER, startingImages());
      const missing = yield* Effect.flip(
        run(noNode, cleanLedgerFor(unrecorded.path, target, remote)),
      );
      expect(missing.message).toContain("no single Swarm node");
      expect(noNode.count("dockerImage.getImages")).toBe(0);
      // The node changes between a listing and the remove after it.
      const { fake, path } = serverRollouts();
      let listed = false;
      let after = 0;
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerImage.getImages") listed = true;
        // The listing's closing node read passes; the one before the remove does not.
        if (procedure === "cluster.getNodes" && listed && ++after === 2) {
          fake.state.nodes.set(SERVER, "node-2");
        }
      };
      const changed = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(changed.message).toContain("Swarm node node-1");
      expect(fake.count("dockerImage.removeImage")).toBe(0);
      expect(names(fake.state.serverImages.get(SERVER)!)).toEqual(names(startingImages()));
    }),
  );
});

describe("the cleanup of a recorded Compose", () => {
  const entry = (serverId: string | null, appName = COMPOSE_NAME): LedgerCompose => ({
    composeId: "c1",
    appName,
    environmentId: "e1",
    serverId,
    ...(serverId === null ? {} : { nodeId: "node-1" }),
  });
  const ledgerWith = (compose: LedgerCompose) => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-"));
    const ledger = createLedger(dir, "sweep-1", target);
    ledger.add({ composes: [compose] });
    return { dir, path: ledger.path };
  };
  const container = {
    containerId: "f1f1f1f1f1f1",
    name: `${COMPOSE_NAME}-web-1`,
    state: "running",
    labels: { [PROJECT_LABEL]: COMPOSE_NAME },
  };

  it.effect("keeps the record of a deleted Compose until its containers are shown gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // The row is gone, but a container of the project still runs.
      fake.state.containers.set(null, [PANEL_CONTAINER, container]);
      const { dir, path } = ledgerWith(entry(null));
      const fiber = yield* Effect.forkChild(Effect.flip(run(fake, cleanLedgerFor(path, target))));
      while (fake.count("docker.getContainersByAppNameMatch") === 0) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      // Each retry waits two seconds after a read answers, so time moves in steps.
      for (let step = 0; step <= 30; step++) {
        yield* TestClock.adjust("2 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(yield* Fiber.join(fiber)).toMatchObject({
        _tag: "LedgerCleanupFailed",
        cause: "ComposeContainersLeft",
      });
      expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      fake.state.containers.set(null, [PANEL_CONTAINER]);
      yield* run(fake, cleanLedgerFor(path, target));
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("deletes a Compose on a server only while its app name carries Dokploy's suffix", () =>
    Effect.gen(function* () {
      for (const [appName, deleted] of [
        ["alchemy-test-stack", false],
        [COMPOSE_NAME, true],
      ] as const) {
        const fake = fakeInstance();
        fake.state.composes.set("c1", composeRow({ composeId: "c1", appName, serverId: SERVER }));
        const { path } = ledgerWith(entry(SERVER, appName));
        const exit = yield* Effect.exit(run(fake, cleanLedgerFor(path, target, remote)));
        expect(fake.count("compose.delete")).toBe(deleted ? 1 : 0);
        if (deleted) {
          expect(Exit.isSuccess(exit)).toBe(true);
          // Its project was read on the server between two reads of its node
          // before the delete, and shown gone the same way after it.
          const order = fake.sent.map((call) => call.procedure);
          expect(order.indexOf("cluster.getNodes")).toBeLessThan(order.indexOf("compose.delete"));
          expect(fake.count("cluster.getNodes")).toBe(4);
          expect(new Set(fake.state.readServers)).toEqual(new Set([SERVER]));
        } else {
          expect(String(exit)).toContain("lacks the suffix Dokploy generates");
        }
      }
    }),
  );

  it.live("records a Compose's node at create, and removes nothing once another node runs it", () =>
    Effect.gen(function* () {
      // The lookup of the remote test server either names the new node, or
      // still names the recorded one while the server's Docker answers from
      // the new one.
      for (const lookup of ["node-2", "node-1"]) {
        const fake = fakeInstance();
        const row = composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER });
        fake.state.composes.set("c1", row);
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const ledger = createLedger(dir, "service-1", target);
        yield* Effect.promise(() =>
          recordComposeCreate(ledger, Response.json(row), new Map([[SERVER, "node-1"]])),
        );
        expect(JSON.parse(readFileSync(ledger.path, "utf8")).composes).toEqual([
          { ...entry(SERVER), nodeId: "node-1" },
        ]);
        fake.state.nodes.set(SERVER, "node-2");
        const exit = yield* Effect.exit(
          run(
            fake,
            cleanLedgerFor(
              ledger.path,
              target,
              Effect.succeed({ serverId: SERVER, nodeId: lookup }),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["service-1.json"]);
      }
    }),
  );

  it.live("removes nothing of a Compose recorded on a server with no node", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
      );
      const { nodeId: _, ...unplaced } = entry(SERVER);
      const { dir, path } = ledgerWith(unplaced);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", composeId: "c1" });
      expect(fake.sent).toHaveLength(0);
      expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
    }),
  );

  it.live(
    "deletes nothing while a failed filter leaves out a foreign container of the project",
    () =>
      Effect.gen(function* () {
        for (const source of ["sweep", "ledger"] as const) {
          const fake = fakeInstance();
          fake.state.rows.clear();
          fake.state.databases.clear();
          fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
          fake.state.filterFails = true;
          // Another Compose's container in the project, under a name of its own.
          fake.state.containers.set(null, [
            PANEL_CONTAINER,
            {
              containerId: "a1a1a1a1a1a1",
              name: "custom-debug",
              state: "running",
              labels: { [PROJECT_LABEL]: COMPOSE_NAME, [OWNER_LABEL]: "c9" },
            },
          ]);
          const dir = mkdtempSync(join(tmpdir(), "ledger-"));
          let error: unknown;
          if (source === "sweep") {
            const plan = yield* run(
              fake,
              planSweep([{ projectId: "p1" }], NO_REMOTE, { dir, target }),
            );
            error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
          } else {
            const ledger = createLedger(dir, "service-1", target);
            ledger.add({ composes: [entry(null)] });
            error = yield* Effect.flip(run(fake, cleanLedgerFor(ledger.path, target)));
          }
          expect(String((error as Error).message)).toContain("a1a1a1a1a1a1");
          expect(fake.count("compose.delete")).toBe(0);
          expect(readdirSync(dir)).toHaveLength(1);
        }
      }),
  );

  it.live("deletes nothing of a row the provider's destroy would refuse", () =>
    Effect.gen(function* () {
      const foreign = workloadMarker({ ...owner, logicalId: "Web" }, "created", "c9");
      for (const change of [
        { description: foreign },
        { serverId: SERVER, sourceType: "git" },
        { mounts: [{ mountId: "m1" }] },
      ] as const) {
        const fake = fakeInstance();
        fake.state.composes.set(
          "c1",
          composeRow({ composeId: "c1", appName: COMPOSE_NAME, ...change } as never),
        );
        const { dir, path } = ledgerWith(entry("serverId" in change ? SERVER : null));
        const exit = yield* Effect.exit(run(fake, cleanLedgerFor(path, target, remote)));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }
    }),
  );

  it.live("deletes nothing of a row that changed while its containers were read", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
      fake.state.onRead = (procedure) => {
        if (procedure === "docker.getConfig") {
          fake.state.composes.get("c1")!.composeFile = "services:\n  web:\n    image: nginx\n";
        }
      };
      const { dir, path } = ledgerWith(entry(null));
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({
        _tag: "LedgerCleanupRefused",
        reason: "changed while its containers were read",
      });
      expect(fake.count("compose.delete")).toBe(0);
      expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
    }),
  );

  it.live(
    "deletes nothing of a row with a dependent its delete would take but no recorded domain",
    () =>
      Effect.gen(function* () {
        for (const kind of ["backup", "schedule", "volumeBackup", "patch", "domain"] as const) {
          const fake = fakeInstance();
          const row = composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER });
          fake.state.composes.set("c1", row);
          const dependents = fake.state.composeDependents;
          // Another resource's, made in the dashboard: Dokploy's delete would take it too.
          if (kind === "backup") row.backups = ["foreign"];
          if (kind === "schedule") dependents.schedules.set("c1", ["foreign"]);
          if (kind === "volumeBackup") dependents.volumeBackups.set("c1", ["foreign"]);
          if (kind === "patch") dependents.patches.set("c1", ["foreign"]);
          if (kind === "domain") dependents.domains.set("c1", ["fixture-domain", "foreign"]);
          const { dir, path } = ledgerWith(entry(SERVER));
          // The fixture's own domain, by its id, is no dependent.
          createLedger(dir, "sweep-1", target).add({
            composes: [entry(SERVER)],
            composeDomains: [{ composeId: "c1", domainId: "fixture-domain" }],
          });
          const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
          expect(error).toMatchObject({ _tag: "LedgerCleanupFailed" });
          expect(String((error as Error).message)).toContain("foreign");
          expect(String((error as Error).message)).not.toContain("fixture-domain");
          expect(fake.count("compose.delete")).toBe(0);
          expect(fake.state.composes.has("c1")).toBe(true);
          expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
        }
      }),
  );

  it.live("deletes a row whose only dependent is a domain it recorded", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
      );
      fake.state.composeDependents.domains.set("c1", ["fixture-domain"]);
      const { dir, path } = ledgerWith(entry(SERVER));
      createLedger(dir, "sweep-1", target).add({
        composes: [entry(SERVER)],
        composeDomains: [{ composeId: "c1", domainId: "fixture-domain" }],
      });
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(fake.count("compose.delete")).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  /**
   * A ledger of `entry(SERVER)` in a fresh folder, with each of
   * `volumeBackupIds` recorded as its create answered, and the fake's row
   * of `c1` with those volume backups, enabled.
   */
  const withVolumeBackups = (
    fake: ReturnType<typeof fakeInstance>,
    volumeBackupIds: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
      );
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "sweep-1", target);
      ledger.add({ composes: [entry(SERVER)] });
      for (const id of volumeBackupIds) {
        const row = volumeBackupRow(id, "c1");
        fake.state.volumeBackupRows.set(id, row);
        yield* Effect.promise(() =>
          recordVolumeBackupCreate(ledger, "volumeBackups.create", Response.json(row)),
        );
      }
      return { dir, path: ledger.path };
    });
  /** The procedures `fake` was sent, in order, of those `kept` names. */
  const sentOf = (fake: ReturnType<typeof fakeInstance>, kept: ReadonlyArray<string>) =>
    fake.sent.map((call) => call.procedure).filter((procedure) => kept.includes(procedure));
  const JOB_STEPS = [
    "volumeBackups.one",
    "volumeBackups.update",
    "volumeBackups.delete",
    "destination.remove",
    "compose.delete",
  ];

  it.live("records a volume backup against its Compose only as a create of one answers", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "sweep-1", target);
      ledger.add({ composes: [entry(SERVER)] });
      const row = volumeBackupRow("vb1", "c1");
      yield* Effect.promise(async () => {
        await recordVolumeBackupCreate(ledger, "volumeBackups.update", Response.json(row));
        await recordVolumeBackupCreate(
          ledger,
          "volumeBackups.create",
          Response.json(volumeBackupRow("vb9", "c9")),
        );
        await recordVolumeBackupCreate(
          ledger,
          "volumeBackups.create",
          Response.json({ message: "no" }, { status: 400 }),
        );
      });
      expect(JSON.parse(readFileSync(ledger.path, "utf8")).composes[0].volumeBackupIds).toBe(
        undefined,
      );
      yield* Effect.promise(() =>
        recordVolumeBackupCreate(ledger, "volumeBackups.create", Response.json(row)),
      );
      yield* Effect.promise(() =>
        recordVolumeBackupCreate(ledger, "volumeBackups.create", Response.json(row)),
      );
      expect(JSON.parse(readFileSync(ledger.path, "utf8")).composes[0].volumeBackupIds).toEqual([
        "vb1",
      ]);
    }),
  );

  it.live(
    "disables a recorded volume backup, reads it disabled, deletes it and reads it gone before deleting its Compose",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        yield* run(fake, cleanLedgerFor(path, target, remote));
        expect(sentOf(fake, JOB_STEPS)).toEqual([
          "volumeBackups.one",
          "volumeBackups.update",
          "volumeBackups.one",
          "volumeBackups.delete",
          "volumeBackups.one",
          "compose.delete",
        ]);
        expect(fake.bodies("volumeBackups.update")).toMatchObject([
          { volumeBackupId: "vb1", enabled: false },
        ]);
        expect(fake.state.volumeBackupRows.size).toBe(0);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.live(
    "keeps a Compose whose recorded volume backup still reads enabled after its disable",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.disableIgnored = true;
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
        expect(String((error as Error).message)).toContain("still reads enabled after its disable");
        expect(fake.count("volumeBackups.delete")).toBe(0);
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }),
  );

  it.live(
    "keeps a Compose whose recorded volume backup still reads after a delete it answered",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.deleteIgnored = true;
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
        expect(String((error as Error).message)).toContain("still reads after its delete");
        expect(fake.state.volumeBackupRows.get("vb1")?.enabled).toBe(false);
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }),
  );

  it.live(
    "leaves alone a volume backup the ledger does not record, or that reads another Compose",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        // Recorded, but the row now reads another Compose.
        fake.state.volumeBackupRows.get("vb1")!.composeId = "c2";
        // Made in the dashboard on the fixture's Compose.
        fake.state.volumeBackupRows.set("foreign", volumeBackupRow("foreign", "c1"));
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
        expect(String((error as Error).message)).toContain("now reads another service");
        expect(fake.count("volumeBackups.update")).toBe(0);
        expect(fake.count("volumeBackups.delete")).toBe(0);
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.state.volumeBackupRows.get("foreign")?.enabled).toBe(true);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }),
  );

  it.live("records a create's token before it is sent, and the row a list shows holding it", () =>
    Effect.gen(function* () {
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "fixture-1", target);
      ledger.add({ composes: [entry(SERVER)] });
      const create = (name: string, composeId = "c1") =>
        new TextEncoder().encode(JSON.stringify({ composeId, name }));
      recordVolumeBackupAttempt(ledger, "volumeBackups.update", create(ATTEMPT));
      recordVolumeBackupAttempt(ledger, "volumeBackups.create", create("nightly"));
      recordVolumeBackupAttempt(ledger, "volumeBackups.create", create(OTHER_ATTEMPT, "c9"));
      const read = () => JSON.parse(readFileSync(ledger.path, "utf8")).composes[0];
      expect(read().volumeBackupAttempts).toBe(undefined);
      recordVolumeBackupAttempt(ledger, "volumeBackups.create", create(ATTEMPT));
      expect(read().volumeBackupAttempts).toEqual([ATTEMPT]);
      // The provider finds the row of a lost answer in the Compose's list.
      const listed = [
        { ...volumeBackupRow("vb1", "c1"), name: ATTEMPT },
        { ...volumeBackupRow("vb2", "c1"), name: OTHER_ATTEMPT },
        { ...volumeBackupRow("vb3", "c9"), name: ATTEMPT },
      ];
      yield* Effect.promise(() =>
        recordVolumeBackupCreate(ledger, "volumeBackups.list", Response.json(listed)),
      );
      expect(read().volumeBackupIds).toEqual(["vb1"]);
    }),
  );

  it.live("removes a row that holds a recorded create token, and none that holds another", () =>
    Effect.gen(function* () {
      for (const [name, removed] of [
        [ATTEMPT, true],
        [OTHER_ATTEMPT, false],
      ] as const) {
        // A stop came after the create was sent, before its answer or the
        // provider's list was recorded.
        const fake = fakeInstance();
        fake.state.composes.set(
          "c1",
          composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
        );
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const ledger = createLedger(dir, "fixture-1", target);
        ledger.add({ composes: [{ ...entry(SERVER), volumeBackupAttempts: [ATTEMPT] }] });
        fake.state.volumeBackupRows.set("vb1", { ...volumeBackupRow("vb1", "c1"), name });
        const done = yield* Effect.exit(run(fake, cleanLedgerFor(ledger.path, target, remote)));
        expect(Exit.isSuccess(done)).toBe(removed);
        expect(fake.state.volumeBackupRows.has("vb1")).toBe(!removed);
        expect(fake.count("volumeBackups.delete")).toBe(removed ? 1 : 0);
        expect(fake.count("compose.delete")).toBe(removed ? 1 : 0);
        expect(readdirSync(dir)).toEqual(removed ? [] : ["fixture-1.json"]);
      }
    }),
  );

  it.live("removes the recorded volume backups, then the destinations, then the Compose", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.destinations.set("dest-1", destinationRow("dest-1"));
      const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
      yield* run(fake, cleanLedgerAndDestinationsFor(path, target, ["dest-1"], remote));
      expect(sentOf(fake, JOB_STEPS)).toEqual([
        "volumeBackups.one",
        "volumeBackups.update",
        "volumeBackups.one",
        "volumeBackups.delete",
        "volumeBackups.one",
        "destination.remove",
        // The ledger cleanup reads the volume backup again, gone.
        "volumeBackups.one",
        "compose.delete",
      ]);
      expect(fake.count("destination.one")).toBe(1);
      expect(fake.state.destinations.size).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live(
    "keeps the destinations, the Compose and the ledger while a volume backup the ledger does not record is left",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.destinations.set("dest-1", destinationRow("dest-1"));
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        fake.state.volumeBackupRows.set("foreign", volumeBackupRow("foreign", "c1"));
        const error = yield* Effect.flip(
          run(fake, cleanLedgerAndDestinationsFor(path, target, ["dest-1"], remote)),
        );
        expect(error).toMatchObject({ _tag: "LedgerCleanupFailed" });
        expect(String((error as Error).message)).toContain("foreign");
        // Its own went; the other is left alone.
        expect([...fake.state.volumeBackupRows.keys()]).toEqual(["foreign"]);
        expect(fake.state.volumeBackupRows.get("foreign")?.enabled).toBe(true);
        expect(fake.count("destination.remove")).toBe(0);
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }),
  );

  it.live("keeps the Compose and the ledger when a destination cannot be shown deleted", () =>
    Effect.gen(function* () {
      for (const answer of ["fails", "ignored"] as const) {
        const fake = fakeInstance();
        fake.state.destinationRemove = answer;
        fake.state.destinations.set("dest-1", destinationRow("dest-1"));
        fake.state.destinations.set("dest-2", destinationRow("dest-2"));
        const { dir, path } = yield* withVolumeBackups(fake, ["vb1"]);
        const error = yield* Effect.flip(
          run(fake, cleanLedgerAndDestinationsFor(path, target, ["dest-1", "dest-2"], remote)),
        );
        expect(error).toMatchObject({ _tag: "DestinationsLeft", path });
        const message = String((error as Error).message);
        expect(message).toContain("dest-1");
        expect(message).toContain("dest-2");
        expect(message).toContain(answer === "fails" ? "RequestFailed" : "still there");
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.state.composes.has("c1")).toBe(true);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }
    }),
  );

  it.live("deletes nothing of a row that gained a dependent while its containers were read", () =>
    Effect.gen(function* () {
      for (const kind of ["backup", "schedule"] as const) {
        const fake = fakeInstance();
        const row = composeRow({ composeId: "c1", appName: COMPOSE_NAME });
        fake.state.composes.set("c1", row);
        fake.state.onRead = (procedure) => {
          if (procedure !== "docker.getConfig") return;
          if (kind === "backup") row.backups = ["late"];
          else fake.state.composeDependents.schedules.set("c1", ["late"]);
        };
        const { dir, path } = ledgerWith(entry(null));
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        expect(String((error as Error).message)).toContain("late");
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
      }
    }),
  );

  it.effect("names the missing witness volume when a Compose's volume listing lacks it", () =>
    Effect.gen(function* () {
      for (const namesake of [false, true]) {
        const fake = fakeInstance();
        fake.state.witness = false;
        // A volume of the witness's name without its label is not the witness.
        fake.state.serverVolumes.set(
          SERVER,
          namesake ? [{ Name: REMOTE_VOLUME_WITNESS }] : [{ Name: "other" }],
        );
        const { dir, path } = ledgerWith({ ...entry(SERVER), volumes: ["data"], run: "run-1" });
        const fiber = yield* Effect.forkChild(
          Effect.flip(run(fake, cleanLedgerFor(path, target, remote))),
        );
        yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
        const error = yield* Fiber.join(fiber);
        expect(error._tag).toBe("LedgerCleanupFailed");
        expect(error.message).toContain(REMOTE_VOLUME_WITNESS);
        expect(error.message).toContain("infra/remote-witness.sh");
        // Read again, each time between two reads of the node, within one deadline.
        expect(fake.count("dockerVolume.getVolumes")).toBe(6);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
      }
    }),
  );

  it.effect("names the node, not the witness, when it does not frame a volume listing", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // Another node answers once the volumes are first listed.
      fake.state.onRead = (procedure) => {
        if (procedure === "dockerVolume.getVolumes") fake.state.nodes.set(SERVER, "node-2");
      };
      const { dir, path } = ledgerWith({ ...entry(SERVER), volumes: ["data"], run: "run-1" });
      const fiber = yield* Effect.forkChild(
        Effect.flip(run(fake, cleanLedgerFor(path, target, remote))),
      );
      yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
      const error = yield* Fiber.join(fiber);
      expect(error._tag).toBe("LedgerCleanupFailed");
      expect(error.message).toContain("Swarm node node-1");
      expect(error.message).not.toContain(REMOTE_VOLUME_WITNESS);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(readdirSync(dir)).toHaveLength(1);
    }),
  );

  it.live("removes a recorded volume once the project is gone, only while it carries its run", () =>
    Effect.gen(function* () {
      const volume = `${COMPOSE_NAME}_data`;
      for (const [run_, removed] of [
        ["run-1", true],
        ["run-2", false],
      ] as const) {
        const fake = fakeInstance();
        fake.state.composes.set(
          "c1",
          composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
        );
        fake.state.serverVolumes.set(SERVER, [
          { Name: volume, Labels: { [VOLUME_RUN_LABEL]: run_ } },
          { Name: "kept" },
        ]);
        const { dir, path } = ledgerWith({ ...entry(SERVER), volumes: [volume], run: "run-1" });
        const exit = yield* Effect.exit(run(fake, cleanLedgerFor(path, target, remote)));
        expect(fake.count("compose.delete")).toBe(1);
        const order = fake.sent.map((call) => call.procedure);
        if (removed) {
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(fake.state.serverVolumes.get(SERVER)).toEqual([{ Name: "kept" }]);
          // The volume went after the delete, read on the node.
          expect(order.indexOf("dockerVolume.removeVolume")).toBeGreaterThan(
            order.indexOf("compose.delete"),
          );
          expect(order.lastIndexOf("cluster.getNodes")).toBeGreaterThan(
            order.indexOf("dockerVolume.removeVolume"),
          );
          expect(readdirSync(dir)).toEqual([]);
        } else {
          expect(String(exit)).toContain(VOLUME_RUN_LABEL);
          expect(fake.count("dockerVolume.removeVolume")).toBe(0);
          expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
        }
      }
    }),
  );
});

describe("the cleanup of a recorded certificate", () => {
  /** A ledger in a fresh folder recording `row` as its create answered it. */
  const recorded = (row: ReturnType<typeof certificate>, nodes = new Map([[SERVER, "node-1"]])) =>
    Effect.promise(async () => {
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "remote-certificate-1", target);
      await recordCertificateCreate(ledger, nodes, new Response(JSON.stringify(row)));
      return { dir, path: ledger.path };
    });
  const onServer = (fake: ReturnType<typeof fakeInstance>) => {
    const row = certificate("cert-1", "alchemy-attempt", SERVER);
    fake.state.certificates = [row];
    fake.state.certificateFolders.set(SERVER, new Set(["cert-1"]));
    return row;
  };

  it.live(
    "removes one on the Dokploy host, and one on the server between two reads of its node",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        const local = certificate("cert-0", "alchemy-attempt", null);
        fake.state.certificates = [local];
        const first = yield* recorded(local);
        expect(JSON.parse(readFileSync(first.path, "utf8")).certificates).toEqual([
          { certificateId: "cert-0", certificatePath: "cert-0", serverId: null },
        ]);
        yield* run(fake, cleanLedgerFor(first.path, target));
        expect(fake.state.certificates).toEqual([]);
        expect(readdirSync(first.dir)).toEqual([]);

        const row = onServer(fake);
        const { dir, path } = yield* recorded(row);
        fake.sent.length = 0;
        yield* run(fake, cleanLedgerFor(path, target, remote));
        expect(fake.state.certificates).toEqual([]);
        expect(fake.state.certificateFolders.get(SERVER)).toEqual(new Set());
        const order = fake.sent
          .map((call) => call.procedure)
          .filter((procedure) =>
            /^(certificates\.remove|cluster\.getNodes|settings\.readDirectories)$/.test(procedure),
          );
        // Dokploy's delete removes the folder before the row and fails
        // when that fails, so one it answered between two reads of the
        // node needs no listing.
        expect(order).toEqual(["cluster.getNodes", "certificates.remove", "cluster.getNodes"]);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.live("keeps one while an application whose routes may need it is not shown gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const local = certificate("cert-0", "alchemy-attempt", null);
      fake.state.certificates = [local];
      fake.state.rows.get("app1")!.environmentId = "e2";
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const ledger = createLedger(dir, "service-1", target);
      ledger.add({
        applications: [listed],
        certificates: [{ certificateId: "cert-0", certificatePath: "cert-0", serverId: null }],
      });
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(ledger.path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(fake.state.certificates).toEqual([local]);
      expect(fake.count("certificates.remove")).toBe(0);
      fake.state.rows.get("app1")!.environmentId = "e1";
      yield* run(fake, cleanLedgerFor(ledger.path, target));
      expect(fake.state.certificates).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live(
    "lets one go once the fixture's own delete was answered between two reads of its node",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        const row = onServer(fake);
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const ledger = createLedger(dir, "remote-certificate-1", target);
        yield* Effect.promise(() =>
          recordCertificateCreate(
            ledger,
            new Map([[SERVER, "node-1"]]),
            new Response(JSON.stringify(row)),
          ),
        );
        const init = { body: JSON.stringify({ certificateId: "cert-1" }) };
        // The delete Dokploy answers while the server runs another node is
        // not recorded.
        const swapped = Effect.sync(() => {
          fake.state.nodes.set(SERVER, "node-2");
          return new Response("true");
        });
        yield* run(fake, sendCertificateRemove(ledger, "certificates.remove", init, swapped));
        expect(ledger.certificate("cert-1")?.removed).toBeUndefined();
        fake.state.nodes.set(SERVER, "node-1");
        const removed = Effect.sync(() => {
          fake.state.certificates = [];
          fake.state.certificateFolders.set(SERVER, new Set());
          return new Response("true");
        });
        const answer = yield* run(
          fake,
          sendCertificateRemove(ledger, "certificates.remove", init, removed),
        );
        expect(answer.ok).toBe(true);
        expect(ledger.certificate("cert-1")?.removed).toBe(true);
        // The folder that held it now lists nothing, which proves nothing;
        // the answered delete does.
        yield* run(fake, cleanLedgerFor(ledger.path, target, remote));
        expect(fake.count("settings.readDirectories")).toBe(0);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.live("records no delete whose answer is not the literal true", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const row = onServer(fake);
      const ledger = createLedger(mkdtempSync(join(tmpdir(), "ledger-")), "certificate-2", target);
      yield* Effect.promise(() =>
        recordCertificateCreate(
          ledger,
          new Map([[SERVER, "node-1"]]),
          new Response(JSON.stringify(row)),
        ),
      );
      const init = { body: JSON.stringify({ certificateId: "cert-1" }) };
      const answers = [
        new Response("false"),
        new Response('"true"'),
        new Response('{"result":true}'),
        new Response("not json"),
        new Response(""),
        new Response("true", { status: 500 }),
      ];
      for (const answer of answers) {
        const sent = yield* run(
          fake,
          sendCertificateRemove(ledger, "certificates.remove", init, Effect.succeed(answer)),
        );
        expect(sent).toBe(answer);
        expect(ledger.certificate("cert-1")?.removed).toBeUndefined();
      }
      // The answer the caller gets keeps its body.
      const sent = yield* run(
        fake,
        sendCertificateRemove(
          ledger,
          "certificates.remove",
          init,
          Effect.succeed(new Response("true")),
        ),
      );
      expect(yield* Effect.promise(() => sent.text())).toBe("true");
      expect(ledger.certificate("cert-1")?.removed).toBe(true);
    }),
  );

  it.effect("sends a slow delete once, and records nothing of it", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const row = onServer(fake);
      const ledger = createLedger(mkdtempSync(join(tmpdir(), "ledger-")), "certificate-3", target);
      yield* Effect.promise(() =>
        recordCertificateCreate(
          ledger,
          new Map([[SERVER, "node-1"]]),
          new Response(JSON.stringify(row)),
        ),
      );
      const init = { body: JSON.stringify({ certificateId: "cert-1" }) };
      let sends = 0;
      // Answered after longer than the budget of the node reads around it.
      const slow = Effect.gen(function* () {
        sends += 1;
        yield* Effect.sleep("14 seconds");
        return new Response("true");
      });
      const fiber = yield* Effect.forkChild(
        run(fake, sendCertificateRemove(ledger, "certificates.remove", init, slow)),
      );
      for (let turn = 0; turn < 100 && sends === 0; turn++) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(sends).toBe(1);
      yield* TestClock.adjust("16 seconds");
      const answer = yield* Fiber.join(fiber);
      expect(answer.ok).toBe(true);
      expect(sends).toBe(1);
      expect(ledger.certificate("cert-1")?.removed).toBeUndefined();
    }),
  );

  it.live("keeps the record of one on a server until its folder is listed gone there", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const row = onServer(fake);
      const { dir, path } = yield* recorded(row);
      // The row went with the server's registration, and the files stayed.
      fake.state.certificates = [];
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        _tag: "LedgerCleanupRefused",
        certificateId: "cert-1",
        reason: `has no row, but its folder cert-1 is still on server ${SERVER}`,
      });
      fake.state.certificateFolders.set(SERVER, new Set());
      fake.state.directoriesFail = true;
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        _tag: "LedgerCleanupRefused",
        reason: expect.stringContaining("could not be listed"),
      });
      fake.state.nodes.set(SERVER, "node-2");
      fake.state.directoriesFail = false;
      // A listing from another machine at the server's address shows nothing.
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        reason: expect.stringContaining("between two reads of its node node-1"),
      });
      expect(readdirSync(dir)).toEqual(["remote-certificate-1.json"]);
      fake.state.nodes.set(SERVER, "node-1");
      // A folder that lists nothing, as Dokploy lists one it cannot read,
      // shows nothing gone.
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        reason: expect.stringContaining("shows nothing where its folder cert-1 would be"),
      });
      fake.state.certificateFolders.set(SERVER, new Set(["cert-other"]));
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("removes nothing of a row that moved, or that was recorded with no node", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const row = onServer(fake);
      const { path } = yield* recorded(row);
      fake.state.certificates = [{ ...row, certificatePath: "other" }];
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        certificateId: "cert-1",
        reason: "now writes its files to the folder other",
      });
      fake.state.certificates = [{ ...row, serverId: null }];
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        reason: "is now on the Dokploy host",
      });
      fake.state.certificates = [row];
      const unplaced = yield* recorded(row, new Map());
      expect(
        yield* Effect.flip(run(fake, cleanLedgerFor(unplaced.path, target, remote))),
      ).toMatchObject({ reason: expect.stringContaining("no Swarm node") });
      expect(fake.count("certificates.remove")).toBe(0);
    }),
  );
});

describe("the sweep of a Compose on a server", () => {
  it.live("records the node it plans the Compose on before anything is deleted", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.clear();
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
      );
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const created = recordCreated(dir);
      let recorded: unknown;
      fake.state.onRead = (procedure) => {
        const swept = readdirSync(dir).find((file) => file.startsWith("sweep-"));
        if (procedure === "docker.getConfig" && recorded === undefined && swept !== undefined) {
          recorded = JSON.parse(readFileSync(join(dir, swept), "utf8"));
        }
      };
      const plan = yield* run(fake, planSweep([{ projectId: "p1" }], remote, { dir, target }));
      yield* run(fake, sweepWorkloads(plan, { dir, target }));
      expect(recorded).toMatchObject({
        discovery: true,
        composes: [
          {
            composeId: "c1",
            appName: COMPOSE_NAME,
            environmentId: "e1",
            serverId: SERVER,
            nodeId: "node-1",
          },
        ],
      });
      expect(fake.count("compose.delete")).toBe(1);
      // The create's own ledger stays, for its cleanup to finish.
      expect(readdirSync(dir)).toEqual([basename(created.path)]);
    }),
  );

  /** A Compose on `SERVER` in the test project, with each of `changes`. */
  const placed = (fake: ReturnType<typeof fakeInstance>, changes: Record<string, unknown> = {}) => {
    fake.state.rows.clear();
    fake.state.databases.clear();
    fake.state.composes.set(
      "c1",
      composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER, ...changes }),
    );
  };
  /** Plan and run the sweep; it must fail before any write. */
  const refused = (fake: ReturnType<typeof fakeInstance>, dir: string) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        run(
          fake,
          Effect.flatMap(planSweep([{ projectId: "p1" }], remote, { dir, target }), (plan) =>
            sweepWorkloads(plan, { dir, target }),
          ),
        ),
      );
      expect(fake.count("compose.delete")).toBe(0);
      expect(fake.state.composes.has("c1")).toBe(true);
      return error;
    });

  it.live(
    "removes nothing of a Compose whose create recorded no node, as the cleanup refuses",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        placed(fake);
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const { path } = recordCreated(dir, { nodeId: undefined });
        expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
          _tag: "LedgerCleanupRefused",
        });
        expect(yield* refused(fake, dir)).toMatchObject({
          _tag: "ComposeHistoryUnproven",
          composeId: "c1",
          serverId: SERVER,
        });
        expect(readdirSync(dir)).toEqual([basename(path)]);
      }),
  );

  it.live("removes nothing of a Compose moved from the environment its create recorded", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // The row was moved into e1 in the test project; the create recorded e2.
      placed(fake);
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const { path } = recordCreated(dir, { environmentId: "e2" });
      expect(yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)))).toMatchObject({
        _tag: "LedgerCleanupRefused",
      });
      const error = yield* refused(fake, dir);
      expect(error).toMatchObject({ _tag: "ComposeHistoryUnproven", composeId: "c1" });
      expect(String((error as Error).message)).toContain("environment e1, not e2");
      expect(readdirSync(dir)).toEqual([basename(path)]);
    }),
  );

  it.live("removes nothing of a Compose its create recorded otherwise, or not at all", () =>
    Effect.gen(function* () {
      for (const [history, reason] of [
        [[], "no fixture ledger written as its create answered"],
        [[{ appName: `${COMPOSE_NAME}x` }], "app name"],
        [[{ serverId: null, nodeId: undefined }], "is on server"],
        [[{ nodeId: "node-0" }], "not the node node-0"],
        [[{}, { nodeId: "node-0" }], "not the node node-0"],
      ] as const) {
        const fake = fakeInstance();
        placed(fake);
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        for (const changes of history) recordCreated(dir, changes);
        const error = yield* refused(fake, dir);
        expect(error).toMatchObject({ _tag: "ComposeHistoryUnproven", composeId: "c1" });
        expect(String((error as Error).message)).toContain(reason);
        expect(readdirSync(dir)).toHaveLength(history.length);
      }
    }),
  );

  it.live("takes no create record from a ledger an earlier sweep wrote without its flag", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      placed(fake);
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const path = join(dir, "sweep-1700000000000-1234.json");
      // The fields an earlier revision of the sweep wrote, with no discovery flag.
      writeFileSync(
        path,
        JSON.stringify({
          target,
          applications: [],
          databases: [],
          bundles: [],
          composes: [
            {
              composeId: "c1",
              appName: COMPOSE_NAME,
              environmentId: "e1",
              serverId: SERVER,
              nodeId: "node-1",
            },
          ],
        }),
      );
      expect(yield* refused(fake, dir)).toMatchObject({
        _tag: "ComposeHistoryUnproven",
        reason: "no fixture ledger written as its create answered records",
      });
      // Its own cleanup keeps it for a check by hand, deleting nothing.
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", composeId: "c1" });
      expect(error.message).toContain("no fixture ledger written as its create answered");
      expect(fake.count("compose.delete")).toBe(0);
      expect(readdirSync(dir)).toEqual([basename(path)]);
      // With the record of its create, the cleanup removes it.
      recordCreated(dir);
      yield* run(fake, cleanLedgerFor(path, target, remote));
      expect(fake.count("compose.delete")).toBe(1);
      expect(readdirSync(dir)).not.toContain(basename(path));
    }),
  );

  it.live("takes no create record from a ledger the sweep wrote", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      placed(fake);
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const discovered = createLedger(dir, "sweep-1", target, { discovery: true });
      discovered.add({
        composes: [
          {
            composeId: "c1",
            appName: COMPOSE_NAME,
            environmentId: "e1",
            serverId: SERVER,
            nodeId: "node-1",
          },
        ],
      });
      expect(yield* refused(fake, dir)).toMatchObject({
        _tag: "ComposeHistoryUnproven",
        reason: "no fixture ledger written as its create answered records",
      });
      expect(readdirSync(dir)).toEqual(["sweep-1.json"]);
    }),
  );

  it.live("removes a Compose its create recorded beside an earlier sweep's record of no node", () =>
    Effect.gen(function* () {
      // As an earlier sweep wrote it: unflagged, as its name shows, or
      // flagged, read before the create's ledger; on its server or another.
      for (const [name, discovery, serverId] of [
        ["sweep-1700000000000-1234", false, SERVER],
        ["0-sweep", true, SERVER],
        ["sweep-1700000000000-1234", false, null],
      ] as const) {
        const fake = fakeInstance();
        placed(fake);
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        recordCreated(dir);
        createLedger(dir, name, target, { discovery }).add({
          composes: [{ composeId: "c1", appName: COMPOSE_NAME, environmentId: "e1", serverId }],
        });
        if (serverId === null) {
          expect(yield* refused(fake, dir)).toMatchObject({ _tag: "RecordsConflict", row: "c1" });
          continue;
        }
        const plan = yield* run(fake, planSweep([{ projectId: "p1" }], remote, { dir, target }));
        yield* run(fake, sweepWorkloads(plan, { dir, target }));
        expect(fake.count("compose.delete")).toBe(1);
      }
    }),
  );

  it.live("deletes nothing of a Compose with a dependent but the domains its create recorded", () =>
    Effect.gen(function* () {
      for (const foreign of [true, false]) {
        const fake = fakeInstance();
        placed(fake);
        fake.state.composeDependents.domains.set(
          "c1",
          foreign ? ["fixture-domain", "foreign"] : ["fixture-domain"],
        );
        const dir = mkdtempSync(join(tmpdir(), "ledger-"));
        const created = recordCreated(dir);
        created.add({ composeDomains: [{ composeId: "c1", domainId: "fixture-domain" }] });
        const plan = yield* run(fake, planSweep([{ projectId: "p1" }], remote, { dir, target }));
        const swept = yield* Effect.exit(run(fake, sweepWorkloads(plan, { dir, target })));
        expect(Exit.isFailure(swept)).toBe(foreign);
        expect(fake.count("compose.delete")).toBe(foreign ? 0 : 1);
        // A refused delete keeps the sweep's own record too.
        expect(readdirSync(dir)).toHaveLength(foreign ? 2 : 1);
      }
    }),
  );
});

describe("the end of a fixture", () => {
  const clean = (cleaned: Array<string>) => Effect.sync(() => cleaned.push("clean"));

  it.effect("cleans up its ledger only once the destroy succeeded", () =>
    Effect.gen(function* () {
      const cleaned: Array<string> = [];
      expect(yield* settleFixture(Exit.succeed(1), Exit.succeed(undefined), clean(cleaned))).toBe(
        1,
      );
      expect(cleaned).toEqual(["clean"]);
    }),
  );

  it.effect("keeps its ledger and fails with the destroy's refusal when the destroy failed", () =>
    Effect.gen(function* () {
      const cleaned: Array<string> = [];
      const refused = yield* Effect.flip(
        settleFixture(Exit.succeed(1), Exit.fail("refused"), clean(cleaned)),
      );
      expect(refused).toBe("refused");
      const both = yield* Effect.exit(
        settleFixture(Exit.fail("body"), Exit.fail("refused"), clean(cleaned)),
      );
      expect(String(both)).toContain("body");
      expect(String(both)).toContain("refused");
      expect(cleaned).toEqual([]);
    }),
  );
});

describe("the cleanup of a recorded application's schedules", () => {
  /** `fake` with the enabled schedule `sch1` of `app1`, which has ticked. */
  const withSchedule = (fake: ReturnType<typeof fakeInstance>) => {
    const row = scheduleRow(
      {
        name: "tick",
        cronExpression: "* * * * *",
        command: "date >> /tmp/ticks",
        scheduleType: "application",
        applicationId: "app1",
      },
      "sch1",
    );
    fake.state.schedules.set("sch1", row);
    fake.state.jobs.add("sch1");
    return row;
  };

  it.live("deletes them with their own delete, shown gone, before the application", () =>
    Effect.gen(function* () {
      // A test stopped after a tick: no scratch state, only the ledger.
      const fake = fakeInstance();
      withSchedule(fake);
      const { path, dir } = ledgerOf("service-1", target, []);
      yield* run(fake, cleanLedgerFor(path, target));
      const order = fake.sent.map((call) => call.procedure);
      expect(order.indexOf("schedule.delete")).toBeGreaterThan(-1);
      expect(order.indexOf("schedule.delete")).toBeLessThan(order.indexOf("application.delete"));
      // Dokploy's delete of the application would have left the job.
      expect(fake.state.jobs.size).toBe(0);
      expect(fake.state.schedules.size).toBe(0);
      expect(fake.state.rows.size).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("keeps the application and the ledger while a schedule is not shown gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withSchedule(fake);
      fake.state.scheduleDeleteKeeps = true;
      const { path } = ledgerOf("service-1", target, []);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path, applicationId: "app1" });
      expect(error.message).toContain("sch1");
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.state.rows.has("app1")).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );

  /** `fake` with `app1` on the server, its schedule, and a ledger in a fresh folder that lists it there. */
  const recordedOnServer = (fake: ReturnType<typeof fakeInstance>) => {
    fake.state.databases.clear();
    fake.state.serverImages.set(SERVER, startingImages());
    Object.assign(fake.state.rows.get("app1")!, { serverId: SERVER });
    const ledger = ledgerOf("remote-schedule-test", target, [], {
      ...listed,
      serverId: SERVER,
      nodeId: "node-1",
    });
    return { ...ledger, schedule: withSchedule(fake) };
  };

  it.live("replays a ledger that lists an application before the sweep removes it", () =>
    Effect.gen(function* () {
      // A restart: the next live file sweeps after a test stopped once its
      // schedule ticked, leaving only the ledger.
      const fake = fakeInstance();
      const { dir } = recordedOnServer(fake);
      const ledgers = { dir, target };
      const { plan, replayed } = yield* run(
        fake,
        planSweepAfterLedgers([{ projectId: "p1" }], remote, ledgers),
      );
      // Planned again after the replay, which removed the application.
      expect(plan.applications).toEqual([]);
      expect(replayed).toBe(1);
      yield* run(fake, sweepWorkloads(plan, ledgers));
      yield* run(fake, cleanLedgersIn(dir, target, remote));
      const order = fake.sent.map((call) => call.procedure);
      expect(fake.count("schedule.delete")).toBe(1);
      expect(fake.count("application.delete")).toBe(1);
      expect(order.indexOf("schedule.delete")).toBeLessThan(order.indexOf("application.delete"));
      expect(fake.state.jobs.has("sch1")).toBe(false);
      expect(fake.state.schedules.size).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("stops the sweep when that replay is refused", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path, schedule } = recordedOnServer(fake);
      schedule.serverId = "srv-9";
      const error = yield* Effect.flip(
        run(fake, planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir, target })),
      );
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(fake.count("schedule.delete")).toBe(0);
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.state.jobs.has("sch1")).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );

  it.live("plans an application no ledger lists as before, with no replay", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir } = recordedOnServer(fake);
      const other = mkdtempSync(join(tmpdir(), "ledger-"));
      const { plan, replayed } = yield* run(
        fake,
        planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir: other, target }),
      );
      expect(plan.applications.map(({ row }) => row.applicationId)).toEqual(["app1"]);
      expect(replayed).toBe(0);
      expect(fake.count("schedule.delete")).toBe(0);
      expect(fake.count("application.delete")).toBe(0);
      expect(readdirSync(dir)).toHaveLength(1);
    }),
  );

  it.live("stops the sweep when a ledger cannot be read while an application is planned", () =>
    Effect.gen(function* () {
      // It may list that application, whose schedules only its cleanup deletes.
      const fake = fakeInstance();
      const { dir, path } = recordedOnServer(fake);
      writeFileSync(path, "{ cut short");
      const error = yield* Effect.flip(
        run(fake, planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir, target })),
      );
      expect(error).toMatchObject({ _tag: "LedgerUnreadable", path });
      expect(fake.count("schedule.delete")).toBe(0);
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.state.rows.has("app1")).toBe(true);
      expect(fake.state.jobs.has("sch1")).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("{ cut short");
    }),
  );

  it.live("deletes no schedule whose row names a server of its own", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withSchedule(fake).serverId = "srv-9";
      const { path } = ledgerOf("service-1", target, []);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(error.message).toContain("srv-9");
      expect(fake.count("schedule.delete")).toBe(0);
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.state.jobs.has("sch1")).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );
});

describe("the sweep after a fixture ledger that lists an application", () => {
  /** `fake` with `app1` on the server and a ledger in a fresh folder that lists it there. */
  const recordedOnServer = (
    fake: ReturnType<typeof fakeInstance>,
    changes: Partial<LedgerApplication> = {},
  ) => {
    fake.state.databases.clear();
    fake.state.serverImages.set(SERVER, startingImages());
    Object.assign(fake.state.rows.get("app1")!, { serverId: SERVER });
    return ledgerOf("remote-application-test", target, [], {
      ...listed,
      serverId: SERVER,
      nodeId: "node-1",
      ...changes,
    });
  };

  it.live("replays a ledger that lists an application before the sweep removes it", () =>
    Effect.gen(function* () {
      // A restart: the next live file sweeps after a test stopped, leaving only the ledger.
      const fake = fakeInstance();
      const { dir } = recordedOnServer(fake);
      const ledgers = { dir, target };
      const { plan, replayed } = yield* run(
        fake,
        planSweepAfterLedgers([{ projectId: "p1" }], remote, ledgers),
      );
      // Planned again after the replay, which removed the application.
      expect(plan.applications).toEqual([]);
      expect(replayed).toBe(1);
      yield* run(fake, sweepWorkloads(plan, ledgers));
      yield* run(fake, cleanLedgersIn(dir, target, remote));
      expect(fake.count("application.delete")).toBe(1);
      expect(fake.state.rows.has("app1")).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("stops the sweep when that replay is refused", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path } = recordedOnServer(fake, { marker: "another-marker" });
      const error = yield* Effect.flip(
        run(fake, planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir, target })),
      );
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", applicationId: "app1" });
      expect(fake.count("application.delete")).toBe(0);
      expect(fake.state.rows.has("app1")).toBe(true);
      expect(readFileSync(path, "utf8")).toContain("app1");
    }),
  );
});

describe("the sweep after a fixture ledger that lists a Compose", () => {
  /**
   * `fake` with the Compose `c1` on the server and nothing else, and a
   * ledger written as its create answered in a fresh folder, with the
   * volume backup `vb1` of `c1` recorded as its create answered.
   */
  const interrupted = (fake: ReturnType<typeof fakeInstance>) =>
    Effect.gen(function* () {
      fake.state.rows.clear();
      fake.state.databases.clear();
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: COMPOSE_NAME, serverId: SERVER }),
      );
      const dir = mkdtempSync(join(tmpdir(), "ledger-"));
      const created = recordCreated(dir);
      const row = volumeBackupRow("vb1", "c1");
      fake.state.volumeBackupRows.set("vb1", row);
      yield* Effect.promise(() =>
        recordVolumeBackupCreate(created, "volumeBackups.create", Response.json(row)),
      );
      return { dir, path: created.path };
    });

  it.live("replays it, with its recorded volume backup, before the sweep plans the Compose", () =>
    Effect.gen(function* () {
      // A stop once the volume backup's create answered: the next live
      // file sweeps first, and finds the Compose with its volume backup.
      const fake = fakeInstance();
      const { dir } = yield* interrupted(fake);
      const ledgers = { dir, target };
      const { plan, replayed } = yield* run(
        fake,
        planSweepAfterLedgers([{ projectId: "p1" }], remote, ledgers),
      );
      expect(replayed).toBe(1);
      expect(plan.composes).toEqual([]);
      const order = fake.sent.map((call) => call.procedure);
      expect(fake.bodies("volumeBackups.update")).toMatchObject([
        { volumeBackupId: "vb1", enabled: false },
      ]);
      expect(order.indexOf("volumeBackups.delete")).toBeLessThan(order.indexOf("compose.delete"));
      expect(fake.count("compose.delete")).toBe(1);
      expect(fake.state.volumeBackupRows.size).toBe(0);
      yield* run(fake, sweepWorkloads(plan, ledgers));
      yield* run(fake, cleanLedgersIn(dir, target, remote));
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("stops the sweep on a volume backup the ledger does not record", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path } = yield* interrupted(fake);
      // Made in the dashboard on the fixture's Compose.
      fake.state.volumeBackupRows.set("foreign", volumeBackupRow("foreign", "c1"));
      const error = yield* Effect.flip(
        run(fake, planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir, target })),
      );
      expect(String((error as Error).message)).toContain("foreign");
      expect(fake.count("compose.delete")).toBe(0);
      expect(fake.state.volumeBackupRows.get("foreign")?.enabled).toBe(true);
      expect(fake.bodies("volumeBackups.update")).not.toContainEqual(
        expect.objectContaining({ volumeBackupId: "foreign" }),
      );
      expect(readFileSync(path, "utf8")).toContain("c1");
    }),
  );

  it.live("takes no volume backup from a ledger the sweep wrote", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const { dir, path } = yield* interrupted(fake);
      // The sweep's own ledger lists the Compose, and claims its volume
      // backup; only the create ledger may remove it, and it is gone.
      const swept = createLedger(dir, "sweep-1-1", target, { discovery: true });
      swept.add({
        composes: [
          {
            composeId: "c1",
            appName: COMPOSE_NAME,
            environmentId: "e1",
            serverId: SERVER,
            nodeId: "node-1",
            volumeBackupIds: ["vb1"],
          },
        ],
      });
      rmSync(path);
      // With no create record of the Compose, the sweep refuses it.
      const error = yield* Effect.flip(
        run(fake, planSweepAfterLedgers([{ projectId: "p1" }], remote, { dir, target })),
      );
      expect(error).toMatchObject({ _tag: "ComposeHistoryUnproven", composeId: "c1" });
      // Its own cleanup deletes no volume backup and keeps the Compose.
      yield* Effect.flip(run(fake, cleanLedgerFor(swept.path, target, remote)));
      expect(fake.count("volumeBackups.update")).toBe(0);
      expect(fake.count("volumeBackups.delete")).toBe(0);
      expect(fake.count("compose.delete")).toBe(0);
      expect(fake.state.volumeBackupRows.get("vb1")?.enabled).toBe(true);
    }),
  );
});

describe("the removal of an application", () => {
  it.live("refuses one that moved to another server while its jobs drained", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      let polls = 0;
      fake.state.queue = () => {
        polls += 1;
        if (polls > 1) return ok([]);
        // While its job runs, the row is moved to a server.
        fake.state.rows.get("app1")!.serverId = SERVER;
        return ok([{ id: "1", state: "active", data: { applicationId: "app1" } }]);
      };
      const error = yield* Effect.flip(run(fake, removeApplication(listed)));
      expect(error).toMatchObject({ _tag: "RowMoved", row: "app1", recorded: null, live: SERVER });
      expect(fake.count("application.delete")).toBe(0);
    }),
  );
});

describe("the sweep of the test projects", () => {
  const projects = [{ projectId: "p1" }];
  const sweepDir = () => mkdtempSync(join(tmpdir(), "ledger-"));
  /** What the sweep sends first on the way to a delete; a refused plan sends none of it. */
  const WRITES = [
    "deployment.queueList",
    "application.delete",
    "postgres.remove",
    "compose.delete",
    "dockerVolume.removeVolume",
    "network.remove",
  ];
  const sentWrites = (fake: ReturnType<typeof fakeInstance>) =>
    WRITES.filter((procedure) => fake.count(procedure) > 0);
  const network = (networkId: string, name: string, serverId: string | null) => ({
    networkId,
    name,
    dockerId: null,
    serverId,
  });

  it.live("removes each workload where it runs, and drops the record it kept meanwhile", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
      withDatabaseService(fake);
      const dir = sweepDir();
      const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      yield* run(fake, sweepWorkloads(plan, { dir, target }));
      expect(fake.state.rows.size).toBe(0);
      expect(fake.state.databases.size).toBe(0);
      expect(fake.state.composes.size).toBe(0);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("refuses a row a fixture ledger recorded on another server, before any write", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const dir = sweepDir();
      // Recorded on the server, the row now reads as the Dokploy host's.
      createLedger(dir, "service-1", target).add({
        applications: [{ ...listed, serverId: SERVER }],
      });
      const error = yield* Effect.flip(run(fake, planSweep(projects, remote, { dir, target })));
      expect(error).toMatchObject({ _tag: "RowMoved", row: "app1", recorded: SERVER, live: null });
      expect(error.message).toContain(join(dir, "service-1.json"));
      expect(sentWrites(fake)).toEqual([]);
    }),
  );

  it.live(
    "refuses a project holding a libSQL row, naming it and its server, before any write",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.libsql = [
          { libsqlId: "ls1", name: "kv", appName: "alchemy-test-kv-q8w2e4", serverId: "srv-9" },
        ];
        const error = yield* Effect.flip(
          run(fake, planSweep(projects, remote, { dir: sweepDir(), target })),
        );
        expect(error).toMatchObject({
          _tag: "UnsupportedWorkload",
          kind: "libsql",
          id: "ls1",
          serverId: "srv-9",
        });
        expect(error.message).toContain("ls1");
        expect(error.message).toContain("srv-9");
        expect(sentWrites(fake)).toEqual([]);
      }),
  );

  it.live("checks the server of every test certificate before any write", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.certificates = [certificate("cert-1", "alchemy-test-cert-a", "srv-9")];
      const error = yield* Effect.flip(
        run(fake, planSweep(projects, remote, { dir: sweepDir(), target })),
      );
      expect(error._tag).toBe("RowOnOtherServer");
      expect(error.message).toContain("alchemy-test-cert-a (cert-1)");
      expect(error.message).toContain("srv-9");
      expect(sentWrites(fake)).toEqual([]);
      // On the Dokploy host or the remote test server a test certificate is
      // checked; another's certificate is never selected.
      fake.state.certificates = [
        certificate("cert-2", "alchemy-test-cert-b", SERVER),
        certificate("cert-3", "alchemy-test-cert-c", null),
        certificate("cert-4", "production", "srv-9"),
      ];
      const plan = yield* run(fake, planSweep(projects, remote, { dir: sweepDir(), target }));
      expect([...plan.certificates]).toEqual(["cert-2", "cert-3"]);
    }),
  );

  it.live("leaves a test certificate a fixture ledger records to that ledger's cleanup", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const journaled = certificate("cert-2", "alchemy-test-cert-b", SERVER);
      fake.state.certificates = [journaled, certificate("cert-3", "alchemy-test-cert-c", null)];
      const dir = sweepDir();
      const ledger = createLedger(dir, "remote-certificate-1", target);
      yield* Effect.promise(() =>
        recordCertificateCreate(
          ledger,
          new Map([[SERVER, "node-1"]]),
          new Response(JSON.stringify(journaled)),
        ),
      );
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      expect([...plan.certificates]).toEqual(["cert-3"]);
    }),
  );

  it.effect("keeps a swept database's volume and its record until its service is shown gone", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.get("pg1")!.serverId = SERVER;
      fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
      // Dokploy deleted the row, but the service, scaled to zero, is still there.
      fake.state.services.set(DB_NAME, databaseService());
      const dir = sweepDir();
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      const fiber = yield* Effect.forkChild(
        Effect.exit(run(fake, sweepWorkloads(plan, { dir, target }))),
      );
      while (fake.count("postgres.remove") === 0) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      for (let step = 0; step <= 61; step++) {
        yield* TestClock.adjust("2 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(Exit.isFailure(yield* Fiber.join(fiber))).toBe(true);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      const [record] = readdirSync(dir);
      expect(record).toMatch(/^sweep-\d+-\d+\.json$/);
      expect(JSON.parse(readFileSync(join(dir, record!), "utf8")).databases).toEqual([
        expect.objectContaining({ databaseId: "pg1", serverId: SERVER }),
      ]);
      // The next sweep finishes it from the record, once the service is gone.
      fake.state.services.delete(DB_NAME);
      fake.state.serverServices.set(SERVER, [{ ID: "mdkuso4hooxv", Name: "alchemy-test-other" }]);
      fake.state.services.set("mdkuso4hooxv", foreignService("alchemy-test-other"));
      yield* run(fake, cleanLedgersIn(dir, target, remote));
      expect(fake.state.serverVolumes.get(SERVER)).toEqual([WITNESS]);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("refuses a database or Compose moved after the plan, before its delete", () =>
    Effect.gen(function* () {
      for (const moved of ["database", "compose"] as const) {
        const fake = fakeInstance();
        fake.state.rows.clear();
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
        if (moved === "compose") fake.state.databases.clear();
        const dir = sweepDir();
        const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
        // The row moves to the server after the plan placed it on the Dokploy host.
        if (moved === "database") fake.state.databases.get("pg1")!.serverId = SERVER;
        else fake.state.composes.get("c1")!.serverId = SERVER;
        const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
        expect(error).toMatchObject({
          _tag: "RowMoved",
          row: moved === "database" ? "pg1" : "c1",
          recorded: null,
          live: SERVER,
        });
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
      }
    }),
  );

  it.live("keeps a Compose on a server whose app name lacks Dokploy's suffix", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.clear();
      fake.state.composes.set(
        "c1",
        composeRow({ composeId: "c1", appName: "alchemy-test-stack", serverId: SERVER }),
      );
      const dir = sweepDir();
      recordCreated(dir, { appName: "alchemy-test-stack" });
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
      expect(error).toMatchObject({ _tag: "ComposeDeleteRefused", composeId: "c1" });
      expect(fake.count("compose.delete")).toBe(0);
      expect(readdirSync(dir)).toHaveLength(2);
    }),
  );

  it.live("lists the remote test server's networks by its id, and only there", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.clear();
      const dir = sweepDir();
      const reset = () => {
        fake.state.networks.set(null, [
          network("n1", "alchemy-test-net-a", null),
          network("n2", "production", null),
        ]);
        fake.state.networks.set(SERVER, [network("n3", "alchemy-test-net-b", SERVER)]);
      };
      reset();
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      expect(plan.networks.map((row) => row.networkId)).toEqual(["n1", "n3"]);
      yield* run(fake, sweepWorkloads(plan, { dir, target }));
      expect(fake.bodies("network.remove")).toEqual([{ networkId: "n1" }, { networkId: "n3" }]);
      // Without a remote test server that passes its guard, the host's only.
      reset();
      const local = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      expect(local.networks.map((row) => row.networkId)).toEqual(["n1"]);
      // A listing for the server that holds a network elsewhere removes nothing.
      fake.state.networks.set(SERVER, [network("n4", "alchemy-test-net-c", null)]);
      const error = yield* Effect.flip(run(fake, planSweep(projects, remote, { dir, target })));
      expect(error).toMatchObject({ _tag: "NetworkListingMisplaced", networkId: "n4" });
    }),
  );
});

describe("the writes of the sweep and the ledger cleanup", () => {
  const projects = [{ projectId: "p1" }];
  const sweepDir = () => mkdtempSync(join(tmpdir(), "ledger-"));
  /** Let the forked cleanup run until it waits on the clock, then move the clock in steps. */
  const advance = (seconds: number, step = 1) =>
    Effect.gen(function* () {
      for (let elapsed = 0; elapsed <= seconds; elapsed += step) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        yield* TestClock.adjust(`${step} seconds`);
      }
      yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    });

  it.live("refuses a row moved to another environment on its server after the plan", () =>
    Effect.gen(function* () {
      for (const kind of ["application", "database", "compose"] as const) {
        const fake = fakeInstance();
        fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
        // Only the row that moves, and what the sweep removes before it, is there.
        if (kind !== "application") fake.state.rows.clear();
        if (kind === "compose") fake.state.databases.clear();
        const dir = sweepDir();
        const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
        // A dashboard move changes the environment and keeps the server.
        const row =
          kind === "application"
            ? fake.state.rows.get("app1")!
            : kind === "database"
              ? fake.state.databases.get("pg1")!
              : fake.state.composes.get("c1")!;
        row.environmentId = "e2";
        const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
        expect(error).toMatchObject({ _tag: "RowChanged" });
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("compose.delete")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      }
    }),
  );

  it.live("reads a ledger's row again after its last check, right before the delete", () =>
    Effect.gen(function* () {
      for (const kind of ["application", "database"] as const) {
        const fake = fakeInstance();
        const dir = sweepDir();
        const ledger = createLedger(dir, "service-1", target);
        ledger.add(kind === "application" ? { applications: [listed] } : { databases: [database] });
        let drained = kind === "database";
        fake.state.queue = () => {
          drained = true;
          return ok([]);
        };
        // The row moves to the server during the last read of its checks:
        // the application's Docker lookup, the database's project list.
        fake.state.onRead = (procedure) => {
          if (!drained) return;
          const row =
            kind === "application"
              ? procedure !== "project.all" && fake.state.rows.get("app1")
              : procedure === "project.all" && fake.state.databases.get("pg1");
          if (row) row.serverId = SERVER;
        };
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(ledger.path, target, remote)));
        expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", path: ledger.path });
        expect(error.message).toContain("is no longer on the server it was recorded on");
        expect(fake.count("application.delete")).toBe(0);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(readdirSync(dir)).toEqual(["service-1.json"]);
      }
    }),
  );

  it.live("keeps a test project that gained a row after the plan", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.databases.clear();
      const dir = sweepDir();
      const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      // A libSQL row is added while the application's jobs drain.
      fake.state.queue = () => {
        fake.state.libsql = [
          { libsqlId: "ls1", name: "kv", appName: "alchemy-test-kv-q8w2e4", serverId: "srv-9" },
        ];
        return ok([]);
      };
      yield* run(fake, sweepWorkloads(plan, { dir, target }));
      const error = yield* Effect.flip(run(fake, removeSweptProjects(projects)));
      expect(error).toMatchObject({ _tag: "ProjectKept", projectId: "p1" });
      expect(error.message).toContain("libsql row ls1");
      expect(fake.count("project.remove")).toBe(0);
      // Emptied again, it goes.
      fake.state.libsql = [];
      yield* run(fake, removeSweptProjects(projects));
      expect(fake.bodies("project.remove")).toEqual([{ projectId: "p1" }]);
    }),
  );

  it.effect(
    "waits for a database's running deploy, and keeps it and its record while it runs",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.rows.clear();
        fake.state.databases.get("pg1")!.applicationStatus = "running";
        const dir = sweepDir();
        const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
        const fiber = yield* Effect.forkChild(
          Effect.exit(run(fake, sweepWorkloads(plan, { dir, target }))),
        );
        yield* advance(130, 2);
        const exit = yield* Fiber.join(fiber);
        expect(String(exit)).toContain("StillDeploying");
        expect(fake.count("postgres.one")).toBeGreaterThan(2);
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
        // Once the deploy has ended, the next sweep removes it from the record.
        fake.state.databases.get("pg1")!.applicationStatus = "done";
        withDatabaseService(fake);
        yield* run(fake, cleanLedgersIn(dir, target));
        expect(fake.state.databases.size).toBe(0);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.effect("waits for a Compose's running job before its delete, row or not", () =>
    Effect.gen(function* () {
      for (const source of ["sweep", "ledger"] as const) {
        const fake = fakeInstance();
        fake.state.rows.clear();
        fake.state.databases.clear();
        // A `docker compose up` still runs, and has started no container yet.
        fake.state.queue = () => ok([{ id: "7", state: "active", data: { composeId: "c1" } }]);
        const dir = sweepDir();
        let cleanup: Effect.Effect<unknown, unknown>;
        if (source === "sweep") {
          fake.state.composes.set("c1", composeRow({ composeId: "c1", appName: COMPOSE_NAME }));
          const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
          cleanup = run(fake, sweepWorkloads(plan, { dir, target }));
        } else {
          // Its row is already gone, as a delete the sweep made leaves it.
          const ledger = createLedger(dir, "sweep-1", target);
          ledger.add({
            composes: [
              { composeId: "c1", appName: COMPOSE_NAME, environmentId: "e1", serverId: null },
            ],
          });
          cleanup = run(fake, cleanLedgerFor(ledger.path, target));
        }
        const fiber = yield* Effect.forkChild(Effect.exit(cleanup));
        yield* advance(250);
        const exit = yield* Fiber.join(fiber);
        expect(String(exit)).toContain("A deploy of the test Compose c1 still runs");
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
      }
    }),
  );

  it.live("refuses a stack Compose by name, deleting nothing of it", () =>
    Effect.gen(function* () {
      for (const source of ["sweep", "ledger"] as const) {
        const fake = fakeInstance();
        fake.state.rows.clear();
        fake.state.databases.clear();
        fake.state.composes.set(
          "c1",
          composeRow({ composeId: "c1", appName: COMPOSE_NAME, composeType: "stack" }),
        );
        const dir = sweepDir();
        let error: unknown;
        if (source === "sweep") {
          const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
          error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
          expect(error).toMatchObject({ _tag: "ComposeTypeRefused", composeId: "c1" });
        } else {
          const ledger = createLedger(dir, "sweep-1", target);
          ledger.add({
            composes: [
              { composeId: "c1", appName: COMPOSE_NAME, environmentId: "e1", serverId: null },
            ],
          });
          error = yield* Effect.flip(run(fake, cleanLedgerFor(ledger.path, target)));
        }
        expect(String((error as Error).message)).toContain("c1");
        expect(String((error as Error).message)).toContain("stack");
        expect(fake.count("compose.delete")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
      }
    }),
  );

  it.live("refuses to record an upload built elsewhere than the application's first", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      const dir = sweepDir();
      const ledger = createLedger(dir, "service-1", target);
      yield* run(fake, recordUpload(ledger, "app1", yield* upload(BUNDLE)));
      // Uploading again from the same place records nothing new.
      yield* run(fake, recordUpload(ledger, "app1", yield* upload(BUNDLE)));
      const before = readFileSync(ledger.path, "utf8");
      fake.state.rows.get("app1")!.serverId = SERVER;
      const exit = yield* Effect.exit(
        run(fake, recordUpload(ledger, "app1", yield* upload("d".repeat(64)))),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain(`now builds on server ${SERVER}`);
      expect(readFileSync(ledger.path, "utf8")).toBe(before);
    }),
  );

  it.live("checks only the certificates the removal would select", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.panelHost = "panel.example.invalid";
      // A test-named certificate on another server serves the panel's host,
      // so the removal keeps it, and the plan need not check its server.
      fake.state.certificates = [
        certificate(
          "cert-1",
          "alchemy-test-cert-a",
          "srv-9",
          selfSigned(["panel.example.invalid"]).certificate,
        ),
        certificate("cert-2", "alchemy-test-cert-b", null),
      ];
      const plan = yield* run(fake, planSweep(projects, remote, { dir: sweepDir(), target }));
      expect([...plan.certificates]).toEqual(["cert-2"]);
    }),
  );

  it.live("fails a sweep whose recorded remote test server fails its guard", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.clear();
      fake.state.networks.set(SERVER, [
        { networkId: "n3", name: "alchemy-test-net-b", dockerId: null, serverId: SERVER },
      ]);
      const refused = new TestTargetRefused({
        message: "the server's Swarm does not list the node.",
      });
      const error = yield* Effect.flip(
        run(fake, planSweep(projects, Effect.fail(refused), { dir: sweepDir(), target })),
      );
      expect(error).toBe(refused);
      expect(fake.count("network.remove")).toBe(0);
      // Only a missing record, or one whose server is not registered yet,
      // leaves the sweep to the Dokploy host.
      const dir = sweepDir();
      const check = Effect.fail(refused);
      expect(yield* Effect.flip(remoteFor(join(dir, "none.json"), check))).toMatchObject({
        _tag: "NoRemoteServer",
      });
      writeFileSync(join(dir, "bare.json"), JSON.stringify({ address: "192.0.2.1" }));
      expect(yield* Effect.flip(remoteFor(join(dir, "bare.json"), check))).toMatchObject({
        _tag: "NoRemoteServer",
      });
      writeFileSync(join(dir, "remote.json"), JSON.stringify({ serverId: "s1" }));
      expect(yield* Effect.flip(remoteFor(join(dir, "remote.json"), check))).toBe(refused);
      writeFileSync(join(dir, "broken.json"), "not json");
      expect(yield* Effect.flip(remoteFor(join(dir, "broken.json"), check))).toBe(refused);
    }),
  );

  it.live(
    "refuses a database whose service name another workload holds, and keeps its record",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        fake.state.rows.clear();
        fake.state.services.set(DB_NAME, foreignService(DB_NAME));
        const dir = sweepDir();
        const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
        const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipUnclear" });
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(1);
      }),
  );

  it.live("records a swept database on a server with its node", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.databases.get("pg1")!.serverId = SERVER;
      fake.state.services.set(DB_NAME, foreignService(DB_NAME));
      const dir = sweepDir();
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
      const [record] = readdirSync(dir);
      expect(JSON.parse(readFileSync(join(dir, record!), "utf8")).databases).toEqual([
        expect.objectContaining({ databaseId: "pg1", serverId: SERVER, nodeId: "node-1" }),
      ]);
    }),
  );

  it.effect("names the sweep's record when the server lists no witness volume", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      fake.state.witness = false;
      fake.state.databases.get("pg1")!.serverId = SERVER;
      fake.state.serverServices.set(SERVER, [{ ID: "mdkuso4hooxv", Name: "alchemy-test-other" }]);
      fake.state.services.set("mdkuso4hooxv", foreignService("alchemy-test-other"));
      const dir = sweepDir();
      const plan = yield* run(fake, planSweep(projects, remote, { dir, target }));
      const fiber = yield* Effect.forkChild(
        Effect.flip(run(fake, sweepWorkloads(plan, { dir, target }))),
      );
      yield* advanceUntil(() => fake.count("dockerVolume.getVolumes") > 0, 12);
      const error = yield* Fiber.join(fiber);
      const [record] = readdirSync(dir);
      expect(error).toMatchObject({ _tag: "LedgerCleanupFailed", path: join(dir, record!) });
      expect(String(error)).toContain(join(dir, record!));
      expect(String(error)).toContain(`without the volume ${REMOTE_VOLUME_WITNESS}`);
    }),
  );
});

describe("the checks before a test database's remove", () => {
  const projects = [{ projectId: "p1" }];
  const sweepDir = () => mkdtempSync(join(tmpdir(), "ledger-"));
  const { volumeUser: _, ...unused } = database;
  /** `pg1` on the remote test server, whose Swarm lists another service. */
  const onServer = (fake: ReturnType<typeof fakeInstance>) => {
    fake.state.databases.get("pg1")!.serverId = SERVER;
    fake.state.serverServices.set(SERVER, [{ ID: "mdkuso4hooxv", Name: "alchemy-test-other" }]);
    fake.state.services.set("mdkuso4hooxv", foreignService("alchemy-test-other"));
  };
  /** A backup row as `postgres.one` nests it. */
  const backup = (backupId: string) => ({
    backupId,
    customName: null,
    prefix: "/",
    enabled: true,
    keepLatestCount: null,
    destinationId: "dest-1",
    serviceName: null,
  });
  const removeBody = { body: JSON.stringify({ postgresId: "pg1" }) };

  it.live("withholds a fixture's remove whose service another workload holds", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      const ledger = ledgerOf("hook", target, [{ ...unused, serverId: SERVER, nodeId: "node-1" }]);
      fake.state.services.set(DB_NAME, foreignService(DB_NAME));
      expect(yield* Effect.flip(run(fake, recordRemove(ledger, "pg1", remote)))).toMatchObject({
        _tag: "RemoveWithheld",
        databaseId: "pg1",
      });
      // The fetch answers the request with a refusal instead of sending it.
      const answer = yield* run(
        fake,
        withheldRemove(ledger, "postgres.remove", removeBody, remote),
      );
      expect(answer?.status).toBe(403);
      expect(yield* Effect.promise(() => answer!.json())).toMatchObject({
        message: expect.stringContaining("another workload's"),
      });
      expect(ledger.database("pg1")?.volumeUser).toBeUndefined();
      // Its own service lets the request go, and records it using the volume.
      fake.state.services.set(DB_NAME, databaseService());
      expect(
        yield* run(fake, withheldRemove(ledger, "postgres.remove", removeBody, remote)),
      ).toBeUndefined();
      expect(ledger.database("pg1")?.volumeUser).toBe(DB_SERVICE);
    }),
  );

  it.live("records its own service using its volume before a stack's remove inside tracked", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      const ledger = ledgerOf("hook", target, [unused]);
      // What the ledger records of pg1 as each remove leaves the process.
      const atSend: Array<string | undefined> = [];
      const send = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        atSend.push(ledger.database("pg1")?.volumeUser);
        return new Response("{}", { headers: { "content-type": "application/json" } });
      });
      // The remove as a stack's destroy sends it, through the fetch client.
      const destroy = DokployPostgres.deletePostgres({ postgresId: "pg1" }).pipe(
        Retry.none,
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            credentials({ url: "https://dokploy.test", apiKey: Redacted.make("fake-key") }),
          ),
        ),
        Effect.ignore,
      );
      recording.ledger = ledger;
      yield* Effect.gen(function* () {
        // Outside tracked, nothing records it.
        yield* run(fake, destroy);
        expect(atSend).toEqual([undefined]);
        yield* run(fake, tracked(destroy));
        expect(atSend).toEqual([undefined, DB_SERVICE]);
        expect(ledger.database("pg1")?.volumeUser).toBe(DB_SERVICE);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            recording.ledger = undefined;
            send.mockRestore();
          }),
        ),
      );
    }),
  );

  it.live("withholds a fixture's remove of a database on a server recorded with no node", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      onServer(fake);
      fake.state.services.set(DB_NAME, databaseService());
      const ledger = ledgerOf("hook", target, [{ ...unused, serverId: SERVER }]);
      const answer = yield* run(
        fake,
        withheldRemove(ledger, "postgres.remove", removeBody, remote),
      );
      expect(answer?.status).toBe(403);
      expect(ledger.database("pg1")?.volumeUser).toBeUndefined();
    }),
  );

  it.live("removes nothing from a test's finalizer while another workload holds the service", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.services.set(DB_NAME, foreignService(DB_NAME));
      const error = yield* Effect.flip(run(fake, removeTestDatabase("postgres", "pg1", DB_NAME)));
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipUnclear" });
      expect(fake.count("postgres.remove")).toBe(0);
      expect(fake.state.services.has(DB_NAME)).toBe(true);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
    }),
  );

  it.live(
    "removes the row and the volume from a test's finalizer once its own service mounts it",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        withDatabaseService(fake);
        yield* run(fake, removeTestDatabase("postgres", "pg1", DB_NAME));
        expect(fake.state.databases.has("pg1")).toBe(false);
        expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      }),
  );

  it.live("removes the backups a test made of its database first, and refuses any other", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      fake.state.databases.get("pg1")!.backups = [backup("own-backup"), backup("other")];
      const error = yield* Effect.flip(
        run(
          fake,
          removeTestDatabase("postgres", "pg1", DB_NAME, undefined, { backupIds: ["own-backup"] }),
        ),
      );
      expect(error).toMatchObject({ _tag: "DependentsRemain", backupIds: ["other"] });
      expect(fake.count("postgres.remove")).toBe(0);
      fake.state.databases.get("pg1")!.backups = [backup("own-backup")];
      yield* run(
        fake,
        removeTestDatabase("postgres", "pg1", DB_NAME, undefined, { backupIds: ["own-backup"] }),
      );
      expect(fake.state.databases.has("pg1")).toBe(false);
    }),
  );

  it.live("leaves the volume of a row already gone unless the stack recorded its service", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.databases.clear();
      const error = yield* Effect.flip(run(fake, removeTestDatabase("postgres", "pg1", DB_NAME)));
      expect(error).toMatchObject({ _tag: "VolumeOwnerUnrecorded" });
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      yield* run(fake, removeTestDatabase("postgres", "pg1", DB_NAME, DB_SERVICE));
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
    }),
  );

  it.live("refuses a database with a backup its ledger does not record, sending no remove", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      // Dokploy deletes the database's backups with it.
      fake.state.databases.get("pg1")!.backups = [backup("someone-elses-schedule")];
      const { path } = ledgerOf();
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", databaseId: "pg1" });
      expect(error.message).toContain("someone-elses-schedule");
      expect(fake.count("postgres.remove")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("pg1");
      // So does a volume backup.
      fake.state.databases.get("pg1")!.backups = [];
      fake.state.volumeBackups.set("pg1", ["someone-elses-volume-backup"]);
      const again = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(again.message).toContain("someone-elses-volume-backup");
      expect(fake.count("postgres.remove")).toBe(0);
    }),
  );

  it.live("removes the backups its ledger records first, then the database", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      fake.state.databases.get("pg1")!.backups = [backup("own-backup")];
      fake.state.volumeBackups.set("pg1", ["own-volume-backup"]);
      const { path, dir } = ledgerOf("service-1", target, [
        { ...database, backupIds: ["own-backup"], volumeBackupIds: ["own-volume-backup"] },
      ]);
      yield* run(fake, cleanLedgerFor(path, target));
      expect(fake.bodies("backup.remove")).toEqual([{ backupId: "own-backup" }]);
      expect(fake.bodies("volumeBackups.delete")).toEqual([
        { volumeBackupId: "own-volume-backup" },
      ]);
      expect(fake.count("postgres.remove")).toBe(1);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  /** The enabled schedule `scheduleId` in the database `pg1`. */
  const databaseSchedule = (scheduleId: string) =>
    scheduleRow(
      {
        name: "tick",
        cronExpression: "* * * * *",
        command: "true",
        scheduleType: "postgres",
        postgresId: "pg1",
      },
      scheduleId,
    );

  it.live("records a schedule as its create answers, and deletes only that one on replay", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      for (const scheduleId of ["own", "other"]) {
        fake.state.schedules.set(scheduleId, databaseSchedule(scheduleId));
      }
      const { dir, ...ledger } = ledgerOf("service-1", target, [database]);
      const { path } = ledger;
      const record = (procedure: string, row: object, init?: ResponseInit) =>
        Effect.promise(() => recordScheduleCreate(ledger, procedure, Response.json(row, init)));
      yield* record("schedule.create", databaseSchedule("own"));
      // Only a create that was answered for a listed database counts.
      yield* record("schedule.update", databaseSchedule("updated"));
      yield* record("schedule.create", databaseSchedule("failed"), { status: 500 });
      yield* record("schedule.create", { ...databaseSchedule("elsewhere"), postgresId: "pg9" });
      expect(JSON.parse(readFileSync(path, "utf8")).databases).toEqual([
        { ...database, scheduleIds: ["own"] },
      ]);

      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", databaseId: "pg1" });
      expect(error.message).toContain("(other)");
      expect(fake.bodies("schedule.delete")).toEqual([{ scheduleId: "own" }]);
      expect(fake.count("postgres.remove")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain("pg1");

      fake.state.schedules.clear();
      fake.state.schedules.set("own", databaseSchedule("own"));
      yield* run(fake, cleanLedgerFor(path, target));
      const sent = fake.sent.map((call) => call.procedure);
      expect(sent.lastIndexOf("schedule.delete")).toBeLessThan(sent.indexOf("postgres.remove"));
      expect(fake.state.databases.has("pg1")).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    }),
  );

  it.live("records no use of the volume when a schedule made meanwhile keeps the database", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      const { volumeUser: _, ...unrecorded } = database;
      const { path } = ledgerOf("service-1", target, [unrecorded]);
      fake.state.onRead = (procedure) => {
        // The first check of the database lists its volume backups too, and
        // the application's cleanup before it lists none.
        if (procedure === "docker.getConfig" && fake.count("volumeBackups.list") > 0) {
          fake.state.schedules.set("late", databaseSchedule("late"));
        }
      };
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error).toMatchObject({ _tag: "LedgerCleanupRefused", databaseId: "pg1" });
      expect(error.message).toContain("(late)");
      expect(fake.count("postgres.remove")).toBe(0);
      expect(JSON.parse(readFileSync(path, "utf8")).databases).toEqual([unrecorded]);
    }),
  );

  it.live(
    "records a backup by its create's token as its database is read, and deletes it first on replay",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        withDatabaseService(fake);
        const { dir, ...ledger } = ledgerOf("service-1", target, [database]);
        const { path } = ledger;
        const tokens = new Set<string>();
        const body = (fields: Record<string, unknown>) => ({ body: JSON.stringify(fields) });
        noteBackupCreate(tokens, "backup.create", body({ postgresId: "pg1", customName: "tok-1" }));
        // Only a create's token counts.
        noteBackupCreate(tokens, "backup.update", body({ backupId: "x", customName: "tok-2" }));
        expect([...tokens]).toEqual(["tok-1"]);
        const read = (databaseId: string) =>
          Response.json({
            postgresId: databaseId,
            appName: DB_NAME,
            backups: [{ ...backup("own-backup"), customName: "tok-1" }, backup("other")],
          });
        yield* Effect.promise(() => recordBackups(ledger, tokens, "postgres.one", read("pg1")));
        // A database the ledger does not list records nothing.
        yield* Effect.promise(() => recordBackups(ledger, tokens, "postgres.one", read("pg9")));
        expect(JSON.parse(readFileSync(path, "utf8")).databases).toEqual([
          { ...database, backupIds: ["own-backup"] },
        ]);
        // The replay, from the ledger alone, deletes the backup it records
        // with the backup delete and leaves any other, which keeps the
        // database.
        fake.state.databases.get("pg1")!.backups = [backup("own-backup"), backup("other")];
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
        expect(error.message).toContain("other");
        expect(fake.bodies("backup.remove")).toEqual([{ backupId: "own-backup" }]);
        expect(fake.count("postgres.remove")).toBe(0);
        fake.state.databases.get("pg1")!.backups = [backup("own-backup")];
        yield* run(fake, cleanLedgerFor(path, target));
        const sent = fake.sent.map((call) => call.procedure);
        expect(sent.lastIndexOf("backup.remove")).toBeLessThan(sent.indexOf("postgres.remove"));
        expect(fake.count("postgres.remove")).toBe(1);
        expect(readdirSync(dir)).toEqual([]);
      }),
  );

  it.live(
    "removes a volume once, and leaves one made again under its name to be checked by hand",
    () =>
      Effect.gen(function* () {
        const fake = fakeInstance();
        onServer(fake);
        fake.state.rows.get("app1")!.serverId = SERVER;
        const { path } = ledgerOf(
          "service-1",
          target,
          [{ ...database, serverId: SERVER, nodeId: "node-1" }],
          { ...listed, serverId: SERVER },
        );
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        // The images cannot be listed, so the ledger is kept once the volume is gone.
        yield* Effect.flip(advancing(run(fake, cleanLedgerFor(path, target, remote))));
        expect(fake.count("dockerVolume.removeVolume")).toBe(1);
        expect(fake.state.serverVolumes.get(SERVER)).toEqual([WITNESS]);
        const kept = JSON.parse(readFileSync(path, "utf8")).databases[0];
        expect(kept.volumeUser).toBeUndefined();
        expect(kept.volumeRemoveSent).toBe(true);
        // Another owner makes a volume of the now free name.
        fake.state.serverVolumes.set(SERVER, [{ Name: `${DB_NAME}-data` }, WITNESS]);
        fake.state.serverImages.set(SERVER, startingImages());
        const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target, remote)));
        expect(error.message).toContain("already sent once");
        expect(fake.count("dockerVolume.removeVolume")).toBe(1);
        expect(fake.state.serverVolumes.get(SERVER)).toContainEqual({ Name: `${DB_NAME}-data` });
        expect(readFileSync(path, "utf8")).toContain("pg1");
      }),
  );

  it.live("sends a volume remove once, and keeps the record when its answer is lost", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      // Docker removed the volume, a new owner took the name, and the
      // answer was lost on the way back.
      fake.state.afterVolumeRemove = (volume) => {
        fake.state.afterVolumeRemove = undefined;
        fake.state.volumes.push({ Name: volume });
        return { status: 502, body: "lost upstream response" };
      };
      const { path } = ledgerOf();
      const error = yield* Effect.flip(advancing(run(fake, cleanLedgerFor(path, target))));
      expect(error.message).toContain("still listed after its remove was sent");
      expect(fake.count("dockerVolume.removeVolume")).toBe(1);
      expect(fake.state.volumes).toContainEqual({ Name: `${DB_NAME}-data` });
      const kept = JSON.parse(readFileSync(path, "utf8")).databases[0];
      expect(kept.volumeRemoveSent).toBe(true);
      expect(kept.volumeUser).toBeUndefined();
    }),
  );

  it.live("sends no volume remove while a container of the service is listed", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      fake.state.containers.get(null)!.push({
        containerId: "c1c1c1c1c1c1",
        name: `${DB_NAME}.1.abcdefghijklmnopqrstuvwxy`,
        state: "exited",
      });
      const { path } = ledgerOf();
      const error = yield* Effect.flip(advancing(run(fake, cleanLedgerFor(path, target))));
      expect(error.message).toContain("which is sent only once, was not sent");
      expect(fake.count("postgres.remove")).toBe(1);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      const kept = JSON.parse(readFileSync(path, "utf8")).databases[0];
      expect(kept.volumeUser).toBe(DB_SERVICE);
      expect(kept.volumeRemoveSent).toBeUndefined();
    }),
  );

  it.live("never removes the volume witness", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      withDatabaseService(fake);
      const { path } = ledgerOf("service-1", target, [
        { ...database, volume: REMOTE_VOLUME_WITNESS },
      ]);
      const error = yield* Effect.flip(run(fake, cleanLedgerFor(path, target)));
      expect(error.message).toContain(REMOTE_VOLUME_WITNESS);
      expect(fake.count("postgres.remove")).toBe(0);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
    }),
  );

  it.live("refuses a swept database a ledger recorded on a server with no node", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      onServer(fake);
      const dir = sweepDir();
      createLedger(dir, "prior", target).add({ databases: [{ ...unused, serverId: SERVER }] });
      fake.state.nodes.set(SERVER, "replacement");
      fake.state.serverVolumes.set(SERVER, [WITNESS]);
      const now = Effect.succeed({ serverId: SERVER, nodeId: "replacement" });
      const error = yield* Effect.flip(run(fake, planSweep(projects, now, { dir, target })));
      expect(error).toMatchObject({ _tag: "RowOnOtherServer", row: "pg1" });
      expect(error.message).toContain("no Swarm node");
      expect(fake.count("postgres.remove")).toBe(0);
      expect(fake.state.databases.has("pg1")).toBe(true);
    }),
  );

  it.live("sweeps a recorded database with its recorded service, and refuses one made again", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      withDatabaseService(fake);
      const { dir, path } = ledgerOf();
      const remade = databaseService();
      (remade.body as any).ID = "replacementservice00000000";
      fake.state.services.set(DB_NAME, remade);
      const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
      expect(error).toMatchObject({ _tag: "ServiceUnverified", row: "pg1" });
      expect(fake.count("postgres.remove")).toBe(0);
      expect(fake.count("dockerVolume.removeVolume")).toBe(0);
      expect(readFileSync(path, "utf8")).toContain(DB_SERVICE);

      // The recorded service: the sweep removes it, and uses the volume's
      // permission in the ledger that recorded it.
      fake.state.services.set(DB_NAME, databaseService());
      const again = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      yield* run(fake, sweepWorkloads(again, { dir, target }));
      expect(fake.state.databases.has("pg1")).toBe(false);
      expect(fake.state.volumes).toEqual([{ Name: "dokploy-postgres" }]);
      const entry = JSON.parse(readFileSync(path, "utf8")).databases[0];
      expect(entry.volumeUser).toBeUndefined();
      expect(entry.volumeRemoveSent).toBe(true);
    }),
  );

  it.live("sweeps a database with its recorded schedule, and keeps one with any other", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      withDatabaseService(fake);
      const { dir } = ledgerOf("service-1", target, [{ ...database, scheduleIds: ["own"] }]);
      for (const scheduleId of ["own", "other"]) {
        fake.state.schedules.set(scheduleId, databaseSchedule(scheduleId));
      }
      const plan = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      const error = yield* Effect.flip(run(fake, sweepWorkloads(plan, { dir, target })));
      expect(String(error)).toContain("(other)");
      expect(fake.bodies("schedule.delete")).toEqual([{ scheduleId: "own" }]);
      expect(fake.count("postgres.remove")).toBe(0);

      fake.state.schedules.clear();
      const again = yield* run(fake, planSweep(projects, NO_REMOTE, { dir, target }));
      yield* run(fake, sweepWorkloads(again, { dir, target }));
      expect(fake.state.databases.has("pg1")).toBe(false);
    }),
  );

  it.live("uses no volume permission two ledger entries grant, identical or not", () =>
    Effect.gen(function* () {
      for (const second of [database, { ...database, backupIds: ["backup-1"] }]) {
        const fake = fakeInstance();
        fake.state.rows.clear();
        withDatabaseService(fake);
        const dir = sweepDir();
        const prior = createLedger(dir, "prior", target);
        prior.add({ databases: [database] });
        const recovery = createLedger(dir, "recovery", target);
        recovery.add({ databases: [second] });
        if (second === database) {
          const error = yield* Effect.flip(
            run(fake, planSweep(projects, NO_REMOTE, { dir, target })),
          );
          expect(error).toMatchObject({
            _tag: "VolumePermissionDuplicated",
            volume: database.volume,
            paths: [prior.path, recovery.path],
          });
        }
        const error = yield* Effect.flip(run(fake, cleanLedgersIn(dir, target)));
        expect(error.message).toContain("each grant the one remove of the volume");
        expect(fake.count("postgres.remove")).toBe(0);
        expect(fake.count("dockerVolume.removeVolume")).toBe(0);
        expect(readdirSync(dir)).toHaveLength(2);
      }
    }),
  );

  it.live("refuses a database two ledgers record differently, before any write", () =>
    Effect.gen(function* () {
      const fake = fakeInstance();
      fake.state.rows.clear();
      const dir = sweepDir();
      createLedger(dir, "a", target).add({ databases: [database] });
      createLedger(dir, "b", target).add({ databases: [unused] });
      const error = yield* Effect.flip(run(fake, planSweep(projects, NO_REMOTE, { dir, target })));
      expect(error).toMatchObject({ _tag: "RecordsConflict", row: "pg1" });
      expect(fake.count("postgres.remove")).toBe(0);
    }),
  );
});
