/**
 * Prints the CHANGELOG.md entry for a tag, without its heading. The release
 * workflow uses the output as the GitHub release body.
 *
 * Fails when the entry is missing or is still a draft.
 *
 * Usage: node scripts/release/notes.ts <tag>
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { entryFor, isDraft } from "./changelog.ts";

const fail = (message: string): never => {
  console.error(`notes: ${message}`);
  process.exit(1);
};

const tag = process.argv[2] ?? fail("usage: node scripts/release/notes.ts <tag>");
const file = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "CHANGELOG.md");
const entry = entryFor(readFileSync(file, "utf8"), tag);
if (entry === undefined || entry === "") fail(`CHANGELOG.md has no entry for ${tag}`);
if (isDraft(entry!)) fail(`the ${tag} entry in CHANGELOG.md is still a draft`);
console.log(entry);
