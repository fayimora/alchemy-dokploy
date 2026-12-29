import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, References } from "effect";
import * as VolumeBackupApi from "../src/api/volumeBackup.ts";
import { against, failAgainst, fakeDokploy, fixtureReply, type Reply } from "./fakeDokploy.ts";
import {
  exportedWithValue,
  recordingLogger,
  recordingTracer,
  telemetryDebug,
} from "./telemetry.ts";

// Fixtures are under `probes/fixtures/backups/volume/`. They keep only some
// fields, so `full` adds the rest as the fixtures record them by type.
// `volumeBackups.one` nests the whole Compose; the test plants a canary in
// its env, its file, its webhook token and its environment's env.

const CANARY = "alchemy-test-volume-canary-5d08";

const fixture = (name: string) => fixtureReply(`backups/volume/${name}`);

const SERVICE_IDS = [
  "applicationId",
  "postgresId",
  "mysqlId",
  "mariadbId",
  "mongoId",
  "redisId",
  "libsqlId",
  "composeId",
];
const SERVICES = [
  "application",
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "redis",
  "libsql",
  "compose",
];

/** A volume backup row with every service id, and `extra` on top. */
const row = (body: any, extra: (row: any) => void = () => {}) => {
  const filled = structuredClone(body);
  for (const id of SERVICE_IDS) filled[id] ??= null;
  extra(filled);
  return filled;
};

const full = (reply: Reply, extra?: (row: any) => void): Reply => ({
  ...reply,
  body: Array.isArray(reply.body)
    ? reply.body.map((item) => row(item, extra))
    : row(reply.body, extra),
});

/** The Compose that `volumeBackups.one` nests, with a canary in each secret. */
const withCompose = (body: any) => {
  body.compose = {
    composeId: body.composeId,
    appName: "alchemy-test-backup-box-pxt2ax",
    serverId: null,
    env: `SECRET=${CANARY}`,
    composeFile: `services: { box: { environment: [ "TOKEN=${CANARY}" ] } }`,
    refreshToken: CANARY,
    environment: { env: `ENV=${CANARY}`, project: { env: `PROJECT=${CANARY}` } },
  };
  body.destination = {
    destinationId: body.destinationId,
    accessKey: CANARY,
    secretAccessKey: CANARY,
    encryptionEnabled: true,
    encryptionKey: CANARY,
  };
};

/**
 * A listed row: the columns the fixture's sample leaves out, with the
 * types it records, and each service nested as `{ <id>, appName, serverId }`
 * or `null`.
 */
const listed = (body: any) => {
  Object.assign(body, {
    appName: "volumeBackup-omitted-type-x1y2z3",
    turnOff: false,
    cronExpression: "0 0 1 1 *",
    keepLatestCount: null,
    destinationId: "enKBaON4IBF6WUs3o8jkO",
    ...body,
  });
  for (const service of SERVICES) body[service] ??= null;
  body.compose = { composeId: body.composeId, appName: body.compose.appName, serverId: null };
};

const EXPECTED = {
  volumeBackupId: "dT1r6YBIA-2UJx9THeDFD",
  name: "alchemy-test-backup-vb-compose",
  volumeName: "alchemy-test-backup-box-pxt2ax_data",
  prefix: "alchemy-test-backup-compose-bf0dae2d",
  serviceType: "compose",
  appName: "volumeBackup-connect-back-end-microchip-gy6gzw",
  serviceName: "box",
  turnOff: false,
  cronExpression: "0 0 1 1 *",
  keepLatestCount: null,
  enabled: false,
  applicationId: null,
  postgresId: null,
  mysqlId: null,
  mariadbId: null,
  mongoId: null,
  redisId: null,
  libsqlId: null,
  composeId: "qFeAgKco8ylYDssWfJo8i",
  destinationId: "enKBaON4IBF6WUs3o8jkO",
};

describe("volume backup reads", () => {
  it.effect("decodes a volume backup without the Compose it nests", () =>
    Effect.gen(function* () {
      const read = yield* against(
        "volumeBackups.one",
        full(fixture("volumeBackups.one"), withCompose),
        VolumeBackupApi.one("dT1r6YBIA-2UJx9THeDFD"),
      );
      expect(read).toEqual(EXPECTED);
      expect(JSON.stringify(read)).not.toContain("canary");
    }),
  );

  it.effect("reads a missing volume backup as VolumeBackupNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "volumeBackups.one",
        fixture("volumeBackups.one.after-delete"),
        VolumeBackupApi.one("gone"),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupNotFound",
        volumeBackupId: "gone",
      });
    }),
  );

  it.effect("lists a service's volume backups with the service's appName, by kind", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "volumeBackups.list": full(fixture("volumeBackups.list.compose"), listed),
      });
      const rows = yield* VolumeBackupApi.list("compose", "qFeAgKco8ylYDssWfJo8i").pipe(
        Effect.provide(fake.layer),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        volumeBackupId: "nLP5w-nI3wqvyoQ5CGwxR",
        serviceType: "application",
        compose: { appName: "alchemy-test-backup-box-pxt2ax", serverId: null },
        application: null,
      });
      const ids = yield* VolumeBackupApi.idsOf("redis", "rd-1").pipe(Effect.provide(fake.layer));
      expect(ids).toEqual(["nLP5w-nI3wqvyoQ5CGwxR"]);
      expect(fake.calls["volumeBackups.list"]).toBe(2);
    }),
  );

  it.effect.each([
    ["compose", "Dokploy.ComposeNotFound"],
    ["application", "Dokploy.ApplicationNotFound"],
    ["redis", "Dokploy.DatabaseNotFound"],
  ] as const)("reads a missing %s as %s", ([kind, tag]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "volumeBackups.list",
        {
          status: 404,
          body: {
            message: "Service not found",
            code: "NOT_FOUND",
            data: { code: "NOT_FOUND", httpStatus: 404, path: "volumeBackups.list" },
          },
        },
        VolumeBackupApi.idsOf(kind, "gone"),
      );
      expect(error._tag).toBe(tag);
    }),
  );
});

