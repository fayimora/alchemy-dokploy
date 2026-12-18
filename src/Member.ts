import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, DateTime, Effect, Redacted, Result } from "effect";
import * as OrganizationApi from "./api/organization.ts";
import * as UserApi from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import {
  currentScope,
  MemberIsCredentialUser,
  MemberIsOwner,
  refuseCredentialUser,
  refuseOwner,
} from "./internal/OrgScope.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export { MemberIsCredentialUser, MemberIsOwner };

const TYPE = "Dokploy.Member";

/** The roles this provider manages. Owners are never changed; custom roles need a license. */
export type MemberRole = "member" | "admin";

/**
 * A member's permissions. A field left out is off, or an empty list.
 * Without a license Dokploy keeps `accessedServers` and
 * `accessedGitProviders` empty, so anything else in them is refused.
 */
export type MemberPermissions = {
  readonly [K in keyof UserApi.Permissions]?: UserApi.Permissions[K];
};

/** A new account, made with a membership in the API key's organization. */
export interface CreatedMemberProps {
  /**
   * The account's email, in lower case as Dokploy stores it. Changing it
   * replaces the member: a new account is made and the old one is kept.
   */
  email: string;
  /**
   * The account's first password, used once, when the account is made.
   * Later changes are ignored: the person changes it in the dashboard. It
   * sits in state, `Redacted`, unless the state store encrypts it. At
   * least 8 characters, with an upper and a lower case letter, a digit and
   * a symbol.
   */
  initialPassword: Redacted.Redacted<string>;
  role: MemberRole;
  /**
   * The member's permissions, every field written on each change. Left
   * out, the permissions are not managed. Not for `admin`, who holds
   * every permission.
   */
  permissions?: MemberPermissions;
  userId?: undefined;
}

/**
 * An existing member, named by its user id, such as an account that
 * accepted an `OrganizationInvitation`. Needs `adopt(true)` on the
 * declaration. Only `role` and a declared `permissions` are written.
 */
export interface AdoptedMemberProps {
  userId: string;
  role: MemberRole;
  permissions?: MemberPermissions;
  email?: undefined;
  initialPassword?: undefined;
}

export type MemberProps = CreatedMemberProps | AdoptedMemberProps;

export interface MemberAttributes {
  userId: string;
  /** The member row's id, which role changes name. */
  memberId: string;
  email: string;
  /** `member` or `admin`, or what the row holds when changed in the dashboard. */
  role: string;
  permissions: UserApi.Permissions;
  /** Whether this resource made the account or adopted an existing member. */
  origin: "created" | "adopted";
  /** The Dokploy instance and organization the member belongs to. */
  target: TargetStamp;
}

/**
 * What state holds from right before the create is sent until its answer
 * names the account: the email, and then the user id the answer gave.
 */
interface MemberAttempt {
  readonly origin: "created";
  readonly email: string;
  readonly admittedAt: string;
  readonly target: TargetStamp;
  readonly userId?: string;
  readonly memberId?: undefined;
}

type Recorded = MemberAttributes | MemberAttempt;

export type Member = Resource<"Dokploy.Member", MemberProps, MemberAttributes, never, Providers>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A prop is invalid or not supported. Nothing was sent. */
export class MemberInvalidProps extends Data.TaggedError("Dokploy.MemberInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Member ${this.reason} Nothing was written.`;
  }
}

const invalid = (field: string, reason: string) => new MemberInvalidProps({ field, reason });

const PASSWORD_REASON =
  "must be Redacted, such as Redacted.make(process.env.PASSWORD!), so it never shows in plans or logs.";

/**
 * A member of the organization the API key acts in: a new account made
 * with an email and a first password, or an existing member adopted by its
 * user id.
 *
 * Destroy keeps the account and its membership: Dokploy has no API call
 * that removes a membership without deleting the account, with every
 * organization it owns. Remove the member in the dashboard; its API keys
 * for the organization then stop working. The API key's own user and the
 * organization's owner are never changed.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.Member("Ops", {
 *   email: "ops@example.com",
 *   initialPassword: Redacted.make(process.env.OPS_PASSWORD!),
 *   role: "member",
 *   permissions: { canCreateProjects: true },
 * });
 * ```
 *
 * A password given as a plain string makes the declaration die with
 * `MemberInvalidProps` before the plan can print it.
 */
