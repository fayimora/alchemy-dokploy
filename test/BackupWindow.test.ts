import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Backup, BackupProvider } from "../src/Backup.ts";
import { runBackup } from "../src/BackupActions.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fakeBackup, lost } from "./fakeBackup.ts";
import { refusal } from "./fakeDokploy.ts";

const fake = fakeBackup();
const layer = Layer.effect(Providers, Provider.collection([Backup])).pipe(
  Layer.provide(BackupProvider()),
  Layer.provideMerge(Target.layer),
  Layer.provideMerge(fake.layer),
);
const { test } = Test.make({ providers: layer as never });
const manual = "backup.manualBackupPostgres";
const candidate = {
  deploymentId: "scheduled",
  status: "error",
  createdAt: "1970-01-01T00:00:00.000Z",
  finishedAt: "1970-01-01T00:00:00.000Z",
};
for (const send of ["lost", "400"] as const) {
  for (const mode of ["response", "ahead", "behind", "first schedule"] as const) {
    test.provider(send + " with " + mode, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.addDestination("dest1");
        fake.addDatabase("postgres", "pg1");
        // Annual schedules at the extreme of the any-offset search. Only the
        // scheduled run's failure is new, so none may be taken as the run's.
        // Ahead: panel UTC+14, 5 s fast. At caller 00:00:57 its 14:01 tick has fired.
        // Behind: panel UTC-12, 2 min slow. Its Dec 31 11:54 tick fired at caller
        // 23:56. Setup lasts just over 4 min, inserting after the 00:00 baseline.
        const schedule = {
          response: "3 14 1 1 *",
          ahead: "1 14 1 1 *",
          behind: "54 11 31 12 *",
          "first schedule": "* * * * *",
        }[mode];
        const attrs = yield* stack.deploy(
          Backup("Nightly", { database: { postgresId: "pg1" }, destinationId: "dest1", schedule }),
        );
        if (mode === "first schedule") {
          fake.intercepts["deployment.allByType"] = (_b, _u, real) => {
            fake.backups.get("bk1")!.schedule = "0 0 15 6 *";
            return real();
          };
        }
        let read = false;
        fake.intercepts[manual] = () => {
          // No manual row. The only candidate is the scheduled failure.
          fake.intercepts["deployment.allByType"] = (_b, _u, list) => {
            read = true;
            fake.runs.set("bk1", [candidate] as never);
            return { ...list(), delay: mode === "response" ? "4 minutes" : undefined };
          };
          return send === "lost" ? lost : refusal(manual, 400, "Access denied");
        };
        const result = yield* Effect.gen(function* () {
          yield* TestClock.setTime(mode === "ahead" ? 57_000 : 0);
          const fiber = yield* Effect.forkChild(
            Effect.flip(runBackup(attrs).pipe(Effect.provide(layer))),
          );
          for (let i = 0; !read && i < 2000; i++) {
            yield* Effect.promise(() => new Promise<void>((r) => setImmediate(r)));
          }
          expect(read).toBe(true);
          yield* TestClock.adjust("4 minutes");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer()));
        expect(result).toMatchObject({ _tag: "Dokploy.BackupRunUnconfirmed" });
      }),
    );
  }
}
