import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest";
import {
  assertRemoteTarget,
  assertRemoteWitness,
  REMOTE_VOLUME_WITNESS,
  type RemoteRecord,
} from "./guard.ts";

const FAKE_KEY = "alchemy-test-remote-guard-key";
const MARKER = "alchemy-dokploy-test-remote-guard";

/** What the fake panel answers, per operation, and which it was asked. */
let answers: Record<string, unknown>;
let asked: Array<string>;
let origin: string;
let server: Server;
let dir: string;

const fakePanel = () => ({
  "user.get": { organizationId: "org-1" },
  "organization.one": { name: MARKER },
  "settings.getDokployVersion": "v0.31.12",
  "settings.getIp": "192.0.2.1",
  "server.one": { serverId: "server-1", organizationId: "org-1", ipAddress: "192.0.2.20" },
  "cluster.getNodes": [{ ID: "node-1" }],
});

const remote = (): RemoteRecord => ({
  origin,
  organizationId: "org-1",
  hetznerServerId: 42,
  address: "192.0.2.20",
  sshHostKeyFingerprint: "SHA256:alchemy-test",
  serverId: "server-1",
  nodeId: "node-1",
  createdAt: "2026-12-04T10:00:00+00:00",
});

const paths = (record: unknown) => {
  const targetPath = join(dir, "target.json");
  writeFileSync(
    targetPath,
    JSON.stringify({ origin, organizationId: "org-1", marker: MARKER, dokployVersion: "v0.31.12" }),
  );
  const remotePath = join(dir, "remote.json");
  if (record === null) rmSync(remotePath, { force: true });
  else writeFileSync(remotePath, JSON.stringify(record));
  return { recordPath: targetPath, remoteRecordPath: remotePath };
};

const check = (record: unknown = remote()) =>
  assertRemoteTarget({ url: origin, apiKey: FAKE_KEY, ...paths(record) });

