import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Clock, Data, DateTime, Effect, Redacted, Result } from "effect";
import * as NotificationApi from "./api/notification.ts";
import * as OrganizationApi from "./api/organization.ts";
import * as UserApi from "./api/user.ts";
import { currentScope } from "./internal/OrgScope.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  duringReplacement,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export { AlreadyMember, InvitationAlreadyPending } from "./api/organization.ts";
export { InvitationChannelNotEmail, InvitationChannelNotFound } from "./api/user.ts";

const TYPE = "Dokploy.OrganizationInvitation";

export interface OrganizationInvitationProps {
  /**
   * The invited email, in lower case as Dokploy stores it. Changing it
   * replaces the invitation.
   */
  email: string;
  /** The role the invitation grants. Changing it replaces the invitation. */
  role: "member" | "admin";
  /**
   * The id of an email or Resend `Notification` that delivers the
   * invitation's link. Self-hosted Dokploy sends no mail on its own, so
   * without it the link in the attributes is the only way to pass it on.
   */
  sendWith?: string;
  /** Raise it to send the invitation through `sendWith` again. Defaults to 0. */
  deliveryRevision?: number;
  /**
   * Raise it to replace the invitation with a new one, with a new link:
   * after it expired, was revoked in the dashboard, or was rejected.
   * Nothing is reissued otherwise. Defaults to 0.
   */
  reissue?: number;
}

/** `pending`, `accepted`, `rejected` or `canceled`, or `revoked` once it is gone from Dokploy. */
export type InvitationStatus = "pending" | "accepted" | "rejected" | "canceled" | "revoked";

export interface OrganizationInvitationAttributes {
  /**
   * The invitation's id, which is the token of its link: whoever holds it
   * can join. It sits in state, `Redacted`, unless the state store
   * encrypts it.
   */
  invitationId: Redacted.Redacted<string>;
  /** The SHA-256 digest of the id, in hex, which messages name the start of. */
  digest: string;
  email: string;
  role: string;
  status: InvitationStatus;
  /** When the link stops working; Dokploy still lists the invitation as pending after that. */
  expiresAt: string;
  /** The `reissue` revision the invitation was made for. */
  reissue: number;
  /** The last `deliveryRevision` a deploy accepted, whether or not it sent anything. */
  deliveryRevision: number;
  /** The link to accept the invitation, `Redacted` like the id it carries. */
  link: Redacted.Redacted<string>;
  /** The last delivery that succeeded: the invitation, the channel and the revision it sent. */
  delivered?: {
    readonly digest: string;
    readonly notificationId: string;
    readonly revision: number;
  };
  /** The Dokploy instance and organization the invitation belongs to. */
  target: TargetStamp;
}

/**
 * What state holds from right before the invite is sent until its answer
 * names the invitation.
 */
interface InvitationAttempt {
  readonly email: string;
  readonly role: string;
  readonly reissue: number;
  readonly deliveryRevision: number;
  readonly admittedAt: string;
  readonly target: TargetStamp;
  /** Dokploy's answer refused the invite, so it made nothing. */
  readonly refused?: true;
  readonly invitationId?: undefined;
}

type Recorded = OrganizationInvitationAttributes | InvitationAttempt;

export type OrganizationInvitation = Resource<
  "Dokploy.OrganizationInvitation",
  OrganizationInvitationProps,
  OrganizationInvitationAttributes,
  never,
  Providers
>;

/**
 * An invitation into the organization the API key acts in. Self-hosted
 * Dokploy sends no mail: the invitation's `link` is the result, and
 * `sendWith` names an email or Resend notification that delivers it.
 *
 * The invitation's id is the token of its link, and whoever holds it can
 * join, so the id and the link are `Redacted` and messages name only the
 * start of the id's digest. Every owner and admin can read the tokens in
 * the dashboard.
 *
 * An invitation lasts 48 hours. Dokploy keeps listing it as pending after
 * that, and nothing renews it on its own: raise `reissue` for a new one.
 * One accepted, rejected or canceled stays so; one revoked in the
 * dashboard reads as `revoked` and is not made again until `reissue`
 * is raised. Destroy removes the invitation; removing an accepted one
 * leaves the membership, which a `Member` adopted by user id can manage.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const invitation = yield* Dokploy.OrganizationInvitation("Ops", {
 *   email: "ops@example.com",
 *   role: "member",
 *   sendWith: mail.notificationId,
 * });
 * ```
 */
