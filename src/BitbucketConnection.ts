import * as DokployBitbucket from "@distilled.cloud/dokploy/bitbucket";
import { Resource } from "alchemy/Resource";
import { Effect, Schema, type Redacted } from "effect";
import { Present } from "./api/application.ts";
import * as GitProviderApi from "./api/gitProvider.ts";
import { query, whenNotFound } from "./api/operation.ts";
import {
  checkOptionalText,
  checkSecret,
  checkedAtDeclaration,
  connectionProvider,
  isText,
  type ConnectionAttributes,
} from "./internal/GitConnection.ts";
import type { Providers } from "./Providers.ts";

/**
 * A Bitbucket credential: an API token, used with the account's email, or
 * an app password, which Bitbucket is retiring. It sits in state as given,
 * `Redacted`, unless the state store encrypts it.
 */
export type BitbucketAuth =
  | { readonly apiToken: Redacted.Redacted<string> }
  | { readonly appPassword: Redacted.Redacted<string> };

export interface BitbucketConnectionProps {
  /** The Bitbucket username. */
  username: string;
  /**
   * The account's email, required with an API token and optional with an
   * app password. Removing it replaces the connection.
   */
  email?: string;
  /** Only repositories of this workspace are listed. Removing it replaces the connection. */
  workspace?: string;
  /**
   * The credential. Changing from an API token to an app password, or back,
   * replaces the connection: Dokploy keeps a credential an update leaves out.
   */
  auth: BitbucketAuth;
}

export interface BitbucketConnectionAttributes extends ConnectionAttributes {
  bitbucketId: string;
  username: string;
  email: string | null;
  workspace: string | null;
}

export type BitbucketConnection = Resource<
  "Dokploy.BitbucketConnection",
  BitbucketConnectionProps,
  BitbucketConnectionAttributes,
  never,
  Providers
>;

/**
 * A Dokploy connection to Bitbucket Cloud with an API token or an app
 * password. Nothing checks the credential when it is written: Bitbucket
 * cannot be reached from a test instance, and Dokploy's test call needs a
 * workspace.
 *
 * The connection's name in the dashboard is its ownership marker. It
 * belongs to the API key's user. Destroy refuses while an application or
 * Compose service uses it. Existing connections cannot be adopted. Needs an
 * owner's or an admin's API key.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.BitbucketConnection("Bitbucket", {
 *   username: "deploy-bot",
 *   email: "deploy-bot@example.com",
 *   workspace: "acme",
 *   auth: { apiToken: Redacted.make(process.env.BITBUCKET_TOKEN!) },
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a credential that is not `Redacted`
 * makes it die with `GitConnectionInvalidProps` before the plan can
 * print it.
 */
export const BitbucketConnection = checkedAtDeclaration(
  Resource<BitbucketConnection>("Dokploy.BitbucketConnection"),
  "bitbucket",
  { urls: [], secrets: ["auth.apiToken", "auth.appPassword"] },
);

/** The props, checked. */
export interface DesiredBitbucket {
  readonly username: string;
  readonly email: string | null;
  readonly workspace: string | null;
  readonly auth: GitProviderApi.BitbucketAuth;
}

/**
 * A Bitbucket connection with which credentials it holds, as present or
 * not; the credentials themselves are dropped while decoding.
 */
const BitbucketCredentialRow = Schema.Struct({
  ...GitProviderApi.BitbucketRow.fields,
  hasApiToken: Present,
  hasAppPassword: Present,
}).pipe(Schema.encodeKeys({ hasApiToken: "apiToken", hasAppPassword: "appPassword" }));
type BitbucketCredentialRow = typeof BitbucketCredentialRow.Type;

const oneBitbucket = (bitbucketId: string) =>
  DokployBitbucket.getBitbucket({ bitbucketId }).pipe(
    query(
      "bitbucket.one",
      BitbucketCredentialRow,
      whenNotFound(
        /^Bitbucket Provider not found$/,
        () => new GitProviderApi.GitConnectionNotFound({ provider: "bitbucket", id: bitbucketId }),
      ),
    ),
  );

