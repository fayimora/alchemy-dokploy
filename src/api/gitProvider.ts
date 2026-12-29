import * as DokployBitbucket from "@distilled.cloud/dokploy/bitbucket";
import * as DokployGitProvider from "@distilled.cloud/dokploy/git_provider";
import * as DokployGitea from "@distilled.cloud/dokploy/gitea";
import * as DokployGithub from "@distilled.cloud/dokploy/github";
import * as DokployGitlab from "@distilled.cloud/dokploy/gitlab";
import { Data, Effect, Redacted, Schema } from "effect";
import { Present } from "./application.ts";
import { Ignored, mutation, query, whenKnown, whenNotFound, type ErrorRule } from "./operation.ts";

// Git provider connections: a shared `git_provider` row (`gitProvider.*`)
// and a typed row per provider (`gitlab.*`, `bitbucket.*`, `gitea.*`,
// `github.*`). The typed `.one` reads answer the provider's secrets in
// plain text: GitLab's OAuth secret and tokens, Bitbucket's app password and
// API token, Gitea's client secret and tokens, the GitHub App's client
// secret, private key and webhook secret (`deps-b/providers/*.one.created.json`),
// and `bitbucket.update` answers the row with them
// (`bitbucket.update.partial.json`). No schema here names them, so they
// are dropped while decoding; GitLab's tokens and Bitbucket's credentials are
// kept only as present or not. `gitProvider.getAll` holds no secret (`gitProvider.getAll.json`).

/** The Git providers Dokploy connects to. */
export type GitProviderType = "gitlab" | "bitbucket" | "gitea" | "github";

/** No connection of `provider` with this typed id exists. */
export class GitConnectionNotFound extends Data.TaggedError("Dokploy.GitConnectionNotFound")<{
  readonly provider: GitProviderType;
  readonly id: string;
}> {
  override get message() {
    return `Dokploy has no ${this.provider} connection ${this.id}.`;
  }
}

/**
 * Dokploy could not list repositories with a Gitea connection.
 * `unauthorized`: Gitea refused the token; `unreachable`: Dokploy could
 * not reach Gitea; `other`: anything else. Dokploy's message is not kept.
 */
export class GitConnectionFailed extends Data.TaggedError("Dokploy.GitConnectionFailed")<{
  readonly giteaId: string;
  readonly reason: "unauthorized" | "unreachable" | "other";
}> {
  override get message() {
    return `Dokploy could not list repositories with Gitea connection ${this.giteaId} (${this.reason}).`;
  }
}

// Each typed `.one` answers a missing id with a 404 naming its provider
// (`gitlab.one.not-found.json`, `bitbucket.one.not-found.json`,
// `gitea.one.not-found.json`, `github.one.not-found.json`), and so do the
// updates that look the row up first (`github.update.not-found.json`).
const missing = (provider: GitProviderType, id: string) =>
  whenNotFound(
    new RegExp(`^${provider[0]!.toUpperCase()}${provider.slice(1)} Provider not found$`),
    () => new GitConnectionNotFound({ provider, id }),
  );

/** The shared row, as the typed `.one` reads nest it. */
export const SharedRow = Schema.Struct({
  gitProviderId: Schema.String,
  name: Schema.String,
  providerType: Schema.Literals(["gitlab", "bitbucket", "gitea", "github"]),
  userId: Schema.String,
  organizationId: Schema.String,
  sharedWithOrganization: Schema.Boolean,
});
export type SharedRow = typeof SharedRow.Type;

const NullOrString = Schema.NullOr(Schema.String);

/**
 * A connection as `gitProvider.getAll` lists it: the shared row with its
 * typed row cut down by Dokploy, which holds no secret. Fixture:
 * `gitProvider.getAll.json`; the GitLab, Bitbucket and GitHub shapes are
 * `routers/git-provider.ts`'s.
 */
