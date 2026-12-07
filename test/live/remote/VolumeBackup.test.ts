import { randomUUID } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DestinationApi from "../../../src/api/destination.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import * as VolumeBackupApi from "../../../src/api/volumeBackup.ts";
import { Compose } from "../../../src/Compose.ts";
import { Destination } from "../../../src/Destination.ts";
import { Project } from "../../../src/Project.ts";
import { runVolumeBackup, VolumeBackup } from "../../../src/VolumeBackup.ts";
import { cleanLedger, failure, liveTest, openLedger, TEST_PREFIX } from "../helpers.ts";
import {
  recordComposeCreate,
  type RemoteServer,
  settleFixture,
  VOLUME_RUN_LABEL,
} from "../ledger.ts";
import { getObject, listObjects, REGION } from "../s3.ts";
import { guardRemote } from "./fixtures.ts";
import { remoteMinio, type RemoteMinioKeys } from "./minio.ts";

// Dokploy.VolumeBackup of a Compose on the remote test server, uploading
// to a MinIO on that server. Dokploy takes the tar and runs rclone there,
// so the destination's endpoint is MinIO's port on the server's loopback,
// which the panel cannot reach. A Compose on the Dokploy server holds a
// volume of the same Docker name, with another file in it.

const { test } = liveTest();

const LIVE_TIMEOUT = { timeout: 900_000 };

/**
 * The value of {@link VOLUME_RUN_LABEL} on each named volume this file
 * makes. The ledger removes a volume only while it carries it.
 */
const RUN = randomUUID();

/** The file the remote service writes into its volume. */
const KNOWN = `${TEST_PREFIX}remote-known.txt`;
/** The file the Dokploy server's service writes into the volume of the same name there. */
const PANEL = `${TEST_PREFIX}panel-only.txt`;

/** Never fires while the test runs, so only manual runs leave run rows. */
const SCHEDULE = "0 0 1 1 *";

const labels = ["    labels:", `      ${VOLUME_RUN_LABEL}: ${RUN}`];

/** A service `box` that writes `marker` into its named volume `data`, named `volumeName` if set. */
const boxFile = (marker: string, volumeName?: string) =>
  [
    "services:",
    "  box:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "echo ${TEST_PREFIX}volume > /data/${marker}; trap 'exit 0' TERM; sleep 86400 & wait"]`,
    "    volumes:",
    "      - data:/data",
    "volumes:",
    "  data:",
    ...(volumeName === undefined ? [] : [`    name: ${volumeName}`]),
    ...labels,
    "",
  ].join("\n");

/** The member names of an uncompressed tar archive. */
const tarNames = (archive: Buffer) => {
  const names: Array<string> = [];
  let offset = 0;
  while (offset + 512 <= archive.length && archive[offset] !== 0) {
    const field = (start: number, length: number) =>
      archive
        .subarray(offset + start, offset + start + length)
        .toString("utf8")
        .replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    names.push(prefix === "" ? field(0, 100) : `${prefix}/${field(0, 100)}`);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
};

/** The names of the Docker volumes on `placement`; only a name listed counts, never one missing. */
const volumeNames = (placement: DockerApi.Placement) =>
  Effect.map(
    Dokploy.dockerVolume.getDockerVolumes({ ...DockerApi.serverField(placement) }),
    (lines: unknown) =>
      new Set(
        (Array.isArray(lines) ? lines : []).flatMap((line: { readonly Name?: unknown }) =>
          typeof line?.Name === "string" ? [line.Name] : [],
        ),
      ),
  );

/** What the test leaves outside its stack: destinations, made through the API, and volume backups. */
interface Leftovers {
  readonly destinationIds: Set<string>;
  readonly volumeBackupIds: Set<string>;
}

/**
 * Disable a volume backup the test made and, once a read shows it
 * disabled, delete it: Dokploy's delete leaves an enabled one's job
 * running. Answers whether a read shows it gone.
 */
const removeVolumeBackup = (volumeBackupId: string) =>
  Effect.gen(function* () {
    const found = yield* VolumeBackupApi.one(volumeBackupId).pipe(
      Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.undefined),
    );
    if (found === undefined) return true;
    yield* VolumeBackupApi.update(volumeBackupId, {
      name: found.name,
      volumeName: found.volumeName,
      prefix: found.prefix,
      serviceName: found.serviceName ?? "",
      cronExpression: found.cronExpression,
      destinationId: found.destinationId,
      enabled: false,
    });
    if ((yield* VolumeBackupApi.one(volumeBackupId)).enabled !== false) {
      yield* Effect.logWarning(`left volume backup ${volumeBackupId}: disable not confirmed`);
      return false;
    }
    yield* VolumeBackupApi.remove(volumeBackupId);
    return true;
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning(`left volume backup ${volumeBackupId}: ${error._tag}`),
    ),
    Effect.orElseSucceed(() => false),
  );

