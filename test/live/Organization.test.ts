import { randomBytes } from "node:crypto";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { mutation, whenNotFound } from "../../src/api/operation.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as UserApi from "../../src/api/user.ts";
import { Organization, OrganizationProvider } from "../../src/Organization.ts";
import { providers } from "../../src/Providers.ts";
import { guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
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
 * Delete each organization of the suite's user that was not there before
 * the test and holds a test name or a create token. The suite's own
 * organization is never one of them.
 */
const removeMade = (suite: UserApi.Scope, before: ReadonlySet<string>) =>
  Effect.gen(function* () {
    for (const row of yield* OrganizationApi.all()) {
      if (row.id === suite.organizationId || before.has(row.id)) continue;
      if (row.ownerId !== suite.userId) continue;
      if (!row.name.startsWith(TEST_PREFIX) && !row.name.startsWith(ATTEMPT_PREFIX)) continue;
      yield* deleteOrganization(row.id);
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

      yield* Effect.gen(function* () {
        const made = yield* stack.deploy(Organization("Org", { name, logo }));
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
      }).pipe(Effect.ensuring(removeMade(suite, before).pipe(Effect.orDie)));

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
