import { describe, expect, it } from "@effect/vitest";
import type { Exchange } from "../probes/lib.ts";
import {
  DISRUPT_FLAG,
  FINGERPRINT,
  GateBook,
  OTHER_IPV4,
  OTHER_IPV6,
  PANEL_ADDRESS,
  PRIVATE_KEY,
  PUBLIC_KEY,
  REMOTE_ADDRESS,
  REMOTE_PREFIX,
  disruptAllowed,
  emptyOwned,
  gateStatus,
  makeRedactor,
  remoteFixtureText,
  remoteTargetRefusal,
  verdictOf,
  writeRefusal,
} from "../probes/remote-lib.ts";

// Documentation ranges: 198.51.100.0/24 and 203.0.113.0/24 count as public here.
const REMOTE = "198.51.100.7";
const PANEL = "203.0.113.9";
const ORIGIN = "http://127.0.0.1:13000";
const ORG = "org-alchemy-test";
const KEY_DATA = "AAAAC3NzaC1lZDI1NTE5AAAAIAlchemyTestRemoteProbeKeyMadeUp0123456789";
const PUBLIC_LINE = `ssh-ed25519 ${KEY_DATA} alchemy-test`;
const PRIVATE_PEM = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAAalchemytestmadeup",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const FINGERPRINT_TEXT = `SHA256:${"A".repeat(43)}`;

const redact = makeRedactor({ remote: REMOTE, panel: PANEL });

