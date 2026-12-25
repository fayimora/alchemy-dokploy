import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Fiber, Layer, Logger, References } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { TestClock } from "effect/testing";
import { Compose, ComposeProvider } from "../src/Compose.ts";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Providers } from "../src/Providers.ts";
import {
  runVolumeBackup,
  VolumeBackup,
  VolumeBackupProvider,
  VolumeBackupUnsupported,
  type VolumeBackupAttributes,
  type VolumeBackupProps,
} from "../src/VolumeBackup.ts";
import { refusal } from "./fakeDokploy.ts";
import {
  appNameOf,
  CANARY,
  FILE,
  fakeVolumeBackup,
  lost,
  managedBy,
  type Intercept,
} from "./fakeVolumeBackup.ts";
import {
  createLedger,
  type FixtureLedger,
  recordVolumeBackupAttempt,
  recordVolumeBackupCreate,
} from "./live/ledger.ts";
import { inPlan, providerOf, stamp } from "./providerHarness.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The VolumeBackup provider driven by the Alchemy engine, against a fake
// Dokploy that keeps volume backups, the Compose rows they read and
// destinations in memory, with a secret canary wherever Dokploy sends one.

const fake = fakeVolumeBackup();

const layer = () =>
  Layer.effect(Providers, Provider.collection([VolumeBackup, Compose])).pipe(
    Layer.provide(Layer.mergeAll(VolumeBackupProvider(), ComposeProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const APP = appNameOf("cmp1");

/** A fresh instance with destination `dest1` and a deployed Compose `cmp1` another stack manages. */
const reset = () => {
  fake.reset();
  fake.addDestination("dest1");
  fake.addCompose("cmp1");
};

const props = (change: Partial<VolumeBackupProps> = {}): VolumeBackupProps =>
  ({
    composeId: "cmp1",
    service: "box",
    volume: "data",
    deploymentId: undefined,
    destinationId: "dest1",
    schedule: "0 3 * * *",
    ...change,
  }) as VolumeBackupProps;

const declare = (change: Partial<VolumeBackupProps> = {}) => VolumeBackup("Uploads", props(change));

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Uploads`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Uploads",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, volumeBackupId = "vb1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Uploads" },
    "created",
    volumeBackupId,
  );

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/**
 * The create was applied and its answer lost, and the Compose's list stays
 * unreadable, so the row is not found, until {@link readable}.
 */
const createdThenUnseen: Intercept = (_body, _url, real) => {
  real();
  fake.intercepts["volumeBackups.list"] = () => refusal("volumeBackups.list", 400, "Unreadable");
  return lost;
};

const readable = () => {
  delete fake.intercepts["volumeBackups.list"];
};

/** The error the delete of `Uploads` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

/** The procedures sent, from the first of `from` on, that touch volume backups. */
const volumeCalls = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^volumeBackups\.(create|update|delete|one)$/.test(procedure));

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;

describe("VolumeBackup create, update and destroy", () => {
  test.provider("creates disabled with a token, then writes the whole volume backup", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      const [create] = fake.bodies("volumeBackups.create");
      expect(create).toEqual({
        name: expect.stringMatching(TOKEN),
        volumeName: `${APP}_data`,
        prefix: backup.prefix,
        serviceName: "box",
        cronExpression: "0 3 * * *",
        destinationId: "dest1",
        enabled: false,
        serviceType: "compose",
        turnOff: false,
        keepLatestCount: null,
        composeId: "cmp1",
      });
      expect(fake.bodies("volumeBackups.update")).toEqual([
        {
          volumeBackupId: "vb1",
          name: markerOf(stack),
          volumeName: `${APP}_data`,
          prefix: backup.prefix,
          serviceName: "box",
          cronExpression: "0 3 * * *",
          destinationId: "dest1",
          enabled: true,
          serviceType: "compose",
          turnOff: false,
          keepLatestCount: null,
        },
      ]);
      expect(backup).toEqual({
        volumeBackupId: "vb1",
        appName: "volumeBackup-hack-solid-state-vb1",
        composeId: "cmp1",
        composeAppName: APP,
        service: "box",
        volume: "data",
        volumeName: `${APP}_data`,
        destinationId: "dest1",
        prefix: expect.stringMatching(/^[a-z0-9-]+$/),
        schedule: "0 3 * * *",
        enabled: true,
        target: stamp,
        markerValue: markerOf(stack),
        attempt: create!.name.slice("alchemy-create-attempt/v1/".length),
      });
      expect([...fake.jobs]).toEqual(["vb1"]);

      // Unchanged props write nothing.
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(2);

      // Destroy disables, deletes, then reads the row gone.
      fake.sent.length = 0;
      yield* stack.destroy();
      expect(volumeCalls()).toEqual([
        "volumeBackups.one",
        "volumeBackups.update",
        "volumeBackups.one",
        "volumeBackups.delete",
        "volumeBackups.one",
      ]);
      expect(fake.bodies("volumeBackups.update")).toEqual([
        expect.objectContaining({ volumeBackupId: "vb1", enabled: false, name: markerOf(stack) }),
      ]);
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider(
    "disables a volume backup that reads disabled again before it deletes it",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        // The disable is saved, and its answer lost before Dokploy cancels the job.
        once("volumeBackups.update", (body) => {
          fake.volumeBackups.get(body.volumeBackupId)!.enabled = false;
          return lost;
        });
        yield* Effect.flip(stack.destroy());
        expect(fake.volumeBackups.get("vb1")).toMatchObject({ enabled: false });
        expect([...fake.jobs]).toEqual(["vb1"]);
        fake.sent.length = 0;
        yield* stack.destroy();
        expect(fake.writes()).toEqual(["volumeBackups.update", "volumeBackups.delete"]);
        expect(fake.volumeBackups.size).toBe(0);
        expect(fake.jobs.size).toBe(0);
      }),
  );

  test.provider("deletes nothing when the disable does not hold", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("volumeBackups.update", (_body, _url, real) => {
        const reply = real();
        fake.volumeBackups.get("vb1")!.enabled = true;
        return reply;
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupDisableUnconfirmed",
        volumeBackupId: "vb1",
      });
      expect(fake.writes()).not.toContain("volumeBackups.delete");
      expect(fake.volumeBackups.has("vb1")).toBe(true);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("writes back what the dashboard changed, and checks it holds", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      Object.assign(fake.volumeBackups.get("vb1")!, {
        turnOff: true,
        keepLatestCount: 2,
        serviceType: "application",
        enabled: false,
        cronExpression: "* * * * *",
      });
      yield* stack.deploy(declare());
      expect(fake.volumeBackups.get("vb1")).toMatchObject({
        turnOff: false,
        keepLatestCount: null,
        serviceType: "compose",
        enabled: true,
        cronExpression: "0 3 * * *",
      });
      for (const [hour, field, value] of [
        [4, "turnOff", true],
        [5, "keepLatestCount", 2],
        [6, "serviceType", "application"],
      ] as const) {
        once("volumeBackups.update", (_body, _url, real) => {
          const reply = real();
          Object.assign(fake.volumeBackups.get("vb1")!, { [field]: value });
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(declare({ schedule: `0 ${hour} * * *` })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupWriteNotApplied",
          volumeBackupId: "vb1",
          fields: [field],
        });
      }
    }),
  );

  test.provider("reads a volume declared in the long syntax", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ volume: "long" }));
      expect(backup).toMatchObject({ volume: "long", volumeName: `${APP}_long` });
    }),
  );

  test.provider("makes a volume backup gone outside the stack again, in its own folder", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare());
      fake.volumeBackups.delete("vb1");
      fake.jobs.clear();
      const again = yield* stack.deploy(declare());
      expect(again.volumeBackupId).toBe("vb2");
      expect(again.prefix).not.toBe(first.prefix);
    }),
  );

  test.provider("applies after each rollout of its Compose, and goes before it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addDestination("dest1");
      /** A file whose service `box` mounts `mounted`, declaring it and `declared`. */
      const file = (mounted: string, declared = mounted) =>
        [
          "services:",
          "  box:",
          "    image: busybox:1.37",
          "    volumes:",
          `      - ${mounted}:/data`,
          "volumes:",
          ...new Set([mounted, declared]).values().map((key) => `  ${key}: {}`),
          "",
        ].join("\n");
      const declared = (composeFile: string, volume: string, enabled = true) =>
        Effect.gen(function* () {
          const app = yield* Compose("App", {
            environmentId: "e1",
            composeFile,
            rollout: { settle: "10 millis" },
          });
          return yield* VolumeBackup("Uploads", {
            composeId: app.composeId,
            service: "box",
            volume,
            deploymentId: app.deploymentId,
            destinationId: "dest1",
            schedule: "0 3 * * *",
            enabled,
          });
        });
      const backup = yield* stack.deploy(declared(file("data"), "data"));
      const app = backup.composeAppName;
      expect(backup).toMatchObject({
        composeId: "cmp1",
        volume: "data",
        volumeName: `${app}_data`,
      });
      const mounts = () => fake.project({ appName: app }).map((container) => container.mounts);
      // The Compose writes and rolls out no file that takes the volume of
      // an enabled volume backup from its service.
      const refused = yield* Effect.flip(stack.deploy(declared(file("fresh"), "fresh")));
      expect(refused).toMatchObject({
        _tag: "Dokploy.ComposeVolumeBackupsAtRisk",
        composeId: "cmp1",
        volumeBackupIds: ["vb1"],
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      expect(mounts()).toEqual([[{ Type: "volume", Name: `${app}_data`, Destination: "/data" }]]);
      // Disabled first, a new volume and its backup go in one deploy: the
      // backup reads the containers the rollout started.
      yield* stack.deploy(declared(file("data"), "data", false));
      const moved = yield* stack.deploy(declared(file("fresh"), "fresh"));
      expect(moved).toMatchObject({ volumeName: `${app}_fresh`, enabled: true });
      expect([...fake.volumeBackups.keys()]).toEqual([moved.volumeBackupId]);
      // The same for a file that keeps declaring the volume and no longer
      // mounts it.
      const unmounted = yield* Effect.flip(stack.deploy(declared(file("other", "fresh"), "fresh")));
      expect(unmounted).toMatchObject({
        _tag: "Dokploy.ComposeVolumeBackupsAtRisk",
        volumeBackupIds: [moved.volumeBackupId],
      });
      expect(mounts()).toEqual([[{ Type: "volume", Name: `${app}_fresh`, Destination: "/data" }]]);
      yield* stack.deploy(declared(file("fresh"), "fresh", false));
      const disabled = yield* stack.deploy(declared(file("other", "fresh"), "fresh", false));
      expect(disabled).toMatchObject({ volumeName: `${app}_fresh`, enabled: false });
      expect(mounts()).toEqual([[{ Type: "volume", Name: `${app}_other`, Destination: "/data" }]]);
      expect(fake.jobs.size).toBe(0);
      yield* stack.destroy();
      const sent = fake.sent.map((call) => call.procedure);
      expect(sent.indexOf("volumeBackups.delete")).toBeGreaterThan(-1);
      expect(sent.indexOf("volumeBackups.delete")).toBeLessThan(sent.indexOf("compose.delete"));
    }),
  );

  test.provider(
    "rolls out a file whose service keeps the external volume a dashboard backup tars",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addDestination("dest1");
        const file = (image: string, mounted: boolean) =>
          [
            "services:",
            "  box:",
            `    image: ${image}`,
            ...(mounted ? ["    volumes:", "      - ext:/ext"] : []),
            "volumes:",
            "  ext:",
            "    external: true",
            "    name: alchemy-test-shared",
            "",
          ].join("\n");
        const declared = (composeFile: string) =>
          Compose("App", { environmentId: "e1", composeFile, rollout: { settle: "10 millis" } });
        const app = yield* stack.deploy(declared(file("busybox:1.37", true)));
        fake.addVolumeBackup("dash1", app.composeId, { volumeName: "alchemy-test-shared" });
        yield* stack.deploy(declared(file("busybox:1.36", true)));
        expect(fake.rows.get(app.composeId)!.composeFile).toContain("busybox:1.36");
        const refused = yield* Effect.flip(stack.deploy(declared(file("busybox:1.36", false))));
        expect(refused).toMatchObject({
          _tag: "Dokploy.ComposeVolumeBackupsAtRisk",
          volumeBackupIds: ["dash1"],
        });
        expect(fake.rows.get(app.composeId)!.composeFile).toContain("- ext:/ext");
        fake.volumeBackups.delete("dash1");
        yield* stack.destroy();
      }),
  );

  for (const retained of [false, true]) {
    test.provider(
      `refuses at plan a rollout that takes the volume${retained ? " of a retained volume backup" : ""}, so its revert changes nothing`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          fake.addDestination("dest1");
          /** A file whose service `box` mounts `mounted`, declaring `data` and `other`. */
          const file = (mounted: string) =>
            [
              "services:",
              "  box:",
              "    image: busybox:1.37",
              "    volumes:",
              `      - ${mounted}:/data`,
              "volumes:",
              "  data: {}",
              "  other: {}",
              "",
            ].join("\n");
          const declared = (composeFile: string) =>
            Effect.gen(function* () {
              const app = yield* Compose("App", {
                environmentId: "e1",
                composeFile,
                rollout: { settle: "10 millis" },
              });
              const backup = VolumeBackup("Uploads", {
                composeId: app.composeId,
                service: "box",
                volume: "data",
                deploymentId: app.deploymentId,
                destinationId: "dest1",
                schedule: "0 3 * * *",
              });
              return yield* retained ? backup.pipe(RemovalPolicy.retain()) : backup;
            });
          const first = yield* stack.deploy(declared(file("data")));
          const live = fake.rows.get(first.composeId)!.composeFile;
          const refused = yield* Effect.flip(stack.deploy(declared(file("other"))));
          expect(refused).toMatchObject({
            _tag: "Dokploy.ComposeVolumeBackupsAtRisk",
            volumeBackupIds: [first.volumeBackupId],
          });
          const state = yield* yield* State.State;
          const app = yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "App" });
          expect(app!.status).not.toBe("updating");
          expect(fake.rows.get(first.composeId)!.composeFile).toBe(live);
          const reverted = yield* stack.deploy(declared(file("data")));
          expect(reverted).toEqual(first);
          expect([...fake.volumeBackups.keys()]).toEqual([first.volumeBackupId]);
        }),
    );
  }

  test.provider("refuses at plan a rollout whose file is known before its other props", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addDestination("dest1");
      const file = (service: string, image: string, mounted?: string) =>
        [
          "services:",
          `  ${service}:`,
          `    image: ${image}`,
          ...(mounted === undefined ? [] : ["    volumes:", `      - ${mounted}:/data`]),
          ...(mounted === undefined ? [] : ["volumes:", "  data: {}", "  other: {}"]),
          "",
        ].join("\n");
      const declared = (upstreamImage: string, mounted: string) =>
        Effect.gen(function* () {
          const upstream = yield* Compose("Upstream", {
            environmentId: "e1",
            composeFile: file("web", upstreamImage),
            rollout: { settle: "10 millis" },
          });
          // Known only once the upstream has rolled out.
          const name = Output.map(upstream.deploymentId, () => "alchemy-test-app");
          const app = yield* Compose("App", {
            environmentId: "e1",
            name,
            composeFile: file("box", "busybox:1.37", mounted),
            rollout: { settle: "10 millis" },
          });
          return yield* VolumeBackup("Uploads", {
            composeId: app.composeId,
            service: "box",
            volume: "data",
            deploymentId: app.deploymentId,
            destinationId: "dest1",
            schedule: "0 3 * * *",
          });
        });
      const first = yield* stack.deploy(declared("busybox:1.37", "data"));
      const refused = yield* Effect.flip(stack.deploy(declared("busybox:1.36", "other")));
      expect(refused).toMatchObject({
        _tag: "Dokploy.ComposeVolumeBackupsAtRisk",
        volumeBackupIds: [first.volumeBackupId],
      });
      const state = yield* yield* State.State;
      const app = yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "App" });
      expect(app!.status).not.toBe("updating");
    }),
  );
});

describe("VolumeBackup interruptions", () => {
  test.provider("keeps the token, target and folder in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", () => lost);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupCreateUnconfirmed" });
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({
        target: stamp,
        composeId: "cmp1",
        service: "box",
        volume: "data",
        volumeName: `${APP}_data`,
      });
      expect(attr.volumeBackupId).toBeUndefined();
      const backup = yield* stack.deploy(declare());
      expect(fake.bodies("volumeBackups.create").map((body) => [body.name, body.prefix])).toEqual([
        [`alchemy-create-attempt/v1/${attr.attempt}`, attr.prefix],
        [`alchemy-create-attempt/v1/${attr.attempt}`, attr.prefix],
      ]);
      expect(backup).toMatchObject({ volumeBackupId: "vb1", prefix: attr.prefix });
    }),
  );

  test.provider("claims the volume backup a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", appliedThenLost);
      const backup = yield* stack.deploy(declare());
      expect(backup.volumeBackupId).toBe("vb1");
      expect(fake.writes().filter((write) => write === "volumeBackups.create")).toHaveLength(1);
      expect(fake.volumeBackups.get("vb1")!.name).toBe(markerOf(stack));
    }),
  );

  test.provider("fails a create Dokploy refused, with nothing made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", () =>
        refusal("volumeBackups.create", 400, "Command execution failed"),
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("never claims a volume backup without the token", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest2", { bucket: "alchemy-test-other" });
      fake.addVolumeBackup("theirs", "cmp1", {
        name: "alchemy-create-attempt/v1/0",
        destinationId: "dest2",
      });
      once("volumeBackups.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.volumeBackupId).toBe("vb1");
      expect(fake.volumeBackups.get("theirs")!.name).toBe("alchemy-create-attempt/v1/0");
    }),
  );

  test.provider("claims none of two volume backups holding the token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", (_body, _url, real) => {
        real();
        real();
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipAmbiguous",
        volumeBackupIds: ["vb1", "vb2"],
      });
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("claims none when a lost create lands while its retry succeeds", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      // The first create is inserted after the retry read no row with the
      // token, and before the retry's own answer.
      once("volumeBackups.create", (_body, _url, real) => {
        real();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipAmbiguous",
        volumeBackupIds: ["vb1", "vb2"],
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.create"]);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("claims none when the create answers another row than its token's", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", (_body, _url, real) => {
        const reply = real();
        fake.volumeBackups.get("vb1")!.name = "renamed";
        real();
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipAmbiguous",
        volumeBackupIds: ["vb1", "vb2"],
      });
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider(
    "writes again a volume backup saved enabled before its job was scheduled",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.volumeBackupState.stopBeforeJob = true;
        yield* Effect.flip(stack.deploy(declare()));
        expect(fake.volumeBackups.get("vb1")).toMatchObject({
          enabled: true,
          name: markerOf(stack),
        });
        expect(fake.jobs.size).toBe(0);
        yield* stack.deploy(declare());
        expect([...fake.jobs]).toEqual(["vb1"]);
        // The same after an update that stopped there.
        fake.volumeBackupState.stopBeforeJob = true;
        yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
        expect(fake.volumeBackups.get("vb1")).toMatchObject({ cronExpression: "0 4 * * *" });
        expect(fake.jobs.size).toBe(0);
        yield* stack.deploy(declare({ schedule: "0 4 * * *" }));
        expect([...fake.jobs]).toEqual(["vb1"]);
      }),
  );

  /**
   * Deploy `Uploads` after a first create whose answer was lost, and
   * insert that create's row once the retry has made and enabled its own.
   */
  const lateDuplicate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      let late: (() => unknown) | undefined;
      once("volumeBackups.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.volumeBackupId).toBe("vb1");
      late!();
      expect(fake.volumeBackups.get("vb2")).toMatchObject({
        name: `alchemy-create-attempt/v1/${backup.attempt}`,
        prefix: backup.prefix,
        enabled: false,
      });
      fake.sent.length = 0;
    });

  test.provider("deletes a row a lost create made after its retry, on the next deploy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      yield* stack.deploy(declare());
      expect([...fake.volumeBackups.keys()]).toEqual(["vb1"]);
      expect(fake.bodies("volumeBackups.update").map((body) => body.volumeBackupId)).toEqual([
        "vb2",
        "vb1",
      ]);
      expect([...fake.jobs]).toEqual(["vb1"]);
    }),
  );

  test.provider("deletes a row a lost create made after its retry, on destroy", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.writes()).toEqual([
        "volumeBackups.update",
        "volumeBackups.delete",
        "volumeBackups.update",
        "volumeBackups.delete",
      ]);
    }),
  );

  test.provider("leaves a row holding the token in another folder", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      fake.volumeBackups.get("vb2")!.prefix = "elsewhere";
      yield* stack.deploy(declare());
      yield* stack.destroy();
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
    }),
  );

  test.provider("leaves an enabled row holding the token", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* lateDuplicate(stack);
      fake.volumeBackups.get("vb2")!.enabled = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["vb2"],
      });
      yield* stack.destroy();
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
    }),
  );

  test.provider("finishes a volume backup whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const backup = yield* stack.deploy(declare());
      expect(backup.markerValue).toBe(markerOf(stack));
    }),
  );

  test.provider("destroys nothing at the token checkpoint when nothing was made", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
      expect(fake.writes()).toEqual(["volumeBackups.create"]);
    }),
  );

  test.provider("destroys the volume backup a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      expect((yield* recorded(stack))!.attr.volumeBackupId).toBeUndefined();
      expect(fake.volumeBackups.get("vb1")).toMatchObject({ enabled: false });
      expect(fake.jobs.size).toBe(0);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("destroys a volume backup recorded by id before its marker write", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))!.attr).toMatchObject({ volumeBackupId: "vb1" });
      expect(fake.volumeBackups.get("vb1")!.name).toMatch(TOKEN);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("destroys a volume backup whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.jobs.has("vb1")).toBe(true);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("destroys nothing recorded on another target", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      const state = yield* yield* State.State;
      const row = (yield* recorded(stack))!;
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Uploads",
        value: {
          ...row,
          attr: { ...row.attr, target: { ...stamp, organizationId: "org-2" } },
        } as never,
      });
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(fake.volumeBackups.size).toBe(1);
    }),
  );
});

describe("VolumeBackup drift repair", () => {
  /** Drift repair of `stack`, with the providers the deploys use. */
  const repair = (stack: ScratchStack) =>
    Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );
  /** Drift detection of `stack`, with the providers the deploys use. */
  const detect = (stack: ScratchStack) =>
    Drift.detect({ name: stack.name, stage: stack.stage }).pipe(
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

  for (const [title, change, fields] of [
    ["turnOff", { turnOff: true }, ["turnOff"]],
    ["a retention count", { keepLatestCount: 2 }, ["keepLatestCount"]],
    ["another service type", { serviceType: "application" }, ["serviceType"]],
    ["another service", { serviceName: "other" }, ["target"]],
    ["another folder", { prefix: "elsewhere" }, ["target"]],
  ] as const) {
    test.provider(`fails on a volume backup given ${title} in the dashboard`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const before = (yield* recorded(stack))!.attr;
        Object.assign(fake.volumeBackups.get("vb1")!, change);
        const error: any = yield* Effect.flip(repair(stack));
        expect(error._tag).toBe("DriftResourceError");
        expect(error.cause).toMatchObject({
          _tag: "Dokploy.VolumeBackupDrifted",
          volumeBackupId: "vb1",
          fields,
        });
        expect(String(error.cause.message)).toContain("Run a deploy");
        expect((yield* recorded(stack))!.attr).toEqual(before);
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      }),
    );
  }

  test.provider("reads a volume backup as it is while nothing unsafe changed", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      yield* repair(stack);
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
    }),
  );

  describe("of an enabled volume backup on a remote server", () => {
    const pinned = { serverId: "srv1", nodeId: "node-remote" };

    for (const [title, change, failure] of [
      [
        "whose Compose moved",
        () => {
          fake.addServer("srv2");
          fake.rows.get("cmp1")!.serverId = "srv2";
        },
        { _tag: "Dokploy.VolumeBackupServerChanged", recorded: "srv1", live: "srv2" },
      ],
      [
        "whose server now runs another node",
        swapNode,
        { _tag: "Dokploy.WorkloadServerUnusable", reason: "node-changed" },
      ],
      [
        "whose server cannot be reached",
        () => {
          fake.servers.get("srv1")!.up = false;
        },
        { _tag: "Dokploy.RequestFailed" },
      ],
    ] as const) {
      test.provider(`reports one ${title}, and keeps its server and node`, (stack) =>
        Effect.gen(function* () {
          remote();
          yield* stack.deploy(declare());
          change();
          const error: any = yield* Effect.flip(repair(stack).pipe(Retry.none));
          expect(error).toMatchObject({ _tag: "DriftResourceError" });
          const cause = Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause;
          expect(cause).toMatchObject(failure);
          expect((yield* recorded(stack))!.attr).toMatchObject(pinned);
          expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        }),
      );
    }

    test.provider(
      "reports one whose Compose moves while its node is read, and keeps its server",
      (stack) =>
        Effect.gen(function* () {
          remote();
          yield* stack.deploy(declare());
          fake.addServer("srv2");
          once("cluster.getNodes", (_body, _url, real) => {
            fake.rows.get("cmp1")!.serverId = "srv2";
            return real();
          });
          const error: any = yield* Effect.flip(repair(stack).pipe(Retry.none));
          const cause = Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause;
          expect(cause).toMatchObject({
            _tag: "Dokploy.VolumeBackupServerChanged",
            recorded: "srv1",
            live: "srv2",
          });
          expect((yield* recorded(stack))!.attr).toMatchObject(pinned);
        }),
    );

    test.provider("reports one deleted while its node is read as missing", (stack) =>
      Effect.gen(function* () {
        remote();
        yield* stack.deploy(declare());
        once("cluster.getNodes", (_body, _url, real) => {
          fake.volumeBackups.delete("vb1");
          fake.jobs.delete("vb1");
          return real();
        });
        const report = yield* detect(stack);
        expect(report.resources.Uploads?.action).toBe("missing");
      }),
    );

    test.provider("reports one that stays where it was made as unchanged", (stack) =>
      Effect.gen(function* () {
        remote();
        yield* stack.deploy(declare());
        const result = yield* repair(stack);
        expect(result.resources.Uploads).toMatchObject({ action: "unchanged", attr: pinned });
      }),
    );

    test.provider("reads no server for a disabled one", (stack) =>
      Effect.gen(function* () {
        remote();
        yield* stack.deploy(declare({ enabled: false }));
        fake.servers.get("srv1")!.up = false;
        fake.asked.length = 0;
        const result = yield* repair(stack);
        expect(result.resources.Uploads).toMatchObject({ action: "unchanged" });
        expect(fake.asked).toEqual([]);
      }),
    );
  });

  test.provider("fails when a read reports it gone and its Compose still lists it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.intercepts["volumeBackups.one"] = () =>
        refusal("volumeBackups.one", 404, "Volume backup not found");
      const error: any = yield* Effect.flip(repair(stack));
      const cause = Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause;
      expect(cause).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", id: "vb1" });
      delete fake.intercepts["volumeBackups.one"];
      // Gone from both, it is reported missing.
      fake.volumeBackups.delete("vb1");
      fake.jobs.clear();
      expect((yield* detect(stack)).resources.Uploads?.action).toBe("missing");
    }),
  );

  test.provider("reads no Swarm node for one on the Dokploy server, and reports a move", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.asked.length = 0;
      expect((yield* repair(stack)).resources.Uploads).toMatchObject({ action: "unchanged" });
      expect(fake.asked).toEqual([]);
      fake.addServer("srv1");
      fake.rows.get("cmp1")!.serverId = "srv1";
      const error: any = yield* Effect.flip(repair(stack));
      const cause = Cause.isCause(error.cause) ? Cause.squash(error.cause) : error.cause;
      expect(cause).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        recorded: null,
        live: "srv1",
      });
      expect(fake.asked).toEqual([]);
    }),
  );

  test.provider("reads no Swarm node for a disabled one on a server", (stack) =>
    Effect.gen(function* () {
      remote();
      yield* stack.deploy(declare({ enabled: false }));
      const nodes = fake.count("cluster.getNodes");
      expect((yield* repair(stack)).resources.Uploads).toMatchObject({ action: "unchanged" });
      expect(fake.count("cluster.getNodes")).toBe(nodes);
    }),
  );

  test.provider("creates nothing it cannot record, so a deploy makes one volume backup", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.volumeBackups.delete("vb1");
      fake.jobs.clear();
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.VolumeBackupRepairNeedsDeploy" });
      expect(error.cause).not.toHaveProperty("change");
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      const backup = yield* stack.deploy(declare());
      expect(backup.volumeBackupId).toBe("vb2");
    }),
  );

  test.provider("moves no volume backup to a prefix it cannot record first", (stack) =>
    Effect.gen(function* () {
      reset();
      const output = yield* stack.deploy(declare({ prefix: "production" }));
      // A reconcile outside a deploy, where no state row is in flight, as
      // in drift repair: the new prefix cannot go into state first.
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<VolumeBackup>("Dokploy.VolumeBackup"), (provider) =>
          provider.reconcile({
            id: "Uploads",
            fqn: "Uploads",
            instanceId: "i",
            news: props({ prefix: "staging" }),
            olds: props({ prefix: "production" }),
            output,
            session: {} as never,
            bindings: [],
          } as never),
        ).pipe(
          inPlan,
          Effect.provide(layer()),
          Effect.provideService(State.State, State.InMemoryService({} as never)),
          Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
          Effect.provideService(Stage, stack.stage),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupRepairNeedsDeploy",
        change: "prefix",
      });
      expect(String(error.message)).toContain("would get a new prefix");
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      expect(fake.volumeBackups.get("vb1")!.prefix).toBe("production");
    }),
  );
});

describe("VolumeBackup target changes", () => {
  test.provider("makes the new volume backup before it disables and deletes the old one", (stack) =>
    Effect.gen(function* () {
      reset();
      const old = yield* stack.deploy(declare());
      const moved = yield* stack.deploy(declare({ volume: "long" }));
      expect(fake.writes()).toEqual([
        "volumeBackups.create",
        "volumeBackups.update",
        "volumeBackups.create",
        "volumeBackups.update",
        "volumeBackups.update",
        "volumeBackups.delete",
      ]);
      expect(moved).toMatchObject({ volumeBackupId: "vb2", volume: "long" });
      expect(moved.prefix).not.toBe(old.prefix);
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
      expect([...fake.jobs]).toEqual(["vb2"]);
    }),
  );

  test.provider("asks to finish a refused destroy, not to deploy again, for a move", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      // The delete gets no answer, so the destroy fails and the next
      // deploy resumes the generation it left.
      once("volumeBackups.delete", () => lost);
      yield* destroyFailure(stack);
      const error = yield* Effect.flip(stack.deploy(declare({ volume: "long" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupUnsupported",
        reason: "move",
        destroyUnfinished: true,
      });
      expect(error.message).toContain("destroy did not finish");
      expect(error.message).not.toContain("Deploy again");
    }),
  );

  test.provider("refuses at plan a move under retain()", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const error = yield* Effect.flip(
        stack.deploy(declare({ service: "other", volume: "spare" }).pipe(RemovalPolicy.retain())),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupUnsupported",
        reason: "retained",
        id: "vb1",
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      // A move without retain() replaces it.
      const backup = yield* stack.deploy(declare({ service: "other", volume: "spare" }));
      expect([...fake.volumeBackups.keys()]).toEqual([backup.volumeBackupId]);
    }),
  );

  test.provider("refuses at plan a retained move whose volume is known only at apply", (stack) =>
    Effect.gen(function* () {
      reset();
      const declared = (schedule: string, moved: boolean) =>
        Effect.gen(function* () {
          const upstream = yield* VolumeBackup(
            "Upstream",
            props({ service: "other", volume: "spare", schedule }),
          );
          const volume = moved ? Output.map(upstream.schedule, () => "long") : "data";
          return yield* declare({ volume } as never).pipe(RemovalPolicy.retain());
        });
      yield* stack.deploy(declared("0 3 * * *", false));
      const before = fake.writes();
      const error = yield* Effect.flip(stack.deploy(declared("0 4 * * *", true)));
      expect(error).toMatchObject({ reason: "retained" });
      expect(fake.writes()).toEqual(before);
    }),
  );

  test.provider("creates nothing under retain() while an old generation is still there", (stack) =>
    Effect.gen(function* () {
      reset();
      const moved = { volume: "long" };
      yield* stack.deploy(declare());
      // The replacement is made, and the delete of the old one fails.
      once("volumeBackups.delete", () => lost);
      yield* Effect.flip(stack.deploy(declare(moved)));
      expect([...fake.volumeBackups.keys()]).toEqual(["vb1", "vb2"]);
      const error = yield* Effect.flip(
        stack.deploy(declare({ ...moved, schedule: "0 4 * * *" }).pipe(RemovalPolicy.retain())),
      );
      expect(error).toMatchObject({ reason: "retained", id: "vb1" });
      expect(fake.volumeBackups.get("vb2")!.cronExpression).toBe("0 3 * * *");
    }),
  );

  test.provider("refuses at plan retain() added alone while an old generation runs", (stack) =>
    Effect.gen(function* () {
      reset();
      const moved = declare({ volume: "long" });
      yield* stack.deploy(declare());
      // The replacement is made and enabled, and the disable of the old one
      // is lost before Dokploy applies it.
      fake.intercepts["volumeBackups.update"] = (body, _url, real) => {
        if (body.volumeBackupId !== "vb1") return real();
        delete fake.intercepts["volumeBackups.update"];
        return lost;
      };
      yield* Effect.flip(stack.deploy(moved));
      expect([...fake.jobs].sort()).toEqual(["vb1", "vb2"]);
      const before = fake.writes();
      const error = yield* Effect.flip(stack.deploy(moved.pipe(RemovalPolicy.retain())));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupUnsupported",
        reason: "retained",
        id: "vb1",
      });
      expect(fake.writes()).toEqual(before);
      expect((yield* recorded(stack))!.status).toBe("replaced");
      // Without retain() the old one is disabled and deleted.
      yield* stack.deploy(moved);
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
      expect([...fake.jobs]).toEqual(["vb2"]);
    }),
  );

  test.provider("updates a retained volume backup that stays on its volume", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const backup = yield* stack.deploy(
        declare({ schedule: "0 4 * * *" }).pipe(RemovalPolicy.retain()),
      );
      expect(backup).toMatchObject({ volumeBackupId: "vb1", schedule: "0 4 * * *" });
    }),
  );

  for (const [title, change, reason] of [
    ["whose name changed", { name: "someone-else" }, "marker"],
    ["moved to another volume", { volumeName: `${APP}_long` }, "target"],
    ["moved to another service", { serviceName: "other" }, "target"],
    ["moved to another folder", { prefix: "elsewhere" }, "prefix"],
  ] as const) {
    test.provider(`writes and deletes nothing of a volume backup ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const before = { ...fake.volumeBackups.get("vb1")! };
        Object.assign(fake.volumeBackups.get("vb1")!, change);
        const error = yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })));
        expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupOwnershipChanged", reason });
        const refused = yield* destroyFailure(stack);
        expect(refused).toMatchObject({ _tag: "Dokploy.VolumeBackupOwnershipChanged", reason });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        Object.assign(fake.volumeBackups.get("vb1")!, before);
        yield* stack.destroy();
        expect(fake.volumeBackups.size).toBe(0);
      }),
    );
  }

  test.provider("counts a volume backup its Compose took with it as deleted", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.rows.delete("cmp1");
      yield* stack.destroy();
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
    }),
  );
});

