import { describe, expect, it } from "@effect/vitest";
import { Clock, Duration, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import type { DeploymentRow, QueueJob } from "../src/api/deployment.ts";
import * as DockerApi from "../src/api/docker.ts";
import type { Container, ProjectContainer } from "../src/api/docker.ts";
import {
  drainCompose,
  initialComposeMemory,
  judgeCompose,
  projectAbsence,
  projectInventory,
  rolloutCompose,
  routeLabels,
  type ComposeIdentity,
  type ComposeMemory,
  type ComposeObservation,
  type ComposePolicy,
  type ComposeReads,
  type ComposeRoute,
  type ComposeVerdict,
  type ExpectedService,
} from "../src/internal/ComposeDeploy.ts";
import { against, fixtureReply, type Reply } from "./fakeDokploy.ts";

// Containers are decoded from the Compose probe's `docker inspect` fixtures
// (`probes/fixtures/compose/`), with the provider's marker and revision
// labels added as a rendered file gives them. Rows and jobs are made up, as
// the queue correlation has its own tests.

const MARKER = "alchemy-owner/v1/created/https%3A%2F%2Fdokploy.invalid/app/dev/Stack/compose-1";
const REV = "0123456789abcdef";
const OLD_REV = "fedcba9876543210";
const TITLE = "alchemy-00112233445566ff";
const SECOND = 1_000_000_000n;
const STARTED = Date.parse("2026-11-30T15:11:40.000Z");

/** The main probe project: web with an HTTP domain, and box with a health check. */
const MAIN = { composeId: "AQBv5bgUa7S19dOQtlEkQ", appName: "alchemy-test-compose-main-11naml" };
const WEB_ROUTE: ComposeRoute = {
  service: "web",
  uniqueConfigKey: 529,
  host: "alchemy-test-compose-web-5c03b950.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
};

/** The HTTPS probe project: web with an HTTP domain and an HTTPS one on a path. */
const HTTPS = { composeId: "CpL5PS3-dyjyKawv-0mWR", appName: "alchemy-test-compose-https-n4dl1a" };
const PLAIN_ROUTE: ComposeRoute = {
  service: "web",
  uniqueConfigKey: 619,
  host: "alchemy-test-compose-plain-d19b1a07.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
};
const SECURE_ROUTE: ComposeRoute = {
  service: "web",
  uniqueConfigKey: 620,
  host: "alchemy-test-compose-secure-a2c1b9b7.invalid",
  path: "/alchemy-test",
  port: 80,
  https: true,
  certificateType: "none",
};

type Labels = Record<string, string | undefined>;

/**
 * A container decoded from a probe fixture, with the marker and `revision`
 * added and `labels` applied (`undefined` removes one).
 */
const container = (
  name: string,
  appName: string,
  change: { readonly revision?: string; readonly labels?: Labels; readonly body?: object } = {},
) =>
  against(
    "docker.getConfig",
    ((): Reply => {
      const reply = fixtureReply(`compose/${name}`);
      const body = structuredClone(reply.body) as any;
      // The fixtures keep `Created` by type only.
      body.Created = "2026-11-30T15:11:42.000Z";
      body.Mounts ??= [];
      const labels: Labels = {
        ...body.Config.Labels,
        "run.alchemy.owner": MARKER,
        "run.alchemy.revision": change.revision ?? REV,
        ...change.labels,
      };
      body.Config.Labels = Object.fromEntries(
        Object.entries(labels).filter(([, value]) => value !== undefined),
      );
      Object.assign(body, change.body);
      return { ...reply, body };
    })(),
    DockerApi.projectContainer("", appName, DockerApi.LOCAL),
  ).pipe(
    Effect.flatMap((found) =>
      found === undefined ? Effect.die(`no container in ${name}`) : Effect.succeed(found),
    ),
  );

const web = (change?: Parameters<typeof container>[2]) =>
  container("deploy/docker.getConfig.web-with-domain", MAIN.appName, change);
const box = (change?: Parameters<typeof container>[2]) =>
  container("deploy/docker.getConfig.box", MAIN.appName, change);

const row = (
  deploymentId: string,
  status: DeploymentRow["status"],
  title = TITLE,
): DeploymentRow => ({
  deploymentId,
  title,
  status,
  createdAt: STARTED,
  startedAt: STARTED,
  finishedAt: status === "running" ? null : STARTED + 2000,
  hasErrorMessage: false,
  commit: undefined,
});

const identity = (project: typeof MAIN): ComposeIdentity => ({ ...project, marker: MARKER });

const policy = (change: Partial<ComposePolicy> = {}): ComposePolicy => ({
  ...identity(MAIN),
  title: TITLE,
  rowIds: [],
  services: [
    { name: "web", replicas: 1, revision: REV },
    { name: "box", replicas: 1, revision: REV },
  ],
  routes: [WEB_ROUTE],
  restarts: new Map(),
  drainStartedAt: 0n,
  queueTimeout: Duration.minutes(5),
  timeout: Duration.minutes(10),
  settle: Duration.seconds(10),
  ...change,
});

/** Judge the same observation once a second from second 1, up to `seconds` polls; return every verdict. */
const judgeEach = (
  observation: (second: number) => Partial<ComposeObservation>,
  thePolicy: ComposePolicy,
  seconds = 30,
): ReadonlyArray<ComposeVerdict> => {
  const verdicts: Array<ComposeVerdict> = [];
  let memory: ComposeMemory = initialComposeMemory();
  for (let second = 1; second <= seconds; second++) {
    const verdict = judgeCompose(
      { rows: [], jobs: [], containers: undefined, ...observation(second) },
      memory,
      thePolicy,
      BigInt(second) * SECOND,
    );
    verdicts.push(verdict);
    if (verdict._tag !== "Continue") break;
    memory = verdict.memory;
  }
  return verdicts;
};

const last = (verdicts: ReadonlyArray<ComposeVerdict>) => verdicts[verdicts.length - 1]!;

/** The error of a failed verdict. */
const errorOf = (verdict: ComposeVerdict) =>
  verdict._tag === "Failed" ? verdict.error : expect.unreachable(`not failed: ${verdict._tag}`);

const done = { rows: [row("d1", "done")] };

/** The last verdict on the same containers behind a `done` row. */
const settled = (containers: ReadonlyArray<Container>, thePolicy: ComposePolicy) =>
  last(judgeEach(() => ({ ...done, containers }), thePolicy));

describe("routeLabels", () => {
  it.effect("gives exactly the Traefik labels Dokploy wrote for an HTTP domain", () =>
    Effect.gen(function* () {
      const recorded = yield* web();
      const traefik = Object.fromEntries(
        Object.entries(recorded.labels).filter(([key]) => key.startsWith("traefik.")),
      );
      expect(routeLabels(MAIN.appName, [WEB_ROUTE])).toEqual(traefik);
    }),
  );

  it.effect(
    "gives the redirecting web router and the TLS websecure router of an HTTPS domain",
    () =>
      Effect.gen(function* () {
        const recorded = yield* container("https/docker.getConfig.https", HTTPS.appName);
        const traefik = Object.fromEntries(
          Object.entries(recorded.labels).filter(([key]) => key.startsWith("traefik.")),
        );
        expect(routeLabels(HTTPS.appName, [PLAIN_ROUTE, SECURE_ROUTE])).toEqual(traefik);
        const router = `${HTTPS.appName}-620`;
        expect(traefik).toMatchObject({
          [`traefik.http.routers.${router}-web.middlewares`]: "redirect-to-https@file",
          [`traefik.http.routers.${router}-websecure.tls`]: "true",
          [`traefik.http.routers.${router}-websecure.service`]: `${router}-websecure`,
        });
      }),
  );

  it.effect("drops the websecure router and the redirect once HTTPS is off", () =>
    Effect.gen(function* () {
      const recorded = yield* container("https/docker.getConfig.https-off", HTTPS.appName);
      const traefik = Object.fromEntries(
        Object.entries(recorded.labels).filter(([key]) => key.startsWith("traefik.")),
      );
      expect(routeLabels(HTTPS.appName, [PLAIN_ROUTE, { ...SECURE_ROUTE, https: false }])).toEqual(
        traefik,
      );
    }),
  );

  it("names a certificate resolver for Let's Encrypt, and nothing for a service without routes", () => {
    const labels = routeLabels("app", [{ ...SECURE_ROUTE, certificateType: "letsencrypt" }]);
    expect(labels["traefik.http.routers.app-620-websecure.tls.certresolver"]).toBe("letsencrypt");
    expect(labels["traefik.http.routers.app-620-websecure.tls"]).toBeUndefined();
    expect(routeLabels("app", [])).toEqual({});
  });
});

describe("judgeCompose", () => {
  it.effect(
    "succeeds once every service runs its containers of this deploy for the settle interval",
    () =>
      Effect.gen(function* () {
        const containers = [yield* web(), yield* box()];
        const verdicts = judgeEach(() => ({ ...done, containers }), policy());
        expect(verdicts).toHaveLength(11);
        expect(last(verdicts)).toEqual({
          _tag: "Succeeded",
          result: {
            deploymentId: "d1",
            title: TITLE,
            finishedAt: STARTED + 2000,
            containers: { web: [containers[0]!.id], box: [containers[1]!.id] },
          },
        });
      }),
  );

  it.effect("verifies an HTTPS domain's routers", () =>
    Effect.gen(function* () {
      const containers = [yield* container("https/docker.getConfig.https", HTTPS.appName)];
      const verdict = last(
        judgeEach(
          () => ({ ...done, containers }),
          policy({
            ...identity(HTTPS),
            services: [{ name: "web", replicas: 1, revision: REV }],
            routes: [PLAIN_ROUTE, SECURE_ROUTE],
          }),
        ),
      );
      expect(verdict._tag).toBe("Succeeded");
    }),
  );

  it.effect("keeps a row ours by id after a Git build overwrites its title", () =>
    Effect.gen(function* () {
      const containers = [yield* web(), yield* box()];
      const verdict = last(
        judgeEach(
          (second) => ({
            rows: [second === 1 ? row("d1", "running") : row("d1", "done", "Deploy commit abc")],
            containers,
          }),
          policy(),
        ),
      );
      expect(verdict).toMatchObject({ _tag: "Succeeded", result: { deploymentId: "d1" } });
    }),
  );

  it.effect("waits out an unstable restart count before it settles", () =>
    Effect.gen(function* () {
      const steady = yield* box();
      const restarted = yield* box({ body: { RestartCount: 1 } });
      const front = yield* web();
      const verdicts = judgeEach(
        (second) => ({ ...done, containers: [front, second < 5 ? steady : restarted] }),
        policy(),
      );
      // Settled from second 5, the first poll after the restart.
      expect(verdicts).toHaveLength(15);
      expect(last(verdicts)._tag).toBe("Succeeded");
    }),
  );

  it.effect("waits while a container is starting or its health check has not passed", () =>
    Effect.gen(function* () {
      const starting = yield* box({
        body: { State: { Status: "running", ExitCode: 0, Health: { Status: "starting" } } },
      });
      const created = yield* box({ body: { State: { Status: "created", ExitCode: 0 } } });
      for (const pending of [starting, created]) {
        const verdicts = judgeEach(
          () => ({ ...done, containers: [pending] }),
          policy({ services: [{ name: "box", replicas: 1, revision: REV }], routes: [] }),
          20,
        );
        expect(verdicts.every((verdict) => verdict._tag === "Continue")).toBe(true);
      }
    }),
  );

  it.effect("fails a crash loop although the row is done", () =>
    Effect.gen(function* () {
      const crash = yield* container(
        "failures/docker.getConfig.crash",
        "alchemy-test-compose-crash-owni8w",
      );
      const thePolicy = policy({
        composeId: "Fpn0k6ULPWQldxIXxhL0E",
        appName: "alchemy-test-compose-crash-owni8w",
        services: [{ name: "box", replicas: 1, revision: REV }],
        routes: [],
      });
      const error = errorOf(last(judgeEach(() => ({ ...done, containers: [crash] }), thePolicy)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentFailed",
        status: "done",
        reason: "crash-loop",
        service: "box",
        containerId: "751284a2274d",
        restarts: 5,
        exitCode: 3,
      });
      expect(error.message).toContain("service box, container 751284a2274d");
      // Restarts before the send do not count.
      const before = new Map([[crash.id, 4]]);
      const verdicts = judgeEach(
        () => ({ ...done, containers: [crash] }),
        { ...thePolicy, restarts: before },
        5,
      );
      expect(verdicts.every((verdict) => verdict._tag === "Continue")).toBe(true);
    }),
  );

  it.effect("reports no exit code for a crash loop caught while the container runs", () =>
    Effect.gen(function* () {
      const between = yield* box({
        body: { RestartCount: 5, State: { Status: "running", ExitCode: 0 } },
      });
      const error = errorOf(
        last(
          judgeEach(
            () => ({ ...done, containers: [between] }),
            policy({ services: [{ name: "box", replicas: 1, revision: REV }], routes: [] }),
          ),
        ),
      );
      expect(error).toMatchObject({ reason: "crash-loop", service: "box", restarts: 5 });
      expect(error).not.toHaveProperty("exitCode");
      expect(error.message).not.toContain("exit code");
    }),
  );

  it.effect("fails an unhealthy container although the row is done", () =>
    Effect.gen(function* () {
      const sick = yield* container(
        "failures/docker.getConfig.unhealthy",
        "alchemy-test-compose-unhealthy-al1itr",
      );
      const error = errorOf(
        last(
          judgeEach(
            () => ({ ...done, containers: [sick] }),
            policy({
              composeId: "FCJFTj9sVQ1o0bRpBlnTZ",
              appName: "alchemy-test-compose-unhealthy-al1itr",
              services: [{ name: "box", replicas: 1, revision: REV }],
              routes: [],
            }),
          ),
        ),
      );
      expect(error).toMatchObject({
        reason: "unhealthy",
        service: "box",
        containerId: "9a8bac129cf8",
      });
    }),
  );

  it.effect("fails a container that exited, with its exit code", () =>
    Effect.gen(function* () {
      const exited = yield* box({ body: { State: { Status: "exited", ExitCode: 2 } } });
      const error = errorOf(settled([yield* web(), exited], policy()));
      expect(error).toMatchObject({ reason: "exited", service: "box", exitCode: 2 });
    }),
  );

  it.effect("fails a missing image's error row, naming the earlier containers that still run", () =>
    Effect.gen(function* () {
      const old = [yield* web({ revision: OLD_REV }), yield* box({ revision: OLD_REV })];
      const error = errorOf(
        last(
          judgeEach(
            (second) => ({
              rows: [row("d1", second === 1 ? "running" : "error")],
              containers: old,
            }),
            policy({ restarts: new Map(old.map((container) => [container.id, 0])) }),
          ),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentFailed",
        status: "error",
        reason: "deployment-error",
        running: ["1232a1870199", "70a3df258216"],
        earlier: ["1232a1870199", "70a3df258216"],
      });
      expect(error.message).toContain(
        "These containers are still running: 1232a1870199, 70a3df258216. Of these, 1232a1870199, 70a3df258216 came from an earlier deploy.",
      );
    }),
  );

  it.effect("calls no container of an error row earlier unless it ran before the send", () =>
    Effect.gen(function* () {
      // A first deploy started web before box failed.
      const containers = [yield* web()];
      const error = errorOf(
        last(judgeEach(() => ({ rows: [row("d1", "error")], containers }), policy())),
      );
      expect(error).toMatchObject({ running: ["70a3df258216"], earlier: [] });
      expect(error.message).toContain("These containers are still running: 70a3df258216.");
      expect(error.message).not.toContain("earlier");
    }),
  );

  it.effect("calls a container without this Compose's labels foreign, one-off ones too", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<Labels> = [
        { "run.alchemy.owner": undefined },
        { "run.alchemy.owner": `${MARKER}x` },
        { "dokploy.application.id": "another-compose" },
        { "com.docker.compose.project": "another-project" },
        { "run.alchemy.owner": undefined, "com.docker.compose.oneoff": "True" },
      ];
      for (const labels of cases) {
        const stranger = yield* box({ labels, body: { Id: "f".repeat(64) } });
        const error = errorOf(settled([yield* web(), yield* box(), stranger], policy()));
        expect(error).toMatchObject({
          _tag: "Dokploy.ComposeDeploymentAmbiguous",
          cause: "foreign-container",
          deploymentId: "d1",
          containerId: "ffffffffffff",
        });
      }
    }),
  );

  it.effect("leaves out a one-off container of this Compose", () =>
    Effect.gen(function* () {
      const oneOff = yield* box({
        revision: OLD_REV,
        labels: { "com.docker.compose.oneoff": "True" },
        body: { Id: "e".repeat(64), State: { Status: "exited", ExitCode: 1 } },
      });
      const verdict = settled([yield* web(), yield* box(), oneOff], policy());
      expect(verdict._tag).toBe("Succeeded");
    }),
  );

  it.effect(
    "fails a container of another revision, or of a service the file does not declare",
    () =>
      Effect.gen(function* () {
        const stale = errorOf(settled([yield* web(), yield* box({ revision: OLD_REV })], policy()));
        expect(stale).toMatchObject({
          reason: "config-changed",
          service: "box",
          containerId: "1232a1870199",
        });
        const gone = yield* box({
          labels: { "com.docker.compose.service": "gone" },
          body: { Id: "d".repeat(64) },
        });
        const orphan = errorOf(settled([yield* web(), yield* box(), gone], policy()));
        expect(orphan).toMatchObject({
          reason: "config-changed",
          service: "gone",
          containerId: "dddddddddddd",
        });
      }),
  );

  it.effect("fails a service that runs another count of containers than the file asks for", () =>
    Effect.gen(function* () {
      const containers = [yield* web(), yield* box()];
      const services: ReadonlyArray<ExpectedService> = [
        { name: "web", replicas: 1, revision: REV },
        { name: "box", replicas: 2, revision: REV },
      ];
      const error = errorOf(last(judgeEach(() => ({ ...done, containers }), policy({ services }))));
      expect(error).toMatchObject({ reason: "wrong-count", service: "box", expected: 2, found: 1 });
      expect(error.message).toContain("The file asks for 2 container(s) and 1 run this deploy.");
    }),
  );

  it.effect("fails a removed route whose labels are still on a container", () =>
    Effect.gen(function* () {
      // The domain was deleted, and web still carries its router.
      const both = [yield* web(), yield* box()];
      const gone = errorOf(settled(both, policy({ routes: [] })));
      expect(gone).toMatchObject({
        reason: "route-mismatch",
        service: "web",
        containerId: "70a3df258216",
      });
      // HTTPS was turned off, and the websecure router is still there.
      const https = yield* container("https/docker.getConfig.https", HTTPS.appName);
      const offPolicy = policy({
        ...identity(HTTPS),
        services: [{ name: "web", replicas: 1, revision: REV }],
        routes: [PLAIN_ROUTE, { ...SECURE_ROUTE, https: false }],
      });
      expect(errorOf(settled([https], offPolicy))).toMatchObject({
        reason: "route-mismatch",
      });
      // A route on the other service, or none at all.
      const moved = policy({ routes: [{ ...WEB_ROUTE, service: "box" }] });
      expect(errorOf(settled(both, moved))).toMatchObject({
        reason: "route-mismatch",
      });
    }),
  );

  it.effect("fails a route whose link, network or port differs from what Dokploy writes", () =>
    Effect.gen(function* () {
      const router = `${MAIN.appName}-529-web`;
      for (const labels of [
        { [`traefik.http.routers.${router}.service`]: "elsewhere" },
        { "traefik.docker.network": "bridge" },
        { "traefik.enable": undefined },
        { [`traefik.http.services.${router}.loadbalancer.server.port`]: "8080" },
      ] satisfies ReadonlyArray<Labels>) {
        const error = errorOf(settled([yield* web({ labels }), yield* box()], policy()));
        expect(error).toMatchObject({ reason: "route-mismatch", service: "web" });
      }
    }),
  );

  it.effect("never counts an empty or partial listing, and times out verifying", () =>
    Effect.gen(function* () {
      const verdicts = judgeEach(() => ({ ...done, containers: undefined }), policy(), 700);
      expect(verdicts).toHaveLength(601);
      expect(errorOf(last(verdicts))).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentTimedOut",
        phase: "verifying",
        deploymentId: "d1",
      });
    }),
  );

  it.effect("times out on the poll that passes both the deadline and the settle interval", () =>
    Effect.gen(function* () {
      const containers = [yield* web(), yield* box()];
      // Ready from second 1: settled at second 11, past the deadline at 10.5.
      const verdicts = judgeEach(
        () => ({ ...done, containers }),
        policy({ timeout: Duration.millis(9500), settle: Duration.seconds(10) }),
      );
      expect(verdicts).toHaveLength(11);
      expect(errorOf(last(verdicts))).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentTimedOut",
        phase: "verifying",
      });
    }),
  );

  it.effect("fails a cancelled row, and a duplicate title", () =>
    Effect.gen(function* () {
      const cancelled = errorOf(
        last(judgeEach(() => ({ rows: [row("d1", "cancelled")] }), policy())),
      );
      expect(cancelled).toMatchObject({ reason: "deployment-cancelled" });
      // Unread containers are not named.
      expect(cancelled).not.toHaveProperty("running");
      expect(
        errorOf(
          last(judgeEach(() => ({ rows: [row("d1", "done"), row("d2", "done")] }), policy())),
        ),
      ).toMatchObject({ _tag: "Dokploy.ComposeDeploymentAmbiguous", cause: "duplicate-title" });
    }),
  );
});

