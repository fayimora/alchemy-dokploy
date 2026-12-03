import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { expect } from "@effect/vitest";
import { Duration, Effect } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as ComposeApi from "../../src/api/compose.ts";
import * as DomainApi from "../../src/api/domain.ts";
import * as ProjectApi from "../../src/api/project.ts";
import {
  dokployComposeReads,
  drainCompose,
  rolloutCompose,
  withComposeLock,
  type ComposeRoute,
} from "../../src/internal/ComposeDeploy.ts";
import {
  newRevision,
  parseComposeFile,
  renderComposeFile,
} from "../../src/internal/ComposeFile.ts";
import { workloadMarker } from "../../src/internal/WorkloadMarker.ts";
import { apiClients } from "../../src/Providers.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  removeLeftovers,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest({ providers: apiClients() });

const ORIGIN = "live-compose-deploy-test";
const NAME = `${TEST_PREFIX}compose-verify`;
/** Traefik on the test instance, through the tunnel. */
const TRAEFIK = { host: "127.0.0.1", port: 13080 };

const file = (boxCommand: string, restart: string) =>
  [
    "services:",
    "  web:",
    "    image: traefik/whoami:v1.11",
    "    environment:",
    `      WHOAMI_NAME: ${NAME}`,
    "  box:",
    "    image: busybox:1.37",
    `    command: ${boxCommand}`,
    `    restart: ${restart}`,
    "    healthcheck:",
    '      test: ["CMD", "true"]',
    "      interval: 1s",
    "      timeout: 1s",
    "      retries: 2",
    "",
  ].join("\n");

/** Sleeps, and stops at once on SIGTERM. */
const SLEEP = `["sh", "-c", "trap 'exit 0' TERM; sleep 86400 & wait"]`;

interface Answer {
  readonly status: number;
  /** The `Name:` line whoami prints, when it answered. */
  readonly name: string | undefined;
}

