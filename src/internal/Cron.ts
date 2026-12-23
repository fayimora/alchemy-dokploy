import CronParser from "cron-parser";

/**
 * The longest expression the provider parses. cron-parser 4.9.0 expands
 * each `*` in a list with no cap, so a long enough one exhausts the heap
 * (GHSA-r9w7-75q6-r884). Six fields that list every value they take are
 * shorter than this.
 */
export const MAX_CRON_LENGTH = 1000;

/**
 * Whether Dokploy's scheduler would run `cron` in `timezone`, and when
 * first. Dokploy hands the row to node-schedule 2.1.1, which reads it with
 * cron-parser 4.9.0 in the row's time zone, UTC when it has none, and
 * registers the next run. A string cron-parser rejects it reads as a date
 * for one run, or not at all; this provider takes neither.
 */
export const nextRun = (cron: string, timezone: string | undefined) => {
  if (cron.length > MAX_CRON_LENGTH) return { ok: false as const, reason: "too-long" as const };
  let expression;
  try {
    expression = CronParser.parseExpression(cron, { tz: timezone ?? "UTC" });
  } catch {
    return { ok: false as const, reason: "parse" as const };
  }
  try {
    return { ok: true as const, at: expression.next().toDate() };
  } catch {
    return { ok: false as const, reason: "never" as const };
  }
};

/**
 * Whether `cron`, read in UTC as Dokploy's scheduler reads a backup's or a
 * volume backup's (see {@link backupRun}), has a run at or after `from`
 * and at or before `to`, both in milliseconds since the epoch. One that
 * cannot be read, or is too long to, counts as having one.
 */
export const runsBetween = (cron: string, from: number, to: number) => {
  if (cron.length > MAX_CRON_LENGTH) return true;
  try {
    const expression = CronParser.parseExpression(cron, {
      tz: "UTC",
      currentDate: new Date(from - 1),
    });
    return expression.next().getTime() <= to;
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
 * an expression with more than one second in a minute is refused
 * (`sub-minute`): every run of a backup can prune its folder. A string that
 * is not a cron is refused, as {@link nextRun} refuses it.
 */
export const backupRun = (cron: string) => {
  const run = nextRun(cron, undefined);
  if (!run.ok) return run;
  return CronParser.parseExpression(cron, { tz: "UTC" }).fields.second.length === 1
    ? run
    : { ok: false as const, reason: "sub-minute" as const };
};
