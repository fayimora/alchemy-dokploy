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
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

/**
 * GET / through Traefik with `host` as the `Host` header, on a new connection.
 * The request is aborted when the effect is interrupted, so a timeout
 * around it bounds it whatever the server sends.
 */
export const traefikGet = (host: string) =>
  Effect.promise(
    (signal) =>
      new Promise<{ readonly status: number; readonly body: string }>((resolve) => {
        const failed = () => resolve({ status: -1, body: "" });
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000, signal },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("error", failed);
            response.on("aborted", failed);
            response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", failed);
        sent.end();
      }),
  );

/**
 * Poll Traefik until `host` answers `body`, or, with no body, until it no
 * longer routes; Traefik lags the container's health by several seconds.
 * Each request has ten seconds, and the wait three minutes, by the wall clock.
 */
export const waitFor = (host: string, body: string | undefined) => {
  // Each new answer is logged: a fixture answers only booleans and its version.
  let last: string | undefined;
  return traefikGet(host).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.succeed({ status: -1, body: "" }),
    }),
    Effect.flatMap((answer) =>
      (body === undefined ? answer.status === 404 : answer.status === 200 && answer.body === body)
        ? Effect.succeed(answer)
        : Effect.fail(answer),
    ),
    Effect.tapError((answer) => {
      const seen = `${answer.status} ${answer.body.slice(0, 80)}`;
      if (seen === last) return Effect.void;
      last = seen;
      return Effect.logInfo(`${host} answered ${seen}`);
    }),
    Effect.retry({ schedule: Schedule.spaced("1 second") }),
    Effect.timeout("3 minutes"),
    Effect.orDie,
  );
};

/** The bundle labels of the application's running Swarm containers, and their ids. */
export const running = (appName: string) =>
  Effect.gen(function* () {
    const listed = yield* DockerApi.listRunningSwarmContainers(appName);
    const inspected = yield* Effect.forEach(listed, (item) =>
      DockerApi.inspectServiceContainer(item.containerId),
    );
    return inspected.flatMap((container) =>
      container === undefined ? [] : [{ id: container.id, bundle: container.bundle }],
    );
  });

/** Wait until no container of the application runs; the listing lags a destroy. */
export const gone = (appName: string) =>
  running(appName).pipe(
    Effect.flatMap((left) => (left.length === 0 ? Effect.succeed(left) : Effect.fail(left))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
  );

export const seconds = (since: number) => ((Date.now() - since) / 1000).toFixed(1);
