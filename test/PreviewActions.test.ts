import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Logger, References } from "effect";
import * as TestClock from "effect/testing/TestClock";
import type { ApplicationAttributes } from "../src/Application.ts";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { deployPreview, type PreviewOptions } from "../src/PreviewActions.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, stamp } from "./recordingDokploy.ts";
import { exportedWithValue, recordingLogger, recordingTracer } from "./telemetry.ts";

// The preview action against a fake Dokploy v0.32.3 that keeps previews in
// memory as `services/preview-deployment.ts` does: a create finds the
// preview of the branch or tag that no pull request made, or makes one, then
// queues its deploy. The job leaves the queue and its row ends as the test
// says, two listings after it was queued. Build output carries BUILD_CANARY.

const BUILD_CANARY = "alchemy-test-build-canary-71d3";

const MARKER = workloadMarker({ stack: "app", stage: "prod", logicalId: "Web" }, "created", "a1");

/** The attributes a deploy of the application recorded, those the action reads. */
const web = (change: Partial<ApplicationAttributes> = {}) =>
  ({
    applicationId: "a1",
    appName: "web-x1y2z3",
    markerValue: MARKER,
    environmentId: "e1",
    projectId: "p1",
    claimed: true,
    target: stamp,
    ...change,
  }) as ApplicationAttributes;

interface Preview {
  previewDeploymentId: string;
  branch: string | null;
  imageTag: string | null;
  pullRequestId: string | null;
  deployments: Array<{ deploymentId: string; status: string }>;
}

const lost: Reply = {
  status: 502,
  body: { message: "Bad Gateway", code: "INTERNAL_SERVER_ERROR" },
};

const world = () => {
  const application: Record<string, any> = {
    applicationId: "a1",
    appName: "web-x1y2z3",
    environmentId: "e1",
    environment: { projectId: "p1", project: { organizationId: "org-1" } },
    serverId: null,
    labelsSwarm: { [MARKER_LABEL]: MARKER },
    sourceType: "github",
    previewIsolatedVolumes: true,
    mounts: [],
    env: `TOKEN=${BUILD_CANARY}`,
  };
  const previews: Array<Preview> = [];
  const queue: Array<{ previewDeploymentId: string; polls: number }> = [];
  const state = {
    version: "v0.32.3",
    ends: "done" as "done" | "error" | "cancelled" | "running",
    nodes: ["node-1"],
    ids: 0,
    answer: (real: () => Reply): Reply => real(),
    /** Runs on each reading of a preview's rows. */
    onRows: () => {},
    previewsDown: false,
    queueDown: false,
    listDelay: undefined as Reply["delay"],
  };

  const add = (change: Partial<Preview>) => {
    const row: Preview = {
      previewDeploymentId: `p${++state.ids}`,
      branch: null,
      imageTag: null,
      pullRequestId: null,
      deployments: [],
      ...change,
    };
    previews.unshift(row);
    return row;
  };

  const start = (previewDeploymentId: string) => {
    queue.push({ previewDeploymentId, polls: 0 });
  };

  /** One reading of a preview's rows moves its oldest job on: first a row, then its end. */
  const advance = (row: Preview) => {
    const job = queue.find((item) => item.previewDeploymentId === row.previewDeploymentId);
    if (job === undefined) return;
    job.polls += 1;
    if (job.polls === 2) {
      row.deployments.unshift({ deploymentId: `d${++state.ids}`, status: "running" });
    }
    if (job.polls === 3 && state.ends !== "running") {
      row.deployments[0]!.status = state.ends;
      queue.splice(queue.indexOf(job), 1);
    }
  };

  const upsert = (body: any): Reply => {
    const existing = previews.find(
      (row) =>
        row.pullRequestId === null &&
        (body.branch === undefined ? row.imageTag === body.tag : row.branch === body.branch),
    );
    const row = existing ?? add({ branch: body.branch ?? null, imageTag: body.tag ?? null });
    start(row.previewDeploymentId);
    return ok({
      previewDeploymentId: row.previewDeploymentId,
      url: `http://preview-${row.previewDeploymentId}.example.invalid`,
    });
  };

  const fake = recordingDokploy({
    "settings.getDokployVersion": () => ok(state.version),
    "application.one": () => ok(application),
    "previewDeployment.all": () =>
      state.previewsDown
        ? lost
        : {
            ...ok(previews.map((row) => ({ ...row, domain: { host: "x.invalid" } }))),
            ...(state.listDelay === undefined ? {} : { delay: state.listDelay }),
          },
    "previewDeployment.create": (body) => state.answer(() => upsert(body)),
    "deployment.queueList": () =>
      state.queueDown
        ? lost
        : ok(
            queue.map(({ previewDeploymentId }, index) => ({
              id: `${index}`,
              state: "waiting",
              data: {
                applicationId: "a1",
                applicationType: "application-preview",
                previewDeploymentId,
              },
            })),
          ),
    "deployment.allByType": (_body, url) => {
      const row = previews.find((item) => item.previewDeploymentId === url.searchParams.get("id"));
      if (row === undefined) {
        return refusal("deployment.allByType", 404, "Preview Deployment not found");
      }
      advance(row);
      state.onRows();
      return ok(
        row.deployments.map((item) => ({
          ...item,
          title: "Preview Deployment",
          description: BUILD_CANARY,
          errorMessage: item.status === "error" ? BUILD_CANARY : null,
          createdAt: "2026-12-24T10:00:00.000Z",
          startedAt: "2026-12-24T10:00:00.000Z",
          finishedAt: item.status === "running" ? null : "2026-12-24T10:01:00.000Z",
        })),
      );
    },
    "server.one": () =>
      ok({
        serverId: "srv1",
        name: "edge",
        ipAddress: "192.0.2.10",
        port: 22,
        username: "root",
        sshKeyId: "k1",
        serverType: "deploy",
        serverStatus: "active",
        enableDockerCleanup: false,
        command: "",
      }),
    "cluster.getNodes": () =>
      ok(
        state.nodes.map((ID) => ({
          ID,
          Spec: { Role: "manager", Availability: "active" },
          Status: { State: "ready" },
        })),
      ),
  });

  const run = (options: PreviewOptions, application = web()) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.exit(
          deployPreview(application, options).pipe(
            Retry.none,
            Effect.provide(Layer.provideMerge(Target.layer, fake.layer)),
          ),
        ),
      );
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      return yield* Effect.flatten(Fiber.join(fiber));
    });

  const creates = () => fake.bodies("previewDeployment.create");
  return { ...fake, application, previews, queue, state, add, start, run, creates };
};