/** Remove the volume backups, then, only if all went, the destinations. */
const removeLeft = (left: Leftovers) =>
  Effect.gen(function* () {
    let removed = true;
    for (const id of left.volumeBackupIds) {
      if (!(yield* removeVolumeBackup(id))) removed = false;
    }
    // Deleting a destination deletes its volume backups without
    // cancelling their jobs, so it stays while one may be left.
    for (const id of left.destinationIds) {
      if (removed) yield* DestinationApi.remove(id).pipe(Effect.ignore);
      else yield* Effect.logWarning(`left destination ${id}: a volume backup is left`);
    }
  });

/**
 * Run `body` with each Compose it creates recorded in a fixture ledger as
 * its create answers, before its first deploy, with the server its row
 * names and that server's node, and its named volume: `<appName>_data`,
 * or for the Compose named `shadow.name`, `shadow.volume`, which its file
 * names. Then destroy the stack inside the same recording, whatever
 * `body` did, and remove what the test made through the API. Only once
 * the destroy succeeded is the ledger cleaned up: it reads each Compose's
 * containers where it was recorded, on the recorded node, and removes a
 * volume only once they are shown gone and while it carries its run label.
 */
const withLedger = <A, E, R, R2>(
  name: string,
  remote: RemoteServer,
  shadow: { readonly name: string; volume: string | undefined },
  left: Leftovers,
  destroy: Effect.Effect<unknown, unknown, R2>,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    const tracked = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          const response = await globalThis.fetch(input, init);
          if (procedure === "compose.create" && response.ok) {
            const row = (await response.clone().json()) as Record<string, unknown>;
            if (row.name === shadow.name) {
              if (shadow.volume === undefined || row.serverId != null) {
                throw new Error("The shadow Compose was made before its volume name was known.");
              }
              open.add({
                composes: [
                  {
                    composeId: String(row.composeId),
                    appName: String(row.appName),
                    environmentId: String(row.environmentId),
                    serverId: null,
                    volumes: [shadow.volume],
                    run: RUN,
                  },
                ],
              });
            } else {
              await recordComposeCreate(open, response, nodes, { keys: ["data"], run: RUN });
            }
          }
          return response;
        }),
      );
    const ran = yield* Effect.exit(tracked(body));
    const destroyed = yield* Effect.exit(tracked(destroy));
    yield* removeLeft(left);
    return yield* settleFixture(ran, destroyed, cleanLedger(open.path));
  });

/** Create a destination through the API, recorded in `left` once made. */
const createDestination = (keys: RemoteMinioKeys, endpoint: string, left: Leftovers) =>
  Effect.gen(function* () {
    const made = yield* DestinationApi.create({
      name: `${TEST_PREFIX}remote-volume-${randomUUID().slice(0, 6)}`,
      provider: "Minio",
      accessKey: keys.access,
      secretAccessKey: keys.secret,
      bucket: remoteMinio.BUCKET,
      region: REGION,
      endpoint,
    });
    left.destinationIds.add(made.destinationId);
    return made.destinationId;
  });

/** The ids of the volume backup's run rows. */
const runIds = (volumeBackupId: string) =>
  Effect.map(DeploymentApi.allByType("volumeBackup", volumeBackupId), (rows) =>
    rows.map((row) => row.deploymentId),
  );

