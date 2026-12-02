import { Resource } from "alchemy/Resource";
import { Effect, type Redacted } from "effect";
import * as GitProviderApi from "./api/gitProvider.ts";
import {
  checkOptionalText,
  checkSecret,
  checkUrl,
  connectionProvider,
  GitConnectionUnsupported,
  type ConnectionAttributes,
} from "./internal/GitConnection.ts";
import type { Providers } from "./Providers.ts";

export interface GiteaConnectionProps {
  /** Gitea's URL as people open it, shown in links. No user info, query or fragment. */
  url: string;
  /**
   * The URL Dokploy clones from and calls Gitea's API at, when it differs
   * from `url`, such as `http://gitea:3000` on `dokploy-network`.
   */
  internalUrl?: string;
  /**
   * A Gitea access token with read access to the repositories to deploy.
   * Dokploy uses it as given and never refreshes it. It sits in state as
   * given, `Redacted`, unless the state store encrypts it.
   */
  accessToken: Redacted.Redacted<string>;
}

export interface GiteaConnectionAttributes extends ConnectionAttributes {
  /** The id an application's Gitea source takes. */
  giteaId: string;
  url: string;
  internalUrl: string | null;
}

export type GiteaConnection = Resource<
  "Dokploy.GiteaConnection",
  GiteaConnectionProps,
  GiteaConnectionAttributes,
  never,
  Providers
>;

/**
 * A Dokploy connection to a Gitea server, with an access token. Every
 * deploy that writes it lists the token's repositories through Dokploy
 * (`gitea.testConnection`), and fails with `GitConnectionFailed` when
 * Gitea refuses the token or cannot be reached.
 *
 * The connection's name in the dashboard is its ownership marker. It
 * belongs to the API key's user and is not shared with the organization;
 * a dashboard user can share it. OAuth fields are refused: Dokploy would
 * refresh the token and write it over the one this resource manages.
 * Destroy refuses while an application or Compose service uses it.
 * Existing connections cannot be adopted. Needs an owner's or an admin's
 * API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const gitea = yield* Dokploy.GiteaConnection("Gitea", {
 *   url: "https://git.example.com",
 *   internalUrl: "http://gitea:3000",
 *   accessToken: Redacted.make(process.env.GITEA_TOKEN!),
 * });
 * ```
 */
export const GiteaConnection = Resource<GiteaConnection>("Dokploy.GiteaConnection");

/** The props, checked. */
export interface DesiredGitea {
  readonly url: string;
  readonly internalUrl: string | null;
  readonly accessToken: Redacted.Redacted<string>;
}

// With these Dokploy refreshes the token itself (`utils/providers/gitea.ts`).
const OAUTH_FIELDS = ["clientId", "clientSecret", "refreshToken", "expiresAt", "redirectUri"];

export const GiteaConnectionProvider = () =>
  connectionProvider(GiteaConnection, {
    type: "Dokploy.GiteaConnection",
    provider: "gitea",
    idKey: "giteaId",
    urls: ["url", "internalUrl"],
    check: (props: GiteaConnectionProps, invalid) =>
      Effect.gen(function* () {
        if (OAUTH_FIELDS.some((field) => field in (props as object))) {
          return yield* new GitConnectionUnsupported({ provider: "gitea", reason: "oauth" });
        }
        const url = yield* checkUrl(invalid, "url", props.url);
        const internalUrl = yield* checkOptionalText(invalid, "internalUrl", props.internalUrl);
        if (internalUrl !== null) yield* checkUrl(invalid, "internalUrl", internalUrl);
        const accessToken = yield* checkSecret(invalid, "accessToken", props.accessToken);
        return { url, internalUrl, accessToken } satisfies DesiredGitea;
      }),
    fields: (desired) => ({ url: desired.url, internalUrl: desired.internalUrl }),
    read: (row: GitProviderApi.GiteaRow) => ({
      url: row.giteaUrl,
      internalUrl: row.giteaInternalUrl,
    }),
    typedIdOf: (row) => row.gitea?.giteaId,
    create: (desired, name) =>
      GitProviderApi.createGitea({
        name,
        giteaUrl: desired.url,
        giteaInternalUrl: desired.internalUrl,
        accessToken: desired.accessToken,
      }),
    one: GitProviderApi.oneGitea,
    write: (desired, name, ids) =>
      GitProviderApi.updateGitea({
        name,
        giteaUrl: desired.url,
        giteaInternalUrl: desired.internalUrl,
        accessToken: desired.accessToken,
        giteaId: ids.typedId,
        gitProviderId: ids.gitProviderId,
      }),
    verify: GitProviderApi.testGitea,
  });
