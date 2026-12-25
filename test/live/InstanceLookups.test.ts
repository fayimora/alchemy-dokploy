import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as SettingsApi from "../../src/api/settings.ts";
import { InstancePanelSettings } from "../../src/InstancePanelSettings.ts";
import type { TargetStamp } from "../../src/internal/Target.ts";
import { MonitoringConfiguration } from "../../src/MonitoringConfiguration.ts";
import { providers } from "../../src/Providers.ts";
import { TraefikConfiguration } from "../../src/TraefikConfiguration.ts";
import { guardResolvedCredentials } from "./helpers.ts";

// The three instance-wide lookups against the test instance as it was
// installed: no panel domain, Traefik a running container with no extra
// ports, its dashboard and access log off, and no local monitoring, which
// no read can prove absent, so it reads as unknown. The lookups only read,
// so this file makes nothing and sweeps nothing.

const { test } = Test.make({ providers: providers() });

const STAMP_KEYS = ["instanceId", "organizationId", "origin"] as const;

/**
 * Fail unless `target` holds the stamp's fields alone, each equal to
 * `expected`'s. Each check is a boolean, so a failure prints no value.
 */
const expectSameTarget = (target: TargetStamp, expected: TargetStamp) => {
  expect(Object.keys(target).sort()).toEqual([...STAMP_KEYS]);
  for (const key of STAMP_KEYS) expect(target[key] === expected[key]).toBe(true);
};

test.provider("reads the panel, Traefik and monitoring of the fresh instance", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const found = yield* stack.deploy(
      Effect.sync(() => ({
        panel: InstancePanelSettings.lookup({}),
        traefik: TraefikConfiguration.lookup({}),
        monitoring: MonitoringConfiguration.lookup({}),
      })),
    );
    yield* stack.destroy();
    const { panel, traefik, monitoring } = found;

    // Each check names one field, so a failure never prints the others,
    // and the server address is checked by type only. Lists and targets are
    // checked through booleans, so a failure prints no nested value.
    expect(Object.keys(panel).sort()).toEqual([
      "certificateType",
      "host",
      "https",
      "serverIp",
      "settingsId",
      "target",
    ]);
    expect(typeof panel.settingsId).toBe("string");
    expect(panel.host).toBeNull();
    expect(panel.https).toBe(false);
    expect(panel.certificateType).toBe("none");
    expect(typeof panel.serverIp).toBe("string");
    expect(Object.keys(panel.target).sort()).toEqual([...STAMP_KEYS]);
    expect(panel.target.instanceId === panel.settingsId).toBe(true);

    expect(Object.keys(traefik).sort()).toEqual([
      "accessLogFileConfigured",
      "dashboardPublished",
      "extraPorts",
      "image",
      "running",
      "runsAs",
      "target",
    ]);
    expect(traefik.running).toBe(true);
    expect(traefik.runsAs).toBe("container");
    expect(traefik.image).toMatch(/^traefik:v\d+\.\d+\.\d+$/);
    expect(traefik.dashboardPublished).toBe(false);
    expect(traefik.accessLogFileConfigured).toBe(false);
    expect(Array.isArray(traefik.extraPorts) && traefik.extraPorts.length === 0).toBe(true);
    expectSameTarget(traefik.target, panel.target);

    // From v0.31.13 on, the agent publishes no port and has one rate.
    const agent = !["port", "containerRefreshRate"].some((key) => key in monitoring);
    expect(agent).toBe(!/^v0\.31\.(?:[4-9]|1[0-2])$/.test(yield* SettingsApi.getDokployVersion()));
    expect(Object.keys(monitoring).sort()).toEqual([
      ...(agent ? [] : ["containerRefreshRate"]),
      "installed",
      ...(agent ? [] : ["port"]),
      "refreshRate",
      "retentionDays",
      "running",
      "target",
      "thresholds",
    ]);
    expect(monitoring.installed).toBe("unknown");
    expect(monitoring.running).toBe("unknown");
    if (!agent) {
      expect(monitoring.port).toBe(4500);
      expect(monitoring.containerRefreshRate).toBe(60);
    }
    expect(monitoring.refreshRate).toBe(60);
    expect(monitoring.retentionDays).toBe(agent ? 30 : 2);
    expect(Object.keys(monitoring.thresholds).sort()).toEqual(["cpu", "memory"]);
    expect(monitoring.thresholds.cpu).toBe(0);
    expect(monitoring.thresholds.memory).toBe(0);
    expectSameTarget(monitoring.target, panel.target);
  }),
);
