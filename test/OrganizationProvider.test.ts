import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, Config, ConfigProvider, Effect, Exit, Layer, Logger, References } from "effect";
import { Target } from "../src/internal/Target.ts";
import {
  HIDDEN_LOGO,
  Organization,
  OrganizationProvider,
  type OrganizationAttributes,
  type OrganizationProps,
} from "../src/Organization.ts";
import { Providers } from "../src/Providers.ts";
import { failure, fakeOrg, lost, SCOPE, type Intercept } from "./fakeOrg.ts";
import { diffArgs, inPlan, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { recordingLogger } from "./telemetry.ts";

// The Organization provider driven by the Alchemy engine, against a fake
// Dokploy that keeps organizations and their members in memory. The fake's
// key acts in `org-1` as its owner.

const fake = fakeOrg();

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([Organization])).pipe(
    Layer.provide(OrganizationProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

const props = (change: Partial<OrganizationProps> = {}): OrganizationProps => ({
  name: "alchemy-test-staging",
  ...change,
});

const declare = (change: Partial<OrganizationProps> = {}) => Organization("Org", props(change));

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `fqn`. */
const recorded = (stack: ScratchStack, fqn = "Org") =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn,
    })) as unknown as Row | undefined;
  });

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

/** The procedures of every request that writes an organization. */
const writes = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => /^organization\.(create|update|delete)$/.test(procedure));

/** Requests that name an organization, reads included. */
const organizationCalls = () =>
  fake.sent
    .map((call) => call.procedure)
    .filter((procedure) => procedure.startsWith("organization."));

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;
const attemptOf = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** The organization the fake made first. */
const ORG = "organization-1";

/** Remove the members of an organization, as if they left it. */
const leaveOrganization = (organizationId: string) => {
  for (const [id, member] of fake.members) {
    if (member.organizationId === organizationId) fake.members.delete(id);
  }
};

/** Remove an organization and its members, as Dokploy's delete cascades. */
const deleteOrganization = (organizationId: string) => {
  fake.organizations.delete(organizationId);
  leaveOrganization(organizationId);
};

