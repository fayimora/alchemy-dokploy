import { randomBytes } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted } from "effect";
import * as NotificationApi from "../../src/api/notification.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import { Target } from "../../src/internal/Target.ts";
import {
  OrganizationInvitation,
  OrganizationInvitationProvider,
  type OrganizationInvitationProps,
} from "../../src/OrganizationInvitation.ts";
import { Providers } from "../../src/Providers.ts";
import { failureTag, liveTest, TEST_PREFIX } from "./helpers.ts";
import { inSecondOrganization } from "./secondOrganizationLayer.ts";

// Every invitation here is in a second `alchemy-test-` organization, to
// made-up `example.com` addresses. Delivery goes through an email channel
// whose SMTP server refuses connections, so nothing is sent.

const { test } = liveTest({
  providers: inSecondOrganization((clients) =>
    Layer.effect(Providers, Provider.collection([OrganizationInvitation])).pipe(
      Layer.provide(OrganizationInvitationProvider()),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(clients),
    ),
  ).providers as never,
});

const suffix = () => randomBytes(4).toString("hex");
const SMTP = "127.0.0.1";

const declare = (props: OrganizationInvitationProps) => OrganizationInvitation("Invite", props);

const pendingOf = (digest: string) =>
  Effect.map(OrganizationApi.allInvitations(), (rows) => rows.find((row) => row.digest === digest));

/** The user a link's token names, as the page behind the link reads it. */
const byToken = (invitationId: Redacted.Redacted<string>) =>
  failureTag(Dokploy.user.getUserByToken({ token: Redacted.value(invitationId) }));

/** An email channel whose SMTP server refuses connections, removed when the scope closes. */
const unreachableMail = Effect.acquireRelease(
  Effect.gen(function* () {
    const name = `${TEST_PREFIX}mail-${suffix()}`;
    yield* NotificationApi.create({
      name,
      events: Object.fromEntries(
        NotificationApi.EVENTS.map((event) => [event, false]),
      ) as NotificationApi.Events,
      channel: {
        type: "email",
        smtpServer: SMTP,
        smtpPort: 1,
        username: `${TEST_PREFIX}smtp`,
        password: Redacted.make(`${TEST_PREFIX}smtp-password`),
        fromAddress: `${TEST_PREFIX}from@example.com`,
        toAddresses: [`${TEST_PREFIX}to@example.com`],
      },
    });
    const row = (yield* NotificationApi.all()).find((item) => item.name === name);
    if (row === undefined) return yield* Effect.die("The email channel was not made.");
    return row.notificationId;
  }),
  (notificationId) => NotificationApi.remove(notificationId).pipe(Effect.orDie),
);

test.provider(
  "invites with a working link, replaces it on a role change, and removes it on destroy",
  (stack) =>
    Effect.gen(function* () {
      const email = `${TEST_PREFIX}invitee-${suffix()}@example.com`;
      const first = yield* stack.deploy(declare({ email, role: "member" }));
      expect(first).toMatchObject({ email, role: "member", status: "pending" });
      expect(yield* pendingOf(first.digest)).toMatchObject({ status: "pending", email });
      expect(yield* byToken(first.invitationId)).toBe("success");

      const admin = yield* stack.deploy(declare({ email, role: "admin" }));
      expect(admin.digest).not.toBe(first.digest);
      expect(yield* pendingOf(first.digest)).toBeUndefined();
      expect(yield* pendingOf(admin.digest)).toMatchObject({ status: "pending", role: "admin" });

      yield* stack.destroy();
      expect(yield* pendingOf(admin.digest)).toBeUndefined();
      expect(yield* byToken(admin.invitationId)).not.toBe("success");
    }),
);

test.provider(
  "reads one removed outside the stack as revoked, and invites again for a raised reissue",
  (stack) =>
    Effect.gen(function* () {
      const email = `${TEST_PREFIX}revoked-${suffix()}@example.com`;
      const first = yield* stack.deploy(declare({ email, role: "member" }));
      yield* OrganizationApi.removeInvitation(first.invitationId);
      const revoked = yield* stack.deploy(declare({ email, role: "member" }));
      expect(revoked).toMatchObject({ digest: first.digest, status: "revoked" });
      const invitations = yield* OrganizationApi.allInvitations();
      expect(invitations.filter((row) => row.email === email)).toEqual([]);

      const again = yield* stack.deploy(declare({ email, role: "member", reissue: 1 }));
      expect(again).toMatchObject({ status: "pending", reissue: 1 });
      expect(yield* pendingOf(again.digest)).toMatchObject({ status: "pending" });
      yield* stack.destroy();
      expect(yield* pendingOf(again.digest)).toBeUndefined();
    }),
);

test.provider(
  "fails a delivery the mail server refuses without its message, and keeps the invitation",
  (stack) =>
    Effect.scoped(
      Effect.gen(function* () {
        const mail = yield* unreachableMail;
        const email = `${TEST_PREFIX}undelivered-${suffix()}@example.com`;
        const error = yield* Effect.flip(
          stack.deploy(declare({ email, role: "member", sendWith: mail })),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.InvitationNotDelivered", reason: "failed" });
        const text = `${error.message} ${JSON.stringify(error)}`;
        expect(text).not.toContain(SMTP);
        expect(text).not.toMatch(/ECONNREFUSED/i);
        const pending = (yield* OrganizationApi.allInvitations()).filter(
          (row) => row.email === email,
        );
        expect(pending).toMatchObject([{ status: "pending" }]);
        expect(text).not.toContain(Redacted.value(pending[0]!.invitationId));
        yield* stack.destroy();
        const left = (yield* OrganizationApi.allInvitations()).filter(
          (row) => row.email === email && row.status === "pending",
        );
        expect(left).toEqual([]);
      }),
    ),
);
