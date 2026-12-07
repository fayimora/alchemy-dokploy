import CronParser from "cron-parser";

/**
 * Whether Dokploy's scheduler would run `cron` in `timezone`, and when
 * first. Dokploy hands the row to node-schedule 2.1.1, which reads it with
 * cron-parser 4.9.0 in the row's time zone, UTC when it has none, and
 * registers the next run. A string cron-parser rejects it reads as a date
 * for one run, or not at all; this provider takes neither.
 */
export const nextRun = (cron: string, timezone: string | undefined) => {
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
 * cannot be read counts as having one.
 */
export const runsBetween = (cron: string, from: number, to: number) => {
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
