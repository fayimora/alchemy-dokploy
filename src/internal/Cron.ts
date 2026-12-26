import { CronExpressionParser } from "cron-parser";

// Dokploy checks a cron at save, with 5 or 6 fields or an `@` alias
// (`db/validations/cron.ts`), and hands it to node-schedule. Both read it
// with cron-parser 5.11.0, the version this package pins. That parser caps
// the length of an expression and the values of a field before it expands
// them, so any string is safe to parse; the fields are counted here first,
// with a cap too.

/** The runs of `cron` after `from`, or after now, as Dokploy reads it. */
const parse = (cron: string, tz: string, from?: Date) =>
  CronExpressionParser.parse(cron, { tz, currentDate: from });

/** Whether `cron` has an `H`, whose value the parser draws anew each time; `THU` has none. */
const isHashed = (cron: string) => /H(?![Uu])/.test(cron);

/** Why the provider takes no cron: the reasons of {@link nextRun} and {@link backupRun}. */
export type CronRefusal = "parse" | "never" | "fields" | "repeated" | "hashed" | "sub-minute";

/** Why a cron is refused and what to change, as the end of a sentence about the prop. */
export const CRON_REFUSALS: Record<CronRefusal, string> = {
  parse: "is not a cron expression Dokploy's scheduler reads.",
  never: "has no next run, so Dokploy would never run it.",
  fields:
    "must have five fields, six with seconds first, or be a macro such as @daily: Dokploy refuses any other number. Write * for each leading field left out.",
  repeated:
    "names a value twice in one field, as *,5 or 0,7 for Sunday does, which Dokploy refuses. Name each value once.",
  hashed:
    "has an H, for which Dokploy draws another value each time it schedules the job. Write the value.",
  "sub-minute": "can run more than once a minute.",
};

/**
 * Whether two expressions are the same but for blanks around them. Dokploy
 * trims them at save, but keeps rows an earlier release stored as sent.
 */
export const sameCron = (a: string, b: string) => a.trim() === b.trim();

const refused = (reason: CronRefusal) => ({ ok: false as const, reason });

/** Which refusal cron-parser's error is; it tells them apart only by message. */
const refusalOf = (error: unknown): CronRefusal => {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("duplicate values")) return "repeated";
  // A day no named month has, found as it is read or as its next run is looked for.
  return /^Invalid explicit day of month definition$|loop limit exceeded/.test(message)
    ? "never"
    : "parse";
};

/**
 * Whether Dokploy takes and runs `cron` in `timezone`, UTC when it has
 * none, when it runs first, and whether it runs at most once in any
 * minute. A string cron-parser rejects, node-schedule
 * reads as a date for one run, or not at all; this provider takes neither.
 * Nor does it take an `H`, which Dokploy does: whether such an expression
 * is valid, and when it runs, can change with each draw.
 */
export const nextRun = (cron: string, timezone: string | undefined) => {
  const text = cron.trim();
  // One more than the most it may have, so a long text is not split whole.
  const fields = text.split(/\s+/, 7);
  if (!text.startsWith("@") && fields.length !== 5 && fields.length !== 6) return refused("fields");
  if (isHashed(text)) return refused("hashed");
  try {
    const expression = parse(text, timezone ?? "UTC");
    return {
      ok: true as const,
      at: expression.next().toDate(),
      oncePerMinute: expression.fields.second.values.length === 1,
    };
  } catch (error) {
    return refused(refusalOf(error));
  }
};

/**
 * Whether `cron`, read in UTC as Dokploy's scheduler reads a backup's or a
 * volume backup's (see {@link backupRun}), has a run at or after `from`
 * and at or before `to`, both in milliseconds since the epoch. One that
 * cannot be read, or whose times Dokploy drew itself (`H`), counts as
 * having one.
 */
export const runsBetween = (cron: string, from: number, to: number) => {
  if (isHashed(cron)) return true;
  try {
    return (
      parse(cron, "UTC", new Date(from - 1))
        .next()
        .getTime() <= to
    );
  } catch {
    return true;
  }
};

/**
 * Every offset from UTC a clock can be set to, in minutes: from -12:00 to
 * +14:00 in steps of a quarter hour, which holds every offset in use, those
 * on the half and three-quarter hour included.
 */
const OFFSETS = Array.from({ length: (26 * 60) / 15 + 1 }, (_, step) => -12 * 60 + step * 15);

/**
 * Whether `cron` has a run at or after `from` and at or before `to`, both
 * in milliseconds since the epoch, read in any time zone: Dokploy's
 * scheduler reads it in the Dokploy process's local time, which no API
 * shows. A run at local time `t` under an offset falls at `t` minus the
 * offset, and a time zone's change of offset moves its runs to times
 * another offset has, so every fixed offset is tried. One that cannot be
 * read counts as having one.
 */
export const runsBetweenInAnyZone = (cron: string, from: number, to: number) =>
  OFFSETS.some((minutes) => runsBetween(cron, from + minutes * 60_000, to + minutes * 60_000));

/**
 * Whether Dokploy would run a backup or a volume backup on `cron`, and when
 * first. Dokploy schedules both with node-schedule and no time zone, so the
 * expression runs in the Dokploy process's local time, which is UTC in the
 * official image; it is read in UTC here. Six fields put seconds first, and
 * an expression that can have more than one second in a minute is refused
 * (`sub-minute`): every run of a backup can prune its folder. A string that
 * is not a cron is refused, as {@link nextRun} refuses it.
 */
export const backupRun = (cron: string) => {
  const run = nextRun(cron, undefined);
  return run.ok && !run.oncePerMinute ? refused("sub-minute") : run;
};
