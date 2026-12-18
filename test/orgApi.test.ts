import { describe, expect, it } from "@effect/vitest";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { Effect, Redacted } from "effect";
import * as OrganizationApi from "../src/api/organization.ts";
import * as UserApi from "../src/api/user.ts";
import {
  currentScope,
  refuseCredentialUser,
  refuseOwner,
  refuseScopeOrganization,
} from "../src/internal/OrgScope.ts";
import { failAgainst, fakeDokploy, fixtureReply, type ApiCall, type Reply } from "./fakeDokploy.ts";
import { failure, fakeOrg, INVITATION_CANARY, KEY_CANARY, SCOPE } from "./fakeOrg.ts";
import { secretTrail } from "./secretTrail.ts";

// Against the fake of `fakeOrg.ts` and the probes' answers in
// `probes/fixtures/org-a/`.

const fake = fakeOrg();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`org-a/${name}`);
const againstAll = <A, E>(routes: Record<string, Reply>, call: ApiCall<A, E>) =>
  Effect.provide(call, fakeDokploy(routes).layer);

const scope: UserApi.Scope = {
  id: SCOPE.id,
  organizationId: SCOPE.organizationId,
  userId: SCOPE.userId,
  role: "owner",
};

const allowAll: UserApi.Permissions = {
  accessedProjects: ["p1"],
  accessedEnvironments: ["e1"],
  accessedServices: [],
  accessedGitProviders: [],
  accessedServers: [],
  canCreateProjects: true,
  canCreateServices: true,
  canDeleteProjects: false,
  canDeleteServices: false,
  canAccessToDocker: false,
  canAccessToTraefikFiles: false,
  canAccessToAPI: true,
  canAccessToSSHKeys: false,
  canAccessToGitProviders: false,
  canDeleteEnvironments: false,
  canCreateEnvironments: true,
};

