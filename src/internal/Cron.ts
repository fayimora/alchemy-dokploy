import CronParser from "cron-parser";
import { CronExpressionParser } from "cron-parser-5";

/**
 * The longest expression the provider parses. cron-parser 4.9.0 expands
 * each `*` in a list with no cap, so a long enough one exhausts the heap
 * (GHSA-r9w7-75q6-r884). Six fields that list every value they take are
 * shorter than this.
 */
export const MAX_CRON_LENGTH = 1000;

// Dokploy hands a cron to node-schedule 2.1.1, which reads it with
// cron-parser 4.9.0 through v0.31.13 and 5.11.0 from v0.32.0 on. v0.32.0
// also checks it at save, with 5 or 6 fields or an `@` alias
// (`db/validations/cron.ts`). Each parser reads expressions the other
// refuses, so the provider takes only what both read, whichever release it
// reaches: a panel upgrade then never stops a schedule that was accepted.

/** The runs of `cron` after `from`, as Dokploy reads it through v0.31.13. */
const parseWith4 = (cron: string, tz: string, from?: Date) => {
  const expression = CronParser.parseExpression(cron, { tz, currentDate: from });
  return { next: () => expression.next().toDate() };
};

/** The runs of `cron` after `from`, as Dokploy reads it from v0.32.0 on. */
const parseWith5 = (cron: string, tz: string, from?: Date) => {
  const expression = CronExpressionParser.parse(cron, { tz, currentDate: from });
  return { next: () => expression.next().toDate() };
};

/** Why the provider takes no cron: the reasons of {@link nextRun} and {@link backupRun}. */
export type CronRefusal =
  | "too-long"
  | "parse"
  | "never"
  | "fields"
  | "repeated"
  | "release"
  | "sub-minute";

/** Why a cron is refused and what to change, as the end of a sentence about the prop. */
export const CRON_REFUSALS: Record<CronRefusal, string> = {
  "too-long": `must be at most ${MAX_CRON_LENGTH} characters.`,
  parse: "is not a cron expression Dokploy's scheduler reads.",
  never: "has no next run, so Dokploy would never run it.",
  fields:
    "must have five fields, six with seconds first, or be a macro such as @daily: Dokploy v0.32.0 refuses fewer. Write * for each leading field left out.",
  repeated:
    "names a value twice in one field, as *,5 or 0,7 for Sunday does, which Dokploy v0.32.0 refuses. Name each value once.",
  release:
    "is not read alike by every Dokploy release the provider supports. Write it with numbers, names, *, ranges, lists and steps.",
  "sub-minute": "runs more than once a minute.",
};

/**
 * Whether two expressions are the same but for blanks around them, which
 * releases before v0.32.0 store as sent and later ones trim.
 */
export const sameCron = (a: string, b: string) => a.trim() === b.trim();

const refused = (reason: CronRefusal) => ({ ok: false as const, reason });

/**
 * Whether every supported Dokploy release takes and runs `cron` in
 * `timezone`, UTC when it has none, and when it runs first. A string
 * cron-parser rejects, node-schedule reads as a date for one run, or not at
 * all; this provider takes neither.
 */
export const nextRun = (cron: string, timezone: string | undefined) => {
  if (cron.length > MAX_CRON_LENGTH) return refused("too-long");
  const tz = timezone ?? "UTC";
  let runs;
  try {
    runs = parseWith4(cron, tz);
  } catch {
    return refused("parse");
  }
  let at;
  try {
    at = runs.next();
  } catch {
    return refused("never");
  }
  const text = cron.trim();
  const fields = text.split(/\s+/).length;
  if (!text.startsWith("@") && fields !== 5 && fields !== 6) return refused("fields");
  try {
    parseWith5(cron, tz).next();
  } catch (error) {
    return refused(
      error instanceof Error && error.message.includes("duplicate values") ? "repeated" : "release",
    );
  }
  return { ok: true as const, at };
};

/**
 * Whether `cron`, read in UTC as Dokploy's scheduler reads a backup's or a
 * volume backup's (see {@link backupRun}), has a run at or after `from`
 * and at or before `to`, both in milliseconds since the epoch, by either
 * parser, since the two place some runs on other days. One that neither
 * can read, or is too long to, counts as having one.
 */
export const runsBetween = (cron: string, from: number, to: number) => {
  if (cron.length > MAX_CRON_LENGTH) return true;
  const answers = [parseWith4, parseWith5].flatMap((parse) => {
    try {
      return [
        parse(cron, "UTC", new Date(from - 1))
          .next()
          .getTime() <= to,
      ];
    } catch {
      return [];
    }
  });
  return answers.length === 0 || answers.includes(true);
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
    : refused("sub-minute");
};