// ---------------------------------------------------------------------------
// The inventory and the loop, under the test clock, against a scripted project.

interface Frame {
  readonly rows?: ReadonlyArray<DeploymentRow>;
  readonly jobs?: ReadonlyArray<QueueJob>;
  /** The project's containers; `undefined` in the map means listed but not found. */
  readonly containers?: ReadonlyArray<Container | { readonly id: string; readonly missing: true }>;
  /** Every container on the server. */
  readonly server?: ReadonlyArray<ProjectContainer>;
  /**
   * How containers of `server` that `containers` does not hold inspect;
   * any other one of `server` inspects with no label.
   */
  readonly others?: ReadonlyArray<Container | { readonly id: string; readonly missing: true }>;
}

/** A container with no label, as another workload's inspects. */
const stranger = (containerId: string): Container => ({
  id: containerId.padEnd(64, "0"),
  createdAt: STARTED,
  status: "running",
  exitCode: 0,
  health: undefined,
  restartCount: 0,
  mounts: [],
  labels: {},
});

const line = (id: string): ProjectContainer => ({
  containerId: id.slice(0, 12),
  name: "x",
  state: "running",
});

const scripted = (world: (title: string | undefined, sentAt: number | undefined) => Frame) => {
  let start: number | undefined;
  let title: string | undefined;
  let sentAt: number | undefined;
  const sends: Array<{ readonly title: string; readonly description: string }> = [];
  const calls: Array<string> = [];
  const now = Effect.map(Clock.currentTimeMillis, (ms) => {
    start ??= ms;
    return (ms - start) / 1000;
  });
  const frame = (call: string) =>
    Effect.map(now, (at) => {
      calls.push(call);
      return world(title, sentAt === undefined ? undefined : at - sentAt);
    });
  const reads: ComposeReads = {
    rows: () => Effect.map(frame("rows"), (f) => f.rows ?? []),
    queue: () => Effect.map(frame("queue"), (f) => f.jobs ?? []),
    containers: () =>
      Effect.map(frame("containers"), (f) => (f.containers ?? []).map((item) => line(item.id))),
    serverContainers: () => Effect.map(frame("server"), (f) => f.server ?? []),
    inspect: (containerId) =>
      Effect.map(frame("inspect"), (f) => {
        const found = [...(f.containers ?? []), ...(f.others ?? [])].find((item) =>
          item.id.startsWith(containerId),
        );
        if (found !== undefined) return "missing" in found ? undefined : found;
        const listed = (f.server ?? []).some((item) => item.containerId === containerId);
        return listed ? stranger(containerId) : undefined;
      }),
    send: (input) =>
      Effect.map(now, (at) => {
        calls.push("send");
        title = input.title;
        sentAt = at;
        sends.push(input);
        return "sent" as const;
      }),
  };
  return { reads, sends, calls };
};

