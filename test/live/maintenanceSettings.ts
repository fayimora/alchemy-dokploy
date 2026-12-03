import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as Dokploy from "@distilled.cloud/dokploy";
import CronParser from "cron-parser";
import { Data, Effect, Schema } from "effect";
import { issuePath, query } from "../../src/api/operation.ts";
import * as SettingsApi from "../../src/api/settings.ts";
import { cronProblem } from "../../src/InstanceMaintenancePolicy.ts";

// The baseline, recovery journal and restore of the instance settings the
// InstanceMaintenancePolicy live test changes. The journal lives outside
// the checkout, so every worktree and run on this machine sees it. It
// holds the target, the process that wrote it, the values from before the
// test and the fields it may touch, and never a key or a raw settings row.

/** Where the journal of an unverified restore is kept. */
export const JOURNAL_PATH = join(
  homedir(),
  ".local",
  "state",
  "alchemy-dokploy",
  "maintenance-journal.json",
);

const FIELDS = ["buildsConcurrency", "enableDockerCleanup", "logCleanupCron"] as const;
type Field = (typeof FIELDS)[number];

/** The settings row's id and the three values the live test may change. */
export type Baseline = SettingsApi.MaintenanceSettings;

const Journal = Schema.Struct({
  origin: Schema.String,
  organizationId: Schema.String,
  /**
   * The process that wrote the journal: its id, and its start time in clock
   * ticks since boot where `/proc` gives one, so a reused id is not taken
   * for it.
   */
  owner: Schema.Struct({ pid: Schema.Int, start: Schema.NullOr(Schema.String) }),
  baseline: SettingsApi.MaintenanceSettings,
  fields: Schema.Array(Schema.Literals(FIELDS)),
});
export type Journal = typeof Journal.Type;

/** A journal from an earlier run is still there: its restore was never verified. */
export class MaintenanceJournalOutstanding extends Data.TaggedError(
  "Test.MaintenanceJournalOutstanding",
)<{
  readonly path: string;
}> {
  override get message() {
    return `${this.path} records a live test whose restore of the instance settings was not verified, so no live test runs. Once that test has stopped, run test/live/InstanceMaintenancePolicy.test.ts alone, under the live lock, to restore and verify the values it lists, or restore them by hand and delete the file.`;
  }
}

/** The process that wrote the journal still runs. Nothing was restored or deleted. */
export class MaintenanceJournalInUse extends Data.TaggedError("Test.MaintenanceJournalInUse")<{
  readonly path: string;
  readonly pid: number;
}> {
  override get message() {
    return `${this.path} belongs to a live test still running as process ${this.pid}, so nothing was restored or deleted. Live commands against one Dokploy instance must not run at the same time: let that one finish first.`;
  }
}

/**
 * The journal is not one the restore can use: a field is missing, of the
 * wrong type, or a value the setters cannot send back. Nothing was
 * restored, and the journal stays.
 */
export class MaintenanceJournalInvalid extends Data.TaggedError("Test.MaintenanceJournalInvalid")<{
  readonly path: string;
  readonly field: string;
}> {
  override get message() {
    return `${this.path} cannot be used to restore the instance settings: ${this.field} is missing, malformed, or a value the setters cannot send back. Nothing was restored, and the file stays. Restore the settings by hand, then delete the file.`;
  }
}

/** The baseline is not one the live test can restore through the setters. */
export class MaintenanceBaselineUnsupported extends Data.TaggedError(
  "Test.MaintenanceBaselineUnsupported",
)<{
  readonly reason: string;
}> {
  override get message() {
    return `The instance settings cannot be restored after the test, so nothing was written: ${this.reason}.`;
  }
}

/** The journal was written for another target. */
export class MaintenanceJournalOtherTarget extends Data.TaggedError(
  "Test.MaintenanceJournalOtherTarget",
)<{
  readonly path: string;
}> {
  override get message() {
    return `${this.path} records another Dokploy instance or organization, so nothing was restored. Restore that instance with its own credentials, then delete the file.`;
  }
}

/**
 * The restore did not bring every value back. The journal stays. Holds the
 * values before the test and the values read after the restore, which are
 * not secrets.
 */
export class MaintenanceRestoreFailed extends Data.TaggedError("Test.MaintenanceRestoreFailed")<{
  readonly before: Baseline;
  readonly after: Baseline | "unreadable";
  readonly status: SettingsApi.LogCleanupStatus | "unreadable";
  readonly failures: ReadonlyArray<string>;
}> {
  override get message() {
    return `The instance settings were not restored. Before: ${JSON.stringify(this.before)}. After: ${JSON.stringify(this.after)}, log cleanup status ${JSON.stringify(this.status)}. Failures: ${this.failures.join("; ") || "none"}. The journal stays until a restore is verified.`;
  }
}

/**
 * The field of `baseline` the setters could not send back, or `undefined`:
 * a row without an id, a build limit outside 1 to 100, or a log cleanup
 * schedule the provider would not write.
 */