export const OrganizationInvitation = Resource<OrganizationInvitation>(TYPE);

/** A prop is invalid. Nothing was sent. */
export class InvitationInvalidProps extends Data.TaggedError("Dokploy.InvitationInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy OrganizationInvitation ${this.reason} Nothing was written.`;
  }
}

/** The target is Dokploy Cloud, or the API key is a member's. Nothing was written. */
export class InvitationUnsupported extends Data.TaggedError("Dokploy.InvitationUnsupported")<{
  readonly reason: "cloud" | "role";
}> {
  override get message() {
    return this.reason === "cloud"
      ? "This provider manages invitations on self-hosted Dokploy only, not Dokploy Cloud, so nothing was written."
      : "Managing invitations needs an owner's or an admin's API key. This one is a member's, so nothing was written.";
  }
}

/**
 * The invite was sent, and its answer, which names the invitation, was
 * lost. Nothing is claimed, removed or delivered by email.
 */
export class InvitationCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.InvitationCreateUnconfirmed",
)<{
  readonly fqn: string;
  readonly email: string;
}> {
  override get message() {
    return `The answer to the invitation of ${this.email} for ${this.fqn} was lost, so it is not known whether Dokploy made it, and none is claimed by its email. Check the organization's invitations in the dashboard and remove any pending one for ${this.email}. Then raise reissue to invite again, since a missing invitation may have been made and revoked, or run the destroy.`;
  }
}

/** The invitation was not delivered. Dokploy's message is not kept: it can quote the mail server. */
export class InvitationNotDelivered extends Data.TaggedError("Dokploy.InvitationNotDelivered")<{
  /** The first 12 hex characters of the invitation id's digest. */
  readonly digest: string;
  readonly reason: "failed" | "expired" | "rejected" | "canceled" | "revoked";
}> {
  override get message() {
    const invitation = `Dokploy invitation ${this.digest}`;
    return this.reason === "failed"
      ? `${invitation} was not delivered: the channel failed to send it. Check the channel, then deploy again, which sends it again.`
      : `${invitation} was not delivered: it is ${this.reason}. Raise reissue to replace it with a new one.`;
  }
}

/** Dokploy answered the removal, but the invitation is still there. */
export class InvitationDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.InvitationDeleteUnconfirmed",
)<{
  readonly digest: string;
}> {
  override get message() {
    return `Dokploy accepted the removal of invitation ${this.digest}, but still has it. Run the destroy again.`;
  }
}

/**
 * The declaration changes the email or the role, which replaces the
 * invitation, and this deploy resumes it after a destroy that did not
 * finish, which the engine does instead of replacing it. Nothing was
 * changed.
 */
export class InvitationReplacementRefused extends Data.TaggedError(
  "Dokploy.InvitationReplacementRefused",
)<{
  readonly email: string;
  readonly field: "email" | "role";
}> {
  override get message() {
    return `The Dokploy invitation of ${this.email} is declared with another ${this.field}, which replaces it, but this deploy resumes it in place, so nothing was changed. ${destroyUnfinishedAdvice("invitation")}`;
  }
}

/**
 * The declaration lowers `reissue` or `deliveryRevision`, which only go
 * up: going back would make or send an invitation again. Nothing was
 * written.
 */
export class InvitationRevisionLowered extends Data.TaggedError(
  "Dokploy.InvitationRevisionLowered",
)<{
  readonly email: string;
  readonly field: "reissue" | "deliveryRevision";
  readonly recorded: number;
  readonly declared: number;
}> {
  override get message() {
    return `The Dokploy invitation of ${this.email} is declared with ${this.field} ${this.declared}, lower than the ${this.recorded} it has, so nothing was written. It only goes up, and a value left out counts as 0: declare ${this.recorded} or more.`;
  }
}

