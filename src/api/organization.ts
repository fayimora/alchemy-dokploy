import { createHash } from "node:crypto";
import * as DokployOrganization from "@distilled.cloud/dokploy/organization";
import { Data, Effect, Redacted, Schema } from "effect";
import { mutation, onlyDokployDenials, query, whenNotFound, type ErrorRule } from "./operation.ts";
import type { Scope } from "./user.ts";

// Organizations, their invitations and their members' roles. A key acts in
// the organization it is bound to; `organization.one` and `update` take an
// organization id, and every other procedure here acts in the key's own.
// There is no function for `organization.delete`: its cascade skips
// Dokploy's own clean-up of containers, Traefik files and schedules, and
// nothing here can prove an organization empty.
//
// An invitation's id is the token of its link (`<panel>/invitation?token=<id>`),
// which lets whoever holds it join. It is decoded straight into `Redacted`,
// beside a SHA-256 digest that errors name instead.

/** An organization row (`org-a/organization/organization.create.json`). */
export const Organization = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.NullOr(Schema.String),
  logo: Schema.NullOr(Schema.String),
  /** `member`, `admin`, a custom role, or `null`. */
  defaultRole: Schema.NullOr(Schema.String),
  ownerId: Schema.String,
});
export type Organization = typeof Organization.Type;

/**
 * An organization the caller's user belongs to, with the user's own
 * member row there (`org-a/organization/organization.all.json`).
 */
export const OrganizationOfUser = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  ownerId: Schema.String,
  members: Schema.Array(
    Schema.Struct({ id: Schema.String, userId: Schema.String, role: Schema.String }),
  ),
});
export type OrganizationOfUser = typeof OrganizationOfUser.Type;

/** No organization with this id exists. */
export class OrganizationNotFound extends Data.TaggedError("Dokploy.OrganizationNotFound")<{
  readonly organizationId: string;
}> {
  override get message() {
    return `Dokploy has no organization ${this.organizationId}.`;
  }
}

/**
 * The caller's user is not a member of the organization. Dokploy answers a
 * deleted organization the same way (`organization.one.after-delete.json`),
 * so this is not proof that it exists.
 */
export class OrganizationNotJoined extends Data.TaggedError("Dokploy.OrganizationNotJoined")<{
  readonly organizationId: string;
}> {
  override get message() {
    return `The API key's user is not a member of organization ${this.organizationId}, or it no longer exists.`;
  }
}

/** A write named the organization the API key itself acts in, which nothing here changes. */
export class OrganizationIsCredentialScope extends Data.TaggedError(
  "Dokploy.OrganizationIsCredentialScope",
)<{
  readonly organizationId: string;
}> {
  override get message() {
    return `Organization ${this.organizationId} is the one the API key acts in; this provider never changes it. Nothing was sent.`;
  }
}

const missing = (organizationId: string) =>
  whenNotFound(/^Organization not found$/, () => new OrganizationNotFound({ organizationId }));

const notJoined =
  (organizationId: string): ErrorRule<OrganizationNotJoined> =>
  (failure) =>
    failure._tag === "Forbidden" &&
    /^You are not a member of this organization$/.test(failure.message)
      ? new OrganizationNotJoined({ organizationId })
      : undefined;

/**
 * Self-hosted Dokploy refused to create an organization for the API key's
 * user. It refuses before it inserts anything, so nothing was made.
 * `instanceOwner`: v0.31.5 and later let only the instance owner create
 * one. `role`: v0.31.4 lets only an owner or an admin of the key's
 * organization.
 */
export class OrganizationCreateDenied extends Data.TaggedError("Dokploy.OrganizationCreateDenied")<{
  readonly reason: "instanceOwner" | "role";
}> {
  override get message() {
    return this.reason === "instanceOwner"
      ? "Dokploy lets only the instance owner create an organization, and made none."
      : "Dokploy lets only an owner or an admin create an organization, and made none.";
  }
}

