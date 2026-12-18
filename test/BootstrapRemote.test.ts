import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Layer, Redacted } from "effect";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { Server, ServerProvider } from "../src/Server.ts";
import { SshKey, SshKeyProvider } from "../src/SshKey.ts";
import {
  bootstrapRemote,
  deployRegistration,
  registrationOf,
  writeRegistration,
  type DokployKey,
  type Registration,
  type RegisteredIds,
} from "./bootstrapRemote.ts";
import { bareHost, fakeServer, readyHost } from "./fakeServer.ts";
import type { RemoteRecord } from "./guard.ts";
import { isTestKey } from "./live/testRows.ts";
import { ed25519Pair } from "./sshKeyPair.ts";

// The remote bootstrap: the registration deployed against a fake Dokploy
// with its state on disk, the record write, and the whole run against a
// fake panel with the deploy replaced.

const FAKE_KEY = "alchemy-test-bootstrap-remote-key";
const MARKER = "alchemy-dokploy-test-bootstrap-remote";
const ADDRESS = "192.0.2.20";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "alchemy-test-bootstrap-remote-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true });
});

const record = (change: Partial<RemoteRecord> = {}): RemoteRecord => ({
  origin: "http://127.0.0.1:1",
  organizationId: "org-1",
  hetznerServerId: 42,
  address: ADDRESS,
  sshHostKeyFingerprint: "SHA256:alchemy-test-first",
  createdAt: "2026-12-05T10:00:00+00:00",
  ...change,
});

/** A fresh file under the test directory holding `value` as JSON. */
let files = 0;
const recordFile = (value: unknown) => {
  const path = join(dir, `remote-${++files}.json`);
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  return path;
};

describe("registrationOf", () => {
  it("gives the same machine the same stage and names, and a rebuilt or new one others", () => {
    const first = registrationOf(record(), "test");
    expect(first).toEqual({
      stage: expect.stringMatching(/^test-[0-9a-f]{12}$/),
      name: expect.stringMatching(/^dokploy-test-remote-[0-9a-f]{12}$/),
      address: ADDRESS,
    });
    expect(registrationOf(record({ serverId: "s", nodeId: "n" }), "test")).toEqual(first);
    for (const change of [
      { sshHostKeyFingerprint: "SHA256:alchemy-test-rebuilt" },
      { hetznerServerId: 43 },
      { address: "192.0.2.21" },
      { organizationId: "org-2" },
      { origin: "http://127.0.0.1:2" },
    ]) {
      const other = registrationOf(record(change), "test");
      expect(other.stage).not.toBe(first.stage);
      expect(other.name).not.toBe(first.name);
    }
    expect(registrationOf(record(), "spare").stage).toMatch(/^spare-/);
  });

  it("names a key the live sweep never takes for a test's, even with nothing using it", () => {
    const { name } = registrationOf(record(), "test");
    const key = { sshKeyId: "key1", name, description: null, publicKey: "", createdAt: "" };
    const inventory = { applications: [], composes: [], servers: [] } as never;
    expect(isTestKey(key as never, inventory)).toBe(false);
  });
});

describe("writeRegistration", () => {
  const ids = { serverId: "server-1", nodeId: "node1abc" };

  it("adds the ids, keeps every other field and writes mode 600", () => {
    const path = recordFile({ ...record(), extra: "kept" });
    writeFileSync(`${path}.new`, "left by a run that died", { mode: 0o644 });
    expect(writeRegistration(path, record(), ids)).toEqual({ ...record(), extra: "kept", ...ids });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...record(), extra: "kept", ...ids });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((name) => name.endsWith(".new"))).toEqual([]);
  });

  it("replaces ids already recorded", () => {
    const path = recordFile({ ...record(), serverId: "old", nodeId: "old" });
    writeRegistration(path, record(), ids);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(ids);
  });

  it("writes only the two ids it is given", () => {
    const path = recordFile(record());
    const extra = { ...ids, publicKey: "ssh-ed25519 AAAA alchemy-test" } as RegisteredIds;
    writeRegistration(path, record(), extra);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8"))).sort()).toEqual(
      [...Object.keys(record()), "serverId", "nodeId"].sort(),
    );
  });

  it.each([
    ["no address", { ...record(), address: undefined }],
    ["no host key fingerprint", { ...record(), sshHostKeyFingerprint: undefined }],
  ])("refuses a record with %s and leaves it", (_, value) => {
    const path = recordFile(value);
    const before = readFileSync(path, "utf8");
    expect(() => writeRegistration(path, record(), ids)).toThrow(/is incomplete/);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("refuses a record that now describes another machine", () => {
    const path = recordFile(record({ sshHostKeyFingerprint: "SHA256:alchemy-test-rebuilt" }));
    expect(() => writeRegistration(path, record(), ids)).toThrow(/another machine/);
    expect(JSON.parse(readFileSync(path, "utf8")).serverId).toBeUndefined();
  });

  it.each([
    ["a key line as the node id", { serverId: "server-1", nodeId: "ssh-ed25519 AAAA" }],
    ["an empty server id", { serverId: "", nodeId: "node1abc" }],
  ])("refuses %s", (_, value) => {
    const path = recordFile(record());
    expect(() => writeRegistration(path, record(), value)).toThrow(/server id and a node id/);
    expect(JSON.parse(readFileSync(path, "utf8")).nodeId).toBeUndefined();
  });
});