describe("user", () => {
  it.effect("keeps the membership projection and reads the scope apart", () =>
    Effect.gen(function* () {
      const reply = fixture("organization/user.get.key-of-new-organization");
      const routes = { "user.get": reply };
      expect(yield* againstAll(routes, UserApi.get())).toEqual({
        organizationId: "2JH-2z33ir-HnXlv6hhM6",
        role: "owner",
      });
      expect(yield* againstAll(routes, UserApi.scope())).toEqual({
        id: "IwQ49I5JbDZyI-zMp0dez",
        organizationId: "2JH-2z33ir-HnXlv6hhM6",
        userId: "X20bQi9UhcjIaWno4T9nUBrfg18yJLLf",
        role: "owner",
      });
      expect(yield* againstAll(routes, UserApi.scope())).not.toHaveProperty("isInstanceOwner");
    }),
  );

  it.effect("reads whether the key's user owns the instance, as v0.31.5 and later say", () =>
    Effect.gen(function* () {
      const reply = fixture("organization/user.get.key-of-new-organization");
      for (const isInstanceOwner of [true, false]) {
        const body = { ...(reply.body as object), isInstanceOwner };
        expect(
          yield* againstAll({ "user.get": { status: 200, body } }, UserApi.scope()),
        ).toMatchObject({ role: "owner", isInstanceOwner });
      }
      fake.reset();
      fake.instance.ownerId = "user-other";
      expect(yield* run(UserApi.scope())).toEqual({ ...scope, isInstanceOwner: false });
    }),
  );

  it.effect("lists the user's API keys from user.get", () =>
    Effect.gen(function* () {
      fake.reset();
      yield* run(UserApi.createApiKey({ name: "alchemy-test-k", boundTo: SCOPE.organizationId }));
      const keys = yield* run(UserApi.apiKeys());
      expect(keys).toEqual([
        {
          id: "key-1",
          name: "alchemy-test-k",
          prefix: null,
          enabled: true,
          expiresAt: null,
          createdAt: "2026-12-02T00:00:00.000Z",
        },
      ]);
    }),
  );

  it.effect("reads members with their email and permissions only", () =>
    Effect.gen(function* () {
      fake.reset();
      const members = yield* run(UserApi.all());
      expect(members).toEqual([
        {
          memberId: SCOPE.id,
          userId: SCOPE.userId,
          role: "owner",
          email: SCOPE.email,
          permissions: expect.objectContaining({ canCreateProjects: false, accessedProjects: [] }),
        },
      ]);
      expect(Object.keys(members[0]!.permissions)).toHaveLength(16);
      const probed = yield* againstAll(
        { "user.all": fixture("members/user.all") },
        UserApi.all(),
      ).pipe(Effect.flip);
      // The probe's sample keeps a few columns of each row, so it does not decode.
      expect(probed._tag).toBe("Dokploy.UnexpectedResponse");
    }),
  );

  it.effect("replaces a member's permissions with all sixteen fields and nothing else", () =>
    Effect.gen(function* () {
      fake.reset();
      const userId = yield* run(
        UserApi.createUserWithCredentials({
          email: "alchemy-test-a@example.com",
          // Strong enough for v0.31.5 and later, which ask for every class.
          password: Redacted.make("Alchemy-test-password-1"),
          role: "member",
        }),
      );
      yield* run(UserApi.assignPermissions(userId, { ...allowAll, extra: true } as never));
      const [sent] = fake.bodies("user.assignPermissions");
      expect(Object.keys(sent).sort()).toEqual(["id", ...Object.keys(allowAll)].sort());
      const member = (yield* run(UserApi.all())).find((row) => row.userId === userId)!;
      expect(member.permissions).toEqual(allowAll);
    }),
  );

  it.effect("creates an account, sending the password only in the request", () =>
    Effect.gen(function* () {
      fake.reset();
      const password = Redacted.make("Alchemy-test-password-canary-1");
      const trail = yield* secretTrail(fake.layer, [
        UserApi.createUserWithCredentials({
          email: "alchemy-test-b@example.com",
          password,
          role: "admin",
        }),
        UserApi.createUserWithCredentials({
          email: "alchemy-test-b@example.com",
          password,
          role: "admin",
        }),
      ]);
      expect(trail.exits).toEqual(["Success", "Failure"]);
      expect(trail.text).not.toContain("Alchemy-test-password-canary-1");
      expect(fake.bodies("user.createUserWithCredentials")[0]).toEqual({
        email: "alchemy-test-b@example.com",
        password: "Alchemy-test-password-canary-1",
        role: "admin",
      });
      const error = yield* failAgainst(
        "user.createUserWithCredentials",
        fixture("members/user.createUserWithCredentials.existing-email"),
        UserApi.createUserWithCredentials({ email: "x@example.com", password, role: "member" }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AccountExists", email: "x@example.com" });
    }),
  );

  it.effect("mints a key without a rate limit and keeps its secret redacted", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(
        UserApi.createApiKey({ name: "alchemy-test-k", boundTo: SCOPE.organizationId }),
      );
      expect(fake.bodies("user.createApiKey")).toEqual([
        {
          name: "alchemy-test-k",
          metadata: { organizationId: SCOPE.organizationId },
          rateLimitEnabled: false,
        },
      ]);
      expect(Redacted.value(created.key)).toContain(KEY_CANARY);
      expect(JSON.stringify(created)).not.toContain(KEY_CANARY);
      yield* run(
        UserApi.createApiKey({
          name: "alchemy-test-l",
          boundTo: SCOPE.organizationId,
          prefix: "ak",
          expiresInSeconds: 86_400,
          rateLimit: { timeWindowMs: 60_000, max: 100 },
        }),
      );
      expect(fake.bodies("user.createApiKey")[1]).toEqual({
        name: "alchemy-test-l",
        metadata: { organizationId: SCOPE.organizationId },
        prefix: "ak",
        expiresIn: 86_400,
        rateLimitEnabled: true,
        rateLimitTimeWindow: 60_000,
        rateLimitMax: 100,
      });
      const trail = yield* secretTrail(fake.layer, [
        UserApi.createApiKey({ name: "alchemy-test-m", boundTo: SCOPE.organizationId }),
      ]);
      expect(trail.exits).toEqual(["Success"]);
      expect(trail.text).not.toContain(KEY_CANARY);
    }),
  );

  it.effect("decodes the probe's created key", () =>
    Effect.gen(function* () {
      const reply = fixture("api-keys/user.createApiKey.defaults");
      const body = { ...(reply.body as object), key: "alchemy-test-probe-key", start: "alchem" };
      const created = yield* againstAll(
        { "user.createApiKey": { status: 200, body } },
        UserApi.createApiKey({ name: "n", boundTo: "o" }),
      );
      expect(created.id).toBe("NEM50og5nwu8wL7wHbvOkablQ7UI9BfS");
      expect(Redacted.value(created.key)).toBe("alchemy-test-probe-key");
    }),
  );

  it.effect.each([
    [
      "api-keys/user.createApiKey.not-a-member",
      { _tag: "Dokploy.NotAMember", organizationId: "o" },
    ],
    [
      "api-keys/user.createApiKey.expires-in-60",
      { _tag: "Dokploy.RequestFailed", description: "the expiry is shorter than Dokploy allows" },
    ],
  ] as const)("reads %s", ([name, expected]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "user.createApiKey",
        fixture(name),
        UserApi.createApiKey({ name: "n", boundTo: "o" }),
      );
      expect(error).toMatchObject(expected);
    }),
  );

  it.effect.each([
    ["api-keys/user.deleteApiKey.not-found", "Dokploy.ApiKeyNotFound"],
    ["api-keys/user.deleteApiKey.other-user", "Dokploy.ApiKeyOfAnotherUser"],
  ] as const)("reads %s", ([name, tag]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "user.deleteApiKey",
        fixture(name),
        UserApi.deleteApiKey("k"),
      );
      expect(error).toMatchObject({ _tag: tag, apiKeyId: "k" });
    }),
  );

  it.effect("deletes a key once", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(
        UserApi.createApiKey({ name: "n", boundTo: SCOPE.organizationId }),
      );
      yield* run(UserApi.deleteApiKey(created.id));
      expect(fake.apiKeys.size).toBe(0);
      expect(fake.count("user.deleteApiKey")).toBe(1);
    }),
  );

  it.effect("answers an invitation link as a secret", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.channels.set("n-email", "email");
      const invitationId = Redacted.make(`${INVITATION_CANARY}-x`);
      const link = yield* run(UserApi.sendInvitation({ invitationId, notificationId: "n-email" }));
      expect(Redacted.value(link)).toBe(
        `https://dokploy.test/invitation?token=${INVITATION_CANARY}-x`,
      );
      expect(String(link)).not.toContain(INVITATION_CANARY);
    }),
  );

  it.effect.each([
    ["invitations/user.sendInvitation.ntfy-channel", { _tag: "Dokploy.InvitationChannelNotEmail" }],
    [
      "invitations/user.sendInvitation.notification-not-found",
      { _tag: "Dokploy.InvitationChannelNotFound" },
    ],
    [
      "invitations/user.sendInvitation.unreachable-smtp",
      {
        _tag: "Dokploy.RequestFailed",
        reason: "InternalServerError",
        description: "delivery failed",
      },
    ],
  ] as const)("reads %s without the mail server's text", ([name, expected]) =>
    Effect.gen(function* () {
      const reply = fixture(name);
      const trail = yield* secretTrail(fakeOrg({ "user.sendInvitation": reply }).layer, [
        UserApi.sendInvitation({ invitationId: Redacted.make("i"), notificationId: "n" }),
      ]);
      expect(trail.exits).toEqual(["Failure"]);
      expect(trail.text).not.toContain("ECONNREFUSED");
      const error = yield* failAgainst(
        "user.sendInvitation",
        reply,
        UserApi.sendInvitation({ invitationId: Redacted.make("i"), notificationId: "n" }),
      );
      expect(error).toMatchObject(expected);
      expect(error.message).not.toContain("ECONNREFUSED");
    }),
  );
});