export const GitProviderRow = Schema.Struct({
  ...SharedRow.fields,
  gitlab: Schema.NullOr(
    Schema.Struct({
      gitlabId: Schema.String,
      gitlabUrl: Schema.String,
      isConfigured: Schema.Boolean,
    }),
  ),
  bitbucket: Schema.NullOr(
    Schema.Struct({ bitbucketId: Schema.String, isConfigured: Schema.Boolean }),
  ),
  gitea: Schema.NullOr(
    Schema.Struct({
      giteaId: Schema.String,
      giteaUrl: Schema.String,
      isConfigured: Schema.Boolean,
    }),
  ),
  github: Schema.NullOr(
    Schema.Struct({
      githubId: Schema.String,
      githubAppName: NullOrString,
      githubInstallationId: NullOrString,
      githubUrl: Schema.String,
      isConfigured: Schema.Boolean,
    }),
  ),
});
export type GitProviderRow = typeof GitProviderRow.Type;

/** Every connection the caller can see: its own and those shared with the organization. */
export const all = () =>
  DokployGitProvider.listGitProviders({}).pipe(
    query("gitProvider.getAll", Schema.Array(GitProviderRow)),
  );

/**
 * Delete a connection's shared row; its typed row goes with it by cascade,
 * and every application and Compose service that used it keeps its source
 * type with a null id (`references/gitProvider.remove.gitea.in-use.json`).
 * A missing id is a 400 (`gitProvider.remove.not-found.json`), which is not
 * read as absence. Sent once.
 */
export const remove = (gitProviderId: string) =>
  DokployGitProvider.deleteGitProvider({ gitProviderId }).pipe(
    mutation(
      "gitProvider.remove",
      Schema.Struct({ gitProviderId: Schema.String }),
      whenKnown("BadRequest", /^Git Provider not found$/, "Dokploy found no such connection"),
    ),
    Effect.map((row) => row.gitProviderId),
  );

// GitLab

const GitLabFields = {
  gitlabId: Schema.String,
  gitlabUrl: Schema.String,
  gitlabInternalUrl: NullOrString,
  applicationId: NullOrString,
  redirectUri: NullOrString,
  groupName: NullOrString,
  /** Whether a person completed the OAuth callback, which stores the token. */
  hasAccessToken: Present,
};

const GitLabShared = { gitProviderId: Schema.String, gitProvider: SharedRow };

/** A GitLab connection without its secret and tokens. Fixture: `gitlab.one.created.json`. */
export const GitLabRow = Schema.Struct({ ...GitLabFields, ...GitLabShared }).pipe(
  Schema.encodeKeys({ hasAccessToken: "accessToken" }),
);
export type GitLabRow = typeof GitLabRow.Type;

/** A GitLab connection with which OAuth tokens it holds, as present or not. */
export const GitLabTokenRow = Schema.Struct({
  ...GitLabFields,
  hasRefreshToken: Present,
  ...GitLabShared,
}).pipe(Schema.encodeKeys({ hasAccessToken: "accessToken", hasRefreshToken: "refreshToken" }));
export type GitLabTokenRow = typeof GitLabTokenRow.Type;

/** The fields a GitLab create and a full update both send. */
export interface GitLabWrite {
  readonly name: string;
  readonly gitlabUrl: string;
  readonly gitlabInternalUrl: string | null;
  readonly applicationId: string;
  readonly secret: Redacted.Redacted<string>;
  readonly redirectUri: string;
  readonly groupName: string;
}

/**
 * Create a GitLab connection owned by `authId`, the caller's user id.
 * Dokploy answers an empty body (`gitlab.create.gitlab.json`); the row is
 * found with {@link all}. It has no token until a person completes the
 * OAuth callback. Sent once, never retried.
 */
export const createGitLab = (input: GitLabWrite & { readonly authId: string }) =>
  DokployGitlab.createGitlab(input).pipe(mutation("gitlab.create", Ignored), Effect.asVoid);

const readGitLab = <A>(gitlabId: string, schema: Schema.Decoder<A>) =>
  DokployGitlab.getGitlab({ gitlabId }).pipe(
    query("gitlab.one", schema, missing("gitlab", gitlabId)),
  );

export const oneGitLab = (gitlabId: string) => readGitLab(gitlabId, GitLabRow);

/** Read a GitLab connection with which tokens it holds; see {@link GitLabTokenRow}. */
export const oneGitLabWithTokens = (gitlabId: string) => readGitLab(gitlabId, GitLabTokenRow);