/** Which credential `auth` holds, or `undefined` while it is not known at plan. */
const authKind = (auth: unknown) =>
  typeof auth === "object" && auth !== null
    ? "apiToken" in auth
      ? "apiToken"
      : "appPassword"
    : undefined;

const writeOf = (desired: DesiredBitbucket, name: string) => ({
  name,
  bitbucketUsername: desired.username,
  ...(desired.email === null ? {} : { bitbucketEmail: desired.email }),
  ...(desired.workspace === null ? {} : { bitbucketWorkspaceName: desired.workspace }),
  auth: desired.auth,
});

export const BitbucketConnectionProvider = () =>
  connectionProvider(BitbucketConnection, {
    type: "Dokploy.BitbucketConnection",
    provider: "bitbucket",
    idKey: "bitbucketId",
    urls: [],
    check: (props: BitbucketConnectionProps, invalid) =>
      Effect.gen(function* () {
        if (!isText(props.username))
          return yield* invalid("username", "must be a non-empty string.");
        const email = yield* checkOptionalText(invalid, "email", props.email);
        // Dokploy refuses anything else with a 400.
        if (email !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          return yield* invalid("email", "must be an email address.");
        }
        const workspace = yield* checkOptionalText(invalid, "workspace", props.workspace);
        const auth = props.auth as Record<string, unknown> | undefined;
        const keys = typeof auth === "object" && auth !== null ? Object.keys(auth) : [];
        if (keys.length !== 1 || (keys[0] !== "apiToken" && keys[0] !== "appPassword")) {
          return yield* invalid("auth", "must be { apiToken } or { appPassword }.");
        }
        const secret = yield* checkSecret(invalid, `auth.${keys[0]}`, auth![keys[0]!]);
        // Dokploy refuses every repository listing with an API token and no email.
        if (keys[0] === "apiToken" && email === null) {
          return yield* invalid("email", "is required with an API token.");
        }
        return {
          username: props.username,
          email,
          workspace,
          auth: keys[0] === "apiToken" ? { apiToken: secret } : { appPassword: secret },
        } satisfies DesiredBitbucket;
      }),
    fields: (desired) => ({
      username: desired.username,
      email: desired.email,
      workspace: desired.workspace,
    }),
    read: (row: BitbucketCredentialRow) => ({
      username: row.bitbucketUsername,
      email: row.bitbucketEmail,
      workspace: row.bitbucketWorkspaceName,
    }),
    // Dokploy writes only the fields sent, so an omitted one keeps its value.
    replaces: (olds, news) => {
      const next = news as Record<string, unknown>;
      const kind = authKind(next.auth);
      return (
        kind === undefined ||
        kind !== authKind(olds.auth) ||
        (olds.email !== undefined && next.email === undefined) ||
        (olds.workspace !== undefined && next.workspace === undefined)
      );
    },
    // Dokploy keeps a credential an update leaves out, and lists with the
    // API token while it holds one.
    authority: (row, desired) => [
      ...(("apiToken" in desired.auth ? row.hasAppPassword : row.hasApiToken) ? ["auth"] : []),
      ...(desired.email === null && row.bitbucketEmail !== null ? ["email"] : []),
      ...(desired.workspace === null && row.bitbucketWorkspaceName !== null ? ["workspace"] : []),
    ],
    typedIdOf: (row) => row.bitbucket?.bitbucketId,
    create: (desired, name, authId) =>
      GitProviderApi.createBitbucket({ ...writeOf(desired, name), authId }),
    one: oneBitbucket,
    write: (desired, name, ids) =>
      GitProviderApi.updateBitbucket({
        ...writeOf(desired, name),
        bitbucketId: ids.typedId,
        gitProviderId: ids.gitProviderId,
      }),
  });
