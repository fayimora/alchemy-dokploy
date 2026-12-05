import { describe, expect, it } from "@effect/vitest";
import {
  type CutEvidence,
  MIN_CUT_SAMPLES,
  absenceCheck,
  composeContainer,
  cutNotEstablished,
  cutRefusal,
  emptyCheck,
  freshnessOf,
  nodeSamplesCheck,
  notRunning,
  pgCheck,
  pgOutcomeOf,
  queueCheck,
  rebootCase,
  routeChecks,
  routedHosts,
  rowAbsence,
  serviceContainer,
  setupCorrelation,
  setupHeldOpen,
  shapeOf,
  warningCategory,
  workloadState,
} from "../probes/remote-gates.ts";
import { verdictOf } from "../probes/remote-lib.ts";

const validation = (flag: boolean) => ({
  status: 200,
  body: {
    docker: { enabled: flag },
    isSwarmInstalled: flag,
    isDokployNetworkInstalled: flag,
    isMainDirectoryInstalled: flag,
    traefik: { enabled: flag },
  },
});

describe("G1: freshness and the setup request", () => {
  it("calls a server fresh only when every component is missing", () => {
    expect(freshnessOf(validation(false))).toBe("fresh");
    expect(freshnessOf(validation(true))).toBe("existing");
    const partly = validation(false);
    expect(freshnessOf({ ...partly, body: { ...partly.body, isSwarmInstalled: true } })).toBe(
      "partial",
    );
    expect(freshnessOf({ status: 500, body: {} })).toBe("unknown");
    expect(freshnessOf({ status: 200, body: { docker: {} } })).toBe("unknown");
  });

  const row = (id: string, status: string) => ({ deploymentId: id, title: "Setup Server", status });

  it("ties the request to the one new row and to what it read before and after the answer", () => {
    const correlation = setupCorrelation({
      knownIds: new Set(["old"]),
      samples: [
        { startedAt: 0, endedAt: 1, rows: [row("old", "done")] },
        { startedAt: 5, endedAt: 6, rows: [row("old", "done"), row("new", "running")] },
        { startedAt: 98, endedAt: 103, rows: [row("old", "done"), row("new", "done")] },
        { startedAt: 104, endedAt: 105, rows: [row("old", "done"), row("new", "done")] },
      ],
      settledAt: 100,
    });
    expect(correlation).toEqual({
      deploymentId: "new",
      newRows: 1,
      whileOpen: ["running"],
      afterAnswer: "done",
    });
    expect(verdictOf(setupHeldOpen(correlation))).toBe("confirmed");
  });

  it("does not count a read that ended after the answer as seen while open", () => {
    const correlation = setupCorrelation({
      knownIds: new Set(),
      samples: [{ startedAt: 90, endedAt: 110, rows: [row("new", "done")] }],
      settledAt: 100,
    });
    expect(correlation.whileOpen).toEqual([]);
    expect(correlation.afterAnswer).toBeUndefined();
    expect(verdictOf(setupHeldOpen(correlation))).toBe("inconclusive");
  });

  it("refutes a request answered after its row was seen running and then final", () => {
    const correlation = setupCorrelation({
      knownIds: new Set(),
      samples: [
        { startedAt: 0, endedAt: 1, rows: [row("new", "running")] },
        { startedAt: 50, endedAt: 51, rows: [row("new", "done")] },
        { startedAt: 101, endedAt: 102, rows: [row("new", "done")] },
      ],
      settledAt: 100,
    });
    expect(correlation.whileOpen).toEqual(["running", "done"]);
    expect(setupHeldOpen(correlation)).toEqual([true, false, true]);
    expect(verdictOf(setupHeldOpen(correlation))).not.toBe("confirmed");
  });

  it("knows nothing before or after the answer when the request timed out", () => {
    const correlation = setupCorrelation({
      knownIds: new Set(),
      samples: [
        { startedAt: 0, endedAt: 1, rows: [row("new", "running")] },
        { startedAt: 101, endedAt: 102, rows: [row("new", "done")] },
      ],
      settledAt: undefined,
    });
    expect(correlation).toEqual({
      deploymentId: "new",
      newRows: 1,
      whileOpen: [],
      afterAnswer: undefined,
    });
    expect(verdictOf(setupHeldOpen(correlation))).toBe("inconclusive");
  });

  it("refutes a request answered while its row was already final, and refuses to pick between new rows", () => {
    const early = setupCorrelation({
      knownIds: new Set(),
      samples: [
        { startedAt: 0, endedAt: 1, rows: [row("new", "done")] },
        { startedAt: 101, endedAt: 102, rows: [row("new", "done")] },
      ],
      settledAt: 100,
    });
    expect(setupHeldOpen(early)).toEqual([true, false, true]);
    const two = setupCorrelation({
      knownIds: new Set(),
      samples: [{ startedAt: 0, endedAt: 1, rows: [row("a", "running"), row("b", "running")] }],
      settledAt: 100,
    });
    expect(two.deploymentId).toBeUndefined();
    expect(setupHeldOpen(two)[0]).toBe(false);
  });
});