describe("deployRegistration", () => {
  const fake = fakeServer();
  const layer = () =>
    Layer.effect(Providers, Provider.collection([SshKey, Server])).pipe(
      Layer.provide(Layer.mergeAll(SshKeyProvider(), ServerProvider())),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(fake.layer),
    );
  const pair = ed25519Pair();
  const key: DokployKey = { privateKey: Redacted.make(pair.privateKey), publicKey: pair.publicKey };
  /** One state store, kept across deploys as the local store keeps it on disk. */
  const store = () => Layer.succeed(State.State, State.InMemoryService({}));
  const deploy = (registration: Registration, state: Layer.Layer<State.State>) =>
    deployRegistration(registration, key, { providers: layer() as never, state });
  const writes = () =>
    fake.sent
      .filter((call) => /\.(create|update|remove|setup|generate)$/.test(call.procedure))
      .map((call) => call.procedure);

  beforeEach(() => {
    fake.reset();
    fake.hosts.set(ADDRESS, readyHost("node1abc"));
  });

  it("registers the key and the server, and sends nothing the second time", async () => {
    const state = store();
    const registration = registrationOf(record(), "test");
    expect(await deploy(registration, state)).toEqual({
      serverId: "server1",
      nodeId: "node1abc",
    });
    expect(writes()).toEqual(["sshKey.create", "sshKey.update", "server.create", "server.update"]);
    expect([...fake.keys.values()]).toEqual([
      expect.objectContaining({ name: registration.name, publicKey: pair.publicKey }),
    ]);
    expect([...fake.servers.values()]).toEqual([
      expect.objectContaining({
        name: registration.name,
        ipAddress: ADDRESS,
        sshKeyId: [...fake.keys.keys()][0],
        enableDockerCleanup: false,
      }),
    ]);

    fake.sent.length = 0;
    expect(await deploy(registration, state)).toEqual({
      serverId: "server1",
      nodeId: "node1abc",
    });
    expect(writes()).toEqual([]);
  });

  it("registers a rebuilt machine as a new server and leaves the first", async () => {
    const state = store();
    await deploy(registrationOf(record(), "test"), state);
    fake.hosts.set(ADDRESS, readyHost("node2def"));
    fake.sent.length = 0;
    const rebuilt = registrationOf(
      record({ sshHostKeyFingerprint: "SHA256:alchemy-test-rebuilt" }),
      "test",
    );
    expect(await deploy(rebuilt, state)).toEqual({ serverId: "server2", nodeId: "node2def" });
    expect(writes()).toEqual(["sshKey.create", "sshKey.update", "server.create", "server.update"]);
    expect([...fake.servers.keys()].sort()).toEqual(["server1", "server2"]);
  });

  it("keeps a registration a bare host fails, and finishes it once the host is set up", async () => {
    const state = store();
    const registration = registrationOf(record(), "test");
    fake.hosts.set(ADDRESS, bareHost());
    await expect(deploy(registration, state)).rejects.toMatchObject({
      _tag: "Dokploy.ServerNotVerified",
      reason: "requirements",
    });
    fake.hosts.set(ADDRESS, readyHost("node1abc"));
    expect(await deploy(registration, state)).toEqual({
      serverId: "server1",
      nodeId: "node1abc",
    });
    expect(fake.servers.size).toBe(1);
    expect(fake.serverWrites().filter((write) => write === "server.create")).toHaveLength(1);
  });
});