/**
 * A replacement of the invitation started and did not finish, and the
 * declaration names the old invitation again. Finishing it would remove that
 * invitation and invite again, so nothing was changed.
 */
export class InvitationReplacementWithdrawn extends Data.TaggedError(
  "Dokploy.InvitationReplacementWithdrawn",
)<{
  readonly email: string;
}> {
  override get message() {
    return `A replacement of the Dokploy invitation of ${this.email} did not finish, and the declaration names that invitation's email, role and reissue again. Finishing the replacement would remove it and invite again, so nothing was changed. Declare the replacement's email or role again to finish it, or raise reissue for a new invitation.`;
  }
}

/**
 * The declared email or role is not known yet, because it comes from a
 * resource this deploy changes. Another one replaces the invitation, so
 * nothing was planned until it is known.
 */
export class InvitationIdentityUnresolved extends Data.TaggedError(
  "Dokploy.InvitationIdentityUnresolved",
)<{
  readonly email: string;
  readonly field: "email" | "role";
}> {
  override get message() {
    return `The ${this.field} of the Dokploy invitation of ${this.email} comes from a resource this deploy changes, so it is not known whether it changes, and another one would replace the invitation. Nothing was changed. Deploy that resource first, or declare the ${this.field} literally.`;
  }
}

/**
 * The invitation would be made where state cannot record the attempt
 * first, as in drift repair. Nothing was written.
 */
export class InvitationRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.InvitationRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy invitation of ${this.fqn} would be made again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class InvitationTypeChanged extends Data.TaggedError("Dokploy.InvitationTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("OrganizationInvitation", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class InvitationRenameUnsupported extends Data.TaggedError(
  "Dokploy.InvitationRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("OrganizationInvitation", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
export interface DesiredInvitation {
  readonly email: string;
  readonly role: "member" | "admin";
  readonly sendWith: string | undefined;
  readonly deliveryRevision: number;
  readonly reissue: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new InvitationInvalidProps({ field, reason });

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const revision = (field: string, value: unknown) =>
  value === undefined
    ? Effect.succeed(0)
    : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? Effect.succeed(value)
      : Effect.fail(invalid(field, "must be a whole number of 0 or more."));

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: OrganizationInvitationProps) {
  if (!isRecord(props)) return yield* invalid("props", "must be an object.");
  const { email, role, sendWith } = props;
  if (typeof email !== "string" || !EMAIL.test(email)) {
    return yield* invalid("email", "must be an email address.");
  }
  if (email !== email.trim().toLowerCase()) {
    return yield* invalid("email", "must be in lower case, as Dokploy stores it.");
  }
  if (role !== "member" && role !== "admin") {
    return yield* invalid(
      "role",
      'must be "member" or "admin": owners are never invited, and custom roles need a license.',
    );
  }
  if (sendWith !== undefined && (typeof sendWith !== "string" || sendWith === "")) {
    return yield* invalid("sendWith", "must be a notification id.");
  }
  return {
    email,
    role,
    sendWith,
    deliveryRevision: yield* revision("deliveryRevision", props.deliveryRevision),
    reissue: yield* revision("reissue", props.reissue),
  } satisfies DesiredInvitation;
});

const short = OrganizationApi.shortDigest;

/** Self-hosted, and an owner's or an admin's key. */
const admit = Effect.fn(function* (stamp: TargetStamp) {
  if (stamp.instanceId === undefined) return yield* new InvitationUnsupported({ reason: "cloud" });
  const scope = yield* currentScope;
  if (scope.role !== "owner" && scope.role !== "admin") {
    return yield* new InvitationUnsupported({ reason: "role" });
  }
});

/** Fail unless `notificationId` names an email or Resend channel of the organization. */
const checkChannel = Effect.fn(function* (notificationId: string) {
  const channel = (yield* NotificationApi.all()).find(
    (row) => row.notificationId === notificationId,
  );
  if (channel === undefined) {
    return yield* new UserApi.InvitationChannelNotFound({ notificationId });
  }
  if (channel.notificationType !== "email" && channel.notificationType !== "resend") {
    return yield* new UserApi.InvitationChannelNotEmail({ notificationId });
  }
});

