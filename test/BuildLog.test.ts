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
  ])("reads a memory kill in a log from %s", (_, line) => {
    expect(killedForMemory(["Step 1/5", line, "❌ Docker build failed"].join("\n"))).toBe(true);
  });

  it.each([
    ["a failed RUN step", "did not complete successfully: exit code: 1"],
    ["a missing Dockerfile", "ERROR: failed to solve: failed to read dockerfile"],
    ["an exit code that only starts with 137", "exit code: 1370"],
    ["a word that holds Killed", "UnKilled tasks: 3"],
    ["an empty log", ""],
  ])("reads no memory kill in %s", (_, line) => {
    expect(killedForMemory(line)).toBe(false);
  });
});