describe("deployPreview", () => {
  it.effect("deploys a new preview of a branch, and the same one again", () =>
    Effect.gen(function* () {
      const fake = world();
      const first = yield* fake.run({ branch: "feature/login" });
      expect(first).toEqual({
        previewDeploymentId: "p1",
        url: "http://preview-p1.example.invalid",
        deployment: { deploymentId: "d2", finishedAt: Date.parse("2026-12-24T10:01:00.000Z") },
      });
      expect(fake.creates()).toEqual([{ applicationId: "a1", branch: "feature/login" }]);
      const second = yield* fake.run({ branch: "feature/login" });
      expect(second).toMatchObject({
        previewDeploymentId: "p1",
        deployment: { deploymentId: "d3" },
      });
      expect(fake.previews).toHaveLength(1);
    }),
  );

  it.effect("deploys a tag of a Docker image, on a remote server too", () =>
    Effect.gen(function* () {
      const fake = world();
      Object.assign(fake.application, { sourceType: "docker", serverId: "srv1" });
      const remote = web({ serverId: "srv1", nodeId: "node-1" });
      expect((yield* fake.run({ tag: "pr-12" }, remote)).previewDeploymentId).toBe("p1");
      expect(fake.creates()).toEqual([{ applicationId: "a1", tag: "pr-12" }]);
      fake.state.nodes = ["node-2"];
      expect(yield* Effect.flip(fake.run({ tag: "pr-12" }, remote))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.creates()).toHaveLength(1);
    }),
  );

  it.effect("never takes a pull request's preview of the same branch for its own", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.add({ branch: "main", pullRequestId: "pr" });
      expect((yield* fake.run({ branch: "main" })).previewDeploymentId).toBe("p2");
    }),
  );

  it.effect("waits for a deploy of the preview that is under way", () =>
    Effect.gen(function* () {
      const fake = world();
      const row = fake.add({ branch: "main" });
      fake.start(row.previewDeploymentId);
      const done = yield* fake.run({ branch: "main" });
      expect(row.deployments).toHaveLength(2);
      expect(done.deployment.deploymentId).toBe(row.deployments[0]!.deploymentId);
      expect(fake.creates()).toHaveLength(1);
    }),
  );

  for (const [title, change, options, expected] of [
    ["another marker", { labelsSwarm: {} }, { branch: "main" }, "ApplicationOwnershipChanged"],
    ["another app name", { appName: "other-1" }, { branch: "main" }, "ApplicationOwnershipChanged"],
    [
      "another environment",
      { environmentId: "e2" },
      { branch: "main" },
      "ApplicationNotInEnvironment",
    ],
    [
      "another project",
      { environment: { projectId: "p2", project: { organizationId: "org-1" } } },
      { branch: "main" },
      "ApplicationNotInEnvironment",
    ],
    [
      "another organization",
      { environment: { projectId: "p1", project: { organizationId: "org-2" } } },
      { branch: "main" },
      "ApplicationNotInOrganization",
    ],
    ["another server", { serverId: "srv1" }, { branch: "main" }, "ApplicationNotOnServer"],
    ["a tag of a Git source", {}, { tag: "v1" }, "PreviewSourceMismatch"],
    ["a branch of an image", { sourceType: "docker" }, { branch: "main" }, "PreviewSourceMismatch"],
    ["an uploaded archive", { sourceType: "drop" }, { branch: "main" }, "PreviewSourceMismatch"],
    [
      "a shared volume",
      {
        previewIsolatedVolumes: false,
        mounts: [
          { type: "volume", mountPath: "/data", volumeName: "data" },
          { type: "file", mountPath: "/etc/app.conf", content: BUILD_CANARY },
        ],
      },
      { branch: "main" },
      "PreviewDataAtRisk",
    ],
    [
      "a shared host directory",
      { previewIsolatedVolumes: false, mounts: [{ type: "bind", mountPath: "/data" }] },
      { branch: "main" },
      "PreviewDataAtRisk",
    ],
    ["neither branch nor tag", {}, {}, "PreviewInvalidOptions"],
    ["both", {}, { branch: "main", tag: "v1" }, "PreviewInvalidOptions"],
    ["a branch with a space", {}, { branch: "a b" }, "PreviewInvalidOptions"],
    ["an image name as a tag", {}, { tag: "nginx:1" }, "PreviewInvalidOptions"],
    ["no time", {}, { branch: "main", timeout: 0 }, "PreviewInvalidOptions"],
  ] as const) {
    it.effect(`sends nothing for ${title}`, () =>
      Effect.gen(function* () {
        const fake = world();
        Object.assign(fake.application, change);
        const error = yield* Effect.flip(fake.run(options as PreviewOptions));
        expect(error._tag).toBe(`Dokploy.${expected}`);
        expect(fake.creates()).toEqual([]);
      }),
    );
  }

  it.effect("says how to isolate volumes, and deploys once they are or none is shared", () =>
    Effect.gen(function* () {
      const fake = world();
      const mounts = [{ type: "volume", mountPath: "/data", volumeName: "data" }];
      Object.assign(fake.application, { previewIsolatedVolumes: false, mounts });
      const error = yield* Effect.flip(fake.run({ branch: "main" }));
      expect(error).toMatchObject({ mountPaths: ["/data"] });
      expect(error.message).toContain('turn on "Isolated volumes"');
      fake.application.previewIsolatedVolumes = true;
      yield* fake.run({ branch: "main" });
      Object.assign(fake.application, {
        previewIsolatedVolumes: false,
        mounts: [{ type: "file", mountPath: "/etc/app.conf" }],
      });
      yield* fake.run({ branch: "main" });
      expect(fake.creates()).toHaveLength(2);
    }),
  );

  it.effect(
    "sends nothing to an older Dokploy, to another target or for an unclaimed application",
    () =>
      Effect.gen(function* () {
        const fake = world();
        fake.state.version = "v0.31.13";
        expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
          _tag: "Dokploy.UnsupportedDokployVersion",
          version: "v0.31.13",
        });
        fake.state.version = "v0.32.3";
        const elsewhere = web({ target: { ...stamp, origin: "https://other.test" } });
        expect(yield* Effect.flip(fake.run({ branch: "main" }, elsewhere))).toMatchObject({
          _tag: "Dokploy.TargetMismatch",
        });
        expect(
          yield* Effect.flip(fake.run({ branch: "main" }, web({ claimed: false }))),
        ).toMatchObject({ _tag: "Dokploy.ApplicationOwnershipChanged" });
        expect(fake.creates()).toEqual([]);
      }),
  );

  for (const status of ["error", "cancelled"] as const) {
    it.effect(`reports a deploy that ended ${status}, without its output`, () =>
      Effect.gen(function* () {
        const fake = world();
        fake.state.ends = status;
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const error = yield* Effect.flip(fake.run({ branch: "main" })).pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.PreviewFailed",
          previewDeploymentId: "p1",
          deploymentId: "d2",
          status,
        });
        for (const text of [
          JSON.stringify(error),
          error.message,
          ...logged,
          ...traced.spans.map(exportedWithValue),
        ]) {
          expect(text).not.toContain(BUILD_CANARY);
        }
      }),
    );
  }

  it.effect("gives up after the timeout, naming what it saw, and sends nothing again", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.ends = "running";
      const error = yield* Effect.flip(fake.run({ branch: "main", timeout: "1 minute" }));
      expect(error).toMatchObject({
        _tag: "Dokploy.PreviewTimedOut",
        previewDeploymentId: "p1",
        url: "http://preview-p1.example.invalid",
        deploymentId: "d2",
      });
      // The next run waits for that deploy, and sends nothing while it runs.
      expect(yield* Effect.flip(fake.run({ branch: "main", timeout: "1 minute" }))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        reason: "Timeout",
      });
      expect(fake.creates()).toHaveLength(1);
    }),
  );

  it.effect("reads again at once when the deploy ended just after the queue was read", () =>
    Effect.gen(function* () {
      const fake = world();
      // The row ends in the reading at 4 seconds, whose queue still held the job.
      expect(yield* fake.run({ branch: "main", timeout: "5 seconds" })).toMatchObject({
        deployment: { deploymentId: "d2" },
      });
    }),
  );

  it.effect("does not say the deploy had not ended when the queue could not be read", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.queueDown = true;
      const error = yield* Effect.flip(fake.run({ branch: "main", timeout: "30 seconds" }));
      expect(error).toMatchObject({
        _tag: "Dokploy.PreviewUnconfirmed",
        reason: "unattributed",
        previewDeploymentId: "p1",
        deploymentId: "d2",
      });
      expect(error.message).toContain("Deployment d2 of the preview of branch main");
      expect(error.message).not.toContain("had not ended");
      expect(fake.creates()).toHaveLength(1);
    }),
  );

  const tooMany = (code: string, status: number, message: string): Reply => ({
    status,
    body: {
      message,
      code,
      data: { code, httpStatus: status, path: "previewDeployment.create" },
    },
  });
  for (const [title, reply, expected] of [
    [
      "the preview limit",
      tooMany("PRECONDITION_FAILED", 412, "This application reached its limit of 3 previews"),
      { _tag: "Dokploy.PreviewLimitReached", applicationId: "a1" },
    ],
    [
      "a preview that is being made",
      tooMany("CONFLICT", 409, "This preview is already being created"),
      { _tag: "Dokploy.PreviewBeingCreated", applicationId: "a1" },
    ],
    [
      "a missing application",
      refusal("previewDeployment.create", 404, "Service not found"),
      { _tag: "Dokploy.ApplicationNotFound" },
    ],
    [
      "a wrong wildcard domain",
      refusal("previewDeployment.create", 400, 'The preview wildcard domain must start with "*."'),
      { _tag: "Dokploy.RequestFailed", reason: "BadRequest" },
    ],
    [
      "a denial",
      tooMany("FORBIDDEN", 403, "You don't have access"),
      { _tag: "Dokploy.RequestFailed", reason: "Forbidden" },
    ],
  ] as const) {
    it.effect(`names Dokploy's refusal of ${title}`, () =>
      Effect.gen(function* () {
        const fake = world();
        fake.state.answer = () => reply;
        expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject(expected);
        expect(fake.creates()).toHaveLength(1);
      }),
    );
  }

  for (const [title, before, answer, found] of [
    ["made no preview", false, () => lost, "none"],
    [
      "made the preview",
      false,
      (real: () => Reply) => {
        real();
        return lost;
      },
      "new",
    ],
    ["may have deployed one that existed", true, () => lost, "before"],
    [
      "came from a proxy as a denial",
      false,
      () => ({ status: 403, body: "<html>denied</html>" }),
      "none",
    ],
  ] as const) {
    it.effect(`says what is known when the answer is lost and Dokploy ${title}`, () =>
      Effect.gen(function* () {
        const fake = world();
        if (before) fake.add({ branch: "main" });
        fake.state.answer = answer as typeof fake.state.answer;
        const error = yield* Effect.flip(fake.run({ branch: "main" }));
        expect(error).toMatchObject({
          _tag: "Dokploy.PreviewUnconfirmed",
          reason: "lost",
          source: { branch: "main" },
          found,
          ...(found === "none" ? {} : { previewDeploymentId: "p1" }),
        });
        expect(error.message).toContain("branch main");
        expect(fake.creates()).toHaveLength(1);
      }),
    );
  }

  it.effect("claims no deploy when another of the same preview starts beside it", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.answer = (real) => {
        const reply = real();
        fake.previews[0]!.deployments.push({ deploymentId: "other", status: "running" });
        return reply;
      };
      expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
        _tag: "Dokploy.PreviewUnconfirmed",
        reason: "competing",
        previewDeploymentId: "p1",
      });
    }),
  );

  it.effect("sends nothing when the application moves while it waits", () =>
    Effect.gen(function* () {
      const fake = world();
      const row = fake.add({ branch: "main" });
      fake.start(row.previewDeploymentId);
      fake.state.onRows = () => {
        fake.application.environmentId = "e2";
      };
      expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
        _tag: "Dokploy.ApplicationNotInEnvironment",
        environmentId: "e1",
      });
      expect(fake.creates()).toEqual([]);
    }),
  );

  it.effect("deploys one preview at a time in a process, each caller its own", () =>
    Effect.gen(function* () {
      const fake = world();
      // Slow enough that both callers read the list before either sends.
      fake.state.listDelay = "1 second";
      const both = yield* Effect.all([fake.run({ branch: "main" }), fake.run({ branch: "main" })], {
        concurrency: 2,
      });
      expect(new Set(both.map((done) => done.previewDeploymentId))).toEqual(new Set(["p1"]));
      expect(new Set(both.map((done) => done.deployment.deploymentId)).size).toBe(2);
      expect(fake.creates()).toHaveLength(2);
    }),
  );

  it.effect("takes no finished deploy for its own while another of the preview waits", () =>
    Effect.gen(function* () {
      const fake = world();
      // Another process sent the same preview, whose job runs first: only its
      // row shows, and ends, while this action's job still waits.
      fake.state.answer = (real) => {
        const reply = real();
        fake.start("p1");
        return reply;
      };
      expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
        _tag: "Dokploy.PreviewUnconfirmed",
        reason: "competing",
        previewDeploymentId: "p1",
      });
    }),
  );

  it.effect("claims no finished deploy once two were queued, although one was removed", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.answer = (real) => {
        const reply = real();
        fake.start("p1");
        return reply;
      };
      // Someone clears the waiting job, so only the running one gets a row.
      fake.state.onRows = () => {
        fake.queue.splice(1);
      };
      expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
        _tag: "Dokploy.PreviewUnconfirmed",
        reason: "competing",
        previewDeploymentId: "p1",
      });
    }),
  );

  for (const [title, made, found] of [
    ["the preview was made", true, "new"],
    ["no preview was made", false, "none"],
  ] as const) {
    it.effect(`looks once more when the time runs out during the request, and ${title}`, () =>
      Effect.gen(function* () {
        const fake = world();
        fake.state.answer = (real) => ({ ...(made ? real() : lost), delay: "10 minutes" });
        const error = yield* Effect.flip(fake.run({ branch: "main", timeout: "30 seconds" }));
        expect(error).toMatchObject({ _tag: "Dokploy.PreviewUnconfirmed", reason: "lost", found });
        expect(error.message).toContain(
          made ? "exists since the request" : "No such preview exists now",
        );
        expect(fake.creates()).toHaveLength(1);
      }),
    );
  }

  it.effect("says so when the previews cannot be read after the time ran out", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.answer = () => {
        fake.state.previewsDown = true;
        return { ...lost, delay: "10 minutes" };
      };
      const error = yield* Effect.flip(fake.run({ branch: "main", timeout: "30 seconds" }));
      expect(error).not.toHaveProperty("found");
      expect(error.message).toContain("could not be read");
    }),
  );

  it.effect("fails when the preview is removed while it deploys", () =>
    Effect.gen(function* () {
      const fake = world();
      fake.state.answer = (real) => {
        const reply = real();
        fake.previews.length = 0;
        return reply;
      };
      expect(yield* Effect.flip(fake.run({ branch: "main" }))).toMatchObject({
        _tag: "Dokploy.PreviewNotFound",
        previewDeploymentId: "p1",
      });
    }),
  );
});
