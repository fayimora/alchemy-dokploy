import * as DokployUser from "@distilled.cloud/dokploy/user";
import { Data, Effect, Option, Redacted, Schema } from "effect";
import { Endpoint } from "./destination.ts";
import { mutation, onlyDokployDenials, query, whenKnown, whenNotFound } from "./operation.ts";
import { withUnlisted } from "./sdkGaps.ts";

// `user.get` answers the API key's member row with the user and the
// user's API keys, and `user.all` every member row of the organization
// with its user (`org-a/members/user.all.json`, 895 kB on the test
// instance). Each schema here names only the fields the provider reads.
// No read returns an API key's secret; `user.createApiKey` answers it once,
// and it is decoded straight into `Redacted`, as the invitation link
// `user.sendInvitation` answers is: whoever holds it can join.

/** The caller's membership: its organization and role (`user.get.json`). */
export const Membership = Schema.Struct({
  organizationId: Schema.String,
  /** `owner`, `admin` or `member`. */
  role: Schema.String,
});
export type Membership = typeof Membership.Type;

/**
 * The provider's own API key is a restricted one, which Dokploy v0.32.0
 * keeps out of every `user.*` read the provider starts with. Nothing was
 * sent but that read.
 */
export class ProviderKeyRestricted extends Data.TaggedError("Dokploy.ProviderKeyRestricted")<
  Record<never, never>
> {
  override get message() {
    return "The API key the provider acts with has restricted access, and Dokploy lets only a full-access key read its own user, which the provider needs. Nothing was written. Set DOKPLOY_API_KEY, or the selected profile, to an API key with full access.";
  }
}

/** `user.get` decoded with `schema`, refusing a restricted key by Dokploy's fixed message. */
const currentUser = <A>(schema: Schema.Decoder<A>) =>
  DokployUser.getCurrentUser({}).pipe(
    query("user.get", schema, (failure) =>
      failure._tag === "Forbidden" &&
      /^This action requires an API key with full access$/.test(failure.message)
        ? new ProviderKeyRestricted()
        : undefined,
    ),
  );

/** The membership the API key belongs to. Wire procedure `user.get`. */
export const get = () => currentUser(Membership);

/**
 * The member row the API key acts as: the member id, the organization the
 * key is bound to, the key's user and its role
 * (`org-a/organization/user.get.key-of-new-organization.json`), and from
 * Dokploy v0.31.5 whether the key's user is the instance owner.
 */
export const Scope = Schema.Struct({
  /** The member id, which `organization.updateMemberRole` takes. */
  id: Schema.String,
  organizationId: Schema.String,
  userId: Schema.String,
  /** `owner`, `admin` or `member`. */
  role: Schema.String,
  /**
   * Whether the key's user owns the instance, the only user Dokploy v0.31.5
   * and later let create an organization. Always `false` on Dokploy Cloud;
   * absent before v0.31.5, which does not send it.
   */
  isInstanceOwner: Schema.optional(Schema.Boolean),
});
export type Scope = typeof Scope.Type;

/** The member row the API key acts as. Wire procedure `user.get`. */
export const scope = () => currentUser(Scope);

/**
 * An API key of the caller's user, as `user.get` lists it: never its
 * secret, nor the organization it is bound to (`org-a/api-keys/user.get.probe-user-key.json`).
 */
export const ApiKeyRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prefix: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  expiresAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  /**
   * What the key may do, `null` for full access. Absent before Dokploy
   * v0.32.0. Kept as answered: {@link storedAccess} reads it.
   */
  access: Schema.optionalKey(Schema.Unknown),
});
export type ApiKeyRow = typeof ApiKeyRow.Type;

/** Every API key of the caller's user, in every organization. */
export const apiKeys = () =>
  currentUser(Schema.Struct({ user: Schema.Struct({ apiKeys: Schema.Array(ApiKeyRow) }) })).pipe(
    Effect.map((row) => row.user.apiKeys),
  );

/** What a restricted key with `custom` access may do, each switch sent and stored. */
export const API_KEY_CAPABILITIES = [
  "canCreateProjects",
  "canDeleteProjects",
  "canCreateEnvironments",
  "canDeleteEnvironments",
  "canCreateServices",
  "canDeleteServices",
  "canAccessToDocker",
  "canAccessToTraefikFiles",
  "canAccessToSSHKeys",
  "canAccessToGitProviders",
] as const;
export type ApiKeyCapability = (typeof API_KEY_CAPABILITIES)[number];

const Resources = Schema.NullOr(
  Schema.Struct({
    accessedProjects: Schema.Array(Schema.String),
    accessedEnvironments: Schema.Array(Schema.String),
    accessedServices: Schema.Array(Schema.String),
  }),
);

