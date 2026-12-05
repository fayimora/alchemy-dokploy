import { parse } from "yaml";

// The route file Dokploy writes for an application into the dynamic
// directory of the Traefik that serves it: one YAML file named for the
// application, with a router named `<appName>-router-<key>` and a service
// named `<appName>-service-<key>` for each domain, where `<key>` is the
// domain's `uniqueConfigKey`. An HTTPS domain on the default entrypoints
// adds `<appName>-router-websecure-<key>`, and its `web` router then only
// redirects (`applyDomain`, `createRouterConfig` in
// `P/utils/traefik/domain.ts`, `createServiceConfig` in
// `P/utils/traefik/application.ts`).

/** What a domain row says Traefik routes, and to which application. */
export interface RoutedDomain {
  readonly appName: string;
  readonly uniqueConfigKey: number;
  readonly host: string;
  readonly path: string | null;
  readonly port: number | null;
  readonly https: boolean;
  readonly certificateType: "none" | "letsencrypt" | "custom";
  /** An entrypoint set in the dashboard, or `null` for `web` and `websecure`. */
  readonly customEntrypoint: string | null;
}

const REDIRECT = "redirect-to-https";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const sameList = (value: unknown, expected: ReadonlyArray<string>) =>
  Array.isArray(value) &&
  value.length === expected.length &&
  expected.every((item, index) => value[index] === item);

/** The routers and services of a route file, or `undefined` for text that is not a YAML mapping. */
const sections = (text: string) => {
  let file: unknown;
  try {
    file = parse(text);
  } catch {
    return undefined;
  }
  const mapping = record(file);
  if (mapping === undefined) return undefined;
  const http = record(mapping.http);
  return { routers: record(http?.routers) ?? {}, services: record(http?.services) ?? {} };
};

/** The names of a domain's two routers: `web` and `websecure`. */
export const routerNames = (appName: string, uniqueConfigKey: number) =>
  [
    `${appName}-router-${uniqueConfigKey}`,
    `${appName}-router-websecure-${uniqueConfigKey}`,
  ] as const;

/**
 * Whether the route file `text` routes `domain` exactly as Dokploy writes
 * it, and nothing an earlier write of the domain left: the router matches
 * the host and path on its entrypoint and forwards to the domain's
 * service; with HTTPS on the default entrypoints it only redirects, and
 * the secure router is there on `websecure` with the domain's
 * certificate resolver; without, there is no secure router and no
 * redirect; and the service forwards to the application's port alone.
 * Text that is not a YAML mapping routes nothing.
 */
export const routes = (text: string, domain: RoutedDomain): boolean => {
  const file = sections(text);
  if (file === undefined) return false;
  const { appName, uniqueConfigKey: key, customEntrypoint } = domain;
  const service = `${appName}-service-${key}`;
  const rule = `Host(\`${domain.host}\`)${
    domain.path !== null && domain.path !== "/" ? ` && PathPrefix(\`${domain.path}\`)` : ""
  }`;
  const secure = domain.https && customEntrypoint === null;
  // Dokploy sets `tls` only on a router that serves HTTPS, and leaves it
  // out for `none`. A custom resolver is set in the dashboard, so any is taken.
  const encrypted = (router: Record<string, unknown>) => {
    const resolver = record(router.tls)?.certResolver;
    if (domain.certificateType === "letsencrypt") return resolver === "letsencrypt";
    if (domain.certificateType === "none") return router.tls === undefined;
    return typeof resolver === "string";
  };
  const routed = (name: string, entryPoint: string, tls: boolean, redirect: boolean) => {
    const router = record(file.routers[name]);
    if (router === undefined) return false;
    const middlewares = Array.isArray(router.middlewares) ? router.middlewares : [];
    return (
      router.rule === rule &&
      router.service === service &&
      sameList(router.entryPoints, [entryPoint]) &&
      (redirect ? sameList(router.middlewares, [REDIRECT]) : !middlewares.includes(REDIRECT)) &&
      (tls ? encrypted(router) : router.tls === undefined)
    );
  };
  const [web, websecure] = routerNames(appName, key);
  const servers = record(record(file.services[service])?.loadBalancer)?.servers;
  return (
    routed(web, customEntrypoint ?? "web", domain.https && customEntrypoint !== null, secure) &&
    (secure
      ? routed(websecure, "websecure", true, false)
      : file.routers[websecure] === undefined) &&
    Array.isArray(servers) &&
    servers.length === 1 &&
    record(servers[0])?.url === `http://${appName}:${domain.port ?? 80}`
  );
};

/**
 * The names of the routers in the route file `text`, or `undefined` for
 * text that is not a YAML mapping. No file, `null`, has none: the caller
 * must know that `null` means no file, which Dokploy also answers when it
 * could not read one.
 */
export const routersIn = (text: string | null): ReadonlySet<string> | undefined => {
  if (text === null) return new Set();
  const file = sections(text);
  return file === undefined ? undefined : new Set(Object.keys(file.routers));
};