describe("G2: absence", () => {
  it("describes a read by status and form only", () => {
    expect(shapeOf({ status: undefined, body: undefined })).toBe("no answer");
    expect(shapeOf({ status: 200, body: [] })).toBe("200 array of 0");
    expect(shapeOf({ status: 200, body: [{}] })).toBe("200 array");
    expect(shapeOf({ status: 200, body: undefined, emptyBody: true })).toBe("200 empty");
    expect(shapeOf({ status: 200, body: undefined, emptyBody: false })).toBe("200 unparsed");
    expect(shapeOf({ status: 200, body: undefined })).toBe("200 unparsed");
    expect(shapeOf({ status: 500, body: { data: { code: "INTERNAL_SERVER_ERROR" } } }, "ssh")).toBe(
      "500 INTERNAL_SERVER_ERROR ssh",
    );
  });

  it("holds when the cut read matches a validated missing baseline, and fails when it matches the present one", () => {
    const baselines = { missing: "200 array of 0", present: "200 array" };
    expect(absenceCheck({ cut: "200 array of 0", ...baselines })).toBe(true);
    expect(absenceCheck({ cut: "200 array", ...baselines })).toBe(false);
    expect(
      absenceCheck({
        cut: "404 NOT_FOUND not found",
        missing: "404 NOT_FOUND not found",
        present: "200 object",
      }),
    ).toBe(true);
    expect(absenceCheck({ cut: "200 null", missing: "200 null", present: "200 string" })).toBe(
      true,
    );
  });

  it("cannot tell without both validated baselines, from a generic error baseline, or from an unmatched shape", () => {
    const baselines = { missing: "200 array of 0", present: "200 array" };
    expect(absenceCheck({ cut: "500 INTERNAL_SERVER_ERROR ssh", ...baselines })).toBeUndefined();
    expect(absenceCheck({ cut: "no answer", ...baselines })).toBeUndefined();
    expect(
      absenceCheck({ cut: "200 array of 0", missing: undefined, present: "200 array" }),
    ).toBeUndefined();
    expect(
      absenceCheck({ cut: "200 array of 0", missing: "200 array of 0", present: undefined }),
    ).toBeUndefined();
    expect(
      absenceCheck({
        cut: "500 INTERNAL_SERVER_ERROR server error",
        missing: "500 INTERNAL_SERVER_ERROR server error",
        present: "200 array",
      }),
    ).toBeUndefined();
    expect(
      absenceCheck({ cut: "200 array of 0", missing: "200 array of 0", present: "500 x" }),
    ).toBeUndefined();
    expect(
      absenceCheck({ cut: "200 unparsed", missing: "200 unparsed", present: "200 array" }),
    ).toBeUndefined();
    expect(
      absenceCheck({ cut: "200 array of 0", missing: "200 array of 0", present: "200 unparsed" }),
    ).toBeUndefined();
  });

  it("calls a read empty only when it answered 200 with nothing", () => {
    expect(emptyCheck("200 empty")).toBe(true);
    expect(emptyCheck("200 null")).toBe(true);
    expect(emptyCheck("200 array")).toBe(false);
    expect(emptyCheck(shapeOf({ status: 200, body: undefined, emptyBody: false }))).toBe(false);
    expect(emptyCheck("500 ssh")).toBe(false);
    expect(emptyCheck("no answer")).toBeUndefined();
  });

  const evidence: CutEvidence = {
    firewall: "blocked",
    witness: true,
    controlBefore: true,
    controlAfter: true,
    samples: Array.from({ length: MIN_CUT_SAMPLES }, () => "ssh" as const),
  };

  it("counts a cut only when established independently and sampled with SSH errors throughout", () => {
    expect(cutRefusal(evidence)).toBeUndefined();
    expect(cutRefusal({ ...evidence, firewall: "unknown" })).toMatch(/not blocked/);
    expect(cutRefusal({ ...evidence, witness: false })).toMatch(/operator's own SSH/);
    expect(cutRefusal({ ...evidence, controlAfter: false })).toMatch(/panel itself/);
    expect(cutRefusal({ ...evidence, samples: ["ssh", "ssh"] })).toMatch(/only 2/);
    expect(cutRefusal({ ...evidence, samples: [...evidence.samples, "no answer"] })).toMatch(
      /1 of 6/,
    );
    expect(cutNotEstablished({ ...evidence, samples: [] })).toBeUndefined();
  });

  it("holds the node read only when every sample failed with SSH, and cannot tell from a mix", () => {
    expect(nodeSamplesCheck(["ssh", "ssh"])).toBe(true);
    expect(nodeSamplesCheck(["ok", "ok"])).toBe(false);
    expect(nodeSamplesCheck(["ssh", "ok"])).toBeUndefined();
    expect(verdictOf([nodeSamplesCheck(["ssh", "ok", "ssh"])])).toBe("inconclusive");
    expect(nodeSamplesCheck(["ssh", "server error"])).toBeUndefined();
    expect(nodeSamplesCheck(["no answer"])).toBeUndefined();
    expect(nodeSamplesCheck([])).toBeUndefined();
  });
});

describe("G3: routing", () => {
  const file = "http:\n  routers:\n    a:\n      rule: Host(\x60up.invalid\x60)\n";
  const base = {
    panelRead: { status: 200, body: file },
    operatorHosts: ["up.invalid"],
    originalHost: "up.invalid",
    newHost: "cut.invalid",
    marker: "alchemy-test-rprobe-abc123-whoami",
    original: { status: 200, name: "alchemy-test-rprobe-abc123-whoami" },
    fresh: { status: 404, traefikNotFound: true },
  };

  it("reads the hosts of a route file, and nothing from a null read", () => {
    expect(routedHosts(file)).toEqual(["up.invalid"]);
    expect(routedHosts(null)).toBeUndefined();
  });

  it("confirms absence only from readable files and a real Traefik 404 while the original host serves", () => {
    expect(routeChecks(base)).toEqual({
      panelFileAbsent: true,
      operatorFileAbsent: true,
      originalServes: true,
      freshUnrouted: true,
    });
  });

  it("cannot tell from a null file, a file without the original host, a dead tunnel or a 502", () => {
    expect(
      routeChecks({ ...base, panelRead: { status: 200, body: null } }).panelFileAbsent,
    ).toBeUndefined();
    expect(
      routeChecks({ ...base, panelRead: { status: 500, body: undefined } }).panelFileAbsent,
    ).toBeUndefined();
    expect(routeChecks({ ...base, operatorHosts: [] }).operatorFileAbsent).toBeUndefined();
    expect(routeChecks({ ...base, operatorHosts: undefined }).operatorFileAbsent).toBeUndefined();
    expect(routeChecks({ ...base, fresh: { status: -1 } }).freshUnrouted).toBeUndefined();
    expect(routeChecks({ ...base, fresh: { status: 502 } }).freshUnrouted).toBeUndefined();
    expect(
      routeChecks({ ...base, fresh: { status: 404, traefikNotFound: false } }).freshUnrouted,
    ).toBeUndefined();
    const notServing = routeChecks({ ...base, original: { status: 200, name: "another" } });
    expect(notServing.originalServes).toBe(false);
    expect(notServing.freshUnrouted).toBeUndefined();
  });

  it("refutes absence when the new host serves the marker or the file names it", () => {
    expect(routeChecks({ ...base, fresh: { status: 200, name: base.marker } }).freshUnrouted).toBe(
      false,
    );
    const named = { status: 200, body: `${file}      rule: Host(\x60cut.invalid\x60)\n` };
    expect(routeChecks({ ...base, panelRead: named }).panelFileAbsent).toBe(false);
  });
});

describe("G4: deletes", () => {
  it("proves a row gone only by its not-found answer or a successful listing without it", () => {
    expect(rowAbsence("a", { status: 404, body: { data: { code: "NOT_FOUND" } } })).toBe("gone");
    expect(rowAbsence("a", { status: 200, body: {} })).toBe("present");
    expect(rowAbsence("a", { status: 500, body: {} })).toBe("unknown");
    expect(rowAbsence("a", { status: 404, body: {} })).toBe("unknown");
    expect(rowAbsence("a", { status: undefined, body: undefined })).toBe("unknown");
    const listed = (ids: ReadonlyArray<string>) => ({ read: { status: 200, body: null }, ids });
    expect(rowAbsence("a", { status: 500, body: {} }, listed(["b"]))).toBe("gone");
    expect(rowAbsence("a", { status: 500, body: {} }, listed(["a"]))).toBe("present");
    expect(
      rowAbsence("a", { status: 500, body: {} }, { read: { status: 502, body: null }, ids: [] }),
    ).toBe("unknown");
  });

  const listing = (containers: ReadonlyArray<{ name: string; state: string }>) => ({
    status: 200,
    body: containers,
  });
  const traefik = { name: "dokploy-traefik", state: "running" };

  it("keeps running, stopped, missing and unknown apart", () => {
    const app = serviceContainer("rprobe-app-aB3dE9");
    expect(
      workloadState(listing([traefik, { name: "rprobe-app-aB3dE9.1.xyz", state: "running" }]), app),
    ).toBe("running");
    expect(
      workloadState(listing([traefik, { name: "rprobe-app-aB3dE9.1.xyz", state: "exited" }]), app),
    ).toBe("stopped");
    expect(workloadState(listing([traefik]), app)).toBe("missing");
    expect(workloadState(listing([]), app)).toBe("unknown");
    expect(workloadState({ status: 500, body: undefined }, app)).toBe("unknown");
    expect(composeContainer("cmp-aB3dE9")("cmp-aB3dE9-whoami-1")).toBe(true);
    expect(serviceContainer("app")("app2.1.x")).toBe(false);
  });

  it("names each workload a state read did not show running", () => {
    expect(notRunning({ application: "running", compose: "running", postgres: "running" })).toEqual(
      [],
    );
    expect(notRunning({ application: "running", compose: "stopped", postgres: "unknown" })).toEqual(
      ["compose stopped", "postgres unknown"],
    );
  });

  it("records the server removal warning as a category only", () => {
    expect(warningCategory(undefined)).toBe("none");
    expect(warningCategory("Failed to remove vector on 45.33.0.7")).toBe("present");
  });
});

describe("G5: workloads", () => {
  const expected = { applicationId: "app-1", title: "deploy", serverId: "srv-1" };
  const job = (data: Record<string, unknown>) => ({
    data: { applicationId: "app-1", titleLog: "deploy", ...data },
  });

  it("checks both placement fields of this deploy's job, and cannot tell without one", () => {
    expect(queueCheck([job({ server: true, serverId: "srv-1" })], expected)).toBe(true);
    expect(queueCheck([job({ server: false, serverId: "srv-1" })], expected)).toBe(false);
    expect(queueCheck([job({ server: true, serverId: "srv-2" })], expected)).toBe(false);
    expect(queueCheck([], expected)).toBeUndefined();
    expect(queueCheck(undefined, expected)).toBeUndefined();
    expect(queueCheck([job({ titleLog: "other", server: false })], expected)).toBeUndefined();
  });

  it("counts only SQL authentication errors as the server rejecting a password", () => {
    expect(pgOutcomeOf({ code: "28P01" })).toBe("auth rejected");
    expect(pgOutcomeOf({ code: "28000" })).toBe("auth rejected");
    expect(pgOutcomeOf({ code: "ECONNRESET" })).toBe("other failure");
    expect(pgCheck("auth rejected", "auth rejected")).toBe(true);
    expect(pgCheck("ok", "auth rejected")).toBe(false);
    expect(pgCheck("other failure", "auth rejected")).toBeUndefined();
  });
});

describe("G8: reboots", () => {
  const kept = { hetznerServerId: 1, hostKeyFingerprint: "SHA256:a", bootId: "boot-1" };

  it("calls it a reboot only on the same server and host key with another boot id", () => {
    expect(rebootCase(kept, { ...kept, bootId: "boot-2" })).toBe("rebooted");
    expect(rebootCase(kept, kept)).toBe("same boot");
    expect(rebootCase(kept, { ...kept, hostKeyFingerprint: "SHA256:b", bootId: "boot-2" })).toBe(
      "rebuilt",
    );
    expect(rebootCase(kept, { ...kept, hetznerServerId: 2 })).toBe("another server");
    expect(rebootCase(kept, { ...kept, bootId: undefined })).toBe("unknown");
  });
});
