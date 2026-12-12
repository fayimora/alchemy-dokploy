import { describe, expect, it } from "@effect/vitest";
import {
  compareVersions,
  DRAFT_MARKER,
  draftEntry,
  entryFor,
  isDraft,
  isPrerelease,
  parseVersion,
  prependEntry,
  type Version,
} from "../scripts/release/changelog.ts";

const version = (text: string): Version => {
  const parsed = parseVersion(text);
  if (parsed === undefined) throw new Error(`not a version: ${text}`);
  return parsed;
};

const changelog = [
  "# Changelog",
  "",
  "## v0.1.1",
  "",
  "Install from npm.",
  "",
  "```sh",
  "## not a heading",
  "---",
  "```",
  "",
  "---",
  "",
  "## v0.1.0",
  "",
  "First release.",
  "",
  "### Install",
  "",
  "Run pnpm add.",
  "",
].join("\n");

describe("parseVersion", () => {
  it("reads a release and a prerelease", () => {
    expect(parseVersion("0.1.2")).toEqual({ core: [0, 1, 2] });
    expect(parseVersion("1.0.0-rc.3")).toEqual({ core: [1, 0, 0], pre: { id: "rc", n: 3 } });
  });

  it.each(["v0.1.2", "0.1", "01.0.0", "1.0.0-rc", "1.0.0-rc.01", "1.0.0+build", ""])(
    "refuses %j",
    (text) => {
      expect(parseVersion(text)).toBeUndefined();
    },
  );
});

describe("compareVersions", () => {
  it.each([
    ["0.1.1", "0.1.2"],
    ["0.1.9", "0.2.0"],
    ["0.9.9", "1.0.0"],
    ["1.0.0-rc.1", "1.0.0"],
    ["1.0.0-beta.9", "1.0.0-rc.1"],
    ["1.0.0-rc.1", "1.0.0-rc.2"],
    ["0.9.0", "1.0.0-rc.1"],
  ])("orders %s before %s", (older, newer) => {
    expect(compareVersions(version(older), version(newer))).toBeLessThan(0);
    expect(compareVersions(version(newer), version(older))).toBeGreaterThan(0);
  });

  it("finds a version equal to itself", () => {
    expect(compareVersions(version("1.0.0-rc.1"), version("1.0.0-rc.1"))).toBe(0);
  });

  it("marks only a version with a suffix as a prerelease", () => {
    expect(isPrerelease(version("1.0.0-rc.1"))).toBe(true);
    expect(isPrerelease(version("1.0.0"))).toBe(false);
  });
});

describe("entryFor", () => {
  it("reads an entry up to the rule, past a code block that looks like a heading", () => {
    expect(entryFor(changelog, "v0.1.1")).toBe(
      ["Install from npm.", "", "```sh", "## not a heading", "---", "```"].join("\n"),
    );
  });

  it("reads the last entry to the end, keeping its subheadings", () => {
    expect(entryFor(changelog, "v0.1.0")).toBe(
      ["First release.", "", "### Install", "", "Run pnpm add."].join("\n"),
    );
  });

  it("finds no entry for a missing tag, or for a heading inside a code block", () => {
    expect(entryFor(changelog, "v0.1.2")).toBeUndefined();
    expect(entryFor(changelog, "not")).toBeUndefined();
  });

  it("stops at the next heading when the rule is missing", () => {
    expect(entryFor("## v2\n\nTwo.\n## v1\n\nOne.\n", "v2")).toBe("Two.");
  });
});

describe("prependEntry", () => {
  it("puts the entry below the title and above the newest entry", () => {
    const next = prependEntry(changelog, "v0.1.2", "Third.\n");
    expect(next.startsWith("# Changelog\n\n## v0.1.2\n\nThird.\n\n---\n\n## v0.1.1\n")).toBe(true);
    expect(entryFor(next, "v0.1.2")).toBe("Third.");
    expect(entryFor(next, "v0.1.1")).toBe(entryFor(changelog, "v0.1.1"));
    expect(entryFor(next, "v0.1.0")).toBe(entryFor(changelog, "v0.1.0"));
  });

  it("writes the first entry of an empty changelog or one with only a title", () => {
    expect(prependEntry("", "v1.0.0", "One.")).toBe("## v1.0.0\n\nOne.\n");
    expect(prependEntry("# Changelog\n", "v1.0.0", "One.")).toBe(
      "# Changelog\n\n## v1.0.0\n\nOne.\n",
    );
  });
});

describe("draftEntry", () => {
  const commits = [
    { hash: "363a9480000000000000000000000000000000aa", subject: "Document alchemy profile" },
    { hash: "2ddd53f0000000000000000000000000000000bb", subject: "Word target errors" },
  ];

  it("lists each commit with a link, and ends with the compare link", () => {
    expect(draftEntry("v0.1.2", "v0.1.1", commits)).toBe(
      [
        DRAFT_MARKER,
        "",
        "- Document alchemy profile ([363a948](https://github.com/fayimora/alchemy-dokploy/commit/363a9480000000000000000000000000000000aa))",
        "- Word target errors ([2ddd53f](https://github.com/fayimora/alchemy-dokploy/commit/2ddd53f0000000000000000000000000000000bb))",
        "",
        "[Changes since v0.1.1](https://github.com/fayimora/alchemy-dokploy/compare/v0.1.1...v0.1.2)",
      ].join("\n"),
    );
  });

  it("links to the tagged tree when there is no previous tag", () => {
    expect(draftEntry("v0.1.0", undefined, [])).toContain(
      "[Code at v0.1.0](https://github.com/fayimora/alchemy-dokploy/tree/v0.1.0)",
    );
  });

  it("is a draft until the marker line is deleted", () => {
    const draft = draftEntry("v0.1.2", "v0.1.1", commits);
    expect(isDraft(draft)).toBe(true);
    expect(isDraft(draft.replace(`${DRAFT_MARKER}\n`, ""))).toBe(false);
  });
});
