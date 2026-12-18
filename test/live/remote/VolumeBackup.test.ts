import { randomBytes, randomUUID } from "node:crypto";
import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DestinationApi from "../../../src/api/destination.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import * as VolumeBackupApi from "../../../src/api/volumeBackup.ts";
import { Compose } from "../../../src/Compose.ts";
import { Destination } from "../../../src/Destination.ts";
import { Project } from "../../../src/Project.ts";
import { runVolumeBackup, VolumeBackup } from "../../../src/VolumeBackup.ts";
import {
  cleanLedgerAndDestinations,
  failure,
  liveTest,
  openLedger,
  TEST_PREFIX,
} from "../helpers.ts";
import {
  recordComposeCreate,
  recordVolumeBackupAttempt,
  recordVolumeBackupCreate,
  type RemoteServer,
  settleFixture,
  VOLUME_RUN_LABEL,
} from "../ledger.ts";
import { backupPath, getObject, listObjects, REGION } from "../s3.ts";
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
    DokployDockerVolume.getDockerVolumes({ ...DockerApi.serverField(placement) }),
    (lines: unknown) =>
      new Set(
        (Array.isArray(lines) ? lines : []).flatMap((line: { readonly Name?: unknown }) =>
          typeof line?.Name === "string" ? [line.Name] : [],
        ),
      ),
  );

/** What the test makes outside its stack: destinations, made through the API. */
interface Leftovers {
  readonly destinationIds: Set<string>;
}

/**
 * Run `body` with each Compose it creates recorded in a fixture ledger as
 * its create answers, before its first deploy, with the server its row
 * names and that server's node, and its named volume: `<appName>_data`,
 * or for the Compose named `shadow.name`, `shadow.volume`, which its file
 * names. Each volume backup create for a recorded Compose has its token
 * recorded against it before it is sent, and the volume backup it makes
 * is recorded against it as the create answers, or as the provider finds
 * it by that token after a lost answer, before it is enabled. Then
 * destroy the stack inside the same recording, whatever `body` did. Only
 * once the destroy succeeded is anything else removed: the recorded volume
 * backups, each disabled, shown disabled, deleted and shown gone, and no
 * other left on a recorded Compose; then the destinations the test made
 * through the API, shown gone; then the ledger is cleaned up, which reads
 * each Compose's containers where it was recorded, on the recorded node,
 * and removes a volume only once they are shown gone and while it carries
 * its run label. A step that fails stops the ones after it, and the ledger
 * is kept.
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
          // The create token is recorded before the create is sent, so a
          // stop after a create whose answer is lost leaves no row the
          // cleanup does not know.
          recordVolumeBackupAttempt(open, procedure, init?.body);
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
          await recordVolumeBackupCreate(open, procedure, response);
          return response;
        }),
      );
    const ran = yield* Effect.exit(tracked(body));
    const destroyed = yield* Effect.exit(tracked(destroy));
    return yield* settleFixture(
      ran,
      destroyed,
      cleanLedgerAndDestinations(open.path, left.destinationIds),
    );
  });

/** Create a destination through the API, recorded in `left` once made. */
const createDestination = (keys: RemoteMinioKeys, endpoint: string, left: Leftovers) =>
  Effect.gen(function* () {
    const made = yield* DestinationApi.create({
      name: `${TEST_PREFIX}remote-volume-${randomUUID().slice(0, 6)}`,
      provider: "Minio",
      accessKey: keys.access,
      secretAccessKey: keys.secret,
      bucket: remoteMinio.bucket,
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
  "tars a remote Compose volume on the server into a MinIO there, fails a run to a destination that refuses its keys, and never takes the Dokploy server's volume of the same name",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      const keys = remoteMinio.keys(RUN);
      const left: Leftovers = { destinationIds: new Set() };
      const shadow = {
        name: `${TEST_PREFIX}remote-volume-shadow`,
        volume: undefined as string | undefined,
      };

      const base = Effect.gen(function* () {
        const project = yield* Project("RemoteVolumeProject", {
          name: `${TEST_PREFIX}remote-volume-project`,
        });
        const minio = yield* remoteMinio.Minio(project.defaultEnvironmentId, remote.serverId, keys);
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

          // A destination that refuses the run: the server's MinIO with a
          // wrong secret answers at once, where a closed port keeps rclone
          // retrying past the run's ten minutes. The run fails and says so.
          const refused = { ...keys, secret: Redacted.make(randomBytes(18).toString("hex")) };
          const unreachable = yield* createDestination(refused, remoteMinio.endpoint, left);
          const first = yield* stack.deploy(withBackup(volumeName, unreachable));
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
          const reachable = yield* createDestination(keys, remoteMinio.endpoint, left);
          const { backup } = yield* stack.deploy(withBackup(volumeName, reachable));
          expect(backup.volumeBackupId).toBe(first.backup.volumeBackupId);
          const run = yield* runVolumeBackup(backup);
          expect(run.deploymentId).toBeDefined();
          const { folder } = backupPath(`${box.appName}_box`, backup.prefix);
          const tars = yield* listObjects(keys, remoteMinio.bucket, folder);
          expect(tars).toHaveLength(1);
          expect(tars[0]!.key).toMatch(new RegExp(`^${folder}${volumeName}-.+\\.tar$`));
          const names = tarNames(yield* getObject(keys, remoteMinio.bucket, tars[0]!.key));
          expect(names).toContain(`./${KNOWN}`);
          expect(names).not.toContain(`./${PANEL}`);

          // With the server's service stopped, the Dokploy server's running
          // service and its volume of the same name are not taken as the
          // mount: the run is refused before it is sent.
          yield* DokployCompose.stopCompose({ composeId: box.composeId });
          const runs = yield* runIds(backup.volumeBackupId);
          expect(yield* failure(runVolumeBackup(backup))).toMatchObject({
            _tag: "Dokploy.VolumeBackupNotMounted",
            volumeName,
          });
          expect(yield* runIds(backup.volumeBackupId)).toEqual(runs);
          expect((yield* listObjects(keys, remoteMinio.bucket, folder)).length).toBe(1);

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
