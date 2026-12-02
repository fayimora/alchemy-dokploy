import { randomBytes } from "node:crypto";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import * as UserApi from "../../src/api/user.ts";
import { Target } from "../../src/internal/Target.ts";
import { Member, MemberProvider } from "../../src/Member.ts";
import { apiClients, Providers } from "../../src/Providers.ts";
import { liveTest, stateKey, TEST_PREFIX } from "./helpers.ts";
import { inSecondOrganization } from "./secondOrganizationLayer.ts";

// Every member here is in a second `alchemy-test-` organization; the
// accounts are removed after the last test, by the user ids their creates
// answered, since a Member destroy keeps them.

const second = inSecondOrganization((clients) =>
  Layer.effect(Providers, Provider.collection([Member])).pipe(
    Layer.provide(MemberProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(clients),
  ),
);

const { test } = liveTest({ providers: second.providers as never });

const suffix = () => randomBytes(4).toString("hex");
const email = (name: string) => `${TEST_PREFIX}${name}-${suffix()}@example.com`;
const password = () => Redacted.make(`Alchemy-test-${suffix()}!9`);

const rowOf = (userId: string) =>
  Effect.map(UserApi.all(), (rows) => rows.find((row) => row.userId === userId));

/**
 * Deploy, then pass the fixture the user id state holds for `fqn`, which
 * the provider records as soon as the create answers, also when a later
 * write fails.
 */
const deployRecording = <A, E, R>(
  stack: ScratchStack,
  fqn: string,
  deploy: Effect.Effect<A, E, R>,
) =>
  deploy.pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        const state = yield* yield* State.State;
        const row = (yield* state.get(stateKey(stack, fqn))) as
          | { readonly attr?: { readonly userId?: unknown } }
          | undefined;
        const userId = row?.attr?.userId;
        if (typeof userId === "string") second.madeAccount(userId);
      }).pipe(Effect.orDie),
    ),
  );

test.provider(
  "makes an account with a permission, changes it to admin, and keeps it on destroy",
  (stack) =>
    Effect.gen(function* () {
      const address = email("member");
      const secret = password();
      const declare = (role: "member" | "admin") =>
        Member("Ops", {
          email: address,
          initialPassword: secret,
          role,
          ...(role === "member" ? { permissions: { canCreateProjects: true } } : {}),
        });
      const first = yield* deployRecording(stack, "Ops", stack.deploy(declare("member")));
      expect(first).toMatchObject({ email: address, role: "member", origin: "created" });
      expect(JSON.stringify(first)).not.toContain(Redacted.value(secret));
      const made = yield* rowOf(first.userId);
      expect(made).toMatchObject({
        memberId: first.memberId,
        email: address,
        role: "member",
        permissions: { canCreateProjects: true, canDeleteProjects: false, canAccessToAPI: false },
      });

      const admin = yield* stack.deploy(declare("admin"));
      expect(admin).toMatchObject({ userId: first.userId, memberId: first.memberId });
      expect((yield* rowOf(first.userId))?.role).toBe("admin");

      yield* stack.destroy();
      expect((yield* rowOf(first.userId))?.role).toBe("admin");
      const suiteRows = yield* UserApi.all().pipe(Effect.provide(apiClients()));
      expect(suiteRows.map((row) => row.email)).not.toContain(address);
    }),
);

test.provider("adopts an existing member by user id only with adopt(true)", (stack) =>
  Effect.gen(function* () {
    const address = email("adopted");
    const userId = yield* UserApi.createUserWithCredentials({
      email: address,
      password: password(),
      role: "member",
    });
    second.madeAccount(userId);
    const existing = (yield* UserApi.all()).find((row) => row.userId === userId)!;
    const declared = Member("Adopted", { userId: existing.userId, role: "admin" });

    const refused = yield* Effect.flip(stack.deploy(declared));
    expect(String(refused)).toContain("adopt");
    expect((yield* rowOf(existing.userId))?.role).toBe("member");

    const adopted = yield* stack.deploy(declared.pipe(adopt(true)));
    expect(adopted).toMatchObject({
      userId: existing.userId,
      memberId: existing.memberId,
      email: address,
      role: "admin",
      origin: "adopted",
    });
    expect((yield* rowOf(existing.userId))?.role).toBe("admin");
    yield* stack.destroy();
    expect((yield* rowOf(existing.userId))?.role).toBe("admin");
  }),
);