test.provider(
  "tars a remote Compose volume on the server into a MinIO there, fails a run to a destination the server cannot reach, and never takes the Dokploy server's volume of the same name",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      const keys = remoteMinio.minioKeys();
      const left: Leftovers = { destinationIds: new Set(), volumeBackupIds: new Set() };
      const shadow = {
        name: `${TEST_PREFIX}remote-volume-shadow`,
        volume: undefined as string | undefined,
      };

      const base = Effect.gen(function* () {
        const project = yield* Project("RemoteVolumeProject", {
          name: `${TEST_PREFIX}remote-volume-project`,
        });
        const minio = yield* remoteMinio.Minio(
          project.defaultEnvironmentId,
          keys,
          remote.serverId,
          RUN,
        );
        const box = yield* Compose("Box", {
          name: `${TEST_PREFIX}remote-volume-box`,
          environmentId: project.defaultEnvironmentId,
          serverId: remote.serverId,
          composeFile: boxFile(KNOWN),
          rollout: { timeout: "3 minutes", settle: "3 seconds" },
        });
        return { project, minio, box };
      });
      // A Compose on the Dokploy server whose volume has the remote
      // volume's Docker name.
      const withShadow = (volumeName: string) =>
        Effect.gen(function* () {
          const deployed = yield* base;
          const panel = yield* Compose("Shadow", {
            name: shadow.name,
            environmentId: deployed.project.defaultEnvironmentId,
            composeFile: boxFile(PANEL, volumeName),
            rollout: { timeout: "3 minutes", settle: "3 seconds" },
          });
          return { ...deployed, panel };
        });
      const withBackup = (volumeName: string, destinationId: string) =>
        Effect.gen(function* () {
          const { box } = yield* withShadow(volumeName);
          const backup = yield* VolumeBackup("Data", {
            composeId: box.composeId,
            service: "box",
            volume: "data",
            deploymentId: box.deploymentId,
            destinationId: Destination.lookup({ destinationId }).destinationId,
            schedule: SCHEDULE,
          });
          return { box, backup };
        });

      yield* withLedger(
        "remote-volume-backup",
        remote,
        shadow,
        left,
        stack.destroy(),
        Effect.gen(function* () {
          const { box } = yield* stack.deploy(base);
          const volumeName = `${box.appName}_data`;
          expect(box).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
          yield* remoteMinio.startBucket(keys);

          // The same Docker name now exists on both hosts, each mounted by
          // a running service, and the Compose runs only on the server.
          shadow.volume = volumeName;
          yield* stack.deploy(withShadow(volumeName));
          expect((yield* volumeNames(DockerApi.LOCAL)).has(volumeName)).toBe(true);
          expect((yield* volumeNames(placement)).has(volumeName)).toBe(true);
          expect(yield* DockerApi.projectContainers(box.appName, DockerApi.LOCAL)).toHaveLength(0);

          // A destination the server cannot reach: nothing listens on the
          // discard port of its loopback. The run fails and says so.
          const unreachable = yield* createDestination(keys, "http://127.0.0.1:9", left);
          const first = yield* stack.deploy(withBackup(volumeName, unreachable));
          left.volumeBackupIds.add(first.backup.volumeBackupId);
          expect(first.backup).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            volumeName,
            enabled: true,
          });
          const failed = yield* failure(runVolumeBackup(first.backup));
          expect(failed).toMatchObject({
            _tag: "Dokploy.VolumeBackupRunFailed",
            volumeBackupId: first.backup.volumeBackupId,
          });
          expect((failed as { deploymentId?: string }).deploymentId).toBeDefined();

          // To MinIO on the server's loopback, the run uploads a tar of the
          // server's volume, with the server's file and not the Dokploy
          // server's.
          const reachable = yield* createDestination(keys, remoteMinio.endpointOf(keys), left);
          const { backup } = yield* stack.deploy(withBackup(volumeName, reachable));
          expect(backup.volumeBackupId).toBe(first.backup.volumeBackupId);
          const run = yield* runVolumeBackup(backup);
          expect(run.deploymentId).toBeDefined();
          const folder = `${box.appName}_box/${backup.prefix}/`;
          const tars = yield* listObjects(keys, remoteMinio.BUCKET, folder);
          expect(tars).toHaveLength(1);
          expect(tars[0]!.key).toMatch(new RegExp(`^${folder}${volumeName}-.+\\.tar$`));
          const names = tarNames(yield* getObject(keys, remoteMinio.BUCKET, tars[0]!.key));
          expect(names).toContain(`./${KNOWN}`);
          expect(names).not.toContain(`./${PANEL}`);

          // With the server's service stopped, the Dokploy server's running
          // service and its volume of the same name are not taken as the
          // mount: the run is refused before it is sent.
          yield* Dokploy.compose.stopCompose({ composeId: box.composeId });
          const runs = yield* runIds(backup.volumeBackupId);
          expect(yield* failure(runVolumeBackup(backup))).toMatchObject({
            _tag: "Dokploy.VolumeBackupNotMounted",
            volumeName,
          });
          expect(yield* runIds(backup.volumeBackupId)).toEqual(runs);
          expect((yield* listObjects(keys, remoteMinio.BUCKET, folder)).length).toBe(1);

          // Destroy disables and deletes the volume backup without reading
          // the server, and keeps the tar.
          yield* stack.destroy();
          expect(yield* failure(VolumeBackupApi.one(backup.volumeBackupId))).toMatchObject({
            _tag: "Dokploy.VolumeBackupNotFound",
          });
        }),
      );
    }),
  LIVE_TIMEOUT,
);
