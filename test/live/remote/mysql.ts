import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { clientErrorField, failure, liveTest } from "../helpers.ts";
import { databaseId, mysqlFixture, password, type MysqlEngine } from "../mysql.ts";
import {
  expectNewTask,
  guardRemote,
  runningTask,
  withLedger,
  type DatabaseService,
} from "./fixtures.ts";

const resolved = (placement: DockerApi.Placement, service: DatabaseService) =>
  Effect.map(
    DockerApi.resolveService({ ...service, neverDeployed: false }, placement),
    (resolution) => resolution._tag,
  );

export function remoteMysqlLiveTest(engine: MysqlEngine) {
  const { test } = liveTest();
  // ScratchStack.deploy, plan and destroy expose `any` errors in @alchemy.run/test.
  /* oxlint-disable effecttsgo/any-unknown-in-error-context */
  test.provider(
    `runs ${engine} on the server: keeps a row across a redeploy for root and the user, rotates the user's password, refuses a move and keeps the volume on destroy`,
    (stack) =>
      Effect.gen(function* () {
        const { remote, placement } = yield* guardRemote;
        const { db, port, query, queryOnce } = mysqlFixture(engine, remote.serverId);
        yield* withLedger(
          `remote-${engine}`,
          remote,
          stack.destroy(),
          Effect.gen(function* () {
            const rootPassword = password();
            const first = password();
            const second = password();
            const database = yield* stack.deploy(db({ password: first, rootPassword }));
            expect(database).toMatchObject({
              serverId: remote.serverId,
              nodeId: remote.nodeId,
              externalPort: port,
              claimed: true,
              adopted: false,
            });
            const service = {
              applicationId: databaseId(database),
              appName: database.appName,
              workload: engine,
            };
            // The service runs on the server's Swarm, not the panel's.
            expect(yield* resolved(placement, service)).toBe("Found");
            expect(yield* resolved(DockerApi.LOCAL, service)).toBe("Absent");

            // The published port is the server's.
            yield* query(first, "create table notes (body text)");
            yield* query(first, "insert into notes values ('kept')");

            // A new env is a new task of the same service on the same
            // volume: the data is read through a task the deploy made.
            const { task: before } = yield* runningTask(service, placement);
            const redeployed = yield* stack.deploy(
              db({ password: first, rootPassword, env: { TZ: "UTC" } }),
            );
            expect(redeployed.serviceId).toBe(database.serviceId);
            expect(redeployed.envRevision).not.toBe(database.envRevision);
            yield* expectNewTask(service, placement, before);
            expect(yield* query(first, "select body from notes")).toEqual([{ body: "kept" }]);
            expect(yield* query(rootPassword, "select body from notes", "root")).toEqual([
              { body: "kept" },
            ]);

            // The user's password changes inside the database on the server;
            // root's stays.
            const rotated = (change: { serverId?: string } = {}) =>
              db({ password: second, rootPassword, env: { TZ: "UTC" }, ...change });
            yield* stack.deploy(rotated());
            expect(yield* query(second, "select body from notes")).toEqual([{ body: "kept" }]);
            expect(yield* clientErrorField(queryOnce(first, "select 1"), "code")).toBe(
              "ER_ACCESS_DENIED_ERROR",
            );
            expect(yield* queryOnce(rootPassword, "select 1 as one", "root")).toEqual([{ one: 1 }]);

            // A second deploy sends nothing, and a changed serverId fails the plan.
            expect((yield* stack.plan(rotated())).resources.Db?.action).toBe("noop");
            expect(
              yield* failure(stack.plan(rotated({ serverId: "alchemy-test-other-server" }))),
            ).toMatchObject({ _tag: "Dokploy.DatabaseReplacementRefused", reason: "server" });

            // Destroy proves the service gone from the server and keeps the
            // volume there, with its files. The ledger's cleanup removes it.
            yield* stack.destroy();
            expect(yield* failure(DatabaseApi.one(engine, service.applicationId))).toMatchObject({
              _tag: "Dokploy.DatabaseNotFound",
            });
            expect(yield* resolved(placement, service)).toBe("Absent");
            const files = yield* DokployDockerVolume.listDockerVolumeFiles({
              volumeName: `${database.appName}-data`,
              path: "/",
              serverId: remote.serverId,
            });
            expect(Array.isArray(files) && files.length > 0).toBe(true);
          }),
        );
      }),
    { timeout: 600_000 },
  );
  /* oxlint-enable effecttsgo/any-unknown-in-error-context */
}
