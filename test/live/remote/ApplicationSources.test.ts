import { randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../../src/api/application.ts";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import {
  Application,
  type ApplicationAttributes,
  type ApplicationProps,
  Domain,
  Project,
} from "../../../src/index.ts";
import { failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { guardRemote, withLedger } from "./fixtures.ts";

// Dokploy.Application sources other than a public image on the remote test
// server: a Git source cloned and built on the server, and a Docker image
// pulled there with the application's own credentials. The server's Traefik
// answers at 127.0.0.1:33080 through the remote tunnel, the panel's at
// 127.0.0.1:13080.
//
// The registry fixture of the local source tests (test/live/registry.ts) is
// published on the Dokploy server's loopback, which the remote server cannot
// reach, so a pull there would fail before any login. The wrong-credentials
// test logs in to Docker Hub instead, which turns down a made-up user.

const { test } = liveTest();

/** A Git clone and build on the server take longer than a pull. */
const LIVE_TIMEOUT = { timeout: 1_200_000 };
const buildRollout = {
  queueTimeout: "2 minutes",
  timeout: "10 minutes",
  settle: "3 seconds",
} as const;
const pullRollout = {
  queueTimeout: "2 minutes",
  timeout: "3 minutes",
  settle: "3 seconds",
} as const;

/** The public Git source the local tests build, at a tag that always names one commit. */
const WHOAMI_GIT = "https://github.com/traefik/whoami.git";
const PINNED_TAG = "v1.11.0";
const PINNED_COMMIT = "7e57190724ca7c0a74aa7f878b6cefe13b11994f";
const WHOAMI = "traefik/whoami:v1.11";
const WHOAMI_NAME = `${TEST_PREFIX}remote-built`;

/** The server's Traefik and the panel's, through their tunnels. */
const REMOTE_TRAEFIK = 33080;
const PANEL_TRAEFIK = 13080;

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

/** The `_tag` of an error, and nothing else of it. */
const tagOnly = (error: unknown) =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
    ? error._tag
    : "untagged";

const serves = (answer: Answer) => answer.status === 200 && answer.name === WHOAMI_NAME;
const unrouted = (answer: Answer) => answer.status === 404;

const deploymentCount = (applicationId: string) =>
  Effect.map(DeploymentApi.all(applicationId), (rows) => rows.length);

const findApplication = (applicationId: string) =>
  ApplicationApi.one(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

/** The Swarm service of the application on `placement`, read by its recorded service id first. */
const serviceOf = (placement: DockerApi.Placement, app: ApplicationAttributes) =>
  DockerApi.resolveService(
    {
      applicationId: app.applicationId,
      appName: app.appName,
      serviceId: app.serviceId,
      neverDeployed: false,
    },
    placement,
  );

/** The application `Web` on `serverId` in the stack's project, and a domain for `host` on it. */
const site = (serverId: string, host: string | undefined, change: Partial<ApplicationProps>) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteSources", { name: `${TEST_PREFIX}remote-sources` });
    const web = yield* Application("Web", {
      name: `${TEST_PREFIX}remote-sources`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      source: { type: "docker", image: WHOAMI },
      env: { WHOAMI_NAME },
      rollout: pullRollout,
      ...change,
    });
    const domain =
      host === undefined
        ? undefined
        : yield* Domain("Route", { applicationId: web.applicationId, host, port: 80 });
    return { web, domain };
  });

const pinned = (serverId: string, host: string) =>
  site(serverId, host, {
    source: { type: "git", url: WHOAMI_GIT, branch: PINNED_TAG, build: { type: "dockerfile" } },
    rollout: buildRollout,
  });

test.provider(
  "builds a pinned commit of a Git source on the server, serves it through the server's Traefik and deploys nothing again",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-app-git",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const { web } = yield* stack.deploy(pinned(remote.serverId, host));
          expect(web).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            source: { type: "git", url: WHOAMI_GIT, branch: PINNED_TAG },
            image: null,
            commit: PINNED_COMMIT,
          });

          // The service the deploy verified runs the image built on the
          // server, which Dokploy tags as the app name, and the panel's Swarm
          // has no such service.
          const found = yield* serviceOf(placement, web);
          expect(found._tag).toBe("Found");
          if (found._tag === "Found") {
            expect(found.service.id).toBe(web.serviceId);
            expect(found.service.image).toMatch(new RegExp(`^${web.appName}:latest(@|$)`));
          }
          expect((yield* serviceOf(DockerApi.LOCAL, web))._tag).toBe("Absent");

          // The server's Traefik routes the host, and the panel's does not.
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          expect(yield* get(PANEL_TRAEFIK, host)).toMatchObject({ status: 404 });

          // A second deploy sends nothing.
          const deployments = yield* deploymentCount(web.applicationId);
          expect(deployments).toBe(1);
          expect((yield* stack.plan(pinned(remote.serverId, host))).resources.Web?.action).toBe(
            "noop",
          );
          yield* stack.deploy(pinned(remote.serverId, host));
          expect(yield* deploymentCount(web.applicationId)).toBe(deployments);

          // Destroy proves the service gone from the server.
          yield* stack.destroy();
          expect(yield* findApplication(web.applicationId)).toBe(undefined);
          expect((yield* serviceOf(placement, web))._tag).toBe("Absent");
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "fails a pull on the server with wrong credentials without showing the password",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-app-pull-login",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const { web } = yield* stack.deploy(site(remote.serverId, undefined, {}));
          const before = yield* serviceOf(placement, web);
          expect(before._tag).toBe("Found");

          // A made-up user and password, which Docker Hub turns down.
          const canary = `canary-${randomBytes(12).toString("hex")}`;
          const credentials = {
            registryUrl: "docker.io",
            username: `${TEST_PREFIX}nobody-${randomBytes(4).toString("hex")}`,
            password: Redacted.make(canary),
          };
          const failed = yield* failure(
            stack.deploy(
              site(remote.serverId, undefined, {
                source: { type: "docker", image: WHOAMI, credentials },
              }),
            ),
          );
          // Only the error's tag and booleans reach a matcher, with fixed
          // messages, so a failed assertion prints neither the password nor
          // the error or log that might hold it.
          expect(tagOnly(failed), "the deploy fails as DeploymentFailed").toBe(
            "Dokploy.DeploymentFailed",
          );
          expect(
            (JSON.stringify(failed) ?? "").includes(canary),
            "the error's fields hold the password",
          ).toBe(false);
          expect(String(failed).includes(canary), "the error's message holds the password").toBe(
            false,
          );

          // The server logged in and failed before the pull. Dokploy's log of
          // the deploy, read on the server, does not hold the password either.
          const rows = yield* DeploymentApi.all(web.applicationId);
          const last = rows.toSorted((a, b) => b.createdAt - a.createdAt)[0];
          expect(last?.status === "error", "Dokploy's last deployment failed").toBe(true);
          const log = yield* DeploymentApi.readLogs(last!.deploymentId, 200);
          expect(log.includes("Login failed"), "Dokploy's log shows the failed login").toBe(true);
          expect(log.includes(canary), "Dokploy's log holds the password").toBe(false);

          // The service on the server still runs the image it ran.
          const after = yield* serviceOf(placement, web);
          expect(after._tag).toBe("Found");
          if (before._tag === "Found" && after._tag === "Found") {
            expect(after.service.image).toBe(before.service.image);
          }
          yield* stack.destroy();
          expect(yield* findApplication(web.applicationId)).toBe(undefined);
          expect((yield* serviceOf(placement, web))._tag).toBe("Absent");
        }),
      );
    }),
  LIVE_TIMEOUT,
);
