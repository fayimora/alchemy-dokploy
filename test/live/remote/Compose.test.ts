import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { Effect, Exit, Redacted, Schedule } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ComposeApi from "../../../src/api/compose.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { Compose, type ComposeAttributes, type ComposeProps } from "../../../src/Compose.ts";
import { Project } from "../../../src/Project.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { cleanLedger, failure, failureTag, liveTest, openLedger, TEST_PREFIX } from "../helpers.ts";
import { recordComposeCreate } from "../ledger.ts";
import { whileSshBlocked } from "./sshBlock.ts";

// Dokploy.Compose with a raw file on the remote test server. The server's
// Traefik answers at 127.0.0.1:33080 through the remote tunnel and the
// panel's at 127.0.0.1:13080. A test that blocks the panel's SSH to the
// server runs only with DOKPLOY_TEST_REMOTE_DISRUPTIVE=1.

const { test } = liveTest();

const DISRUPTIVE = process.env.DOKPLOY_TEST_REMOTE_DISRUPTIVE === "1";
const LIVE_TIMEOUT = { timeout: 900_000 };

/** The server's Traefik, through the remote tunnel. */
const REMOTE_TRAEFIK = 33080;
/** The panel's Traefik, through the panel's tunnel. */
const PANEL_TRAEFIK = 13080;

/** Writes a file to its volume, then sleeps and stops at once on SIGTERM. */
const BOX = `["sh", "-c", "echo kept > /data/kept; trap 'exit 0' TERM; sleep 86400 & wait"]`;
/** Exits at once with status 3. */
const CRASH = `["sh", "-c", "exit 3"]`;

const file = (webName: string, boxCommand = BOX) =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    environment:",
    `      WHOAMI_NAME: ${webName}`,
    "  box:",
    "    image: busybox:1.37",
    `    command: ${boxCommand}`,
    "    volumes:",
    "      - data:/data",
    "volumes:",
    "  data: {}",
    "",
  ].join("\n");

