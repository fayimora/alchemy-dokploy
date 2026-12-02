import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import { invitationDigest } from "../src/api/organization.ts";
import { Target } from "../src/internal/Target.ts";
import {
  checkProps,
  OrganizationInvitation,
  OrganizationInvitationProvider,
  type OrganizationInvitationAttributes,
  type OrganizationInvitationProps,
} from "../src/OrganizationInvitation.ts";
import { Providers } from "../src/Providers.ts";
import { failure, fakeOrg, INVITATION_CANARY, lost, SCOPE, type Intercept } from "./fakeOrg.ts";
import { EMPTY } from "./fakeReferences.ts";
import { inPlan, noteTaker, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";

// The OrganizationInvitation provider driven by the Alchemy engine, against
// a fake Dokploy that keeps invitations, members and the channels that can
// deliver an invitation in memory. Every invitation id carries
// INVITATION_CANARY, so a test can search for the token.

const fake = fakeOrg({
  "notification.all": () =>
    ok(
      [...fake.channels].map(([notificationId, kind]) => ({
        notificationId,
        name: `alchemy-test-${notificationId}`,
        notificationType: kind === "email" ? "email" : "ntfy",
      })),
    ),
});

const layer = () =>
  Layer.effect(Providers, Provider.collection([OrganizationInvitation])).pipe(
    Layer.provide(OrganizationInvitationProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(fake.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const EMAIL = "alchemy-test-invitee@example.com";

const props = (change: Partial<OrganizationInvitationProps> = {}): OrganizationInvitationProps => ({
  email: EMAIL,
  role: "member",
  ...change,
});

const declare = (change: Partial<OrganizationInvitationProps> = {}) =>
  OrganizationInvitation("Invite", props(change));

/** The writes the fake received, in order. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) =>
      [
        "organization.inviteMember",
        "organization.removeInvitation",
        "user.sendInvitation",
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

/** The one invitation the fake holds. */
const only = () => {
  const rows = [...fake.invitations.values()];
  expect(rows).toHaveLength(1);
  return rows[0]!;
};

/** The state row of `Invite`, as JSON a state store would write, Redacted values hidden. */
const recordedJson = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return JSON.stringify(
      yield* state.get({ stack: stack.name, stage: stack.stage, fqn: "Invite" }),
    );
  });

describe("OrganizationInvitation", () => {
  test.provider(
    "invites, keeps the token Redacted, and removes the invitation on destroy",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const invite = yield* stack.deploy(declare());
        expect(writes()).toEqual(["organization.inviteMember"]);
        const id = Redacted.value(invite.invitationId);
        expect(id).toContain(INVITATION_CANARY);
        expect(invite).toMatchObject({
          digest: invitationDigest(invite.invitationId),
          email: EMAIL,
          role: "member",
          status: "pending",
          reissue: 0,
          target: stamp,
        });
        expect(Redacted.value(invite.link)).toBe(`https://dokploy.test/invitation?token=${id}`);
        expect(JSON.stringify(invite)).not.toContain(INVITATION_CANARY);
        expect(yield* recordedJson(stack)).not.toContain(INVITATION_CANARY);

        yield* stack.destroy();
        expect(writes()).toEqual(["organization.inviteMember", "organization.removeInvitation"]);
        expect(fake.invitations.size).toBe(0);
      }),
  );

  test.provider(
    "delivers once, and again for a raised deliveryRevision or another channel",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        fake.channels.set("mail-2", "email");
        const first = yield* stack.deploy(declare({ sendWith: "mail-1" }));
        expect(writes()).toEqual(["organization.inviteMember", "user.sendInvitation"]);
        expect(first.delivered).toEqual({
          digest: first.digest,
          notificationId: "mail-1",
          revision: 0,
        });
        expect(Redacted.value(first.link)).toContain(INVITATION_CANARY);
        yield* stack.deploy(declare({ sendWith: "mail-1" }));
        expect(writes()).toHaveLength(2);
        yield* stack.deploy(declare({ sendWith: "mail-1", deliveryRevision: 1 }));
        const moved = yield* stack.deploy(declare({ sendWith: "mail-2", deliveryRevision: 1 }));
        expect(writes()).toEqual([
          "organization.inviteMember",
          "user.sendInvitation",
          "user.sendInvitation",
          "user.sendInvitation",
        ]);
        expect(fake.bodies("user.sendInvitation").map((body) => body.notificationId)).toEqual([
          "mail-1",
          "mail-1",
          "mail-2",
        ]);
        expect(moved.digest).toBe(first.digest);
      }),
  );

  test.provider("refuses a channel that cannot deliver before inviting", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.channels.set("ntfy-1", "other");
      const other = yield* Effect.flip(stack.deploy(declare({ sendWith: "ntfy-1" })));
      expect(other).toMatchObject({
        _tag: "Dokploy.InvitationChannelNotEmail",
        notificationId: "ntfy-1",
      });
      const missing = yield* Effect.flip(stack.deploy(declare({ sendWith: "nothing" })));
      expect(missing).toMatchObject({ _tag: "Dokploy.InvitationChannelNotFound" });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider(
    "keeps the mail server's message out of a failed delivery, and sends again",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        const smtp = "alchemy-test-smtp-canary-30c1";
        once("user.sendInvitation", () =>
          failure("user.sendInvitation", 500, `Failed to send email notification ${smtp}`),
        );
        const error = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1" })));
        expect(error).toMatchObject({ _tag: "Dokploy.InvitationNotDelivered", reason: "failed" });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(smtp);
        expect(error.message).not.toContain(INVITATION_CANARY);
        expect(only().status).toBe("pending");
        yield* stack.deploy(declare({ sendWith: "mail-1" }));
        expect(writes()).toEqual([
          "organization.inviteMember",
          "user.sendInvitation",
          "user.sendInvitation",
        ]);
      }),
  );

  test.provider(
    "never invites again after an invitation was accepted, rejected or canceled",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        yield* stack.deploy(declare());
        only().status = "accepted";
        const accepted = yield* stack.deploy(declare({ sendWith: "mail-1" }));
        expect(accepted.status).toBe("accepted");
        only().status = "canceled";
        const canceled = yield* stack.deploy(declare());
        expect(canceled.status).toBe("canceled");
        const refused = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1" })));
        expect(refused).toMatchObject({
          _tag: "Dokploy.InvitationNotDelivered",
          reason: "canceled",
        });
        expect(writes()).toEqual(["organization.inviteMember"]);
      }),
  );

  test.provider(
    "reads one removed in the dashboard as revoked, and reissues only on request",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare());
        fake.invitations.clear();
        const revoked = yield* stack.deploy(declare());
        expect(revoked.status).toBe("revoked");
        expect(writes()).toEqual(["organization.inviteMember"]);
        const reissued = yield* stack.deploy(declare({ reissue: 1 }));
        expect(reissued).toMatchObject({ status: "pending", reissue: 1 });
        expect(reissued.digest).not.toBe(first.digest);
        expect(writes()).toEqual(["organization.inviteMember", "organization.inviteMember"]);
      }),
  );

  test.provider("refuses a lowered reissue or deliveryRevision, also one left out", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.channels.set("mail-1", "email");
      yield* stack.deploy(declare({ sendWith: "mail-1", deliveryRevision: 1, reissue: 1 }));
      const resend = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1", reissue: 1 })));
      expect(resend).toMatchObject({
        _tag: "Dokploy.InvitationRevisionLowered",
        field: "deliveryRevision",
        recorded: 1,
        declared: 0,
      });
      fake.invitations.clear();
      const reissue = yield* Effect.flip(
        stack.deploy(declare({ sendWith: "mail-1", deliveryRevision: 1 })),
      );
      expect(reissue).toMatchObject({
        _tag: "Dokploy.InvitationRevisionLowered",
        field: "reissue",
      });
      expect(writes()).toEqual(["organization.inviteMember", "user.sendInvitation"]);
    }),
  );

  test.provider(
    "refuses a lowered deliveryRevision after a delivery, with both left out",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        const first = yield* stack.deploy(declare({ sendWith: "mail-1", deliveryRevision: 1 }));
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.InvitationRevisionLowered",
          field: "deliveryRevision",
          recorded: 1,
          declared: 0,
        });
        expect(only().id).toBe(Redacted.value(first.invitationId));
        expect(writes()).toEqual(["organization.inviteMember", "user.sendInvitation"]);
      }),
  );

  test.provider("refuses a deliveryRevision lowered below one declared with no delivery", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.channels.set("mail-1", "email");
      yield* stack.deploy(declare());
      const raised = yield* stack.deploy(declare({ deliveryRevision: 2 }));
      expect(raised).toMatchObject({ deliveryRevision: 2 });
      expect(raised.delivered).toBeUndefined();
      const error = yield* Effect.flip(
        stack.deploy(declare({ sendWith: "mail-1", deliveryRevision: 1 })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InvitationRevisionLowered",
        field: "deliveryRevision",
        recorded: 2,
        declared: 1,
      });
      expect(writes()).toEqual(["organization.inviteMember"]);
    }),
  );

  test.provider(
    "refuses a role change that lowers reissue at plan, and keeps the old invitation",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const first = yield* stack.deploy(declare({ reissue: 1 }));
        const error = yield* Effect.flip(stack.deploy(declare({ role: "admin" })));
        expect(error).toMatchObject({
          _tag: "Dokploy.InvitationRevisionLowered",
          field: "reissue",
          recorded: 1,
          declared: 0,
        });
        // Refused before the engine recorded a replacement.
        const restored = yield* stack.deploy(declare({ reissue: 1 }));
        expect(restored.digest).toBe(first.digest);
        expect(only().id).toBe(Redacted.value(first.invitationId));
        expect(writes()).toEqual(["organization.inviteMember"]);
      }),
  );

  test.provider(
    "does not renew or deliver an expired invitation until reissue is raised",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        const first = yield* stack.deploy(declare());
        only().expiresAt = "2026-01-01T00:00:00.000Z";
        const expired = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1" })));
        expect(expired).toMatchObject({
          _tag: "Dokploy.InvitationNotDelivered",
          reason: "expired",
        });
        expect(writes()).toEqual(["organization.inviteMember"]);
        const renewed = yield* stack.deploy(declare({ sendWith: "mail-1", reissue: 1 }));
        expect(writes()).toEqual([
          "organization.inviteMember",
          "organization.removeInvitation",
          "organization.inviteMember",
          "user.sendInvitation",
        ]);
        expect(renewed.digest).not.toBe(first.digest);
        expect(only().id).toBe(Redacted.value(renewed.invitationId));
      }),
  );

  test.provider(
    "never claims, delivers or removes an invitation by email after a lost answer",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("mail-1", "email");
        once("organization.inviteMember", appliedThenLost);
        const first = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1" })));
        expect(first).toMatchObject({ _tag: "Dokploy.InvitationCreateUnconfirmed", email: EMAIL });
        const again = yield* Effect.flip(stack.deploy(declare({ sendWith: "mail-1" })));
        expect(again).toMatchObject({ _tag: "Dokploy.InvitationCreateUnconfirmed" });
        const destroy: any = yield* Effect.flip(stack.destroy());
        expect(JSON.stringify(destroy.failures?.[0] ?? destroy)).toContain(
          "InvitationCreateUnconfirmed",
        );
        expect(writes()).toEqual(["organization.inviteMember"]);
        expect(fake.invitations.size).toBe(1);
        // Removed by hand, the destroy finishes.
        fake.invitations.clear();
        yield* stack.destroy();
      }),
  );

  test.provider("invites again after a lost invite only for a raised reissue", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.inviteMember", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      // Revoked before the retry: absence does not say nothing was made.
      fake.invitations.clear();
      const again = yield* Effect.flip(stack.deploy(declare()));
      expect(again).toMatchObject({ _tag: "Dokploy.InvitationCreateUnconfirmed", email: EMAIL });
      expect(writes()).toEqual(["organization.inviteMember"]);
      const invite = yield* stack.deploy(declare({ reissue: 1 }));
      expect(invite).toMatchObject({ status: "pending", reissue: 1 });
      expect(writes()).toEqual(["organization.inviteMember", "organization.inviteMember"]);
    }),
  );

  test.provider("invites again after Dokploy refused the invite", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.inviteMember", () =>
        failure("organization.inviteMember", 400, "alchemy-test refusal"),
      );
      yield* Effect.flip(stack.deploy(declare()));
      const invite = yield* stack.deploy(declare());
      expect(invite.status).toBe("pending");
      expect(writes()).toEqual(["organization.inviteMember", "organization.inviteMember"]);
    }),
  );

  test.provider("destroys an invite Dokploy refused without looking for one by email", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.inviteMember", () =>
        failure("organization.inviteMember", 400, "alchemy-test refusal"),
      );
      yield* Effect.flip(stack.deploy(declare()));
      // Someone else's invitation for the email, made outside the stack.
      fake.invitations.set("seeded", {
        id: "seeded",
        organizationId: SCOPE.organizationId,
        email: EMAIL,
        role: "member",
        status: "pending",
        expiresAt: "2026-12-04T00:00:00.000Z",
        inviterId: SCOPE.userId,
      });
      yield* stack.destroy();
      expect([...fake.invitations.keys()]).toEqual(["seeded"]);
      expect(writes()).toEqual(["organization.inviteMember"]);
    }),
  );

  test.provider("refuses a member's email and one already invited outside the stack", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const member = yield* Effect.flip(stack.deploy(declare({ email: SCOPE.email })));
      expect(member).toMatchObject({ _tag: "Dokploy.AlreadyMember" });
      fake.invitations.set("seeded", {
        id: "seeded",
        organizationId: SCOPE.organizationId,
        email: EMAIL,
        role: "member",
        status: "pending",
        expiresAt: "2026-12-04T00:00:00.000Z",
        inviterId: SCOPE.userId,
      });
      const pending = yield* Effect.flip(stack.deploy(declare()));
      expect(pending).toMatchObject({ _tag: "Dokploy.InvitationAlreadyPending", email: EMAIL });
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("replaces the invitation on a role change, removing the old one first", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const first = yield* stack.deploy(declare());
      const admin = yield* stack.deploy(declare({ role: "admin" }));
      expect(writes()).toEqual([
        "organization.inviteMember",
        "organization.removeInvitation",
        "organization.inviteMember",
      ]);
      expect(admin.digest).not.toBe(first.digest);
      expect(only()).toMatchObject({ role: "admin" });
    }),
  );

  test.provider(
    "keeps the old invitation when its replacement names a channel that cannot deliver",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.channels.set("ntfy-1", "other");
        const first = yield* stack.deploy(declare());
        const error = yield* Effect.flip(
          stack.deploy(declare({ role: "admin", sendWith: "ntfy-1" })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.InvitationChannelNotEmail" });
        expect(invitationDigest(Redacted.make(only().id))).toBe(first.digest);
        // The original declaration again leaves the old invitation alone.
        const restored = yield* stack.deploy(declare());
        expect(restored.digest).toBe(first.digest);
        expect(invitationDigest(Redacted.make(only().id))).toBe(first.digest);
        expect(writes()).toEqual(["organization.inviteMember"]);
      }),
  );

  test.provider("fails a destroy whose removal leaves the invitation there", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("organization.removeInvitation", () => EMPTY);
      const error: any = yield* Effect.flip(stack.destroy());
      expect(JSON.stringify(error.failures?.[0] ?? error)).toContain("InvitationDeleteUnconfirmed");
      expect(fake.invitations.size).toBe(1);
    }),
  );

  test.provider("refuses a member's API key before any write", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.members.get(SCOPE.id)!.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.InvitationUnsupported", reason: "role" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("OrganizationInvitation props", () => {
  it("refuses an upper-case email, the owner role and a negative revision", () => {
    const refusal = (change: Partial<OrganizationInvitationProps>) =>
      Effect.runSync(Effect.flip(checkProps(props(change))));
    expect(refusal({ email: "Alchemy-Test@example.com" })).toMatchObject({ field: "email" });
    expect(refusal({ role: "owner" as never })).toMatchObject({ field: "role" });
    expect(refusal({ reissue: -1 })).toMatchObject({ field: "reissue" });
  });
});

