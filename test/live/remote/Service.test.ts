import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { ref } from "alchemy/Ref";
import { Effect } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ApplicationApi from "../../../src/api/application.ts";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import { Domain } from "../../../src/Domain.ts";
import { Environment } from "../../../src/Environment.ts";
import { Project } from "../../../src/Project.ts";
import { Service } from "../../../src/Service.ts";
import { failure, openLedger, TEST_PREFIX } from "../helpers.ts";
import { cleanUp, recording, recordingLiveTest, tracked } from "../serviceFixtures.ts";
import {
  REMOTE_TRAEFIK,
  running,
  seconds,
  setVersion as writeVersion,
  traefikGet,
  waitFor,
} from "../serviceRoute.ts";
import { guardRemote } from "./fixtures.ts";

// Dokploy.Service on the remote test server, behind a Dokploy.Domain. The
// server's Traefik answers at 127.0.0.1:33080 through the remote tunnel,
// the panel's at 127.0.0.1:13080. Dokploy copies each upload to the server
// and builds and runs it there, so the bundle label is read there too.

const { test } = recordingLiveTest();

/** Destroy the stack on its own five minutes. */
const destroyWithin = (stack: ScratchStack) =>
  stack.destroy().pipe(Effect.timeout("5 minutes"), Effect.orDie);

const fixture = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/runtime-service-remote",
);
const MAIN = join(fixture, "main.ts");

const setVersion = (version: string) => writeVersion(fixture, version);

/**
 * The Service `Api` on `serverId`, built from the fixture, whose own
 * declaration is the program the bundle runs.
 */
const remoteApi = (serverId: string) => {
  class Api extends Service<Api>()(
    "Api",
    { environmentId: ref<Environment>("Env"), main: MAIN, serverId },
    Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text("plan")) }),
  ) {}
  return Api;
};

