import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect } from "effect";
import * as GitProviderApi from "./api/gitProvider.ts";
import { GitConnectionUnsupported } from "./internal/GitConnection.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** A GitHub App connection, as a lookup reads it, without the app's secrets. */
export interface GitHubConnectionAttributes {
  gitProviderId: string;
  /** The id an application's GitHub source takes. */
  githubId: string;
  /** The name the dashboard shows. */
  name: string;
  githubAppName: string | null;
  githubInstallationId: string | null;
  /** Whether the app has its private key, app id and installation id, which a clone needs. */
  configured: boolean;
  /** The Dokploy instance and organization the connection lives in. */
  target: TargetStamp;
}

/** Find a GitHub connection by its `githubId`. */
export type GitHubConnectionLookup = { readonly githubId: string };

export type GitHubConnection = Resource<
  "Dokploy.GitHubConnection",
  never,
  GitHubConnectionAttributes,
  never,
  Providers,
  GitHubConnectionLookup
>;

/**
 * A GitHub App connection, read without being managed. Only
 * `Dokploy.GitHubConnection.lookup({ githubId })` is offered: Dokploy makes
 * GitHub connections only through the GitHub App flow in the dashboard.
 * The lookup sees connections the API key's user owns or that are shared
 * with the organization.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const github = Dokploy.GitHubConnection.lookup({ githubId: "Abc123" });
 * ```
 */
export const GitHubConnection = Resource<GitHubConnection>("Dokploy.GitHubConnection");

export const GitHubConnectionProvider = () =>
  Provider.succeed(GitHubConnection, {
    lookup: Effect.fn(function* ({ githubId }) {
      const stamp = yield* (yield* Target).bind();
      const row = (yield* GitProviderApi.all()).find((item) => item.github?.githubId === githubId);
      if (row?.github == null) return undefined;
      return {
        gitProviderId: row.gitProviderId,
        githubId: row.github.githubId,
        name: row.name,
        githubAppName: row.github.githubAppName,
        githubInstallationId: row.github.githubInstallationId,
        configured: row.github.isConfigured,
        target: stamp,
      } satisfies GitHubConnectionAttributes;
    }),

    reconcile: () =>
      Effect.fail(new GitConnectionUnsupported({ provider: "github", reason: "create" })),

    // Nothing is ever created, so there is nothing to delete.
    delete: () => Effect.void,
  });