export const Member = guardDeclaration(
  Resource<Member>(TYPE),
  (props) =>
    isRecord(props) && typeof props.initialPassword === "string"
      ? Effect.fail(invalid("initialPassword", PASSWORD_REASON))
      : Effect.void,
  { resolved: true },
);

/** The permissions ask for something Dokploy does not keep. Nothing was sent. */
export class MemberPermissionsNotAllowed extends Data.TaggedError(
  "Dokploy.MemberPermissionsNotAllowed",
)<{
  readonly reason: "admin" | "licensed";
  readonly field?: string;
}> {
  override get message() {
    return this.reason === "admin"
      ? "A Dokploy admin holds every permission, so a Member with role admin takes no permissions. Nothing was written."
      : `The permission ${this.field} needs a Dokploy license; without one Dokploy keeps it empty, so it must be []. Nothing was written.`;
  }
}

/** The target is Dokploy Cloud, or the API key is a member's. Nothing was written. */
export class MemberUnsupported extends Data.TaggedError("Dokploy.MemberUnsupported")<{
  readonly reason: "cloud" | "role";
}> {
  override get message() {
    return this.reason === "cloud"
      ? "This provider manages members on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written."
      : "Managing members needs an owner's or an admin's API key. This one is a member's, so nothing was written.";
  }
}

/** The email already has an account, here or elsewhere on the instance. Nothing was created. */
export class MemberAccountExists extends Data.TaggedError("Dokploy.MemberAccountExists")<{
  readonly email: string;
  readonly where: "organization" | "instance";
}> {
  override get message() {
    return this.where === "organization"
      ? `${this.email} is already a member of this organization, so no account was made. Declare it with its userId and adopt(true) to manage it.`
      : `Dokploy already has an account for ${this.email}, so none was made. An existing account joins an organization only by accepting an invitation: declare an OrganizationInvitation, then adopt the member by its userId once it has joined.`;
  }
}

/** A pending invitation names the email; making the account would cancel it. Nothing was sent. */
export class MemberInvitationPending extends Data.TaggedError("Dokploy.MemberInvitationPending")<{
  readonly email: string;
  /** The first 12 hex characters of the invitation id's SHA-256 digest. */
  readonly digest: string;
}> {
  override get message() {
    return `A pending invitation (digest ${this.digest}) names ${this.email}, and making the account would cancel it, so nothing was sent. Remove the invitation, or let it be accepted and adopt the member.`;
  }
}

/** No member of the organization has this user id. */
export class MemberNotFound extends Data.TaggedError("Dokploy.MemberNotFound")<{
  readonly userId: string;
}> {
  override get message() {
    return `User ${this.userId} is not a member of this Dokploy organization. Nothing was changed.`;
  }
}

/**
 * The member row no longer has the user id or email recorded, so it is
 * not shown to be this resource's. Nothing was changed.
 */
export class MemberOwnershipChanged extends Data.TaggedError("Dokploy.MemberOwnershipChanged")<{
  readonly memberId: string;
  readonly reason: "userId" | "email";
}> {
  override get message() {
    const what = this.reason === "userId" ? "user id" : "email";
    return `Dokploy member ${this.memberId} no longer has the ${what} this resource recorded, so nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * An existing member reached reconcile without the engine admitting it
 * with adopt(true), as in drift repair. Nothing was changed.
 */
export class MemberNotAdmitted extends Data.TaggedError("Dokploy.MemberNotAdmitted")<{
  readonly fqn: string;
  readonly userId: string;
}> {
  override get message() {
    return `Dokploy member ${this.userId} of ${this.fqn} was not taken over with adopt(true), so nothing was changed. Declare it with adopt(true) and run a deploy.`;
  }
}

/**
 * The create was sent, and its answer, which names the account, was lost.
 * Nothing is claimed by email.
 */
export class MemberCreateUnconfirmed extends Data.TaggedError("Dokploy.MemberCreateUnconfirmed")<{
  readonly fqn: string;
  readonly email: string;
}> {
  override get message() {
    return `The answer to the create of Dokploy member ${this.fqn} was lost, so it is not known whether the account for ${this.email} was made, and none is claimed by its email. Check the organization's members in the dashboard. If ${this.email} is not listed, deploy again: it makes the account. If it is, remove that member and its account in the dashboard and deploy again, or declare it by userId with adopt(true) under a new logical id.`;
  }
}

