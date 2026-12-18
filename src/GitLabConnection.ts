import * as DokployGitlab from "@distilled.cloud/dokploy/gitlab";
import { isResolved } from "alchemy/Diff";
import { Resource } from "alchemy/Resource";
import { Effect, Schema, type Redacted } from "effect";
import { Present } from "./api/application.ts";
import * as GitProviderApi from "./api/gitProvider.ts";
import { query, whenNotFound } from "./api/operation.ts";
import {
  checkOptionalText,
  checkSecret,
  checkUrl,
  checkedAtDeclaration,
  connectionProvider,
  isText,
  type ConnectionAttributes,
  type SensitiveProps,
} from "./internal/GitConnection.ts";
import type { Providers } from "./Providers.ts";

export interface GitLabConnectionProps {
  /**
   * GitLab's URL, where people sign in to complete the connection. No user
   * info, query or fragment. Changing it replaces the connection.
   */
  url: string;
  /**
   * The URL Dokploy clones from and calls GitLab's API at, when it differs
   * from `url`. Changing it replaces the connection.
   */
  internalUrl?: string;
  /** The GitLab OAuth application's id. Changing it replaces the connection. */
  applicationId: string;
  /**
   * The OAuth application's secret. It sits in state as given, `Redacted`,
   * unless the state store encrypts it.
   */
  secret: Redacted.Redacted<string>;
  /** The OAuth application's redirect URI: Dokploy's `/api/providers/gitlab/callback`. */
  redirectUri: string;
  /** Only repositories of this group are listed. */
  groupName?: string;
}

export interface GitLabConnectionAttributes extends ConnectionAttributes {
  /** The id an application's GitLab source takes. */
  gitlabId: string;
  url: string;
  internalUrl: string | null;
  applicationId: string;
  redirectUri: string;
  groupName: string | null;
  /**
   * Whether Dokploy holds both OAuth tokens, which it stores once a person
   * completes the OAuth step in the dashboard. Every deploy reads it, and
   * a change is written to state.
   */
  configured: boolean;
}

const SENSITIVE = {
  urls: ["url", "internalUrl", "redirectUri"],
  secrets: ["secret"],
} as const satisfies SensitiveProps;

export type GitLabConnection = Resource<
  "Dokploy.GitLabConnection",
  GitLabConnectionProps,
  GitLabConnectionAttributes,
  never,
  Providers
>;

/**
 * A Dokploy connection to GitLab through a GitLab OAuth application. A new
 * connection holds no token: it works only once a person opens it in the
 * dashboard and completes GitLab's OAuth step, after which Dokploy refreshes
 * the tokens itself.
 *
 * Changing `url`, `internalUrl` or `applicationId` replaces the
 * connection, because Dokploy would send the tokens it holds to the new
 * host or application; the new connection needs the OAuth step again. The
 * connection's name in the dashboard is its ownership marker. It belongs to
 * the API key's user. Destroy refuses while an application or Compose
 * service uses it. Existing connections cannot be adopted. Needs an
 * owner's or an admin's API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const gitlab = yield* Dokploy.GitLabConnection("GitLab", {
 *   url: "https://gitlab.example.com",
 *   applicationId: "4f1c...",
 *   secret: Redacted.make(process.env.GITLAB_APP_SECRET!),
 *   redirectUri: "https://dokploy.example.com/api/providers/gitlab/callback",
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a URL with user info, a query or a
 * fragment, or a secret that is not `Redacted`, makes it die with
 * `GitConnectionInvalidProps` before the plan can print it.
 */
export const GitLabConnection = checkedAtDeclaration(
  Resource<GitLabConnection>("Dokploy.GitLabConnection"),
  "gitlab",
  SENSITIVE,
);

/** The props, checked. */
export interface DesiredGitLab {
  readonly url: string;
  readonly internalUrl: string | null;
  readonly applicationId: string;
  readonly secret: Redacted.Redacted<string>;
  readonly redirectUri: string;
  readonly groupName: string | null;
}

const NullOrString = Schema.NullOr(Schema.String);

/**
 * A GitLab connection with which OAuth tokens it holds, as present or
 * not; the secret and the tokens themselves are dropped while decoding.
 */
