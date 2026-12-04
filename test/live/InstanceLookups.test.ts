import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { Effect } from "effect";
import { InstancePanelSettings } from "../../src/InstancePanelSettings.ts";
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

    // The server address is checked by type only, so a failure never prints it.
    const { serverIp, ...panel } = found.panel;
    expect(typeof serverIp).toBe("string");
    expect(panel).toEqual({
      settingsId: expect.any(String),
      host: null,
      https: false,
      certificateType: "none",
      target: expect.objectContaining({ instanceId: panel.settingsId }),
    });

    expect(found.traefik).toEqual({
      running: true,
      runsAs: "container",
      image: expect.stringMatching(/^traefik:v\d+\.\d+\.\d+$/),
      dashboardPublished: false,
      accessLogFileConfigured: false,
      extraPorts: [],
      target: panel.target,
    });

    expect(found.monitoring).toEqual({
      installed: "unknown",
      running: "unknown",
      port: 4500,
      refreshRate: 60,
      containerRefreshRate: 60,
      retentionDays: 2,
      thresholds: { cpu: 0, memory: 0 },
      target: panel.target,
    });
  }),
);