describe("VolumeBackup schedules of earlier provider versions", () => {
  test.provider("plans no change for one stored with blanks around it", (stack) =>
    Effect.gen(function* () {
      reset();
      const schedule = " 0 3 * * * ";
      const made = yield* stack.deploy(declare({ schedule }));
      const row = fake.volumeBackups.get(made.volumeBackupId)!;
      row.cronExpression = schedule;
      const plan = yield* stack.plan(declare({ schedule }));
      expect(Object.values(plan.resources).map((node) => node?.action)).toEqual(["noop"]);
      row.cronExpression = "0 4 * * *";
      yield* stack.deploy(declare({ schedule }));
      expect(row.cronExpression).toBe("0 3 * * *");
    }),
  );

  test.provider("destroys one whose schedule Dokploy v0.32.0 refuses to save", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.volumeBackups.get("vb1")!.cronExpression = "*,5 * * * *";
      fake.intercepts["volumeBackups.update"] = (body, _url, real) =>
        body.cronExpression === "*,5 * * * *"
          ? refusal("volumeBackups.update", 400, "Input validation failed")
          : real();
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );
});

describe("VolumeBackup refusals before any write", () => {
  for (const [title, change, expected] of [
    ["a cron that runs every second", { schedule: "* * * * * *" }, { field: "schedule" }],
    ["a cron that names a value twice", { schedule: "*,5 * * * *" }, { field: "schedule" }],
    ["a cron of two fields", { schedule: "0 *" }, { field: "schedule" }],
    ["a date in place of a cron", { schedule: "2027-01-01T00:00:00Z" }, { field: "schedule" }],
    ["a prefix that climbs out of its folder", { prefix: "../mine" }, { field: "prefix" }],
    ["a retention count", { keepLatestCount: 3 }, { field: "keepLatestCount" }],
    ["turnOff", { turnOff: true }, { field: "turnOff" }],
    ["a service type", { serviceType: "application" }, { field: "serviceType" }],
    ["a volume name Docker refuses", { volume: "-data" }, { field: "volume" }],
    ["a service name Dokploy refuses", { service: "box web" }, { field: "service" }],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupInvalidProps", ...expected });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const [title, change, reason] of [
    ["a service the file does not have", { service: "web" }, "service"],
    ["a volume the file does not declare", { volume: "nope" }, "volume"],
    ["an external volume", { volume: "ext" }, "external"],
    ["a volume the service does not mount", { volume: "spare" }, "mount"],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const error = yield* Effect.flip(stack.deploy(declare(change)));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupVolumeUndeclared",
          composeId: "cmp1",
          reason,
        });
        expect(String(error.message)).not.toContain(CANARY);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  /** The containers of `cmp1`'s service `box`. */
  const boxes = () => fake.project({ appName: APP }).filter((item) => item.service === "box");

  for (const [title, change] of [
    [
      "stopped",
      () => {
        for (const box of boxes()) box.status = "exited";
      },
    ],
    [
      "running only as a one-off",
      () => {
        for (const box of boxes()) box.labels["com.docker.compose.oneoff"] = "True";
      },
    ],
    [
      "running only without the Compose's marker",
      () => {
        for (const box of boxes()) delete box.labels[MARKER_LABEL];
      },
    ],
    [
      "mounting another Docker volume of the same key",
      () => {
        for (const box of boxes()) box.mounts[0]!.Name = "elsewhere_data";
      },
    ],
    [
      "mounting the volume at another path than the file's",
      () => {
        for (const box of boxes()) box.mounts[0]!.Destination = "/staging";
      },
    ],
    [
      "running one container that mounts it and one that does not",
      () => {
        const [box] = boxes();
        fake.containers.set("c-extra", {
          ...structuredClone(box!),
          id: "c-extra".padEnd(64, "0"),
          mounts: [],
        });
      },
    ],
  ] as const) {
    test.provider(`refuses to enable a volume backup of a service ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        change();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupNotMounted",
          composeId: "cmp1",
          service: "box",
          volumeName: `${APP}_data`,
        });
        expect(fake.writes()).toEqual([]);
        // A disabled one is made.
        const disabled = yield* stack.deploy(declare({ enabled: false }));
        expect(disabled.enabled).toBe(false);
      }),
    );
  }

  test.provider(
    "refuses a deploy with nothing to change once the service mounts another volume",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        for (const box of boxes()) box.mounts[0]!.Name = `${APP}_data2`;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupNotMounted",
          volumeName: `${APP}_data`,
        });
        expect(String(error.message)).toContain("enabled: false");
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        // Disable and destroy stay open, also once the file drops the volume.
        fake.rows.get("cmp1")!.composeFile = FILE.replace("      - data:/data\n", "");
        const disabled = yield* stack.deploy(declare({ enabled: false }));
        expect(disabled).toMatchObject({ enabled: false, volumeName: `${APP}_data` });
        expect(fake.jobs.size).toBe(0);
        yield* stack.destroy();
        expect(fake.volumeBackups.size).toBe(0);
      }),
  );

  test.provider(
    "refuses a deploy with nothing to change once the file gives the volume another name",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        // Another stack moves `data` to a new Docker name and keeps the old
        // one mounted, under another key, to migrate it.
        fake.rows.get("cmp1")!.composeFile = FILE.replace(
          "      - data:/data\n",
          "      - data:/data\n      - legacy:/legacy\n",
        ).replace("  data: {}", `  data:\n    name: ${APP}_v2\n  legacy:\n    name: ${APP}_data`);
        fake.rollOut("cmp1");
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupVolumeRenamed",
          composeId: "cmp1",
          volume: "data",
          volumeName: `${APP}_data`,
          declaredName: `${APP}_v2`,
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        const disabled = yield* stack.deploy(declare({ enabled: false }));
        expect(disabled).toMatchObject({ enabled: false, volumeName: `${APP}_data` });
      }),
  );

  /** Compose `cmp1`, its volume `data` named `name` in its file, freshly deployed. */
  const named = (name: string) => {
    fake.containers.clear();
    fake.addCompose("cmp1", {
      composeFile: FILE.replace("  data: {}", `  data:\n    name: ${name}`),
    });
  };

  for (const [title, name] of [
    ["named outside the Compose's names", "uploads-data"],
    ["named after another Compose", `${appNameOf("cmp2")}_data`],
  ] as const) {
    test.provider(`refuses a volume ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        named(name);
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupVolumeUndeclared",
          reason: "outside",
        });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("accepts a volume named in the Compose's names", (stack) =>
    Effect.gen(function* () {
      reset();
      named(`${APP}_kept`);
      const backup = yield* stack.deploy(declare());
      expect(backup.volumeName).toBe(`${APP}_kept`);
    }),
  );

  test.provider("refuses a Compose whose file cannot be read", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addCompose("cmp1", { composeFile: "" });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupVolumeUndeclared", reason: "file" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  for (const [title, setup, reason, id] of [
    [
      "a stack Compose",
      () => fake.addCompose("cmp1", { composeType: "stack" }),
      "compose-type",
      "cmp1",
    ],
    [
      "a Compose that takes its file from Git",
      () => fake.addCompose("cmp1", { sourceType: "git" }),
      "compose-source",
      "cmp1",
    ],
    [
      "a Compose no Alchemy stack manages",
      () => fake.addCompose("cmp1", { description: null }),
      "unmanaged",
      "cmp1",
    ],
    [
      "a Compose whose marker names another id",
      () => fake.addCompose("cmp1", { description: managedBy("cmp0") }),
      "unmanaged",
      "cmp1",
    ],
    [
      "a destination with extra rclone flags",
      () => fake.addDestination("dest1", { additionalFlags: [`--s3-sse-customer-key=${CANARY}`] }),
      "destination-flags",
      "dest1",
    ],
    [
      "a destination whose endpoint holds user info",
      () => fake.addDestination("dest1", { endpoint: `http://${CANARY}:${CANARY}@minio.invalid` }),
      "destination-endpoint",
      "dest1",
    ],
    [
      "a destination whose endpoint holds a query",
      () => fake.addDestination("dest1", { endpoint: `http://minio.invalid/?token=${CANARY}` }),
      "destination-endpoint",
      "dest1",
    ],
    [
      "a destination whose bucket field names no bucket",
      () => fake.addDestination("dest1", { bucket: "/" }),
      "destination-bucket",
      "dest1",
    ],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        setup();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupUnsupported", reason, id });
        expect(String(error.message)).not.toContain(CANARY);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  for (const [title, setup, expected] of [
    [
      "a dashboard volume backup of the same service writing to its root",
      () => fake.addVolumeBackup("theirs", "cmp1", { prefix: "/" }),
      { backupIds: [], volumeBackupIds: ["theirs"] },
    ],
    [
      "a web server backup writing to the bucket root",
      () =>
        fake.webServerBackups.push({
          backupId: "web1",
          appName: "",
          prefix: "",
          destinationId: "dest1",
          keepLatestCount: 2,
          destination: { endpoint: "http://minio.invalid:9000", bucket: "alchemy-test-bucket" },
        }),
      { backupIds: ["web1"], volumeBackupIds: [] },
    ],
  ] as const) {
    test.provider(`refuses a folder that overlaps ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        setup();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupFolderAtRisk", ...expected });
        expect(error.message).toContain(
          "Point this volume backup at a destination whose bucket, or folder in its bucket field, does not overlap theirs",
        );
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider(
    "refuses a deploy with nothing to change once the destination's endpoint holds a key",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        const writes = fake.writes();
        fake.destinations.get("dest1")!.endpoint = `http://minio.invalid:9000/?key=${CANARY}`;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ reason: "destination-endpoint", id: "dest1" });
        expect(String(error.message)).not.toContain(CANARY);
        expect(fake.writes()).toEqual(writes);
        // Destroy stays open.
        yield* stack.destroy();
        expect([...fake.volumeBackups.keys()]).toEqual([]);
      }),
  );

  test.provider("checks the prefix before the service folder from v0.31.8", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.volumeBackupState.version = "v0.31.8";
      // The dashboard default writes to <app>_box/, not under the generated prefix.
      fake.addVolumeBackup("theirs", "cmp1", { prefix: "/" });
      const backup = yield* stack.deploy(declare());
      fake.addDestination("alias", { bucket: `alchemy-test-bucket/${backup.prefix}` });
      fake.volumeBackups.get("theirs")!.destinationId = "alias";
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["theirs"],
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      yield* stack.destroy();
      expect([...fake.volumeBackups.keys()]).toEqual(["theirs"]);
    }),
  );

  test.provider("refuses a folder inside another's through a path in its bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      // Theirs writes to `<app>_other/` in the bucket; the bucket field of
      // dest2 puts this volume backup's folder under it.
      fake.addVolumeBackup("theirs", "cmp1", {
        serviceName: "other",
        volumeName: `${APP}_spare`,
        prefix: "/",
      });
      fake.addDestination("dest2", { bucket: `alchemy-test-bucket/${APP}_other` });
      const error = yield* Effect.flip(stack.deploy(declare({ destinationId: "dest2" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["theirs"],
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "refuses a deploy with nothing to change once a backup shares the folder",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare());
        fake.addVolumeBackup("theirs", "cmp1", { prefix: "/" });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["theirs"],
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        // Destroy stays open.
        yield* stack.destroy();
        expect([...fake.volumeBackups.keys()]).toEqual(["theirs"]);
      }),
  );

  test.provider(
    "leaves the volume backup disabled when a backup sharing the folder comes first",
    (stack) =>
      Effect.gen(function* () {
        reset();
        once("volumeBackups.create", (_body, _url, real) => {
          const reply = real();
          fake.addVolumeBackup("theirs", "cmp1", { prefix: "/", enabled: false });
          return reply;
        });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["theirs"],
        });
        expect(fake.writes()).toEqual(["volumeBackups.create"]);
        expect(fake.volumeBackups.get("vb1")).toMatchObject({ enabled: false });
        expect(fake.jobs.has("vb1")).toBe(false);
      }),
  );

  test.provider(
    "reads a web-server backup of another organization by its own destination",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.webServerBackups.push({
          backupId: "web-org-2",
          appName: "",
          prefix: "",
          destinationId: "dest-org-2",
          keepLatestCount: 2,
          destination: { endpoint: "http://minio.invalid:9000", bucket: "alchemy-test-org-2" },
        });
        const backup = yield* stack.deploy(declare());
        expect(backup.volumeBackupId).toBe("vb1");
      }),
  );

  test.provider("allows the same folder name in another bucket", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.addDestination("dest2", { bucket: "alchemy-test-other" });
      fake.addVolumeBackup("theirs", "cmp1", { prefix: "/", destinationId: "dest2" });
      yield* stack.deploy(declare());
    }),
  );

  test.provider("refuses an API key that cannot read every backup", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.volumeBackupState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.BackupInventoryIncomplete", reason: "role" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses to adopt a volume backup", (stack) =>
    Effect.gen(function* () {
      reset();
      const error = yield* Effect.flip(
        stack.deploy(VolumeBackup("Uploads", { ...props(), volumeBackupId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses Dokploy Cloud", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.volumeBackupState.cloud = true;
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupUnsupported", reason: "cloud" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it("still lets a consumer's switch name the remote-server reason it used to handle", () => {
    // A handler written when a volume backup refused a remote server still compiles.
    const handle = (error: VolumeBackupUnsupported) => {
      switch (error.reason) {
        case "remote-server":
          return "remote";
        case "adoption":
        case "cloud":
        case "compose-type":
        case "compose-source":
        case "unmanaged":
        case "destination-flags":
        case "destination-endpoint":
        case "destination-bucket":
        case "move":
        case "retained":
          return "other";
        default: {
          const never: never = error.reason;
          return never;
        }
      }
    };
    const error = new VolumeBackupUnsupported({ reason: "remote-server", id: "cmp1" });
    expect(handle(error)).toBe("remote");
    expect(error.message).toContain("cmp1");
  });
});

/** A fresh instance with destination `dest1` and Compose `cmp1` deployed on server `srv1`. */
const remote = () => {
  fake.reset();
  fake.addDestination("dest1");
  fake.addServer("srv1");
  fake.addCompose("cmp1", { serverId: "srv1" });
};

/** The containers of `cmp1`'s service `box` on `srv1`. */
const remoteBoxes = () =>
  fake
    .project({ appName: APP })
    .filter((item) => item.service === "box" && item.serverId === "srv1");

/** Make the server's Swarm report another node from the next read on. */
const swapNode = () => {
  fake.servers.get("srv1")!.nodes = ["node-other"];
};

describe("VolumeBackup on a remote server", () => {
  test.provider(
    "makes and enables it, reading the mount on the server and recording the server and its node",
    (stack) =>
      Effect.gen(function* () {
        remote();
        const backup = yield* stack.deploy(declare());
        expect(backup).toMatchObject({
          volumeBackupId: "vb1",
          serverId: "srv1",
          nodeId: "node-remote",
          volumeName: `${APP}_data`,
          enabled: true,
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        expect(fake.jobs.has("vb1")).toBe(true);
        // Every Docker read went to the server, none to the Dokploy server.
        const docker = fake.asked.filter((read) => read.procedure.startsWith("docker."));
        expect(docker.length).toBeGreaterThan(0);
        expect(docker.every((read) => read.serverId === "srv1")).toBe(true);
        // A second deploy plans nothing and reads the server again.
        const plan = yield* stack.plan(declare());
        expect(plan.resources.Uploads?.action).toBe("noop");
      }),
  );

  test.provider("never takes a container of the Dokploy server as the mount", (stack) =>
    Effect.gen(function* () {
      remote();
      // The Dokploy server runs a container with every label and mount the
      // check asks for, and the server runs none.
      const [box] = remoteBoxes();
      fake.containers.set("c-panel", {
        ...structuredClone(box!),
        id: "c-panel".padEnd(64, "0"),
        serverId: null,
      });
      for (const item of remoteBoxes()) fake.containers.delete(item.id);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupNotMounted",
        composeId: "cmp1",
        volumeName: `${APP}_data`,
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("reads an empty listing from a server that dropped as unverified", (stack) =>
    Effect.gen(function* () {
      remote();
      // Dokploy answers the listing with nothing as SSH drops, and the
      // node read after it fails.
      once("docker.getContainersByAppNameMatch", (_body, _url, real) => {
        fake.servers.get("srv1")!.up = false;
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupMountUnverifiable",
        composeId: "cmp1",
        serverId: "srv1",
        nodeId: "node-remote",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider(
    "reads a listed container whose inspection came back empty as unverified",
    (stack) =>
      Effect.gen(function* () {
        remote();
        // A second replica of box that does not mount the volume, whose
        // inspection alone fails.
        const [box] = remoteBoxes();
        const id = "f123456789ab".padEnd(64, "0");
        fake.containers.set(id, { ...structuredClone(box!), id, mounts: [] });
        fake.intercepts["docker.getConfig"] = (_body, url, real) =>
          url.searchParams.get("containerId") === id.slice(0, 12)
            ? { status: 200, body: {} }
            : real();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupMountUnverifiable",
          serverId: "srv1",
        });
        expect(fake.writes()).toEqual([]);
        expect(fake.jobs.size).toBe(0);
      }),
  );

  for (const [title, answer] of [
    ["fails", { status: 502, body: { message: "upstream unavailable" } }],
    ["answers what cannot be read", { status: 200, body: { State: {}, Config: {} } }],
  ] as const) {
    test.provider(`reads a container whose inspection request ${title} as unverified`, (stack) =>
      Effect.gen(function* () {
        remote();
        fake.intercepts["docker.getConfig"] = () => answer;
        const error = yield* Effect.flip(stack.deploy(declare()).pipe(Retry.none));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupMountUnverifiable",
          composeId: "cmp1",
          serverId: "srv1",
        });
        expect(fake.writes()).toEqual([]);
        // On the Dokploy server, the failure is reported as it is.
        reset();
        fake.intercepts["docker.getConfig"] = () => answer;
        const local = yield* Effect.flip(stack.deploy(declare()).pipe(Retry.none));
        expect(local._tag).not.toBe("Dokploy.VolumeBackupMountUnverifiable");
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider("reads an empty listing with no sign that Docker answered as unverified", (stack) =>
    Effect.gen(function* () {
      remote();
      // Both node reads answer, and every container listing is empty, as
      // when `docker ps` fails on the server.
      fake.intercepts["docker.getContainersByAppNameMatch"] = () => ({ status: 200, body: [] });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupMountUnverifiable",
        serverId: "srv1",
      });
      expect(fake.writes()).toEqual([]);
      // With the server's listing showing Docker answered, no container is no container.
      delete fake.intercepts["docker.getContainersByAppNameMatch"];
      for (const item of remoteBoxes()) fake.containers.delete(item.id);
      for (const item of fake.project({ appName: APP })) fake.containers.delete(item.id);
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupNotMounted",
      });
    }),
  );

  test.provider("records the server and its node before the create is sent", (stack) =>
    Effect.gen(function* () {
      remote();
      once("volumeBackups.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const attr = (yield* recorded(stack))!.attr;
      expect(attr).toMatchObject({ serverId: "srv1", nodeId: "node-remote" });
      expect(attr.volumeBackupId).toBeUndefined();
      // A retry on another node sends nothing.
      swapNode();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        serverId: "srv1",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(["volumeBackups.create"]);
    }),
  );

  test.provider("reads the server's node again right before the create", (stack) =>
    Effect.gen(function* () {
      remote();
      // The node changes once the volume and the folder were checked.
      once("user.getBackups", (_body, _url, real) => {
        swapNode();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("reads the server's node again right before the write that enables it", (stack) =>
    Effect.gen(function* () {
      remote();
      yield* stack.deploy(declare({ enabled: false }));
      const before = fake.writes();
      once("user.getBackups", (_body, _url, real) => {
        swapNode();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(before);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("refuses a node that changed, and still disables and destroys", (stack) =>
    Effect.gen(function* () {
      remote();
      yield* stack.deploy(declare());
      swapNode();
      const before = fake.writes();
      expect(yield* Effect.flip(stack.plan(declare()))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(yield* Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" })))).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(fake.writes()).toEqual(before);
      const disabled = yield* stack.deploy(declare({ enabled: false }));
      expect(disabled).toMatchObject({ enabled: false, nodeId: "node-remote" });
      expect(fake.jobs.size).toBe(0);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("destroys it while the server cannot be reached", (stack) =>
    Effect.gen(function* () {
      remote();
      yield* stack.deploy(declare());
      fake.servers.get("srv1")!.up = false;
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider(
    "refuses a Compose moved to another server, and still disables and destroys",
    (stack) =>
      Effect.gen(function* () {
        remote();
        yield* stack.deploy(declare());
        fake.addServer("srv2", { nodes: ["node-two"] });
        fake.rows.get("cmp1")!.serverId = "srv2";
        const moved = {
          _tag: "Dokploy.VolumeBackupServerChanged",
          volumeBackupId: "vb1",
          composeId: "cmp1",
          recorded: "srv1",
          live: "srv2",
        };
        const before = fake.writes();
        expect(yield* Effect.flip(stack.plan(declare()))).toMatchObject(moved);
        const refused = yield* Effect.flip(stack.deploy(declare()));
        expect(refused).toMatchObject(moved);
        // The refusal stops no job: Dokploy runs it where the Compose runs now.
        expect(fake.jobs.has("vb1")).toBe(true);
        expect(String(refused.message)).toContain("does not stop the scheduled job");
        expect(String(refused.message)).toContain("Set enabled: false to stop it");
        expect(fake.writes()).toEqual(before);
        const disabled = yield* stack.deploy(declare({ enabled: false }));
        expect(disabled).toMatchObject({ enabled: false, serverId: "srv1" });
        expect(fake.jobs.size).toBe(0);
        yield* stack.destroy();
        expect(fake.volumeBackups.size).toBe(0);
      }),
  );

  test.provider("refuses a create once the Compose moves while it is checked", (stack) =>
    Effect.gen(function* () {
      remote();
      fake.addServer("srv2");
      once("user.getBackups", (_body, _url, real) => {
        fake.rows.get("cmp1")!.serverId = "srv2";
        return real();
      });
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        recorded: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  /** Move `cmp1` to `srv2` while the next node read after the folder check is answered. */
  const moveDuringLastNodeRead = () => {
    fake.addServer("srv2");
    once("user.getBackups", (_body, _url, real) => {
      once("cluster.getNodes", (_body2, _url2, readNode) => {
        fake.rows.get("cmp1")!.serverId = "srv2";
        return readNode();
      });
      return real();
    });
  };

  test.provider("sends no create once the Compose moves while its node is read", (stack) =>
    Effect.gen(function* () {
      remote();
      moveDuringLastNodeRead();
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        recorded: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual([]);
      // The token was in state first; a retry with the Compose moved sends
      // nothing, also with enabled: false, so the advice is not to disable.
      expect((yield* recorded(stack))!.attr).toMatchObject({ serverId: "srv1" });
      const retried = yield* Effect.flip(stack.deploy(declare({ enabled: false })));
      expect(retried).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        volumeBackupId: undefined,
      });
      expect(String(retried.message)).not.toContain("enabled: false");
      expect(String(retried.message)).toContain("remove the volume backup from the stack");
      expect(fake.writes()).toEqual([]);
      yield* stack.destroy();
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("sends no enabling write once the Compose moves while its node is read", (stack) =>
    Effect.gen(function* () {
      remote();
      yield* stack.deploy(declare({ enabled: false }));
      const before = fake.writes();
      moveDuringLastNodeRead();
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        volumeBackupId: "vb1",
        recorded: "srv1",
        live: "srv2",
      });
      expect(fake.writes()).toEqual(before);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider(
    "counts state without a server as the Dokploy server only while the Compose's row says so",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare());
        expect(backup.serverId).toBeUndefined();
        expect(backup.nodeId).toBeUndefined();
        fake.addServer("srv1");
        fake.rows.get("cmp1")!.serverId = "srv1";
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
          _tag: "Dokploy.VolumeBackupServerChanged",
          recorded: null,
          live: "srv1",
        });
      }),
  );
});

describe("runVolumeBackup", () => {
  const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));
  const runs = () => fake.count("volumeBackups.runManually");

  /**
   * `effect` on a test clock that moves three seconds at a time, so the
   * reads of a run row and the action's deadline pass at once.
   */
  const advance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(effect));
      for (let step = 0; fiber.pollUnsafe() === undefined && step < 280; step++) {
        yield* TestClock.adjust("3 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(fiber.pollUnsafe()).toBeDefined();
      return yield* Effect.flatten(Fiber.join(fiber));
    }).pipe(Effect.provide(TestClock.layer()));
  const listings = () => fake.count("deployment.allByType");

  /**
   * A schedule with no run within days of the test clock's start, midnight
   * UTC on 1 January 1970, in any time zone, so no row a run leaves there
   * could be a scheduled run's.
   */
  const QUIET = "0 3 15 6 *";

  test.provider("reads the run rows once after Dokploy answers, and takes no later run", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      let after = 0;
      once("volumeBackups.runManually", (_body, _url, real) => {
        fake.blocked.add("dest1@dokploy");
        const answer = real();
        // The run's error row is removed before it is read, and a scheduled
        // run's row would show on a later read.
        fake.runs.set("vb1", []);
        after = listings();
        fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
          if (listings() === after + 2)
            fake.runs.set("vb1", [{ deploymentId: "cron-next", status: "done" }] as never);
          return list();
        };
        return answer;
      });
      const error = yield* advance(Effect.flip(act(runVolumeBackup(backup))));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunUnconfirmed",
        volumeBackupId: "vb1",
      });
      expect(listings()).toBe(after + 1);
      expect(runs()).toBe(1);
    }),
  );

  // An answer other than false comes after the run made its row, so one
  // new row is the run's even while a tick runs every minute.
  for (const [title, blocked, ended] of [
    ["uploaded", false, { success: { deploymentId: "run-vb1-1" } }],
    [
      "failed",
      true,
      { failure: { _tag: "Dokploy.VolumeBackupRunFailed", deploymentId: "run-vb1-1" } },
    ],
  ] as const) {
    test.provider(
      `reports an answered run that ${title} on a schedule that runs every minute`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* stack.deploy(declare({ schedule: "* * * * *" }));
          if (blocked) fake.blocked.add("dest1@dokploy");
          expect(yield* advance(Effect.result(act(runVolumeBackup(backup))))).toMatchObject(ended);
          expect(runs()).toBe(1);
        }),
    );
  }

  test.provider("reads the run rows after an answer with one request, never retried", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ schedule: QUIET }));
      let reads = 0;
      once("volumeBackups.runManually", (_body, _url, real) => {
        fake.blocked.add("dest1@dokploy");
        const answer = real();
        fake.runs.set("vb1", []);
        fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
          if (++reads === 1) return lost;
          // A read sent again would see another run's row.
          fake.runs.set("vb1", [{ deploymentId: "later", status: "done" }] as never);
          return list();
        };
        return answer;
      });
      expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunUnconfirmed",
      });
      expect(reads).toBe(1);
    }),
  );

  test.provider(
    "takes the one row that shows after an answer, though the run's own row was removed",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare({ schedule: "* * * * *" }));
        once("volumeBackups.runManually", (_body, _url, real) => {
          fake.blocked.add("dest1@dokploy");
          const answer = real();
          // The manual run's error row is removed from the dashboard, and
          // another run's row shows in its place: a scheduled run's, or a
          // manual run's from the dashboard. Dokploy gives no run id, so
          // this is a documented limit.
          fake.runs.set("vb1", [{ deploymentId: "another", status: "done" }] as never);
          return answer;
        });
        expect(yield* advance(act(runVolumeBackup(backup)))).toMatchObject({
          deploymentId: "another",
        });
      }),
  );

  test.provider("reports an answered run whose one new row is final as it ended", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      once("volumeBackups.runManually", (_body, _url, real) => {
        const answer = real();
        fake.runs.get("vb1")![0]!.status = "running";
        return answer;
      });
      // A row still running after the answer is not taken as the run's.
      expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunUnconfirmed",
      });
      expect(runs()).toBe(1);
    }),
  );

  for (const when of ["before", "after"] as const) {
    test.provider(
      `never takes a row a tick could have made ${when} a run that failed to send`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* stack.deploy(declare({ schedule: "* * * * *" }));
          const base = listings();
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            const answer = list();
            if (listings() === base + (when === "before" ? 1 : 2)) {
              fake.runs.set("vb1", [{ deploymentId: "cron-error", status: "error" }] as never);
            }
            return answer;
          };
          once("volumeBackups.runManually", () => lost);
          const error = yield* advance(Effect.flip(act(runVolumeBackup(backup))));
          expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupRunUnconfirmed" });
          expect(runs()).toBe(1);
        }),
    );
  }

  test.provider("reports the one row a disabled job's run left after a send that failed", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ schedule: "* * * * *", enabled: false }));
      fake.blocked.add("dest1@dokploy");
      once("volumeBackups.runManually", (_body, _url, real) => {
        real();
        return lost;
      });
      expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunFailed",
        deploymentId: "run-vb1-1",
      });
    }),
  );

  for (const [title, next] of [
    ["is replaced by another", [{ deploymentId: "other", status: "error" }]],
    [
      "has another beside it",
      [
        { deploymentId: "run-vb1-1", status: "error" },
        { deploymentId: "other", status: "error" },
      ],
    ],
  ] as const) {
    test.provider(`never reports the run once the row it follows ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare({ enabled: false }));
        let sent = -1;
        once("volumeBackups.runManually", (_body, _url, real) => {
          real();
          fake.runs.get("vb1")![0]!.status = "running";
          sent = listings();
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            if (listings() === sent + 2) fake.runs.set("vb1", structuredClone(next) as never);
            return list();
          };
          return lost;
        });
        expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
          _tag: "Dokploy.VolumeBackupRunUnconfirmed",
        });
        expect(runs()).toBe(1);
      }),
    );
  }

  test.provider(
    "never counts a run row from before the run, and stops within ten minutes",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare());
        fake.runs.set("vb1", [{ deploymentId: "already-there", status: "running" }] as never);
        const base = listings();
        once("volumeBackups.runManually", () => {
          fake.runs.get("vb1")![0]!.status = "error";
          return lost;
        });
        const error = yield* advance(Effect.flip(act(runVolumeBackup(backup))));
        expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupRunUnconfirmed" });
        expect(listings() - base).toBeGreaterThan(100);
        expect(listings() - base).toBeLessThanOrEqual(202);
        expect(runs()).toBe(1);
      }),
  );

  test.provider("sends no run once its checks took ten minutes", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      once("volumeBackups.one", (_body, _url, real) => ({ ...real(), delay: "11 minutes" }));
      expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
        _tag: "Dokploy.RequestFailed",
        operation: "runVolumeBackup",
        reason: "Timeout",
      });
      expect(runs()).toBe(0);
    }),
  );

  test.provider("reports a run whose request outlasts ten minutes as unconfirmed", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      once("volumeBackups.runManually", (_body, _url, real) => ({
        ...real(),
        delay: "11 minutes",
      }));
      expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunUnconfirmed",
      });
      expect(runs()).toBe(1);
    }),
  );

  test.provider("runs a volume backup once and reports the run it left", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ schedule: QUIET }));
      const run = yield* advance(act(runVolumeBackup(backup)));
      expect(run).toMatchObject({ deploymentId: "run-vb1-1" });
      expect(fake.uploads).toEqual([
        {
          volumeBackupId: "vb1",
          volumeName: `${APP}_data`,
          serverId: null,
          destinationId: "dest1",
        },
      ]);
      expect(runs()).toBe(1);
    }),
  );

  test.provider("runs it on the Compose's server, after reading the mount there", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare({ enabled: false }));
      fake.asked.length = 0;
      yield* act(runVolumeBackup(backup));
      expect(fake.uploads).toMatchObject([{ volumeBackupId: "vb1", serverId: "srv1" }]);
      const docker = fake.asked.filter((read) => read.procedure.startsWith("docker."));
      expect(docker.length).toBeGreaterThan(0);
      expect(docker.every((read) => read.serverId === "srv1")).toBe(true);
    }),
  );

  test.provider(
    "fails when the Compose's server cannot reach the destination, though the Dokploy server can",
    (stack) =>
      Effect.gen(function* () {
        remote();
        const backup = yield* stack.deploy(declare({ schedule: QUIET }));
        fake.blocked.add("dest1@srv1");
        const error = yield* advance(Effect.flip(act(runVolumeBackup(backup))));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupRunFailed",
          volumeBackupId: "vb1",
          deploymentId: "run-vb1-1",
        });
        expect(String(error.message)).not.toContain(CANARY);
        // An error row does not show that nothing was uploaded.
        expect(String(error.message)).toContain("a tar of this run may be in the folder");
        expect(String(error.message)).toContain("Check the folder before running it again");
        expect(fake.uploads).toEqual([]);
        expect(runs()).toBe(1);
      }),
  );

  test.provider("fails when Dokploy answers that it made no run", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      once("volumeBackups.runManually", () => ({ status: 200, body: false }));
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunFailed",
        deploymentId: undefined,
      });
    }),
  );

  for (const [title, change, row, failure] of [
    [
      "with the error row of a run whose log file could not be made",
      { enabled: false },
      "error",
      { _tag: "Dokploy.VolumeBackupRunFailed", deploymentId: "setup-error" },
    ],
    [
      "with an error row a tick could have left",
      { schedule: "* * * * *" },
      "error",
      { _tag: "Dokploy.VolumeBackupRunUnconfirmed" },
    ],
    ["with a done row", { enabled: false }, "done", { _tag: "Dokploy.VolumeBackupRunUnconfirmed" }],
  ] as const) {
    test.provider(`reads an answer of false ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare(change));
        once("volumeBackups.runManually", () => {
          // Dokploy inserts an error row when the log setup fails, and
          // answers false (`services/deployment.ts:598-618`).
          fake.runs.set("vb1", [{ deploymentId: "setup-error", status: row }] as never);
          return { status: 200, body: false };
        });
        expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject(failure);
        expect(runs()).toBe(1);
      }),
    );
  }

  test.provider("never reports a run whose answer was lost, and sends it once", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      once("volumeBackups.runManually", appliedThenLost);
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupRunUnconfirmed" });
      expect(runs()).toBe(1);
    }),
  );

  test.provider("never reports a run whose run rows show two new runs", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      // The cron runs it too while the manual run goes.
      once("volumeBackups.runManually", (_body, _url, real) => {
        real();
        return real();
      });
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupRunUnconfirmed" });
    }),
  );

  test.provider("sends nothing once the server's node changed", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare());
      swapNode();
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(runs()).toBe(0);
    }),
  );

  test.provider("reads the server's node again right before the run", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare());
      // The node changes once the mount and the folder were checked.
      once("deployment.allByType", (_body, _url, real) => {
        swapNode();
        return real();
      });
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(runs()).toBe(0);
    }),
  );

  test.provider("sends nothing when the server dropped while its containers were read", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare());
      once("docker.getContainersByAppNameMatch", (_body, _url, real) => {
        fake.servers.get("srv1")!.up = false;
        return real();
      });
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupMountUnverifiable" });
      expect(runs()).toBe(0);
    }),
  );

  test.provider("never takes a container of the Dokploy server as the mount", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare());
      const [box] = remoteBoxes();
      fake.containers.set("c-panel", {
        ...structuredClone(box!),
        id: "c-panel".padEnd(64, "0"),
        serverId: null,
      });
      for (const item of remoteBoxes()) fake.containers.delete(item.id);
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({ _tag: "Dokploy.VolumeBackupNotMounted" });
      expect(runs()).toBe(0);
    }),
  );

  test.provider("sends nothing once the Compose moved to another server", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare());
      fake.addServer("srv2");
      fake.rows.get("cmp1")!.serverId = "srv2";
      const error = yield* Effect.flip(act(runVolumeBackup(backup)));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupServerChanged",
        recorded: "srv1",
        live: "srv2",
      });
      expect(runs()).toBe(0);
    }),
  );

  test.provider(
    "sends nothing once the Compose moves while the node is read a last time",
    (stack) =>
      Effect.gen(function* () {
        remote();
        const backup = yield* stack.deploy(declare());
        fake.addServer("srv2");
        // Once the run rows were read, the next node read sees the transfer happen.
        once("deployment.allByType", (_body, _url, real) => {
          once("cluster.getNodes", (_body2, _url2, readNode) => {
            fake.rows.get("cmp1")!.serverId = "srv2";
            return readNode();
          });
          return real();
        });
        expect(yield* Effect.flip(act(runVolumeBackup(backup)))).toMatchObject({
          _tag: "Dokploy.VolumeBackupServerChanged",
          volumeBackupId: "vb1",
          recorded: "srv1",
          live: "srv2",
        });
        expect(runs()).toBe(0);
        expect(fake.uploads).toEqual([]);
      }),
  );

  test.provider(
    "sends nothing once the row changed while the checks before the run read",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare());
        fake.addDestination("dest2");
        const row = fake.volumeBackups.get("vb1")!;
        for (const [change, failure] of [
          [
            { destinationId: "dest2" },
            { _tag: "Dokploy.VolumeBackupDrifted", fields: ["destinationId"] },
          ],
          [
            { prefix: "elsewhere" },
            { _tag: "Dokploy.VolumeBackupOwnershipChanged", reason: "prefix" },
          ],
          [{ name: "theirs" }, { _tag: "Dokploy.VolumeBackupOwnershipChanged", reason: "marker" }],
          [
            { keepLatestCount: 1 },
            { _tag: "Dokploy.VolumeBackupDrifted", fields: ["keepLatestCount"] },
          ],
          [{ turnOff: true }, { _tag: "Dokploy.VolumeBackupDrifted", fields: ["turnOff"] }],
          [{ enabled: false }, { _tag: "Dokploy.VolumeBackupDrifted", fields: ["enabled"] }],
        ] as const) {
          const saved = { ...row };
          // The dashboard changes the row while the run rows are read.
          once("deployment.allByType", (_body, _url, real) => {
            Object.assign(row, change);
            return real();
          });
          expect(yield* Effect.flip(act(runVolumeBackup(backup)))).toMatchObject(failure);
          Object.assign(row, saved);
        }
        expect(runs()).toBe(0);
        expect(fake.uploads).toEqual([]);
      }),
  );

  test.provider("sends no run to an untested release", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare({ enabled: false }));
      fake.volumeBackupState.version = "v0.99.0";
      // A Target of its own, which reads the version again.
      const run = (volumeBackup: VolumeBackupAttributes) =>
        act(
          runVolumeBackup(volumeBackup).pipe(
            Effect.provide(Layer.fresh(Target.layer).pipe(Layer.provide(fake.layer))),
          ),
        );
      expect(yield* Effect.flip(run(backup))).toMatchObject({
        _tag: "Dokploy.UntestedDokployVersion",
        version: "v0.99.0",
      });
      expect(runs()).toBe(0);
      // The override lets it run.
      const ran = yield* run(backup).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_ALLOW_UNTESTED_VERSION: "1" } }),
        ),
      );
      expect(ran).toMatchObject({ deploymentId: "run-vb1-1" });
      expect(runs()).toBe(1);
    }),
  );

  // The test clock starts at midnight UTC, which is 09:00 in Tokyo.
  for (const [title, schedule, change] of [
    ["at 09:00 on a panel set to Tokyo", "0 9 * * *", undefined],
    ["on a schedule changed once the run rows were first read", QUIET, "* * * * *"],
    ["two minutes before the first read, inserting its row late", "58 23 * * *", undefined],
  ] as const) {
    test.provider(
      `never takes the row a tick ${title} left as a run that failed to send`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* stack.deploy(declare({ schedule }));
          once("deployment.allByType", (_body, _url, real) => {
            const answer = real();
            if (change !== undefined) fake.volumeBackups.get("vb1")!.cronExpression = change;
            return answer;
          });
          once("volumeBackups.runManually", () => {
            // The request never reached Dokploy, and the scheduled run left
            // this row.
            fake.runs.set("vb1", [{ deploymentId: "scheduled", status: "error" }] as never);
            return lost;
          });
          expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
            _tag: "Dokploy.VolumeBackupRunUnconfirmed",
          });
          expect(runs()).toBe(1);
        }),
    );
  }

  // No offset has a tick from 23:53 to 00:02, but one has a tick at 00:03,
  // before the answer to the read that shows the row arrives.
  for (const [title, answer] of [
    ["an answer of false", { status: 200, body: false }],
    ["a send that failed", lost],
  ] as const) {
    test.provider(`never takes a row whose read answered after a tick, after ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare({ schedule: "3 0 * * *" }));
        once("volumeBackups.runManually", () => {
          fake.runs.set("vb1", [{ deploymentId: "scheduled", status: "error" }] as never);
          once("deployment.allByType", (_body, _url, real) => ({
            ...real(),
            delay: "4 minutes",
          }));
          return answer;
        });
        expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
          _tag: "Dokploy.VolumeBackupRunUnconfirmed",
        });
        expect(runs()).toBe(1);
      }),
    );
  }

  // The test clock starts at midnight UTC. A tick at 00:01 or 23:54 in
  // some offset is just outside the window by this machine's clock.
  for (const [title, schedule, start] of [
    ["at 00:01 on a panel whose clock is ahead", "1 0 * * *", 57_000],
    ["at 23:54 on a panel whose clock is behind", "54 23 * * *", 0],
  ] as const) {
    test.provider(
      `never takes the row a tick ${title} left as a run that failed to send`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const backup = yield* stack.deploy(declare({ schedule }));
          once("volumeBackups.runManually", () => {
            fake.runs.set("vb1", [{ deploymentId: "scheduled", status: "error" }] as never);
            return lost;
          });
          const run = Effect.gen(function* () {
            yield* TestClock.setTime(start);
            return yield* act(runVolumeBackup(backup));
          });
          expect(yield* advance(Effect.flip(run))).toMatchObject({
            _tag: "Dokploy.VolumeBackupRunUnconfirmed",
          });
          expect(runs()).toBe(1);
        }),
    );
  }

  // A tick of the old schedule that started before the change can insert
  // its row after it: Dokploy cancels later ticks, not one already running
  // (`utils/volume-backups/utils.ts:69-79`). A documented limit: wait five
  // minutes after such a change before a run whose result is relied on.
  for (const change of ["disabled", "rescheduled"] as const) {
    test.provider(
      `takes the row a tick of the old schedule left once the job was ${change}, after a send that failed`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          let backup = yield* stack.deploy(declare({ schedule: "* * * * *" }));
          if (change === "disabled") {
            backup = yield* stack.deploy(declare({ schedule: "* * * * *", enabled: false }));
          } else {
            // The schedule is edited in the dashboard while the run rows are
            // first read, before the row is read a last time.
            once("deployment.allByType", (_body, _url, real) => {
              fake.volumeBackups.get("vb1")!.cronExpression = QUIET;
              return real();
            });
          }
          once("volumeBackups.runManually", () => {
            fake.runs.set("vb1", [{ deploymentId: "old-tick", status: "error" }] as never);
            return lost;
          });
          expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
            _tag: "Dokploy.VolumeBackupRunFailed",
            deploymentId: "old-tick",
          });
        }),
    );
  }

  test.provider(
    "takes the row another manual run of a disabled job left after a send that failed",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const backup = yield* stack.deploy(declare({ enabled: false }));
        once("volumeBackups.runManually", () => {
          // The request never reached Dokploy; someone ran the job from the
          // dashboard meanwhile. Dokploy gives no run id, so this is an
          // accepted limit.
          fake.runs.set("vb1", [{ deploymentId: "theirs", status: "error" }] as never);
          return lost;
        });
        expect(yield* advance(Effect.flip(act(runVolumeBackup(backup))))).toMatchObject({
          _tag: "Dokploy.VolumeBackupRunFailed",
          deploymentId: "theirs",
        });
      }),
  );

  test.provider("reads the run row until it is final after a send that failed", (stack) =>
    Effect.gen(function* () {
      remote();
      const backup = yield* stack.deploy(declare({ schedule: QUIET }));
      fake.blocked.add("dest1@srv1");
      // The request times out while rclone retries; the row ends in error later.
      once("volumeBackups.runManually", (_body, _url, real) => {
        real();
        fake.runs.get("vb1")![0]!.status = "running";
        let reads = 0;
        fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
          if (++reads === 2) fake.runs.get("vb1")![0]!.status = "error";
          return list();
        };
        return lost;
      });
      const error = yield* advance(Effect.flip(act(runVolumeBackup(backup))));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupRunFailed",
        volumeBackupId: "vb1",
        deploymentId: "run-vb1-1",
      });
      expect(runs()).toBe(1);
    }),
  );

  test.provider("sends nothing for a row that is no longer this resource's", (stack) =>
    Effect.gen(function* () {
      reset();
      const backup = yield* stack.deploy(declare());
      fake.volumeBackups.get("vb1")!.name = "theirs";
      expect(yield* Effect.flip(act(runVolumeBackup(backup)))).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "marker",
      });
      fake.volumeBackups.get("vb1")!.name = backup.markerValue!;
      fake.volumeBackups.get("vb1")!.keepLatestCount = 2;
      expect(yield* Effect.flip(act(runVolumeBackup(backup)))).toMatchObject({
        _tag: "Dokploy.VolumeBackupDrifted",
        fields: ["keepLatestCount"],
      });
      expect(runs()).toBe(0);
    }),
  );
});

describe("VolumeBackup prefix", () => {
  const PREFIX = "production/my-app";

  it("types the prefix as an optional string", () => {
    const declared: VolumeBackupProps = { ...props(), prefix: PREFIX };
    // @ts-expect-error A prefix is a string.
    const numbered: VolumeBackupProps = { ...props(), prefix: 1 };
    const attributes: Pick<VolumeBackupAttributes, "prefix"> = { prefix: PREFIX };
    expect([declared.prefix, numbered.prefix, attributes.prefix]).toEqual([PREFIX, 1, PREFIX]);
  });
  const act = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(layer()));
  /** `effect` on a test clock that moves three seconds at a time. */
  const advance = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.exit(effect));
      for (let step = 0; fiber.pollUnsafe() === undefined && step < 280; step++) {
        yield* TestClock.adjust("3 seconds");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      expect(fiber.pollUnsafe()).toBeDefined();
      return yield* Effect.flatten(Fiber.join(fiber));
    }).pipe(Effect.provide(TestClock.layer()));
  /** A schedule with no run near the test clock's start in any time zone. */
  const QUIET = "0 3 15 6 *";

  for (let patch = 4; patch <= 12; patch++) {
    const version = `v0.31.${patch}`;
    test.provider(`writes a declared prefix where ${version} puts it`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.volumeBackupState.version = version;
        const backup = yield* stack.deploy(declare({ prefix: PREFIX, schedule: QUIET }));
        expect(backup.prefix).toBe(PREFIX);
        expect(fake.bodies("volumeBackups.create")[0]).toMatchObject({ prefix: PREFIX });
        expect(fake.bodies("volumeBackups.update")[0]).toMatchObject({ prefix: PREFIX });
        yield* advance(act(runVolumeBackup(backup)));
        const folder = patch < 8 ? `${APP}_box/${PREFIX}/` : `${PREFIX}/${APP}_box/`;
        expect(fake.files).toEqual([`${folder}${APP}_data-1.tar`]);
        // The same props write nothing.
        yield* stack.deploy(declare({ prefix: PREFIX, schedule: QUIET }));
        expect(fake.writes().filter((write) => write !== "volumeBackups.runManually")).toEqual([
          "volumeBackups.create",
          "volumeBackups.update",
        ]);
        yield* stack.destroy();
        expect(fake.files).toHaveLength(1);
      }),
    );
  }

  test.provider("changes the prefix in place, and leaves earlier tars where they are", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare({ schedule: QUIET }));
      yield* advance(act(runVolumeBackup(first)));
      const moved = yield* stack.deploy(declare({ prefix: PREFIX, schedule: QUIET }));
      expect(moved).toMatchObject({
        volumeBackupId: "vb1",
        prefix: PREFIX,
        markerValue: markerOf(stack),
      });
      expect(fake.bodies("volumeBackups.update").at(-1)).toMatchObject({
        prefix: PREFIX,
        keepLatestCount: null,
        turnOff: false,
      });
      expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
      yield* advance(act(runVolumeBackup(moved)));
      expect(fake.files).toEqual([
        `${APP}_box/${first.prefix}/${APP}_data-1.tar`,
        `${APP}_box/${PREFIX}/${APP}_data-2.tar`,
      ]);
      // An action with the attributes from before the change refuses.
      expect(yield* Effect.flip(advance(act(runVolumeBackup(first))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });

      // Without the prop, the volume backup keeps the prefix it has.
      const kept = yield* stack.deploy(declare({ schedule: QUIET }));
      expect(kept.prefix).toBe(PREFIX);
      expect(fake.volumeBackups.get("vb1")!.prefix).toBe(PREFIX);
      yield* stack.destroy();
      expect(fake.files).toHaveLength(2);
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("keeps a declared prefix for the volume backup that replaces it", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare({ prefix: PREFIX }));
      // Both generations write to `<app>_box/production/my-app/`, as Dokploy
      // names tars by volume and keeps every one.
      const moved = yield* stack.deploy(declare({ prefix: PREFIX, volume: "long" }));
      expect(moved).toMatchObject({ volumeBackupId: "vb2", volume: "long", prefix: PREFIX });
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
      expect([...fake.jobs]).toEqual(["vb2"]);
    }),
  );

  test.provider(
    "refuses a move into the folder of an older generation that deletes files",
    (stack) =>
      Effect.gen(function* () {
        reset();
        yield* stack.deploy(declare({ prefix: PREFIX }));
        fake.volumeBackups.get("vb1")!.keepLatestCount = 2;
        const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX, volume: "long" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["vb1"],
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
      }),
  );

  for (const [title, theirs, version] of [
    ["the same folder", { prefix: PREFIX }, "v0.31.4"],
    ["the same folder from v0.31.8", { prefix: PREFIX }, "v0.31.8"],
    ["a folder around it on v0.31.7", { prefix: "production" }, "v0.31.7"],
    ["the dashboard default on v0.31.4", { prefix: "/" }, "v0.31.4"],
  ] as const) {
    test.provider(`refuses a prefix change into ${title}, and writes nothing`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.volumeBackupState.version = version;
        const first = yield* stack.deploy(declare());
        fake.addVolumeBackup("theirs", "cmp1", theirs);
        const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["theirs"],
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        expect(fake.volumeBackups.get("vb1")!.prefix).toBe(first.prefix);
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
      }),
    );
  }

  test.provider("refuses a prefix that runs through another service's folder on v0.31.8", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.volumeBackupState.version = "v0.31.8";
      fake.addVolumeBackup("theirs", "cmp1", { prefix: "production", serviceName: "web" });
      // Theirs writes to `production/<app>_web/`; this prefix puts the
      // volume backup's folder inside it.
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: `production/${APP}_web` })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["theirs"],
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a prefix change into a folder a path in a bucket field reaches", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.volumeBackupState.version = "v0.31.12";
      yield* stack.deploy(declare());
      fake.addDestination("alias", { bucket: `alchemy-test-bucket/${PREFIX}` });
      fake.addVolumeBackup("theirs", "cmp1", { prefix: "/", destinationId: "alias" });
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["theirs"],
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
    }),
  );

  for (const prefix of ["/production", "production/", "Production", "a//b", "a/./b", "", "a\\b"]) {
    test.provider(
      `refuses the prefix ${JSON.stringify(prefix)} on a change, and writes nothing`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          yield* stack.deploy(declare());
          const error = yield* Effect.flip(stack.deploy(declare({ prefix })));
          expect(error).toMatchObject({
            _tag: "Dokploy.VolumeBackupInvalidProps",
            field: "prefix",
          });
          expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        }),
    );
  }

  test.provider(
    "records the new prefix before the write, and claims the row after a lost answer",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare());
        once("volumeBackups.update", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        expect((yield* recorded(stack))!.attr).toMatchObject({
          prefix: first.prefix,
          unconfirmedPrefixes: [PREFIX],
        });
        expect(fake.volumeBackups.get("vb1")!.prefix).toBe(PREFIX);
        const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
        expect(backup).toMatchObject({ volumeBackupId: "vb1", prefix: PREFIX });
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
        expect([...fake.volumeBackups.keys()]).toEqual(["vb1"]);
      }),
  );

  test.provider("finishes a prefix change whose write was lost before Dokploy saw it", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare());
      once("volumeBackups.update", () => lost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(fake.volumeBackups.get("vb1")!.prefix).toBe(first.prefix);
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup.prefix).toBe(PREFIX);
    }),
  );

  test.provider(
    "goes back to the recorded prefix after a lost change once the prop is gone",
    (stack) =>
      Effect.gen(function* () {
        reset();
        const first = yield* stack.deploy(declare());
        once("volumeBackups.update", appliedThenLost);
        yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
        const backup = yield* stack.deploy(declare());
        expect(backup.prefix).toBe(first.prefix);
        expect(fake.volumeBackups.get("vb1")!.prefix).toBe(first.prefix);
      }),
  );

  test.provider("destroys a volume backup whose prefix change answer was lost", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("volumeBackups.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
      expect(fake.jobs.size).toBe(0);
    }),
  );

  test.provider("runs nothing while a prefix change is not confirmed", (stack) =>
    Effect.gen(function* () {
      reset();
      const first = yield* stack.deploy(declare({ schedule: QUIET }));
      once("volumeBackups.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX, schedule: QUIET })));
      expect(yield* Effect.flip(advance(act(runVolumeBackup(first))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.count("volumeBackups.runManually")).toBe(0);
    }),
  );

  test.provider("writes nothing once a lost change's row moved to a third folder", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      once("volumeBackups.update", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      fake.volumeBackups.get("vb1")!.prefix = "elsewhere";
      const writes = fake.writes().length;
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.writes()).toHaveLength(writes);
      const destroyed = yield* destroyFailure(stack);
      expect(destroyed).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.volumeBackups.has("vb1")).toBe(true);
    }),
  );

  test.provider("writes nothing to a row the dashboard moved to the declared prefix", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* stack.deploy(declare());
      fake.volumeBackups.get("vb1")!.prefix = PREFIX;
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
    }),
  );

  /**
   * Make vb1 after a first create whose answer was lost, and return the
   * thunk that lands that create late, as vb2.
   */
  const delayedCreate = (stack: ScratchStack) =>
    Effect.gen(function* () {
      let late: (() => unknown) | undefined;
      once("volumeBackups.create", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare()));
      const first = yield* stack.deploy(declare());
      expect(first.volumeBackupId).toBe("vb1");
      return { first, land: () => late!() };
    });

  for (const [title, finish] of [
    ["on the next deploy", "deploy"],
    ["on destroy", "destroy"],
  ] as const) {
    test.provider(
      `deletes a late create in the folder it was sent to after a prefix change, ${title}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const { first, land } = yield* delayedCreate(stack);
          yield* stack.deploy(declare({ prefix: PREFIX }));
          yield* stack.deploy(declare({ prefix: "staging" }));
          expect((yield* recorded(stack))!.attr).toMatchObject({
            prefix: "staging",
            createPrefix: first.prefix,
          });
          land();
          expect(fake.volumeBackups.get("vb2")).toMatchObject({
            name: `alchemy-create-attempt/v1/${first.attempt}`,
            prefix: first.prefix,
            enabled: false,
          });
          if (finish === "deploy") {
            yield* stack.deploy(declare({ prefix: "staging" }));
            expect([...fake.volumeBackups.keys()]).toEqual(["vb1"]);
            expect(fake.volumeBackups.get("vb1")).toMatchObject({ prefix: "staging" });
            expect([...fake.jobs]).toEqual(["vb1"]);
          } else {
            yield* stack.destroy();
            expect(fake.volumeBackups.size).toBe(0);
          }
        }),
    );
  }

  test.provider("leaves a token row in a folder the create was not sent to", (stack) =>
    Effect.gen(function* () {
      reset();
      const { land } = yield* delayedCreate(stack);
      yield* stack.deploy(declare({ prefix: PREFIX }));
      land();
      fake.volumeBackups.get("vb2")!.prefix = PREFIX;
      yield* Effect.ignore(stack.deploy(declare({ prefix: PREFIX })));
      yield* stack.destroy();
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
    }),
  );

  /** Change `Uploads` to `PREFIX` with an update whose answer is lost before Dokploy sees it, and return the thunk that lands it. */
  const delayedChange = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(declare());
      let late: (() => unknown) | undefined;
      once("volumeBackups.update", (_body, _url, real) => {
        late = real;
        return lost;
      });
      yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX })));
      expect(fake.volumeBackups.get("vb1")!.prefix).toBe(first.prefix);
      return { first, land: () => late!() };
    });

  for (const [title, next] of [
    ["the prop is removed", undefined],
    ["a third prefix is declared", "staging"],
  ] as const) {
    test.provider(`claims its own change that lands after ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        const { first, land } = yield* delayedChange(stack);
        const settled = yield* stack.deploy(declare({ prefix: next }));
        const expected = next ?? first.prefix;
        expect(settled.prefix).toBe(expected);
        expect((yield* recorded(stack))!.attr.unconfirmedPrefixes).toEqual([PREFIX]);
        land();
        expect(fake.volumeBackups.get("vb1")!.prefix).toBe(PREFIX);
        const again = yield* stack.deploy(declare({ prefix: next }));
        expect(again).toMatchObject({ volumeBackupId: "vb1", prefix: expected });
        expect(fake.volumeBackups.get("vb1")!.prefix).toBe(expected);
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("unconfirmedPrefixes");
        // Once seen landing, the change's prefix is no longer this volume backup's.
        fake.volumeBackups.get("vb1")!.prefix = PREFIX;
        expect(yield* Effect.flip(stack.deploy(declare({ prefix: next })))).toMatchObject({
          _tag: "Dokploy.VolumeBackupOwnershipChanged",
          reason: "prefix",
        });
      }),
    );
  }

  test.provider("runs nothing on a row its own late change moved", (stack) =>
    Effect.gen(function* () {
      reset();
      const { land } = yield* delayedChange(stack);
      const settled = yield* stack.deploy(declare({ schedule: QUIET }));
      land();
      expect(yield* Effect.flip(advance(act(runVolumeBackup(settled))))).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.count("volumeBackups.runManually")).toBe(0);
      yield* stack.destroy();
      expect(fake.volumeBackups.size).toBe(0);
    }),
  );

  test.provider("refuses a third prefix while a lost change may still land", (stack) =>
    Effect.gen(function* () {
      reset();
      yield* delayedChange(stack);
      yield* stack.deploy(declare());
      fake.volumeBackups.get("vb1")!.prefix = "elsewhere";
      const writes = fake.writes().length;
      expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.writes()).toHaveLength(writes);
      expect(yield* destroyFailure(stack)).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.volumeBackups.has("vb1")).toBe(true);
    }),
  );

  for (const version of ["v0.31.4", "v0.31.12", "v0.32.0"]) {
    test.provider(
      `shares the folder with the generation it replaces for another volume on ${version}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          fake.volumeBackupState.version = version;
          yield* stack.deploy(declare({ prefix: PREFIX }));
          const moved = yield* stack.deploy(declare({ prefix: PREFIX, volume: "long" }));
          expect(moved).toMatchObject({ volumeBackupId: "vb2", prefix: PREFIX });
          expect([...fake.volumeBackups.keys()]).toEqual(["vb2"]);
        }),
    );
  }

  test.provider("refuses replacement when archive names differ only in case", (stack) =>
    Effect.gen(function* () {
      reset();
      fake.containers.clear();
      fake.addCompose("cmp1", {
        composeFile: FILE.replace("  data: {}", `  data:\n    name: ${APP}_LONG`),
      });
      yield* stack.deploy(declare({ prefix: PREFIX }));
      const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX, volume: "long" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.VolumeBackupFolderAtRisk",
        volumeBackupIds: ["vb1"],
      });
      expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
    }),
  );

  for (const [title, change] of [
    ["whose volume became the new one", { volumeName: `${APP}_long` }],
    ["whose marker changed", { name: "someone-else" }],
    ["moved to a folder inside the new one", { prefix: `${PREFIX}/sub` }],
    ["moved to another destination on the same bucket", { destinationId: "dest2" }],
    ["set to stop the service", { turnOff: true }],
  ] as const) {
    test.provider(`refuses to share the folder with an older generation ${title}`, (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addDestination("dest2");
        yield* stack.deploy(declare({ prefix: PREFIX }));
        Object.assign(fake.volumeBackups.get("vb1")!, change);
        const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX, volume: "long" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["vb1"],
        });
        expect(fake.writes()).toEqual(["volumeBackups.create", "volumeBackups.update"]);
        expect(fake.volumeBackups.has("vb1")).toBe(true);
      }),
    );
  }

  test.provider(
    "refuses to share the folder with another stack's row of the same service",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addVolumeBackup("theirs", "cmp1", {
          prefix: PREFIX,
          volumeName: `${APP}_data`,
          name: managedBy("theirs"),
        });
        const error = yield* Effect.flip(stack.deploy(declare({ prefix: PREFIX, volume: "long" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.VolumeBackupFolderAtRisk",
          volumeBackupIds: ["theirs"],
        });
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider("moves a create whose answer was lost to a prefix declared since", (stack) =>
    Effect.gen(function* () {
      reset();
      once("volumeBackups.create", createdThenUnseen);
      yield* Effect.flip(stack.deploy(declare()));
      readable();
      expect((yield* recorded(stack))!.attr.prefix).toMatch(/^[a-z0-9-]+$/);
      const backup = yield* stack.deploy(declare({ prefix: PREFIX }));
      expect(backup).toMatchObject({ volumeBackupId: "vb1", prefix: PREFIX });
      expect(fake.bodies("volumeBackups.create")).toHaveLength(1);
      expect([...fake.volumeBackups.keys()]).toEqual(["vb1"]);
    }),
  );
});

describe("VolumeBackup secrets", () => {
  test.provider(
    "keeps the Compose's env, file and token and the keys out of everything it reports",
    (stack) =>
      Effect.gen(function* () {
        reset();
        fake.addCompose("cmp1", { env: `SECRET=${CANARY}` });
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        // Refused before the create, so it replaces nothing.
        const undeclared = yield* telemetry(Effect.flip(stack.deploy(declare({ volume: "nope" }))));
        expect(undeclared._tag).toBe("Dokploy.VolumeBackupVolumeUndeclared");
        once("volumeBackups.update", () => lost);
        const lostError = yield* telemetry(Effect.flip(stack.deploy(declare())));
        const checkpoint = (yield* recorded(stack))!.attr;
        const backup = yield* telemetry(stack.deploy(declare()));
        once("volumeBackups.update", (_body, _url, real) => {
          const reply = real();
          fake.volumeBackups.get("vb1")!.cronExpression = "0 5 * * *";
          return reply;
        });
        const notApplied = yield* telemetry(
          Effect.flip(stack.deploy(declare({ schedule: "0 4 * * *" }))),
        );
        expect(notApplied._tag).toBe("Dokploy.VolumeBackupWriteNotApplied");
        fake.volumeBackups.get("vb1")!.cronExpression = "0 4 * * *";
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(State.encodeState(backup)),
          JSON.stringify(State.encodeState(checkpoint)),
          ...[lostError, undeclared, notApplied].flatMap((error) => [
            JSON.stringify(error),
            String(error.message),
          ]),
          ...logged,
          ...traced.spans.map(exported),
        ]) {
          expect(text).not.toContain(CANARY);
        }
        expect(traced.spans.map((span) => span.name)).toContain("Dokploy.volumeBackups.one");
      }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing.

const hooks = providerOf<VolumeBackup>("Dokploy.VolumeBackup");

/** Run a hook as the engine runs it, against the fake, with no state. */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("VolumeBackup hooks", () => {
  it.effect("lists only volume backups a stack created, and only for the nuke origin", () =>
    Effect.gen(function* () {
      reset();
      fake.addCompose("cmp2");
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Uploads" };
      fake.addVolumeBackup("vb1", "cmp1", { name: workloadMarker(owner, "created", "vb1") });
      fake.addVolumeBackup("vb2", "cmp1", { name: workloadMarker(owner, "created", "vb1") });
      fake.addVolumeBackup("vb3", "cmp1", { name: workloadMarker(owner, "adopted", "vb3") });
      fake.addVolumeBackup("vb4", "cmp2", { name: workloadMarker(owner, "created", "vb4") });
      fake.addVolumeBackup("vb5", "cmp2", { name: "nightly" });
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provide(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed = yield* listing.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide,
      );
      expect(listed.map((item: VolumeBackupAttributes) => item.volumeBackupId)).toEqual([
        "vb1",
        "vb4",
      ]);
      expect(listed[1]).toMatchObject({
        composeId: "cmp2",
        composeAppName: appNameOf("cmp2"),
        service: "box",
        volume: "data",
        volumeName: `${appNameOf("cmp2")}_data`,
      });
      // Nuke deletes what it listed while the row still holds that marker
      // and reads the same volume into the same folder.
      const nuke = (output: VolumeBackupAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Uploads",
            fqn: "Uploads",
            instanceId: "i",
            olds: {} as never,
            output,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provide);
      const moved = yield* Effect.flip(nuke({ ...listed[0]!, prefix: "elsewhere" }));
      expect(moved).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "prefix",
      });
      expect(fake.volumeBackups.has("vb1")).toBe(true);
      fake.volumeBackups.get("vb1")!.name = "someone-else";
      const renamed = yield* Effect.flip(nuke(listed[0]!));
      expect(renamed).toMatchObject({
        _tag: "Dokploy.VolumeBackupOwnershipChanged",
        reason: "marker",
      });
      expect(fake.volumeBackups.has("vb1")).toBe(true);
      fake.volumeBackups.get("vb1")!.name = listed[0]!.markerValue!;
      yield* nuke(listed[0]!);
      expect([...fake.volumeBackups.keys()]).toEqual(["vb2", "vb3", "vb4", "vb5"]);
      expect(fake.jobs.has("vb1")).toBe(false);
    }),
  );
});

describe("the live fixture's ledger of a volume backup", () => {
  /** The ledger the requests of the tests below are recorded in, as the live fixture records them. */
  let open: FixtureLedger | undefined;
  const procedureOf = (url: string) => new URL(url).pathname.split("/").at(-1) ?? "";
  const tracked = Layer.effect(
    HttpClient.HttpClient,
    Effect.map(HttpClient.HttpClient, (client) =>
      client.pipe(
        HttpClient.tapRequest((request) =>
          Effect.sync(() => {
            if (open !== undefined && request.body._tag === "Uint8Array") {
              recordVolumeBackupAttempt(open, procedureOf(request.url), request.body.body);
            }
          }),
        ),
        HttpClient.transformResponse((sent) =>
          Effect.tap(sent, (response) =>
            Effect.gen(function* () {
              if (open === undefined || response.status !== 200) return;
              const ledger = open;
              const json = yield* response.json;
              yield* Effect.promise(() =>
                recordVolumeBackupCreate(
                  ledger,
                  procedureOf(response.request.url),
                  Response.json(json),
                ),
              );
            }).pipe(Effect.ignore),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provideMerge(fake.layer));
  const recorded = Test.make({
    providers: Layer.effect(Providers, Provider.collection([VolumeBackup])).pipe(
      Layer.provide(VolumeBackupProvider()),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(tracked),
    ) as never,
  });

  for (const lost of [false, true]) {
    recorded.test.provider(
      `records the volume backup against its Compose before the write that enables it, ${lost ? "found by its token after a lost create answer" : "as its create answers"}`,
      (stack) =>
        Effect.gen(function* () {
          reset();
          const dir = mkdtempSync(join(tmpdir(), "volume-backup-ledger-"));
          try {
            const ledger = createLedger(dir, "fixture", {
              origin: stamp.origin,
              organizationId: "org-1",
              marker: "fixture",
            });
            open = ledger;
            ledger.add({
              composes: [
                { composeId: "cmp1", environmentId: "env-1", appName: APP, serverId: null },
              ],
            });
            if (lost) once("volumeBackups.create", appliedThenLost);
            let atEnable: unknown;
            once("volumeBackups.update", (_body, _url, real) => {
              atEnable = JSON.parse(readFileSync(ledger.path, "utf8")).composes[0];
              return real();
            });
            const backup = yield* stack.deploy(declare());
            expect(fake.jobs.has(backup.volumeBackupId)).toBe(true);
            expect(atEnable).toMatchObject({ volumeBackupIds: [backup.volumeBackupId] });
            expect(atEnable).toMatchObject({
              volumeBackupAttempts: [expect.stringMatching(TOKEN)],
            });
          } finally {
            open = undefined;
            rmSync(dir, { force: true, recursive: true });
          }
        }),
    );
  }
});
