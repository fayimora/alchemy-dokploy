import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect } from "effect";
import * as SettingsApi from "../src/api/settings.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakeMaintenanceSettings, lost, SETTINGS_ID } from "./fakeMaintenanceSettings.ts";
import {
  quietCron,
  readBaseline,
  readJournal,
  recoverJournal,
  refuseOutstandingJournal,
  timingProblem,
  withRestore,
  writeJournal,
  type Journal,
} from "./live/maintenanceSettings.ts";

// The baseline, journal and restore the InstanceMaintenancePolicy live test
// wraps its writes in, against the fake settings row, with a fault after
// each step.

const fake = fakeMaintenanceSettings();
const run = <A, E>(effect: Effect.Effect<A, E, any>) =>
  Effect.provide(effect, fake.layer) as Effect.Effect<A, E>;

const journalPath = () => join(mkdtempSync(join(tmpdir(), "maintenance-journal-")), "journal.json");

const BASELINE = {
  id: SETTINGS_ID,
  buildsConcurrency: 1,
  enableDockerCleanup: true,
  logCleanupCron: "0 0 * * *",
};

const journal: Journal = {
  origin: "https://dokploy.test",
  organizationId: "org-1",
  baseline: BASELINE,
  fields: ["buildsConcurrency", "enableDockerCleanup", "logCleanupCron"],
};

const values = () => ({
  id: SETTINGS_ID,
  buildsConcurrency: fake.row.buildsConcurrency,
  enableDockerCleanup: fake.row.enableDockerCleanup,
  logCleanupCron: fake.row.logCleanupCron,
});

/** The live test's steps, each a write the restore must undo. */
const steps = [
  SettingsApi.updateBuildsConcurrency(2),
  SettingsApi.updateDockerCleanup(false),
  SettingsApi.updateLogCleanup("17 3 * * 1"),
  SettingsApi.updateLogCleanup(null),
];

