import { randomUUID } from "node:crypto";
import type * as Dokploy from "@distilled.cloud/dokploy";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { Effect, Exit, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as DatabaseApi from "../../../src/api/database.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { cleanLedger, openLedger } from "../helpers.ts";
import {
  noteProjectCreate,
  recordApplicationCreate,
  recordCreate,
  type RemoteServer,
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

const ENGINES: ReadonlyArray<DatabaseApi.Engine> = [
  "postgres",
  "mysql",
  "mariadb",
  "mongo",
  "redis",
];

/**
 * Run `body` with each application and database it creates recorded in a
 * fixture ledger as its create answers, before its first deploy: id, app
 * name and environment, the server it runs on and that server's node, and,
 * for an application, its project. Before a database's remove is sent, its
 * own service using its data volume is recorded too (`recordRemove`), and
 * only that record lets the cleanup remove the volume. Then destroy the
 * stack, whatever `body` did, and clean up the ledger, which reads each
 * row where it was recorded, on that node, and lets it go only once its
 * service is shown gone there, with a database's data volume. A ledger
 * that is not cleaned up stays for the next sweep.
 */
export const withLedger = <A, E, R, E2, R2>(
  name: string,
  remote: RemoteServer,
  destroy: Effect.Effect<unknown, E2, R2>,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const projects = new Map<string, string>();
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    // Reads made before a remove use the fetch outside `recording`.
    const context = yield* Effect.context<Dokploy.DokployOpContext>();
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
          const response = await globalThis.fetch(input, init);
          if (procedure === "project.create") await noteProjectCreate(projects, response);
          if (procedure === "application.create") {
            await recordApplicationCreate(open, projects, nodes, response);
          }
          const engine = ENGINES.find((item) => procedure === `${item}.create`);
          if (engine !== undefined) await recordCreate(open, engine, response, nodes);
          return response;
        }),
      );
    const ran = yield* Effect.exit(recording(body));
    const destroyed = yield* Effect.exit(recording(destroy));
    yield* cleanLedger(open.path);
    if (Exit.isFailure(ran)) return yield* ran;
    if (Exit.isFailure(destroyed)) return yield* destroyed;
    return ran.value;
  });
