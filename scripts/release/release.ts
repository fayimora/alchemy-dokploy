/**
 * Starts a release: `pnpm release <version> [--dry-run]`.
 *
 * The first run writes a draft `## v<version>` entry at the top of
 * CHANGELOG.md, from the commits since the previous tag, and stops. Edit the
 * entry, delete its draft marker line, and run the command again. The second
 * run checks the repository, sets the version in package.json, commits
 * package.json and CHANGELOG.md, tags the commit, and pushes main and the tag
 * together. The tag starts `.github/workflows/release.yml`, which publishes to
 * npm and creates the GitHub release after an approval.
 *
 * `--dry-run` runs every check and prints each step without writing a file,
 * a commit, or a tag.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  draftEntry,
  entryFor,
  isDraft,
  parseVersion,
  prependEntry,
  REPO_URL,
  type Commit,
} from "./changelog.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHANGELOG = join(ROOT, "CHANGELOG.md");
const PACKAGE_JSON = join(ROOT, "package.json");
const CHECKS = ["format:check", "lint", "typecheck", "test:unit"];

const fail = (message: string): never => {
  console.error(`release: ${message}`);
  process.exit(1);
};

const step = (message: string) => console.log(`- ${message}`);

/** Runs a command and returns its exit code and output, without a shell. */
const capture = (command: string, args: ReadonlyArray<string>) => {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: "utf8" });
  if (result.error !== undefined) fail(`${command} did not start: ${result.error.message}`);
  // trimEnd keeps the leading space of the first `git status --porcelain` line.
  return {
    status: result.status ?? 1,
    stdout: result.stdout.trimEnd(),
    stderr: result.stderr.trim(),
  };
};

/** Runs a command and returns its output, failing the release on a non-zero exit. */
const output = (command: string, args: ReadonlyArray<string>): string => {
  const result = capture(command, args);
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} exited with code ${result.status}\n${result.stderr}`);
  }
  return result.stdout;
};

/** Runs a command with its output shown, failing the release on a non-zero exit. */
const run = (command: string, args: ReadonlyArray<string>) => {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} exited with code ${result.status}`);
};

const readPackageVersion = (): string => {
  const parsed: unknown = JSON.parse(readFileSync(PACKAGE_JSON, "utf8"));
  const version =
    typeof parsed === "object" && parsed !== null && "version" in parsed
      ? parsed.version
      : undefined;
  return typeof version === "string" ? version : fail("package.json has no version");
};

const readChangelog = (): string => {
  try {
    return readFileSync(CHANGELOG, "utf8");
  } catch {
    return "";
  }
};

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const positional = args.filter((arg) => arg !== "--dry-run");
if (positional.length !== 1 || positional[0]!.startsWith("-")) {
  fail("usage: pnpm release <version> [--dry-run], for example pnpm release 0.1.2");
}
const versionText = positional[0]!.replace(/^v/, "");
const tag = `v${versionText}`;
if (dryRun) console.log("Dry run: nothing is written, committed, tagged, or pushed.");

// The version.
const next = parseVersion(versionText);
if (next === undefined) fail(`${versionText} is not x.y.z or x.y.z-<word>.N`);
const currentText = readPackageVersion();
const current = parseVersion(currentText);
if (current === undefined) fail(`package.json has the version ${currentText}, which is not x.y.z`);
if (compareVersions(next!, current!) <= 0) {
  fail(`${versionText} is not newer than ${currentText}, the version in package.json`);
}
step(`version ${currentText} to ${versionText}`);

// The repository: main, in step with origin, with no change but CHANGELOG.md.
const branch = output("git", ["branch", "--show-current"]);
if (branch !== "main") fail(`the current branch is ${branch || "detached"}, not main`);
const changed = output("git", ["status", "--porcelain", "--untracked-files=all"])
  .split("\n")
  .filter((line) => line !== "" && line.slice(3) !== "CHANGELOG.md");