const run = <E>(reads: ComposeReads<E>, change: { readonly neverDeployed?: boolean } = {}) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      Effect.exit(
        Effect.gen(function* () {
          const drained = yield* drainCompose(reads, { composeId: MAIN.composeId });
          return yield* rolloutCompose(reads, drained, {
            ...identity(MAIN),
            logicalId: "Stack",
            services: policy().services,
            routes: [WEB_ROUTE],
            settle: Duration.seconds(3),
            ...change,
          });
        }),
      ),
    );
    yield* TestClock.adjust("2 hours");
    return yield* Fiber.join(fiber);
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

/** A deploy that runs for a second, then leaves `after` running. */
const deployWorld =
  (
    before: Frame["containers"],
    after: Frame["containers"],
    status: DeploymentRow["status"] = "done",
  ) =>
  (title: string | undefined, sent: number | undefined): Frame => {
    if (title === undefined || sent === undefined) return { containers: before };
    if (sent < 1) return { rows: [row("d1", "running", title)], containers: before };
    return { rows: [row("d1", status, title)], containers: status === "done" ? after : before };
  };

/** Dokploy's own container, which shows that a listing of every container read Docker. */
const PANEL: ProjectContainer = {
  containerId: "d0d0d0d0d0d0",
  name: "dokploy.1.abcdefghijklmnopqrstuvwxy",
  state: "running",
};

