import { describe, expect, it } from "@effect/vitest";
import { unregister, UnregisterRefused } from "../infra/remote-unregister.ts";
import type { Client, Exchange } from "../probes/lib.ts";

const ADDRESS = "192.0.2.20";
const OUR_KEY = "ssh-ed25519 AAAAalchemytestremote alchemy-dokploy remote test server";

/**
 * A fake Dokploy that answers from `answers` by operation and records every
 * call. An operation it has no answer for answers 404.
 */
const fakeDokploy = (answers: Record<string, (input: Record<string, unknown>) => unknown>) => {
  const calls: Array<string> = [];
  const call: Client["call"] = async (method, operation, input = {}) => {
    calls.push(`${operation} ${JSON.stringify(input)}`);
    const answer = answers[operation];
    return {
      operation,
      method,
      path: `/api/${operation}`,
      request: input,
      status: answer === undefined ? 404 : 200,
      contentType: "application/json",
      bodyBytes: 0,
      emptyBody: false,
      body: answer?.(input),
    } satisfies Exchange;
  };
  return { call, calls };
};

const servers = [
  { serverId: "server-1", ipAddress: ADDRESS, sshKeyId: "key-1" },
  { serverId: "server-2", ipAddress: ADDRESS, sshKeyId: "key-2" },
  { serverId: "server-3", ipAddress: "192.0.2.30", sshKeyId: "key-1" },
];

const keys: Record<string, string> = {
  // The comment differs from the one on this machine.
  "key-1": "ssh-ed25519 AAAAalchemytestremote dokploy",
  "key-2": "ssh-ed25519 AAAAalchemytestother",
};

/** Dokploy with every server empty, changed by `overrides`. */
const empty = (overrides: Record<string, (input: Record<string, unknown>) => unknown> = {}) =>
  fakeDokploy({
    "server.all": () => servers,
    "server.getServices": () => [],
    "server.remove": () => ({}),
    "sshKey.one": (input) => ({ publicKey: keys[String(input.sshKeyId)], privateKey: "secret" }),
    "sshKey.remove": () => ({}),
    ...overrides,
  });

const run = async (fake: ReturnType<typeof fakeDokploy>, publicKey: string | undefined) => {
  const said: Array<string> = [];
  const error = await unregister(fake.call, ADDRESS, publicKey, (line) => said.push(line)).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  return { said, error };
};

describe("unregister", () => {
  it("removes every server at the address, then only the key rows that hold its key", async () => {
    const fake = empty();
    const { said, error } = await run(fake, OUR_KEY);
    expect(error).toBe(undefined);
    expect(fake.calls).toEqual([
      "server.all {}",
      'server.getServices {"serverId":"server-1"}',
      'server.getServices {"serverId":"server-2"}',
      'server.remove {"serverId":"server-1"}',
      'server.remove {"serverId":"server-2"}',
      'sshKey.one {"sshKeyId":"key-1"}',
      'sshKey.remove {"sshKeyId":"key-1"}',
      'sshKey.one {"sshKeyId":"key-2"}',
    ]);
    expect(said.join("\n")).not.toContain("secret");
  });

  it("refuses while a server at the address holds a workload, and removes nothing", async () => {
    const fake = empty({
      "server.getServices": (input) =>
        input.serverId === "server-2"
          ? [{ id: "app-1", type: "application", name: "alchemy-test-app" }]
          : [],
    });
    const { said, error } = await run(fake, OUR_KEY);
    expect(error).toBeInstanceOf(UnregisterRefused);
    expect(said).toEqual([
      "Dokploy server server-2 still holds application alchemy-test-app (app-1).",
    ]);
    expect(fake.calls.filter((call) => call.includes("remove"))).toEqual([]);
  });

  it("keeps every key row when this machine has no Dokploy key", async () => {
    // A key row whose public key cannot be read must not match a missing key.
    const fake = empty({
      "sshKey.one": (input) => (input.sshKeyId === "key-1" ? { publicKey: keys["key-1"] } : {}),
    });
    const { error } = await run(fake, undefined);
    expect(error).toBe(undefined);
    expect(fake.calls.filter((call) => call.startsWith("sshKey.remove"))).toEqual([]);
  });

  it("does nothing when no server is at the address", async () => {
    const fake = fakeDokploy({ "server.all": () => servers.slice(2) });
    const { said, error } = await run(fake, OUR_KEY);
    expect(error).toBe(undefined);
    expect(said).toEqual([`No Dokploy server is registered at ${ADDRESS}.`]);
    expect(fake.calls).toEqual(["server.all {}"]);
  });

  it("stops when Dokploy refuses a removal", async () => {
    const fake = fakeDokploy({ "server.all": () => servers, "server.getServices": () => [] });
    const { error } = await run(fake, OUR_KEY);
    expect(error).toBeInstanceOf(UnregisterRefused);
    expect((error as Error).message).toBe("server.remove answered 404.");
    expect(fake.calls.filter((call) => call.startsWith("sshKey"))).toEqual([]);
  });
});