describe("Organization lifecycle", () => {
  test.provider("creates it with a token name, then writes the declared fields", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const org = yield* stack.deploy(
        declare({ logo: "https://alchemy-test.invalid/logo.png", defaultRole: "admin" }),
      );
      expect(writes()).toEqual(["organization.create", "organization.update"]);
      const [create] = fake.bodies("organization.create");
      expect(create.name).toMatch(TOKEN);
      expect(create.logo).toBe("https://alchemy-test.invalid/logo.png");
      expect(fake.bodies("organization.update")).toEqual([
        {
          organizationId: ORG,
          name: "alchemy-test-staging",
          logo: "https://alchemy-test.invalid/logo.png",
          defaultRole: "admin",
        },
      ]);
      expect(org).toEqual({
        organizationId: ORG,
        slug: `slug-${ORG}`,
        name: "alchemy-test-staging",
        logo: "https://alchemy-test.invalid/logo.png",
        defaultRole: "admin",
        ownerId: SCOPE.userId,
        target: stamp,
        createdBy: "answered",
      } satisfies OrganizationAttributes);
      // The scope organization is untouched.
      expect(fake.organizations.get(SCOPE.organizationId)!.name).toBe("alchemy-test-scope");
    }),
  );

  test.provider("sends no logo or default role left out, and resets a null one", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare({ defaultRole: "admin" }));
      fake.organizations.get(ORG)!.logo = "https://alchemy-test.invalid/theirs.png";
      yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(fake.bodies("organization.create")[0]).not.toHaveProperty("logo");
      expect(fake.bodies("organization.update")[1]).toEqual({
        organizationId: ORG,
        name: "alchemy-test-renamed",
      });
      expect(fake.organizations.get(ORG)).toMatchObject({
        logo: "https://alchemy-test.invalid/theirs.png",
        defaultRole: "admin",
      });
      yield* stack.deploy(declare({ name: "alchemy-test-renamed", defaultRole: null, logo: "" }));
      expect(fake.bodies("organization.update")[2]).toEqual({
        organizationId: ORG,
        name: "alchemy-test-renamed",
        logo: "",
        defaultRole: null,
      });
      expect(fake.organizations.get(ORG)).toMatchObject({ logo: "", defaultRole: null });
    }),
  );

  test.provider("writes nothing for unchanged props, and writes back a dashboard rename", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(2);
      fake.organizations.get(ORG)!.name = "theirs";
      yield* stack.deploy(declare());
      expect(writes()).toHaveLength(3);
      expect(fake.organizations.get(ORG)!.name).toBe("alchemy-test-staging");
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("organization.update", () => ok(fake.organizations.get(ORG)));
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationWriteNotApplied",
        organizationId: ORG,
        fields: ["name"],
      });
    }),
  );

  test.provider("destroy forgets the organization and sends no delete", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.destroy();
      expect(organizationCalls()).not.toContain("organization.delete");
      expect(fake.organizations.get(ORG)!.name).toBe("alchemy-test-staging");
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  for (const [title, lose] of [
    ["deleted outside the stack", () => deleteOrganization(ORG)],
    ["the key's user no longer belongs to", () => leaveOrganization(ORG)],
  ] as const) {
    test.provider(`makes no organization in place of one ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        lose();
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.OrganizationNotReachable",
          organizationId: ORG,
        });
        expect(writes()).toEqual(["organization.create", "organization.update"]);
        // A destroy forgets it, and declaring it again makes a new one.
        yield* stack.destroy();
        expect(yield* recorded(stack)).toBeUndefined();
        const org = yield* stack.deploy(declare());
        expect(org.organizationId).toBe("organization-3");
      }),
    );
  }
});

describe("Organization ownership", () => {
  test.provider("writes nothing to an organization another user owns now", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.organizations.get(ORG)!.ownerId = "user-other";
      const error = yield* Effect.flip(stack.deploy(declare({ name: "alchemy-test-renamed" })));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationOwnerChanged",
        organizationId: ORG,
        reason: "owner",
      });
      expect(writes()).toHaveLength(2);
    }),
  );

  test.provider("never reads an organization as gone through another user's key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      // Another admin's key in the same organization: it is no member of
      // the organization this resource made.
      fake.members.get(SCOPE.id)!.userId = "user-other";
      fake.intercepts["organization.one"] = () =>
        failure("organization.one", 403, "You are not a member of this organization");
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationOwnerChanged",
        organizationId: ORG,
        reason: "credential",
      });
      delete fake.intercepts["organization.one"];
      expect(writes()).toHaveLength(2);
      expect(fake.organizations.size).toBe(2);
    }),
  );

  it.effect("refuses the API key's own organization before any request", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(), (provider) =>
          provider.reconcile({
            ...diffArgs(
              { organizationId: SCOPE.organizationId, ownerId: SCOPE.userId, target: stamp },
              props(),
            ),
            bindings: [],
            session: undefined as never,
          }),
        ).pipe(direct()),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationIsCredentialScope",
        organizationId: SCOPE.organizationId,
      });
      expect(organizationCalls()).toEqual([]);
    }),
  );

  test.provider("refuses an API key that is not an owner's or an admin's", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.members.get(SCOPE.id)!.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationUnsupported", reason: "role" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("Organization create admission on Dokploy v0.31.5 and later", () => {
  test.provider("creates through the instance owner's key, whatever its role", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.instance.ownerId = SCOPE.userId;
      fake.members.get(SCOPE.id)!.role = "member";
      const org = yield* stack.deploy(declare());
      expect(org).toMatchObject({ organizationId: ORG, createdBy: "answered" });
      expect(writes()).toEqual(["organization.create", "organization.update"]);
    }),
  );

  for (const role of ["owner", "admin", "member"]) {
    test.provider(`refuses a key with the ${role} role that is not the instance owner's`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.instance.ownerId = "user-other";
        fake.members.get(SCOPE.id)!.role = role;
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({
          _tag: "Dokploy.OrganizationUnsupported",
          reason: "instanceOwner",
        });
        expect(fake.count("organization.create")).toBe(0);
        expect((yield* recorded(stack))?.attr).toBeUndefined();
      }),
    );
  }

  test.provider(
    "still claims a lost create, and writes it, once another user owns the instance",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        fake.instance.ownerId = SCOPE.userId;
        once("organization.create", appliedThenLost);
        once("organization.all", () => ok([]));
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error._tag).toBe("Dokploy.OrganizationCreateUnconfirmed");
        fake.instance.ownerId = "user-other";
        const org = yield* stack.deploy(declare());
        expect(org).toMatchObject({
          organizationId: ORG,
          name: "alchemy-test-staging",
          createdBy: "recovered",
        });
        const renamed = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
        expect(renamed).toMatchObject({ organizationId: ORG, name: "alchemy-test-renamed" });
        expect(writes()).toEqual([
          "organization.create",
          "organization.update",
          "organization.update",
        ]);
      }),
  );

  test.provider("sends no lost create again once another user owns the instance", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.instance.ownerId = SCOPE.userId;
      once("organization.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const pending = (yield* recorded(stack))!.attr;
      fake.instance.ownerId = "user-other";
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationUnsupported",
        reason: "instanceOwner",
      });
      // It looked for the token first, and keeps it for a later deploy.
      expect(fake.count("organization.all")).toBe(2);
      expect(fake.count("organization.create")).toBe(1);
      expect((yield* recorded(stack))!.attr).toEqual(pending);
    }),
  );
});