const denied =
  (
    message: RegExp,
    reason: OrganizationCreateDenied["reason"],
  ): ErrorRule<OrganizationCreateDenied> =>
  (failure) =>
    failure._tag === "Forbidden" && message.test(failure.message)
      ? new OrganizationCreateDenied({ reason })
      : undefined;

/**
 * Create an organization; the caller's user becomes its owner. On
 * self-hosted Dokploy v0.31.5 and later only the instance owner may, and on
 * v0.31.4 only an owner or an admin. Either refusal is
 * {@link OrganizationCreateDenied}, and counts only as Dokploy's JSON error
 * of this procedure ({@link onlyDokployDenials}): any other 403, such as a
 * proxy's page, leaves the create unanswered. Sent once.
 */
export const create = (input: { readonly name: string; readonly logo?: string }) =>
  DokployOrganization.createOrganization({
    name: input.name,
    ...(input.logo === undefined ? {} : { logo: input.logo }),
  }).pipe(
    onlyDokployDenials("organization.create"),
    mutation(
      "organization.create",
      Organization,
      denied(/^Only the instance owner can create an organization$/, "instanceOwner"),
      denied(/^Only the organization owner can create an organization$/, "role"),
    ),
  );

/** Every organization the caller's user belongs to, in any role. */
export const all = () =>
  DokployOrganization.listOrganizations({}).pipe(
    query("organization.all", Schema.Array(OrganizationOfUser)),
  );

/** Read an organization the caller's user belongs to. */
export const one = (organizationId: string) =>
  DokployOrganization.getOrganization({ organizationId }).pipe(
    query("organization.one", Organization, missing(organizationId), notJoined(organizationId)),
  );

/** Fail before any request when `target` is the organization the API key acts in. */
export const refuseScopeOrganization = (target: string, scope: Scope) =>
  target === scope.organizationId
    ? Effect.fail(new OrganizationIsCredentialScope({ organizationId: target }))
    : Effect.void;

/**
 * Write the name of organization `target`, and `logo` and `defaultRole`
 * when given: an omitted one is left alone, `null` resets `defaultRole`.
 * `target` must not be `scope`'s organization, which is refused before
 * anything is sent. Sent once.
 */
export const update = (
  target: string,
  scope: Scope,
  fields: {
    readonly name: string;
    readonly logo?: string;
    readonly defaultRole?: "member" | "admin" | null;
  },
) =>
  refuseScopeOrganization(target, scope).pipe(
    Effect.andThen(
      DokployOrganization.updateOrganization({
        organizationId: target,
        name: fields.name,
        ...(fields.logo === undefined ? {} : { logo: fields.logo }),
        ...(fields.defaultRole === undefined ? {} : { defaultRole: fields.defaultRole }),
      }).pipe(mutation("organization.update", Organization, missing(target))),
    ),
  );

/** The first 12 hex characters of a digest, which messages name. */
export const shortDigest = (digest: string) => digest.slice(0, 12);

/** The SHA-256 digest of an invitation id, in hex: safe to compare and to show. */
export const invitationDigest = (invitationId: Redacted.Redacted<string>) =>
  createHash("sha256").update(Redacted.value(invitationId)).digest("hex");

const InvitationWire = Schema.Struct({
  id: Schema.RedactedFromValue(Schema.String),
  organizationId: Schema.String,
  email: Schema.String,
  role: Schema.String,
  /** `pending`, `accepted`, `rejected` or `canceled`; an expired row stays `pending`. */
  status: Schema.String,
  expiresAt: Schema.String,
  inviterId: Schema.String,
});

/**
 * An invitation of the caller's organization
 * (`org-a/invitations/organization.inviteMember.json`). Its id is a secret.
 */
export type Invitation = Omit<typeof InvitationWire.Type, "id"> & {
  readonly invitationId: Redacted.Redacted<string>;
  /** {@link invitationDigest} of the id. */
  readonly digest: string;
};