/** The invitation with this digest, in any status, or `undefined` once it is gone. */
const findInvitation = (digest: string) =>
  Effect.map(OrganizationApi.allInvitations(), (rows) => rows.find((row) => row.digest === digest));

const pendingFor = (email: string) =>
  Effect.map(OrganizationApi.allInvitations(), (rows) =>
    rows.find((row) => row.status === "pending" && row.email.toLowerCase() === email),
  );

const STATUSES: ReadonlyArray<string> = ["pending", "accepted", "rejected", "canceled"];

/** The live row's status, or `revoked` when it is gone. */
const statusOf = (live: OrganizationApi.Invitation | undefined): InvitationStatus =>
  live === undefined
    ? "revoked"
    : STATUSES.includes(live.status)
      ? (live.status as InvitationStatus)
      : "canceled";

/** `recorded` with the status and expiry the invitation has now. */
const observe = Effect.fn(function* (recorded: OrganizationInvitationAttributes) {
  const live = yield* findInvitation(recorded.digest);
  return {
    ...recorded,
    status: statusOf(live),
    expiresAt: live?.expiresAt ?? recorded.expiresAt,
  } satisfies OrganizationInvitationAttributes;
});

/** Whether `news` changes a field only a replacement changes. */
const identityChange = (recorded: Recorded, news: Readonly<Record<string, unknown>>) => {
  if (!isResolved(news.email) || news.email !== recorded.email) return "email" as const;
  if (!isResolved(news.role) || news.role !== recorded.role) return "role" as const;
  return undefined;
};

/** Fail when `desired` lowers a revision `recorded` accepted. */
const refuseLowered = (recorded: Recorded, desired: DesiredInvitation) => {
  const lowered = (field: "reissue" | "deliveryRevision", have: number, want: number) =>
    want < have
      ? Effect.fail(
          new InvitationRevisionLowered({
            email: recorded.email,
            field,
            recorded: have,
            declared: want,
          }),
        )
      : Effect.void;
  return Effect.andThen(
    lowered("reissue", recorded.reissue, desired.reissue),
    lowered("deliveryRevision", recorded.deliveryRevision, desired.deliveryRevision),
  );
};

/** Whether a failure is Dokploy's answer refusing the invite, which then made nothing. */
const refusedCreate = (failure: { readonly _tag: string; readonly reason?: string }) =>
  failure._tag === "Dokploy.AlreadyMember" ||
  failure._tag === "Dokploy.InvitationAlreadyPending" ||
  (failure._tag === "Dokploy.RequestFailed" &&
    ["BadRequest", "Unauthorized", "Forbidden", "NotFound", "Conflict"].includes(
      failure.reason ?? "",
    ));

/** Whether `current` still has to be sent through `desired.sendWith`. */
const deliveryDue = (current: OrganizationInvitationAttributes, desired: DesiredInvitation) =>
  desired.sendWith !== undefined &&
  (current.delivered?.digest !== current.digest ||
    current.delivered.notificationId !== desired.sendWith ||
    current.delivered.revision !== desired.deliveryRevision);

/**
 * Invite the email. The attempt is in state before the invite is sent, and
 * the id its answer names right after; a lost answer is never resolved by
 * the email.
 */