/** Dokploy accepted a write, but a read right after it does not hold every declared field. */
export class MemberWriteNotApplied extends Data.TaggedError("Dokploy.MemberWriteNotApplied")<{
  readonly userId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of member ${this.userId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * The declaration names another account than the one recorded, and this
 * deploy resumes the member after a destroy that did not finish, which the
 * engine does instead of replacing it. Nothing was changed.
 */
export class MemberReplacementRefused extends Data.TaggedError("Dokploy.MemberReplacementRefused")<{
  readonly member: string;
  readonly field: "email" | "userId";
}> {
  override get message() {
    return `Dokploy member ${this.member} is declared with another ${this.field}, which replaces it, but this deploy resumes it in place, so nothing was changed. ${destroyUnfinishedAdvice("member")}`;
  }
}

/**
 * The member would be created where state cannot record the attempt
 * first, as in drift repair. Nothing was written.
 */
export class MemberRepairNeedsDeploy extends Data.TaggedError("Dokploy.MemberRepairNeedsDeploy")<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy member of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class MemberTypeChanged extends Data.TaggedError("Dokploy.MemberTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Member", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class MemberRenameUnsupported extends Data.TaggedError("Dokploy.MemberRenameUnsupported")<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Member", this.fqn, this.formerFqns);
  }
}

// Enforce the v0.31.5 password rule even on v0.31.4, which checks only length.
const STRONG_PASSWORD = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ROLES: ReadonlyArray<string> = ["member", "admin"];

const LISTS: ReadonlyArray<string> = [
  "accessedProjects",
  "accessedEnvironments",
  "accessedServices",
  "accessedGitProviders",
  "accessedServers",
];
const LICENSED: ReadonlyArray<string> = ["accessedGitProviders", "accessedServers"];
const PERMISSION_KEYS = Object.keys(UserApi.Permissions.fields) as ReadonlyArray<
  keyof UserApi.Permissions
>;

/** The props, checked, with defaults filled in. */
export type DesiredMember =
  | {
      readonly form: "created";
      readonly email: string;
      readonly password: Redacted.Redacted<string>;
      readonly role: MemberRole;
      readonly permissions?: UserApi.Permissions;
    }
  | {
      readonly form: "adopted";
      readonly userId: string;
      readonly role: MemberRole;
      readonly permissions?: UserApi.Permissions;
    };

/** Every permission field, those left out off or empty. */
const checkPermissions = (value: unknown, role: MemberRole) => {
  if (value === undefined) return Effect.succeed(undefined);
  if (!isRecord(value)) return Effect.fail(invalid("permissions", "must be an object."));
  if (role === "admin") return Effect.fail(new MemberPermissionsNotAllowed({ reason: "admin" }));
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) continue;
    if (!(PERMISSION_KEYS as ReadonlyArray<string>).includes(key)) {
      return Effect.fail(invalid(`permissions.${key}`, "is not a permission."));
    }
    if (LISTS.includes(key)) {
      if (!Array.isArray(field) || field.some((id) => typeof id !== "string")) {
        return Effect.fail(invalid(`permissions.${key}`, "must be a list of ids."));
      }
      if (LICENSED.includes(key) && field.length > 0) {
        return Effect.fail(new MemberPermissionsNotAllowed({ reason: "licensed", field: key }));
      }
    } else if (typeof field !== "boolean") {
      return Effect.fail(invalid(`permissions.${key}`, "must be a boolean."));
    }
  }
  return Effect.succeed(
    Object.fromEntries(
      PERMISSION_KEYS.map((key) => {
        const field = value[key];
        if (LISTS.includes(key)) return [key, Array.isArray(field) ? [...field] : []];
        return [key, field === true];
      }),
    ) as unknown as UserApi.Permissions,
  );
};

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: MemberProps) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  const role = props.role;
  if (typeof role !== "string" || !ROLES.includes(role)) {
    return yield* invalid(
      "role",
      'must be "member" or "admin": owners are never changed, and custom roles need a license.',
    );
  }
  const permissions = yield* checkPermissions(props.permissions, role as MemberRole);
  const withPermissions = permissions === undefined ? {} : { permissions };
  if (props.userId !== undefined) {
    if (props.email !== undefined || props.initialPassword !== undefined) {
      return yield* invalid(
        "userId",
        "names an existing member, so it takes no email or initialPassword.",
      );
    }
    if (typeof props.userId !== "string" || props.userId === "") {
      return yield* invalid("userId", "must be a user id.");
    }
    return {
      form: "adopted",
      userId: props.userId,
      role: role as MemberRole,
      ...withPermissions,
    } satisfies DesiredMember;
  }
  const email = props.email;
  if (typeof email !== "string" || !EMAIL.test(email)) {
    return yield* invalid("email", "must be an email address, or give userId to adopt a member.");
  }
  if (email !== email.trim().toLowerCase()) {
    return yield* invalid("email", "must be in lower case, as Dokploy stores it.");
  }
  const password = props.initialPassword;
  if (!Redacted.isRedacted(password) || typeof Redacted.value(password) !== "string") {
    return yield* invalid("initialPassword", PASSWORD_REASON);
  }
  if (!STRONG_PASSWORD.test(Redacted.value(password) as string)) {
    return yield* invalid(
      "initialPassword",
      "must have at least 8 characters, with an upper and a lower case letter, a digit and a symbol.",
    );
  }
  return {
    form: "created",
    email,
    password: password as Redacted.Redacted<string>,
    role: role as MemberRole,
    ...withPermissions,
  } satisfies DesiredMember;
});