describe("Organization create denials", () => {
  for (const [message, reason, instanceOwnerId] of [
    ["Only the instance owner can create an organization", "instanceOwner", SCOPE.userId],
    ["Only the organization owner can create an organization", "role", undefined],
  ] as const) {
    test.provider(`reads Dokploy's ${reason} denial as one that made nothing`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        // Admitted, then refused: the instance owner or the role changed
        // since the scope was read.
        fake.instance.ownerId = instanceOwnerId;
        once("organization.create", () => failure("organization.create", 403, message));
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.OrganizationUnsupported", reason });
        expect(organizationCalls()).toEqual(["organization.create"]);
      }),
    );
  }

  for (const [title, reply] of [
    [
      "another denial of Dokploy's",
      failure("organization.create", 403, "Only the instance owner can create organizations"),
    ],
    [
      "a proxy's page",
      { status: 403, body: "<html>Only the instance owner can create an organization</html>" },
    ],
    [
      "a denial of another procedure",
      failure("organization.update", 403, "Only the instance owner can create an organization"),
    ],
  ] as const) {
    test.provider(`looks for the token after ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        once("organization.create", () => reply);
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.OrganizationCreateUnconfirmed", fqn: "Org" });
        expect(organizationCalls()).toEqual(["organization.create", "organization.all"]);
      }),
    );
  }
});

describe("Organization interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "organization.create",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationCreateUnconfirmed", fqn: "Org" });
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr).toEqual({
        attempt: expect.any(String),
        target: stamp,
        creatorId: SCOPE.userId,
      });
      expect(attemptOf(attr.attempt)).toMatch(TOKEN);
      expect(fake.organizations.size).toBe(1);
      // The next deploy looks for the token, finds none, and sends it again.
      const org = yield* stack.deploy(declare());
      expect(fake.bodies("organization.create").map((body) => body.name)).toEqual([
        attemptOf(attr.attempt),
        attemptOf(attr.attempt),
      ]);
      expect(org).toMatchObject({ organizationId: ORG, createdBy: "answered" });
    }),
  );

  test.provider(
    "claims the organization a lost create made, by its token, in the same run",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        once("organization.create", appliedThenLost);
        const org = yield* stack.deploy(declare());
        expect(org).toMatchObject({
          organizationId: ORG,
          name: "alchemy-test-staging",
          createdBy: "recovered",
        });
        expect(writes()).toEqual(["organization.create", "organization.update"]);
      }),
  );

  test.provider("claims it on the next run when the list missed it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.create", appliedThenLost);
      once("organization.all", () => ok([]));
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.OrganizationCreateUnconfirmed");
      const org = yield* stack.deploy(declare());
      expect(org).toMatchObject({ organizationId: ORG, createdBy: "recovered" });
      expect(writes()).toEqual(["organization.create", "organization.update"]);
      expect(fake.organizations.size).toBe(2);
    }),
  );

  test.provider("retries nothing through another user's key", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      // Another admin's key in the same organization: it cannot see what
      // the first user's create made.
      fake.members.get(SCOPE.id)!.userId = "user-other";
      const sentBefore = fake.sent.length;
      const error: any = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationOwnerChanged",
        reason: "credential",
      });
      expect(error.organizationId).toBeUndefined();
      expect(writes()).toEqual(["organization.create"]);
      expect(
        fake.sent.slice(sentBefore).filter((call) => call.procedure.startsWith("organization.")),
      ).toEqual([]);
    }),
  );

  for (const [title, take, expected] of [
    [
      "another user owns",
      (_token: string, real: () => unknown) => {
        real();
        fake.organizations.get(ORG)!.ownerId = "user-other";
      },
      { _tag: "Dokploy.OrganizationOwnerChanged", organizationId: ORG, reason: "owner" },
    ],
    [
      "the API key acts in",
      (token: string, _real: () => unknown) => {
        fake.organizations.get(SCOPE.organizationId)!.name = token;
      },
      {
        _tag: "Dokploy.OrganizationIsCredentialScope",
        organizationId: SCOPE.organizationId,
      },
    ],
  ] as const) {
    test.provider(`records no organization holding its token that ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        // The create's answer is lost, and the token is on that organization.
        once("organization.create", (body, _url, real) => {
          take(body.name, real);
          return lost;
        });
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject(expected);
        expect((yield* recorded(stack))!.attr).not.toHaveProperty("organizationId");
        expect(writes()).toEqual(["organization.create"]);
      }),
    );
  }

  test.provider("fails with Dokploy's refusal of the create, which made nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.create", () =>
        failure("organization.create", 400, "Input validation failed"),
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
      expect(organizationCalls()).toEqual(["organization.create"]);
    }),
  );

  test.provider("claims nothing when two organizations hold its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.create", (_body, _url, real) => {
        real();
        real();
        return lost;
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.OrganizationOwnershipAmbiguous",
        organizationIds: [ORG, "organization-3"],
      });
      expect(writes()).toEqual(["organization.create"]);
    }),
  );

  test.provider("never claims an organization by its name", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addOrganization("theirs", { name: "alchemy-test-staging" });
      fake.addMember({
        id: "member-theirs",
        organizationId: "theirs",
        userId: SCOPE.userId,
        role: "owner",
        email: SCOPE.email,
      });
      once("organization.create", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const org = yield* stack.deploy(declare());
      expect(org.organizationId).not.toBe("theirs");
      expect(fake.organizations.get("theirs")!.name).toBe("alchemy-test-staging");
    }),
  );

  test.provider("records the id before the declared name replaces the token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("organization.update", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.organizations.get(ORG)!.name).toMatch(TOKEN);
      expect((yield* recorded(stack))!.attr).toMatchObject({
        organizationId: ORG,
        ownerId: SCOPE.userId,
        createdBy: "answered",
      });
      const org = yield* stack.deploy(declare());
      expect(org).toMatchObject({ organizationId: ORG, name: "alchemy-test-staging" });
      expect(writes()).toEqual([
        "organization.create",
        "organization.update",
        "organization.update",
      ]);
    }),
  );
});

