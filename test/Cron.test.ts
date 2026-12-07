import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import CronParser from "cron-parser";
import { backupRun, nextRun, runsBetween, runsBetweenInAnyZone } from "../src/internal/Cron.ts";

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

describe("nextRun", () => {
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
    expect(runsBetweenInAnyZone("0 3 15 6 *", midnight - 600_000, midnight + 600_000)).toBe(
      false,
    );
  });

  it("counts a schedule it cannot read as having a run", () => {
    expect(runsBetweenInAnyZone("not a cron", 0, 1)).toBe(true);
  });
});