const sorted = (ids: ReadonlyArray<string>) => JSON.stringify([...ids].sort());

/** The permission fields `live` does not hold as `declared` has them. */
const unappliedPermissions = (live: UserApi.Permissions, declared: UserApi.Permissions) =>
  PERMISSION_KEYS.filter((key) => {
    const want = declared[key];
    const have = live[key];
    return Array.isArray(want) && Array.isArray(have)
      ? sorted(want) !== sorted(have)
      : want !== have;
  }).map((key) => `permissions.${key}`);

/** The declared fields `live` does not hold. */
const unapplied = (live: UserApi.Member, desired: DesiredMember) => [
  ...(live.role === desired.role ? [] : ["role"]),
  ...(desired.permissions === undefined
    ? []
    : unappliedPermissions(live.permissions, desired.permissions)),
];

const toAttributes = (
  live: UserApi.Member,
  origin: MemberAttributes["origin"],
  target: TargetStamp,
): MemberAttributes => ({
  userId: live.userId,
  memberId: live.memberId,
  email: live.email,
  role: live.role,
  permissions: live.permissions,
  origin,
  target,
});

/** Self-hosted, and an owner's or an admin's key: the scope it acts as. */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) return yield* new MemberUnsupported({ reason: "cloud" });
  const scope = yield* currentScope;
  if (scope.role !== "owner" && scope.role !== "admin") {
    return yield* new MemberUnsupported({ reason: "role" });
  }
  return scope;
});

const memberByUser = (userId: string) =>
  Effect.map(UserApi.all(), (rows) => rows.find((row) => row.userId === userId));

/**
 * The live row of a recorded member, or `undefined` when it is gone,
 * after checking the row still has the recorded user id and email.
 */
const recordedRow = Effect.fn(function* (recorded: MemberAttributes) {
  const live = (yield* UserApi.all()).find((row) => row.memberId === recorded.memberId);
  if (live === undefined) return undefined;
  if (live.userId !== recorded.userId) {
    return yield* new MemberOwnershipChanged({ memberId: recorded.memberId, reason: "userId" });
  }
  if (live.email !== recorded.email) {
    return yield* new MemberOwnershipChanged({ memberId: recorded.memberId, reason: "email" });
  }
  return live;
});

/** The prop naming another account than `recorded`, which only a replacement changes. */
const identityChange = (recorded: Recorded, news: Readonly<Record<string, unknown>>) => {
  if (recorded.origin === "created") {
    if (news.userId !== undefined) return "userId" as const;
    return !isResolved(news.email) || news.email !== recorded.email
      ? ("email" as const)
      : undefined;
  }
  if (news.email !== undefined) return "email" as const;
  return !isResolved(news.userId) || news.userId !== recorded.userId
    ? ("userId" as const)
    : undefined;
};