describe("Organization drift", () => {
  /** Drift detection or repair of `stack`, with the providers the deploys use. */
  const drift =
    (run: typeof Drift.detect) =>
    (stack: ScratchStack): Effect.Effect<Drift.DriftResult, any> =>
      run({ name: stack.name, stage: stack.stage }).pipe(
        Effect.provide(stack.state),
        Effect.provide(layer()),
        Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
        Effect.provideService(Stage, stack.stage),
        inPlan,
      );
  const detect = drift(Drift.detect);
  const repair = drift(Drift.repair);

  test.provider("detects and repairs a name changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Org).toMatchObject({ action: "unchanged" });
      fake.organizations.get(ORG)!.name = "theirs";
      expect((yield* detect(stack)).resources.Org).toMatchObject({
        action: "drifted",
        attr: { name: "theirs" },
      });
      expect((yield* repair(stack)).resources.Org).toMatchObject({ action: "repaired" });
      expect(fake.organizations.get(ORG)!.name).toBe("alchemy-test-staging");
      expect((yield* detect(stack)).resources.Org).toMatchObject({ action: "unchanged" });
    }),
  );

  test.provider("detects and repairs nothing for an organization that no longer answers", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      deleteOrganization(ORG);
      for (const run of [detect, repair]) {
        const error: any = yield* Effect.flip(run(stack));
        expect(error.cause).toMatchObject({
          _tag: "Dokploy.OrganizationNotReachable",
          organizationId: ORG,
        });
      }
      expect(writes()).toEqual(["organization.create", "organization.update"]);
    }),
  );

  /** In a logo URL's password, saved in the dashboard. */
  const LIVE_CANARY = "alchemy-test-live-logo-canary-8c1d";
  const savedLogo = `https://alchemy-test:${LIVE_CANARY}@alchemy-test.invalid/logo.png`;

  test.provider("hides a saved logo with user info, and leaves it as it is", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.organizations.get(ORG)!.logo = savedLogo;
      const drifted = (yield* detect(stack)).resources.Org;
      expect(drifted).toMatchObject({ action: "drifted", attr: { logo: HIDDEN_LOGO } });
      const org = yield* stack.deploy(declare({ name: "alchemy-test-renamed" }));
      expect(org.logo).toBe(HIDDEN_LOGO);
      expect(fake.bodies("organization.update")[1]).not.toHaveProperty("logo");
      expect(fake.organizations.get(ORG)!.logo).toBe(savedLogo);
      const found = yield* Effect.flatMap(providerOf(), (provider) =>
        provider.lookup!({ organizationId: ORG }),
      ).pipe(direct());
      expect(found!.logo).toBe(HIDDEN_LOGO);
      for (const value of [drifted, org, found, yield* recorded(stack)]) {
        expect(JSON.stringify(value)).not.toContain(LIVE_CANARY);
      }
    }),
  );

  it.effect("creates nothing where state cannot record the token first", () =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(), (provider) =>
          provider.reconcile({
            ...diffArgs(undefined, props()),
            bindings: [],
            session: undefined as never,
          }),
        ).pipe(direct()),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationRepairNeedsDeploy", fqn: "Res" });
      expect(writes()).toEqual([]);
    }),
  );
});

