import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import type { Exchange } from "../probes/lib.ts";
import {
  DISRUPT_FLAG,
  ERROR_PATHS,
  FINGERPRINT,
  GateBook,
  type Notes,
  OTHER_IPV4,
  OTHER_IPV6,
  PANEL_ADDRESS,
  PRIVATE_KEY,
  PUBLIC_KEY,
  REMOTE_ADDRESS,
  REMOTE_PREFIX,
  blockStateOf,
  composeDeleteRefusal,
  disruptAllowed,
  emptyOwned,
  gateStatus,
  identityFileText,
  identityRefusal,
  isPublicIpv4,
  keptErrorText,
  keyscanFingerprints,
  knownPrefix,
  makeRedactor,
  parseIdentity,
  probeError,
  projectValidation,
  registrationRefusal,
  remoteFixtureText,
  remoteResultsText,
  remoteTargetRefusal,
  rowIdentityRefusal,
  safeError,
  safeErrorText,
  safeName,
  setupLogSlug,
  setupNameRefusal,
  verdictOf,
  writeRefusal,
} from "../probes/remote-lib.ts";

// Made-up public addresses: the documentation ranges are refused as not public.
const REMOTE = "45.33.0.7";
const PANEL = "46.4.0.9";
const PANEL_HOST = "46.4.0.10";
const ORIGIN = "http://127.0.0.1:13000";
const ORG = "org-alchemy-test";
const KEY_DATA = "AAAAC3NzaC1lZDI1NTE5AAAAIAlchemyTestRemoteProbeKeyMadeUp0123456789";
const PUBLIC_LINE = `ssh-ed25519 ${KEY_DATA} alchemy-test`;
const PRIVATE_PEM = [
  "-----BEGIN OPENSSH PRIVATE KEY-----",
  "b3BlbnNzaC1rZXktdjEAAAAAalchemytestmadeup",
  "-----END OPENSSH PRIVATE KEY-----",
].join("\n");
const fingerprintOf = (data: string) =>
  `SHA256:${createHash("sha256").update(Buffer.from(data, "base64")).digest("base64").replace(/=+$/, "")}`;
const HOST_KEY = fingerprintOf(KEY_DATA);
const TOKEN_TEXT = "tok_AlchemyTestMadeUpToken0123456789";
/** Error text as a command might produce it: an address, a key, a fingerprint and a token. */
const COMMAND_ERROR = `SSH connection error: ${REMOTE}:22 offered ${PUBLIC_LINE} (${HOST_KEY}) with ${TOKEN_TEXT}`;

const redact = makeRedactor({ remote: REMOTE, panel: [PANEL, PANEL_HOST] });
const expectClean = (text: string) => {
  for (const secret of [
    REMOTE,
    PANEL,
    PANEL_HOST,
    KEY_DATA,
    HOST_KEY,
    TOKEN_TEXT,
    "BEGIN OPENSSH",
  ]) {
    expect(text).not.toContain(secret);
  }
};

describe("isPublicIpv4", () => {
  it("accepts public addresses", () => {
    expect(isPublicIpv4(REMOTE)).toBe(true);
    expect(isPublicIpv4("8.8.8.8")).toBe(true);
  });

  it("refuses private, loopback, link-local, shared, documentation and reserved ranges", () => {
    for (const address of [
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "127.0.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.254",
      "192.0.2.4",
      "198.51.100.7",
      "203.0.113.9",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPublicIpv4(address), address).toBe(false);
    }
  });

  it("refuses what is not a dotted IPv4 address", () => {
    for (const address of ["300.1.1.1", "1.2.3", "remote.invalid", "::1", " 45.33.0.7"]) {
      expect(isPublicIpv4(address), address).toBe(false);
    }
  });
});