/** Whether a failure is Dokploy's answer refusing the create, which then made nothing. */
const refusedCreate = (failure: { readonly _tag: string; readonly reason?: string }) =>
  failure._tag === "Dokploy.RequestFailed" &&
  ["BadRequest", "Unauthorized", "Forbidden", "NotFound", "Conflict"].includes(
    failure.reason ?? "",
  );

/**
 * Make the account with its membership and answer its user id. The email
 * is in state before the create is sent, and the user id right after its
 * answer; a lost answer is never resolved by the email.
 */
const create = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly instanceId: string;
  readonly desired: Extract<DesiredMember, { form: "created" }>;
  readonly attempt: MemberAttempt | undefined;
  readonly stamp: TargetStamp;
}) {
  const { fqn, desired } = input;
  const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, input.instanceId, attr);
  if ((yield* UserApi.all()).some((row) => row.email.toLowerCase() === desired.email)) {
    // An earlier attempt whose answer was lost may have made it.
    if (input.attempt !== undefined) {
      return yield* new MemberCreateUnconfirmed({ fqn, email: desired.email });
    }
    return yield* new MemberAccountExists({ email: desired.email, where: "organization" });
  }
  const pending = (yield* OrganizationApi.allInvitations()).find(
    (row) => row.status === "pending" && row.email.toLowerCase() === desired.email,
  );
  if (pending !== undefined) {
    return yield* new MemberInvitationPending({
      email: desired.email,
      digest: OrganizationApi.shortDigest(pending.digest),
    });
  }
  yield* (yield* Target).assertWritable;
  const attempt: MemberAttempt = {
    origin: "created",
    email: desired.email,
    admittedAt: input.attempt?.admittedAt ?? DateTime.formatIso(yield* DateTime.now),
    target: input.stamp,
  };
  if (!(yield* checkpoint(attempt))) return yield* new MemberRepairNeedsDeploy({ fqn });
  const sent = yield* Effect.result(
    UserApi.createUserWithCredentials({
      email: desired.email,
      password: desired.password,
      role: desired.role,
    }),
  );
  if (Result.isFailure(sent)) {
    const failure = sent.failure;
    if (failure._tag === "Dokploy.AccountExists") {
      return yield* new MemberAccountExists({ email: desired.email, where: "instance" });
    }
    if (refusedCreate(failure)) return yield* failure;
    return yield* new MemberCreateUnconfirmed({ fqn, email: desired.email });
  }
  yield* checkpoint({ ...attempt, userId: sent.success });
  return sent.success;
});

/**
 * Bring the member to the props: check the row still is the recorded
 * account and neither the API key's user nor the owner, write the role and
 * the declared permissions where they differ, and read them back.
 */
const converge = Effect.fn(function* (input: {
  readonly current: MemberAttributes;
  readonly desired: DesiredMember;
  readonly scope: UserApi.Scope;
}) {
  const { current, desired, scope } = input;
  const live = yield* recordedRow(current);
  if (live === undefined) return yield* new MemberNotFound({ userId: current.userId });
  yield* refuseCredentialUser(live.userId, scope);
  yield* refuseOwner(live);
  if (unapplied(live, desired).length > 0) {
    yield* (yield* Target).assertWritable;
    if (live.role !== desired.role) {
      yield* OrganizationApi.updateMemberRole({ memberId: live.memberId, role: desired.role });
    }
    if (
      desired.permissions !== undefined &&
      unappliedPermissions(live.permissions, desired.permissions).length > 0
    ) {
      yield* UserApi.assignPermissions(live.userId, desired.permissions);
    }
  }
  const written = yield* recordedRow(current);
  if (written === undefined) return yield* new MemberNotFound({ userId: current.userId });
  const fields = unapplied(written, desired);
  if (fields.length > 0) {
    return yield* new MemberWriteNotApplied({ userId: current.userId, fields });
  }
  return toAttributes(written, current.origin, current.target);
});

