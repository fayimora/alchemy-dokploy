import { describe, expect, it } from "@effect/vitest";
import { parse, stringify } from "yaml";
import { routersIn, routes, type RoutedDomain } from "../src/internal/RouteFile.ts";

// The route file Dokploy writes for an application, read back to confirm
// a domain's route on a remote server.

const domain: RoutedDomain = {
  appName: "web-abc123",
  uniqueConfigKey: 31,
  host: "alchemy-test-a.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
  customEntrypoint: null,
  middlewares: [],
};

const secure: RoutedDomain = { ...domain, https: true, certificateType: "letsencrypt" };

/**
 * The routers of `written` as `createRouterConfig` in Dokploy v0.31.4
 * builds them: with HTTPS on the default entrypoints the `web` router
 * only redirects, a router that serves HTTPS names the certificate
 * resolver unless the type is `none`, and a serving router puts the
 * domain's own middlewares after `generated`, Dokploy's for the path,
 * redirects, security and forward auth. The host goes through `new URL`.
 */
const routersOf = (written: RoutedDomain, generated: ReadonlyArray<string> = []) => {
  const { appName, uniqueConfigKey: key, customEntrypoint } = written;
  const rule = `Host(\`${new URL(`http://${written.host}`).hostname}\`)${
    written.path !== null && written.path !== "/" ? ` && PathPrefix(\`${written.path}\`)` : ""
  }`;
  const router = (entryPoint: string) => {
    const redirect = entryPoint === "web" && written.https && customEntrypoint === null;
    const encrypted =
      (entryPoint === "websecure" || (customEntrypoint !== null && written.https)) &&
      written.certificateType === "letsencrypt";
    return {
      rule,
      service: `${appName}-service-${key}`,
      middlewares: redirect ? ["redirect-to-https"] : [...generated, ...written.middlewares],
      entryPoints: [entryPoint],
      ...(encrypted ? { tls: { certResolver: "letsencrypt" } } : {}),
    };
  };
  return {
    [`${appName}-router-${key}`]: router(customEntrypoint ?? "web"),
    ...(written.https && customEntrypoint === null
      ? { [`${appName}-router-websecure-${key}`]: router("websecure") }
      : {}),
  };
};

/** The file as `applyDomain` writes it for `written`, with `change` merged into its routers. */
const file = (written: RoutedDomain = domain, change: Record<string, unknown> = {}) => {
  const { appName, uniqueConfigKey: key } = written;
  return stringify({
    http: {
      routers: { ...routersOf(written), ...change },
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

const web = `${domain.appName}-router-31`;
const websecure = `${domain.appName}-router-websecure-31`;

describe("route file", () => {
  it.each([
    ["a plain domain", domain],
    ["a path prefix", { ...domain, path: "/api" }],
    ["HTTPS", secure],
    ["HTTPS with a certificate Traefik picks by SNI", { ...secure, certificateType: "none" }],
    ["HTTPS on a custom entrypoint", { ...secure, customEntrypoint: "internal" }],
    ["HTTP on a custom entrypoint", { ...domain, customEntrypoint: "internal" }],
    ["no port, which Dokploy sends to 80", { ...domain, port: null }],
    ["a host Dokploy normalizes, 127.1 for 127.0.0.1", { ...domain, host: "127.1" }],
    [
      "a redirect-to-https middleware set on the domain",
      { ...domain, middlewares: ["redirect-to-https"] },
    ],
    [
      "HTTPS with middlewares set on the domain",
      { ...secure, middlewares: ["redirect-to-https", "headers@file"] },
    ],
  ] as const)("finds the route of %s", (_, written) => {
    expect(routes(file(written), written)).toBe(true);
  });

  it("finds the route of a domain with Dokploy's own middlewares before the domain's", () => {
    const written = { ...domain, path: "/api", middlewares: ["headers@file"] };
    const generated = [`stripprefix-${domain.appName}-31`, `auth-${domain.appName}`];
    const text = file(written, { [web]: routersOf(written, generated)[web] });
    expect(routes(text, written)).toBe(true);
  });

  it.each([
    ["is missing", { ...domain, middlewares: ["headers@file"] }, file(domain)],
    [
      "comes before Dokploy's own",
      { ...domain, middlewares: ["headers@file"] },
      file(domain, {
        [web]: { ...routersOf(domain)[web], middlewares: ["headers@file", "auth-web-abc123"] },
      }),
    ],
    [
      "is the redirect, which the domain does not set",
      domain,
      file(domain, { [web]: routersOf({ ...domain, middlewares: ["redirect-to-https"] })[web] }),
    ],
  ] as const)("finds no route whose own middleware %s", (_, written, text) => {
    expect(routes(text, written)).toBe(false);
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

  it.each([
    ["without the secure router", file(domain)],
    [
      "whose web router does not redirect",
      file(secure, { [web]: { ...routersOf(domain)[web], middlewares: [] } }),
    ],
    ["with another certificate resolver", file({ ...secure, certificateType: "none" })],
  ] as const)("finds no HTTPS route in a file %s", (_, text) => {
    expect(routes(text, secure)).toBe(false);
  });

  it("finds no HTTP route in the file an earlier HTTPS write left", () => {
    // The same host, port and service: only the secure router and the
    // redirect tell them apart.
    expect(routes(file(secure), domain)).toBe(false);
    expect(routes(file(secure, { [websecure]: undefined }), domain)).toBe(false);
    // Only the secure router is left over.
    expect(routes(file(domain, { [websecure]: routersOf(secure)[websecure] }), domain)).toBe(false);
  });

  it("finds no route for a certificate type the file no longer serves", () => {
    expect(routes(file(secure), { ...secure, certificateType: "none" })).toBe(false);
  });

  it.each([
    [
      "the default entrypoint for a custom one",
      file(domain),
      { ...domain, customEntrypoint: "internal" },
    ],
    [
      "a custom entrypoint for the default one",
      file({ ...domain, customEntrypoint: "internal" }),
      domain,
    ],
  ] as const)("finds no route on %s", (_, text, written) => {
    expect(routes(text, written)).toBe(false);
  });

  it("finds no route whose service forwards to a second server too", () => {
    const parsed = parse(file(domain)) as {
      http: { services: Record<string, { loadBalancer: { servers: Array<{ url: string }> } }> };
    };
    parsed.http.services[`${domain.appName}-service-31`]!.loadBalancer.servers.push({
      url: "http://other:80",
    });
    expect(routes(stringify(parsed), domain)).toBe(false);
  });

  it("lists the routers of a file, none for no file, and nothing it can trust for text that is not a mapping", () => {
    expect(routersIn(file(secure))).toEqual(new Set([web, websecure]));
    expect(routersIn(null)).toEqual(new Set());
    expect(routersIn("http: [unclosed")).toBeUndefined();
    expect(routersIn("- http")).toBeUndefined();
  });
});