/** The remote test server, checked against the panel and its Swarm, as a placement. */
const guardRemote = Effect.gen(function* () {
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

/**
 * Run `body` with each Compose it creates recorded in a fixture ledger as
 * its create answers, before its first deploy, with the server its row
 * names. Then destroy the stack, whatever `body` did, and clean up the
 * ledger, which reads each Compose's containers on the remote test server
 * and goes only once they are shown gone there. A ledger that is not
 * cleaned up stays for the next sweep.
 */
const withLedger = <A, E, R, R2>(
  name: string,
  destroy: Effect.Effect<unknown, unknown, R2>,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const recording = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          const response = await globalThis.fetch(input, init);
          if (procedure === "compose.create") await recordComposeCreate(open, response);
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

/** A made-up host that resolves nowhere, inside the test prefix. */
const testHost = () => `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;

interface Answer {
  readonly status: number;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
}

/**
 * GET / on 127.0.0.1:`port` with `host` as the `Host` header, on a new
 * connection each time. `fetch` does not let a caller set `Host`.
 */
const get = (port: number, host: string) =>
  Effect.promise(
    () =>
      new Promise<Answer>((resolve) => {
        const sent = request(
          { host: "127.0.0.1", port, path: "/", headers: { host }, agent: false, timeout: 5_000 },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
            });
            response.on("end", () => {
              const line = body.split("\n").find((item) => item.startsWith("Name: "));
              resolve({
                status: response.statusCode ?? 0,
                name: line?.slice("Name: ".length).trim(),
              });
            });
          },
        );
        sent.on("timeout", () => sent.destroy());
        sent.on("error", () => resolve({ status: -1, name: undefined }));
        sent.end();
      }),
  );

/** Poll until the answer satisfies `done`; fail after a minute. */
const waitFor = (port: number, host: string, done: (answer: Answer) => boolean) =>
  Effect.gen(function* () {
    let last: Answer | undefined;
    for (let attempt = 0; attempt < 120; attempt++) {
      last = yield* get(port, host);
      if (done(last)) return last;
      yield* Effect.sleep("500 millis");
    }
    return yield* Effect.die(`No expected answer on port ${port} for ${host}: ${last?.status}`);
  });

const serves = (name: string) => (answer: Answer) => answer.status === 200 && answer.name === name;
const unrouted = (answer: Answer) => answer.status === 404;

/** The Compose `Web` on `serverId` in the default environment of the stack's project. */
const site = (serverId: string, host: string, change: Partial<ComposeProps> = {}) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteComposeProject", {
      name: `${TEST_PREFIX}remote-compose`,
    });
    return yield* Compose("Web", {
      name: `${TEST_PREFIX}remote-compose`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      composeFile: file("first"),
      domains: { main: { service: "web", host, port: 80 } },
      rollout: { timeout: "3 minutes", settle: "3 seconds" },
      ...change,
    });
  });

const containersOf = (attributes: ComposeAttributes) => attributes.containers ?? {};

/** The names of the Docker volumes on `placement`. */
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

/** Remove the named volume Dokploy keeps on `placement`, retried while a container still holds it. */
const removeVolume = (volumeName: string, placement: DockerApi.Placement) =>
  Dokploy.dockerVolume
    .removeDockerVolume({ volumeName, ...DockerApi.serverField(placement) })
    .pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }), Effect.orDie);

test.provider(
  "deploys, updates and routes a raw project on the server, fails a crashed service, refuses a move and keeps the volume on destroy",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      let appName: string | undefined;
      yield* withLedger(
        "remote-compose-serve",
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const created = yield* stack.deploy(site(remote.serverId, host));
          appName = created.appName;
          expect(created).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            services: ["web", "box"],
            volumes: [`${created.appName}_data`],
          });
          expect(containersOf(created).web).toHaveLength(1);
          expect(containersOf(created).box).toHaveLength(1);

          // The server's Traefik routes the host by the labels on the
          // container, and the panel's does not.
          yield* waitFor(REMOTE_TRAEFIK, host, serves("first"));
          expect(yield* get(PANEL_TRAEFIK, host)).toMatchObject({ status: 404 });
          // The project runs on the server, not on the panel.
          expect(yield* DockerApi.projectContainers(created.appName, placement)).toHaveLength(2);
          expect(yield* DockerApi.projectContainers(created.appName, DockerApi.LOCAL)).toHaveLength(
            0,
          );

          // Only web's config changes, so box keeps its container.
          const updated = yield* stack.deploy(
            site(remote.serverId, host, { composeFile: file("second") }),
          );
          expect(updated.revisions.box).toBe(created.revisions.box);
          expect(containersOf(updated).box).toEqual(containersOf(created).box);
          expect(containersOf(updated).web).not.toEqual(containersOf(created).web);
          yield* waitFor(REMOTE_TRAEFIK, host, serves("second"));

          // A second deploy plans nothing.
          const plan = yield* stack.plan(
            site(remote.serverId, host, { composeFile: file("second") }),
          );
          expect(plan.resources.Web?.action).toBe("noop");

          // A changed serverId fails the plan.
          expect(yield* failure(stack.plan(site("alchemy-test-other-server", host)))).toMatchObject(
            { _tag: "Dokploy.ComposeReplacementRefused", reason: "server" },
          );

          // A service that exits fails the deploy; the corrected file deploys.
          const crashed = yield* failure(
            stack.deploy(site(remote.serverId, host, { composeFile: file("second", CRASH) })),
          );
          expect(crashed).toMatchObject({
            _tag: "Dokploy.ComposeDeploymentFailed",
            service: "box",
          });
          expect(["exited", "crash-loop"]).toContain((crashed as { reason: string }).reason);
          const recovered = yield* stack.deploy(
            site(remote.serverId, host, { composeFile: file("third") }),
          );
          expect(recovered.pendingRevisions).toBeUndefined();
          yield* waitFor(REMOTE_TRAEFIK, host, serves("third"));

          // Destroy proves the project gone from the server and keeps the
          // named volume there.
          yield* stack.destroy();
          expect(yield* failure(ComposeApi.one(created.composeId))).toMatchObject({
            _tag: "Dokploy.ComposeNotFound",
          });
          expect(yield* DockerApi.projectGone(created.appName, placement)).toBe(true);
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
          expect((yield* volumeNames(placement)).has(`${created.appName}_data`)).toBe(true);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            appName === undefined ? Effect.void : removeVolume(`${appName}_data`, placement),
          ),
        ),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider.skipIf(!DISRUPTIVE)(
  "fails a destroy it cannot prove on the server while SSH is cut, and destroys once SSH is back",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      let appName: string | undefined;
      yield* withLedger(
        "remote-compose-cut",
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const created = yield* stack.deploy(site(remote.serverId, host));
          appName = created.appName;
          yield* waitFor(REMOTE_TRAEFIK, host, serves("first"));
          const blockScript = new URL("../../../infra/remote-block.sh", import.meta.url).pathname;
          // The project is read inside a check of the server's Swarm node
          // before the delete, so a cut found there deletes nothing.
          const cut = yield* whileSshBlocked(
            (action) => execFileSync(blockScript, [action], { stdio: "inherit" }),
            failureTag(stack.destroy()),
          );
          expect(["Dokploy.ComposeContainersUnverifiable", "Dokploy.RequestFailed"]).toContain(cut);
          // Nothing was deleted: the row is there and its project still runs.
          expect(yield* ComposeApi.one(created.composeId)).toMatchObject({
            composeId: created.composeId,
            serverId: remote.serverId,
          });
          yield* waitFor(REMOTE_TRAEFIK, host, serves("first"));
          // With SSH back, the destroy proves the project gone.
          yield* stack.destroy();
          expect(yield* DockerApi.projectGone(created.appName, placement)).toBe(true);
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
        }),
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            appName === undefined ? Effect.void : removeVolume(`${appName}_data`, placement),
          ),
        ),
      );
    }),
  LIVE_TIMEOUT,
);
