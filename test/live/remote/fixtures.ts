import { randomUUID } from "node:crypto";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { cleanLedger, openLedger } from "../helpers.ts";
import {
  noteBackupCreate,
  noteProjectCreate,
  recordApplicationCreate,
  recordBackups,
  recordCertificateCreate,
  recordComposeCreate,
  recordCreate,
  type RemoteServer,
  sendCertificateRemove,
  settleFixture,
  withheldRemove,
} from "../ledger.ts";

/** The remote test server, checked against the panel and its Swarm, as a placement. */
export const guardRemote = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  const remote = yield* Effect.tryPromise({
    try: () => assertRemoteTarget({ url: config.url, apiKey: Redacted.value(config.apiKey) }),
    catch: (cause) =>
      cause instanceof TestTargetRefused
        ? cause
        : new TestTargetRefused({ message: "The remote target check could not run." }),
  });
  return { remote, placement: DockerApi.onServer(remote.serverId, remote.nodeId) };
});

/** A database's Swarm service, as the provider resolves it. */
export interface DatabaseService {
  /** The database's id. */
  readonly applicationId: string;
  readonly appName: string;
  readonly workload: DockerApi.Workload;
}

/** The running task of a database's service, with the generation it runs. */
export interface RunningTask {
  readonly taskId: string;
  /** The full id of the service the task belongs to. */
  readonly serviceId: string;
  /** The service's `ForceUpdate` when Swarm made the task. */
  readonly forceUpdate: number;
}

/**
 * The one running task of the service `appName` on `placement`, read
 * from Swarm, and the service's `ForceUpdate` now. A deploy sets a new
 * `ForceUpdate`, so a task made by it runs the service's current one.
 */
export const runningTask = (database: DatabaseService, placement: DockerApi.Placement) =>
  Effect.gen(function* () {
    const running = (yield* DockerApi.tasks(database.appName, placement)).filter(
      (task) => task.desired === "running" && task.state === "running",
    );
    expect(running).toHaveLength(1);
    const spec = yield* DockerApi.taskSpec(running[0]!.taskId, placement);
    expect(spec).toBeDefined();
    const service = yield* DockerApi.resolveService(
      { ...database, neverDeployed: false },
      placement,
    );
    expect(service._tag).toBe("Found");
    return {
      task: { taskId: spec!.taskId, serviceId: spec!.serviceId, forceUpdate: spec!.forceUpdate },
      serviceForceUpdate: service._tag === "Found" ? service.service.forceUpdate : undefined,
    };
  });

/**
 * Check that the deploy between `before` and now replaced the running
 * task of the same service with one of the service's current generation,
 * so data read next is read through a new task.
 */
export const expectNewTask = (
  database: DatabaseService,
  placement: DockerApi.Placement,
  before: RunningTask,
) =>
  Effect.gen(function* () {
    const { task, serviceForceUpdate } = yield* runningTask(database, placement);
    expect(task.serviceId).toBe(before.serviceId);
    expect(task.taskId).not.toBe(before.taskId);
    expect(task.forceUpdate).toBe(serviceForceUpdate);
    expect(task.forceUpdate).not.toBe(before.forceUpdate);
    return task;
  });

const ENGINES: ReadonlyArray<DatabaseApi.Engine> = [
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "redis",
];

/**
 * Run `body`, then `destroy` whatever `body` did, then `clean` only once
 * the destroy succeeded: a destroy that fails keeps the ledger `clean`
 * would remove, for a later cleanup, and fails with the body's failure and
 * the destroy's. A failure of `clean` reaches the caller.
 */
export const finishFixture = <A, E, R, E2, R2, E3, R3>(
  body: Effect.Effect<A, E, R>,
  destroy: Effect.Effect<unknown, E2, R2>,
  clean: Effect.Effect<unknown, E3, R3>,
) =>
  Effect.gen(function* () {
    const ran = yield* Effect.exit(body);
    const destroyed = yield* Effect.exit(destroy);
    return yield* settleFixture(ran, destroyed, clean);
  });

/**
 * Run `body` with each application, database and certificate it creates
 * recorded in a fixture ledger as its create answers, before its first
 * deploy: id, app name and environment, or a certificate's folder, the
 * server it runs on and that server's node, and, for an application, its
 * project. Before a database's remove is sent, its
 * own service using its data volume is recorded too (`recordRemove`), and
 * only that record lets the cleanup remove the volume. Then destroy the
 * stack, whatever `body` did, and clean up the ledger, which reads each
 * row where it was recorded, on that node, and lets it go only once its
 * service is shown gone there, with a database's data volume, or a
 * certificate's folder is listed gone there. A ledger that is not
 * cleaned up stays for the next sweep. A Compose is recorded too, with
 * the named volumes `composeVolumes` lists, whose cleanup removes each
 * only while it carries the run's label. A backup a create makes is
 * recorded against its database as soon as a read of the database shows
 * the create's token, and the cleanup deletes it before the database. A
 * destroy that fails keeps the ledger for a later cleanup.
 */
export const withLedger = <A, E, R, E2, R2>(
  name: string,
  remote: RemoteServer,
  destroy: Effect.Effect<unknown, E2, R2>,
  body: Effect.Effect<A, E, R>,
  composeVolumes?: { readonly keys: ReadonlyArray<string>; readonly run: string },
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const projects = new Map<string, string>();
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    const backupTokens = new Set<string>();
    // Reads made before a remove use the fetch outside `recording`.
    const context = yield* Effect.context<DokployOpContext>();
    const recording = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          // A remove whose check fails is answered with a refusal, not sent.
          const withheld = await Effect.runPromiseWith(context)(
            withheldRemove(open, procedure, init, Effect.succeed(remote)),
          );
          if (withheld !== undefined) return withheld;
          noteBackupCreate(backupTokens, procedure, init);
          if (procedure === "certificates.remove") {
            // Sent only between the bracket's two node reads.
            const forward = () => globalThis.fetch(input, init);
            return await Effect.runPromiseWith(context)(
              sendCertificateRemove(open, procedure, init, Effect.promise(forward)),
            );
          }
          const response = await globalThis.fetch(input, init);
          await recordBackups(open, backupTokens, procedure, response);
          if (procedure === "project.create") await noteProjectCreate(projects, response);
          if (procedure === "application.create") {
            await recordApplicationCreate(open, projects, nodes, response);
          }
          if (procedure === "compose.create") {
            await recordComposeCreate(open, response, nodes, composeVolumes);
          }
          const engine = ENGINES.find((item) => procedure === `${item}.create`);
          if (engine !== undefined) await recordCreate(open, engine, response, nodes);
          if (procedure === "certificates.create") {
            await recordCertificateCreate(open, nodes, response);
          }
          return response;
        }),
      );
    return yield* finishFixture(recording(body), recording(destroy), cleanLedger(open.path));
  });
