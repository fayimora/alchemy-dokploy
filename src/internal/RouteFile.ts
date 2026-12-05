import { parse } from "yaml";

// The route file Dokploy writes for an application into the dynamic
// directory of the Traefik that serves it: one YAML file named for the
// application, with a router named `<appName>-router-<key>` and a service
// named `<appName>-service-<key>` for each domain, where `<key>` is the
// domain's `uniqueConfigKey`. An HTTPS domain on the default entrypoints
// adds `<appName>-router-websecure-<key>` (`applyDomain`,
// `createRouterConfig` in `P/utils/traefik/domain.ts`, `createServiceConfig`
// in `P/utils/traefik/application.ts`).

/** What a domain row says Traefik routes, and to which application. */
export interface RoutedDomain {
  readonly appName: string;
  readonly uniqueConfigKey: number;
  readonly host: string;
  readonly path: string | null;
  readonly port: number | null;
  readonly https: boolean;
  readonly customEntrypoint: string | null;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * Whether the route file `text` routes `domain` as Dokploy writes it: its
 * router matches the host and path, its HTTPS router is there when it
 * should be, and its service forwards to the application's port. Text that
 * is not a YAML mapping routes nothing.
 */
export const routes = (text: string, domain: RoutedDomain): boolean => {
  let file: unknown;
  try {
    file = parse(text);
  } catch {
    return false;
  }
  const http = record(record(file)?.http);
  const routers = record(http?.routers);
  const services = record(http?.services);
  const { appName, uniqueConfigKey: key } = domain;
  const service = `${appName}-service-${key}`;
  const rule = `Host(\`${domain.host}\`)${
    domain.path !== null && domain.path !== "/" ? ` && PathPrefix(\`${domain.path}\`)` : ""
  }`;
  const routed = (name: string) => {
    const router = record(routers?.[name]);
    return router?.rule === rule && router.service === service;
  };
  const servers = record(record(services?.[service])?.loadBalancer)?.servers;
  const url = Array.isArray(servers) ? record(servers[0])?.url : undefined;
  const secure = domain.https && domain.customEntrypoint === null;
  return (
    routed(`${appName}-router-${key}`) &&
    (!secure || routed(`${appName}-router-websecure-${key}`)) &&
    url === `http://${appName}:${domain.port ?? 80}`
  );
};