/**
 * A key's access as Dokploy takes and stores it, every field given
 * (`apiKeyAccessSchema` in `P/lib/api-key-access.ts`): `resources` is
 * `null` for everything the key's owner reaches.
 */
export const StoredAccess = Schema.Union([
  Schema.Struct({ type: Schema.Literal("readOnly"), resources: Resources }),
  Schema.Struct({
    type: Schema.Literal("custom"),
    capabilities: Schema.Struct(
      Object.fromEntries(API_KEY_CAPABILITIES.map((key) => [key, Schema.Boolean])) as {
        readonly [K in ApiKeyCapability]: typeof Schema.Boolean;
      },
    ),
    resources: Resources,
  }),
  Schema.Struct({
    type: Schema.Literal("role"),
    role: Schema.String,
    resources: Resources,
  }),
]);
export type StoredAccess = typeof StoredAccess.Type;

const decodeAccess = Schema.decodeUnknownOption(StoredAccess);

/** The access the row holds, or `undefined` when it holds none or one the provider cannot read. */
export const storedAccess = (row: ApiKeyRow): StoredAccess | undefined =>
  Option.getOrUndefined(decodeAccess(row.access));

const Flag = Schema.Boolean;
const Ids = Schema.Array(Schema.String);

/**
 * A member's permissions: the sixteen fields `user.assignPermissions`
 * requires, all of them on every write. Without a license Dokploy keeps
 * `accessedServers` and `accessedGitProviders` empty whatever is sent.
 */
export const Permissions = Schema.Struct({
  accessedProjects: Ids,
  accessedEnvironments: Ids,
  accessedServices: Ids,
  accessedGitProviders: Ids,
  accessedServers: Ids,
  canCreateProjects: Flag,
  canCreateServices: Flag,
  canDeleteProjects: Flag,
  canDeleteServices: Flag,
  canAccessToDocker: Flag,
  canAccessToTraefikFiles: Flag,
  canAccessToAPI: Flag,
  canAccessToSSHKeys: Flag,
  canAccessToGitProviders: Flag,
  canDeleteEnvironments: Flag,
  canCreateEnvironments: Flag,
});
export type Permissions = typeof Permissions.Type;

const PERMISSION_KEYS = Object.keys(Permissions.fields) as ReadonlyArray<keyof Permissions>;

/** Exactly the sixteen permission fields of `value`, lists copied. */
const sixteen = (value: Permissions) =>
  Object.fromEntries(
    PERMISSION_KEYS.map((key) => {
      const field = value[key];
      return [key, Array.isArray(field) ? [...field] : field];
    }),
  ) as Omit<DokployUser.AssignUserPermissionsRequest, "id">;

const MemberWire = Schema.Struct({
  id: Schema.String,
  userId: Schema.String,
  role: Schema.String,
  ...Permissions.fields,
  user: Schema.Struct({ email: Schema.String }),
});

/** A member of the caller's organization, with its user's email and its permissions. */
export interface Member {
  readonly memberId: string;
  readonly userId: string;
  /** `owner`, `admin`, `member`, or a custom role. */
  readonly role: string;
  readonly email: string;
  readonly permissions: Permissions;
}

/** Every member of the caller's organization. Wire procedure `user.all`. */
export const all = () =>
  DokployUser.listUsers({}).pipe(
    query("user.all", Schema.Array(MemberWire)),
    Effect.map((rows) =>
      rows.map((row): Member => ({
        memberId: row.id,
        userId: row.userId,
        role: row.role,
        email: row.user.email,
        permissions: sixteen(row),
      })),
    ),
  );

/**
 * Replace a member's permissions with all sixteen fields. Dokploy takes the
 * user id; an id that names no member here, a member id included, answers
 * 200 and writes nothing (`user.assignPermissions.not-found.json`), so only
 * a read-back proves the write. Sent once.
 */
export const assignPermissions = (userId: string, permissions: Permissions) =>
  DokployUser.assignUserPermissions({ id: userId, ...sixteen(permissions) }).pipe(
    mutation("user.assignPermissions", Schema.Unknown),
    Effect.asVoid,
  );

/** The email already belongs to an account, which joins only through an invitation. */
export class AccountExists extends Data.TaggedError("Dokploy.AccountExists")<{
  readonly email: string;
}> {
  override get message() {
    return `Dokploy already has an account for ${this.email}; an existing account joins an organization only by accepting an invitation.`;
  }
}

/**
 * Create an account with a membership in the caller's organization, and
 * answer its user id (`user.createUserWithCredentials.json`), not the
 * member id. Passwords need at least 8 characters. From v0.31.5 they
 * also need upper and lower case, a digit and a symbol. Dokploy refuses
 * `owner` but does not check that other roles exist. The password is
 * unwrapped only into the request. Sent once.
 */
