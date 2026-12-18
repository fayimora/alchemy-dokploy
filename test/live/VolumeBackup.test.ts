import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect, Schedule } from "effect";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DestinationApi from "../../src/api/destination.ts";
import * as VolumeBackupApi from "../../src/api/volumeBackup.ts";
import { Compose } from "../../src/Compose.ts";
import { Destination } from "../../src/Destination.ts";
import { Project } from "../../src/Project.ts";
import { VolumeBackup } from "../../src/VolumeBackup.ts";
import { failure, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import { BUCKET, endpointOf, Minio, minioKeys, startBucket, type MinioKeys } from "./minio.ts";
import { backupPath, getObject, listObjects, REGION } from "./s3.ts";

const { test } = liveTest();

const KNOWN = `${TEST_PREFIX}known.txt`;

/**
 * A Compose whose `box` service writes {@link KNOWN} into its named volume
 * `data`, and that declares `external`, MinIO's data volume, as external,
 * mounted by no service.
 */
const boxFile = (external: string) =>
  [
    "services:",
    "  box:",
    "    image: busybox:1.37",
    `    command: ["sh", "-c", "echo ${TEST_PREFIX}volume > /data/${KNOWN}; trap 'exit 0' TERM; sleep 86400 & wait"]`,
    "    volumes:",
    "      - data:/data",
    "volumes:",
    "  data: {}",
    "  outside:",
    "    external: true",
    `    name: ${external}`,
    "",
  ].join("\n");

/** Create the test's destination through the API, once MinIO serves its bucket. */
const createDestination = (keys: MinioKeys) =>
  Effect.gen(function* () {
    yield* startBucket(keys);
    const made = yield* DestinationApi.create({
      name: `${TEST_PREFIX}volume-destination`,
      provider: "Minio",
      accessKey: keys.access,
      secretAccessKey: keys.secret,
      bucket: BUCKET,
      region: REGION,
      endpoint: endpointOf(keys),
    });
    return made.destinationId;
  });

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

/** What a test leaves once its stack is destroyed: the destination, volume backups and volumes. */
interface Leftovers {
  destinationId?: string;
  /** The volume backups the test deployed, by id. */
  volumeBackupIds: Set<string>;
  box?: { readonly appName: string };
  minio?: string;
}

/** Whether a read shows the volume backup gone. */
const isGone = (volumeBackupId: string) =>
  VolumeBackupApi.one(volumeBackupId).pipe(
    Effect.as(false),
    Effect.catchTag("Dokploy.VolumeBackupNotFound", () => Effect.succeed(true)),
  );

/**
 * Disable a volume backup the test made and, once the disable succeeded
 * and a read shows it disabled, delete it. Dokploy's delete leaves an
 * enabled volume backup's job running, so a row whose disable is not
 * confirmed is left, with a warning. Answers whether a read shows it gone.
 */
const removeVolumeBackup = (volumeBackupId: string) =>
  Effect.gen(function* () {
    if (yield* isGone(volumeBackupId)) return true;
    const row = yield* VolumeBackupApi.one(volumeBackupId);
    yield* VolumeBackupApi.update(volumeBackupId, {
      name: row.name,
      volumeName: row.volumeName,
      prefix: row.prefix,
      serviceName: row.serviceName ?? "",
      cronExpression: row.cronExpression,
      destinationId: row.destinationId,
      enabled: false,
    });
    if ((yield* VolumeBackupApi.one(volumeBackupId)).enabled !== false) {
      yield* Effect.logWarning(`left volume backup ${volumeBackupId}: disable not confirmed`);
      return false;
    }
    yield* VolumeBackupApi.remove(volumeBackupId);
    return yield* isGone(volumeBackupId);
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning(`left volume backup ${volumeBackupId}: ${error._tag}`),
    ),
    Effect.orElseSucceed(() => false),
  );

const removeLeft = (left: Leftovers) =>
  Effect.gen(function* () {
    let removed = true;
    for (const volumeBackupId of left.volumeBackupIds) {
      if (!(yield* removeVolumeBackup(volumeBackupId))) removed = false;
    }
    // Deleting the destination deletes its volume backups without
    // cancelling their jobs, so it stays while one may be left.
    if (left.destinationId !== undefined && removed) {
      yield* DestinationApi.remove(left.destinationId).pipe(Effect.ignore);
    } else if (left.destinationId !== undefined) {
      yield* Effect.logWarning(`left destination ${left.destinationId}: a volume backup is left`);
    }
    for (const volume of [
      left.box && `${left.box.appName}_data`,
      left.minio && `${left.minio}_data`,
    ]) {
      if (volume === undefined) continue;
      yield* DokployDockerVolume.removeDockerVolume({ volumeName: volume }).pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
        Effect.ignore,
      );
    }
  });

/** The ids of the volume backup's run rows. */
const runIds = (volumeBackupId: string) =>
  Effect.map(DeploymentApi.allByType("volumeBackup", volumeBackupId), (rows) =>
    rows.map((row) => row.deploymentId),
  );

