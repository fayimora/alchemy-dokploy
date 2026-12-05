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
  /** The middlewares set on the domain in the dashboard, which Dokploy appends to a serving router. */
  readonly middlewares: ReadonlyArray<string>;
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

/**
 * The host as Dokploy writes it into a router's rule: the hostname
 * `new URL` gives, so `127.1` becomes `127.0.0.1` and a name is lowercase
 * and in punycode (`toPunycode` in `P/utils/traefik/domain.ts`).
 */
export const ruleHost = (host: string): string => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return host;
  }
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
 * A serving router ends with the domain's own middlewares, after the ones
 * Dokploy makes for the path, redirects, security and forward auth; only
 * there may `redirect-to-https` appear, and only when the domain sets it.
 * Text that is not a YAML mapping routes nothing.
 */
export const routes = (text: string, domain: RoutedDomain): boolean => {
  const file = sections(text);
  if (file === undefined) return false;
  const { appName, uniqueConfigKey: key, customEntrypoint } = domain;
  const service = `${appName}-service-${key}`;
  const rule = `Host(\`${ruleHost(domain.host)}\`)${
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
  // Dokploy's own middlewares come first and never include the redirect;
  // the domain's own come last.
  const own = domain.middlewares;
  const serving = (value: unknown) => {
    const list: ReadonlyArray<unknown> = Array.isArray(value) ? value : [];
    if (list.length < own.length) return false;
    const generated = list.slice(0, list.length - own.length);
    return sameList(list.slice(generated.length), own) && !generated.includes(REDIRECT);
  };
  const routed = (name: string, entryPoint: string, tls: boolean, redirect: boolean) => {
    const router = record(file.routers[name]);
    if (router === undefined) return false;
    return (
      router.rule === rule &&
      router.service === service &&
      sameList(router.entryPoints, [entryPoint]) &&
      (redirect ? sameList(router.middlewares, [REDIRECT]) : serving(router.middlewares)) &&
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

/** The routers a route file holds for one domain key, and the host the first one's rule names. */
export interface KeyedRouters {
  readonly routers: ReadonlyArray<string>;
  readonly host: string | undefined;
}

/**
 * The routers in the route file `text` named for a domain of `appName`
 * (`<appName>-router-<key>` or `<appName>-router-websecure-<key>`), by
 * the domain's key. Empty for no file, `null`, and for text that is not
 * a YAML mapping.
 */
export const keyedRouters = (
  text: string | null,
  appName: string,
): ReadonlyMap<number, KeyedRouters> => {
  const found = new Map<number, { routers: Array<string>; host: string | undefined }>();
  const file = text === null ? undefined : sections(text);
  if (file === undefined) return found;
  const prefix = `${appName}-router-`;
  for (const [name, value] of Object.entries(file.routers)) {
    if (!name.startsWith(prefix)) continue;
    const rest = name.slice(prefix.length).replace(/^websecure-/, "");
    if (!/^\d+$/.test(rest)) continue;
    const key = Number(rest);
    const rule = record(value)?.rule;
    const host = typeof rule === "string" ? /Host\(`([^`]*)`\)/.exec(rule)?.[1] : undefined;
    const entry = found.get(key) ?? { routers: [], host: undefined };
    entry.routers.push(name);
    entry.host ??= host;
    found.set(key, entry);
  }
  return found;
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
