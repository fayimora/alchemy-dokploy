import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import { Effect, Exit, Redacted } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ApplicationApi from "../../../src/api/application.ts";
import * as DeploymentApi from "../../../src/api/deployment.ts";
import * as DockerApi from "../../../src/api/docker.ts";
import * as DomainApi from "../../../src/api/domain.ts";
import * as ProjectApi from "../../../src/api/project.ts";
import { Application, Domain, Project, type ApplicationProps } from "../../../src/index.ts";
import { assertRemoteTarget, TestTargetRefused } from "../../guard.ts";
import { cleanLedger, failure, failureTag, liveTest, openLedger, TEST_PREFIX } from "../helpers.ts";
import {
  noteProjectCreate,
  recordApplicationCreate,
  removeApplication,
  type RemoteServer,
} from "../ledger.ts";
import { removeSweptProjects } from "../sweep.ts";
import { whileSshBlocked } from "./sshBlock.ts";

// Dokploy.Application with a Docker image on the remote test server, and a
// Dokploy.Domain on it. The server's Traefik answers at 127.0.0.1:33080 and
// the port a test publishes there at 127.0.0.1:33081, through the remote
// tunnel; the panel's Traefik answers at 127.0.0.1:13080. A test that blocks
// the panel's SSH to the server runs only with
// DOKPLOY_TEST_REMOTE_DISRUPTIVE=1.

const { test } = liveTest();

const DISRUPTIVE = process.env.DOKPLOY_TEST_REMOTE_DISRUPTIVE === "1";
const LIVE_TIMEOUT = { timeout: 600_000 };

const WHOAMI = "traefik/whoami:v1.10";
const WHOAMI_NAME = `${TEST_PREFIX}remote-web`;
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;

/** The server's Traefik and the published test port, through the remote tunnel. */
const REMOTE_TRAEFIK = 33080;
const REMOTE_PORT = 33081;
/** The panel's Traefik, through the panel's tunnel. */
const PANEL_TRAEFIK = 13080;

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
 * Run `body` with each application it creates recorded in a fixture ledger
 * as its create answers, before its first deploy: id, app name, project,
 * server and that server's node. Then destroy the stack, whatever `body`
 * did, and clean up the ledger, which reads each application where it was
 * recorded, on that node, and goes only once each is shown gone there. A
 * ledger that is not cleaned up stays for the next sweep.
 */