const refusal = (record: unknown = remote()) =>
  check(record).then(
    () => "accepted",
    (error: unknown) => {
      expect(error).toMatchObject({ _tag: "TestTargetRefused" });
      return (error as Error).message;
    },
  );

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "alchemy-test-remote-guard-"));
  server = createServer((request, response) => {
    const operation = new URL(request.url ?? "/", "http://fake").pathname.replace(/^\/api\//, "");
    asked.push(operation);
    const ok = request.headers["x-api-key"] === FAKE_KEY && operation in answers;
    response
      .writeHead(ok ? 200 : 404, { "content-type": "application/json" })
      .end(JSON.stringify(ok ? answers[operation] : { message: "not found" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(dir, { recursive: true });
});

beforeEach(() => {
  answers = fakePanel();
  asked = [];
});

describe("assertRemoteWitness", () => {
  const witnessed = () =>
    assertRemoteWitness({ url: origin, apiKey: FAKE_KEY, ...paths(remote()) }).then(
      () => "accepted",
      (error: unknown) => {
        expect(error).toMatchObject({ _tag: "TestTargetRefused" });
        return (error as Error).message;
      },
    );

  it("accepts a server whose volume listing shows the labelled witness", async () => {
    answers["dockerVolume.getVolumes"] = [
      { Name: "other", Labels: "" },
      { Name: REMOTE_VOLUME_WITNESS, Labels: "a=b,alchemy-dokploy.test-witness=true" },
    ];
    expect(await witnessed()).toBe("accepted");
  });

  it("refuses a listing without the labelled witness, as Dokploy answers a failed one", async () => {
    for (const listing of [
      [],
      [{ Name: "other" }],
      [{ Name: REMOTE_VOLUME_WITNESS }],
      [{ Name: REMOTE_VOLUME_WITNESS, Labels: "alchemy-dokploy.test-witness=false" }],
    ]) {
      answers["dockerVolume.getVolumes"] = listing;
      expect(await witnessed()).toContain("infra/remote-witness.sh");
    }
  });
});

describe("assertRemoteTarget", () => {
  it("accepts the recorded server and returns its record", async () => {
    expect(await check()).toEqual(remote());
    expect(asked).toEqual([
      "user.get",
      "organization.one",
      "settings.getDokployVersion",
      "settings.getIp",
      "server.one",
      "cluster.getNodes",
    ]);
  });

  it("stops before checking a remote server if the panel release changed", async () => {
    answers["settings.getDokployVersion"] = "v0.31.4";
    expect(await refusal()).toContain("panel version differs");
    expect(asked).not.toContain("server.one");
  });

  it("refuses a different release even when the bootstrap record matches", async () => {
    await expect(
      assertRemoteTarget({
        url: origin,
        apiKey: FAKE_KEY,
        ...paths(remote()),
        expectedVersion: "v0.31.7",
      }),
    ).rejects.toThrow("expected Dokploy v0.31.7, found v0.31.12");
    expect(asked).not.toContain("server.one");
  });

  it("refuses a missing record before sending any request", async () => {
    expect(await refusal(null)).toContain("there is no remote record");
    expect(asked).toEqual([]);
  });

  it.each([
    ["no address", { address: undefined }],
    ["a Hetzner id that is not a number", { hetznerServerId: "42" }],
    ["an empty server id", { serverId: "" }],
  ])("refuses a record with %s before sending any request", async (_, change) => {
    expect(await refusal({ ...remote(), ...change })).toContain("is incomplete");
    expect(asked).toEqual([]);
  });

  it("refuses a record for another panel", async () => {
    expect(await refusal({ ...remote(), origin: "http://127.0.0.1:1" })).toContain(
      "belongs to the panel at http://127.0.0.1:1",
    );
  });

  it("refuses a record for another organization", async () => {
    expect(await refusal({ ...remote(), organizationId: "org-2" })).toContain(
      "belongs to another organization",
    );
  });

  it.each(["serverId", "nodeId"])("refuses a record without %s", async (key) => {
    expect(await refusal({ ...remote(), [key]: undefined })).toContain(
      "no Dokploy server id or Swarm node id",
    );
    expect(asked).not.toContain("server.one");
  });

  it("refuses when the panel does not report its own address", async () => {
    answers["settings.getIp"] = "";
    expect(await refusal()).toContain("does not report its own address");
  });

  it("refuses the panel's own address", async () => {
    answers["settings.getIp"] = "192.0.2.20";
    expect(await refusal()).toContain("192.0.2.20 is the panel's own");
    expect(asked).not.toContain("server.one");
  });

  it("refuses a server Dokploy reports in another organization", async () => {
    answers["server.one"] = { ...fakePanel()["server.one"], organizationId: "org-2" };
    expect(await refusal()).toContain("in another organization");
    expect(asked).not.toContain("cluster.getNodes");
  });

  it("refuses a server Dokploy reports at another address", async () => {
    answers["server.one"] = { ...fakePanel()["server.one"], ipAddress: "192.0.2.21" };
    expect(await refusal()).toContain("at another address than 192.0.2.20");
    expect(asked).not.toContain("cluster.getNodes");
  });

  it("refuses a server Dokploy does not find", async () => {
    delete answers["server.one"];
    expect(await refusal()).toContain("server.one answered 404");
  });

  it.each([
    ["another node", [{ ID: "node-2" }]],
    ["no node", []],
    ["no list", {}],
  ])("refuses a Swarm that lists %s", async (_, nodes) => {
    answers["cluster.getNodes"] = nodes;
    expect(await refusal()).toContain("does not list the recorded node");
  });

  it("refuses when the panel is not the recorded one", async () => {
    answers["organization.one"] = { name: "alchemy-test-other" };
    expect(await refusal()).toContain("does not carry the recorded marker");
    expect(asked).not.toContain("server.one");
  });
});
