import { readFileSync } from "node:fs";
import type { GitProviderType } from "../src/api/gitProvider.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { EMPTY, fakeServices, lost, type Intercept } from "./fakeReferences.ts";
import { intercepted, ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps Git provider connections in memory: the
// shared `git_provider` row and one typed row each, and answers as Dokploy
// v0.31.4 does (`probes/fixtures/deps-b/providers/`, `routers/gitlab.ts`,
// `bitbucket.ts`, `gitea.ts`, `github.ts`, `git-provider.ts`). The typed
// `.one` reads and `bitbucket.update` carry the connection's secrets;
// seeded rows carry {@link GIT_CANARY} there. `gitProvider.remove` deletes
// both rows and sets every service's typed id to null. Every request is
// recorded.

export const GIT_CANARY = "alchemy-test-git-canary-1b8f";

const sample = (name: string) =>
  JSON.parse(
    JSON.stringify(
      JSON.parse(
        readFileSync(
          new URL(`../probes/fixtures/deps-b/providers/${name}.json`, import.meta.url),
          "utf8",
        ),
      ).sample,
    ).replaceAll("canary-<redacted>", GIT_CANARY),
  );

const stripShared = ({ gitProvider: _, ...row }: Record<string, any>) => row;

// The probe's typed rows, secrets set to the canary, as a fresh create stores them.
const TYPED: Record<GitProviderType, Record<string, unknown>> = {
  gitlab: stripShared(sample("gitlab.one.created")),
  bitbucket: stripShared(sample("bitbucket.one.created")),
  gitea: {
    ...stripShared(sample("gitea.one.created")),
    clientId: null,
    clientSecret: null,
    accessToken: GIT_CANARY,
    refreshToken: null,
    expiresAt: null,
  },
  // From `db/schema/github.ts`; no GitHub App was probed.
  github: {
    githubId: "gh",
    githubAppName: "alchemy-test-app",
    githubAppId: 1,
    githubClientId: "alchemy-test-client",
    githubClientSecret: GIT_CANARY,
    githubInstallationId: "1",
    githubPrivateKey: GIT_CANARY,
    githubWebhookSecret: GIT_CANARY,
    githubUrl: "https://github.com",
  },
};

const SHARED = sample("gitlab.one.created").gitProvider;

// The fields `bitbucket.update` writes (`services/bitbucket.ts`).
const BITBUCKET_FIELDS = [
  "bitbucketUsername",
  "bitbucketEmail",
  "appPassword",
  "apiToken",
  "bitbucketWorkspaceName",
];

const label = (type: GitProviderType) => `${type[0]!.toUpperCase()}${type.slice(1)}`;

/** The shared row of a connection, as Dokploy stores it. */
export type SharedRecord = Record<string, any> & {
  gitProviderId: string;
  name: string;
  providerType: GitProviderType;
};

/** A typed row, secrets included. */
export type TypedRecord = Record<string, any> & { gitProviderId: string };

export const fakeGitProvider = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const shared = new Map<string, SharedRecord>();
  const typed: Record<GitProviderType, Map<string, TypedRecord>> = {
    gitlab: new Map(),
    bitbucket: new Map(),
    gitea: new Map(),
    github: new Map(),
  };
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0, giteaReach: "ok" as "ok" | "unauthorized" | "unreachable" };

  const add = (
    type: GitProviderType,
    id: string,
    change: Record<string, unknown> = {},
    name = `alchemy-test-${id}`,
  ) => {
    const gitProviderId = `gp-${id}`;
    shared.set(gitProviderId, {
      ...SHARED,
      gitProviderId,
      name,
      providerType: type,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, shared.size)).toISOString(),
      organizationId: "org-1",
      userId: "u1",
    });
    typed[type].set(id, { ...TYPED[type], ...change, [`${type}Id`]: id, gitProviderId });
    return gitProviderId;
  };

  const missing = (type: GitProviderType, procedure: string) =>
    refusal(procedure, 404, `${label(type)} Provider not found`);

  const one = (type: GitProviderType) => (_body: unknown, url: URL) => {
    const row = typed[type].get(url.searchParams.get(`${type}Id`) ?? "");
    return row === undefined
      ? missing(type, `${type}.one`)
      : ok({ ...row, gitProvider: shared.get(row.gitProviderId) });
  };

  const create = (type: GitProviderType) => (body: any) => {
    const { name, authId: _, ...fields } = body;
    if (typeof name !== "string") {
      return refusal(`${type}.create`, 400, `Error creating this ${label(type)} provider`);
    }
    const id = `${type}${++state.ids}`;
    // Columns not sent stay null.
    const empty = Object.fromEntries(Object.keys(TYPED[type]).map((key) => [key, null]));
    add(type, id, { ...empty, ...fields }, name);
    return type === "gitea"
      ? ok({ giteaId: id, clientId: fields.clientId ?? null, giteaUrl: fields.giteaUrl })
      : EMPTY;
  };

  // An update renames the shared row it finds from the typed one, ignoring
  // the `gitProviderId` sent, and writes the fields sent to the typed row.
  const update =
    (type: GitProviderType, answer: (row: TypedRecord) => Reply) =>
    (body: any): Reply => {
      const { gitProviderId: _, name, [`${type}Id`]: id, ...fields } = body;
      const row = typed[type].get(id);
      if (row === undefined) return missing(type, `${type}.update`);
      if (typeof name === "string" && name !== "") shared.get(row.gitProviderId)!.name = name;
      Object.assign(row, fields);
      return answer(row);
    };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "gitlab.create": create("gitlab"),
    "bitbucket.create": create("bitbucket"),
    "gitea.create": create("gitea"),
    "gitlab.one": one("gitlab"),
    "bitbucket.one": one("bitbucket"),
    "gitea.one": one("gitea"),
    "github.one": one("github"),
    "gitlab.update": update("gitlab", () => EMPTY),
    "github.update": update("github", () => EMPTY),
    "gitea.update": update("gitea", () => ok({ success: true })),
    "bitbucket.update": (body) =>
      typed.bitbucket.has(body.bitbucketId) && !BITBUCKET_FIELDS.some((field) => field in body)
        ? {
            status: 500,
            body: {
              message: "No values to set",
              code: "INTERNAL_SERVER_ERROR",
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "bitbucket.update" },
            },
          }
        : update("bitbucket", (row) => ok({ ...row }))(body),
    "gitea.testConnection": (body) => {
      if (!typed.gitea.has(body.giteaId)) return missing("gitea", "gitea.testConnection");
      return state.giteaReach === "ok"
        ? ok("Found 1 repositories")
        : refusal(
            "gitea.testConnection",
            400,
            state.giteaReach === "unauthorized"
              ? "Failed to connect to Gitea API: 401 Unauthorized"
              : "fetch failed",
          );
    },
    "gitProvider.getAll": () =>
      ok(
        [...shared.values()].reverse().map((row) => {
          const of = (type: GitProviderType) =>
            [...typed[type].values()].find((child) => child.gitProviderId === row.gitProviderId);
          const gitlab = of("gitlab");
          const bitbucket = of("bitbucket");
          const gitea = of("gitea");
          const github = of("github");
          return {
            ...row,
            isOwner: true,
            gitlab:
              gitlab === undefined
                ? null
                : {
                    gitlabId: gitlab.gitlabId,
                    applicationId: gitlab.applicationId,
                    gitlabUrl: gitlab.gitlabUrl,
                    isConfigured: Boolean(gitlab.accessToken && gitlab.refreshToken),
                  },
            bitbucket:
              bitbucket === undefined
                ? null
                : {
                    bitbucketId: bitbucket.bitbucketId,
                    bitbucketUsername: bitbucket.bitbucketUsername,
                    isConfigured: false,
                    isDeprecated: Boolean(bitbucket.appPassword && !bitbucket.apiToken),
                  },
            gitea:
              gitea === undefined
                ? null
                : {
                    giteaId: gitea.giteaId,
                    giteaUrl: gitea.giteaUrl,
                    clientId: gitea.clientId,
                    isConfigured: Boolean(gitea.accessToken && gitea.refreshToken),
                  },
            github:
              github === undefined
                ? null
                : {
                    githubId: github.githubId,
                    githubAppName: github.githubAppName,
                    githubAppId: github.githubAppId,
                    githubInstallationId: github.githubInstallationId,
                    githubUrl: github.githubUrl,
                    isConfigured: Boolean(
                      github.githubPrivateKey && github.githubAppId && github.githubInstallationId,
                    ),
                  },
          };
        }),
      ),
    "gitProvider.remove": (body) => {
      const row = shared.get(body.gitProviderId);
      if (row === undefined) return refusal("gitProvider.remove", 400, "Git Provider not found");
      shared.delete(body.gitProviderId);
      for (const type of Object.keys(typed) as Array<GitProviderType>) {
        for (const [id, child] of typed[type]) {
          if (child.gitProviderId !== body.gitProviderId) continue;
          typed[type].delete(id);
          services.release(`${type}Id`, id);
        }
      }
      return ok(row);
    },
  };

  const fake = recordingDokploy({ ...intercepted(real, () => intercepts), ...routes });
  /** Every request that changes a connection, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) =>
        /^(gitlab|bitbucket|gitea|github|gitProvider)\.(create|update|remove)$/.test(
          call.procedure,
        ),
      )
      .map((call) => call.procedure);
  const reset = () => {
    services.reset();
    shared.clear();
    for (const map of Object.values(typed)) map.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(state, { ids: 0, giteaReach: "ok" });
  };
  return {
    ...fake,
    ...services,
    shared,
    typed,
    intercepts,
    gitState: state,
    writes,
    addConnection: add,
    reset,
  };
};

export type FakeGitProvider = ReturnType<typeof fakeGitProvider>;