const withLedger = <A, E, R, R2>(
  name: string,
  remote: RemoteServer,
  destroy: Effect.Effect<unknown, unknown, R2>,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const open = yield* openLedger(`${name}-${randomUUID().slice(0, 8)}`);
    const projects = new Map<string, string>();
    const nodes = new Map([[remote.serverId, remote.nodeId]]);
    const recording = <X, Y, Z>(effect: Effect.Effect<X, Y, Z>) =>
      effect.pipe(
        Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
          const response = await globalThis.fetch(input, init);
          if (procedure === "project.create") await noteProjectCreate(projects, response);
          if (procedure === "application.create") {
            await recordApplicationCreate(open, projects, nodes, response);
          }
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

const serves = (answer: Answer) => answer.status === 200 && answer.name === WHOAMI_NAME;
const unrouted = (answer: Answer) => answer.status === 404;

const deploymentCount = (applicationId: string) =>
  Effect.map(DeploymentApi.all(applicationId), (rows) => rows.length);

const findApplication = (applicationId: string) =>
  ApplicationApi.one(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

/** The domain rows of the application for `host`. */
const domainRows = (applicationId: string, host: string) =>
  Effect.map(DomainApi.byApplicationId(applicationId), (rows) =>
    rows.filter((row) => row.host === host),
  );

/** The service of `appName` on `placement`, as the provider resolves it. */
const resolved = (
  placement: DockerApi.Placement,
  app: { readonly applicationId: string; readonly appName: string },
) =>
  Effect.map(
    DockerApi.resolveService({ ...app, neverDeployed: false }, placement),
    (resolution) => resolution._tag,
  );

/** The application `Web` on `serverId` in the stack's project, and a domain for `host` on it. */
const site = (serverId: string, host: string | undefined, change: Partial<ApplicationProps> = {}) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteProject", { name: `${TEST_PREFIX}remote-app` });
    const web = yield* Application("Web", {
      name: `${TEST_PREFIX}remote-web`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      source: { type: "docker", image: WHOAMI },
      env: { WHOAMI_NAME },
      ports: [{ published: REMOTE_PORT, target: 80 }],
      rollout,
      ...change,
    });
    const domain =
      host === undefined
        ? undefined
        : yield* Domain("Route", { applicationId: web.applicationId, host, port: 80 });
    return { web, domain };
  });

test.provider(
  "serves an image on the server through its Traefik, deploys nothing again, refuses a move and proves the service gone",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-app-serve",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const { web, domain } = yield* stack.deploy(site(remote.serverId, host));
          expect(web).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
          expect(domain).toMatchObject({ host, port: 80 });
          expect(domain).not.toHaveProperty("routePending");

          // The server's Traefik routes the host, and the panel's does not.
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          expect(yield* get(PANEL_TRAEFIK, host)).toMatchObject({ status: 404 });
          // The published port is the server's.
          yield* waitFor(REMOTE_PORT, "localhost", serves);
          // The service runs on the server's Swarm, not the panel's.
          expect(yield* resolved(placement, web)).toBe("Found");
          expect(yield* resolved(DockerApi.LOCAL, web)).toBe("Absent");

          // A second deploy sends nothing.
          const deployments = yield* deploymentCount(web.applicationId);
          const plan = yield* stack.plan(site(remote.serverId, host));
          expect(plan.resources.Web?.action).toBe("noop");
          expect(plan.resources.Route?.action).toBe("noop");
          yield* stack.deploy(site(remote.serverId, host));
          expect(yield* deploymentCount(web.applicationId)).toBe(deployments);

          // A changed serverId fails the plan.
          expect(yield* failure(stack.plan(site("alchemy-test-other-server", host)))).toMatchObject(
            {
              _tag: "Dokploy.ApplicationReplacementRefused",
              reason: "server",
            },
          );

          // Destroy proves the service gone from the server.
          yield* stack.destroy();
          expect(yield* findApplication(web.applicationId)).toBe(undefined);
          expect(yield* resolved(placement, web)).toBe("Absent");
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "removes a domain alone, its route withdrawn from the server while the app runs on",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      yield* withLedger(
        "remote-app-domain",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const { web, domain } = yield* stack.deploy(site(remote.serverId, host));
          expect(domain?.routeFile).toMatchObject({
            serverId: remote.serverId,
            nodeId: remote.nodeId,
            appName: web.appName,
          });
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          // The destroy of the domain shows both its routers gone from the
          // route file on the server.
          yield* stack.deploy(site(remote.serverId, undefined));
          expect(yield* domainRows(web.applicationId, host)).toEqual([]);
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
          yield* waitFor(REMOTE_PORT, "localhost", serves);
          yield* stack.destroy();
        }),
      );
    }),
  LIVE_TIMEOUT,
);

/** The application `Web` on `serverId`, a domain `Kept` for `kept` and, when given, a domain `Dropped` for `dropped`. */
const twoRoutes = (serverId: string, kept: string, dropped?: string) =>
  Effect.gen(function* () {
    const { web } = yield* site(serverId, undefined);
    const keptDomain = yield* Domain("Kept", {
      applicationId: web.applicationId,
      host: kept,
      port: 80,
    });
    const droppedDomain =
      dropped === undefined
        ? undefined
        : yield* Domain("Dropped", { applicationId: web.applicationId, host: dropped, port: 80 });
    return { web, kept: keptDomain, dropped: droppedDomain };
  });

