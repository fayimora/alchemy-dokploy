import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import CronParser from "cron-parser";
import {
  backupRun,
  CRON_REFUSALS,
  MAX_CRON_LENGTH,
  nextRun,
  runsBetween,
  runsBetweenInAnyZone,
  sameCron,
} from "../src/internal/Cron.ts";

// The schedule the backup probe saved and Dokploy accepted with a 200,
// though node-schedule never runs it.
const notACron = (
  JSON.parse(
    readFileSync(
      new URL("../probes/fixtures/backups/schedule/backup.create.not-a-cron.json", import.meta.url),
      "utf8",
    ),
  ) as { readonly request: { readonly schedule: string } }
).request.schedule;

// 4.9.0 runs out of memory on this expression (GHSA-r9w7-75q6-r884).
const exhausting = `${"*,".repeat(800_000)}* * * * * *`;

/** Every value from `from` to `to`, as a cron list. */
const every = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index).join(",");

describe("nextRun", () => {
  it("refuses an expression too long to parse safely", () => {
    expect(nextRun(exhausting, undefined)).toEqual({ ok: false, reason: "too-long" });
    expect(backupRun(exhausting)).toEqual({ ok: false, reason: "too-long" });
  });

  it("reads six fields that list every value", () => {
    const cron = [
      [0, 59],
      [0, 59],
      [0, 23],
      [1, 31],
      [1, 12],
      [0, 6],
    ]
      .map(([from, to]) => every(from!, to!))
      .join(" ");
    expect(cron.length).toBeLessThan(MAX_CRON_LENGTH);
    expect(nextRun(cron, undefined).ok).toBe(true);
  });

  it("reads the expression in the given time zone", () => {
    const run = nextRun("0 3 * * *", "Asia/Tokyo");
    expect(run.ok && run.at.getUTCHours()).toBe(18);
  });

  it.each([
    ["not a cron", notACron, "parse"],
    ["a date", "2027-01-01T00:00:00Z", "parse"],
    ["the 31st of February or April", "0 0 31 2,4 *", "never"],
  ])("refuses %s", (_, cron, reason) => {
    expect(nextRun(cron, undefined)).toEqual({ ok: false, reason });
  });
});

describe("the releases' two parsers", () => {
  it.each([
    ["a value listed twice", "5,5 * * * *", "repeated"],
    ["a value a * already holds", "*,5 * * * *", "repeated"],
    ["a value a range already holds", "1-5,3 * * * *", "repeated"],
    ["Sunday as 0 and 7", "0 0 * * 0,7", "repeated"],
    ["two fields", "* *", "fields"],
    ["one field", "*", "fields"],
    ["no field", " ", "fields"],
    ["a last weekday in the day of month", "0 0 5L * *", "release"],
    ["a hashed value, which only 5.11.0 reads", "H * * * *", "parse"],
    ["a macro only 5.11.0 reads", "@weekdays", "parse"],
    ["a macro neither reads", "@midnight", "parse"],
    ["seven fields", "* * * * * * *", "parse"],
  ])("refuses %s, for a schedule and a backup", (_, cron, reason) => {
    expect(nextRun(cron, undefined)).toEqual({ ok: false, reason });
    expect(backupRun(cron)).toEqual({ ok: false, reason });
  });

  it("compares two expressions without the blanks around them", () => {
    expect(sameCron(" 0 3 * * * ", "0 3 * * *")).toBe(true);
    expect(sameCron("0  3 * * *", "0 3 * * *")).toBe(false);
  });

  it("says what to change in what an earlier version accepted", () => {
    expect(CRON_REFUSALS.fields).toContain("Write * for each leading field");
    expect(CRON_REFUSALS.repeated).toContain("Name each value once");
    expect(CRON_REFUSALS.release).toContain("Write it with numbers");
  });

  it.each([
    "*/15 * * * *",
    "0 0 29 2 *",
    "0 0 * * 7",
    "0,30 8-18/2 1-7 1-12 1-5",
    "0 0 0 * JAN THU",
    "0 0 L * *",
    " 0  3 * * * ",
    "@hourly",
    "@yearly",
  ])("reads %j", (cron) => {
    expect(nextRun(cron, "Europe/Berlin").ok).toBe(true);
  });

  it("counts a run of either parser near a window", () => {
    // 4.9.0 runs it on Sundays only, 5.11.0 every day.
    const cron = "0 0 */1 * 0";
    const saturday = Date.parse("2027-01-16T00:00:00Z");
    expect(
      CronParser.parseExpression(cron, { currentDate: new Date(saturday - 1), tz: "UTC" })
        .next()
        .getTime(),
    ).not.toBe(saturday);
    expect(runsBetween(cron, saturday, saturday)).toBe(true);
    // One only the older parser reads is still read by it.
    expect(runsBetween("0,0 3 * * *", saturday, saturday)).toBe(false);
  });
});

describe("backupRun", () => {
  it.each([
    ["five fields", "0 0 1 1 *"],
    ["every minute", "* * * * *"],
    ["six fields with a fixed second", "0 30 2 * * *"],
    ["a fixed second other than 0", "30 * * * * *"],
    ["a macro", "@daily"],
  ])("accepts %s", (_, cron) => {
    expect(backupRun(cron).ok).toBe(true);
  });

  it("reads the expression in UTC", () => {
    const run = backupRun("0 30 2 * * *");
    expect(run.ok && [run.at.getUTCHours(), run.at.getUTCMinutes()]).toEqual([2, 30]);
  });

  it.each([
    ["every ten seconds", "*/10 * * * * *", "sub-minute"],
    ["two seconds in a minute", "0,30 * * * * *", "sub-minute"],
    ["the probe's saved non-cron", notACron, "parse"],
    ["a date string", "2027-01-01T00:00:00Z", "parse"],
    ["the 31st of February or April", "0 0 31 2,4 *", "never"],
  ])("refuses %s", (_, cron, reason) => {
    expect(backupRun(cron)).toEqual({ ok: false, reason });
  });
});