/** `world` with a listing of every container that holds Dokploy's own and the project's. */
const witnessed =
  (world: (title: string | undefined, sent: number | undefined) => Frame) =>
  (title: string | undefined, sent: number | undefined): Frame => {
    const frame = world(title, sent);
    return { ...frame, server: [PANEL, ...(frame.containers ?? []).map((item) => line(item.id))] };
  };

/** Every container on the server as the Compose probe listed it after a failed first deploy. */
const serverAfterFailure = against(
  "docker.getContainersByAppNameMatch",
  fixtureReply("compose/absence/docker.getContainersByAppNameMatch.all-absence-failed"),
  DockerApi.serverContainers(DockerApi.LOCAL),
);

describe("projectInventory", () => {
  it.effect("takes an empty listing as an empty project for a Compose never deployed", () =>
    Effect.gen(function* () {
      const { reads, calls } = scripted(() => ({}));
      const input = { ...identity(MAIN), withheld: "delete" as const };
      expect(yield* projectInventory(reads, { ...input, neverDeployed: true })).toEqual([]);
      expect(calls).not.toContain("server");
      const error = yield* Effect.flip(projectInventory(reads, { ...input, neverDeployed: false }));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "absence-unproven",
        withheld: "delete",
        containerIds: [],
      });
      expect(error.message).toContain("Nothing was deleted.");
    }),
  );

  it.effect(
    "takes an empty listing as an empty project when every container's listing holds Dokploy's own and none of the project's",
    () =>
      Effect.gen(function* () {
        const server = yield* serverAfterFailure;
        const input = { ...identity(MAIN), neverDeployed: false, withheld: "deploy" as const };
        expect(yield* projectInventory(scripted(() => ({ server })).reads, input)).toEqual([]);
        // Docker is not shown to be read without Dokploy's own container.
        const others = [
          { containerId: "0123456789ab", name: "dokploy-traefik", state: "running" },
          { containerId: "abcdef012345", name: "other-app-web-1", state: "running" },
        ];
        for (const listed of [[], others]) {
          const error = yield* Effect.flip(
            projectInventory(scripted(() => ({ server: listed })).reads, input),
          );
          expect(error).toMatchObject({ reason: "absence-unproven", containerIds: [] });
        }
      }),
  );

  it.effect(
    "finds the project by its label in the listing of every container, whatever the names",
    () =>
      Effect.gen(function* () {
        const server = yield* serverAfterFailure;
        const input = { ...identity(MAIN), neverDeployed: false, withheld: "delete" as const };
        // The filter answered no container, as a failed one does. A container
        // with a name of its own carries the project's label.
        const id = "c0ffee000001".padEnd(64, "1");
        const listed = [
          ...server,
          { containerId: id.slice(0, 12), name: "debug", state: "running" },
        ];
        const inventory = (others: Frame["others"]) =>
          projectInventory(scripted(() => ({ server: listed, others })).reads, input);
        const foreign = yield* web({ labels: { "run.alchemy.owner": "other" }, body: { Id: id } });
        expect(yield* Effect.flip(inventory([foreign]))).toMatchObject({
          reason: "foreign",
          containerIds: [id.slice(0, 12)],
        });
        const own = yield* web({ body: { Id: id } });
        expect(yield* inventory([own])).toEqual([own]);
        expect(yield* Effect.flip(inventory([{ id, missing: true }]))).toMatchObject({
          reason: "unreadable",
          containerIds: [id.slice(0, 12)],
        });
        // One with another project's label is not in it.
        const other = yield* web({
          labels: { "com.docker.compose.project": "another-project" },
          body: { Id: id },
        });
        expect(yield* inventory([other])).toEqual([]);
      }),
  );

  it.effect(
    "reads a server's project between two reads of its node, and trusts no empty listing there",
    () =>
      Effect.gen(function* () {
        const traefik = [
          { containerId: "7a7a7a7a7a7a", name: "dokploy-traefik", state: "running" },
        ];
        let proven = true;
        /** A server's reads: shown to come from its node while `proven`. */
        const onServer = (script: ReturnType<typeof scripted>): ComposeReads => ({
          ...script.reads,
          bracket: (reads) => Effect.map(reads, (value) => (proven ? value : undefined)),
          witnessed: (listing) => listing.some((line) => line.name === "dokploy-traefik"),
        });
        const input = { ...identity(MAIN), neverDeployed: true, withheld: "delete" as const };
        const script = scripted(() => ({ server: traefik }));
        expect(yield* projectInventory(onServer(script), input)).toEqual([]);
        // A Compose never deployed by this resource is still read there.
        expect(script.calls).toEqual(["containers", "server", "inspect"]);
        proven = false;
        const unproven = yield* Effect.flip(projectInventory(onServer(script), input));
        expect(unproven).toMatchObject({
          _tag: "Dokploy.ComposeContainersUnverifiable",
          reason: "server-unproven",
          withheld: "delete",
          containerIds: [],
        });
        expect(unproven.message).toContain("Nothing was deleted.");
        // The panel's own container shows nothing on a server.
        proven = true;
        const panel = yield* serverAfterFailure;
        const error = yield* Effect.flip(
          projectInventory(onServer(scripted(() => ({ server: panel }))), input),
        );
        expect(error).toMatchObject({ reason: "absence-unproven" });
      }),
  );

  it.effect("inspects a server's containers a few at a time within its node's bracket", () =>
    Effect.gen(function* () {
      const traefik = { containerId: "7a7a7a7a7a7a", name: "dokploy-traefik", state: "running" };
      const server = [
        traefik,
        ...Array.from({ length: 20 }, (_, index) => line(`${index}`.padStart(12, "0"))),
      ];
      const script = scripted(() => ({ server }));
      // Each inspection takes a second, and the bracket ends after ten.
      const reads: ComposeReads = {
        ...script.reads,
        inspect: (containerId, appName) =>
          Effect.andThen(Effect.sleep("1 second"), script.reads.inspect(containerId, appName)),
        bracket: (effect) =>
          Effect.map(Effect.timeoutOption(effect, "10 seconds"), Option.getOrUndefined),
        witnessed: (listing) => listing.some((item) => item.name === "dokploy-traefik"),
      };
      const fiber = yield* Effect.forkChild(
        projectInventory(reads, { ...identity(MAIN), neverDeployed: false, withheld: "delete" }),
      );
      yield* TestClock.adjust("1 minute");
      expect(yield* Fiber.join(fiber)).toEqual([]);
      expect(script.calls.filter((call) => call === "inspect")).toHaveLength(server.length);
    }),
  );

  it.effect("refuses a container listed and then not found", () =>
    Effect.gen(function* () {
      const { reads } = scripted(() => ({
        containers: [{ id: "a".repeat(64), missing: true }],
        server: [PANEL],
      }));
      const error = yield* Effect.flip(
        projectInventory(reads, { ...identity(MAIN), neverDeployed: true, withheld: "deploy" }),
      );
      expect(error).toMatchObject({ reason: "unreadable", containerIds: ["aaaaaaaaaaaa"] });
    }),
  );

  it.effect("finds a container of the project that a listing holding others left out", () =>
    Effect.gen(function* () {
      const own = yield* web();
      const id = "c0ffee000002".padEnd(64, "2");
      // Custom-named, with the project's label and another owner.
      const foreign = yield* web({ labels: { "run.alchemy.owner": "other" }, body: { Id: id } });
      const input = { ...identity(MAIN), neverDeployed: false, withheld: "delete" as const };
      const server = [
        PANEL,
        line(own.id),
        { containerId: id.slice(0, 12), name: "debug", state: "running" },
      ];
      // The filter answers only the Compose's own container.
      const script = scripted(() => ({ containers: [own], server, others: [foreign] }));
      expect(yield* Effect.flip(projectInventory(script.reads, input))).toMatchObject({
        reason: "foreign",
        containerIds: [id.slice(0, 12)],
      });
      expect(script.calls).toContain("server");
      // Nor is a listing that holds containers taken whole without Docker shown read.
      const unwitnessed = scripted(() => ({ containers: [own], server: server.slice(1) }));
      expect(yield* Effect.flip(projectInventory(unwitnessed.reads, input))).toMatchObject({
        reason: "absence-unproven",
      });
      // With nothing else of the project there, the listing's containers are the project.
      const whole = scripted(() => ({ containers: [own], server: server.slice(0, 2) }));
      expect(yield* projectInventory(whole.reads, input)).toEqual([own]);
    }),
  );
});