const GitLabTokenRow = Schema.Struct({
  gitlabId: Schema.String,
  gitlabUrl: Schema.String,
  gitlabInternalUrl: NullOrString,
  applicationId: NullOrString,
  redirectUri: NullOrString,
  groupName: NullOrString,
  hasAccessToken: Present,
  hasRefreshToken: Present,
  gitProviderId: Schema.String,
  gitProvider: GitProviderApi.SharedRow,
}).pipe(Schema.encodeKeys({ hasAccessToken: "accessToken", hasRefreshToken: "refreshToken" }));
type GitLabTokenRow = typeof GitLabTokenRow.Type;

const oneGitLab = (gitlabId: string) =>
  DokployGitlab.getGitlab({ gitlabId }).pipe(
    query(
      "gitlab.one",
      GitLabTokenRow,
      whenNotFound(
        /^Gitlab Provider not found$/,
        () => new GitProviderApi.GitConnectionNotFound({ provider: "gitlab", id: gitlabId }),
      ),
    ),
  );

// Dokploy sends the tokens it holds to these, so they never change in place.
const AUTHORITY = ["url", "internalUrl", "applicationId"] as const;

const writeOf = (desired: DesiredGitLab, name: string) => ({
  name,
  gitlabUrl: desired.url,
  gitlabInternalUrl: desired.internalUrl,
  applicationId: desired.applicationId,
  secret: desired.secret,
  redirectUri: desired.redirectUri,
  // An empty group clears one set before: an omitted field keeps its value.
  groupName: desired.groupName ?? "",
});

export const GitLabConnectionProvider = () =>
  connectionProvider(GitLabConnection, {
    type: "Dokploy.GitLabConnection",
    provider: "gitlab",
    idKey: "gitlabId",
    urls: SENSITIVE.urls,
    check: (props: GitLabConnectionProps, invalid) =>
      Effect.gen(function* () {
        const url = yield* checkUrl(invalid, "url", props.url);
        const internalUrl = yield* checkOptionalText(invalid, "internalUrl", props.internalUrl);
        if (internalUrl !== null) yield* checkUrl(invalid, "internalUrl", internalUrl);
        if (!isText(props.applicationId)) {
          return yield* invalid("applicationId", "must be a non-empty string.");
        }
        const secret = yield* checkSecret(invalid, "secret", props.secret);
        const redirectUri = yield* checkUrl(invalid, "redirectUri", props.redirectUri);
        const groupName = yield* checkOptionalText(invalid, "groupName", props.groupName);
        return {
          url,
          internalUrl,
          applicationId: props.applicationId,
          secret,
          redirectUri,
          groupName,
        } satisfies DesiredGitLab;
      }),
    fields: (desired) => ({
      url: desired.url,
      internalUrl: desired.internalUrl,
      applicationId: desired.applicationId,
      redirectUri: desired.redirectUri,
      groupName: desired.groupName,
    }),
    read: (row: GitLabTokenRow) => ({
      url: row.gitlabUrl,
      internalUrl: row.gitlabInternalUrl,
      applicationId: row.applicationId,
      redirectUri: row.redirectUri,
      groupName: row.groupName === "" ? null : row.groupName,
    }),
    // As Dokploy's `haveGitlabRequirements`: a clone needs both tokens.
    extra: (row) => ({ configured: row.hasAccessToken && row.hasRefreshToken }),
    replaces: (olds, news) =>
      AUTHORITY.some((key) => {
        const value = (news as Record<string, unknown>)[key];
        return !isResolved(value) || value !== olds[key];
      }),
    authority: (row, desired) => {
      const live = {
        url: row.gitlabUrl,
        internalUrl: row.gitlabInternalUrl,
        applicationId: row.applicationId,
      };
      return AUTHORITY.filter((key) => live[key] !== desired[key]);
    },
    typedIdOf: (row) => row.gitlab?.gitlabId,
    create: (desired, name, authId) =>
      GitProviderApi.createGitLab({ ...writeOf(desired, name), authId }),
    one: oneGitLab,
    write: (desired, name, ids) =>
      GitProviderApi.updateGitLab({
        ...writeOf(desired, name),
        gitlabId: ids.typedId,
        gitProviderId: ids.gitProviderId,
      }),
  });
