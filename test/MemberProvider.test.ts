import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import { Target } from "../src/internal/Target.ts";
import {
  checkProps,
  Member,
  MemberProvider,
  type MemberAttributes,
  type MemberProps,
} from "../src/Member.ts";
import { Providers } from "../src/Providers.ts";
import { fakeOrg, lost, SCOPE, type Intercept } from "./fakeOrg.ts";
import { EMPTY } from "./fakeReferences.ts";
import { inPlan, noteTaker, providerOf, stamp } from "./providerHarness.ts";

// The Member provider driven by the Alchemy engine, against a fake Dokploy
// that keeps the organization's members and invitations in memory.

const fake = fakeOrg();

const layer = () =>
  Layer.effect(Providers, Provider.collection([Member])).pipe(
    Layer.provide(MemberProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** In the password; never in attributes, errors or requests other than the create. */
const CANARY = "Alchemy-test-canary-7f2a!";
const PASSWORD = Redacted.make(CANARY);
const EMAIL = "alchemy-test-ops@example.com";

const props = (change: Partial<MemberProps> = {}) =>
  ({ email: EMAIL, initialPassword: PASSWORD, role: "member", ...change }) as MemberProps;

const declare = (change: Partial<MemberProps> = {}) => Member("Ops", props(change));

/** The writes the fake received, in order. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) =>
      [
        "user.createUserWithCredentials",
        "user.assignPermissions",
        "organization.updateMemberRole",
      ].includes(procedure),
    );

/** Answer the next request to `procedure` with `answer`. */
const once = (procedure: string, answer: Intercept) => {
  fake.intercepts[procedure] = (body, url, real) => {
    delete fake.intercepts[procedure];
    return answer(body, url, real);
  };
};

/** Dokploy applied the request, and its answer was lost. */
const appliedThenLost: Intercept = (_body, _url, real) => {
  real();
  return lost;
};

/** The state row of `Ops`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Ops" })) as unknown as
      | { readonly status: string; readonly props: any; readonly attr: any }
      | undefined;
  });

/** A member of another user in the organization, with no permission. */
const addOther = (userId: string, role = "member") =>
  fake.addMember({
    id: `member-${userId}`,
    organizationId: SCOPE.organizationId,
    userId,
    role,
    email: `alchemy-test-${userId}@example.com`,
  });

const pendingInvitation = (email: string) =>
  fake.invitations.set("invitation-seeded", {
    id: "invitation-seeded",
    organizationId: SCOPE.organizationId,
    email,
    role: "member",
    status: "pending",
    expiresAt: "2026-12-04T00:00:00.000Z",
    inviterId: SCOPE.userId,
  });

describe("Member created with an email", () => {
  test.provider(
    "makes the account, writes all sixteen permissions, and keeps the account on destroy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const ops = yield* stack.deploy(declare({ permissions: { canCreateProjects: true } }));
        expect(writes()).toEqual(["user.createUserWithCredentials", "user.assignPermissions"]);
        const [assigned] = fake.bodies("user.assignPermissions");
        expect(Object.keys(assigned).sort()).toEqual(
          [
            "id",
            "accessedProjects",
            "accessedEnvironments",
            "accessedServices",
            "accessedGitProviders",
            "accessedServers",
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
          ].sort(),
        );
        expect(assigned).toMatchObject({
          id: ops.userId,
          canCreateProjects: true,
          canAccessToAPI: false,
          accessedProjects: [],
        });
        expect(ops).toMatchObject({
          userId: "user-1",
          memberId: "member-2",
          email: EMAIL,
          role: "member",
          origin: "created",
          target: stamp,
          permissions: { canCreateProjects: true, canDeleteProjects: false },
        });
        expect(JSON.stringify(ops)).not.toContain(CANARY);

        yield* stack.destroy();
        expect(writes()).toHaveLength(2);
        expect(fake.members.get("member-2")?.email).toBe(EMAIL);
      }),
  );

  test.provider("changes the role in place, and writes nothing for a new password", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare({ permissions: { canAccessToAPI: true } }));
      const admin = yield* stack.deploy(declare({ role: "admin" }));
      expect(writes()).toEqual([
        "user.createUserWithCredentials",
        "user.assignPermissions",
        "organization.updateMemberRole",
      ]);
      expect(fake.bodies("organization.updateMemberRole")).toEqual([
        { memberId: first.memberId, role: "admin" },
      ]);
      expect(admin).toMatchObject({ userId: first.userId, role: "admin" });
      yield* stack.deploy(
        declare({ role: "admin", initialPassword: Redacted.make("Another-pass-9?") }),
      );
      expect(writes()).toHaveLength(3);
    }),
  );

  test.provider("records the start and the end of permission management in state", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare({ permissions: {} }));
      expect((yield* recorded(stack))?.props.permissions).toEqual({});
      yield* stack.deploy(declare());
      expect((yield* recorded(stack))?.props.permissions).toBeUndefined();
      expect(writes()).toEqual(["user.createUserWithCredentials"]);
    }),
  );

  test.provider("records a role the member already holds, so drift repair keeps it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const ops = yield* stack.deploy(declare({ role: "admin" }));
      // Demoted in the dashboard, then declared so.
      fake.members.get(ops.memberId)!.role = "member";
      yield* stack.deploy(declare());
      expect((yield* recorded(stack))?.props.role).toBe("member");
      yield* Drift.repair({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
        Effect.provide(layer()),
        Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
        Effect.provideService(Stage, stack.stage),
        inPlan,
      );
      expect(fake.members.get(ops.memberId)?.role).toBe("member");
      expect(writes()).toEqual(["user.createUserWithCredentials"]);
    }),
  );

  test.provider(
    "fails when Dokploy answers the permissions write but keeps the old ones",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        once("user.assignPermissions", () => EMPTY);
        const error = yield* Effect.flip(
          stack.deploy(declare({ permissions: { canCreateProjects: true } })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.MemberWriteNotApplied",
          userId: "user-1",
          fields: ["permissions.canCreateProjects"],
        });
      }),
  );

  test.provider("never claims an account by email after a lost create answer", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("user.createUserWithCredentials", appliedThenLost);
      const first = yield* Effect.flip(stack.deploy(declare({ permissions: {} })));
      expect(first).toMatchObject({ _tag: "Dokploy.MemberCreateUnconfirmed", email: EMAIL });
      const row = yield* recorded(stack);
      expect(row?.attr).toMatchObject({ origin: "created", email: EMAIL });
      expect(row?.attr.userId).toBeUndefined();
      // The account exists, but nothing names it as this resource's.
      const again = yield* Effect.flip(stack.deploy(declare({ permissions: {} })));
      expect(again).toMatchObject({ _tag: "Dokploy.MemberCreateUnconfirmed", email: EMAIL });
      expect(writes()).toEqual(["user.createUserWithCredentials"]);
    }),
  );

  test.provider("makes the account again when a lost create made nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("user.createUserWithCredentials", () => lost);
      const first = yield* Effect.flip(stack.deploy(declare()));
      expect(first).toMatchObject({ _tag: "Dokploy.MemberCreateUnconfirmed" });
      const ops = yield* stack.deploy(declare());
      expect(ops).toMatchObject({ email: EMAIL, origin: "created" });
      expect(writes()).toEqual([
        "user.createUserWithCredentials",
        "user.createUserWithCredentials",
      ]);
    }),
  );

  test.provider("refuses an email that is a member's or has a pending invitation", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      pendingInvitation(EMAIL);
      const pending = yield* Effect.flip(stack.deploy(declare()));
      expect(pending).toMatchObject({ _tag: "Dokploy.MemberInvitationPending", email: EMAIL });
      expect(pending.message).not.toContain("invitation-seeded");
      fake.invitations.clear();
      addOther("user-x");
      const member = yield* Effect.flip(
        stack.deploy(declare({ email: "alchemy-test-user-x@example.com" })),
      );
      expect(member).toMatchObject({
        _tag: "Dokploy.MemberAccountExists",
        where: "organization",
      });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("reports an account another organization holds", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addMember({
        id: "member-elsewhere",
        organizationId: "org-2",
        userId: "user-elsewhere",
        role: "owner",
        email: EMAIL,
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.MemberAccountExists", where: "instance" });
      expect(error.message).toContain("OrganizationInvitation");
    }),
  );

  test.provider("writes nothing once the member row names another user", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const ops = yield* stack.deploy(declare());
      fake.members.get(ops.memberId)!.userId = "user-other";
      const error = yield* Effect.flip(
        stack.deploy(declare({ permissions: { canCreateProjects: true } })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.MemberOwnershipChanged",
        memberId: ops.memberId,
        reason: "userId",
      });
      expect(writes()).toEqual(["user.createUserWithCredentials"]);
    }),
  );

  test.provider("replaces the member on an email change and keeps the old account", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      const second = yield* stack.deploy(declare({ email: "alchemy-test-ops2@example.com" }));
      expect(second.userId).not.toBe(first.userId);
      expect(fake.members.get(first.memberId)?.email).toBe(EMAIL);
      expect(writes()).toEqual([
        "user.createUserWithCredentials",
        "user.createUserWithCredentials",
      ]);
    }),
  );

  test.provider("refuses Dokploy Cloud and a member's API key before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.members.get(SCOPE.id)!.role = "member";
      const role = yield* Effect.flip(stack.deploy(declare()));
      expect(role).toMatchObject({ _tag: "Dokploy.MemberUnsupported", reason: "role" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("Member adopted by user id", () => {
  test.provider("needs adopt(true), then writes only the declared role", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      addOther("user-x");
      fake.members.get("member-user-x")!.permissions.canAccessToDocker = true;
      const adopting = Member("Ops", { userId: "user-x", role: "admin" });
      const refused = yield* Effect.flip(stack.deploy(adopting));
      expect(String(refused)).toContain("adopt");
      expect(writes()).toEqual([]);

      const ops = yield* stack.deploy(adopting.pipe(adopt(true)));
      expect(writes()).toEqual(["organization.updateMemberRole"]);
      expect(ops).toMatchObject({
        userId: "user-x",
        memberId: "member-user-x",
        role: "admin",
        origin: "adopted",
        permissions: { canAccessToDocker: true },
      });
      yield* stack.destroy();
      expect(fake.members.get("member-user-x")?.role).toBe("admin");
      expect(writes()).toHaveLength(1);
    }),
  );

  test.provider("needs adopt(true) to replace a created member with an existing one", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      addOther("user-x");
      const adopting = Member("Ops", { userId: "user-x", role: "admin" });
      const refused = yield* Effect.flip(stack.deploy(adopting));
      expect(String(refused)).toContain("adopt");
      expect(fake.members.get("member-user-x")?.role).toBe("member");
      expect(writes()).toEqual(["user.createUserWithCredentials"]);

      const ops = yield* stack.deploy(adopting.pipe(adopt(true)));
      expect(ops).toMatchObject({ userId: "user-x", role: "admin", origin: "adopted" });
      expect(writes()).toEqual(["user.createUserWithCredentials", "organization.updateMemberRole"]);
    }),
  );

  test.provider("refuses the API key's own user and the owner before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const self = yield* Effect.flip(
        stack.deploy(
          Member("Ops", {
            userId: SCOPE.userId,
            role: "member",
            permissions: { canCreateProjects: true },
          }).pipe(adopt(true)),
        ),
      );
      expect(self).toMatchObject({
        _tag: "Dokploy.MemberIsCredentialUser",
        userId: SCOPE.userId,
      });
      addOther("user-owner-2", "owner");
      const owner = yield* Effect.flip(
        stack.deploy(
          Member("Ops", {
            userId: "user-owner-2",
            role: "member",
            permissions: { canCreateProjects: true },
          }).pipe(adopt(true)),
        ),
      );
      expect(owner).toMatchObject({ _tag: "Dokploy.MemberIsOwner", userId: "user-owner-2" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("Member props", () => {
  const refusal = (change: Partial<MemberProps>) =>
    Effect.flip(checkProps(props(change))).pipe(Effect.runSync);

  it("refuses a weak password, a custom role, an upper-case email and admin permissions", () => {
    expect(refusal({ initialPassword: Redacted.make("alllowercase1!") })).toMatchObject({
      _tag: "Dokploy.MemberInvalidProps",
      field: "initialPassword",
    });
    expect(refusal({ role: "owner" as never })).toMatchObject({ field: "role" });
    expect(refusal({ email: "Alchemy-Test@example.com" })).toMatchObject({ field: "email" });
    expect(refusal({ role: "admin", permissions: { canCreateProjects: true } })).toMatchObject({
      _tag: "Dokploy.MemberPermissionsNotAllowed",
      reason: "admin",
    });
    expect(refusal({ permissions: { accessedServers: ["server-1"] } })).toMatchObject({
      _tag: "Dokploy.MemberPermissionsNotAllowed",
      reason: "licensed",
      field: "accessedServers",
    });
    expect(refusal({ permissions: { canFly: true } as never })).toMatchObject({
      field: "permissions.canFly",
    });
  });

  it.effect("dies at declaration on a plain-string password, naming no value", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Member("Ops", props({ initialPassword: CANARY as never })) as Effect.Effect<unknown>,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const error: any = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      expect(error).toMatchObject({
        _tag: "Dokploy.MemberInvalidProps",
        field: "initialPassword",
      });
      expect(error.message).not.toContain(CANARY);
    }),
  );
});

describe("Member hooks called directly", () => {
  const output: MemberAttributes = {
    userId: "user-x",
    memberId: "member-user-x",
    email: "alchemy-test-user-x@example.com",
    role: "member",
    permissions: checkPermissionsOff(),
    origin: "created",
    target: stamp,
  };
  const row = (status: string, change: object = {}) => ({
    status,
    fqn: "Res",
    logicalId: "Res",
    instanceId: "instance",
    namespace: undefined,
    resourceType: "Dokploy.Member",
    props: props({ email: output.email }),
    attr: output,
    providerVersion: 0,
    bindings: [],
    downstream: [],
    ...change,
  });
  const run = <A, E>(
    call: (provider: ProviderService<Member>) => Effect.Effect<A, E, any>,
    rows: Record<string, unknown> = {},
    resources: Record<string, unknown> = {},
  ) =>
    Effect.flatMap(providerOf<Member>("Dokploy.Member"), call).pipe(
      inPlan,
      Effect.provide(layer()),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      Effect.provideService(Stack, { name: "test-stack", resources } as never),
      Effect.provideService(Stage, "test"),
    ) as Effect.Effect<A, E>;
  const reconcile =
    (news: MemberProps, current: object | undefined) => (provider: ProviderService<Member>) =>
      provider.reconcile({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        news,
        olds: undefined,
        output: current as never,
        session: noteTaker().session,
        bindings: [],
      });

  it.effect("refuses another email in place when a destroy that did not finish resumes", () =>
    Effect.gen(function* () {
      fake.reset();
      addOther("user-x");
      const error = yield* Effect.flip(
        run(reconcile(props({ email: EMAIL, role: "admin" }), output), {
          Res: row("deleting"),
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.MemberReplacementRefused", field: "email" });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("writes nothing to a member the engine did not admit with adopt(true)", () =>
    Effect.gen(function* () {
      fake.reset();
      addOther("user-x");
      const error = yield* Effect.flip(
        run(reconcile({ userId: "user-x", role: "admin" }, undefined), {
          Res: row("creating", { attr: undefined }),
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.MemberNotAdmitted", userId: "user-x" });
      expect(fake.members.get("member-user-x")?.role).toBe("member");
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("makes no account where state cannot record the attempt, as in drift repair", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(run(reconcile(props(), undefined), {}));
      expect(error).toMatchObject({ _tag: "Dokploy.MemberRepairNeedsDeploy", fqn: "Res" });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("refuses renamedFrom and another resource type's state row", () =>
    Effect.gen(function* () {
      fake.reset();
      const renamed = yield* Effect.flip(
        run(reconcile(props(), output), {}, { Res: { FormerFqns: ["Old"] } }),
      );
      expect(renamed).toMatchObject({
        _tag: "Dokploy.MemberRenameUnsupported",
        formerFqns: ["Old"],
      });
      const other = yield* Effect.flip(
        run(reconcile(props(), output), {
          Res: row("created", { resourceType: "Dokploy.Notification" }),
        }),
      );
      expect(other).toMatchObject({
        _tag: "Dokploy.MemberTypeChanged",
        recordedType: "Dokploy.Notification",
      });
      expect(writes()).toEqual([]);
    }),
  );
});

function checkPermissionsOff() {
  return {
    accessedProjects: [],
    accessedEnvironments: [],
    accessedServices: [],
    accessedGitProviders: [],
    accessedServers: [],
    canCreateProjects: false,
    canCreateServices: false,
    canDeleteProjects: false,
    canDeleteServices: false,
    canAccessToDocker: false,
    canAccessToTraefikFiles: false,
    canAccessToAPI: false,
    canAccessToSSHKeys: false,
    canAccessToGitProviders: false,
    canDeleteEnvironments: false,
    canCreateEnvironments: false,
  };
}