const write: VolumeBackupApi.VolumeBackupWrite = {
  name: "alchemy-test-backup-vb-compose",
  volumeName: "alchemy-test-backup-box-pxt2ax_data",
  prefix: "alchemy-test-backup-compose-bf0dae2d",
  serviceName: "box",
  cronExpression: "0 0 1 1 *",
  destinationId: "enKBaON4IBF6WUs3o8jkO",
  enabled: false,
};

describe("volume backup writes", () => {
  it.effect("creates a Compose volume backup that never stops the service or deletes a file", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "volumeBackups.create": full(fixture("volumeBackups.create.compose")),
      });
      const created = yield* VolumeBackupApi.create("qFeAgKco8ylYDssWfJo8i", write).pipe(
        Effect.provide(fake.layer),
      );
      expect(created).toEqual(EXPECTED);
      expect(fake.bodies["volumeBackups.create"]).toEqual([
        {
          ...write,
          serviceType: "compose",
          turnOff: false,
          keepLatestCount: null,
          composeId: "qFeAgKco8ylYDssWfJo8i",
        },
      ]);
    }),
  );

  it.effect("reads the create's refusals", () =>
    Effect.gen(function* () {
      const foreign = yield* failAgainst(
        "volumeBackups.create",
        fixture("volumeBackups.create.foreign-volume"),
        VolumeBackupApi.create("c-1", write),
      );
      expect(foreign).toMatchObject({
        _tag: "Dokploy.VolumeNotOwnedByService",
        volumeName: write.volumeName,
      });
      const noService = yield* failAgainst(
        "volumeBackups.create",
        fixture("volumeBackups.create.no-service"),
        VolumeBackupApi.create("c-1", write),
      );
      expect(noService._tag).toBe("Dokploy.VolumeBackupTargetRefused");
    }),
  );

  it.effect("updates every field with the same fixed ones; refusals and absence are typed", () =>
    Effect.gen(function* () {
      const fake = fakeDokploy({
        "volumeBackups.update": full(fixture("volumeBackups.update.enable")),
      });
      const updated = yield* VolumeBackupApi.update("dT1r6YBIA-2UJx9THeDFD", {
        ...write,
        enabled: true,
      }).pipe(Effect.provide(fake.layer));
      expect(updated.enabled).toBe(true);
      expect(fake.bodies["volumeBackups.update"]).toEqual([
        {
          ...write,
          enabled: true,
          serviceType: "compose",
          turnOff: false,
          keepLatestCount: null,
          volumeBackupId: "dT1r6YBIA-2UJx9THeDFD",
        },
      ]);
      const refused = yield* failAgainst(
        "volumeBackups.update",
        fixture("volumeBackups.update.partial"),
        VolumeBackupApi.update("dT1r6YBIA-2UJx9THeDFD", write),
      );
      expect(refused._tag).toBe("Dokploy.VolumeBackupInputRefused");
    }),
  );

  it.effect("deletes a volume backup; a missing one is VolumeBackupNotFound", () =>
    Effect.gen(function* () {
      yield* against(
        "volumeBackups.delete",
        fixture("volumeBackups.delete.enabled"),
        VolumeBackupApi.remove("dT1r6YBIA-2UJx9THeDFD"),
      );
      const error = yield* failAgainst(
        "volumeBackups.delete",
        {
          status: 404,
          body: {
            message: "Volume backup not found",
            code: "NOT_FOUND",
            data: { code: "NOT_FOUND", httpStatus: 404, path: "volumeBackups.delete" },
          },
        },
        VolumeBackupApi.remove("gone"),
      );
      expect(error._tag).toBe("Dokploy.VolumeBackupNotFound");
    }),
  );
});

describe("secrets in logs and spans", () => {
  it.effect("neither logs nor traces the nested Compose's env, file or token", () =>
    Effect.gen(function* () {
      const { logger, logged } = recordingLogger();
      const debug = Layer.mergeAll(
        fakeDokploy({
          "volumeBackups.one": full(fixture("volumeBackups.one"), withCompose),
        }).layer,
        Logger.layer([logger]),
        Layer.succeed(References.MinimumLogLevel, "Debug"),
        yield* telemetryDebug,
      );
      const traced = recordingTracer();
      const read = yield* Effect.exit(
        VolumeBackupApi.one("dT1r6YBIA-2UJx9THeDFD").pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(debug),
        ),
      );
      expect(read._tag).toBe("Success");
      expect(JSON.stringify(read)).not.toContain("canary");
      expect(logged.some((line) => line.includes(CANARY))).toBe(false);
      expect(traced.spans.some((span) => exportedWithValue(span).includes(CANARY))).toBe(false);
      expect(traced.spans.map((span) => span.name)).toContain("Dokploy.volumeBackups.one");
    }),
  );
});
