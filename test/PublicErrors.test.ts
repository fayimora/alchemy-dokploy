import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Dokploy from "../src/index.ts";

const SRC = join(import.meta.dirname, "..", "src");

/** Every `.ts` file under `dir`. */
const sources = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith(".ts")
        ? [join(dir, entry.name)]
        : [],
  );

/** The exported error classes tagged `Dokploy.` that `file` declares, by name. */
const errorClasses = (file: string) =>
  [...readFileSync(file, "utf8").matchAll(/export class (\w+) extends [\w.]+\(\s*"Dokploy\./g)].map(
    (match) => match[1]!,
  );

describe("the package entry", () => {
  const declared = sources(SRC).flatMap(errorClasses);

  it("finds the error classes it checks", () => {
    expect(declared).toContain("DomainApplicationMoved");
    expect(declared).toContain("ApplicationNotFound");
  });

  it("exports every error class tagged Dokploy. that a module in src exports", () => {
    const entry = Dokploy as Record<string, unknown>;
    expect(declared.filter((name) => typeof entry[name] !== "function")).toEqual([]);
  });
});

describe("compatibility of shipped error fields", () => {
  it("keeps containerIds on ComposeContainersLeft as short ids, survivors first", () => {
    const survivor = "a".repeat(64);
    const error = new Dokploy.ComposeContainersLeft({
      composeId: "cmp1",
      appName: "web-x1y2z3",
      survivors: [survivor],
      ambiguous: ["bbbbbbbbbbbb"],
    });
    // A consumer that iterated it before survivors existed still can.
    expect([...error.containerIds]).toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
    // Only survivors are offered for removal.
    expect(error.message).toContain(`docker rm -f ${survivor}`);
    expect(error.message).not.toContain("docker rm -f bbbbbbbbbbbb");
    expect(
      new Dokploy.ComposeContainersLeft({
        composeId: "cmp1",
        appName: "web-x1y2z3",
        survivors: [],
        ambiguous: [],
      }).containerIds,
    ).toEqual([]);
  });

  it("keeps the remote-server reason of ScheduleUnsupported, which is never raised now", () => {
    // A handler written when a schedule refused a remote server still compiles.
    const handle = (error: Dokploy.ScheduleUnsupported) => {
      switch (error.reason) {
        case "remote-server":
          return "remote";
        case "adoption":
        case "unmanaged":
        case "move":
        case "retained":
          return error.reason;
      }
    };
    const error = new Dokploy.ScheduleUnsupported({ reason: "remote-server", id: "app1" });
    expect(handle(error)).toBe("remote");
    expect(error.reason === "remote-server").toBe(true);
    expect(error.message).toContain("app1");
  });
});
