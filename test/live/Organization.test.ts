import { randomBytes } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import * as State from "alchemy/State";
import { Effect, Layer, Schema } from "effect";
import { mutation, whenNotFound } from "../../src/api/operation.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as UserApi from "../../src/api/user.ts";
import { Organization, OrganizationProvider } from "../../src/Organization.ts";
import { providers } from "../../src/Providers.ts";
import {
  guardResolvedCredentials,
  liveTest,
  stateKey,
  TEST_PREFIX,
  type StackName,
} from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

const { test } = liveTest({
  providers: OrganizationProvider().pipe(Layer.provideMerge(providers())) as never,
});

const suffix = () => randomBytes(4).toString("hex");

/** The name an organization holds between its create and its first write. */
const ATTEMPT_PREFIX = "alchemy-create-attempt/v1/";

// `organization.delete` has no function in the API layer, and the resource
// never deletes an organization; the test removes the ones it made, which
// hold nothing.
const deleteOrganization = (organizationId: string) =>
  Dokploy.organization.deleteOrganization({ organizationId }).pipe(
    mutation(
      "organization.delete",
      Schema.Unknown,
      whenNotFound(
        /^Organization not found$/,
        () => new OrganizationApi.OrganizationNotFound({ organizationId }),
      ),
    ),
    Effect.catchTag("Dokploy.OrganizationNotFound", () => Effect.void),
  );

/**
 * Delete the organizations this run is shown to have made: an id a deploy
 * answered or state records, and each row holding the create token state
 * records. Any other organization that appeared during the test is left
 * for inspection and named. The suite's own organization is never deleted.
 */
const removeMade = (
  stack: StackName,
  suite: UserApi.Scope,
  before: ReadonlySet<string>,
  made: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const saved = yield* state.get(stateKey(stack, "Org"));
    const recorded = (saved !== undefined && "attr" in saved ? (saved.attr ?? {}) : {}) as {
      readonly organizationId?: string;
      readonly attempt?: string;
    };
    const rows = yield* OrganizationApi.all();
    const proven = new Set(made);
    if (recorded.organizationId !== undefined) proven.add(recorded.organizationId);
    if (recorded.attempt !== undefined) {
      const token = `${ATTEMPT_PREFIX}${recorded.attempt}`;
      for (const held of rows.filter((row) => row.name === token)) proven.add(held.id);
    }
    if (proven.has(suite.organizationId)) {
      return yield* Effect.die("The suite's own organization is recorded as one this test made.");
    }
    for (const organizationId of proven) yield* deleteOrganization(organizationId);
    const unproven = rows.filter((row) => !before.has(row.id) && !proven.has(row.id));
    if (unproven.length > 0) {
      return yield* Effect.die(
        `Left for inspection, not shown to be this test's: organization ${unproven.map((row) => row.id).join(", ")}`,
      );
    }
  });

test.provider(
  "creates an organization, renames it and sets its default role, and destroy leaves it",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suite = yield* UserApi.scope();
      const suiteName = (yield* OrganizationApi.one(suite.organizationId)).name;
      const projects = Effect.map(ProjectApi.all(), (rows) =>
        rows.map((row) => row.projectId).sort(),
      );
      const projectsBefore = yield* projects;
      const before = new Set((yield* OrganizationApi.all()).map((row) => row.id));
      const name = `${TEST_PREFIX}org-${suffix()}`;
      const logo = "https://alchemy-test.invalid/logo.png";

      const answered = new Set<string>();
      yield* Effect.gen(function* () {
        const made = yield* stack.deploy(Organization("Org", { name, logo }));
        answered.add(made.organizationId);
        expect(made.organizationId).not.toBe(suite.organizationId);
        expect(made).toMatchObject({
          name,
          logo,
          defaultRole: null,
          ownerId: suite.userId,
          createdBy: "answered",
          target: { organizationId: suite.organizationId },
        });
        const read = () => OrganizationApi.one(made.organizationId);
        expect(yield* read()).toMatchObject({ name, logo, defaultRole: null });

        const renamed = `${name}-renamed`;
        const admin = yield* stack.deploy(
          Organization("Org", { name: renamed, defaultRole: "admin" }),
        );
        expect(admin.organizationId).toBe(made.organizationId);
        // The logo, left out, is left as it was.
        expect(yield* read()).toMatchObject({ name: renamed, logo, defaultRole: "admin" });

        yield* stack.deploy(Organization("Org", { name: renamed, defaultRole: null }));
        expect(yield* read()).toMatchObject({ name: renamed, logo, defaultRole: null });

        // The organization the key acts in is untouched.
        expect((yield* OrganizationApi.one(suite.organizationId)).name).toBe(suiteName);
        expect(yield* projects).toEqual(projectsBefore);
        expect(yield* UserApi.scope()).toEqual(suite);

        yield* stack.destroy();
        expect((yield* OrganizationApi.all()).map((row) => row.id)).toContain(made.organizationId);
        expect((yield* read()).name).toBe(renamed);
      }).pipe(Effect.ensuring(removeMade(stack, suite, before, answered).pipe(Effect.orDie)));

      expect((yield* OrganizationApi.all()).map((row) => row.id).sort()).toEqual(
        [...before].sort(),
      );
    }),
  { timeout: 120_000 },
);

test.provider("looks up another organization of the key's user by id", (stack) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const suite = yield* UserApi.scope();
      const second = yield* secondOrganization;
      const found = yield* stack.deploy(
        Effect.succeed(Organization.lookup({ organizationId: second.organizationId })),
      );
      expect(found).toMatchObject({
        organizationId: second.organizationId,
        name: second.name,
        ownerId: suite.userId,
        target: { organizationId: suite.organizationId },
      });
    }),
  ),
);