export const createUserWithCredentials = (input: {
  readonly email: string;
  readonly password: Redacted.Redacted<string>;
  readonly role: "member" | "admin";
}) =>
  DokployUser.createUserWithCredentials({
    email: input.email,
    password: input.password,
    role: input.role,
  }).pipe(
    mutation(
      "user.createUserWithCredentials",
      Schema.Struct({ userId: Schema.String }),
      (failure) =>
        failure._tag === "BadRequest" &&
        /^This email already has an account\b/.test(failure.message)
          ? new AccountExists({ email: input.email })
          : undefined,
    ),
    Effect.map((created) => created.userId),
  );

/** The caller's user is not a member of the organization a key was to be bound to. */
export class NotAMember extends Data.TaggedError("Dokploy.NotAMember")<{
  readonly organizationId: string;
}> {
  override get message() {
    return `The API key's user is not a member of organization ${this.organizationId}, so no key can be bound to it.`;
  }
}

/**
 * A key `user.createApiKey` made, with its secret, which no read returns
 * again (`org-a/api-keys/user.createApiKey.defaults.json`).
 */
export const CreatedApiKey = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  prefix: Schema.NullOr(Schema.String),
  /** The first characters of the key, which Dokploy shows. */
  start: Schema.NullOr(Schema.String),
  expiresAt: Schema.NullOr(Schema.String),
  rateLimitEnabled: Schema.Boolean,
  key: Schema.RedactedFromValue(Schema.String),
});
export type CreatedApiKey = typeof CreatedApiKey.Type;

/**
 * Dokploy refused a key that acts with a custom role: no license, a role
 * the organization does not have, or an owner of the key who is neither an
 * owner nor an admin there. No key was made.
 */
export class ApiKeyRoleRefused extends Data.TaggedError("Dokploy.ApiKeyRoleRefused")<{
  readonly role: string;
}> {
  override get message() {
    return `Dokploy refused an API key with the custom role ${this.role}: that needs a Dokploy enterprise license, an existing custom role of that name, and an owner or admin of the organization. No key was made.`;
  }
}

/** Dokploy refused a key limited to resources its owner cannot reach. No key was made. */
export class ApiKeyResourcesRefused extends Data.TaggedError("Dokploy.ApiKeyResourcesRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the API key: access.resources names a project, environment or service that does not exist in the organization, or that the key's user cannot reach. No key was made.";
  }
}

/**
 * Mint a key for the caller's own user, bound to `boundTo`, of which the
 * user must be a member. Without `rateLimit` the key has none: Better
 * Auth's default allows 10 uses a day, 5 tRPC calls. Dokploy answers the
 * secret once. Sent once: a retried create would mint a second key.
 *
 * A release before v0.32.0 drops `access` and mints a key with full
 * access. A later one mints the key first and writes `access` after
 * (`createApiKey` in `P/services/user.ts`), so a create that fails between
 * the two leaves a full-access key too. Only a read shows what it holds.
 */
export const createApiKey = (input: {
  readonly name: string;
  readonly boundTo: string;
  readonly prefix?: string;
  readonly expiresInSeconds?: number;
  readonly rateLimit?: { readonly timeWindowMs: number; readonly max: number };
  readonly access?: StoredAccess;
}) =>
  DokployUser.createUserApiKey(
    withUnlisted(
      {
        name: input.name,
        metadata: { organizationId: input.boundTo },
        ...(input.prefix === undefined ? {} : { prefix: input.prefix }),
        ...(input.expiresInSeconds === undefined ? {} : { expiresIn: input.expiresInSeconds }),
        ...(input.rateLimit === undefined
          ? { rateLimitEnabled: false }
          : {
              rateLimitEnabled: true,
              rateLimitTimeWindow: input.rateLimit.timeWindowMs,
              rateLimitMax: input.rateLimit.max,
            }),
      },
      input.access === undefined ? {} : { access: input.access },
    ),
  ).pipe(
    // Only Dokploy's own denial shows that no key was made.
    onlyDokployDenials("user.createApiKey"),
    mutation(
      "user.createApiKey",
      CreatedApiKey,
      (failure) =>
        failure._tag === "Forbidden" &&
        /^You are not a member of this organization$/.test(failure.message)
          ? new NotAMember({ organizationId: input.boundTo })
          : undefined,
      (failure) =>
        input.access?.type === "role" &&
        failure._tag === "Forbidden" &&
        failure.message.startsWith("Custom roles on API keys require an enterprise license")
          ? new ApiKeyRoleRefused({ role: input.access.role })
          : undefined,
      (failure) =>
        failure._tag === "Forbidden" &&
        /^You don't have access to some of the selected resources$/.test(failure.message)
          ? new ApiKeyResourcesRefused()
          : undefined,
      whenKnown(
        "InternalServerError",
        /^The expiresIn is smaller than the predefined minimum value\.$/,
        "the expiry is shorter than Dokploy allows",
      ),
    ),
  );

