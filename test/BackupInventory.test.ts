import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { storageOf } from "../src/internal/BackupFolder.ts";
import { readInventory } from "../src/internal/BackupInventory.ts";
import { fakeDokploy, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { ok } from "./recordingDokploy.ts";

// The organization-wide read of backups and volume backups, against a fake
// Dokploy with one environment holding a Postgres, a Redis, a Compose and an
// application. The rows carry canaries where Dokploy sends secrets.

const CANARY = "alchemy-test-inventory-canary-0e4f";

const ENDPOINT = "http://minio.invalid:9000";
const KEY = storageOf({ endpoint: ENDPOINT, bucket: "alchemy-test-bucket" }).key;

const environment = (lists: Partial<Record<string, Array<string>>>) => ({
  environmentId: "e1",
  name: "production",
  ...Object.fromEntries(
    WORKLOAD_LISTS.map((list) => [
      list,
      (lists[list] ?? []).map((id) => ({
        [`${list === "applications" ? "application" : list}Id`]: id,
      })),
    ]),
  ),
});

const backup = (
  backupId: string,
  prefix: string,
  serviceName: string | null = null,
  keepLatestCount: number | null = null,
) => ({
  backupId,
  customName: null,
  prefix,
  enabled: true,
  keepLatestCount,
  destinationId: "dest-1",
  serviceName,
  metadata: { postgres: { databasePassword: CANARY } },
  destination: { destinationId: "dest-1", additionalFlags: [`--token=${CANARY}`] },
});

const volumeRow = (volumeBackupId: string, prefix: string, service: Record<string, unknown>) => ({
  volumeBackupId,
  name: volumeBackupId,
  volumeName: "data",
  prefix,
  serviceType: "application",
  appName: `volumeBackup-${volumeBackupId}`,
  serviceName: null,
  turnOff: false,
  cronExpression: "0 0 * * *",
  keepLatestCount: null,
  enabled: true,
  applicationId: null,
  postgresId: null,
  mysqlId: null,
  mariadbId: null,
  mongoId: null,
  redisId: null,
  libsqlId: null,
  composeId: null,
  destinationId: "dest-1",
  application: null,
  postgres: null,
  mysql: null,
  mariadb: null,
  mongo: null,
  redis: null,
  libsql: null,
  compose: null,
  ...service,
});

const routes = (change: Record<string, Reply | ((url: URL) => Reply)> = {}) => ({
  "user.get": ok({ organizationId: "org-1", role: "admin" }),
  "project.all": ok([
    {
      projectId: "p1",
      env: `PROJECT=${CANARY}`,
      environments: [
        environment({
          postgres: ["pg-1"],
          redis: ["rd-1"],
          compose: ["c-1"],
          applications: ["a-1"],
        }),
      ],
    },
  ]),
  "postgres.one": ok({
    postgresId: "pg-1",
    appName: "db-x1y2z3",
    serverId: null,
    labelsSwarm: null,
    databaseName: "app",
    databasePassword: CANARY,
    environment: { project: { organizationId: "org-1" } },
    backups: [backup("b-pg", "nightly", null, 2)],
  }),
  "compose.one": ok({
    composeId: "c-1",
    appName: "box-x1y2z3",
    env: `SECRET=${CANARY}`,
    backups: [backup("b-compose", "/dumps/", "db")],
  }),
  "volumeBackups.list": (url: URL) => {
    const kind = url.searchParams.get("volumeBackupType");
    if (kind === "compose") {
      return ok([
        volumeRow("vb-compose", "vols", {
          composeId: "c-1",
          serviceName: "web",
          compose: { composeId: "c-1", appName: "box-x1y2z3", serverId: null },
        }),
      ]);
    }
    if (kind === "redis") {
      return ok([
        volumeRow("vb-redis", "", {
          keepLatestCount: 4,
          redisId: "rd-1",
          redis: { redisId: "rd-1", appName: "cache-x1y2z3", serverId: null },
        }),
      ]);
    }
    return ok([]);
  },
  "user.getBackups": ok({
    id: "u1",
    apiKeys: [{ key: CANARY }],
    backups: [
      {
        backupId: "b-web",
        appName: "webserver-x1y2z3",
        prefix: "panel",
        keepLatestCount: 7,
        destinationId: "dest-1",
        destination: {
          accessKey: CANARY,
          secretAccessKey: CANARY,
          additionalFlags: [`--token=${CANARY}`],
          endpoint: `http://user:${CANARY}@minio.invalid:9000`,
          bucket: "alchemy-test-bucket",
        },
      },
    ],
  }),
  "destination.all": ok([
    {
      destinationId: "dest-1",
      name: "d",
      provider: "Minio",
      accessKey: CANARY,
      secretAccessKey: CANARY,
      bucket: "alchemy-test-bucket",
      region: "us-east-1",
      endpoint: `http://user:${CANARY}@MINIO.invalid:9000/`,
      additionalFlags: [],
      organizationId: "org-1",
    },
  ]),
  ...change,
});

const run = (
  change?: Parameters<typeof routes>[0],
  layout: "service-first" | "prefix-first" = "service-first",
) => {
  const fake = fakeDokploy(routes(change));
  return { fake, read: readInventory(layout).pipe(Effect.provide(fake.layer)) };
};

describe("readInventory", () => {
  it.effect("puts the prefix first for every kind of backup from v0.31.8", () =>
    Effect.gen(function* () {
      const rows = yield* run(undefined, "prefix-first").read;
      expect(rows.map((row) => row.folder.path)).toEqual([
        "nightly/db-x1y2z3/",
        "dumps/box-x1y2z3_db/",
        "vols/box-x1y2z3_web/",
        "cache-x1y2z3/",
        "panel/webserver-x1y2z3/",
      ]);
    }),
  );

  it.effect("reads every backup and volume backup with its folder and storage", () =>
    Effect.gen(function* () {
      const { read } = run();
      const rows = yield* read;
      expect(rows).toEqual([
        {
          kind: "backup",
          id: "b-pg",
          destinationId: "dest-1",
          folder: { path: "db-x1y2z3/nightly/", unbounded: false },
          keepLatestCount: 2,
          bucketKey: KEY,
        },
        {
          kind: "backup",
          id: "b-compose",
          destinationId: "dest-1",
          folder: { path: "box-x1y2z3_db/dumps/", unbounded: false },
          keepLatestCount: null,
          bucketKey: KEY,
        },
        {
          kind: "volume-backup",
          id: "vb-compose",
          destinationId: "dest-1",
          folder: { path: "box-x1y2z3_web/vols/", unbounded: false },
          volumeName: "data",
          keepLatestCount: null,
          bucketKey: KEY,
        },
        {
          kind: "volume-backup",
          id: "vb-redis",
          destinationId: "dest-1",
          folder: { path: "cache-x1y2z3/", unbounded: false },
          volumeName: "data",
          keepLatestCount: 4,
          bucketKey: KEY,
        },
        {
          kind: "backup",
          id: "b-web",
          destinationId: "dest-1",
          folder: { path: "webserver-x1y2z3/panel/", unbounded: false },
          keepLatestCount: 7,
          bucketKey: KEY,
        },
      ]);
      expect(JSON.stringify(rows)).not.toContain("canary");
    }),
  );

  it.effect(
    "refuses a key that is neither an owner's nor an admin's, before reading anything else",
    () =>
      Effect.gen(function* () {
        const { fake, read } = run({ "user.get": ok({ organizationId: "org-1", role: "member" }) });
        const error = yield* Effect.flip(read);
        expect(error).toMatchObject({ _tag: "Dokploy.BackupInventoryIncomplete", reason: "role" });
        expect(Object.keys(fake.calls)).toEqual(["user.get"]);
      }),
  );

  it.effect("reads an owner's key", () =>
    Effect.gen(function* () {
      const { read } = run({ "user.get": ok({ organizationId: "org-1", role: "owner" }) });
      expect(yield* read).toHaveLength(5);
    }),
  );

  it.effect("skips a service deleted after the project list, with the backups it took along", () =>
    Effect.gen(function* () {
      const { read } = run({
        "postgres.one": refusal("postgres.one", 404, "Service not found"),
        "compose.one": refusal("compose.one", 404, "Service not found"),
        "volumeBackups.list": refusal("volumeBackups.list", 404, "Service not found"),
      });
      expect((yield* read).map((row) => row.id)).toEqual(["b-web"]);
    }),
  );

  it.effect("puts the path a bucket field names before every folder of its destination", () =>
    Effect.gen(function* () {
      const listed = routes()["destination.all"] as Reply;
      const { read } = run({
        "destination.all": ok(
          (listed.body as Array<object>).map((row) => ({
            ...row,
            bucket: "alchemy-test-bucket/nested",
          })),
        ),
      });
      const rows = yield* read;
      expect(rows.map((row) => [row.bucketKey, row.folder.path])).toEqual([
        [KEY, "nested/db-x1y2z3/nightly/"],
        [KEY, "nested/box-x1y2z3_db/dumps/"],
        [KEY, "nested/box-x1y2z3_web/vols/"],
        [KEY, "nested/cache-x1y2z3/"],
        // The web-server backup reads the destination it nests.
        [KEY, "webserver-x1y2z3/panel/"],
      ]);
    }),
  );

  it.effect("reads a web-server backup's storage from the destination it nests", () =>
    Effect.gen(function* () {
      // The user's web-server backup of another organization, whose
      // destination `destination.all` does not list.
      const { read } = run({
        "user.getBackups": ok({
          backups: [
            {
              backupId: "b-web-elsewhere",
              appName: "webserver-elsewhere",
              prefix: "/",
              keepLatestCount: 1,
              destinationId: "dest-org-2",
              destination: {
                destinationId: "dest-org-2",
                accessKey: CANARY,
                endpoint: "HTTP://MINIO.invalid:9000/",
                bucket: "alchemy-test-bucket/panel",
                organizationId: "org-2",
              },
            },
          ],
        }),
      });
      const rows = yield* read;
      expect(rows.at(-1)).toEqual({
        kind: "backup",
        id: "b-web-elsewhere",
        destinationId: "dest-org-2",
        folder: { path: "panel/webserver-elsewhere/", unbounded: false },
        keepLatestCount: 1,
        bucketKey: KEY,
      });
      expect(JSON.stringify(rows)).not.toContain("canary");
    }),
  );

  it.effect("fails when a backup names a destination the organization does not list", () =>
    Effect.gen(function* () {
      const { read } = run({ "destination.all": ok([]) });
      const error = yield* Effect.flip(read);
      expect(error).toMatchObject({
        _tag: "Dokploy.BackupInventoryIncomplete",
        reason: "destination",
      });
    }),
  );

  it.effect("fails on any other refusal of a read, rather than leave a row out", () =>
    Effect.gen(function* () {
      const { read } = run({ "user.getBackups": fixtureReply("project.all.invalid-key") });
      const error = yield* Effect.flip(read);
      expect(error._tag).not.toBe("Dokploy.BackupInventoryIncomplete");
    }),
  );
});
