import { describe, expect, it } from "@effect/vitest";
import { stringify } from "yaml";
import { routes, type RoutedDomain } from "../src/internal/RouteFile.ts";

// The route file Dokploy writes for an application, read back to confirm
// a domain's route on a remote server.

const domain: RoutedDomain = {
  appName: "web-abc123",
  uniqueConfigKey: 31,
  host: "alchemy-test-a.invalid",
  path: "/",
  port: 80,
  https: false,
  customEntrypoint: null,
};

/** The file as `applyDomain` writes it for `written`, with `change` merged into its routers. */
const file = (written: RoutedDomain = domain, change: Record<string, unknown> = {}) => {
  const { appName, uniqueConfigKey: key } = written;
  const rule = `Host(\`${written.host}\`)${
    written.path !== null && written.path !== "/" ? ` && PathPrefix(\`${written.path}\`)` : ""
  }`;
  const router = (entryPoint: string) => ({
    rule,
    service: `${appName}-service-${key}`,
    middlewares: [],
    entryPoints: [entryPoint],
  });
  return stringify({
    http: {
      routers: {
        [`${appName}-router-${key}`]: router(written.customEntrypoint ?? "web"),
        ...(written.https && written.customEntrypoint === null
          ? { [`${appName}-router-websecure-${key}`]: router("websecure") }
          : {}),
        ...change,
      },
      services: {
        [`${appName}-service-${key}`]: {
          loadBalancer: {
            servers: [{ url: `http://${appName}:${written.port ?? 80}` }],
            passHostHeader: true,
          },
        },
      },
    },
  });
};

describe("route file", () => {
  it.each([
    ["a plain domain", domain],
    ["a path prefix", { ...domain, path: "/api" }],
    ["HTTPS", { ...domain, https: true }],
    ["HTTPS on a custom entrypoint", { ...domain, https: true, customEntrypoint: "internal" }],
    ["no port, which Dokploy sends to 80", { ...domain, port: null }],
  ] as const)("finds the route of %s", (_, written) => {
    expect(routes(file(written), written)).toBe(true);
  });

  it.each([
    ["another host", file({ ...domain, host: "alchemy-test-b.invalid" })],
    ["another path", file({ ...domain, path: "/api" })],
    ["another port", file({ ...domain, port: 8080 })],
    ["another domain's key", file({ ...domain, uniqueConfigKey: 32 })],
    ["another application", file({ ...domain, appName: "other-abc123" })],
    ["nothing", ""],
    ["text that is not YAML", "http: [unclosed"],
    ["a list", "- http"],
  ] as const)("finds no route in a file for %s", (_, text) => {
    expect(routes(text, domain)).toBe(false);
  });

  it("finds no HTTPS route in a file without the secure router", () => {
    expect(routes(file(domain), { ...domain, https: true })).toBe(false);
  });
});