/** GET / through Traefik with `host` as the `Host` header, on a new connection; -1 when Traefik is unreachable. */
const traefikGet = (host: string) =>
  Effect.promise(
    () =>
      new Promise<Answer>((resolve) => {
        const sent = request(
          { ...TRAEFIK, path: "/", headers: { host }, agent: false, timeout: 5_000 },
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

/** A function that writes a file rendered with `revisions` to the Compose, deploys it and verifies. */
const deployer =
  ({ composeId, appName }: ComposeApi.CreatedCompose, routes: ReadonlyArray<ComposeRoute>) =>
  (text: string, revisions: Readonly<Record<string, string>>, neverDeployed: boolean) =>
    Effect.gen(function* () {
      const marker = workloadMarker(
        { stack: TEST_PREFIX, stage: "live", logicalId: "Stack" },
        "created",
        composeId,
      );
      const model = yield* parseComposeFile(text);
      const drained = yield* drainCompose(dokployComposeReads, {
        composeId,
        queueTimeout: Duration.minutes(2),
      });
      yield* ComposeApi.update({
        composeId,
        sourceType: "raw",
        composeType: "docker-compose",
        autoDeploy: false,
        composeFile: renderComposeFile(model, { marker, revisions }),
      });
      return yield* rolloutCompose(dokployComposeReads, drained, {
        composeId,
        appName,
        marker,
        logicalId: "Stack",
        services: model.services.map((service) => ({
          ...service,
          revision: revisions[service.name]!,
        })),
        routes,
        neverDeployed,
        timeout: Duration.minutes(3),
        settle: Duration.seconds(3),
      });
    }).pipe(withComposeLock(ORIGIN, composeId));

/**
 * Make a project with one empty raw Compose, run `body` on it, and delete
 * both whatever happens.
 */
const withCompose = <A, E, R>(
  body: (compose: ComposeApi.CreatedCompose) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({ name: NAME });
    return yield* Effect.gen(function* () {
      const compose = yield* ComposeApi.create({
        name: NAME,
        appName: NAME,
        environmentId: environment.environmentId,
      });
      return yield* body(compose).pipe(
        Effect.ensuring(
          ComposeApi.remove(compose.composeId).pipe(
            Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.void),
            Effect.orDie,
          ),
        ),
      );
    }).pipe(Effect.ensuring(ProjectApi.remove(project.projectId).pipe(Effect.orDie)));
  });

test.provider(
  "verifies a two-service Compose with a domain, then fails a crash-looping service",
  () =>
    withCompose(({ composeId, appName }) =>
      Effect.gen(function* () {
        const host = `${TEST_PREFIX}${randomUUID().slice(0, 8)}.invalid`;
        const domain = yield* DomainApi.createForCompose({
          composeId,
          serviceName: "web",
          host,
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        });
        const route: ComposeRoute = {
          service: "web",
          uniqueConfigKey: domain.uniqueConfigKey,
          host,
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        };

        const deploy = deployer({ composeId, appName }, [route]);

        const revisions = { web: newRevision(), box: newRevision() };
        const result = yield* deploy(file(SLEEP, "unless-stopped"), revisions, true);
        expect(result.title).toMatch(/^alchemy-[0-9a-f]{16}$/);
        expect(result.containers.web).toHaveLength(1);
        expect(result.containers.box).toHaveLength(1);

        // Traefik serves the domain the deploy wrote, when the tunnel reaches it.
        if ((yield* traefikGet(host)).status !== -1) {
          let answer = yield* traefikGet(host);
          for (let tries = 0; tries < 30 && answer.name !== NAME; tries++) {
            yield* Effect.sleep("1 second");
            answer = yield* traefikGet(host);
          }
          expect(answer).toEqual({ status: 200, name: NAME });
        }

        // Only box changes: it exits at once and Docker restarts it.
        const crashing = { ...revisions, box: newRevision() };
        const error = yield* failure(
          deploy(file(`["sh", "-c", "exit 3"]`, "unless-stopped"), crashing, false),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeDeploymentFailed",
          status: "done",
          reason: "crash-loop",
          service: "box",
        });
        // Caught between restarts, the container runs and reports no exit code.
        expect(error).toSatisfy(
          (failed: { readonly exitCode?: number }) =>
            failed.exitCode === undefined || failed.exitCode === 3,
        );
      }),
    ),
  { timeout: 600_000 },
);

test.provider(
  "deploys again after a first deploy failed on a missing image",
  () =>
    withCompose((compose) =>
      Effect.gen(function* () {
        const deploy = deployer(compose, []);
        const good = file(SLEEP, "unless-stopped");
        const missing = good.replace(
          "traefik/whoami:v1.11",
          "traefik/whoami:alchemy-test-no-such-tag",
        );
        const error = yield* failure(
          deploy(missing, { web: newRevision(), box: newRevision() }, true),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeDeploymentFailed",
          status: "error",
          reason: "deployment-error",
        });
        // The first send is recorded, so only the listing of every container shows the project empty.
        const result = yield* deploy(good, { web: newRevision(), box: newRevision() }, false);
        expect(result.containers.web).toHaveLength(1);
        expect(result.containers.box).toHaveLength(1);
      }),
    ),
  { timeout: 600_000 },
);

test.provider("removes a left-over Compose through its own delete before its project", () =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const { project, environment } = yield* ProjectApi.create({ name: NAME });
    const { composeId } = yield* ComposeApi.create({
      name: NAME,
      appName: NAME,
      environmentId: environment.environmentId,
    });
    // The procedure and JSON body of every request the cleanup sends.
    const sent: Array<{ readonly procedure: string; readonly body: any }> = [];
    yield* removeLeftovers.pipe(
      Effect.updateService(HttpClient.HttpClient, (client) =>
        HttpClient.tapRequest(client, (request) =>
          Effect.sync(() => {
            const raw =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            sent.push({
              procedure: new URL(request.url).pathname.replace(/^\/api\//, ""),
              body: raw === "" ? undefined : JSON.parse(raw),
            });
          }),
        ),
      ),
      Effect.ensuring(
        ProjectApi.remove(project.projectId).pipe(
          Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
          Effect.orDie,
        ),
      ),
    );
    const at = (procedure: string, field: string, id: string) =>
      sent.findIndex((item) => item.procedure === procedure && item.body?.[field] === id);
    const deleted = at("compose.delete", "composeId", composeId);
    expect(deleted).toBeGreaterThanOrEqual(0);
    expect(sent[deleted]!.body).toEqual({ composeId, deleteVolumes: false });
    expect(deleted).toBeLessThan(at("project.remove", "projectId", project.projectId));
  }),
);