export const MemberProvider = () =>
  Provider.succeed(Member, {
    stables: ["userId", "memberId"],

    diff: Effect.fn(function* ({ fqn, news, olds, output }) {
      yield* refuseRename(fqn, (formerFqns) => new MemberRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, MemberTypeChanged);
      // Checked before any replacement returns, so the plan never prints a
      // password. Props not resolved yet are checked at apply.
      const desired = isResolved(news) ? yield* checkProps(news as MemberProps) : undefined;
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (identityChange(recorded, news as Record<string, unknown>) !== undefined) {
        return { action: "replace" } as const;
      }
      if (recorded.memberId === undefined) return undefined;
      const live = yield* recordedRow(recorded);
      if (live === undefined) {
        if (recorded.origin === "adopted") {
          return yield* new MemberNotFound({ userId: recorded.userId });
        }
        return { action: "replace" } as const;
      }
      if (desired === undefined) return undefined;
      // The password is used once, at create, so a change to it alone writes
      // nothing. A change to the declared role or permissions reaches state
      // even when the member already holds them: drift repair writes what
      // state keeps.
      return unapplied(live, desired).length > 0 ||
        olds?.role !== desired.role ||
        JSON.stringify(olds?.permissions) !== JSON.stringify((news as MemberProps).permissions)
        ? ({ action: "update" } as const)
        : ({ action: "noop" } as const);
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new MemberRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, MemberTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.memberId === undefined) return output;
        const live = yield* recordedRow(recorded);
        if (live === undefined) return undefined;
        return { ...recorded, role: live.role, permissions: live.permissions };
      }
      const userId = (olds as { readonly userId?: unknown } | undefined)?.userId;
      if (typeof userId === "string") {
        // A fresh declaration or a replacement candidate alike: an existing
        // member is only ever taken over with adopt(true).
        const live = yield* memberByUser(userId);
        if (live === undefined) {
          if ((yield* stateRow(fqn, TYPE)) !== undefined) return undefined;
          return yield* new MemberNotFound({ userId });
        }
        const scope = yield* currentScope;
        yield* refuseCredentialUser(live.userId, scope);
        yield* refuseOwner(live);
        // Only a candidate, which the engine takes over with adopt(true) alone.
        return Unowned(toAttributes(live, "adopted", stamp));
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here: a plain password
      // never reaches it.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as MemberProps);
      }
      // An account is never claimed by its email.
      return undefined;
    }),

    /**
     * Always empty: a member has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's members from anyone
     * else's, and nothing here deletes an account.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new MemberRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, MemberTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      const scope = yield* admit(stamp);
      // Another account is planned as a replacement, so only a deploy that
      // resumes a destroy that did not finish gets here with one.
      if (recorded !== undefined) {
        const field = identityChange(recorded, news as unknown as Record<string, unknown>);
        if (field !== undefined) {
          return yield* new MemberReplacementRefused({
            member: recorded.userId ?? recorded.email,
            field,
          });
        }
      }
      let current: MemberAttributes;
      if (recorded?.memberId !== undefined) {
        current = recorded;
      } else {
        // The engine hands an adopted member to reconcile only once adopt(true) admitted it.
        if (desired.form === "adopted") {
          if ((yield* memberByUser(desired.userId)) === undefined) {
            return yield* new MemberNotFound({ userId: desired.userId });
          }
          return yield* new MemberNotAdmitted({ fqn, userId: desired.userId });
        }
        const attempt = recorded as MemberAttempt | undefined;
        const userId =
          attempt?.userId ?? (yield* create({ fqn, instanceId, desired, attempt, stamp }));
        const live = yield* memberByUser(userId);
        if (live === undefined) return yield* new MemberNotFound({ userId });
        yield* refuseCredentialUser(live.userId, scope);
        yield* refuseOwner(live);
        current = toAttributes(live, "created", stamp);
        yield* checkpointAttributes(fqn, TYPE, instanceId, current);
      }
      return yield* converge({ current, desired, scope });
    }),

    delete: Effect.fn(function* ({ fqn, output, session }) {
      yield* refuseTypeChange(fqn, TYPE, MemberTypeChanged);
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // No API call removes a membership without deleting the account.
      yield* session.note(
        `Kept Dokploy member ${recorded.email}: remove it in the dashboard if it should go.`,
      );
    }),
  });