/**
 * Write every field of a GitLab connection; tokens are never sent. Dokploy
 * ignores the `gitProviderId` sent (`gitlab.update.other-git-provider-id.json`)
 * and answers an empty body. Sent once.
 */
export const updateGitLab = (
  input: GitLabWrite & { readonly gitlabId: string; readonly gitProviderId: string },
) =>
  DokployGitlab.updateGitlab(input).pipe(
    mutation("gitlab.update", Ignored, missing("gitlab", input.gitlabId)),
    Effect.asVoid,
  );

// Bitbucket

const BitbucketFields = {
  bitbucketId: Schema.String,
  bitbucketUsername: NullOrString,
  bitbucketEmail: NullOrString,
  bitbucketWorkspaceName: NullOrString,
  gitProviderId: Schema.String,
};

/**
 * A Bitbucket connection without its app password and API token. Fixture:
 * `bitbucket.one.created.json`.
 */
export const BitbucketRow = Schema.Struct({ ...BitbucketFields, gitProvider: SharedRow });
export type BitbucketRow = typeof BitbucketRow.Type;

/** A Bitbucket connection with which credentials it holds, as present or not. */
export const BitbucketCredentialRow = Schema.Struct({
  ...BitbucketRow.fields,
  hasApiToken: Present,
  hasAppPassword: Present,
}).pipe(Schema.encodeKeys({ hasApiToken: "apiToken", hasAppPassword: "appPassword" }));
export type BitbucketCredentialRow = typeof BitbucketCredentialRow.Type;

/** What `bitbucket.update` answers, without secrets (`bitbucket.update.partial.json`). */
export const UpdatedBitbucket = Schema.Struct(BitbucketFields);
export type UpdatedBitbucket = typeof UpdatedBitbucket.Type;

/** A Bitbucket credential: an API token with the account's email, or an app password. */
export type BitbucketAuth =
  | { readonly apiToken: Redacted.Redacted<string> }
  | { readonly appPassword: Redacted.Redacted<string> };

/** The fields a Bitbucket create and a full update both send. */
export interface BitbucketWrite {
  readonly name: string;
  readonly bitbucketUsername: string;
  readonly bitbucketEmail?: string;
  readonly bitbucketWorkspaceName?: string;
  readonly auth: BitbucketAuth;
}

const bitbucketFields = ({ auth, ...input }: BitbucketWrite) => ({
  ...input,
  ...("apiToken" in auth ? { apiToken: auth.apiToken } : { appPassword: auth.appPassword }),
});

/**
 * Create a Bitbucket connection owned by `authId`, the caller's user id.
 * Dokploy answers an empty body (`bitbucket.create.bitbucket.json`); the
 * row is found with {@link all}. Sent once, never retried.
 */
export const createBitbucket = (input: BitbucketWrite & { readonly authId: string }) =>
  DokployBitbucket.createBitbucket({ ...bitbucketFields(input), authId: input.authId }).pipe(
    mutation("bitbucket.create", Ignored),
    Effect.asVoid,
  );

const readBitbucket = <A>(bitbucketId: string, schema: Schema.Decoder<A>) =>
  DokployBitbucket.getBitbucket({ bitbucketId }).pipe(
    query("bitbucket.one", schema, missing("bitbucket", bitbucketId)),
  );

export const oneBitbucket = (bitbucketId: string) => readBitbucket(bitbucketId, BitbucketRow);

/** Read a Bitbucket connection with which credentials it holds; see {@link BitbucketCredentialRow}. */
export const oneBitbucketWithCredentials = (bitbucketId: string) =>
  readBitbucket(bitbucketId, BitbucketCredentialRow);

/**
 * Write every field of a Bitbucket connection. A write with `name` alone
 * fails with a 500 `No values to set` (`bitbucket.update.name-only.json`),
 * which this full write never is. Sent once, never retried.
 */
export const updateBitbucket = (
  input: BitbucketWrite & { readonly bitbucketId: string; readonly gitProviderId: string },
) =>
  DokployBitbucket.updateBitbucket({
    ...bitbucketFields(input),
    bitbucketId: input.bitbucketId,
    gitProviderId: input.gitProviderId,
  }).pipe(
    mutation(
      "bitbucket.update",
      UpdatedBitbucket,
      missing("bitbucket", input.bitbucketId),
      whenKnown("InternalServerError", /^No values to set$/, "Dokploy had no field to write"),
    ),
  );