describe("remoteTargetRefusal", () => {
  const input = (overrides: {
    address?: string;
    origin?: string;
    org?: string;
    panel?: unknown;
  }) => ({
    remote: {
      origin: overrides.origin ?? ORIGIN,
      organizationId: overrides.org ?? ORG,
      address: overrides.address ?? REMOTE,
    },
    target: { origin: ORIGIN, organizationId: ORG },
    panelAddress: "panel" in overrides ? overrides.panel : PANEL,
  });

  it("accepts a record of this panel and organization at another public address", () => {
    expect(remoteTargetRefusal(input({}))).toBeUndefined();
  });

  it("refuses a record of another panel or organization", () => {
    expect(remoteTargetRefusal(input({ origin: "http://127.0.0.1:14000" }))).toMatch(
      /another panel/,
    );
    expect(remoteTargetRefusal(input({ org: "org-other" }))).toMatch(/another organization/);
  });

  it("refuses an address that is not public IPv4", () => {
    for (const address of [
      "127.0.0.1",
      "0.0.0.0",
      "192.0.2.4",
      "300.1.1.1",
      "remote.invalid",
      "::1",
    ]) {
      expect(remoteTargetRefusal(input({ address }))).toMatch(/not a public IPv4/);
    }
  });

  it("refuses the panel's own address, or a panel that does not report one", () => {
    expect(remoteTargetRefusal(input({ panel: REMOTE }))).toMatch(/panel's own/);
    expect(remoteTargetRefusal(input({ panel: "" }))).toMatch(/does not report/);
    expect(remoteTargetRefusal(input({ panel: undefined }))).toMatch(/does not report/);
  });
});

describe("makeRedactor", () => {
  it("replaces both addresses with placeholders that tell them apart", () => {
    expect(redact(`ssh root@${REMOTE} from ${PANEL}`)).toBe(
      `ssh root@${REMOTE_ADDRESS} from ${PANEL_ADDRESS}`,
    );
  });

  it("replaces other addresses but keeps loopback, unspecified and documentation ones", () => {
    expect(redact("10.0.1.5 and 172.18.0.3:8080")).toBe(`${OTHER_IPV4} and ${OTHER_IPV4}:8080`);
    expect(redact("127.0.0.1 0.0.0.0 192.0.2.10")).toBe("127.0.0.1 0.0.0.0 192.0.2.10");
    expect(redact("2a01:4f8:c17:1::1 and ::1 and ::")).toBe(`${OTHER_IPV6} and ::1 and ::`);
  });

  it("leaves versions, times and longer dotted numbers alone", () => {
    const text = "Docker 28.5.0 at 12:34:56, build 1.2.3.4.5";
    expect(redact(text)).toBe(text);
  });

  it("removes keys and fingerprints, in plain text and in JSON", () => {
    const text = `${PRIVATE_PEM} ${PUBLIC_LINE} ${KEY_DATA} ${FINGERPRINT_TEXT}`;
    const plain = redact(text);
    expect(plain).toBe(`${PRIVATE_KEY} ${PUBLIC_KEY} alchemy-test ${PUBLIC_KEY} ${FINGERPRINT}`);
    const json = redact(JSON.stringify({ text, address: REMOTE }));
    expect(json).not.toContain(KEY_DATA);
    expect(json).not.toContain("BEGIN OPENSSH");
    expect(json).not.toContain(REMOTE);
    expect(JSON.parse(json)).toEqual({ text: plain, address: REMOTE_ADDRESS });
  });

  it("removes a security key whose type and key JSON separates with an escaped newline", () => {
    const skData = "AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAlchemyTestMadeUp";
    const json = redact(JSON.stringify({ key: `sk-ssh-ed25519@openssh.com\n${skData}` }));
    expect(json).not.toContain(skData);
    expect(JSON.parse(json)).toEqual({ key: PUBLIC_KEY });
  });
});

describe("remoteFixtureText", () => {
  const exchange: Exchange = {
    operation: "server.one",
    method: "GET",
    path: "/api/server.one",
    request: { serverId: "srv-1", note: `at ${REMOTE}` },
    status: 200,
    contentType: "application/json",
    bodyBytes: 120,
    emptyBody: false,
    body: {
      serverId: "srv-1",
      ipAddress: REMOTE,
      sshKey: { publicKey: PUBLIC_LINE },
      metricsToken: "tok",
    },
  };

  it("keeps only the listed paths, types the rest, and redacts the request and sample", () => {
    const text = remoteFixtureText(exchange, ["$.serverId", "$.ipAddress"], redact, "variant");
    const fixture = JSON.parse(text) as Record<string, unknown>;
    expect(fixture.variant).toBe("variant");
    expect(fixture.sample).toEqual({ serverId: "srv-1", ipAddress: REMOTE_ADDRESS });
    expect(fixture.request).toEqual({ serverId: "srv-1", note: `at ${REMOTE_ADDRESS}` });
    expect(text).not.toContain(REMOTE);
    expect(text).not.toContain(KEY_DATA);
    expect(text).not.toContain('tok"');
    expect(fixture.fields).toMatchObject({ "$.metricsToken": "string" });
  });
});

describe("writeRefusal", () => {
  const owned = emptyOwned(REMOTE);
  owned.ids.serverId.add("srv-ours");
  owned.ids.applicationId.add("app-ours");
  const server = {
    name: `${REMOTE_PREFIX}main`,
    ipAddress: REMOTE,
    serverType: "deploy",
    enableDockerCleanup: false,
  };

  it("refuses an operation that is not on the list", () => {
    expect(writeRefusal("settings.cleanAll", {}, owned)).toMatch(/not on this script's list/);
    expect(writeRefusal("server.update", { serverId: "srv-ours" }, owned)).toMatch(/not on/);
  });

  it("refuses an id this run did not create, and a name without the prefix", () => {
    expect(writeRefusal("server.remove", { serverId: "srv-other" }, owned)).toMatch(
      /serverId was not created/,
    );
    expect(writeRefusal("application.deploy", { applicationId: 7 }, owned)).toMatch(
      /applicationId/,
    );
    expect(writeRefusal("project.create", { name: "prod" }, owned)).toMatch(/does not start with/);
    expect(writeRefusal("server.remove", { serverId: "srv-ours" }, owned)).toBeUndefined();
    expect(
      writeRefusal("application.deploy", { applicationId: "app-ours" }, owned),
    ).toBeUndefined();
  });

  it("creates a server only as a deploy server at the remote's address with cleanup off", () => {
    expect(writeRefusal("server.create", server, owned)).toBeUndefined();
    expect(writeRefusal("server.create", { ...server, ipAddress: PANEL }, owned)).toMatch(
      /another address/,
    );
    expect(writeRefusal("server.create", { ...server, serverType: "build" }, owned)).toMatch(
      /deploy server/,
    );
    expect(writeRefusal("server.create", { ...server, enableDockerCleanup: true }, owned)).toMatch(
      /cleanup/,
    );
  });

  it("creates a domain only on an .invalid host without HTTPS", () => {
    const domain = { applicationId: "app-ours", host: `${REMOTE_PREFIX}a.invalid`, https: false };
    expect(writeRefusal("domain.create", domain, owned)).toBeUndefined();
    expect(writeRefusal("domain.create", { ...domain, host: "example.com" }, owned)).toMatch(
      /\.invalid/,
    );
    expect(
      writeRefusal("domain.create", { ...domain, host: "a.invalid.example.com" }, owned),
    ).toMatch(/\.invalid/);
    expect(writeRefusal("domain.create", { ...domain, https: true }, owned)).toMatch(/HTTPS/);
  });

  it("stops and starts only the remote's Traefik", () => {
    const traefik = { containerId: "dokploy-traefik", serverId: "srv-ours" };
    expect(writeRefusal("docker.stopContainer", traefik, owned)).toBeUndefined();
    expect(writeRefusal("docker.startContainer", traefik, owned)).toBeUndefined();
    expect(writeRefusal("docker.stopContainer", { containerId: "dokploy-traefik" }, owned)).toMatch(
      /Traefik/,
    );
    expect(
      writeRefusal("docker.stopContainer", { ...traefik, containerId: "dokploy" }, owned),
    ).toMatch(/Traefik/);
  });

  it("creates a schedule only as a disabled script on a server of its own", () => {
    const schedule = {
      name: `${REMOTE_PREFIX}s`,
      scheduleType: "server",
      serverId: "srv-ours",
      enabled: false,
    };
    expect(writeRefusal("schedule.create", schedule, owned)).toBeUndefined();
    expect(writeRefusal("schedule.create", { ...schedule, enabled: true }, owned)).toMatch(
      /disabled/,
    );
    expect(
      writeRefusal("schedule.create", { ...schedule, scheduleType: "dokploy-server" }, owned),
    ).toMatch(/disabled/);
    const { serverId: _, ...withoutServer } = schedule;
    expect(writeRefusal("schedule.create", withoutServer, owned)).toMatch(/disabled/);
  });
});

describe("disruptAllowed", () => {
  it("is on only when the flag is exactly 1", () => {
    expect(disruptAllowed({ [DISRUPT_FLAG]: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes"]) {
      expect(disruptAllowed({ [DISRUPT_FLAG]: value })).toBe(false);
    }
  });
});

describe("gate bookkeeping", () => {
  it("derives a verdict from the checks", () => {
    expect(verdictOf([])).toBe("observed");
    expect(verdictOf([true, true])).toBe("confirmed");
    expect(verdictOf([true, false])).toBe("partly");
    expect(verdictOf([false, false])).toBe("refuted");
  });

  it("derives a gate's status from its findings, skips and failures", () => {
    expect(gateStatus(0, 0, 0)).toBe("not run");
    expect(gateStatus(2, 0, 0)).toBe("answered");
    expect(gateStatus(1, 1, 0)).toBe("partly answered");
    expect(gateStatus(0, 1, 0)).toBe("skipped");
    expect(gateStatus(3, 0, 1)).toBe("failed");
  });

  it("records findings, skips and failed steps per gate, redacted", async () => {
    const book = new GateBook(redact);
    book.find("G1", "setup", `setup of ${REMOTE}`, [true], `log names ${PANEL} and ${PUBLIC_LINE}`);
    book.skipDisruptive("G2", "reads with SSH cut");
    const value = await book.step("G4", "deletes", async () => {
      throw new Error(`ssh to ${REMOTE} timed out`);
    });
    const kept = await book.step("G5", "deploy", async () => 42);
    expect(value).toBeUndefined();
    expect(kept).toBe(42);
    const report = book.report();
    expect(report.map((item) => [item.gate, item.status])).toEqual([
      ["G1", "answered"],
      ["G2", "skipped"],
      ["G3", "not run"],
      ["G4", "failed"],
      ["G5", "not run"],
      ["G6", "not run"],
      ["G7", "not run"],
      ["G8", "not run"],
    ]);
    const text = JSON.stringify(report);
    expect(text).not.toContain(REMOTE);
    expect(text).not.toContain(PANEL);
    expect(text).not.toContain(KEY_DATA);
    expect(report[0]?.findings[0]).toMatchObject({
      claim: `setup of ${REMOTE_ADDRESS}`,
      verdict: "confirmed",
    });
    expect(report[1]?.skips[0]?.reason).toContain(`${DISRUPT_FLAG}=1`);
    expect(report[3]?.failures[0]?.error).toBe(`ssh to ${REMOTE_ADDRESS} timed out`);
  });
});