export const baselineProblem = (baseline: Baseline): Field | "id" | undefined => {
  const { id, buildsConcurrency: limit, logCleanupCron: cron } = baseline;
  if (id === "") return "id";
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return "buildsConcurrency";
  if (cron !== null && cronProblem(cron) !== undefined) return "logCleanupCron";
  return undefined;
};

/** The text of the file at `path`, or `undefined` when there is none. */
const readText = (path: string) =>
  Effect.sync((): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  });

/**
 * The journal at `path`, decoded and checked, or `undefined`. Fails with
 * {@link MaintenanceJournalInvalid}, naming the first bad field, for one the
 * restore cannot use.
 */
export const readJournal = (path: string = JOURNAL_PATH) =>
  Effect.gen(function* () {
    const text = yield* readText(path);
    if (text === undefined) return undefined;
    const invalidAt = (field: string) => new MaintenanceJournalInvalid({ path, field });
    const json = yield* Effect.try({
      try: (): unknown => JSON.parse(text),
      catch: () => invalidAt("$"),
    });
    const journal = yield* Schema.decodeUnknownEffect(Journal)(json).pipe(
      Effect.mapError((error) => invalidAt(issuePath(error.issue))),
    );
    if (journal.owner.pid < 1) return yield* invalidAt("$.owner.pid");
    const problem = baselineProblem(journal.baseline);
    if (problem !== undefined) return yield* invalidAt(`$.baseline.${problem}`);
    return journal;
  });

/** Fail while a journal is outstanding, valid or not. The live sweep runs this before every file. */
export const refuseOutstandingJournal = (path: string = JOURNAL_PATH) =>
  Effect.flatMap(readText(path), (text) =>
    text === undefined ? Effect.void : Effect.fail(new MaintenanceJournalOutstanding({ path })),
  );

/** When process `pid` started, in clock ticks since boot, or `null` without `/proc`. */
const processStart = (pid: number): string | null => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The fields after the command name start at the third; the start time is the 22nd.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
};

/** Whether the process that wrote a journal may still run. */
const ownerRuns = (owner: Journal["owner"]) => {
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  const start = processStart(owner.pid);
  return owner.start === null || start === null || start === owner.start;
};

/**
 * Write the journal durably, mode 0600, with this process as its owner,
 * before the first setter. A baseline the setters could not send back is
 * refused first, and an outstanding journal is never overwritten.
 */
