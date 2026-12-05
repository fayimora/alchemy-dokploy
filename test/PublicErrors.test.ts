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
