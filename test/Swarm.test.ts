import { describe, expect, it } from "@effect/vitest";
import type { ServiceSettings } from "../src/api/docker.ts";
import {
  runsColumn,
  runsLabels,
  runsSettings,
  SWARM,
  SWARM_KEYS,
  type SwarmSettings,
} from "../src/internal/Swarm.ts";
import { fixtureReply } from "./fakeDokploy.ts";

// The settings Dokploy stored and the service Docker reported, from the
// extras probe: every setting given, every setting cleared, and the
// defaults of a new service.

const columns = (name: string): SwarmSettings => {
  const body = fixtureReply(name).body as Record<string, any>;
  return {
    healthCheck: body.healthCheckSwarm,
    restartPolicy: body.restartPolicySwarm,
    updateConfig: body.updateConfigSwarm,
    rollbackConfig: body.rollbackConfigSwarm,
    placement: body.placementSwarm,
    stopGracePeriod: body.stopGracePeriodSwarm,
  };
};

const running = (name: string): ServiceSettings => {
  const { Spec } = fixtureReply(name).body as { Spec: Record<string, any> };
  return {
    healthCheck: Spec.TaskTemplate.ContainerSpec.Healthcheck,
    restartPolicy: Spec.TaskTemplate.RestartPolicy,
    updateConfig: Spec.UpdateConfig,
    rollbackConfig: Spec.RollbackConfig,
    placement: Spec.TaskTemplate.Placement,
    stopGracePeriod: Spec.TaskTemplate.ContainerSpec.StopGracePeriod,
  };
};

const set = columns("extras/application.one.swarm-set");
const cleared = columns("extras/application.one.swarm-null");
const setService = running("extras/docker.getConfig.swarm-set");
const resetService = running("extras/docker.getConfig.swarm-reset");
const defaultService = running("extras/docker.getConfig.swarm-default");

const SECOND = 1_000_000_000;

const KEYS = [
  "healthCheck",
  "restartPolicy",
  "updateConfig",
  "rollbackConfig",
  "placement",
  "stopGracePeriod",
] as const;

const only = (settings: SwarmSettings, key: (typeof KEYS)[number]): SwarmSettings => ({
  [key]: settings[key],
});

describe("SWARM", () => {
  it("names each setting the stored row holds and the service runs", () => {
    expect(SWARM_KEYS).toEqual(KEYS);
    const body = fixtureReply("extras/application.one.swarm-set").body as Record<string, unknown>;
    for (const key of KEYS) expect(body[SWARM[key].column]).toEqual(set[key]);
  });
});

