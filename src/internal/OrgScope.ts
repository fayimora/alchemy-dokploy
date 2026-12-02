import { cached } from "alchemy/Artifacts";
import { Data, Effect } from "effect";
import * as UserApi from "../api/user.ts";

// The scope is the member row the provider's API key acts as: its
// organization, its user, its member id and its role. Organizations,
// members and keys are checked against it before anything is written, so
// the provider never changes the organization, the user or the membership
// it acts through.

/**
 * The member row the API key acts as, read with `user.get` once for the
 * resource in a deploy plan and the apply that follows it. A failed read
 * is not kept.
 */
export const currentScope = UserApi.scope().pipe(cached("Dokploy.OrgScope"));

/** A member write named the API key's own user, whose membership nothing here changes. */
export class MemberIsCredentialUser extends Data.TaggedError("Dokploy.MemberIsCredentialUser")<{
  readonly userId: string;
}> {
  override get message() {
    return `User ${this.userId} is the one the API key acts as; this provider never changes its membership. Nothing was sent.`;
  }
}

/** A member write named the organization's owner, whose row Dokploy keeps as it is. */
export class MemberIsOwner extends Data.TaggedError("Dokploy.MemberIsOwner")<{
  readonly userId: string;
}> {
  override get message() {
    return `User ${this.userId} owns the organization; this provider never changes the owner's membership. Nothing was sent.`;
  }
}

export { refuseScopeOrganization } from "../api/organization.ts";

/** Fail before any request when `userId` is the API key's own user. */
export const refuseCredentialUser = (userId: string, scope: UserApi.Scope) =>
  userId === scope.userId ? Effect.fail(new MemberIsCredentialUser({ userId })) : Effect.void;

/** Fail before any request when the member row is the owner's. */
export const refuseOwner = (member: { readonly userId: string; readonly role: string }) =>
  member.role === "owner" ? Effect.fail(new MemberIsOwner({ userId: member.userId })) : Effect.void;
