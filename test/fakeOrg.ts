import type { Reply } from "./fakeDokploy.ts";
import { EMPTY, intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps organizations, members, invitations and the
// API keys of one user in memory, and answers as Dokploy v0.31.4 does
// (`probes/fixtures/org-a/`), or, once `instance.ownerId` is set, as
// v0.31.5 and later do: `user.get` says whether the key's user owns the
// instance, and only that user may create an organization (Dokploy's
// `routers/organization.ts` and `routers/user.ts` at those tags). The
// calling key acts as {@link SCOPE}; an
// API key minted here returns {@link KEY_CANARY} as its secret, and an
// invitation id carries {@link INVITATION_CANARY}, so a test can search
// for either. With `instance.version` at v0.32.0 a key keeps the `access` it
// is made with, a custom role is refused unless `instance.roles` has it, as
// is a resource other than `instance.resources`, and `user.get` lists each
// key's access; an earlier release drops the field (`routers/user.ts`,
// `services/api-key-access.ts`). Every request is recorded.

export const KEY_CANARY = "alchemy-test-key-canary-5b0e";
export const INVITATION_CANARY = "alchemy-test-invitation-canary-a91c";

/** The member row the fake's API key acts as. */
export const SCOPE = {
  id: "member-owner",
  organizationId: "org-1",
  userId: "user-owner",
  role: "owner",
  email: "alchemy-test-owner@example.com",
} as const;

const FLAGS = [
  "canCreateProjects",
  "canCreateServices",
  "canDeleteProjects",
  "canDeleteServices",
  "canAccessToDocker",
  "canAccessToTraefikFiles",
  "canAccessToAPI",
  "canAccessToSSHKeys",
  "canAccessToGitProviders",
  "canDeleteEnvironments",
  "canCreateEnvironments",
] as const;
const LISTS = [
  "accessedProjects",
  "accessedEnvironments",
  "accessedServices",
  "accessedGitProviders",
  "accessedServers",
] as const;

/** A tRPC error with any status, as Dokploy sends it. */
export const failure = (procedure: string, status: number, message: string): Reply => {
  const code =
    {
      400: "BAD_REQUEST",
      401: "UNAUTHORIZED",
      403: "FORBIDDEN",
      404: "NOT_FOUND",
      409: "CONFLICT",
      500: "INTERNAL_SERVER_ERROR",
    }[status] ?? "INTERNAL_SERVER_ERROR";
  return { status, body: { message, code, data: { code, httpStatus: status, path: procedure } } };
};

export interface MemberRecord {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  email: string;
  permissions: Record<string, unknown>;
}

const noPermissions = () => ({
  ...Object.fromEntries(FLAGS.map((flag) => [flag, false])),
  ...Object.fromEntries(LISTS.map((list) => [list, [] as Array<string>])),
});

export const fakeOrg = (routes: Record<string, Route> = {}) => {
  const organizations = new Map<string, Record<string, any>>();
  const members = new Map<string, MemberRecord>();
  const invitations = new Map<string, Record<string, any>>();
  /** API keys of {@link SCOPE}'s user, with the organization each is bound to. */
  const apiKeys = new Map<string, Record<string, any> & { organizationId: string }>();
  /** Notifications that can deliver an invitation, by id, and those that cannot. */
  const channels = new Map<string, "email" | "other">();
  const intercepts: Record<string, Intercept> = {};
  /** The instance owner of v0.31.5 and later; `undefined` answers as v0.31.4. */
  const instance = {
    ownerId: undefined as string | undefined,
    version: "v0.31.4",
    /** The custom roles a license lets a key act with. */
    roles: [] as Array<string>,
    /** The projects, environments and services the user reaches. */
    resources: [] as Array<string>,
  };
  const state = { ids: 0 };
  const next = (kind: string) => `${kind}-${++state.ids}`;

  const addOrganization = (id: string, change: Record<string, unknown> = {}) => {
    organizations.set(id, {
      id,
      name: `alchemy-test-${id}`,
      slug: `slug-${id}`,
      logo: "",
      createdAt: "2026-12-02T00:00:00.000Z",
      metadata: null,
      defaultRole: null,
      ownerId: SCOPE.userId,
      ...change,
    });
  };

  const addMember = (record: Omit<MemberRecord, "permissions"> & { permissions?: object }) => {
    members.set(record.id, {
      ...record,
      permissions: { ...noPermissions(), ...record.permissions },
    });
  };

  const seed = () => {
    addOrganization(SCOPE.organizationId, { name: "alchemy-test-scope" });
    addMember({ ...SCOPE });
  };

  const memberWire = (member: MemberRecord) => ({
    id: member.id,
    organizationId: member.organizationId,
    userId: member.userId,
    role: member.role,
    createdAt: "2026-12-02T00:00:00.000Z",
    teamId: null,
    isDefault: true,
    ...member.permissions,
    user: { id: member.userId, email: member.email, emailVerified: true, isRegistered: true },
  });

  const inScope = () =>
    [...members.values()].filter((member) => member.organizationId === SCOPE.organizationId);

  const memberOf = (organizationId: string, userId: string) =>
    [...members.values()].find(
      (member) => member.organizationId === organizationId && member.userId === userId,
    );

  const real: Record<string, (body: any, url: URL) => Reply> = {
    "settings.getDokployVersion": () => ok(instance.version),
    "user.get": () => {
      const caller = members.get(SCOPE.id)!;
      return ok({
        ...memberWire(caller),
        user: {
          id: SCOPE.userId,
          email: SCOPE.email,
          apiKeys: [...apiKeys.values()].map(({ organizationId: _, ...key }) => key),
        },
        ...(instance.ownerId === undefined
          ? {}
          : { isInstanceOwner: caller.userId === instance.ownerId }),
      });
    },
    "user.all": () => ok(inScope().map(memberWire)),
    "user.assignPermissions": (body) => {
      if ([...FLAGS, ...LISTS].some((key) => !(key in body))) {
        return failure("user.assignPermissions", 400, "Input validation failed");
      }
      const member = memberOf(SCOPE.organizationId, body.id);
      if (member !== undefined) {
        member.permissions = {
          ...Object.fromEntries(FLAGS.map((flag) => [flag, body[flag]])),
          ...Object.fromEntries(
            LISTS.map((list) => [
              list,
              list === "accessedServers" || list === "accessedGitProviders" ? [] : body[list],
            ]),
          ),
        };
      }
      return EMPTY;
    },
    "user.createUserWithCredentials": (body) => {
      if (body.role === "owner") {
        return failure(
          "user.createUserWithCredentials",
          403,
          "Cannot create a user with the owner role",
        );
      }
      if (
        [...members.values()].some(
          (member) => member.email.toLowerCase() === body.email.toLowerCase(),
        )
      ) {
        return failure(
          "user.createUserWithCredentials",
          400,
          "This email already has an account. Use the invitation link flow for existing users.",
        );
      }
      const userId = next("user");
      addMember({
        id: next("member"),
        organizationId: SCOPE.organizationId,
        userId,
        role: body.role,
        email: body.email,
      });
      return ok({ userId, email: body.email, role: body.role });
    },
    "user.createApiKey": (body) => {
      const organizationId = body.metadata?.organizationId;
      if (typeof organizationId !== "string") {
        return failure("user.createApiKey", 400, "Input validation failed");
      }
      if (memberOf(organizationId, SCOPE.userId) === undefined) {
        return failure("user.createApiKey", 403, "You are not a member of this organization");
      }
      const limits = instance.version === "v0.32.0" ? (body.access ?? null) : undefined;
      if (limits?.type === "role" && !instance.roles.includes(limits.role)) {
        return failure(
          "user.createApiKey",
          403,
          "Custom roles on API keys require an enterprise license and an owner or admin",
        );
      }
      const wanted = Object.values(limits?.resources ?? {}).flat() as Array<string>;
      if (!wanted.every((id) => instance.resources.includes(id))) {
        return failure(
          "user.createApiKey",
          403,
          "You don't have access to some of the selected resources",
        );
      }
      const id = next("key");
      const key = {
        id,
        name: body.name,
        prefix: body.prefix ?? null,
        enabled: true,
        expiresAt: body.expiresIn === undefined ? null : "2099-12-31T00:00:00.000Z",
        createdAt: "2026-12-02T00:00:00.000Z",
      };
      apiKeys.set(id, {
        ...key,
        organizationId,
        ...(limits === undefined ? {} : { access: structuredClone(limits) }),
      });
      return ok({
        ...key,
        start: KEY_CANARY.slice(0, 6),
        key: `${KEY_CANARY}-${id}`,
        referenceId: SCOPE.userId,
        rateLimitEnabled: body.rateLimitEnabled ?? true,
        metadata: null,
      });
    },
    "user.deleteApiKey": (body) => {
      if (!apiKeys.delete(body.apiKeyId)) {
        return failure("user.deleteApiKey", 404, "API key not found");
      }
      return ok(true);
    },
    "user.sendInvitation": (body) => {
      const channel = channels.get(body.notificationId);
      if (channel === undefined)
        return failure("user.sendInvitation", 404, "Notification not found");
      if (channel !== "email")
        return failure("user.sendInvitation", 404, "Email provider not found");
      return ok(`https://dokploy.test/invitation?token=${body.invitationId}`);
    },
    "organization.create": (body) => {
      const caller = members.get(SCOPE.id)!;
      if (instance.ownerId !== undefined && caller.userId !== instance.ownerId) {
        return failure(
          "organization.create",
          403,
          "Only the instance owner can create an organization",
        );
      }
      if (instance.ownerId === undefined && caller.role !== "owner" && caller.role !== "admin") {
        return failure(
          "organization.create",
          403,
          "Only the organization owner can create an organization",
        );
      }
      const id = next("organization");
      addOrganization(id, { name: body.name, logo: body.logo ?? "" });
      addMember({
        id: next("member"),
        organizationId: id,
        userId: SCOPE.userId,
        role: "owner",
        email: SCOPE.email,
      });
      return ok(organizations.get(id));
    },
    "organization.all": () =>
      ok(
        [...organizations.values()]
          .filter((organization) => memberOf(organization.id, SCOPE.userId) !== undefined)
          .map((organization) => ({
            ...organization,
            members: [memberWire(memberOf(organization.id, SCOPE.userId)!)],
          })),
      ),
    "organization.one": (_body, url) => {
      const id = url.searchParams.get("organizationId") ?? "";
      if (memberOf(id, SCOPE.userId) === undefined) {
        return failure("organization.one", 403, "You are not a member of this organization");
      }
      return ok(organizations.get(id));
    },
    "organization.update": (body) => {
      const organization = organizations.get(body.organizationId);
      if (organization === undefined) {
        return failure("organization.update", 404, "Organization not found");
      }
      Object.assign(organization, {
        name: body.name,
        ...(body.logo === undefined ? {} : { logo: body.logo }),
        ...(body.defaultRole === undefined ? {} : { defaultRole: body.defaultRole }),
      });
      return ok(organization);
    },
    "organization.inviteMember": (body) => {
      if (body.role === "owner") {
        return failure(
          "organization.inviteMember",
          403,
          "Cannot invite a user with the owner role",
        );
      }
      const email = String(body.email).toLowerCase();
      if (inScope().some((member) => member.email.toLowerCase() === email)) {
        return failure(
          "organization.inviteMember",
          409,
          "User is already a member of this organization",
        );
      }
      if (
        [...invitations.values()].some(
          (invitation) =>
            invitation.status === "pending" && invitation.email.toLowerCase() === email,
        )
      ) {
        return failure(
          "organization.inviteMember",
          409,
          "An invitation has already been sent to this email",
        );
      }
      const id = `${INVITATION_CANARY}-${++state.ids}`;
      const invitation = {
        id,
        organizationId: SCOPE.organizationId,
        email: body.email,
        role: body.role,
        status: "pending",
        expiresAt: "2099-12-04T00:00:00.000Z",
        createdAt: "2026-12-02T00:00:00.000Z",
        inviterId: SCOPE.userId,
        teamId: null,
      };
      invitations.set(id, invitation);
      return ok(invitation);
    },
    "organization.allInvitations": () => ok([...invitations.values()]),
    "organization.removeInvitation": (body) => {
      if (!invitations.delete(body.invitationId)) {
        return failure("organization.removeInvitation", 404, "Invitation not found");
      }
      return ok([]);
    },
    "organization.updateMemberRole": (body) => {
      const member = members.get(body.memberId);
      if (member === undefined)
        return failure("organization.updateMemberRole", 404, "Member not found");
      if (member.organizationId !== SCOPE.organizationId) {
        return failure(
          "organization.updateMemberRole",
          403,
          "You are not allowed to update this member's role",
        );
      }
      if (member.role === "owner" || body.role === "owner") {
        return failure("organization.updateMemberRole", 403, "The owner role is nontransferable");
      }
      if (member.userId === SCOPE.userId) {
        return failure("organization.updateMemberRole", 403, "You cannot change your own role");
      }
      member.role = body.role;
      return ok(true);
    },
  };

  const fake = recordingDokploy({ ...intercepted(real, intercepts), ...routes });
  const reset = () => {
    organizations.clear();
    members.clear();
    invitations.clear();
    apiKeys.clear();
    channels.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    Object.assign(instance, {
      ownerId: undefined,
      version: "v0.31.4",
      roles: [],
      resources: [],
    });
    state.ids = 0;
    seed();
  };
  seed();
  return {
    ...fake,
    organizations,
    members,
    invitations,
    apiKeys,
    channels,
    intercepts,
    instance,
    addOrganization,
    addMember,
    reset,
  };
};

export type FakeOrg = ReturnType<typeof fakeOrg>;