const invite = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly instanceId: string;
  readonly desired: DesiredInvitation;
  readonly attempt: InvitationAttempt | undefined;
  readonly stamp: TargetStamp;
}) {
  const { fqn, desired, stamp } = input;
  const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, input.instanceId, attr);
  if ((yield* UserApi.all()).some((row) => row.email.toLowerCase() === desired.email)) {
    return yield* new OrganizationApi.AlreadyMember({ email: desired.email });
  }
  const pending = yield* pendingFor(desired.email);
  // An earlier attempt whose answer was lost may have made the pending
  // invitation, or one already revoked or rejected: only a raised reissue
  // asks for another.
  if (
    input.attempt !== undefined &&
    (pending !== undefined || desired.reissue <= input.attempt.reissue)
  ) {
    return yield* new InvitationCreateUnconfirmed({ fqn, email: desired.email });
  }
  if (pending !== undefined) {
    return yield* new OrganizationApi.InvitationAlreadyPending({ email: desired.email });
  }
  yield* (yield* Target).assertWritable;
  const attempt: InvitationAttempt = {
    email: desired.email,
    role: desired.role,
    reissue: desired.reissue,
    deliveryRevision: desired.deliveryRevision,
    admittedAt: input.attempt?.admittedAt ?? DateTime.formatIso(yield* DateTime.now),
    target: stamp,
  };
  if (!(yield* checkpoint(attempt))) return yield* new InvitationRepairNeedsDeploy({ fqn });
  const sent = yield* Effect.result(
    OrganizationApi.inviteMember({ email: desired.email, role: desired.role }),
  );
  if (Result.isFailure(sent)) {
    if (refusedCreate(sent.failure)) {
      yield* checkpoint({ ...attempt, refused: true });
      return yield* sent.failure;
    }
    return yield* new InvitationCreateUnconfirmed({ fqn, email: desired.email });
  }
  const row = sent.success;
  const made: OrganizationInvitationAttributes = {
    invitationId: row.invitationId,
    digest: row.digest,
    email: desired.email,
    role: row.role,
    status: statusOf(row),
    expiresAt: row.expiresAt,
    reissue: desired.reissue,
    deliveryRevision: desired.deliveryRevision,
    link: Redacted.make(`${stamp.origin}/invitation?token=${Redacted.value(row.invitationId)}`),
    target: stamp,
  };
  yield* checkpoint(made);
  return made;
});

/** Remove the invitation if it is still there, and read it gone. */
const remove = Effect.fn(function* (current: OrganizationInvitationAttributes) {
  if ((yield* findInvitation(current.digest)) === undefined) return;
  yield* (yield* Target).assertDeletable;
  yield* OrganizationApi.removeInvitation(current.invitationId).pipe(
    Effect.catchTag("Dokploy.InvitationNotFound", () => Effect.void),
  );
  if ((yield* findInvitation(current.digest)) !== undefined) {
    return yield* new InvitationDeleteUnconfirmed({ digest: short(current.digest) });
  }
});

/**
 * Send the invitation through `sendWith` when that delivery is still due,
 * only while the invitation is pending and has not expired.
 */
const deliver = Effect.fn(function* (input: {
  readonly fqn: string;
  readonly instanceId: string;
  readonly current: OrganizationInvitationAttributes;
  readonly desired: DesiredInvitation;
}) {
  const { current, desired } = input;
  if (!deliveryDue(current, desired) || current.status === "accepted") return current;
  const digest = short(current.digest);
  if (current.status !== "pending") {
    return yield* new InvitationNotDelivered({ digest, reason: current.status });
  }
  if (Date.parse(current.expiresAt) <= (yield* Clock.currentTimeMillis)) {
    return yield* new InvitationNotDelivered({ digest, reason: "expired" });
  }
  const notificationId = desired.sendWith!;
  yield* (yield* Target).assertWritable;
  const link = yield* UserApi.sendInvitation({
    invitationId: current.invitationId,
    notificationId,
  }).pipe(
    Effect.catchTag("Dokploy.RequestFailed", () =>
      Effect.fail(new InvitationNotDelivered({ digest, reason: "failed" })),
    ),
  );
  const delivered: OrganizationInvitationAttributes = {
    ...current,
    link,
    delivered: { digest: current.digest, notificationId, revision: desired.deliveryRevision },
  };
  yield* checkpointAttributes(input.fqn, TYPE, input.instanceId, delivered);
  return delivered;
});