describe("OrganizationInvitation hooks called directly", () => {
  const output: OrganizationInvitationAttributes = {
    invitationId: Redacted.make(`${INVITATION_CANARY}-9`),
    digest: invitationDigest(Redacted.make(`${INVITATION_CANARY}-9`)),
    email: EMAIL,
    role: "member",
    status: "pending",
    expiresAt: "2026-12-04T00:00:00.000Z",
    reissue: 0,
    deliveryRevision: 0,
    link: Redacted.make("https://dokploy.test/invitation?token=x"),
    target: stamp,
  };
  const row = (status: string, change: object = {}) => ({
    status,
    fqn: "Res",
    logicalId: "Res",
    instanceId: "instance",
    namespace: undefined,
    resourceType: "Dokploy.OrganizationInvitation",
    props: props(),
    attr: output,
    providerVersion: 0,
    bindings: [],
    downstream: [],
    ...change,
  });
  const run = <A, E>(
    call: (provider: ProviderService<OrganizationInvitation>) => Effect.Effect<A, E, any>,
    rows: Record<string, unknown> = {},
    resources: Record<string, unknown> = {},
  ) =>
    Effect.flatMap(providerOf<OrganizationInvitation>("Dokploy.OrganizationInvitation"), call).pipe(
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
    (news: OrganizationInvitationProps, current: object | undefined) =>
    (provider: ProviderService<OrganizationInvitation>) =>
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

  it.effect("refuses another role in place when a destroy that did not finish resumes", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        run(reconcile(props({ role: "admin" }), output), { Res: row("deleting") }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.InvitationReplacementRefused", field: "role" });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect.each(["email", "role"] as const)(
    "refuses to plan a replacement for an %s not known yet",
    (field) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(
          run((provider) =>
            provider.diff!({
              id: "Res",
              fqn: "Res",
              instanceId: "instance",
              olds: props(),
              // Resolves to the recorded value, as an upstream update can.
              news: { ...props(), [field]: Effect.succeed(props()[field]) as never },
              oldBindings: [],
              newBindings: [],
              output,
            }),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.InvitationIdentityUnresolved",
          email: EMAIL,
          field,
        });
        expect(writes()).toEqual([]);
      }),
  );

  it.effect("refuses to resume a replacement whose declaration is the old invitation again", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        run((provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: props(),
            output: undefined,
            previous: output,
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.InvitationReplacementWithdrawn", email: EMAIL });
      const raised = yield* run((provider) =>
        provider.read!({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          olds: props({ reissue: 1 }),
          output: undefined,
          previous: output,
        }),
      );
      expect(raised).toBeUndefined();
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("refuses a lowered reissue when a replacement is admitted", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        run((provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: props({ role: "admin" }),
            output: undefined,
            previous: { ...output, reissue: 1 },
          }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.InvitationRevisionLowered",
        field: "reissue",
        recorded: 1,
        declared: 0,
      });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("invites nothing where state cannot record the attempt, as in drift repair", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(run(reconcile(props(), undefined), {}));
      expect(error).toMatchObject({ _tag: "Dokploy.InvitationRepairNeedsDeploy", fqn: "Res" });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("refuses renamedFrom and another resource type's state row", () =>
    Effect.gen(function* () {
      fake.reset();
      const renamed = yield* Effect.flip(
        run(reconcile(props(), output), {}, { Res: { FormerFqns: ["Old"] } }),
      );
      expect(renamed).toMatchObject({ _tag: "Dokploy.InvitationRenameUnsupported" });
      const other = yield* Effect.flip(
        run(reconcile(props(), output), {
          Res: row("created", { resourceType: "Dokploy.Member" }),
        }),
      );
      expect(other).toMatchObject({
        _tag: "Dokploy.InvitationTypeChanged",
        recordedType: "Dokploy.Member",
      });
      expect(writes()).toEqual([]);
    }),
  );
});
