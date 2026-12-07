import { describe, expect, it } from "@effect/vitest";
import { hostOf, hostRelative } from "../src/internal/RemoteDestination.ts";

describe("hostRelative", () => {
  it.each([
    "localhost",
    "gitea",
    "registry.localhost",
    "gitea.local",
    "git.internal",
    "127.0.0.1",
    "127.8.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "[::1]",
    "::1",
    "[fd00::1]",
    "[fe80::1]",
    "[::ffff:127.0.0.1]",
    "",
  ])("reads %j as relative to where it is reached", (host) => {
    expect(hostRelative(host)).toBe(true);
  });

  it.each([
    "ghcr.io",
    "registry.example.com",
    "Gitea.Example.COM.",
    "172.32.0.1",
    "8.8.8.8",
    "[2001:db8::1]",
  ])("reads %j as the same machine from anywhere", (host) => {
    expect(hostRelative(host)).toBe(false);
  });
});

describe("hostOf", () => {
  it.each([
    ["https://gitea.example.com:3000/sub", "gitea.example.com"],
    ["registry.example.com:5000/team", "registry.example.com"],
    ["127.0.0.1:30081", "127.0.0.1"],
    ["https://[::1]:8443", "[::1]"],
    ["https://2130706433", "127.0.0.1"],
  ])("reads the host of %j", (url, host) => {
    expect(hostOf(url)).toBe(host);
  });

  it("reads no host of a URL it cannot parse", () => {
    expect(hostOf("https://")).toBe(undefined);
  });
});