export const OrganizationInvitationProvider = () =>
  Provider.succeed(OrganizationInvitation, {
    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new InvitationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, InvitationTypeChanged);
      const desired = isResolved(news)
        ? yield* checkProps(news as OrganizationInvitationProps)
        : undefined;
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (desired !== undefined) yield* refuseLowered(recorded, desired);
      const declared = news as Record<string, unknown>;
      const field = identityChange(recorded, declared);
      // An unknown email or role may well be the same one, and replacing
      // would remove a working invitation or invite again.
      if (field !== undefined && !isResolved(declared[field])) {
        return yield* new InvitationIdentityUnresolved({ email: recorded.email, field });
      }
      // Dokploy allows one pending invitation per email, so the old one
      // goes first when the email stays.
      if (field !== undefined) {
        // Before the engine records the replacement, so a channel that cannot
        // deliver leaves the old invitation in place.
        if (desired?.sendWith !== undefined) yield* checkChannel(desired.sendWith);
        return { action: "replace", deleteFirst: declared.email === recorded.email } as const;
      }
      if (recorded.invitationId === undefined || desired === undefined) return undefined;
      const live = yield* observe(recorded);
      return live.status !== recorded.status ||
        live.expiresAt !== recorded.expiresAt ||
        desired.reissue !== recorded.reissue ||
        desired.deliveryRevision !== recorded.deliveryRevision ||
        deliveryDue(recorded, desired)
        ? ({ action: "update" } as const)
        : ({ action: "noop" } as const);
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new InvitationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, InvitationTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.invitationId === undefined) return output;
        // One gone from Dokploy was revoked, and is made again only by a
        // raised reissue.
        return yield* observe(recorded);
      }
      if (yield* duringReplacement(fqn, TYPE, previous)) {
        // Admitted before a replacement for the same email removes the old
        // invitation, so a channel that cannot deliver leaves it in place.
        const desired = yield* checkProps(olds as OrganizationInvitationProps);
        const replaced = previous as Recorded | undefined;
        if (replaced !== undefined) yield* refuseLowered(replaced, desired);
        // A replacement resumed after its declaration went back to the old
        // invitation would remove that invitation for nothing.
        if (
          replaced !== undefined &&
          identityChange(replaced, { ...desired }) === undefined &&
          desired.reissue === replaced.reissue
        ) {
          return yield* new InvitationReplacementWithdrawn({ email: replaced.email });
        }
        if (desired.sendWith !== undefined) yield* checkChannel(desired.sendWith);
      } else if ((yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as OrganizationInvitationProps);
      }
      // An invitation is never claimed by its email.
      return undefined;
    }),

    /**
     * Always empty: an invitation has no place for an ownership marker, so
     * an account-wide scan cannot tell this provider's invitations from
     * anyone else's.
     */
    list: () => Effect.succeed([]),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new InvitationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, InvitationTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      yield* admit(stamp);
      // Another email or role is planned as a replacement, so only a deploy
      // that resumes a destroy that did not finish gets here with one.
      if (recorded !== undefined) {
        const field = identityChange(recorded, news as unknown as Record<string, unknown>);
        if (field !== undefined) {
          return yield* new InvitationReplacementRefused({ email: recorded.email, field });
        }
        yield* refuseLowered(recorded, desired);
      }
      if (desired.sendWith !== undefined) yield* checkChannel(desired.sendWith);
      let current = recorded?.invitationId === undefined ? undefined : recorded;
      let attempt =
        recorded?.invitationId === undefined && recorded?.refused !== true ? recorded : undefined;
      if (current !== undefined && desired.reissue > current.reissue) {
        // Only a raised reissue makes a new invitation, with a new token.
        yield* remove(current);
        attempt = undefined;
        current = undefined;
      }
      if (current === undefined) {
        current = yield* invite({ fqn, instanceId, desired, attempt, stamp });
      } else {
        current = { ...(yield* observe(current)), deliveryRevision: desired.deliveryRevision };
      }
      return yield* deliver({ fqn, instanceId, current, desired });
    }),

    delete: Effect.fn(function* ({ fqn, output }) {
      yield* refuseTypeChange(fqn, TYPE, InvitationTypeChanged);
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      if (recorded.invitationId === undefined) {
        // Dokploy's answer refused the invite, so it made nothing.
        if (recorded.refused === true) return;
        // Nothing is removed by email: a pending invitation for it may be
        // the one an invite whose answer was lost made, or anyone's.
        if ((yield* pendingFor(recorded.email)) !== undefined) {
          return yield* new InvitationCreateUnconfirmed({ fqn, email: recorded.email });
        }
        return;
      }
      yield* remove(recorded);
    }),
  });