describe("Organization refusals before any write", () => {
  for (const [title, change, expected] of [
    ["an empty name", { name: " " }, { _tag: "Dokploy.OrganizationInvalidProps", field: "name" }],
    [
      "a logo that is no URL",
      { logo: "logo.png" },
      { _tag: "Dokploy.OrganizationInvalidProps", field: "logo" },
    ],
    [
      "a logo of another scheme",
      { logo: "ftp://alchemy-test.invalid/logo.png" },
      { _tag: "Dokploy.OrganizationInvalidProps", field: "logo" },
    ],
    [
      "the owner role as default",
      { defaultRole: "owner" },
      { _tag: "Dokploy.OrganizationRoleNotAllowed", role: "owner" },
    ],
    [
      "a custom role as default",
      { defaultRole: "alchemy-test-role" },
      { _tag: "Dokploy.OrganizationRoleNotAllowed", role: "alchemy-test-role" },
    ],
    [
      "an organizationId, which would adopt one",
      { organizationId: "theirs" },
      { _tag: "Dokploy.OrganizationUnsupported", reason: "adoption" },
    ],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as never)));
        expect(error).toMatchObject(expected);
        expect(writes()).toEqual([]);
      }),
    );
  }

  test.provider("accepts a data:image logo", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const logo = "data:image/png;base64,iVBORw0KGgo=";
      const org = yield* stack.deploy(declare({ logo }));
      expect(org.logo).toBe(logo);
    }),
  );

  test.provider("refuses an organizationId added to an organization it created", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(Organization("Org", { ...props(), organizationId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationUnsupported", reason: "adoption" });
      expect(writes()).toHaveLength(2);
    }),
  );

  /** In a logo URL's password, which only the refused declaration holds. */
  const CANARY = "alchemy-test-logo-canary-2f7a";
  const withCredential = `https://alchemy-test:${CANARY}@alchemy-test.invalid/logo.png`;

  test.provider("refuses at plan a logo with user info, and shows it nowhere", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const saved = yield* recorded(stack);
      const { logger, logged } = recordingLogger();
      const error = yield* Effect.flip(stack.plan(declare({ logo: withCredential }))).pipe(
        Effect.provide(
          Layer.mergeAll(
            Logger.layer([logger]),
            Layer.succeed(References.MinimumLogLevel, "Debug"),
          ),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationInvalidProps", field: "logo" });
      const after = yield* recorded(stack);
      expect(after).toEqual(saved);
      expect(writes()).toHaveLength(2);
      for (const text of [
        JSON.stringify(error),
        String(error.message),
        JSON.stringify(State.encodeState(after!)),
        ...logged,
      ]) {
        expect(text).not.toContain(CANARY);
      }
    }),
  );

  // Each new organization has a name that is an output of an organization
  // this deploy creates too, so the plan checks none of its props.
  for (const [title, declared] of [
    [
      "a logo with user info",
      (upstream: OrganizationAttributes) =>
        Organization("Org", { name: upstream.slug as never, logo: withCredential }),
    ],
    [
      "a logo with user info given as a Config",
      (upstream: OrganizationAttributes) =>
        Organization("Org", {
          name: upstream.slug as never,
          logo: Config.succeed(withCredential) as never,
        }),
    ],
    [
      "a logo with user info given to the constructor yielding it gives",
      (upstream: OrganizationAttributes) =>
        Effect.flatMap(Organization, (make) =>
          make("Org", { name: upstream.slug as never, logo: withCredential }),
        ),
    ],
    [
      "a logo with user info in props given as an Effect",
      (upstream: OrganizationAttributes) =>
        Organization(
          "Org",
          Effect.succeed({ name: upstream.slug as never, logo: withCredential }) as never,
        ),
    ],
  ] as const) {
    test.provider(`refuses ${title} at declaration, recording and showing nothing`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* Organization("Upstream", props());
              return yield* (declared as (upstream: OrganizationAttributes) => any)(
                upstream as never,
              );
            }),
          ),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({ _tag: "Dokploy.OrganizationInvalidProps", field: "logo" });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(yield* recorded(stack, "Upstream")).toBeUndefined();
        expect(writes()).toEqual([]);
      }),
    );
  }
});