test.provider(
  "keeps the route of another domain of the application on the server when one domain goes",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      yield* withLedger(
        "remote-app-siblings",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const kept = testHost();
          const dropped = testHost();
          const both = yield* stack.deploy(twoRoutes(remote.serverId, kept, dropped));
          expect(both.kept).not.toHaveProperty("routePending");
          expect(both.dropped).not.toHaveProperty("routePending");
          yield* waitFor(REMOTE_TRAEFIK, kept, serves);
          yield* waitFor(REMOTE_TRAEFIK, dropped, serves);
          // The delete of one domain rewrites the route file, and requires
          // the other's routers in it afterwards.
          const one = yield* stack.deploy(twoRoutes(remote.serverId, kept));
          expect(one.kept).not.toHaveProperty("routePending");
          expect(yield* domainRows(one.web.applicationId, dropped)).toEqual([]);
          yield* waitFor(REMOTE_TRAEFIK, dropped, unrouted);
          yield* waitFor(REMOTE_TRAEFIK, kept, serves);
          const plan = yield* stack.plan(twoRoutes(remote.serverId, kept));
          expect(plan.resources.Kept?.action).toBe("noop");
          yield* stack.destroy();
          yield* waitFor(REMOTE_TRAEFIK, kept, unrouted);
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "records the route file of an adopted domain on the server, so a dashboard edit is written back",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      yield* withLedger(
        "remote-app-adopt-domain",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const { web } = yield* stack.deploy(site(remote.serverId, undefined));
          const host = testHost();
          // A domain made outside the stack, which Dokploy routes on the server.
          const made = yield* DomainApi.create({
            applicationId: web.applicationId,
            host,
            path: "/",
            port: 80,
            https: false,
            certificateType: "none",
          });
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          const adopted = (domainHost: string) =>
            Effect.gen(function* () {
              const { web } = yield* site(remote.serverId, undefined);
              return yield* Domain("Adopted", {
                applicationId: web.applicationId,
                domainId: made.domainId,
                host: domainHost,
                port: 80,
              }).pipe(adopt(true));
            });
          // The claim writes nothing, and records where the route file is.
          const claimed = yield* stack.deploy(adopted(host));
          expect(claimed).toMatchObject({
            adopted: true,
            routeFile: { serverId: remote.serverId, nodeId: remote.nodeId, appName: web.appName },
          });
          // The dashboard moves it to another host. The ordinary deploy
          // writes the declared host back and confirms its route on the server.
          const moved = testHost();
          yield* DomainApi.update({
            domainId: made.domainId,
            host: moved,
            path: "/",
            port: 80,
            https: false,
            certificateType: "none",
          });
          yield* waitFor(REMOTE_TRAEFIK, moved, serves);
          expect((yield* stack.plan(adopted(host))).resources.Adopted?.action).toBe("update");
          const written = yield* stack.deploy(adopted(host));
          expect(written).not.toHaveProperty("routePending");
          expect(yield* domainRows(web.applicationId, host)).toHaveLength(1);
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          yield* waitFor(REMOTE_TRAEFIK, moved, unrouted);
          // Destroy keeps the adopted domain; the application's delete takes it.
          yield* stack.destroy();
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "lets a domain go once the server's route file of its deleted application is read gone",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-app-orphan-route",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const { web } = yield* stack.deploy(site(remote.serverId, host));
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          // The application is deleted outside the stack. Dokploy removes
          // its route file on the server with it.
          yield* removeApplication(
            {
              applicationId: web.applicationId,
              appName: web.appName,
              environmentId: web.environmentId,
              serverId: remote.serverId,
              ...(web.serviceId === undefined ? {} : { serviceId: web.serviceId }),
            },
            placement,
          );
          yield* waitFor(REMOTE_TRAEFIK, host, unrouted);
          // The domain's destroy reads the route file by server and path,
          // and the application's proves its service gone on the node.
          yield* stack.destroy();
          expect(yield* resolved(placement, web)).toBe("Absent");
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider(
  "fails the rollout of an image that does not exist on the server",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      yield* withLedger(
        "remote-app-bad-image",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const broken = site(remote.serverId, undefined, {
            source: { type: "docker", image: "traefik/whoami:no-such-tag" },
            ports: undefined,
          });
          expect(yield* failureTag(stack.deploy(broken))).toBe("Dokploy.DeploymentFailed");
          yield* stack.destroy();
        }),
      );
    }),
  LIVE_TIMEOUT,
);

/**
 * Make an application outside the stack, on `placement`, run `body` on
 * it, and remove it and its project whatever happens: the application only
 * while it is still where it was made, then shown gone there (see
 * `removeApplication`), and the project only once it is read empty right
 * before its delete (see `removeSweptProjects`).
 */