/** Wait up to `seconds` for the folder to hold more than `count` objects. */
const awaitObjects = (keys: MinioKeys, folder: string, count: number, seconds: number) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < seconds; waited += 3) {
      const objects = yield* listObjects(keys, BUCKET, folder);
      if (objects.length > count) return objects;
      yield* Effect.sleep("3 seconds");
    }
    return yield* listObjects(keys, BUCKET, folder);
  });

test.provider(
  "tars a Compose volume to MinIO on its cron, stops when disabled, and keeps the tars on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const keys = minioKeys();
      const left: Leftovers = { volumeBackupIds: new Set() };
      const base = Effect.gen(function* () {
        const project = yield* Project("VolumeProject", { name: `${TEST_PREFIX}volume-project` });
        const minio = yield* Minio(project.defaultEnvironmentId, keys);
        return { project, minio };
      });
      const withBox = (external: string) =>
        Effect.gen(function* () {
          const { project, minio } = yield* base;
          const box = yield* Compose("Box", {
            name: `${TEST_PREFIX}volume-box`,
            environmentId: project.defaultEnvironmentId,
            composeFile: boxFile(external),
            rollout: { timeout: "3 minutes", settle: "3 seconds" },
          });
          return { minio, box };
        });
      const prefix = `${TEST_PREFIX}prefix/volumes`;
      const withBackup = (
        external: string,
        destinationId: string,
        volume: string,
        enabled = true,
      ) =>
        Effect.gen(function* () {
          const { box } = yield* withBox(external);
          const backup = yield* VolumeBackup("Data", {
            composeId: box.composeId,
            service: "box",
            volume,
            deploymentId: box.deploymentId,
            destinationId: Destination.lookup({ destinationId }).destinationId,
            schedule: "* * * * *",
            prefix,
            enabled,
          });
          return { box, backup };
        });
      yield* Effect.gen(function* () {
        const { minio } = yield* stack.deploy(base);
        left.minio = minio.appName;
        const external = `${minio.appName}_data`;
        const destinationId = yield* createDestination(keys);
        left.destinationId = destinationId;
        const { box } = yield* stack.deploy(withBox(external));
        left.box = { appName: box.appName };

        // A volume the file does not declare, or declares external, is
        // refused before any write.
        const undeclared = yield* failure(
          stack.deploy(withBackup(external, destinationId, "nope")),
        );
        expect(undeclared).toMatchObject({
          _tag: "Dokploy.VolumeBackupVolumeUndeclared",
          reason: "volume",
        });
        const outside = yield* failure(
          stack.deploy(withBackup(external, destinationId, "outside")),
        );
        expect(outside).toMatchObject({
          _tag: "Dokploy.VolumeBackupVolumeUndeclared",
          reason: "external",
        });
        expect(yield* VolumeBackupApi.list("compose", box.composeId)).toEqual([]);

        // On `* * * * *` a tar of the volume, holding the known file,
        // reaches the folder.
        const data = "data";
        const { backup } = yield* stack.deploy(withBackup(external, destinationId, data));
        left.volumeBackupIds.add(backup.volumeBackupId);
        expect(backup.prefix).toBe(prefix);
        expect(yield* VolumeBackupApi.one(backup.volumeBackupId)).toMatchObject({
          name: backup.markerValue,
          enabled: true,
          serviceType: "compose",
          turnOff: false,
          keepLatestCount: null,
          prefix: backup.prefix,
        });
        const { folder } = backupPath(`${box.appName}_box`, backup.prefix);
        const tars = yield* awaitObjects(keys, folder, 0, 120);
        expect(tars.length).toBeGreaterThan(0);
        expect(tars[0]!.key).toMatch(new RegExp(`^${folder}${box.appName}_data-.+\\.tar$`));
        const names = tarNames(yield* getObject(keys, BUCKET, tars[0]!.key));
        expect(names).toContain(`./${KNOWN}`);

        // Disabled, it runs and uploads nothing more over a whole tick: a run
        // already going may finish in the first seconds.
        yield* stack.deploy(withBackup(external, destinationId, data, false));
        expect((yield* VolumeBackupApi.one(backup.volumeBackupId)).enabled).toBe(false);
        yield* Effect.sleep("15 seconds");
        const runs = yield* runIds(backup.volumeBackupId);
        const settled = (yield* listObjects(keys, BUCKET, folder)).length;
        const later = yield* awaitObjects(keys, folder, settled, 75);
        expect(later).toHaveLength(settled);
        expect(yield* runIds(backup.volumeBackupId)).toEqual(runs);

        // Without the volume backup, enabled again first, its row goes and
        // every tar it uploaded stays.
        yield* stack.deploy(withBackup(external, destinationId, data));
        const before = (yield* listObjects(keys, BUCKET, folder)).map((object) => object.key);
        yield* stack.deploy(withBox(external));
        const gone = yield* failure(VolumeBackupApi.one(backup.volumeBackupId));
        expect(gone).toMatchObject({ _tag: "Dokploy.VolumeBackupNotFound" });
        const after = (yield* listObjects(keys, BUCKET, folder)).map((object) => object.key);
        expect(after).toEqual(expect.arrayContaining(before));
        yield* stack.destroy();
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            yield* removeLeft(left);
          }),
        ),
      );
    }),
  { timeout: 900_000 },
);
