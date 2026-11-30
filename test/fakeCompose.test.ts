import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { composeRow, fakeCompose, probedLabels } from "./fakeCompose.ts";

// The fake Dokploy is checked against the probes, so that what the
// provider tests show rests on what Dokploy did, not on the provider's own
// model of it.

const sample = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../probes/fixtures/compose/${name}.json`, import.meta.url), "utf8"),
  ).sample;

const traefikOf = (inspect: any) =>
  Object.fromEntries(
    Object.entries(inspect.Config.Labels as Record<string, string>).filter(([key]) =>
      key.startsWith("traefik."),
    ),
  );

describe("the fake Compose deploy", () => {
  it("writes the Traefik labels the probes saw", () => {
    const https = sample("https/docker.getConfig.https");
    expect(
      probedLabels(https.Config.Labels["com.docker.compose.project"], [
        {
          uniqueConfigKey: 619,
          host: "alchemy-test-compose-plain-d19b1a07.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        },
        sample("https/domain.create.https"),
      ]),
    ).toEqual(traefikOf(https));
    const http = sample("deploy/docker.getConfig.web-with-domain");
    expect(
      probedLabels(http.Config.Labels["com.docker.compose.project"], [
        {
          uniqueConfigKey: 529,
          host: "alchemy-test-compose-web-5c03b950.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        },
      ]),
    ).toEqual(traefikOf(http));
    const off = sample("https/docker.getConfig.https-off");
    expect(traefikOf(off)).toEqual(
      probedLabels(off.Config.Labels["com.docker.compose.project"], [
        {
          uniqueConfigKey: 619,
          host: "alchemy-test-compose-plain-d19b1a07.invalid",
          path: "/",
          port: 80,
          https: false,
          certificateType: "none",
        },
        { ...sample("https/domain.create.https"), https: false },
      ]),
    );
  });

  it("recreates on an env change only the services that read it", () => {
    const fake = fakeCompose();
    const row = composeRow({
      composeId: "cmp1",
      appName: "app-x1y2z3",
      composeFile: [
        "services:",
        "  web:",
        "    image: traefik/whoami:v1.11",
        "    environment:",
        "      NAME: ${NAME:-unset}",
        "  box:",
        "    image: busybox:1.37",
        "",
      ].join("\n"),
      env: "NAME='one'",
    });
    fake.rows.set("cmp1", row);
    fake.up(row, "first");
    const before = Object.fromEntries(
      fake.project(row).map((container) => [container.service, container.id]),
    );
    row.env = "NAME='two'";
    fake.up(row, "second");
    const after = Object.fromEntries(
      fake.project(row).map((container) => [container.service, container.id]),
    );
    expect(after.box).toBe(before.box);
    expect(after.web).not.toBe(before.web);
  });
});