const withScratchApplication = <A, E, R>(
  placement: DockerApi.Placement,
  body: (application: ApplicationApi.ApplicationRow) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const serverId = placement._tag === "Server" ? placement.serverId : undefined;
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}remote-adopt`,
    });
    let made: ApplicationApi.ApplicationRow | undefined;
    return yield* Effect.gen(function* () {
      const name = `${TEST_PREFIX}remote-adopt`;
      made = yield* ApplicationApi.create({
        name,
        appName: name,
        environmentId: environment.environmentId,
        ...(serverId === undefined ? {} : { serverId }),
      });
      yield* ApplicationApi.saveDockerProvider({
        applicationId: made.applicationId,
        dockerImage: WHOAMI,
      });
      return yield* body(made);
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (made !== undefined) {
            yield* removeApplication(
              {
                applicationId: made.applicationId,
                appName: made.appName,
                environmentId: environment.environmentId,
                serverId: serverId ?? null,
              },
              placement,
            );
          }
          yield* removeSweptProjects([project]);
        }).pipe(Effect.orDie),
      ),
    );
  });

test.provider(
  "refuses to adopt an application that runs somewhere else than declared",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-app-adopt",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const declared = (
            application: ApplicationApi.ApplicationRow,
            serverId: string | undefined,
          ) =>
            Effect.gen(function* () {
              return yield* Application("Taken", {
                applicationId: application.applicationId,
                environmentId: application.environmentId,
                ...(serverId === undefined ? {} : { serverId }),
                source: { type: "docker", image: WHOAMI },
              }).pipe(adopt(true));
            });
          // On the Dokploy host, declared for the server.
          yield* withScratchApplication(DockerApi.LOCAL, (application) =>
            Effect.gen(function* () {
              expect(
                yield* failure(stack.deploy(declared(application, remote.serverId))),
              ).toMatchObject({
                _tag: "Dokploy.ApplicationNotOnServer",
                serverId: remote.serverId,
                live: null,
              });
              expect((yield* findApplication(application.applicationId))?.labelsSwarm ?? null).toBe(
                null,
              );
            }),
          );
          // On the server, declared for the Dokploy host.
          yield* withScratchApplication(placement, (application) =>
            Effect.gen(function* () {
              expect(yield* failure(stack.deploy(declared(application, undefined)))).toMatchObject({
                _tag: "Dokploy.ApplicationNotOnServer",
                serverId: null,
                live: remote.serverId,
              });
            }),
          );
          yield* stack.destroy();
        }),
      );
    }),
  LIVE_TIMEOUT,
);

test.provider.skipIf(!DISRUPTIVE)(
  "fails a domain write the panel cannot make on the server, and creates it once it can",
  (stack) =>
    Effect.gen(function* () {
      const { remote } = yield* guardRemote;
      yield* withLedger(
        "remote-app-cut",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const host = testHost();
          const { web } = yield* stack.deploy(site(remote.serverId, undefined));
          const blockScript = new URL("../../../infra/remote-block.sh", import.meta.url).pathname;
          // The route file is read inside a check of the server's Swarm node
          // before the write, so a cut found there writes nothing. A cut that
          // starts after that check leaves the domain saved and its route file
          // unwritten.
          const cut = yield* whileSshBlocked(
            (action) => execFileSync(blockScript, [action], { stdio: "inherit" }),
            failureTag(stack.deploy(site(remote.serverId, host))),
          );
          expect([
            "Dokploy.RequestFailed",
            "Dokploy.DomainServerUnreachable",
            "Dokploy.DomainRouteNotWritten",
          ]).toContain(cut);
          const saved = (yield* domainRows(web.applicationId, host)).length;
          expect(saved).toBeLessThanOrEqual(1);
          expect(yield* get(REMOTE_TRAEFIK, host)).toMatchObject({ status: 404 });
          // The engine plans a failed create as a create again. With SSH back,
          // it writes the domain, reusing a row the cut deploy saved.
          expect((yield* stack.plan(site(remote.serverId, host))).resources.Route?.action).toBe(
            "create",
          );
          const { domain } = yield* stack.deploy(site(remote.serverId, host));
          expect(domain).not.toHaveProperty("routePending");
          expect(yield* domainRows(web.applicationId, host)).toHaveLength(1);
          yield* waitFor(REMOTE_TRAEFIK, host, serves);
          yield* stack.destroy();
        }),
      );
    }),
  { timeout: 900_000 },
);
