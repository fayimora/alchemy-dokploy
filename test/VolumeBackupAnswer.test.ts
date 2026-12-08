import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { VolumeBackup, VolumeBackupProvider, runVolumeBackup } from "../src/VolumeBackup.ts";
import { fakeVolumeBackup } from "./fakeVolumeBackup.ts";

// What a manual run is taken to have done from each answer to its request.

const fake = fakeVolumeBackup();
const layer = Layer.effect(Providers, Provider.collection([VolumeBackup])).pipe(
  Layer.provide(VolumeBackupProvider()),
  Layer.provideMerge(Target.layer),
  Layer.provideMerge(fake.layer),
);
const { test } = Test.make({ providers: layer as never });
const props = () => {
  fake.reset();
  fake.addDestination("dest1");
  fake.addCompose("cmp1");
  return {
    composeId: "cmp1",
    service: "box",
    volume: "data",
    destinationId: "dest1",
    schedule: "0 3 15 6 *",
    deploymentId: undefined,
  };
};
const declare = () => VolumeBackup("Uploads", props());
const advance = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const f = yield* Effect.forkChild(Effect.exit(e));
    for (let n = 0; f.pollUnsafe() === undefined && n < 280; ++n) {
      yield* TestClock.adjust("3 seconds");
      yield* Effect.promise(() => new Promise<void>((r) => setImmediate(r)));
    }
    expect(f.pollUnsafe()).toBeDefined();
    return yield* Effect.flatten(Fiber.join(f));
  }).pipe(Effect.provide(TestClock.layer()));

for (const [kind, reply, status, expected] of [
  [
    "maintenance page",
    { status: 200, body: "<html>Service temporarily unavailable</html>" },
    "done",
    { failure: { _tag: "Dokploy.VolumeBackupRunUnconfirmed" } },
  ],
  [
    "JSON error",
    { status: 200, body: { error: "Service temporarily unavailable" } },
    "error",
    { failure: { _tag: "Dokploy.VolumeBackupRunUnconfirmed" } },
  ],
] as const) {
  test.provider("never takes a scheduled row as the run after a gateway " + kind, (stack) =>
    Effect.gen(function* () {
      const p = props();
      const attrs = yield* stack.deploy(VolumeBackup("Uploads", { ...p, schedule: "* * * * *" }));
      fake.intercepts["volumeBackups.runManually"] = () => {
        // The gateway never forwarded the manual POST. A tick finished in the meantime.
        fake.runs.set("vb1", [{ deploymentId: "scheduled", status }]);
        return reply;
      };
      const result = yield* advance(
        Effect.result(runVolumeBackup(attrs).pipe(Effect.provide(layer))),
      );
      expect(result).toMatchObject(expected);
      expect(fake.uploads).toEqual([]);
    }),
  );
}

test.provider("false with a row left running after failed cleanup is unconfirmed", (stack) =>
  Effect.gen(function* () {
    const attrs = yield* stack.deploy(declare());
    fake.intercepts["volumeBackups.runManually"] = () => {
      fake.runs.set("vb1", [{ deploymentId: "manual", status: "running" }]);
      return { status: 200, body: false };
    };
    const result = yield* advance(
      Effect.result(runVolumeBackup(attrs).pipe(Effect.provide(layer))),
    );
    expect(result).toMatchObject({ failure: { _tag: "Dokploy.VolumeBackupRunUnconfirmed" } });
  }),
);