if (changed.length > 0) {
  fail(`commit or stash these changes first:\n${changed.join("\n")}`);
}
output("git", ["fetch", "--quiet", "--tags", "origin", "main"]);
if (output("git", ["rev-parse", "HEAD"]) !== output("git", ["rev-parse", "origin/main"])) {
  fail("main and origin/main point at different commits. Pull or push first.");
}
step("main is clean and matches origin/main");

// The tag and npm.
if (capture("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`]).status === 0) {
  fail(`the tag ${tag} already exists locally`);
}
if (output("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`]) !== "") {
  fail(`the tag ${tag} already exists on origin`);
}
const npm = capture("npm", ["view", `alchemy-dokploy@${versionText}`, "version"]);
if (npm.status === 0 && npm.stdout !== "") fail(`npm already has alchemy-dokploy@${versionText}`);
if (npm.status !== 0 && !npm.stderr.includes("E404")) {
  fail(
    `npm view failed, so the release cannot tell whether npm has ${versionText}:\n${npm.stderr}`,
  );
}
step(`${tag} is new to git and npm`);

// The changelog entry.
const changelog = readChangelog();
const entry = entryFor(changelog, tag);
if (entry === undefined) {
  const previous = capture("git", ["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"]);
  const previousTag = previous.status === 0 ? previous.stdout : undefined;
  const range = previousTag === undefined ? "HEAD" : `${previousTag}..HEAD`;
  const commits = output("git", ["log", "--reverse", "--no-merges", "--format=%H%x09%s", range])
    .split("\n")
    .filter((line) => line !== "")
    .map((line): Commit => {
      const [hash = "", ...subject] = line.split("\t");
      return { hash, subject: subject.join("\t") };
    });
  const draft = draftEntry(tag, previousTag, commits);
  if (dryRun) {
    step(`would write this draft entry to CHANGELOG.md and stop:\n\n## ${tag}\n\n${draft}\n`);
  } else {
    writeFileSync(CHANGELOG, prependEntry(changelog, tag, draft));
    console.log(
      [
        `Wrote a draft ${tag} entry with ${commits.length} commits to CHANGELOG.md.`,
        "Rewrite it for users, delete the draft marker line, and run this command again.",
      ].join("\n"),
    );
    process.exit(0);
  }
} else if (isDraft(entry)) {
  fail(
    `the ${tag} entry in CHANGELOG.md still has its draft marker line. Finish it and delete that line.`,
  );
} else {
  step(`CHANGELOG.md has a finished ${tag} entry`);
}

// The checks that CI runs.
for (const script of CHECKS) {
  step(`pnpm ${script}`);
  run("pnpm", [script]);
}

// Commit, tag, and push.
const steps: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["git", ["add", "package.json", "CHANGELOG.md"]],
  ["git", ["commit", "--quiet", "-m", `Release ${versionText}`]],
  ["git", ["tag", "-a", tag, "-m", `Release ${tag}`]],
  ["git", ["push", "--atomic", "origin", "main", tag]],
];
if (dryRun) {
  step(`would set version to ${versionText} in package.json`);
  for (const [command, commandArgs] of steps) step(`would run ${command} ${commandArgs.join(" ")}`);
  process.exit(0);
}

const packageJson = readFileSync(PACKAGE_JSON, "utf8");
const bumped = packageJson.replace(`"version": "${currentText}"`, `"version": "${versionText}"`);
if (bumped === packageJson) fail(`package.json has no "version": "${currentText}" line`);
writeFileSync(PACKAGE_JSON, bumped);
step(`set version to ${versionText} in package.json`);
for (const [command, commandArgs] of steps) {
  step(`${command} ${commandArgs.join(" ")}`);
  run(command, commandArgs);
}

console.log(
  [
    "",
    `Pushed ${tag}. Approve the publish once the checks pass:`,
    `${REPO_URL}/actions/workflows/release.yml`,
  ].join("\n"),
);