/** The service of `app` on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  app: { readonly applicationId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService({ ...app, neverDeployed: false }, placement),
    (resolution) => resolution._tag,
  );

test.provider(
  "serves a Service on the server through its Traefik, sends nothing unchanged, uploads a change once and nothing after it, refuses a move and proves it gone",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      const suffix = randomUUID().slice(0, 8);
      const host = `${TEST_PREFIX}${suffix}.invalid`;
      setVersion(`a-${suffix}`);
      const declaration = (serverId: string) =>
        Effect.gen(function* () {
          const project = yield* Project("Project", {
            name: `${TEST_PREFIX}remote-service-${suffix}`,
          });
          yield* Environment("Env", {
            projectId: project.projectId,
            name: `${TEST_PREFIX}remote-service-env`,
          });
          const api = yield* remoteApi(serverId);
          const route = yield* Domain("Route", {
            applicationId: api.applicationId,
            host,
            port: api.port,
          });
          return { project, api, route };
        });
      // Written before anything is built; each upload is listed in it
      // first, with the server and node it is built on.
      const opened = yield* openLedger(`remote-service-${suffix}`);
      recording.ledger = opened;
      recording.remote = remote;
      yield* Effect.gen(function* () {
        let started = Date.now();
        const first = yield* tracked(stack.deploy(declaration(remote.serverId)));
        yield* Effect.logInfo(`create and first rollout: ${seconds(started)} s`);
        expect(first.sent).toEqual({ uploads: 1, deploys: 0 });
        const { api } = first.result;
        const applicationId = api.applicationId;
        expect(api).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
        const listed = JSON.parse(readFileSync(opened.path, "utf8"));
        expect(listed.applications).toEqual([
          expect.objectContaining({
            applicationId,
            serverId: remote.serverId,
            buildServerId: null,
            nodeId: remote.nodeId,
          }),
        ]);
        // Built on the server, where the row runs.
        expect(listed.bundles).toEqual([
          { bundle: api.bundleHash, serverId: remote.serverId, nodeId: remote.nodeId },
        ]);

        // The server's Traefik routes the host, and the panel's does not.
        started = Date.now();
        yield* waitFor(host, `version:a-${suffix}`, REMOTE_TRAEFIK);
        yield* Effect.logInfo(`first answer through the server's Traefik: ${seconds(started)} s`);
        expect((yield* traefikGet(host)).status).toBe(404);
        // The service runs on the server's Swarm, not the panel's.
        expect(yield* resolved(placement, api)).toBe("Found");
        expect(yield* resolved(DockerApi.LOCAL, api)).toBe("Absent");
        const before = yield* running(api.appName, placement);
        expect(before).toEqual([{ id: expect.any(String), bundle: api.bundleHash }]);
        const rows = (yield* DeploymentApi.all(applicationId)).length;
        expect(rows).toBe(1);

        // Unchanged: no upload, no deploy, no new container.
        const plan = yield* tracked(stack.plan(declaration(remote.serverId)));
        expect(plan.result.resources.Api?.action).toBe("noop");
        expect(plan.sent).toEqual({ uploads: 0, deploys: 0 });
        const again = yield* tracked(stack.deploy(declaration(remote.serverId)));
        expect(again.sent).toEqual({ uploads: 0, deploys: 0 });
        expect(again.result.api).toEqual(api);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows);
        expect(yield* running(api.appName, placement)).toEqual(before);

        // A new version: one upload, built and run on the server.
        setVersion(`b-${suffix}`);
        expect((yield* stack.plan(declaration(remote.serverId))).resources.Api?.action).toBe(
          "update",
        );
        started = Date.now();
        const changed = yield* tracked(stack.deploy(declaration(remote.serverId)));
        yield* Effect.logInfo(`code change rollout: ${seconds(started)} s`);
        expect(changed.sent).toEqual({ uploads: 1, deploys: 0 });
        const next = changed.result.api;
        expect(next.applicationId).toBe(applicationId);
        expect(next.bundleHash).not.toBe(api.bundleHash);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 1);
        const after = yield* running(api.appName, placement);
        expect(after).toEqual([{ id: expect.any(String), bundle: next.bundleHash }]);
        expect(after[0]!.id).not.toBe(before[0]!.id);
        yield* waitFor(host, `version:b-${suffix}`, REMOTE_TRAEFIK);
        // Each verified rollout's image is recorded where it ran.
        expect(JSON.parse(readFileSync(opened.path, "utf8")).images).toEqual(
          [api, next].map((out) => ({
            applicationId,
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            bundle: out.bundleHash,
            id: out.imageId,
            tag: `${api.appName}:latest`,
          })),
        );

        // Unchanged after the update: no upload, no deploy, no new container.
        const unchanged = yield* tracked(stack.deploy(declaration(remote.serverId)));
        expect(unchanged.sent).toEqual({ uploads: 0, deploys: 0 });
        expect(unchanged.result.api).toEqual(next);
        expect((yield* DeploymentApi.all(applicationId)).length).toBe(rows + 1);
        expect(yield* running(api.appName, placement)).toEqual(after);

        // A changed serverId fails the plan.
        expect(yield* failure(stack.plan(declaration("alchemy-test-other-server")))).toMatchObject({
          _tag: "Dokploy.ServiceReplacementRefused",
          reason: "server",
        });

        // Destroy proves the service gone from the server.
        started = Date.now();
        yield* tracked(stack.destroy());
        yield* Effect.logInfo(`destroy: ${seconds(started)} s`);
        expect(
          yield* ApplicationApi.serviceDetail(applicationId).pipe(
            Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed("gone")),
          ),
        ).toBe("gone");
        expect(yield* resolved(placement, api)).toBe("Absent");
        yield* waitFor(host, undefined, REMOTE_TRAEFIK);
      }).pipe(Effect.ensuring(cleanUp(destroyWithin(stack), opened.path)));
    }),
  { timeout: 900_000 },
);
