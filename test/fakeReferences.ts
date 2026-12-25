import { readFileSync } from "node:fs";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import { lost, type Intercept } from "./fakeDatabase.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// The applications, Compose services and servers of a Dokploy instance, in
// memory, with the columns that name SSH keys, registries, Git connections
// and servers, and their domains, as Dokploy v0.31.4 answers
// `application.one`, `compose.one`, `server.all` and `project.all`
// (`probes/fixtures/deps-a/`, `probes/fixtures/deps-b/references/`). Each
// answer carries {@link SERVICE_CANARY} where Dokploy puts a secret: the
// service's env and pull password, a server's metrics token. The fakes of
// SSH keys, registries, certificates, notifications and Git connections
// build on it, so their removals can reach the services that use them.

export const SERVICE_CANARY = "alchemy-test-service-canary-7d31";

export const ENVIRONMENT_ID = "e1";
export const PROJECT_ID = "p1";

const deps = (name: string) =>
  JSON.parse(readFileSync(new URL(`../probes/fixtures/${name}.json`, import.meta.url), "utf8"))
    .sample;

/** A 200 with no body, as a handler that returns nothing answers. */
export const EMPTY: Reply = { status: 200, body: "", contentType: "application/json" };

/** The columns of a service that name other rows, as Dokploy stores them. */
export type ServiceRecord = Record<string, any> & {
  sourceType: string;
  customGitSSHKeyId: string | null;
  gitlabId: string | null;
  bitbucketId: string | null;
  giteaId: string | null;
  githubId: string | null;
  serverId: string | null;
  domains: Array<Record<string, unknown>>;
};

/** A server as Dokploy stores it, with what `server.all` answers. */
export type ServerRecord = Record<string, any> & { serverId: string; sshKeyId: string | null };

const SERVER = deps("deps-a/server/server.all")[0];
const DOMAIN = deps("deps-a/certificate/domain.create.https-none");

const SERVICE_COLUMNS = {
  sourceType: "docker",
  customGitUrl: null,
  customGitSSHKeyId: null,
  gitlabId: null,
  bitbucketId: null,
  giteaId: null,
  githubId: null,
  serverId: null,
  gitlab: null,
  bitbucket: null,
  gitea: null,
  github: null,
  server: null,
  domains: [],
};

/** A domain row as a service nests it. */
export const domainRow = (
  domainId: string,
  host: string,
  change: Record<string, unknown> = {},
) => ({
  ...DOMAIN,
  domainId,
  host,
  https: false,
  certificateType: "none",
  ...change,
});

/**
 * Answer each procedure of `real` through its intercept, if a test set
 * one, so the test can lose an answer or change a row first.
 */
export const intercepted = (
  real: Record<string, (body: any, url: URL) => Reply>,
  intercepts: Record<string, Intercept>,
): Record<string, Route> =>
  Object.fromEntries(
    Object.entries(real).map(([procedure, answer]) => [
      procedure,
      (body: any, url: URL) => {
        const intercept = intercepts[procedure];
        return intercept === undefined
          ? answer(body, url)
          : intercept(body, url, () => answer(body, url));
      },
    ]),
  );

/**
 * The services and servers, and the routes that read them. A family fake
 * spreads `routes` into its own and changes the maps as Dokploy's
 * cascades do.
 */