describe("runsBetween", () => {
  const at = (iso: string) => Date.parse(iso);

  it("counts a run on either end of the window", () => {
    expect(runsBetween("0 3 * * *", at("2026-01-01T03:00:00Z"), at("2026-01-01T03:00:30Z"))).toBe(
      true,
    );
    expect(runsBetween("0 3 * * *", at("2026-01-01T02:59:00Z"), at("2026-01-01T03:00:00Z"))).toBe(
      true,
    );
  });

  it("reads the schedule in UTC and finds no run outside it", () => {
    expect(runsBetween("0 3 * * *", at("2026-01-01T03:00:01Z"), at("2026-01-02T02:59:59Z"))).toBe(
      false,
    );
  });

  it("counts a schedule it cannot read as having a run", () => {
    expect(runsBetween("not a cron", 0, 1)).toBe(true);
    expect(runsBetween(exhausting, 0, 1)).toBe(true);
  });
});

describe("runsBetweenInAnyZone", () => {
  const at = (iso: string) => Date.parse(iso);
  const midnight = at("2026-01-01T00:00:00Z");

  it("counts a run of a panel set to another time zone", () => {
    // 09:00 in Tokyo is midnight UTC.
    const tokyo = CronParser.parseExpression("0 9 * * *", {
      currentDate: new Date(midnight - 1),
      tz: "Asia/Tokyo",
    });
    expect(tokyo.next().getTime()).toBe(midnight);
    expect(runsBetween("0 9 * * *", midnight - 60_000, midnight)).toBe(false);
    expect(runsBetweenInAnyZone("0 9 * * *", midnight - 60_000, midnight)).toBe(true);
  });

  it.each([
    ["Kathmandu, at +05:45", "Asia/Kathmandu"],
    ["the Chatham Islands, at +13:45", "Pacific/Chatham"],
    ["Kiribati's Line Islands, at +14:00", "Pacific/Kiritimati"],
    ["Baker Island, at -12:00", "Etc/GMT+12"],
    ["New York in summer", "America/New_York"],
  ])("counts a run in %s", (_, tz) => {
    for (const day of ["2026-01-15T00:00:00Z", "2026-07-15T00:00:00Z"]) {
      const tick = CronParser.parseExpression("7 3 * * *", {
        currentDate: new Date(at(day)),
        tz,
      })
        .next()
        .getTime();
      expect(runsBetweenInAnyZone("7 3 * * *", tick, tick)).toBe(true);
    }
  });

  it("finds no run of a schedule that has none near the window in any zone", () => {
    expect(runsBetweenInAnyZone("0 3 15 6 *", midnight - 600_000, midnight + 600_000)).toBe(false);
  });

  // A yearly run at 03:00 on 15 June, local time: at 15:00Z under
  // UTC-12:00, and at 13:00Z the day before under UTC+14:00.
  const yearly = "0 3 15 6 *";

  it("counts a run under any offset on either end of the window", () => {
    expect(
      runsBetweenInAnyZone(yearly, at("2026-06-15T15:00:00Z"), at("2026-06-15T15:00:30Z")),
    ).toBe(true);
    expect(
      runsBetweenInAnyZone(yearly, at("2026-06-14T12:59:00Z"), at("2026-06-14T13:00:00Z")),
    ).toBe(true);
    expect(
      runsBetweenInAnyZone(yearly, at("2026-06-15T03:00:00Z"), at("2026-06-15T03:00:00Z")),
    ).toBe(true);
  });

  it("finds no run outside the window under every offset", () => {
    expect(
      runsBetweenInAnyZone(yearly, at("2026-06-15T15:00:01Z"), at("2027-06-14T12:59:59Z")),
    ).toBe(false);
    expect(
      runsBetweenInAnyZone(yearly, at("2026-01-01T00:00:00Z"), at("2026-06-14T12:59:59Z")),
    ).toBe(false);
  });

  it("counts a run of a panel ahead of UTC", () => {
    // 09:00 in Tokyo is midnight UTC, which a UTC reading puts nine hours later.
    expect(runsBetweenInAnyZone("0 9 * * *", midnight, midnight)).toBe(true);
    // So a daily schedule has a run at each quarter hour past its minute:
    // 11:15 under UTC+11:15 is midnight UTC, and 11:17 is under no offset.
    expect(runsBetweenInAnyZone("15 11 * * *", midnight, midnight)).toBe(true);
    expect(runsBetweenInAnyZone("17 11 * * *", midnight, midnight)).toBe(false);
  });

  it("reads five and six fields and macros", () => {
    for (const cron of ["0 0 * * *", "0 0 0 * JAN THU", "@daily"]) {
      expect(runsBetweenInAnyZone(cron, midnight, midnight)).toBe(true);
    }
    expect(runsBetweenInAnyZone("0 0 0 15 6 *", midnight, midnight)).toBe(false);
  });

  it("counts a schedule it cannot read as having a run", () => {
    expect(runsBetweenInAnyZone("not a cron", 0, 1)).toBe(true);
  });
});