describe("bootstrapRemote", () => {
  let answers: Record<string, unknown>;
  let asked: Array<string>;
  let origin: string;
  let panel: HttpServer;
  let deployed: Array<Registration>;
  let deployAnswer: () => Promise<RegisteredIds>;
  const pair = ed25519Pair();

  beforeAll(async () => {
    panel = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://fake");
      const operation = url.pathname.replace(/^\/api\//, "");
      asked.push(operation);
      const answer = answers[operation];
      const body = typeof answer === "function" ? answer(url) : answer;
      const ok = request.headers["x-api-key"] === FAKE_KEY && body !== undefined;
      response
        .writeHead(ok ? 200 : 404, { "content-type": "application/json" })
        .end(JSON.stringify(ok ? body : { message: "not found" }));
    });
    await new Promise<void>((done) => panel.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(panel.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    panel.closeAllConnections();
    await new Promise((done) => panel.close(done));
  });

  /** A panel that holds server `server-1` at {@link ADDRESS}, whose Swarm is node `node-1`. */
  beforeEach(() => {
    asked = [];
    deployed = [];
    deployAnswer = async () => ({ serverId: "server-1", nodeId: "node-1" });
    answers = {
      "user.get": { organizationId: "org-1" },
      "organization.one": { name: MARKER },
      "settings.getDokployVersion": "v0.31.12",
      "settings.getIp": "192.0.2.1",
      "server.one": (url: URL) =>
        url.searchParams.get("serverId") === "server-1"
          ? { serverId: "server-1", organizationId: "org-1", ipAddress: ADDRESS }
          : undefined,
      "cluster.getNodes": (url: URL) =>
        url.searchParams.get("serverId") === "server-1" ? [{ ID: "node-1" }] : undefined,
    };
  });

  const setUp = (remote: unknown, options: { keyFile?: boolean } = {}) => {
    const base = mkdtempSync(join(dir, "run-"));
    const recordPath = join(base, "target.json");
    writeFileSync(
      recordPath,
      JSON.stringify({
        origin,
        organizationId: "org-1",
        marker: MARKER,
        dokployVersion: "v0.31.12",
      }),
    );
    const remoteRecordPath = join(base, "remote.json");
    writeFileSync(remoteRecordPath, JSON.stringify(remote), { mode: 0o600 });
    const keyPath = join(base, "dokploy_ed25519");
    if (options.keyFile !== false) {
      writeFileSync(keyPath, pair.privateKey, { mode: 0o600 });
      writeFileSync(`${keyPath}.pub`, `${pair.publicKey} alchemy-test\n`);
    }
    const said: Array<string> = [];
    const run = () =>
      bootstrapRemote({
        url: origin,
        apiKey: FAKE_KEY,
        recordPath,
        remoteRecordPath,
        keyPath,
        instance: "test",
        deploy: (registration, key) => {
          deployed.push(registration);
          expect(Redacted.value(key.privateKey)).toBe(pair.privateKey);
          expect(key.publicKey).toBe(`${pair.publicKey} alchemy-test`);
          return deployAnswer();
        },
        say: (line) => said.push(line),
      });
    const saved = () => readFileSync(remoteRecordPath, "utf8");
    return { run, saved, said };
  };

  const remote = (change: Partial<RemoteRecord> = {}) => record({ origin, ...change });

  it("does nothing when the recorded ids pass the remote check", async () => {
    const { run, saved } = setUp(remote({ serverId: "server-1", nodeId: "node-1" }));
    const before = saved();
    expect(await run()).toMatchObject({ serverId: "server-1", nodeId: "node-1" });
    expect(deployed).toEqual([]);
    expect(saved()).toBe(before);
  });

  it("registers a server the record has no ids for, records them and passes the check", async () => {
    const { run, saved } = setUp(remote());
    expect(await run()).toMatchObject({ serverId: "server-1", nodeId: "node-1" });
    expect(deployed).toEqual([registrationOf(remote(), "test")]);
    expect(JSON.parse(saved())).toEqual({ ...remote(), serverId: "server-1", nodeId: "node-1" });
    expect(saved()).not.toContain(pair.privateKey.split("\n")[1]);
    expect(saved()).not.toContain(pair.publicKey);
    expect(asked.slice(-2)).toEqual(["server.one", "cluster.getNodes"]);
  });

  it("deploys again when the recorded ids are stale, and records the ones it returns", async () => {
    const { run, saved, said } = setUp(remote({ serverId: "server-1", nodeId: "node-0" }));
    expect(await run()).toMatchObject({ nodeId: "node-1" });
    expect(deployed).toHaveLength(1);
    expect(JSON.parse(saved()).nodeId).toBe("node-1");
    expect(said.join("\n")).toContain("does not list the recorded node");
  });

  it("refuses the panel's own address before it deploys", async () => {
    answers["settings.getIp"] = ADDRESS;
    const { run, saved } = setUp(remote());
    const before = saved();
    await expect(run()).rejects.toThrow(/is the panel's own/);
    expect(deployed).toEqual([]);
    expect(saved()).toBe(before);
  });

  it("refuses a record for another panel before it deploys", async () => {
    const { run } = setUp(remote({ origin: "http://127.0.0.1:1" }));
    await expect(run()).rejects.toThrow(/belongs to the panel at/);
    expect(deployed).toEqual([]);
  });

  it("refuses without the key pair before it deploys", async () => {
    const { run } = setUp(remote(), { keyFile: false });
    await expect(run()).rejects.toThrow(/key pair .* cannot be read/);
    expect(deployed).toEqual([]);
  });

  it("leaves the record when the deploy fails", async () => {
    deployAnswer = () => Promise.reject(new Error("not verified"));
    const { run, saved } = setUp(remote());
    const before = saved();
    await expect(run()).rejects.toThrow("not verified");
    expect(saved()).toBe(before);
  });

  it("fails when the ids it records do not pass the remote check", async () => {
    deployAnswer = async () => ({ serverId: "server-1", nodeId: "node-9" });
    const { run } = setUp(remote());
    await expect(run()).rejects.toThrow(/does not list the recorded node/);
  });
});