export const fakeServices = () => {
  const applications = new Map<string, ServiceRecord>();
  const composes = new Map<string, ServiceRecord>();
  const servers = new Map<string, ServerRecord>();
  const state = {
    role: "owner",
    /** Projects without services, besides {@link PROJECT_ID}. */
    projects: [] as Array<string>,
  };

  const serviceOne =
    (map: Map<string, ServiceRecord>, key: "applicationId" | "composeId", procedure: string) =>
    (_body: unknown, url: URL) => {
      const id = url.searchParams.get(key) ?? "";
      const row = map.get(id);
      return row === undefined
        ? refusal(procedure, 404, "Service not found")
        : ok({
            appName: `${id}-x1y2z3`,
            ...structuredClone(row),
            [key]: id,
            env: `TOKEN=${SERVICE_CANARY}`,
            ...(key === "applicationId" ? { username: "puller", password: SERVICE_CANARY } : {}),
            environment: {
              environmentId: ENVIRONMENT_ID,
              projectId: PROJECT_ID,
              env: `TOKEN=${SERVICE_CANARY}`,
              project: { projectId: PROJECT_ID, organizationId: "org-1" },
            },
          });
    };

  const routes: Record<string, (body: any, url: URL) => Reply> = {
    "user.get": () => ok({ organizationId: "org-1", role: state.role }),
    "application.one": serviceOne(applications, "applicationId", "application.one"),
    "compose.one": serviceOne(composes, "composeId", "compose.one"),
    "server.all": () =>
      ok(
        [...servers.values()].map((row) => ({
          ...row,
          metricsConfig: {
            ...SERVER.metricsConfig,
            server: { ...SERVER.metricsConfig.server, token: SERVICE_CANARY },
          },
        })),
      ),
    "project.all": () =>
      ok([
        {
          projectId: PROJECT_ID,
          name: "app",
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [
            {
              environmentId: ENVIRONMENT_ID,
              name: "production",
              isDefault: true,
              ...Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []])),
              applications: [...applications.keys()].map((applicationId) => ({
                applicationId,
                appName: `${applicationId}-x1y2z3`,
                name: applicationId,
              })),
              compose: [...composes.keys()].map((composeId) => ({
                composeId,
                appName: `${composeId}-x1y2z3`,
                name: composeId,
              })),
            },
          ],
        },
        ...state.projects.map((projectId) => ({
          projectId,
          name: projectId,
          description: null,
          organizationId: "org-1",
          env: "",
          projectTags: [],
          environments: [],
        })),
      ]),
  };

  /** An application with a Docker source and no reference unless `change` sets one. */
  const addApplication = (applicationId: string, change: Partial<ServiceRecord> = {}) => {
    applications.set(applicationId, {
      ...SERVICE_COLUMNS,
      registryId: null,
      buildRegistryId: null,
      rollbackRegistryId: null,
      buildServerId: null,
      registry: null,
      ...change,
    });
  };

  /** A raw Compose service with no reference unless `change` sets one. */
  const addCompose = (composeId: string, change: Partial<ServiceRecord> = {}) => {
    composes.set(composeId, { ...SERVICE_COLUMNS, sourceType: "raw", ...change });
  };

  /** A server like the probe's, connecting with `sshKeyId`. */
  const addServer = (serverId: string, sshKeyId: string | null) => {
    servers.set(serverId, { ...SERVER, serverId, name: `alchemy-test-${serverId}`, sshKeyId });
  };

  /** Set `column` to null on every service and server whose `column` is `id`, as a cascade does. */
  const release = (column: string, id: string) => {
    for (const row of [...applications.values(), ...composes.values(), ...servers.values()]) {
      if (row[column] === id) row[column] = null;
    }
  };

  const reset = () => {
    applications.clear();
    composes.clear();
    servers.clear();
    state.role = "owner";
    state.projects = [];
  };

  return {
    applications,
    composes,
    servers,
    serviceState: state,
    routes,
    addApplication,
    addCompose,
    addServer,
    release,
    reset,
  };
};

export type FakeServices = ReturnType<typeof fakeServices>;

/** A fake Dokploy that holds only services and servers, for the reference inventory. */
export const fakeReferences = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const intercepts: Record<string, Intercept> = {};
  const fake = recordingDokploy({ ...intercepted(services.routes, intercepts), ...routes });
  const reset = () => {
    services.reset();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
  };
  return { ...fake, ...services, intercepts, reset };
};

export type FakeReferences = ReturnType<typeof fakeReferences>;
