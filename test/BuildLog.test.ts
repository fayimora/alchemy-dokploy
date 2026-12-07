import { describe, expect, it } from "@effect/vitest";
import { killedForMemory } from "../src/internal/BuildLog.ts";

describe("killedForMemory", () => {
  it.each([
    [
      "BuildKit",
      '#9 ERROR: process "/bin/sh -c npm run build" did not complete successfully: exit code: 137',
    ],
    ["pack", "ERROR: failed to build: exit status 137"],
    ["a Go tool", "nixpacks: build failed: signal: killed"],
    ["bash", "/bin/bash: line 1:  4242 Killed                  npm run build"],
    ["dash", "/bin/sh: 1: Killed"],
    ["Node", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"],
    ["Go", "fatal error: runtime: out of memory"],
    ["fork", "fork/exec /usr/bin/node: Cannot allocate memory"],
  ])("reads a memory kill in a failed build step from %s", (_, line) => {
    expect(killedForMemory(["Building app-1", line, "❌ Docker build failed"].join("\n"))).toBe(
      true,
    );
  });

  it.each([
    [
      "Heroku",
      [
        "Starting heroku build...",
        "ERROR: failed to build: exit status 137",
        "❌ Heroku build failed",
      ],
    ],
    [
      "Railpack's prepare step",
      ["Preparing Railpack build plan...", "/bin/sh: 1: Killed", "❌ Railpack prepare failed"],
    ],
    [
      "the Dockerfile step of Nixpacks with a publish directory",
      [
        "Starting nixpacks build...",
        "✅ Nixpacks build completed.",
        "Building app-1",
        "#7 ERROR: did not complete successfully: exit code: 137",
        "❌ Docker build failed",
      ],
    ],
    [
      "a log with lines Dokploy adds after the failure",
      [
        "Building app-1",
        "exit code: 137",
        "❌ Docker build failed",
        "",
        "Error occurred ❌, check the logs for details.",
      ],
    ],
  ])("reads a memory kill in the failed step of %s", (_, lines) => {
    expect(killedForMemory(lines.join("\n"))).toBe(true);
  });

  it.each([
    [
      "a failed RUN step",
      ["Building app-1", "did not complete successfully: exit code: 1", "❌ Docker build failed"],
    ],
    [
      "a missing Dockerfile",
      [
        "Building app-1",
        "ERROR: failed to solve: failed to read dockerfile",
        "❌ Docker build failed",
      ],
    ],
    [
      "an exit code that only starts with 137",
      ["Building app-1", "exit code: 1370", "❌ Docker build failed"],
    ],
    ["a word that holds Killed", ["Building app-1", "UnKilled tasks: 3", "❌ Docker build failed"]],
    [
      "a passing test named for memory in the failed step",
      ["Building app-1", "PASS: handles out of memory", "exit code: 1", "❌ Docker build failed"],
    ],
    [
      "a passing test, a completed build, then a failed push",
      ["PASS: handles out of memory", "✅ Docker build completed.", "❌ Error pushing image"],
    ],
    [
      "a kill in a completed step before the failed one",
      [
        "Starting nixpacks build...",
        "exit status 137",
        "✅ Nixpacks build completed.",
        "Building app-1",
        "exit code: 1",
        "❌ Docker build failed",
      ],
    ],
    ["a failed clone", ["exit code: 137", "❌ [ERROR] Fail to clone the repository"]],
    ["a kill with no failed build step", ["exit code: 137"]],
    ["an empty log", [""]],
  ])("reads no memory kill in %s", (_, lines) => {
    expect(killedForMemory(lines.join("\n"))).toBe(false);
  });
});