describe("runsSettings", () => {
  it.each(KEYS)("matches %s as stored to the service Docker reports", (key) => {
    expect(runsSettings(only(set, key), setService, 0)).toBe(true);
    expect(runsSettings(only(cleared, key), resetService, 0)).toBe(true);
    expect(runsSettings(only(cleared, key), defaultService, 0)).toBe(true);
  });

  // The probe's update config equals Dokploy's default, so it is changed here.
  const changed = { ...set, updateConfig: { ...set.updateConfig, Order: "stop-first" } };

  it.each(KEYS)("fails %s when the service still runs the other value", (key) => {
    expect(runsSettings(only(changed, key), resetService, 0)).toBe(false);
    expect(runsSettings(only(changed, key), setService, 0)).toBe(key !== "updateConfig");
    expect(runsSettings(only(cleared, key), setService, 0)).toBe(key === "updateConfig");
  });

  it("matches a stored 0 that Docker leaves out", () => {
    // `StartPeriod: 0` and the update `Delay: 0` were sent and not reported.
    expect(set.healthCheck).toMatchObject({ StartPeriod: 0 });
    expect(setService.healthCheck).not.toHaveProperty("StartPeriod");
    expect(set.updateConfig).toMatchObject({ Delay: 0 });
    expect(setService.updateConfig).not.toHaveProperty("Delay");
    expect(runsSettings(set, setService, 0)).toBe(true);
  });

  it("fails a field the column dropped that the service still runs", () => {
    const { MaxAttempts: _, ...restart } = set.restartPolicy!;
    expect(runsColumn("restartPolicy", restart, setService.restartPolicy, 0)).toBe(false);
    const { Retries: __, ...health } = set.healthCheck!;
    expect(runsColumn("healthCheck", health, setService.healthCheck, 0)).toBe(false);
    expect(runsColumn("placement", {}, setService.placement, 0)).toBe(false);
    // A field with no Docker default is checked too.
    const started = { ...setService.healthCheck, StartInterval: SECOND };
    expect(runsColumn("healthCheck", set.healthCheck!, started, 0)).toBe(false);
  });

  it("matches a stored 0 Docker leaves out of a field with no default", () => {
    const health = { ...set.healthCheck!, StartInterval: 0 };
    expect(runsColumn("healthCheck", health, setService.healthCheck, 0)).toBe(true);
    expect(
      runsColumn("healthCheck", { ...health, StartInterval: SECOND }, setService.healthCheck, 0),
    ).toBe(false);
  });

  it("fills Docker's defaults for the fields a column leaves out", () => {
    // Dokploy's rollback default names only parallelism and order.
    expect(set.rollbackConfig).toEqual({
      Parallelism: 1,
      FailureAction: "pause",
      Order: "stop-first",
    });
    expect(runsColumn("rollbackConfig", set.rollbackConfig!, setService.rollbackConfig, 0)).toBe(
      true,
    );
    expect(
      runsColumn(
        "rollbackConfig",
        { ...set.rollbackConfig!, Monitor: 1 },
        setService.rollbackConfig,
        0,
      ),
    ).toBe(false);
  });

  it("takes Dokploy's default placement from the mounts", () => {
    const mounted = running("extras/docker.getConfig.mount-after-deploy");
    expect(runsColumn("placement", null, mounted.placement, 1)).toBe(true);
    expect(runsColumn("placement", null, mounted.placement, 0)).toBe(false);
    expect(runsColumn("placement", null, defaultService.placement, 0)).toBe(true);
    expect(runsColumn("placement", null, defaultService.placement, 1)).toBe(false);
  });

  it("ignores key order inside a column", () => {
    const reordered = Object.fromEntries(Object.entries(set.updateConfig!).toReversed());
    expect(runsColumn("updateConfig", reordered, setService.updateConfig, 0)).toBe(true);
  });

  it("matches placement constraints in any order, and preferences only in order", () => {
    const constraints = ["node.role==manager", "node.labels.zone==a"];
    const preferences = [
      { Spread: { SpreadDescriptor: "node.labels.zone" } },
      { Spread: { SpreadDescriptor: "node.labels.rack" } },
    ];
    const running = { Constraints: constraints, Preferences: preferences };
    expect(
      runsColumn("placement", { ...running, Constraints: constraints.toReversed() }, running, 1),
    ).toBe(true);
    expect(
      runsColumn("placement", { ...running, Preferences: preferences.toReversed() }, running, 1),
    ).toBe(false);
    expect(runsColumn("placement", { Constraints: constraints.slice(1) }, running, 1)).toBe(false);
  });

  it("checks nothing that is not managed", () => {
    expect(runsSettings({}, setService, 0)).toBe(true);
  });
});

describe("runsLabels", () => {
  it("counts a label named like an inherited property only when it is set", () => {
    const check = { present: {}, absent: ["constructor"] };
    expect(runsLabels(check, {})).toBe(true);
    expect(runsLabels(check, { constructor: "worker" })).toBe(false);
  });

  const labels = { team: "web", "dokploy.application.id": "a1" };

  it("checks each managed key, and that removed ones are gone", () => {
    expect(runsLabels({ present: { team: "web" }, absent: ["tier"] }, labels)).toBe(true);
    expect(runsLabels({ present: { team: "api" }, absent: [] }, labels)).toBe(false);
    expect(runsLabels({ present: { tier: "1" }, absent: [] }, labels)).toBe(false);
    expect(runsLabels({ present: {}, absent: ["team"] }, labels)).toBe(false);
  });
});