const toInvitation = ({ id, ...row }: typeof InvitationWire.Type): Invitation => ({
  ...row,
  invitationId: id,
  digest: invitationDigest(id),
});

/** A pending invitation for this email already exists in the organization, in any case. */
export class InvitationAlreadyPending extends Data.TaggedError("Dokploy.InvitationAlreadyPending")<{
  readonly email: string;
}> {
  override get message() {
    return `Dokploy already has a pending invitation for ${this.email} in this organization.`;
  }
}

/** The email belongs to a member of the organization already. */
export class AlreadyMember extends Data.TaggedError("Dokploy.AlreadyMember")<{
  readonly email: string;
}> {
  override get message() {
    return `${this.email} is already a member of this organization.`;
  }
}

const conflict =
  <E>(message: RegExp, make: () => E): ErrorRule<E> =>
  (failure) =>
    failure._tag === "Conflict" && message.test(failure.message) ? make() : undefined;

/**
 * Invite an email into the caller's organization. Self-hosted Dokploy sends
 * no mail: the row, whose id is the token, is the only result. It expires
 * after 48 hours but stays `pending`. Sent once.
 */
export const inviteMember = (input: {
  readonly email: string;
  readonly role: "member" | "admin";
}) =>
  DokployOrganization.inviteOrganizationMember({ email: input.email, role: input.role }).pipe(
    mutation(
      "organization.inviteMember",
      InvitationWire,
      conflict(
        /^An invitation has already been sent to this email$/,
        () => new InvitationAlreadyPending({ email: input.email }),
      ),
      conflict(
        /^User is already a member of this organization$/,
        () => new AlreadyMember({ email: input.email }),
      ),
    ),
    Effect.map(toInvitation),
  );

/** Every invitation of the caller's organization, in any status. */
export const allInvitations = () =>
  DokployOrganization.listOrganizationInvitations({}).pipe(
    query("organization.allInvitations", Schema.Array(InvitationWire)),
    Effect.map((rows) => rows.map(toInvitation)),
  );

/** No invitation with this id exists. Only the id's digest is named. */
export class InvitationNotFound extends Data.TaggedError("Dokploy.InvitationNotFound")<{
  readonly digest: string;
}> {
  override get message() {
    return `Dokploy has no invitation with digest ${shortDigest(this.digest)}.`;
  }
}

/**
 * Delete an invitation. Removing an accepted one leaves the membership.
 * The id is unwrapped only into the request. Sent once.
 */
export const removeInvitation = (invitationId: Redacted.Redacted<string>) =>
  DokployOrganization.removeOrganizationInvitation({
    invitationId: Redacted.value(invitationId),
  }).pipe(
    mutation(
      "organization.removeInvitation",
      Schema.Unknown,
      whenNotFound(
        /^Invitation not found$/,
        () => new InvitationNotFound({ digest: invitationDigest(invitationId) }),
      ),
    ),
    Effect.asVoid,
  );

/** No member with this member id exists in the caller's organization. */
export class MemberNotFound extends Data.TaggedError("Dokploy.MemberNotFound")<{
  readonly memberId: string;
}> {
  override get message() {
    return `Dokploy has no member ${this.memberId} in this organization.`;
  }
}

/**
 * Move a member, named by its member id, between `member` and `admin`.
 * Dokploy refuses `owner`, the owner's row and the caller's own. Sent once.
 */
export const updateMemberRole = (input: {
  readonly memberId: string;
  readonly role: "member" | "admin";
}) =>
  DokployOrganization.updateOrganizationMemberRole(input).pipe(
    mutation(
      "organization.updateMemberRole",
      Schema.Unknown,
      whenNotFound(/^Member not found$/, () => new MemberNotFound({ memberId: input.memberId })),
    ),
    Effect.asVoid,
  );