describe("organization", () => {
  it.effect("decodes the probe's organization rows", () =>
    Effect.gen(function* () {
      const created = yield* againstAll(
        { "organization.create": fixture("organization/organization.create") },
        OrganizationApi.create({ name: "n" }),
      );
      expect(created).toEqual({
        id: "2JH-2z33ir-HnXlv6hhM6",
        name: "alchemy-test-org-a-b-4ac5b3ca",
        slug: "n6kKCyETobAAcqN6NPjAG",
        logo: "https://example.com/alchemy-test-logo.png",
        defaultRole: null,
        ownerId: "X20bQi9UhcjIaWno4T9nUBrfg18yJLLf",
      });
      const listed = yield* againstAll(
        { "organization.all": fixture("organization/organization.all") },
        OrganizationApi.all(),
      );
      expect(listed[0]?.members[0]).toEqual({
        id: expect.any(String),
        userId: expect.any(String),
        role: expect.any(String),
      });
    }),
  );

  it.effect("creates, lists and renames an organization the user owns", () =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(OrganizationApi.create({ name: "alchemy-test-b", logo: "l" }));
      expect(fake.bodies("organization.create")).toEqual([{ name: "alchemy-test-b", logo: "l" }]);
      const listed = yield* run(OrganizationApi.all());
      expect(listed.map((row) => row.id)).toEqual([SCOPE.organizationId, created.id]);
      const renamed = yield* run(
        OrganizationApi.update(created.id, scope, { name: "alchemy-test-c", defaultRole: null }),
      );
      expect(renamed).toMatchObject({ id: created.id, name: "alchemy-test-c", logo: "l" });
      expect(fake.bodies("organization.update")).toEqual([
        { organizationId: created.id, name: "alchemy-test-c", defaultRole: null },
      ]);
      expect(yield* run(OrganizationApi.one(created.id))).toEqual(renamed);
    }),
  );

  it.effect("reads Dokploy's denials of a create, and no other 403", () =>
    Effect.gen(function* () {
      const create = OrganizationApi.create({ name: "n" });
      for (const [message, reason] of [
        ["Only the instance owner can create an organization", "instanceOwner"],
        ["Only the organization owner can create an organization", "role"],
      ] as const) {
        const error = yield* failAgainst(
          "organization.create",
          failure("organization.create", 403, message),
          create,
        );
        expect(error).toMatchObject({ _tag: "Dokploy.OrganizationCreateDenied", reason });
      }
      const other = yield* failAgainst(
        "organization.create",
        failure("organization.create", 403, "Only the instance owner may"),
        create,
      );
      expect(other).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Forbidden" });
      for (const reply of [
        { status: 403, body: "<html>Only the instance owner can create an organization</html>" },
        failure("organization.one", 403, "Only the instance owner can create an organization"),
      ]) {
        const proxied = yield* failAgainst("organization.create", reply, create);
        expect(proxied._tag).not.toBe("Dokploy.OrganizationCreateDenied");
      }
      // The fake denies as each release does.
      fake.reset();
      fake.members.get(SCOPE.id)!.role = "member";
      expect(yield* run(create).pipe(Effect.flip)).toMatchObject({ reason: "role" });
      fake.reset();
      fake.instance.ownerId = "user-other";
      expect(yield* run(create).pipe(Effect.flip)).toMatchObject({ reason: "instanceOwner" });
      fake.instance.ownerId = SCOPE.userId;
      fake.members.get(SCOPE.id)!.role = "member";
      yield* run(create);
    }),
  );

  it.effect("refuses to update the scope organization without sending anything", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* run(
        OrganizationApi.update(SCOPE.organizationId, scope, { name: "alchemy-test-x" }),
      ).pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationIsCredentialScope",
        organizationId: SCOPE.organizationId,
      });
      expect(fake.count("organization.update")).toBe(0);
    }),
  );

  it.effect("reads a deleted organization as not joined and a missing one as not found", () =>
    Effect.gen(function* () {
      const read = yield* failAgainst(
        "organization.one",
        fixture("organization/organization.one.after-delete"),
        OrganizationApi.one("o"),
      );
      expect(read).toMatchObject({ _tag: "Dokploy.OrganizationNotJoined", organizationId: "o" });
      const written = yield* failAgainst(
        "organization.update",
        fixture("organization/organization.update.not-found"),
        OrganizationApi.update("o", scope, { name: "n" }),
      );
      expect(written).toMatchObject({ _tag: "Dokploy.OrganizationNotFound", organizationId: "o" });
    }),
  );

  it.effect("keeps invitation ids redacted beside their digest", () =>
    Effect.gen(function* () {
      fake.reset();
      const invited = yield* run(
        OrganizationApi.inviteMember({ email: "alchemy-test-i@example.com", role: "member" }),
      );
      expect(Redacted.value(invited.invitationId)).toContain(INVITATION_CANARY);
      expect(invited.digest).toBe(OrganizationApi.invitationDigest(invited.invitationId));
      expect(invited.digest).toMatch(/^[0-9a-f]{64}$/);
      const listed = yield* run(OrganizationApi.allInvitations());
      expect(listed.map((row) => row.digest)).toEqual([invited.digest]);
      const trail = yield* secretTrail(fake.layer, [
        OrganizationApi.allInvitations(),
        OrganizationApi.removeInvitation(invited.invitationId),
        OrganizationApi.removeInvitation(invited.invitationId),
      ]);
      expect(trail.exits).toEqual(["Success", "Success", "Failure"]);
      expect(trail.text).not.toContain(INVITATION_CANARY);
      expect(trail.text).toContain(OrganizationApi.shortDigest(invited.digest));
    }),
  );

  it.effect.each([
    ["invitations/organization.inviteMember.duplicate", "Dokploy.InvitationAlreadyPending"],
    [
      "invitations/organization.inviteMember.duplicate-upper-case",
      "Dokploy.InvitationAlreadyPending",
    ],
    ["invitations/organization.inviteMember.existing-member", "Dokploy.AlreadyMember"],
  ] as const)("reads %s", ([name, tag]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "organization.inviteMember",
        fixture(name),
        OrganizationApi.inviteMember({ email: "a@example.com", role: "member" }),
      );
      expect(error).toMatchObject({ _tag: tag, email: "a@example.com" });
    }),
  );

  it.effect("reads a missing invitation by its digest", () =>
    Effect.gen(function* () {
      const id = Redacted.make(INVITATION_CANARY);
      const error = yield* failAgainst(
        "organization.removeInvitation",
        fixture("invitations/organization.removeInvitation.not-found"),
        OrganizationApi.removeInvitation(id),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InvitationNotFound",
        digest: OrganizationApi.invitationDigest(id),
      });
      expect(error.message).not.toContain(INVITATION_CANARY);
    }),
  );

  it.effect("moves a member between roles", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addMember({
        id: "member-2",
        organizationId: SCOPE.organizationId,
        userId: "user-2",
        role: "member",
        email: "alchemy-test-2@example.com",
      });
      yield* run(OrganizationApi.updateMemberRole({ memberId: "member-2", role: "admin" }));
      expect(fake.members.get("member-2")!.role).toBe("admin");
      const error = yield* failAgainst(
        "organization.updateMemberRole",
        fixture("members/organization.updateMemberRole.not-found"),
        OrganizationApi.updateMemberRole({ memberId: "m", role: "admin" }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.MemberNotFound", memberId: "m" });
    }),
  );
});