describe("remoteTargetRefusal", () => {
  const input = (overrides: {
    address?: string;
    origin?: string;
    org?: string;
    panel?: unknown;
    panelHost?: string | undefined;
    scanned?: ReadonlyArray<string>;
  }) => ({
    remote: {
      origin: overrides.origin ?? ORIGIN,
      organizationId: overrides.org ?? ORG,
      address: overrides.address ?? REMOTE,
      sshHostKeyFingerprint: HOST_KEY,
    },
    target: { origin: ORIGIN, organizationId: ORG },
    panelAddress: "panel" in overrides ? overrides.panel : PANEL,
    panelHost: "panelHost" in overrides ? overrides.panelHost : PANEL_HOST,
    scannedFingerprints: overrides.scanned ?? [HOST_KEY],
  });

  it("accepts a record of this panel and organization at another public address with its host key", () => {
    expect(remoteTargetRefusal(input({}))).toBeUndefined();
  });

  it("refuses a record of another panel or organization", () => {
    expect(remoteTargetRefusal(input({ origin: "http://127.0.0.1:14000" }))).toMatch(
      /another panel/,
    );
    expect(remoteTargetRefusal(input({ org: "org-other" }))).toMatch(/another organization/);
  });

  it("refuses an address that is not public IPv4", () => {
    for (const address of ["10.0.0.5", "100.64.1.1", "169.254.1.1", "203.0.113.4", "::1"]) {
      expect(remoteTargetRefusal(input({ address }))).toMatch(/not a public IPv4/);
    }
  });

  it("refuses the panel's stored address, or a panel that does not report one", () => {
    expect(remoteTargetRefusal(input({ panel: REMOTE }))).toMatch(/panel's own/);
    expect(remoteTargetRefusal(input({ panel: "" }))).toMatch(/does not report/);
    expect(remoteTargetRefusal(input({ panel: undefined }))).toMatch(/does not report/);
  });

  it("refuses the panel host's recorded address, or none", () => {
    expect(remoteTargetRefusal(input({ panelHost: REMOTE }))).toMatch(/panel host's recorded/);
    expect(remoteTargetRefusal(input({ panelHost: undefined }))).toMatch(/cannot be read/);
    expect(remoteTargetRefusal(input({ panelHost: "panel.invalid" }))).toMatch(/cannot be read/);
  });

  it("refuses a machine that offers no host key or another one", () => {
    expect(remoteTargetRefusal(input({ scanned: [] }))).toMatch(/could not be read/);
    expect(remoteTargetRefusal(input({ scanned: [fingerprintOf("AAAAother")] }))).toMatch(
      /another host key/,
    );
  });
});

describe("registrationRefusal", () => {
  const remote = { organizationId: ORG, address: REMOTE, serverId: "srv-1", nodeId: "node-1" };
  const server = { status: 200, body: { organizationId: ORG, ipAddress: REMOTE } };
  const nodes = { status: 200, body: [{ ID: "node-1" }] };

  it("passes a bare record, and a registered one Dokploy still reports", () => {
    expect(
      registrationRefusal({
        remote: { organizationId: ORG, address: REMOTE },
        server: undefined,
        nodes: undefined,
      }),
    ).toBeUndefined();
    expect(registrationRefusal({ remote, server, nodes })).toBeUndefined();
  });

  it("refuses a record with only one id, or a row or node that does not match", () => {
    const { nodeId: _, ...onlyServer } = remote;
    expect(registrationRefusal({ remote: onlyServer, server, nodes })).toMatch(/only one/);
    expect(registrationRefusal({ remote, server: { status: 404, body: {} }, nodes })).toMatch(
      /cannot be read/,
    );
    expect(
      registrationRefusal({
        remote,
        server: { status: 200, body: { organizationId: "other", ipAddress: REMOTE } },
        nodes,
      }),
    ).toMatch(/another organization/);
    expect(
      registrationRefusal({
        remote,
        server: { status: 200, body: { organizationId: ORG, ipAddress: PANEL } },
        nodes,
      }),
    ).toMatch(/another address/);
    expect(registrationRefusal({ remote, server, nodes: { status: 500, body: {} } })).toMatch(
      /cannot be read/,
    );
    expect(
      registrationRefusal({ remote, server, nodes: { status: 200, body: [{ ID: "node-2" }] } }),
    ).toMatch(/does not list/);
  });
});

describe("rowIdentityRefusal", () => {
  const expected = {
    organizationId: ORG,
    address: REMOTE,
    username: "root",
    sshKeyId: "key-1",
    fingerprint: HOST_KEY,
  };
  const row = {
    status: 200,
    body: { organizationId: ORG, ipAddress: REMOTE, username: "root", sshKeyId: "key-1" },
  };

  it("passes this run's row on the recorded machine", () => {
    expect(rowIdentityRefusal({ row, expected, scannedFingerprints: [HOST_KEY] })).toBeUndefined();
  });

  it("refuses an unreadable or changed row, or another machine", () => {
    const changed = (patch: Record<string, unknown>) => ({
      status: 200,
      body: { ...row.body, ...patch },
    });
    expect(
      rowIdentityRefusal({
        row: { status: undefined, body: undefined },
        expected,
        scannedFingerprints: [HOST_KEY],
      }),
    ).toMatch(/cannot be read/);
    expect(
      rowIdentityRefusal({
        row: changed({ ipAddress: PANEL }),
        expected,
        scannedFingerprints: [HOST_KEY],
      }),
    ).toMatch(/another address/);
    expect(
      rowIdentityRefusal({
        row: changed({ username: "admin" }),
        expected,
        scannedFingerprints: [HOST_KEY],
      }),
    ).toMatch(/another user/);
    expect(
      rowIdentityRefusal({
        row: changed({ sshKeyId: "key-2" }),
        expected,
        scannedFingerprints: [HOST_KEY],
      }),
    ).toMatch(/another SSH key/);
    expect(
      rowIdentityRefusal({
        row: changed({ organizationId: "o" }),
        expected,
        scannedFingerprints: [HOST_KEY],
      }),
    ).toMatch(/another organization/);
    expect(rowIdentityRefusal({ row, expected, scannedFingerprints: [] })).toMatch(/host key/);
  });
});

describe("keyscanFingerprints", () => {
  it("fingerprints each key line as ssh-keygen does and skips comments and junk", () => {
    const output = [
      "# 45.33.0.7:22 SSH-2.0-OpenSSH_9.6",
      `${REMOTE} ssh-ed25519 ${KEY_DATA}`,
      "garbage",
      `${REMOTE} ssh-ed25519 not-base64!`,
      "",
    ].join("\n");
    expect(keyscanFingerprints(output)).toEqual([HOST_KEY]);
  });
});

describe("blockStateOf", () => {
  it("reads the state from the script's last line only", () => {
    expect(blockStateOf("deploying\nSSH from the panel host 1.2.3.4 to r is blocked.\n")).toBe(
      "blocked",
    );
    expect(blockStateOf("SSH from the panel host 1.2.3.4 to r is open.")).toBe("open");
    expect(blockStateOf("is open.\nerror: something else")).toBe("unknown");
    expect(blockStateOf("")).toBe("unknown");
  });
});

describe("makeRedactor", () => {
  it("replaces the remote's and every panel address with placeholders that tell them apart", () => {
    expect(redact(`ssh root@${REMOTE} from ${PANEL} and ${PANEL_HOST}`)).toBe(
      `ssh root@${REMOTE_ADDRESS} from ${PANEL_ADDRESS} and ${PANEL_ADDRESS}`,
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
    const text = `${PRIVATE_PEM} ${PUBLIC_LINE} ${KEY_DATA} ${HOST_KEY}`;
    const plain = redact(text);
    expect(plain).toBe(`${PRIVATE_KEY} ${PUBLIC_KEY} alchemy-test ${PUBLIC_KEY} ${FINGERPRINT}`);
    const json = redact(JSON.stringify({ text, address: REMOTE }));
    expectClean(json.replace(TOKEN_TEXT, ""));
    expect(JSON.parse(json)).toEqual({ text: plain, address: REMOTE_ADDRESS });
  });

  it("removes a private key cut off before its end, and short and MD5 fingerprints", () => {
    expect(redact("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXkt")).toBe(PRIVATE_KEY);
    expect(redact("SHA256:AbCdEfGh12")).toBe(FINGERPRINT);
    expect(redact("MD5:12:34:56:78:9a:bc:de:f0:12:34:56:78:9a:bc:de:f0")).toBe(FINGERPRINT);
  });

  it("removes a security key whose type and key JSON separates with an escaped newline", () => {
    const skData = "AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29tAlchemyTestMadeUp";
    const json = redact(JSON.stringify({ key: `sk-ssh-ed25519@openssh.com\n${skData}` }));
    expect(json).not.toContain(skData);
    expect(JSON.parse(json)).toEqual({ key: PUBLIC_KEY });
  });
});

describe("error summaries", () => {
  it("keeps only the known prefix a message starts with, never the text after it", () => {
    expect(knownPrefix(COMMAND_ERROR)).toBe("SSH connection error");
    expect(knownPrefix("Remote command failed with exit code 1: tok_Q7x")).toBe(
      "Remote command failed with exit code",
    );
    expect(knownPrefix("Authentication failed for root with key AAAAC3Nz...")).toBe(
      "Authentication failed",
    );
    expect(knownPrefix(`parse error near ${REMOTE}`)).toBeUndefined();
  });

  it("categorises a failure by status, code and message, and keeps no message", () => {
    expect(
      safeError({ status: 500, body: { message: COMMAND_ERROR, code: "INTERNAL_SERVER_ERROR" } }),
    ).toMatchObject({
      category: "ssh",
      status: 500,
      code: "INTERNAL_SERVER_ERROR",
      length: COMMAND_ERROR.length,
    });
    expect(
      safeError({
        status: 404,
        body: { data: { code: "NOT_FOUND" }, message: "Application not found" },
      }),
    ).toMatchObject({
      category: "not found",
      prefix: "Application not found",
    });
    expect(safeError({ status: undefined, message: "This operation was aborted" })).toEqual({
      category: "no answer",
      length: 26,
    });
    expect(safeError({ status: 400, body: { code: "lower case code" } })).toEqual({
      category: "bad request",
      status: 400,
    });
    const text = safeErrorText(safeError({ status: 500, body: { message: COMMAND_ERROR } }));
    expect(text).toBe('500, ssh, "SSH connection error"');
    expectClean(text);
  });

  it("keeps a probe's own message whole and any other error as its summary", () => {
    expect(keptErrorText(probeError(`server.setup at ${REMOTE} answered 500.`), redact)).toBe(
      `server.setup at ${REMOTE_ADDRESS} answered 500.`,
    );
    const other = keptErrorText(new Error(COMMAND_ERROR), redact);
    expect(other).toBe('no answer, ssh, "SSH connection error"');
    expectClean(other);
    expect(keptErrorText("thrown text", redact)).toBe("no answer, no answer");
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
    expect(fixture.error).toBeUndefined();
  });

  it("never keeps a whole body or a message, and records a failure as its summary", () => {
    const failed: Exchange = {
      ...exchange,
      status: 500,
      body: {
        message: COMMAND_ERROR,
        data: { code: "INTERNAL_SERVER_ERROR", stack: COMMAND_ERROR },
      },
    };
    const text = remoteFixtureText(failed, ["$", "$.message", "$.data.code"], redact);
    const fixture = JSON.parse(text) as Record<string, unknown>;
    expect(fixture.kept).toEqual(["$.data.code"]);
    expect(fixture.sample).toEqual({ data: { code: "INTERNAL_SERVER_ERROR" } });
    expect(fixture.error).toMatchObject({
      category: "ssh",
      status: 500,
      code: "INTERNAL_SERVER_ERROR",
    });
    expectClean(text);
  });
});

describe("projectValidation", () => {
  it("keeps the known scalar fields of a validation and nulls anything else", () => {
    expect(
      projectValidation({
        docker: { enabled: true, version: "28.5.0" },
        traefik: { enabled: "yes", version: COMMAND_ERROR },
        isSwarmInstalled: false,
        privilegeMode: "root",
        dockerGroupMember: COMMAND_ERROR,
        extra: COMMAND_ERROR,
      }),
    ).toEqual({
      docker: { enabled: true, version: "28.5.0" },
      rclone: { enabled: null, version: null },
      nixpacks: { enabled: null, version: null },
      buildpacks: { enabled: null, version: null },
      railpack: { enabled: null, version: null },
      traefik: { enabled: null, version: null },
      isSwarmInstalled: false,
      isDokployNetworkInstalled: null,
      isMainDirectoryInstalled: null,
      privilegeMode: "root",
      dockerGroupMember: null,
    });
  });

  it("keeps names that look like Docker names only", () => {
    expect(safeName("dokploy-traefik")).toBe("dokploy-traefik");
    expect(safeName(`x ${REMOTE}`)).toBe("(other)");
    expect(safeName(7)).toBe("(other)");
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

  it("refuses an operation that is not on the list, scripts included", () => {
    expect(writeRefusal("settings.cleanAll", {}, owned)).toMatch(/not on this script's list/);
    expect(writeRefusal("server.update", { serverId: "srv-ours" }, owned)).toMatch(/not on/);
    expect(writeRefusal("schedule.create", { serverId: "srv-ours" }, owned)).toMatch(/not on/);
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
});

describe("composeDeleteRefusal", () => {
  const requested = `${REMOTE_PREFIX}abc123-compose`;

  it("accepts only the app name Dokploy generated for the request", () => {
    expect(composeDeleteRefusal(requested, `${requested}-aB3dE9`)).toBeUndefined();
  });

  it("refuses an app name without Dokploy's random suffix", () => {
    expect(composeDeleteRefusal(requested, requested)).toMatch(/not the requested one/);
    expect(composeDeleteRefusal(requested, `${requested}-abc`)).toMatch(/random suffix/);
    expect(composeDeleteRefusal(requested, `${requested}-aB3dE9-x`)).toMatch(/random suffix/);
    expect(composeDeleteRefusal(requested, "compose-hack-the-planet-xyz")).toMatch(
      /not the requested/,
    );
    expect(composeDeleteRefusal(requested, undefined)).toMatch(/unknown/);
    expect(composeDeleteRefusal("my-app", "my-app-aB3dE9")).toMatch(/not this script's/);
  });
});

describe("setup log directory", () => {
  it("slugs the name as Dokploy does: everything but letters, digits and spaces removed", () => {
    expect(setupLogSlug(`${REMOTE_PREFIX}abc123-main`)).toBe("server-alchemytestrprobeabc123main");
    expect(setupLogSlug("My  Server!")).toBe("server-my-server");
  });

  it("refuses a name whose directory another server row shares", () => {
    expect(setupNameRefusal("a-bc", ["ab-c"])).toMatch(/shares its setup log directory/);
    expect(setupNameRefusal("a-bc", ["abd", 7, undefined])).toBeUndefined();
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
  it("derives a verdict from the checks; any check that cannot be told makes it inconclusive", () => {
    expect(verdictOf([])).toBe("observed");
    expect(verdictOf([true, true])).toBe("confirmed");
    expect(verdictOf([true, false])).toBe("partly");
    expect(verdictOf([false, false])).toBe("refuted");
    expect(verdictOf([true, undefined])).toBe("inconclusive");
    expect(verdictOf([false, undefined])).toBe("inconclusive");
  });

  it("derives a gate's status from its findings, skips and failures", () => {
    const found = (...verdicts: ReadonlyArray<"confirmed" | "inconclusive">) =>
      verdicts.map((verdict) => ({ verdict }));
    expect(gateStatus([], 0, 0)).toBe("not run");
    expect(gateStatus(found("confirmed", "confirmed"), 0, 0)).toBe("answered");
    expect(gateStatus(found("confirmed"), 1, 0)).toBe("partly answered");
    expect(gateStatus(found("confirmed", "inconclusive"), 0, 0)).toBe("partly answered");
    expect(gateStatus(found("inconclusive"), 0, 0)).toBe("inconclusive");
    expect(gateStatus([], 1, 0)).toBe("skipped");
    expect(gateStatus(found("confirmed"), 0, 1)).toBe("failed");
  });

  it("records findings, skips and failed steps per gate, redacted", async () => {
    const book = new GateBook(redact);
    book.find("G1", "setup", `setup of ${REMOTE}`, [true], `log names ${PANEL} and ${PUBLIC_LINE}`);
    book.find("G3", "cut", "a claim", [true, true], "evidence", "the cut was not established");
    book.skipDisruptive("G2", "reads with SSH cut");
    const value = await book.step("G4", "deletes", async () => {
      throw new Error(COMMAND_ERROR);
    });
    const kept = await book.step("G5", "deploy", async () => 42);
    expect(value).toBeUndefined();
    expect(kept).toBe(42);
    expect(book.failed()).toBe(1);
    const report = book.report();
    expect(report.map((item) => [item.gate, item.status])).toEqual([
      ["G1", "answered"],
      ["G2", "skipped"],
      ["G3", "inconclusive"],
      ["G4", "failed"],
      ["G5", "not run"],
      ["G6", "not run"],
      ["G7", "not run"],
      ["G8", "not run"],
    ]);
    expectClean(JSON.stringify(report));
    expect(report[0]?.findings[0]).toMatchObject({
      claim: `setup of ${REMOTE_ADDRESS}`,
      verdict: "confirmed",
    });
    expect(report[2]?.findings[0]).toMatchObject({
      verdict: "inconclusive",
      evidence: "evidence. Inconclusive: the cut was not established",
    });
    expect(report[1]?.skips[0]?.reason).toContain(`${DISRUPT_FLAG}=1`);
    expect(report[3]?.failures[0]?.error).toBe('no answer, ssh, "SSH connection error"');
  });
});

describe("output sinks", () => {
  it("keep no address, key, fingerprint or token from command-derived error text", () => {
    const book = new GateBook(redact);
    book.fail("G1", "setup", new Error(COMMAND_ERROR));
    book.find("G2", "cut", "claim", [undefined], `${redact(COMMAND_ERROR)}`);
    const notes: Notes = {
      part: "main",
      date: "2026-12-05",
      version: "v0.31.4",
      disruptive: true,
      gates: book.report(),
      operations: ["server.setup"],
      cleanup: `Removed 0 row(s); failures: ${keptErrorText(new Error(COMMAND_ERROR), redact)}.`,
      failure: keptErrorText(new Error(COMMAND_ERROR), redact),
    };
    const notesText = JSON.stringify(notes);
    const results = remoteResultsText({
      heading: "## Remote server probes",
      notes: [notes],
      version: "v0.31.4",
      redact,
    });
    for (const text of [notesText, results]) {
      for (const secret of [REMOTE, PANEL, KEY_DATA, HOST_KEY]) expect(text).not.toContain(secret);
    }
    expect(notes.failure).not.toContain(TOKEN_TEXT);
    expect(notes.gates[0]?.failures[0]?.error).not.toContain(TOKEN_TEXT);
    expect(results).toContain("inconclusive");
  });

  it("keep no short unregistered token from the text after a known prefix", () => {
    const short = "tok_Q7x";
    const messages = [
      `SSH connection error: ${short}`,
      `Remote command failed with exit code 1: ${short}`,
      `You need to use a server ${short}`,
      `Server has active services: ${short}`,
    ];
    const failed: Exchange = {
      operation: "server.remove",
      method: "POST",
      path: "/api/server.remove",
      request: { serverId: "srv-1" },
      status: 500,
      contentType: "application/json",
      bodyBytes: 80,
      emptyBody: false,
      body: { message: "", code: "INTERNAL_SERVER_ERROR" },
    };
    const book = new GateBook(redact);
    const fixtures = messages.map((message) =>
      remoteFixtureText(
        { ...failed, body: { code: "INTERNAL_SERVER_ERROR", message } },
        ERROR_PATHS,
        redact,
      ),
    );
    for (const message of messages) {
      book.fail("G4", "deletes", new Error(message));
      book.find(
        "G4",
        "server-remove",
        "claim",
        [true],
        `server.remove answered ${safeErrorText(safeError({ status: 500, body: { message } }))}`,
      );
    }
    const notes: Notes = {
      part: "main",
      date: "2026-12-05",
      version: "v0.31.4",
      disruptive: true,
      gates: book.report(),
      operations: ["server.remove"],
      cleanup: `Removed 0 row(s); failures: ${messages.map((message) => keptErrorText(new Error(message), redact)).join("; ")}.`,
      failure: keptErrorText(new Error(messages[0]), redact),
    };
    const results = remoteResultsText({
      heading: "## Remote server probes",
      notes: [notes],
      version: "v0.31.4",
      redact,
    });
    for (const text of [...fixtures, JSON.stringify(notes), results]) {
      expect(text).not.toContain(short);
    }
    expect(results).toContain('"Remote command failed with exit code"');
  });
});

describe("the identity file", () => {
  const identity = {
    hetznerServerId: 4242,
    hostKeyFingerprint: HOST_KEY,
    bootId: "0b9a3c4e-1f2a-4b5c-8d9e-0f1a2b3c4d5e",
    nodeId: "abcdefghijklmnopqrstuvwxy",
    readAt: "2026-12-05T10:00:00.000Z",
  };

  it("writes exactly the five values when each has its form", () => {
    const text = identityFileText({ ...identity, ...{ extra: COMMAND_ERROR } });
    expect(JSON.parse(text)).toEqual(identity);
    expect(parseIdentity(text)).toEqual(identity);
  });

  it("refuses a value of any other form, such as command output", () => {
    expect(identityRefusal({ ...identity, bootId: COMMAND_ERROR })).toMatch(/bootId/);
    expect(identityRefusal({ ...identity, nodeId: "node 1" })).toMatch(/nodeId/);
    expect(identityRefusal({ ...identity, hostKeyFingerprint: "SHA256:short" })).toMatch(
      /hostKeyFingerprint/,
    );
    expect(identityRefusal({ ...identity, hetznerServerId: -1 })).toMatch(/Hetzner/);
    expect(() => identityFileText({ ...identity, bootId: COMMAND_ERROR })).toThrow(
      /refusing to keep/,
    );
    expect(parseIdentity("{}")).toBeUndefined();
    expect(parseIdentity("not json")).toBeUndefined();
  });
});
