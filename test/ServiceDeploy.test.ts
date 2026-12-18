import { describe, expect, it } from "@effect/vitest";
import { Clock, Duration, Effect, Exit, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import type { DeploymentRow, QueueJob } from "../src/api/deployment.ts";
import {
  RolloutUnverifiable,
  type Service,
  type ServiceContainer,
  type Task,
  type TaskSpec,
} from "../src/api/docker.ts";
import { swarmEnv } from "../src/internal/Env.ts";
import {
  driftOf,
  SERVICE_SETTLE,
  serviceReads,
  uploadRollout,
  type ServiceProof,
  type ServiceReads,
  type UploadInput,
} from "../src/internal/ServiceDeploy.ts";
import { against, fixtureReply, refusal } from "./fakeDokploy.ts";

// An upload as the end-to-end probe saw it (`runtime/e2e/`): the job and
// row titled `Manual deployment`, the row `done` about two seconds in,
// Swarm reading `completed` while the old container still runs, and the
// new container healthy a few seconds after it starts. Times are seconds
// on the test clock since the upload.

const APP = "app-1";
const APP_NAME = "alchemy-test-api-k2m9xq";
const SERVICE_ID = "o98cxjmq0pts4tfcdrl3yakso";
const A = "a".repeat(64);
const B = "b".repeat(64);
const IMAGE_A = `sha256:${"1".repeat(64)}`;
const IMAGE_B = `sha256:${"2".repeat(64)}`;
const ENV = Redacted.make("PORT=3000\nTOKEN=secret-canary");
const STARTED = Date.parse("2026-12-03T22:42:34.000Z");
const ZIP = new Uint8Array([80, 75, 5, 6]);
/** The title Dokploy gave every upload's job and row in the probes. */
const UPLOAD_TITLE = "Manual deployment";

const row = (deploymentId: string, status: DeploymentRow["status"], title = UPLOAD_TITLE) => ({
  deploymentId,
  title,
  status,
  createdAt: STARTED,
  startedAt: STARTED,
  finishedAt: status === "running" ? null : STARTED + 1000,
  hasErrorMessage: status === "error",
  commit: undefined,
});

const job = (id: string, title = UPLOAD_TITLE): QueueJob => ({
  id,
  state: "active",
  data: { applicationId: APP, titleLog: title },
});

const service = (forceUpdate: number, updateState: string | undefined): Service => ({
  id: SERVICE_ID,
  forceUpdate,
  image: `${APP_NAME}:latest`,
  replicas: 1,
  updateState,
  command: null,
  args: Redacted.make([]),
  resources: { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null },
  env: swarmEnv(ENV),
  ports: [],
  networks: [],
  labels: { "dokploy.application.id": APP },
  mounts: [],
  settings: {
    healthCheck: undefined,
    restartPolicy: undefined,
    updateConfig: undefined,
    rollbackConfig: undefined,
    placement: undefined,
    stopGracePeriod: undefined,
  },
});

const task = (taskId: string, desired: string, state: string, exitCode?: number): Task => ({
  taskId,
  desired,
  state,
  hasError: exitCode !== undefined,
  exitCode,
});

const spec = (taskId: string, forceUpdate: number): TaskSpec => ({
  taskId,
  serviceId: SERVICE_ID,
  createdAt: STARTED + 1500,
  forceUpdate,
  image: `${APP_NAME}:latest`,
});

const container = (
  taskId: string,
  bundle: string,
  image: string,
  change: Partial<ServiceContainer> = {},
): ServiceContainer => ({
  id: `${taskId}`.padEnd(64, "0"),
  image,
  status: "running",
  health: "healthy",
  startedAt: STARTED,
  restartCount: 0,
  bundle,
  applicationId: APP,
  serviceId: SERVICE_ID,
  serviceName: APP_NAME,
  taskId,
  ...change,
});

/** What the reads see at one moment. */
interface Frame {
  readonly rows: ReadonlyArray<DeploymentRow>;
  readonly jobs: ReadonlyArray<QueueJob>;
  readonly service: Service | undefined;
  readonly tasks: ReadonlyArray<Task>;
  readonly containers: ReadonlyArray<ServiceContainer>;
  /** Ids listed besides the containers', which no longer inspect as anything. */
  readonly vanished?: ReadonlyArray<string>;
}

/** The application before the upload: bundle A on task `t0`, `ForceUpdate` 4. */
const before: Frame = {
  rows: [row("d0", "done")],
  jobs: [],
  service: service(4, "completed"),
  tasks: [task("t0", "running", "running")],
  containers: [container("t0", A, IMAGE_A)],
};

interface UploadWorld {
  /** Seconds after the upload until the old container stops being listed. */
  readonly oldUntil?: number;
  /** The bundle and image the new container runs. */
  readonly bundle?: string;
  readonly image?: string;
  /** The row's final status. */
  readonly status?: DeploymentRow["status"];
  /** Swarm has rolled back when the row ends. */
  readonly rollback?: boolean;
  /** When the new container restarts, with the same image id. */
  readonly restartAt?: number;
  /** Extra frames' changes, given the seconds since the upload. */
  readonly change?: (since: number) => Partial<Frame>;
}

/**
 * The application after an upload `since` seconds ago: the job, then the
 * running row, then the row done and Swarm updating to task `t1`, whose
 * container is healthy from 5 s; the old container is listed until
 * `oldUntil`.
 */
const uploadWorld =
  (world: UploadWorld = {}) =>
  (since: number | undefined): Frame => {
    if (since === undefined) return before;
    const extra = world.change?.(since) ?? {};
    if (since < 1) return { ...before, jobs: [job("j1")], ...extra };
    if (since < 2)
      return {
        ...before,
        rows: [...before.rows, row("d1", "running")],
        jobs: [job("j1")],
        ...extra,
      };
    const rows = [...before.rows, row("d1", world.status ?? "done")];
    if (world.rollback === true) {
      return {
        rows,
        jobs: [],
        service: service(4, "rollback_completed"),
        tasks: [task("t0", "running", "running"), task("t1", "shutdown", "failed", 3)],
        containers: [container("t0", A, IMAGE_A)],
        ...extra,
      };
    }
    if (world.status !== undefined && world.status !== "done") return { ...before, rows, ...extra };
    const restarted = world.restartAt !== undefined && since >= world.restartAt;
    const fresh = container("t1", world.bundle ?? B, world.image ?? IMAGE_B, {
      health: since < 5 ? "starting" : "healthy",
      startedAt: restarted ? STARTED + world.restartAt! * 1000 : STARTED + 2000,
      restartCount: restarted ? 1 : 0,
    });
    const old = since < (world.oldUntil ?? 4);
    return {
      rows,
      jobs: [],
      service: service(5, since < 4 ? "updating" : "completed"),
      tasks: [
        task("t1", "running", "running"),
        task("t0", "shutdown", old ? "running" : "shutdown"),
      ],
      containers: old ? [container("t0", A, IMAGE_A), fresh] : [fresh],
      ...extra,
    };
  };

/**
 * Reads that answer from `world`, given the seconds since the upload, or
 * `undefined` before it. `upload` records the time of each call and
 * answers `answer`.
 */
const scripted = (
  world: (since: number | undefined, now: number) => Frame,
  options: {
    readonly answer?: "sent" | "unknown";
    readonly refuseContainers?: boolean;
    readonly unverifiable?: boolean;
    /** Whether a reading of the containers fails to count, given the seconds since the upload. */
    readonly unobserved?: (since: number | undefined) => boolean;
    /** Whether a queue read fails, given the seconds since the upload. */
    readonly failQueue?: (since: number | undefined) => boolean;
    /** Whether a read, or the upload once recorded, never answers, given the seconds since the upload. */
    readonly stall?: (read: "rows" | "containers" | "upload", since: number | undefined) => boolean;
  } = {},
) => {
  let start: number | undefined;
  const uploads: Array<number> = [];
  const now = Effect.map(Clock.currentTimeMillis, (ms) => {
    start ??= ms;
    return (ms - start) / 1000;
  });
  const frame = Effect.map(now, (at) => {
    const sent = uploads[0];
    return world(sent === undefined ? undefined : at - sent, at);
  });
  const specs = new Map([spec("t0", 4), spec("t1", 5)].map((item) => [item.taskId, item] as const));
  const gate = <A, E>(read: "rows" | "containers" | "upload", answer: Effect.Effect<A, E>) =>
    Effect.flatMap(now, (at) => {
      const sent = uploads[0];
      return options.stall?.(read, sent === undefined ? undefined : at - sent) === true
        ? Effect.never
        : answer;
    });
  const reads: ServiceReads<RolloutUnverifiable> = {
    rows: () =>
      gate(
        "rows",
        Effect.map(frame, (f) => f.rows),
      ),
    queue: () =>
      Effect.flatMap(now, (at) => {
        const sent = uploads[0];
        return options.failQueue?.(sent === undefined ? undefined : at - sent) === true
          ? Effect.fail(new RolloutUnverifiable({ operation: "deployment.queueList" }))
          : Effect.map(frame, (f) => f.jobs);
      }),
    service: () =>
      Effect.map(frame, (f) =>
        options.unverifiable === true
          ? ({ _tag: "Unverifiable", reason: "absence-unproven" } as const)
          : f.service === undefined
            ? ({ _tag: "Absent" } as const)
            : ({ _tag: "Found", service: f.service } as const),
      ),
    tasks: () => Effect.map(frame, (f) => f.tasks),
    taskSpec: (taskId) => Effect.succeed(specs.get(taskId)),
    containers: () =>
      options.refuseContainers === true
        ? Effect.fail(new RolloutUnverifiable({ operation: "docker.getContainersByAppLabel" }))
        : gate(
            "containers",
            Effect.map(frame, (f) => [
              ...f.containers.map((item) => item.taskId!),
              ...(f.vanished ?? []),
            ]),
          ),
    inspect: (id) => Effect.map(frame, (f) => f.containers.find((item) => item.taskId === id)),
    observe: (observed) =>
      Effect.flatMap(now, (at) => {
        const sent = uploads[0];
        return options.unobserved?.(sent === undefined ? undefined : at - sent) === true
          ? Effect.succeed(undefined)
          : observed;
      }),
    upload: () =>
      Effect.flatMap(now, (at) => {
        uploads.push(at);
        return gate("upload", Effect.succeed(options.answer ?? ("sent" as const)));
      }),
  };
  return { reads, uploads, now };
};

/** The input of one upload, with each row hook recorded in `journal`. */
const inputOf = (
  journal: Array<string>,
  change: Partial<UploadInput<string>> = {},
): UploadInput<string> => ({
  origin: "https://dokploy.test",
  applicationId: APP,
  appName: APP_NAME,
  logicalId: "Api",
  zip: ZIP,
  bundleHash: B,
  env: ENV,
  serviceId: SERVICE_ID,
  prepare: Effect.sync(() => void journal.push("prepare")),
  beforeSend: Effect.sync(() => void journal.push("beforeSend")),
  beforeSuccess: Effect.sync(() => void journal.push("beforeSuccess")),
  ...change,
});

/** Run one upload rollout to its end under the test clock; return its exit and when it ended. */
const run = (script: ReturnType<typeof scripted>, change: Partial<UploadInput<string>> = {}) =>
  Effect.gen(function* () {
    const journal: Array<string> = [];
    const fiber = yield* Effect.forkChild(
      Effect.exit(
        Effect.flatMap(uploadRollout(script.reads, inputOf(journal, change)), (proof) =>
          Effect.map(script.now, (at) => ({ proof, at })),
        ),
      ),
    );
    yield* TestClock.adjust("2 hours");
    const exit = yield* Fiber.join(fiber);
    return { exit, journal };
  });

/** Like {@link run}, with the seconds on the test clock when the rollout ended, also on a failure. */
const runToEnd = (script: ReturnType<typeof scripted>, change: Partial<UploadInput<string>>) =>
  Effect.gen(function* () {
    const journal: Array<string> = [];
    let at: number | undefined;
    const fiber = yield* Effect.forkChild(
      Effect.exit(
        uploadRollout(script.reads, inputOf(journal, change)).pipe(
          Effect.ensuring(
            Effect.map(script.now, (ended) => {
              at = ended;
            }),
          ),
        ),
      ),
    );
    yield* TestClock.adjust("2 hours");
    const exit = yield* Fiber.join(fiber);
    return { exit, journal, at: at! };
  });

const failureOf = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error
    : undefined;

const SETTLE = Duration.toSeconds(SERVICE_SETTLE);

describe("uploadRollout", () => {
  it("settles longer than the health check needs to fail a broken start", () => {
    expect(SETTLE).toBe(30);
  });

  it.effect("uploads once and proves the new bundle only after the old container exits", () =>
    Effect.gen(function* () {
      // Swarm reads completed at 4 s; the old container runs until 15 s.
      const script = scripted(uploadWorld({ oldUntil: 15 }));
      const { exit, journal } = yield* run(script);
      expect(Exit.isSuccess(exit)).toBe(true);
      if (!Exit.isSuccess(exit)) return;
      expect(exit.value.proof).toEqual({
        bundleHash: B,
        imageId: IMAGE_B,
        serviceId: SERVICE_ID,
        deploymentId: "d1",
        forceUpdate: 5,
        taskIds: ["t1"],
      } satisfies ServiceProof);
      expect(script.uploads).toHaveLength(1);
      expect(exit.value.at - script.uploads[0]!).toBeGreaterThanOrEqual(15 + SETTLE);
      expect(journal).toEqual(["prepare", "beforeSend", "beforeSuccess"]);
    }),
  );

  it.effect("waits out a deploy still queued before it prepares or uploads", () =>
    Effect.gen(function* () {
      const busy = uploadWorld();
      const script = scripted((since, at) =>
        since === undefined && at < 5 ? { ...before, jobs: [job("j0", "Rebuild")] } : busy(since),
      );
      const { exit, journal } = yield* run(script);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(script.uploads).toHaveLength(1);
      expect(script.uploads[0]).toBeGreaterThanOrEqual(5);
      expect(journal[0]).toBe("prepare");
    }),
  );

  it.effect("records the image id and never compares it with an earlier proof's", () =>
    Effect.gen(function* () {
      // Re-uploading the same bytes may keep the image id or, with the
      // cache pruned, get a new one; the same bundle label is the proof.
      for (const image of [IMAGE_A, IMAGE_B]) {
        const script = scripted(uploadWorld({ bundle: A, image, oldUntil: 10 }));
        const { exit } = yield* run(script, { bundleHash: A });
        expect(Exit.isSuccess(exit) && exit.value.proof).toMatchObject({
          bundleHash: A,
          imageId: image,
        });
        // The old container had the same bundle, and still had to go first.
        expect(Exit.isSuccess(exit) && exit.value.at - script.uploads[0]!).toBeGreaterThanOrEqual(
          10 + SETTLE,
        );
      }
    }),
  );

  it.effect("hands each verified rollout's proof to the reads, and no other rollout's", () =>
    Effect.gen(function* () {
      const handed: Array<unknown> = [];
      const verified = (rollout: unknown) => Effect.sync(() => void handed.push(rollout));
      const script = scripted(uploadWorld({ bundle: A, image: IMAGE_A }));
      const { exit } = yield* run(
        { ...script, reads: { ...script.reads, verified } },
        {
          bundleHash: A,
        },
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(handed).toEqual([
        {
          applicationId: APP,
          appName: APP_NAME,
          proof: expect.objectContaining({ bundleHash: A, imageId: IMAGE_A }),
        },
      ]);
      // A rollout that is not verified hands nothing over.
      handed.length = 0;
      const rolledBack = scripted(uploadWorld({ rollback: true }));
      const failed = yield* run({ ...rolledBack, reads: { ...rolledBack.reads, verified } });
      expect(Exit.isFailure(failed.exit)).toBe(true);
      expect(handed).toEqual([]);
    }),
  );

  it.effect("starts the settle again when the new container restarts on the same image", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld({ restartAt: 20 }));
      const { exit } = yield* run(script);
      expect(Exit.isSuccess(exit) && exit.value.at - script.uploads[0]!).toBeGreaterThanOrEqual(
        20 + SETTLE,
      );
    }),
  );

  it.effect.each(["done", "error"] as const)(
    "fails a rollback with the row %s, saying the next restart runs the broken build",
    (status) =>
      Effect.gen(function* () {
        const script = scripted(uploadWorld({ rollback: true, status }));
        const { exit, journal } = yield* run(script);
        const error = failureOf(exit);
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceRolloutFailed",
          applicationId: APP,
          deploymentId: "d1",
          reason: "rolled-back",
        });
        expect((error as Error).message).toContain("the next restart of that container");
        expect((error as Error).message).toContain("Deploy a working version to fix it");
        expect(script.uploads).toHaveLength(1);
        expect(journal).not.toContain("beforeSuccess");
      }),
  );

  it.effect.each([
    ["error", "Dokploy.ServiceBuildFailed"],
    ["cancelled", "Dokploy.ServiceBuildFailed"],
  ] as const)("fails a build that ends %s", ([status, tag]) =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld({ status }));
      const { exit } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({ _tag: tag, deploymentId: "d1", status });
      expect(script.uploads).toHaveLength(1);
    }),
  );

  it.effect("fails a new container that runs another bundle", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld({ bundle: A }));
      expect(failureOf((yield* run(script)).exit)).toMatchObject({
        _tag: "Dokploy.ServiceRolloutFailed",
        reason: "wrong-code",
      });
    }),
  );

  it.effect("never proves an empty or vanishing container read, and times out", () =>
    Effect.gen(function* () {
      for (const change of [{ containers: [] }, { vanished: ["c9"] }]) {
        const world = uploadWorld();
        // `vanished`: one more is listed, and gone by its inspection.
        const script = scripted((since) =>
          since === undefined || since < 2 ? world(since) : { ...world(since), ...change },
        );
        const { exit, journal } = yield* run(script, { timeout: "2 minutes" });
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.DeploymentTimedOut",
          phase: "verifying",
        });
        expect(script.uploads).toHaveLength(1);
        expect(journal).not.toContain("beforeSuccess");
      }
    }),
  );

  it.effect("calls two upload rows building the same bundle ambiguous", () =>
    Effect.gen(function* () {
      const script = scripted(
        uploadWorld({
          change: (since) =>
            since >= 2 ? { rows: [row("d0", "done"), row("d1", "done"), row("d2", "done")] } : {},
        }),
      );
      const { exit, journal } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentAmbiguous",
        cause: "duplicate-title",
      });
      expect(script.uploads).toHaveLength(1);
      expect(journal).not.toContain("beforeSuccess");
    }),
  );

  it.effect("calls a second upload row ambiguous once the first is no longer listed", () =>
    Effect.gen(function* () {
      const script = scripted(
        uploadWorld({
          change: (since) => (since >= 2 ? { rows: [row("d0", "done"), row("d2", "done")] } : {}),
        }),
      );
      const { exit, journal } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentAmbiguous",
        cause: "duplicate-title",
      });
      expect(journal).not.toContain("beforeSuccess");
    }),
  );

  it.effect("fails the proof when its row is no longer listed as done at the last read", () =>
    Effect.gen(function* () {
      for (const rows of [[row("d0", "done")], [row("d0", "done"), row("d1", "error")]]) {
        let proven = false;
        const world = uploadWorld();
        const script = scripted((since) => (proven ? { ...world(since), rows } : world(since)));
        const { exit } = yield* run(script, {
          beforeSuccess: Effect.sync(() => {
            proven = true;
          }),
        });
        expect(failureOf(exit)).toMatchObject({
          _tag: "Dokploy.DeploymentAmbiguous",
          cause: "row-changed",
          deploymentId: "d1",
        });
        expect(script.uploads).toHaveLength(1);
      }
    }),
  );

  it.effect("calls two upload jobs, each seen on one poll only, ambiguous", () =>
    Effect.gen(function* () {
      const script = scripted(
        uploadWorld({
          change: (since) =>
            since < 1 ? { jobs: [job("j1")] } : since < 2 ? { jobs: [job("j2")] } : {},
        }),
      );
      expect(failureOf((yield* run(script)).exit)).toMatchObject({
        _tag: "Dokploy.DeploymentAmbiguous",
        cause: "duplicate-title",
      });
      expect(script.uploads).toHaveLength(1);
    }),
  );

  it.effect("uploads nothing when another deploy is queued while it writes the config", () =>
    Effect.gen(function* () {
      let raced = false;
      const world = uploadWorld();
      const script = scripted((since) =>
        raced && since === undefined ? { ...before, jobs: [job("j9", "Rebuild")] } : world(since),
      );
      const { exit, journal } = yield* run(script, {
        prepare: Effect.sync(() => {
          raced = true;
        }),
      });
      expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.ServiceWriterConflict" });
      expect(script.uploads).toHaveLength(0);
      expect(journal).not.toContain("beforeSend");
    }),
  );

  it.effect("uploads nothing when a deployment row or a service update appeared meanwhile", () =>
    Effect.gen(function* () {
      for (const raced of [
        { rows: [...before.rows, row("d9", "done", "Rebuild")] },
        { service: service(5, "completed") },
      ]) {
        let prepared = false;
        const script = scripted((since) =>
          prepared && since === undefined ? { ...before, ...raced } : uploadWorld()(since),
        );
        const { exit } = yield* run(script, {
          prepare: Effect.sync(() => {
            prepared = true;
          }),
        });
        expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.ServiceWriterConflict" });
        expect(script.uploads).toHaveLength(0);
      }
    }),
  );

  it.effect("fails before any write or upload when the key may not read containers", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld(), { refuseContainers: true });
      const { exit, journal } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.RolloutUnverifiable" });
      expect(script.uploads).toHaveLength(0);
      expect(journal).toEqual([]);
    }),
  );

  it.effect("fails before any write when the service can be neither found nor shown absent", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld(), { unverifiable: true });
      const { exit, journal } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.ServiceUnverifiable",
        withheld: "writes",
      });
      expect(script.uploads).toHaveLength(0);
      expect(journal).toEqual([]);
    }),
  );

  it.effect("fails a service that runs another env than the one written", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld());
      const { exit } = yield* run(script, { env: Redacted.make("PORT=3000") });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.ServiceRolloutFailed",
        reason: "config-changed",
      });
    }),
  );

  it.effect("reports another deploy queued by the time the proof is read the last time", () =>
    Effect.gen(function* () {
      let proven = false;
      const world = uploadWorld();
      const script = scripted((since) =>
        proven ? { ...world(since), jobs: [job("j9", "Rebuild")] } : world(since),
      );
      const { exit } = yield* run(script, {
        beforeSuccess: Effect.sync(() => {
          proven = true;
        }),
      });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentAmbiguous",
        cause: "competing-deploy",
        deploymentId: "d1",
        competitorJobCount: 1,
      });
      expect(script.uploads).toHaveLength(1);
    }),
  );

  it.effect("uploads nothing when the check before the send fails", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld());
      const { exit } = yield* run(script, { beforeSend: Effect.fail("changed") });
      expect(failureOf(exit)).toBe("changed");
      expect(script.uploads).toHaveLength(0);
    }),
  );

  it.effect("never certifies an upload whose answer was lost, even when its bundle runs", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld(), { answer: "unknown" });
      const { exit, journal } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.ServiceUploadUnconfirmed",
        deploymentId: "d1",
        status: "done",
        codeObserved: true,
      });
      expect(script.uploads).toHaveLength(1);
      expect(journal).not.toContain("beforeSuccess");
    }),
  );

  it.effect.each([
    ["a build that ends error", { status: "error" }, "error"],
    ["a rollback", { rollback: true }, "done"],
    ["another bundle", { bundle: A }, "done"],
  ] as const)(
    "keeps a lost answer unconfirmed through %s, with the row as evidence",
    ([, world, status]) =>
      Effect.gen(function* () {
        const script = scripted(uploadWorld(world), { answer: "unknown" });
        const { exit, journal } = yield* run(script);
        const error = failureOf(exit);
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceUploadUnconfirmed",
          deploymentId: "d1",
          status,
          codeObserved: false,
        });
        expect((error as Error).message).toContain(`Deployment d1 (${status}) was seen afterwards`);
        expect(script.uploads).toHaveLength(1);
        expect(journal).not.toContain("beforeSuccess");
      }),
  );

  it.effect("reports a lost answer that queued nothing, and does not upload again", () =>
    Effect.gen(function* () {
      // A refused extraction answers 500 and queues no job.
      const script = scripted((since) => (since === undefined ? before : before), {
        answer: "unknown",
      });
      const { exit } = yield* run(script);
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.ServiceUploadUnconfirmed",
        deploymentId: undefined,
        codeObserved: false,
      });
      expect(script.uploads).toHaveLength(1);
    }),
  );

  it.effect.each([
    ["the one upload row", ["d1"], { deploymentId: "d1", status: "running", ambiguousIds: [] }],
    [
      "both upload rows, as ambiguous,",
      ["d1", "d2"],
      { deploymentId: undefined, status: undefined, ambiguousIds: ["d1", "d2"] },
    ],
  ] as const)(
    "reports %s a lost answer was followed by, when the queue read then fails",
    ([, ids, seen]) =>
      Effect.gen(function* () {
        // One poll lists the fresh rows, then fails to read the queue.
        const script = scripted(
          uploadWorld({
            change: (since) =>
              since >= 1
                ? { rows: [row("d0", "done"), ...ids.map((id) => row(id, "running"))] }
                : {},
          }),
          { answer: "unknown", failQueue: (since) => since !== undefined && since >= 1 },
        );
        const { exit } = yield* run(script);
        const error = failureOf(exit);
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceUploadUnconfirmed",
          ...seen,
          codeObserved: false,
        });
        expect((error as Error).message).not.toContain("No deployment was seen");
        expect(script.uploads).toHaveLength(1);
      }),
  );

  it.effect("cuts a container read off at the rollout deadline, counted from the row", () =>
    Effect.gen(function* () {
      // The row is first listed a second after the upload.
      const script = scripted(uploadWorld(), {
        stall: (read, since) => read === "containers" && since !== undefined && since >= 3,
      });
      const { exit, journal, at } = yield* runToEnd(script, { timeout: "2 minutes" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentTimedOut",
        phase: "verifying",
        deploymentId: "d1",
      });
      expect(at - script.uploads[0]!).toBeGreaterThanOrEqual(120);
      expect(at - script.uploads[0]!).toBeLessThanOrEqual(122);
      expect(script.uploads).toHaveLength(1);
      expect(journal).not.toContain("beforeSuccess");
    }),
  );

  it.effect("proves nothing from container readings the server's node does not bracket", () =>
    Effect.gen(function* () {
      // The containers carry the new bundle, but no reading of them counts.
      const script = scripted(uploadWorld(), { unobserved: (since) => since !== undefined });
      const { exit, journal } = yield* runToEnd(script, { timeout: "2 minutes" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentTimedOut",
        phase: "verifying",
      });
      expect(script.uploads).toHaveLength(1);
      expect(journal).not.toContain("beforeSuccess");
    }),
  );

  it.effect(
    "refuses a whole container reading first made after the 30 seconds before any write",
    () =>
      Effect.gen(function* () {
        // Each reading before the upload takes nine seconds, and only the
        // third, ending 31 seconds on, counts.
        const script = scripted(uploadWorld());
        let tries = 0;
        const observe: typeof script.reads.observe = (reading) =>
          Effect.suspend(() => {
            if (script.uploads.length > 0) return reading;
            tries += 1;
            return Effect.andThen(
              Effect.sleep("9 seconds"),
              tries < 3 ? Effect.undefined : reading,
            );
          });
        const { exit, journal, at } = yield* runToEnd(
          { ...script, reads: { ...script.reads, observe } },
          {},
        );
        expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.ServiceContainersUnverified" });
        expect(at).toBe(SETTLE);
        expect(tries).toBe(3);
        expect(script.uploads).toHaveLength(0);
        expect(journal).toEqual([]);
      }),
  );

  it.effect(
    "cuts a container reading before any write off at 30 seconds, not the queue deadline",
    () =>
      Effect.gen(function* () {
        const script = scripted(uploadWorld());
        const observe: typeof script.reads.observe = (reading) =>
          script.uploads.length > 0 ? reading : Effect.never;
        const { exit, journal, at } = yield* runToEnd(
          { ...script, reads: { ...script.reads, observe } },
          {},
        );
        expect(failureOf(exit)).toMatchObject({ _tag: "Dokploy.ServiceContainersUnverified" });
        expect(at).toBe(SETTLE);
        expect(script.uploads).toHaveLength(0);
        expect(journal).toEqual([]);
      }),
  );

  it.effect("cuts a read before the upload off at the queue deadline, and uploads nothing", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld(), {
        stall: (read, since) => read === "rows" && since === undefined,
      });
      const { exit, journal, at } = yield* runToEnd(script, { queueTimeout: "1 minute" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.DeploymentTimedOut",
        phase: "draining",
      });
      expect(at).toBe(60);
      expect(script.uploads).toHaveLength(0);
      expect(journal).toEqual([]);
    }),
  );

  it.effect("takes an upload cut off at the queue deadline as possibly sent, never again", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld(), { stall: (read) => read === "upload" });
      const { exit, at } = yield* runToEnd(script, { queueTimeout: "1 minute" });
      expect(failureOf(exit)).toMatchObject({
        _tag: "Dokploy.ServiceUploadUnconfirmed",
        deploymentId: undefined,
        codeObserved: false,
      });
      expect(at).toBe(60);
      expect(script.uploads).toHaveLength(1);
    }),
  );

  it.effect("fails the proof when the row check before success fails", () =>
    Effect.gen(function* () {
      const script = scripted(uploadWorld());
      const { exit } = yield* run(script, { beforeSuccess: Effect.fail("changed") });
      expect(failureOf(exit)).toBe("changed");
      expect(script.uploads).toHaveLength(1);
    }),
  );
});

