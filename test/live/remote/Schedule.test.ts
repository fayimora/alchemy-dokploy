import { request } from "node:http";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as DockerApi from "../../../src/api/docker.ts";
import * as ScheduleApi from "../../../src/api/schedule.ts";
import { Application, Project, Schedule, type ScheduleProps } from "../../../src/index.ts";
import { failure, liveTest, TEST_PREFIX } from "../helpers.ts";
import { guardRemote, withLedger } from "./fixtures.ts";

// Dokploy.Schedule in an application on the remote test server. The
// application is busybox's httpd serving /tmp on the port it publishes on
// the server, which the remote tunnel forwards to 127.0.0.1:33081, so each
// tick's effect is read from the server's container, never the panel's.

const { test } = liveTest();

const REMOTE_PORT = 33081;
const TICKS = "alchemy-ticks";
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;

/**
 * The application `Box` on `serverId`, and the schedule `Tick` that
 * appends a line to its file each minute.
 */
const site = (serverId: string, change: Partial<Omit<ScheduleProps, "workload">> = {}) =>
  Effect.gen(function* () {
    const project = yield* Project("RemoteScheduleProject", {
      name: `${TEST_PREFIX}remote-schedule`,
    });
    const box = yield* Application("Box", {
      name: `${TEST_PREFIX}remote-schedule-box`,
      environmentId: project.defaultEnvironmentId,
      serverId,
      source: { type: "docker", image: "busybox:1.37" },
      command: ["httpd"],
      args: ["-f", "-p", "80", "-h", "/tmp"],
      ports: [{ published: REMOTE_PORT, target: 80 }],
      rollout,
    });
    const job = yield* Schedule("Tick", {
      workload: { applicationId: box.applicationId },
      cron: "* * * * *",
      command: `date +%s >> /tmp/${TICKS}`,
      name: `${TEST_PREFIX}remote-schedule`,
      ...change,
    });
    return { box, job };
  });

/**
 * The lines of the ticks file the server's container serves, through the
 * remote tunnel; `undefined` unless the file was served, so a missing
 * file or a failed request never counts as a reading.
 */
const ticks = Effect.promise(
  () =>
    new Promise<number | undefined>((resolve) => {
      const sent = request(
        {
          host: "127.0.0.1",
          port: REMOTE_PORT,
          path: `/${TICKS}`,
          agent: false,
          timeout: 5_000,
        },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            if (response.statusCode !== 200) return resolve(undefined);
            resolve(body.split("\n").filter((line) => /^\d+$/.test(line)).length);
          });
        },
      );
      sent.on("timeout", () => sent.destroy());
      sent.on("error", () => resolve(undefined));
      sent.end();
    }),
);

/** The deployment rows Dokploy made for the schedule's runs, with their status. */
const runsOf = (scheduleId: string) =>
  Effect.map(
    Dokploy.deployment.listDeploymentsByType({ id: scheduleId, type: "schedule" }),
    (rows) => rows as ReadonlyArray<{ readonly status: string }>,
  );

/** A served reading of the file, asked up to five times over 12 seconds. */
const servedTicks = Effect.gen(function* () {
  for (let tries = 0; tries < 5; tries++) {
    const lines = yield* ticks;
    if (lines !== undefined) return lines;
    yield* Effect.sleep("3 seconds");
  }
  return yield* Effect.die("The server's container did not serve the ticks file.");
});

/** Wait up to 90 seconds for a run of the schedule to reach a final status, which it returns. */
const awaitFinalRun = (scheduleId: string) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 90; waited += 3) {
      const final = (yield* runsOf(scheduleId)).find(
        (run) => run.status === "done" || run.status === "error",
      );
      if (final !== undefined) return final.status;
      yield* Effect.sleep("3 seconds");
    }
    return yield* Effect.die("No run of the schedule reached a final status.");
  });

/** Wait up to 75 seconds for the file to hold more than `after` lines. */
const awaitTick = (after: number) =>
  Effect.gen(function* () {
    for (let waited = 0; waited < 75; waited += 3) {
      const lines = yield* ticks;
      if (lines !== undefined && lines > after) return lines;
      yield* Effect.sleep("3 seconds");
    }
    return yield* Effect.die(`No tick reached the server's container after ${after} lines.`);
  });

test.provider(
  "runs a tick in the application's container on the server and runs none once disabled",
  (stack) =>
    Effect.gen(function* () {
      const { remote, placement } = yield* guardRemote;
      yield* withLedger(
        "remote-schedule",
        remote,
        stack.destroy(),
        Effect.gen(function* () {
          const { box, job } = yield* stack.deploy(site(remote.serverId));
          expect(job).toMatchObject({ serverId: remote.serverId, nodeId: remote.nodeId });
          expect(yield* ScheduleApi.one(job.scheduleId)).toMatchObject({
            scheduleType: "application",
            applicationId: box.applicationId,
            enabled: true,
          });
          // The application runs on the server's Swarm, not the panel's.
          const service = { ...box, neverDeployed: false };
          expect((yield* DockerApi.resolveService(service, placement))._tag).toBe("Found");
          expect((yield* DockerApi.resolveService(service, DockerApi.LOCAL))._tag).toBe("Absent");

          // A tick lands in the server's container, and its run ends done
          // once Dokploy's remote exec returns.
          const first = yield* awaitTick(0);
          expect(first).toBeGreaterThan(0);
          expect(yield* awaitFinalRun(job.scheduleId)).toBe("done");

          // A second deploy plans nothing.
          const plan = yield* stack.plan(site(remote.serverId));
          expect(plan.resources.Tick?.action).toBe("noop");

          // Disabled, no later tick runs.
          yield* stack.deploy(site(remote.serverId, { enabled: false }));
          expect(yield* ScheduleApi.one(job.scheduleId)).toMatchObject({ enabled: false });
          // A run that started before the write may still be writing.
          yield* Effect.sleep("5 seconds");
          // The lines seen before stay readable, and a full cron interval
          // later a second served reading shows the same count.
          const lines = yield* servedTicks;
          expect(lines).toBeGreaterThanOrEqual(first);
          const before = (yield* runsOf(job.scheduleId)).length;
          yield* Effect.sleep("65 seconds");
          expect(yield* servedTicks).toBe(lines);
          expect((yield* runsOf(job.scheduleId)).length).toBe(before);

          yield* stack.destroy();
          expect(yield* failure(ScheduleApi.one(job.scheduleId))).toMatchObject({
            _tag: "Dokploy.ScheduleNotFound",
          });
        }),
      );
    }),
  { timeout: 600_000 },
);
