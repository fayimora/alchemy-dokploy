import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { backupRun, nextRun, runsBetween } from "../src/internal/Cron.ts";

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
