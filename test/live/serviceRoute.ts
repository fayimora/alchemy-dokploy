import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { Effect, Schedule } from "effect";
import * as DockerApi from "../../src/api/docker.ts";

// What the live Service tests share: the fixture's version module, routes
// through Traefik, and the bundle labels of running containers.

/** Write the version a fixture in `dir` serves, in its git-ignored sibling module. */
export const setVersion = (dir: string, version: string) =>
  writeFileSync(join(dir, "version.ts"), `export const version = ${JSON.stringify(version)};\n`);

/** Traefik on the test instance, through the tunnel. */
export const PANEL_TRAEFIK = 13080;

/** Traefik on the remote test server, through the remote tunnel. */
export const REMOTE_TRAEFIK = 33080;

/** The most of a body a fixture answer may hold: its booleans and its version. */
const MAX_BODY = 256;

/** What Traefik answered: a status, and the body only when it is short. */
interface Answer {
  readonly status: number;
  readonly body: string;
  /** Why there is no body to compare: a fixed reason, never what was sent. */
  readonly failed?: "no answer" | "too long";
}

/**
 * GET / through the Traefik at 127.0.0.1:`port` with `host` as the
 * `Host` header, on a new connection. The request is aborted after ten
 * seconds by the wall clock, or once the body passes {@link MAX_BODY} bytes.
 */
export const traefikGet = (host: string, port = PANEL_TRAEFIK) =>
  Effect.promise(
    (signal) =>
      new Promise<Answer>((resolve) => {
        const failed = (reason: Answer["failed"], status = -1) => {
          sent.destroy();
          resolve({ status, body: "", failed: reason });
        };
        const sent = request(
          { host: "127.0.0.1", port, path: "/", headers: { host }, agent: false, signal },
          (response) => {
            const status = response.statusCode ?? 0;
            const chunks: Array<Buffer> = [];
            let size = 0;
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_BODY) return failed("too long", status);
              chunks.push(chunk);
            });
            response.on("error", () => failed("no answer", status));
            response.on("aborted", () => failed("no answer", status));
            response.on("end", () =>
              resolve({ status, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        sent.on("error", () => failed("no answer"));
        sent.end();
      }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.succeed<Answer>({ status: -1, body: "", failed: "no answer" }),
    }),
  );

/** Why `answer` is not the one awaited: a fixed reason, never the body. */
const mismatch = (answer: Answer, body: string | undefined) => {
  if (answer.failed !== undefined) return answer.failed;
  if (body === undefined) return answer.status === 404 ? undefined : "still routed";
  if (answer.status !== 200) return "not 200";
  return answer.body === body ? undefined : "another body";
};

/**
 * Poll the Traefik at `port` until `host` answers `body`, or, with no
 * body, until it no longer routes; Traefik lags the container's health by
 * several seconds. Each request has ten seconds, and the wait three
 * minutes, by the wall clock. Only statuses and fixed reasons are logged,
 * never a body.
 */
export const waitFor = (host: string, body: string | undefined, port = PANEL_TRAEFIK) => {
  let last: string | undefined;
  return traefikGet(host, port).pipe(
    Effect.flatMap((answer) => {
      const reason = mismatch(answer, body);
      return reason === undefined
        ? Effect.succeed(answer.status)
        : Effect.fail(`${answer.status} ${reason}`);
    }),
    Effect.tapError((seen) => {
      if (seen === last) return Effect.void;
      last = seen;
      return Effect.logInfo(`${host} answered ${seen}`);
    }),
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.timeoutOrElse({
      duration: "3 minutes",
      orElse: () => Effect.die(new Error(`${host} did not answer as awaited: last ${last}`)),
    }),
    Effect.orDie,
  );
};

/** The bundle labels of the application's running Swarm containers on `placement`, and their ids. */
export const running = (appName: string, placement: DockerApi.Placement = DockerApi.LOCAL) =>
  Effect.gen(function* () {
    const listed = yield* DockerApi.listRunningSwarmContainers(appName, placement);
    const inspected = yield* Effect.forEach(listed, (item) =>
      DockerApi.inspectServiceContainer(item.containerId, placement),
    );
    return inspected.flatMap((container) =>
      container === undefined ? [] : [{ id: container.id, bundle: container.bundle }],
    );
  });

/** Wait until no container of the application runs on `placement`; the listing lags a destroy. */
export const gone = (appName: string, placement: DockerApi.Placement = DockerApi.LOCAL) =>
  running(appName, placement).pipe(
    Effect.flatMap((left) => (left.length === 0 ? Effect.succeed(left) : Effect.fail(left))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
  );

export const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);
