/**
 * Pure helpers for CHANGELOG.md and release versions. `release.ts` and
 * `notes.ts` do the reading, writing and git work.
 *
 * CHANGELOG.md holds one `## v<version>` entry per release, newest first,
 * with a `---` line between entries. The GitHub release body of a tag is its
 * entry, without the heading.
 */

export const REPO_URL = "https://github.com/fayimora/alchemy-dokploy";

/** The first line of a draft entry. A release refuses an entry that still has it. */
export const DRAFT_MARKER = "<!-- Draft: rewrite this entry for users, then delete this line. -->";

export interface Commit {
  readonly hash: string;
  readonly subject: string;
}

export interface Version {
  readonly core: readonly [number, number, number];
  readonly pre?: { readonly id: string; readonly n: number };
}

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z]+)\.(0|[1-9]\d*))?$/;

/** Reads `x.y.z` or `x.y.z-<word>.N`. Any other string gives undefined. */
export const parseVersion = (text: string): Version | undefined => {
  const match = VERSION.exec(text);
  if (match === null) return undefined;
  const [, major = "", minor = "", patch = "", id, n] = match;
  const core = [Number(major), Number(minor), Number(patch)] as const;
  return id === undefined || n === undefined ? { core } : { core, pre: { id, n: Number(n) } };
};

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export const compareVersions = (a: Version, b: Version): number => {
  for (let i = 0; i < 3; i++) {
    const diff = a.core[i]! - b.core[i]!;
    if (diff !== 0) return diff;
  }
  if (a.pre === undefined || b.pre === undefined) {
    // A release is newer than any prerelease of the same core version.
    return (a.pre === undefined ? 1 : 0) - (b.pre === undefined ? 1 : 0);
  }
  if (a.pre.id !== b.pre.id) return a.pre.id < b.pre.id ? -1 : 1;
  return a.pre.n - b.pre.n;
};

export const isPrerelease = (version: Version): boolean => version.pre !== undefined;

const isFence = (line: string) => line.trimStart().startsWith("```");

/** Index of the first `## ` heading outside a code block at or after `from`, or -1. */
const nextHeading = (lines: ReadonlyArray<string>, from: number, stopAtRule: boolean): number => {
  let inFence = false;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i]!;
    if (isFence(line)) inFence = !inFence;
    else if (!inFence && (line.startsWith("## ") || (stopAtRule && line.trim() === "---"))) {
      return i;
    }
  }
  return -1;
};

/** The body of the entry for `tag`, without its heading, or undefined when there is none. */
export const entryFor = (changelog: string, tag: string): string | undefined => {
  const lines = changelog.split("\n");
  const heading = `## ${tag}`;
  let inFence = false;
  const start = lines.findIndex((line) => {
    if (isFence(line)) inFence = !inFence;
    return !inFence && line.trimEnd() === heading;
  });
  if (start === -1) return undefined;
  const end = nextHeading(lines, start + 1, true);
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .join("\n")
    .trim();
};

export const isDraft = (entry: string): boolean => entry.includes(DRAFT_MARKER);

/** Puts the entry above the newest one, below any title and introduction. */
export const prependEntry = (changelog: string, tag: string, body: string): string => {
  const lines = changelog.split("\n");
  const first = nextHeading(lines, 0, false);
  const entry = `## ${tag}\n\n${body.trim()}\n`;
  if (first === -1) {
    const head = changelog.trimEnd();
    return head === "" ? entry : `${head}\n\n${entry}`;
  }
  const head = lines.slice(0, first).join("\n").trimEnd();
  const rest = lines.slice(first).join("\n");
  return `${head === "" ? "" : `${head}\n\n`}${entry}\n---\n\n${rest}`;
};

/** A link to the changes since `previousTag`, or to the tagged tree for a first release. */
export const compareLink = (tag: string, previousTag: string | undefined): string =>
  previousTag === undefined
    ? `[Code at ${tag}](${REPO_URL}/tree/${tag})`
    : `[Changes since ${previousTag}](${REPO_URL}/compare/${previousTag}...${tag})`;

/** A draft entry body: the marker, one bullet per commit, oldest first, and the compare link. */
export const draftEntry = (
  tag: string,
  previousTag: string | undefined,
  commits: ReadonlyArray<Commit>,
): string => {
  const bullets = commits.map(
    (commit) =>
      `- ${commit.subject} ([${commit.hash.slice(0, 7)}](${REPO_URL}/commit/${commit.hash}))`,
  );
  return [
    DRAFT_MARKER,
    "",
    ...(bullets.length === 0 ? ["- No commits since the previous tag."] : bullets),
    "",
    compareLink(tag, previousTag),
  ].join("\n");
};