// Gitea

/**
 * A Gitea connection without its client secret and tokens. `clientId` is
 * set only on an OAuth connection. Fixture: `gitea.one.created.json`.
 */
export const GiteaRow = Schema.Struct({
  giteaId: Schema.String,
  giteaUrl: Schema.String,
  giteaInternalUrl: NullOrString,
  clientId: NullOrString,
  gitProviderId: Schema.String,
  gitProvider: SharedRow,
});
export type GiteaRow = typeof GiteaRow.Type;

/**
 * The fields a Gitea create and a full update both send: a token used as
 * given. No OAuth field is ever sent, so Dokploy never refreshes the token
 * and writes a new one over it.
 */
export interface GiteaWrite {
  readonly name: string;
  readonly giteaUrl: string;
  readonly giteaInternalUrl: string | null;
  readonly accessToken: Redacted.Redacted<string>;
}

/**
 * Create a Gitea connection owned by the caller. Dokploy answers the typed
 * id without the shared one (`gitea.create.gitea.json`). Sent once, never retried.
 */
export const createGitea = (input: GiteaWrite) =>
  DokployGitea.createGitea(input).pipe(
    mutation("gitea.create", Schema.Struct({ giteaId: Schema.String })),
    Effect.map((row) => row.giteaId),
  );

export const oneGitea = (giteaId: string) =>
  DokployGitea.getGitea({ giteaId }).pipe(query("gitea.one", GiteaRow, missing("gitea", giteaId)));

/** Write every field of a Gitea connection. Answers `{ success: true }` (`gitea.update.required-only.json`). Sent once. */
export const updateGitea = (
  input: GiteaWrite & { readonly giteaId: string; readonly gitProviderId: string },
) =>
  DokployGitea.updateGitea(input).pipe(
    mutation("gitea.update", Ignored, missing("gitea", input.giteaId)),
    Effect.asVoid,
  );

const testFailed =
  (giteaId: string): ErrorRule<GitConnectionFailed> =>
  (failure) =>
    failure._tag === "BadRequest"
      ? new GitConnectionFailed({
          giteaId,
          reason: /\b40[13]\b/.test(failure.message)
            ? "unauthorized"
            : /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/.test(failure.message)
              ? "unreachable"
              : "other",
        })
      : undefined;

/**
 * List the connection's repositories through Gitea, at its internal URL
 * when set. Answers `Found <n> repositories` (`gitea/gitea.testConnection.live.json`);
 * a 400 is {@link GitConnectionFailed} (`gitea.testConnection.wrong-token.json`,
 * `gitea.testConnection.unreachable.json`). Nothing is written.
 */
export const testGitea = (giteaId: string) =>
  DokployGitea.testGiteaConnection({ giteaId }).pipe(
    query("gitea.testConnection", Schema.String, testFailed(giteaId)),
    Effect.asVoid,
  );

// GitHub

/**
 * A GitHub App connection without its client secret, private key and
 * webhook secret. From `services/github.ts`; no GitHub account was probed.
 */
export const GitHubRow = Schema.Struct({
  githubId: Schema.String,
  githubAppName: NullOrString,
  githubAppId: Schema.NullOr(Schema.Number),
  githubInstallationId: NullOrString,
  githubUrl: Schema.String,
  gitProviderId: Schema.String,
  gitProvider: SharedRow,
});
export type GitHubRow = typeof GitHubRow.Type;

export const oneGitHub = (githubId: string) =>
  DokployGithub.getGithub({ githubId }).pipe(
    query("github.one", GitHubRow, missing("github", githubId)),
  );

/**
 * Rename a GitHub connection and its app name. GitHub connections are made
 * only by the GitHub App flow in the dashboard. Answers an empty body. Sent once.
 */
export const updateGitHub = (input: {
  readonly githubId: string;
  readonly gitProviderId: string;
  readonly name: string;
  readonly githubAppName: string;
}) =>
  DokployGithub.updateGithub(input).pipe(
    mutation("github.update", Ignored, missing("github", input.githubId)),
    Effect.asVoid,
  );