describe("maintenance settings restore", () => {
  it.effect("reads a baseline it can restore, and refuses one it cannot", () =>
    Effect.gen(function* () {
      fake.reset();
      expect(yield* run(readBaseline)).toEqual(BASELINE);
      fake.row.logCleanupCron = "@daily";
      expect(yield* Effect.flip(run(readBaseline))).toMatchObject({
        _tag: "Test.MaintenanceBaselineUnsupported",
      });
      fake.reset();
      fake.once("settings.getLogCleanupStatus", () => ({
        status: 200,
        body: { enabled: true, cronExpression: "1 1 * * *" },
      }));
      expect(yield* Effect.flip(run(readBaseline))).toMatchObject({
        _tag: "Test.MaintenanceBaselineUnsupported",
      });
    }),
  );

  for (const count of [0, 1, 2, 3, 4]) {
    it.effect(`restores the baseline after a failure that follows ${count} of the steps`, () =>
      Effect.gen(function* () {
        fake.reset();
        const path = journalPath();
        const body = Effect.gen(function* () {
          for (const step of steps.slice(0, count)) yield* step;
          // The journal is on disk, mode 0600, before the first write.
          expect(yield* readJournal(path)).toEqual(journal);
          expect(statSync(path).mode & 0o777).toBe(0o600);
          return yield* Effect.fail("injected" as const);
        });
        expect(yield* Effect.flip(run(withRestore(journal, body, path)))).toBe("injected");
        expect(values()).toEqual(BASELINE);
        expect(yield* readJournal(path)).toBeUndefined();
        // Docker cleanup was sent only values that differed from the live one.
        const docker = fake.bodies("settings.updateDockerCleanup");
        expect(docker).toEqual(
          count >= 2 ? [{ enableDockerCleanup: false }, { enableDockerCleanup: true }] : [],
        );
      }),
    );
  }

  it.effect("restores after an interruption, and counts a lost answer the read back shows", () =>
    Effect.gen(function* () {
      fake.reset();
      const path = journalPath();
      const body = Effect.gen(function* () {
        yield* SettingsApi.updateLogCleanup(null);
        yield* SettingsApi.updateDockerCleanup(false);
        // The restore's own Docker cleanup write is applied and its answer lost.
        fake.once("settings.updateDockerCleanup", (_body, _url, real) => {
          real();
          return lost;
        });
        return yield* Effect.interrupt;
      });
      const exit = yield* Effect.exit(run(withRestore(journal, body, path)));
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(fake.count("settings.updateDockerCleanup")).toBe(2);
      expect(values()).toEqual(BASELINE);
      expect(yield* readJournal(path)).toBeUndefined();
    }),
  );

  it.effect("keeps the journal and reports both values when a restore fails", () =>
    Effect.gen(function* () {
      fake.reset();
      const path = journalPath();
      fake.intercepts["settings.updateBuildsConcurrency"] = () =>
        refusal("settings.updateBuildsConcurrency", 400, "Input validation failed");
      const body = Effect.gen(function* () {
        fake.row.buildsConcurrency = 2;
        yield* SettingsApi.updateDockerCleanup(false);
      });
      const exit = yield* Effect.exit(run(withRestore(journal, body, path)));
      expect(exit._tag).toBe("Failure");
      const error = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined;
      expect(error).toMatchObject({
        _tag: "Test.MaintenanceRestoreFailed",
        before: BASELINE,
        after: { ...BASELINE, buildsConcurrency: 2 },
        failures: ["buildsConcurrency: the setter failed"],
      });
      expect(String((error as Error).message)).toContain('"buildsConcurrency":2');
      // The other fields were restored anyway.
      expect(values()).toEqual({ ...BASELINE, buildsConcurrency: 2 });
      expect(yield* readJournal(path)).toEqual(journal);
      expect(yield* Effect.flip(refuseOutstandingJournal(path))).toMatchObject({
        _tag: "Test.MaintenanceJournalOutstanding",
      });
      // A later run recovers it once the setter works again.
      delete fake.intercepts["settings.updateBuildsConcurrency"];
      expect(
        yield* run(recoverJournal({ origin: journal.origin, organizationId: "org-2" }, path)).pipe(
          Effect.flip,
        ),
      ).toMatchObject({ _tag: "Test.MaintenanceJournalOtherTarget" });
      expect(yield* run(recoverJournal(journal, path))).toBe(true);
      expect(values()).toEqual(BASELINE);
      yield* refuseOutstandingJournal(path);
    }),
  );

  it.effect("never overwrites an outstanding journal", () =>
    Effect.gen(function* () {
      fake.reset();
      const path = journalPath();
      yield* writeJournal(journal, path);
      const other = { ...journal, baseline: { ...BASELINE, buildsConcurrency: 7 } };
      const exit = yield* Effect.exit(
        run(withRestore(other, SettingsApi.updateBuildsConcurrency(3), path)),
      );
      expect(exit._tag).toBe("Failure");
      expect(fake.writes()).toEqual([]);
      expect(yield* readJournal(path)).toEqual(journal);
    }),
  );

  it.effect("sends the baseline schedule again after a failed write that moved only the job", () =>
    Effect.gen(function* () {
      fake.reset();
      const path = journalPath();
      const body = Effect.gen(function* () {
        // Dokploy reschedules the job, fails to write the row and answers false.
        fake.once("settings.updateLogCleanup", (sent) => {
          fake.state.logJob = sent.cronExpression;
          return { status: 200, body: false };
        });
        return yield* SettingsApi.updateLogCleanup("17 3 * * 1");
      });
      const error = yield* Effect.flip(run(withRestore(journal, body, path)));
      expect(error).toMatchObject({ operation: "settings.updateLogCleanup" });
      expect(fake.bodies("settings.updateLogCleanup")).toEqual([
        { cronExpression: "17 3 * * 1" },
        { cronExpression: BASELINE.logCleanupCron },
      ]);
      expect(fake.state.logJob).toBe(BASELINE.logCleanupCron);
      expect(values()).toEqual(BASELINE);
      expect(yield* readJournal(path)).toBeUndefined();
    }),
  );

  it("starts only away from the Docker prune and the baseline log cleanup", () => {
    const at = (time: string) => new Date(`2026-12-03T${time}:00.000Z`);
    expect(timingProblem(at("12:00"), "UTC", BASELINE)).toBeUndefined();
    expect(timingProblem(at("23:30"), "UTC", BASELINE)).toMatch(/Docker prune/);
    expect(timingProblem(at("00:10"), "UTC", BASELINE)).toMatch(/Docker prune/);
    expect(timingProblem(at("00:25"), "UTC", BASELINE)).toMatch(/log cleanup/);
    expect(timingProblem(at("23:45"), "Europe/Berlin", BASELINE)).toBeUndefined();
    expect(timingProblem(at("22:40"), "Europe/Berlin", BASELINE)).toMatch(/Docker prune/);
    expect(quietCron(at("12:34"), "UTC")).toBe("34 0 * * *");
    expect(quietCron(at("12:34"), "Europe/Berlin")).toBe("34 1 * * *");
  });
});