describe("projectAbsence", () => {
  it.effect("finds a container of the project that a listing holding others left out", () =>
    Effect.gen(function* () {
      const unrelated = stranger("0badc0ffee01");
      const id = "c0ffee000003".padEnd(64, "3");
      const left = yield* web({ labels: { "run.alchemy.owner": "other" }, body: { Id: id } });
      const server = [
        PANEL,
        line(unrelated.id),
        { containerId: id.slice(0, 12), name: "debug", state: "running" },
      ];
      const script = scripted(() => ({ containers: [unrelated], server, others: [left] }));
      expect(yield* projectAbsence(script.reads, { ...identity(MAIN), recorded: [] })).toEqual({
        _tag: "Left",
        survivors: [],
        ambiguous: [id.slice(0, 12)],
      });
    }),
  );
});

describe("rolloutCompose", () => {
  it.effect(
    "reads the project before the send, sends once and succeeds after the settle interval",
    () =>
      Effect.gen(function* () {
        const running = [yield* web(), yield* box()];
        const script = scripted(deployWorld([], running));
        const exit = yield* run(script.reads, { neverDeployed: true });
        expect(exit).toMatchObject({ _tag: "Success", value: { deploymentId: "d1" } });
        expect(script.sends).toHaveLength(1);
        expect(script.sends[0]).toMatchObject({ description: "alchemy-dokploy Stack" });
        expect(script.calls.slice(0, 6)).toEqual([
          "rows",
          "queue",
          "rows",
          "queue",
          "containers",
          "send",
        ]);
      }),
  );

  it.effect("sends nothing when a foreign container is in the project", () =>
    Effect.gen(function* () {
      const stranger = yield* web({ labels: { "run.alchemy.owner": undefined } });
      const script = scripted(witnessed(deployWorld([stranger, yield* box()], [])));
      const error = failureOf(yield* run(script.reads));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeContainersUnverifiable",
        reason: "foreign",
        withheld: "deploy",
        containerIds: ["70a3df258216"],
      });
      expect(error?.message).toContain("The deploy was not sent.");
      expect(script.sends).toHaveLength(0);
    }),
  );

  it.effect("sends nothing when an empty listing is not shown to be an empty project", () =>
    Effect.gen(function* () {
      const script = scripted(deployWorld([], []));
      expect(failureOf(yield* run(script.reads))).toMatchObject({ reason: "absence-unproven" });
      expect(script.sends).toHaveLength(0);
    }),
  );

  it.effect("retries a first deploy that failed and left no container", () =>
    Effect.gen(function* () {
      const server = yield* serverAfterFailure;
      const failed = scripted((title, sent) => ({
        ...deployWorld([], [], "error")(title, sent),
        server,
      }));
      expect(failureOf(yield* run(failed.reads, { neverDeployed: true }))).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentFailed",
        reason: "deployment-error",
      });
      // The provider has recorded a send, so the retry proves the project empty.
      const running = [yield* web(), yield* box()];
      const retry = scripted((title, sent) => ({
        ...deployWorld([], running)(title, sent),
        server,
      }));
      const exit = yield* run(retry.reads, { neverDeployed: false });
      expect(exit).toMatchObject({ _tag: "Success", value: { deploymentId: "d1" } });
      expect(retry.sends).toHaveLength(1);
      // Each container of the server is inspected for the project's label before the send.
      const calls = retry.calls.slice(0, retry.calls.indexOf("send") + 1);
      expect(calls.filter((call) => call !== "inspect")).toEqual([
        "rows",
        "queue",
        "rows",
        "queue",
        "containers",
        "server",
        "send",
      ]);
      expect(calls.filter((call) => call === "inspect")).toHaveLength(server.length);
    }),
  );

  it.effect("times out when the listing stays empty after the deploy", () =>
    Effect.gen(function* () {
      const script = scripted(deployWorld([], []));
      const error = failureOf(yield* run(script.reads, { neverDeployed: true }));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentTimedOut",
        phase: "verifying",
      });
      expect(script.sends).toHaveLength(1);
    }),
  );

  it.effect("never counts a poll with a listed container it could not inspect", () =>
    Effect.gen(function* () {
      const front = yield* web();
      const script = scripted(
        deployWorld([], [front, { id: "b".repeat(64), missing: true }, yield* box()]),
      );
      const error = failureOf(yield* run(script.reads, { neverDeployed: true }));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentTimedOut",
        phase: "verifying",
      });
    }),
  );

  it.effect("fails a missing image's error row while the earlier containers keep running", () =>
    Effect.gen(function* () {
      const old = [yield* web({ revision: OLD_REV }), yield* box({ revision: OLD_REV })];
      const script = scripted(witnessed(deployWorld(old, [], "error")));
      expect(failureOf(yield* run(script.reads))).toMatchObject({
        reason: "deployment-error",
        running: ["1232a1870199", "70a3df258216"],
        earlier: ["1232a1870199", "70a3df258216"],
      });
    }),
  );

  it.effect("fails an error row although its containers could not be inspected", () =>
    Effect.gen(function* () {
      const old = [yield* web({ revision: OLD_REV }), yield* box({ revision: OLD_REV })];
      /** The script's reads, with every inspect failing once a row is `status`. */
      const failingOnce = (status: DeploymentRow["status"]) => {
        const script = scripted(witnessed(deployWorld(old, old, status)));
        let failing = false;
        const reads: ComposeReads<string> = {
          ...script.reads,
          rows: (composeId) =>
            Effect.map(script.reads.rows(composeId), (rows) => {
              failing = rows.some((item) => item.status === status);
              return rows;
            }),
          inspect: (containerId, appName) =>
            failing ? Effect.fail("inspect failed") : script.reads.inspect(containerId, appName),
        };
        return run(reads);
      };
      const error = failureOf(yield* failingOnce("error"));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentFailed",
        reason: "deployment-error",
      });
      expect(error).not.toHaveProperty("running");
      // Behind a done row the read's own error stands.
      expect(failureOf(yield* failingOnce("done"))).toBe("inspect failed");
    }),
  );

  it.effect("never counts a poll on a server that its node does not bracket", () =>
    Effect.gen(function* () {
      const running = [yield* web(), yield* box()];
      const traefik = [{ containerId: "7a7a7a7a7a7a", name: "dokploy-traefik", state: "running" }];
      const script = scripted((title, sent) => ({
        ...deployWorld([], running)(title, sent),
        server: traefik,
      }));
      let brackets = 0;
      // The baseline before the send is proven; no poll after it is.
      const reads: ComposeReads = {
        ...script.reads,
        bracket: (effect) =>
          Effect.map(effect, (value) => (script.sends.length === 0 ? value : undefined)),
        witnessed: (listing) => listing.some((line) => line.name === "dokploy-traefik"),
      };
      const counted: ComposeReads = {
        ...reads,
        bracket: (effect) => {
          brackets++;
          return reads.bracket!(effect);
        },
      };
      const error = failureOf(yield* run(counted, { neverDeployed: true }));
      expect(error).toMatchObject({
        _tag: "Dokploy.ComposeDeploymentTimedOut",
        phase: "verifying",
      });
      expect(script.sends).toHaveLength(1);
      expect(brackets).toBeGreaterThan(2);
    }),
  );

  it.effect("counts restarts from the send for a container the deploy kept", () =>
    Effect.gen(function* () {
      const kept = yield* box({ body: { RestartCount: 7 } });
      const twice = yield* box({ body: { RestartCount: 9 } });
      const script = scripted(
        witnessed(deployWorld([yield* web({ revision: OLD_REV }), kept], [yield* web(), twice])),
      );
      const exit = yield* run(script.reads);
      expect(exit._tag).toBe("Success");
    }),
  );
});