describe("service reads", () => {
  const upload = (reply: Parameters<typeof against>[1]) =>
    against(
      "application.dropDeployment",
      reply,
      serviceReads.upload({ applicationId: APP, zip: ZIP }),
    );

  it.effect("reads a true answer as sent, and a 500 as possibly taken", () =>
    Effect.gen(function* () {
      expect(yield* upload(fixtureReply("runtime/request/application.dropDeployment.upload"))).toBe(
        "sent",
      );
      expect(
        yield* upload(fixtureReply("runtime/request/application.dropDeployment.bad-archive")),
      ).toBe("unknown");
    }),
  );

  it.effect("reads a success that is not exactly true as possibly taken", () =>
    Effect.gen(function* () {
      // A string body is sent as it is: `"true"` is the JSON string.
      for (const body of [false, {}, '"true"', "null"]) {
        expect(yield* upload({ status: 200, body, contentType: "application/json" })).toBe(
          "unknown",
        );
      }
    }),
  );

  it.effect("fails a refused upload without Dokploy's text", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        upload(refusal("application.dropDeployment", 400, "Input validation failed canary")),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceUploadRefused",
        applicationId: APP,
        reason: "BadRequest",
      });
      expect(error.message).not.toContain("canary");
    }),
  );
});

describe("drift", () => {
  const proof = {
    applicationId: APP,
    bundleHash: B,
    imageId: IMAGE_B,
    serviceId: SERVICE_ID,
    deploymentId: "d1",
    forceUpdate: 5,
    taskIds: ["t1"],
  };
  const now = {
    rows: [row("d0", "done"), { ...row("d1", "done"), createdAt: STARTED + 1 }],
    jobs: [],
    service: service(5, "completed"),
    containers: [container("t1", B, IMAGE_B)],
  };

  it("is none for what the proof saw", () => {
    expect(driftOf(proof, now)).toEqual({
      drift: [],
      restarted: false,
      coverage: { _tag: "Verified" },
    });
  });

  it("is unverified, not clean, when the containers are unreadable or none run", () => {
    expect(driftOf(proof, { ...now, containers: undefined })).toEqual({
      drift: [],
      restarted: false,
      coverage: { _tag: "Unverified", reason: "containers-unreadable" },
    });
    expect(driftOf(proof, { ...now, containers: [] })).toEqual({
      drift: [],
      restarted: false,
      coverage: { _tag: "Unverified", reason: "no-containers" },
    });
    // What it could compare still counts.
    expect(driftOf(proof, { ...now, service: undefined, containers: [] })).toMatchObject({
      drift: ["service"],
      coverage: { _tag: "Unverified", reason: "no-containers" },
    });
  });

  it("is not new task or container ids alone, which it reports as a restart", () => {
    expect(
      driftOf(proof, { ...now, containers: [container("t2", B, IMAGE_B, { id: "c".repeat(64) })] }),
    ).toMatchObject({ drift: [], restarted: true, coverage: { _tag: "Verified" } });
    expect(
      driftOf(proof, { ...now, containers: [container("t1", B, IMAGE_B, { restartCount: 2 })] }),
    ).toMatchObject({ drift: [], restarted: true, coverage: { _tag: "Verified" } });
  });

  it("compares the service, ForceUpdate, rows and jobs, bundle label and image id", () => {
    expect(driftOf(proof, { ...now, service: undefined }).drift).toEqual(["service"]);
    expect(
      driftOf(proof, { ...now, service: { ...service(5, "completed"), id: "other" } }).drift,
    ).toEqual(["service"]);
    expect(driftOf(proof, { ...now, service: service(6, "completed") }).drift).toEqual([
      "force-update",
    ]);
    expect(
      driftOf(proof, {
        ...now,
        rows: [...now.rows, { ...row("d2", "done"), createdAt: STARTED + 2 }],
      }).drift,
    ).toEqual(["deployments"]);
    expect(driftOf(proof, { ...now, jobs: [job("j3")] }).drift).toEqual(["deployments"]);
    expect(driftOf(proof, { ...now, containers: [container("t1", A, IMAGE_B)] }).drift).toEqual([
      "bundle",
    ]);
    expect(driftOf(proof, { ...now, containers: [container("t1", B, IMAGE_A)] }).drift).toEqual([
      "image",
    ]);
  });
});
