/**
 * Summarise `coverage/operations.tsv`: counts per router and per category for
 * each status.
 *
 * Run `node coverage/report.ts` to print the tables, or
 * `node coverage/report.ts --check` to validate the file without output.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FILE = join(dirname(fileURLToPath(import.meta.url)), "operations.tsv");
const HEADER = [
  "procedure",
  "method",
  "distilled_name",
  "category",
  "in_sdk_rc20",
  "note",
  "status",
];
const STATUSES = ["missing", "implemented", "tested", "deferred"] as const;
const CATEGORIES = ["resource-lifecycle", "action", "binding", "internal", "out-of-scope"];
const EXPECTED_ROWS = 661;

type Status = (typeof STATUSES)[number];
type Counts = Record<Status, number>;

const fail = (message: string): never => {
  console.error(`coverage: ${message}`);
  process.exit(1);
};

const isStatus = (value: string): value is Status =>
  (STATUSES as ReadonlyArray<string>).includes(value);

const lines = readFileSync(FILE, "utf8").replace(/\n$/, "").split("\n");
const header = lines[0] ?? "";
if (header !== HEADER.join("\t")) {
  fail(`line 1: expected header "${HEADER.join("\\t")}", got "${header}"`);
}

const byRouter = new Map<string, Counts>();
const byCategory = new Map<string, Counts>();
const seen = new Map<string, number>();
const emptyCounts = (): Counts => ({ missing: 0, implemented: 0, tested: 0, deferred: 0 });
const bump = (map: Map<string, Counts>, key: string, status: Status) => {
  const counts = map.get(key) ?? emptyCounts();
  counts[status] += 1;
  map.set(key, counts);
};

lines.slice(1).forEach((line, index) => {
  const lineNumber = index + 2;
  const fields = line.split("\t");
  if (fields.length !== HEADER.length) {
    return fail(`line ${lineNumber}: expected ${HEADER.length} columns, got ${fields.length}`);
  }
  const [procedure = "", , , category = "", , , status = ""] = fields;
  const firstLine = seen.get(procedure);
  if (firstLine !== undefined) {
    return fail(
      `line ${lineNumber}: procedure "${procedure}" already appears on line ${firstLine}`,
    );
  }
  seen.set(procedure, lineNumber);
  if (!CATEGORIES.includes(category)) {
    return fail(
      `line ${lineNumber}: category "${category}" is not one of ${CATEGORIES.join(", ")}`,
    );
  }
  if (!isStatus(status)) {
    return fail(`line ${lineNumber}: status "${status}" is not one of ${STATUSES.join(", ")}`);
  }
  bump(byRouter, procedure.split(".")[0] ?? "", status);
  bump(byCategory, category, status);
});

if (seen.size !== EXPECTED_ROWS) {
  fail(`expected ${EXPECTED_ROWS} rows, got ${seen.size}`);
}

if (!process.argv.includes("--check")) {
  const total = (counts: Counts) => STATUSES.reduce((sum, status) => sum + counts[status], 0);
  const printTable = (title: string, map: Map<string, Counts>) => {
    const keys = [...map.keys()].sort((a, b) => a.localeCompare(b));
    const width = Math.max(title.length, "total".length, ...keys.map((key) => key.length));
    const row = (label: string, cells: ReadonlyArray<string | number>) =>
      console.log(
        [label.padEnd(width), ...cells.map((cell) => String(cell).padStart(11))].join(" "),
      );
    row(title, [...STATUSES, "total"]);
    const totals = emptyCounts();
    for (const key of keys) {
      const counts = map.get(key) ?? emptyCounts();
      for (const status of STATUSES) totals[status] += counts[status];
      row(key, [...STATUSES.map((status) => counts[status]), total(counts)]);
    }
    row("total", [...STATUSES.map((status) => totals[status]), total(totals)]);
  };
  printTable("router", byRouter);
  console.log();
  printTable("category", byCategory);
}