describe("Organization on Dokploy Cloud", () => {
  const cloud = fakeOrg({ "settings.isCloud": ok(true) });
  const { test: cloudTest } = Test.make({ providers: layer(cloud) as never });

  cloudTest.provider("refuses before any write", (stack) =>
    Effect.gen(function* () {
      cloud.reset();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.OrganizationUnsupported", reason: "cloud" });
      expect(cloud.sent.some((call) => call.procedure === "organization.create")).toBe(false);
    }),
  );
});

/** The provider, from the collection the layer builds. */
const providerOf = () =>
  Effect.map(
    Providers,
    (collection) =>
      collection.get<Organization>("Dokploy.Organization") as ProviderService<Organization>,
  );

/** Run a hook as the engine would, with `rows` in state and `resources` declared. */
const direct =
  (rows: Record<string, unknown> = {}, resources: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(layer()),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      Effect.provideService(Stack, { name: "test-stack", resources } as never),
      Effect.provideService(Stage, "test"),
    ) as Effect.Effect<A, E, never>;

describe("Organization hooks", () => {
  it.effect("looks an organization up by id, and finds none the key's user is not in", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addOrganization("other", { ownerId: "user-other" });
      const lookup = (organizationId: string) =>
        Effect.flatMap(providerOf(), (provider) => provider.lookup!({ organizationId })).pipe(
          direct(),
        );
      expect(yield* lookup(SCOPE.organizationId)).toEqual({
        organizationId: SCOPE.organizationId,
        slug: `slug-${SCOPE.organizationId}`,
        name: "alchemy-test-scope",
        logo: "",
        defaultRole: null,
        ownerId: SCOPE.userId,
        target: stamp,
      });
      expect(yield* lookup("other")).toBeUndefined();
      expect(writes()).toEqual([]);
    }),
  );

  test.provider("resolves a lookup in a deploy, writing nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const found = yield* stack.deploy(
        Effect.succeed(Organization.lookup({ organizationId: SCOPE.organizationId })),
      );
      expect(found).toMatchObject({
        organizationId: SCOPE.organizationId,
        name: "alchemy-test-scope",
        ownerId: SCOPE.userId,
      });
      expect(writes()).toEqual([]);
    }),
  );

  it.effect("lists nothing for the nuke scan", () =>
    Effect.gen(function* () {
      fake.reset();
      const listed = yield* Effect.flatMap(providerOf(), (provider) => provider.list!()).pipe(
        direct(),
      );
      expect(listed).toEqual([]);
    }),
  );
});