describe("scope", () => {
  const artifacts = () => makeScopedArtifacts(createArtifactStore(), "Res");

  it.effect("reads the scope once per resource", () =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* run(currentScope);
      const second = yield* run(currentScope);
      expect(first).toEqual(scope);
      expect(second).toEqual(scope);
      expect(fake.count("user.get")).toBe(1);
    }).pipe(Effect.provideService(Artifacts, artifacts())),
  );

  it.effect("refuses the scope organization, the credential's user and the owner", () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(refuseScopeOrganization(SCOPE.organizationId, scope)),
      ).toMatchObject({
        _tag: "Dokploy.OrganizationIsCredentialScope",
      });
      yield* refuseScopeOrganization("org-2", scope);
      expect(yield* Effect.flip(refuseCredentialUser(SCOPE.userId, scope))).toMatchObject({
        _tag: "Dokploy.MemberIsCredentialUser",
        userId: SCOPE.userId,
      });
      yield* refuseCredentialUser("user-2", scope);
      expect(yield* Effect.flip(refuseOwner({ userId: "user-3", role: "owner" }))).toMatchObject({
        _tag: "Dokploy.MemberIsOwner",
        userId: "user-3",
      });
      yield* refuseOwner({ userId: "user-3", role: "admin" });
    }),
  );
});