/** No key with this id exists for the caller's user. */
export class ApiKeyNotFound extends Data.TaggedError("Dokploy.ApiKeyNotFound")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `Dokploy has no API key ${this.apiKeyId} for this user.`;
  }
}

/** The key exists but belongs to another user, whose keys this one cannot see or delete. */
export class ApiKeyOfAnotherUser extends Data.TaggedError("Dokploy.ApiKeyOfAnotherUser")<{
  readonly apiKeyId: string;
}> {
  override get message() {
    return `API key ${this.apiKeyId} belongs to another Dokploy user, so this key cannot delete it.`;
  }
}

/**
 * Delete a key of the caller's own user, which may be the key sending the
 * request (`user.deleteApiKey.itself.json`). Sent once.
 */
export const deleteApiKey = (apiKeyId: string) =>
  DokployUser.deleteUserApiKey({ apiKeyId }).pipe(
    mutation(
      "user.deleteApiKey",
      Schema.Boolean,
      whenNotFound(/^API key not found$/, () => new ApiKeyNotFound({ apiKeyId })),
      (failure) =>
        failure._tag === "Unauthorized" &&
        /^You are not authorized to delete this API key$/.test(failure.message)
          ? new ApiKeyOfAnotherUser({ apiKeyId })
          : undefined,
    ),
    Effect.asVoid,
  );

/** No notification with this id exists. */
export class InvitationChannelNotFound extends Data.TaggedError(
  "Dokploy.InvitationChannelNotFound",
)<{
  readonly notificationId: string;
}> {
  override get message() {
    return `Dokploy has no notification ${this.notificationId} to deliver an invitation through.`;
  }
}

/** The channel is not an email or Resend channel, the only ones that deliver invitations. */
export class InvitationChannelNotEmail extends Data.TaggedError(
  "Dokploy.InvitationChannelNotEmail",
)<{
  readonly notificationId: string;
}> {
  override get message() {
    return `Notification ${this.notificationId} is not an email or Resend channel, so it cannot deliver an invitation.`;
  }
}

/**
 * Send an invitation through an email or Resend channel and answer its
 * link, which carries the invitation's token. A failed delivery is a 500
 * quoting the mail server's error (`user.sendInvitation.unreachable-smtp.json`),
 * and so is an invitation id that names nothing, which Dokploy sends to no
 * address; only the description written here is kept. The id is unwrapped
 * only into the request. Sent once.
 */
export const sendInvitation = (input: {
  readonly invitationId: Redacted.Redacted<string>;
  readonly notificationId: string;
}) =>
  DokployUser.sendUserInvitation({
    invitationId: Redacted.value(input.invitationId),
    notificationId: input.notificationId,
  }).pipe(
    mutation(
      "user.sendInvitation",
      Schema.RedactedFromValue(Schema.String),
      whenNotFound(
        /^Notification not found$/,
        () => new InvitationChannelNotFound({ notificationId: input.notificationId }),
      ),
      whenNotFound(
        /^Email provider not found$/,
        () => new InvitationChannelNotEmail({ notificationId: input.notificationId }),
      ),
      whenKnown("InternalServerError", /[\s\S]*/, "delivery failed"),
    ),
  );

/**
 * A web-server backup of the calling user, with only the endpoint and the
 * bucket of the destination it nests, which carries the keys. That
 * destination can belong to another organization of the user.
 */
export const WebServerBackup = Schema.Struct({
  backupId: Schema.String,
  appName: Schema.String,
  prefix: Schema.String,
  keepLatestCount: Schema.NullOr(Schema.Number),
  destinationId: Schema.String,
  destination: Schema.Struct({ endpoint: Endpoint, bucket: Schema.String }),
});
export type WebServerBackup = typeof WebServerBackup.Type;

/**
 * The calling user's web-server backups (wire `user.getBackups`), for an
 * owner or an admin only, from every organization of the user: Dokploy
 * loads them by user. It answers the user row with its backups, their
 * destinations and its API keys; only the backup rows and their
 * destinations' endpoint and bucket are decoded. Another user's
 * web-server backups are not listed by any route.
 */
export const webServerBackups = () =>
  DokployUser.getUserBackups({}).pipe(
    query("user.getBackups", Schema.Struct({ backups: Schema.Array(WebServerBackup) })),
    Effect.map((user) => user.backups),
  );