export const writeJournal = (journal: Omit<Journal, "owner">, path: string = JOURNAL_PATH) =>
  Effect.gen(function* () {
    const problem = baselineProblem(journal.baseline);
    if (problem !== undefined) {
      return yield* new MaintenanceBaselineUnsupported({
        reason: `the ${problem} of the settings row is not one the setters can send back`,
      });
    }
    const owner = { pid: process.pid, start: processStart(process.pid) };
    yield* Effect.sync(() => {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ ...journal, owner }, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  });

export const removeJournal = (path: string = JOURNAL_PATH) =>
  Effect.sync(() => rmSync(path, { force: true }));

/**
 * The settings row's id and three values, after checking the setters can
 * put them back: the log cleanup status agrees with the row, and no field
 * fails {@link baselineProblem}.
 */
export const readBaseline = Effect.gen(function* () {
  const row = yield* SettingsApi.readMaintenance();
  const status = yield* SettingsApi.logCleanupStatus();
  if (status.cronExpression !== row.logCleanupCron) {
    return yield* new MaintenanceBaselineUnsupported({
      reason: "the log cleanup status disagrees with the settings row",
    });
  }
  const problem = baselineProblem(row);
  if (problem !== undefined) {
    return yield* new MaintenanceBaselineUnsupported({
      reason: `the ${problem} of the settings row is not one the setters can send back`,
    });
  }
  return row;
});

const setter = (field: Field, value: Baseline[Field]) =>
  field === "buildsConcurrency"
    ? SettingsApi.updateBuildsConcurrency(value as number)
    : field === "enableDockerCleanup"
      ? SettingsApi.updateDockerCleanup(value as boolean)
      : SettingsApi.updateLogCleanup(value as string | null);

/**
 * Put back each value of `baseline` with its own setter, and read it back.
 * The build limit is sent when the row differs, and Docker cleanup only
 * then, since sending its live value schedules a second job. The log
 * cleanup schedule is always sent: Dokploy reschedules the job before it
 * writes the row, so a failed write can leave the row at the baseline and
 * another schedule running. A failure does not stop the other fields.
 * Then the row and the log cleanup status must equal the baseline exactly.
 */
export const restore = (baseline: Baseline) =>
  Effect.gen(function* () {
    const failures: Array<string> = [];
    const read = SettingsApi.readMaintenance().pipe(
      Effect.map((row): Baseline | undefined => row),
      Effect.orElseSucceed(() => undefined),
    );
    for (const field of FIELDS) {
      const live = yield* read;
      if (live === undefined) {
        failures.push(`${field}: the row could not be read`);
        continue;
      }
      if (live.id !== baseline.id) {
        failures.push(`${field}: the row has another id`);
        continue;
      }
      if (field !== "logCleanupCron" && live[field] === baseline[field]) continue;
      // A lost answer counts once the read back shows the value.
      const sent = yield* Effect.exit(setter(field, baseline[field]));
      const after = yield* read;
      if (after?.[field] !== baseline[field]) {
        failures.push(
          `${field}: ${sent._tag === "Failure" ? "the setter failed" : "the read back differs"}`,
        );
      }
    }
    const after = yield* read;
    const status = yield* SettingsApi.logCleanupStatus().pipe(
      Effect.map((value): SettingsApi.LogCleanupStatus | undefined => value),
      Effect.orElseSucceed(() => undefined),
    );
    const restored =
      after !== undefined &&
      after.id === baseline.id &&
      FIELDS.every((field) => after[field] === baseline[field]) &&
      status !== undefined &&
      status.cronExpression === baseline.logCleanupCron &&
      status.enabled === (baseline.logCleanupCron !== null);
    if (!restored || failures.length > 0) {
      return yield* new MaintenanceRestoreFailed({
        before: baseline,
        after: after ?? "unreadable",
        status: status ?? "unreadable",
        failures,
      });
    }
  });

/**
 * Finish the restore an earlier run left in the journal, for the same
 * origin and organization, and delete the journal once it is verified. A
 * journal that fails to decode or check, or whose process still runs, is
 * left as it is and nothing is written.
 */
export const recoverJournal = (
  current: { readonly origin: string; readonly organizationId: string },
  path: string = JOURNAL_PATH,
) =>
  Effect.gen(function* () {
    const journal = yield* readJournal(path);
    if (journal === undefined) return false;
    if (journal.origin !== current.origin || journal.organizationId !== current.organizationId) {
      return yield* new MaintenanceJournalOtherTarget({ path });
    }
    if (ownerRuns(journal.owner)) {
      return yield* new MaintenanceJournalInUse({ path, pid: journal.owner.pid });
    }
    yield* restore(journal.baseline);
    yield* removeJournal(path);
    return true;
  });

/**
 * Run `body` between a journal written before it and a restore of
 * `baseline` after it, however it ends. The journal is deleted only once
 * the restore is verified; a failed restore fails the run.
 */
export const withRestore = <A, E, R>(
  journal: Omit<Journal, "owner">,
  body: Effect.Effect<A, E, R>,
  path: string = JOURNAL_PATH,
) =>
  Effect.acquireUseRelease(
    writeJournal(journal, path),
    () => body,
    () => restore(journal.baseline).pipe(Effect.andThen(removeJournal(path)), Effect.orDie),
  );

/** The Dokploy host's clock and time zone (`server.getServerTime.json`). */
export const serverTime = () =>
  Dokploy.server
    .getServerTime({})
    .pipe(
      query(
        "server.getServerTime",
        Schema.Struct({ time: Schema.String, timezone: Schema.String }),
      ),
    );

/** Minutes since midnight of `time` in `timezone`. */
export const minuteOfDay = (time: Date, timezone: string) => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(time);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return value("hour") * 60 + value("minute");
};

/** Minutes between two minutes of the day, the short way round. */
const apart = (a: number, b: number) => {
  const distance = Math.abs(a - b) % 1440;
  return Math.min(distance, 1440 - distance);
};

/** How far from the Docker prune and the baseline log cleanup the test must start. */
export const MARGIN_MINUTES = 30;

/** The nightly Docker prune runs at 23:50 host time. */
const PRUNE_MINUTE = 23 * 60 + 50;

/**
 * Why the test should not write now, or `undefined`: the Docker prune or
 * the baseline's log cleanup runs within the margin. Dokploy runs the log
 * cleanup in the process time zone, which is the host's here.
 */
export const timingProblem = (time: Date, timezone: string, baseline: Baseline) => {
  const now = minuteOfDay(time, timezone);
  if (apart(now, PRUNE_MINUTE) < MARGIN_MINUTES) {
    return `the nightly Docker prune runs at 23:50 ${timezone}`;
  }
  if (baseline.logCleanupCron !== null && runsNear(baseline.logCleanupCron, time, timezone)) {
    return "the log cleanup schedule runs within the margin";
  }
  return undefined;
};

/** Whether `cron` runs within {@link MARGIN_MINUTES} of `time`, either side. */
const runsNear = (cron: string, time: Date, timezone: string) => {
  const margin = MARGIN_MINUTES * 60_000;
  const start = new Date(time.getTime() - margin);
  const run = CronParser.parseExpression(cron, { tz: timezone, currentDate: start });
  return run.next().toDate().getTime() <= time.getTime() + margin;
};

/**
 * A log cleanup schedule that runs once a day, twelve hours from `time`
 * in `timezone`, so it never fires during the test.
 */
export const quietCron = (time: Date, timezone: string) => {
  const later = (minuteOfDay(time, timezone) + 12 * 60) % 1440;
  return `${later % 60} ${Math.floor(later / 60)} * * *`;
};
