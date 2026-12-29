import { randomBytes } from "node:crypto";
import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as VaultApi from "../../src/api/vaultProvider.ts";
import { VaultProvider, type VaultAssignment } from "../../src/VaultProvider.ts";
import {
  failure,
  failureTag,
  guardResolvedCredentials,
  liveTest,
  removeDatabase,
  TEST_PREFIX,
} from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

const { test } = liveTest();

// Vault providers pointing at nothing that answers, with made-up
// credentials, assigned to test projects. Nothing is deployed, so no vault
// is ever asked for a secret.

const suffix = () => randomBytes(4).toString("hex");

const hashicorp = {
  providerType: "hashicorp",
  url: "http://127.0.0.1:1",
  token: Redacted.make("alchemy-test-vault-token"),
} as const;

const aws = {
  providerType: "aws",
  region: "us-east-1",
  accessKeyId: "AKIAALCHEMYTEST00000",
  secretAccessKey: Redacted.make("alchemy-test-aws-secret"),
  endpoint: "http://127.0.0.1:1",
} as const;

/** Env text that refers to the vault provider named `name`. */
const refersTo = (name: string) =>
  "ALCHEMY_TEST_SECRET=$" + "{{vault." + name + ".alchemy-test/app:TOKEN}}";

const live = (vaultProviderId: string) =>
  VaultApi.one(vaultProviderId).pipe(
    Effect.catchTag("Dokploy.VaultProviderNotFound", () => Effect.undefined),
  );

test.provider(
  "creates vault providers, refuses to delete or narrow one while env names it, then deletes them",
  (stack) => {
    const made: {
      projectIds: Array<string>;
      applicationId?: string;
      postgres?: { readonly id: string; readonly appName: string };
      vaultIds: Array<string>;
    } = { projectIds: [], vaultIds: [] };
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const tag = suffix();
      const first = yield* ProjectApi.create({ name: `${TEST_PREFIX}vault-a-${tag}` });
      made.projectIds.push(first.project.projectId);
      const second = yield* ProjectApi.create({ name: `${TEST_PREFIX}vault-b-${tag}` });
      made.projectIds.push(second.project.projectId);
      const name = `${TEST_PREFIX}vault-${tag}`;
      const declared = (assignments: ReadonlyArray<VaultAssignment>) =>
        Effect.gen(function* () {
          const vault = yield* VaultProvider("Vault", { name, config: hashicorp, assignments });
          const other = yield* VaultProvider("Aws", {
            name: `${TEST_PREFIX}vault-aws-${tag}`,
            config: aws,
            assignments: [
              {
                projectId: second.project.projectId,
                environmentIds: [second.environment.environmentId],
              },
            ],
          });
          return { vault, other };
        });
      const both = [
        { projectId: first.project.projectId },
        { projectId: second.project.projectId },
      ];

      const { vault, other } = yield* stack.deploy(declared(both));
      made.vaultIds.push(vault.vaultProviderId, other.vaultProviderId);
      expect(yield* live(vault.vaultProviderId)).toEqual({
        vaultProviderId: vault.vaultProviderId,
        name,
        config: { providerType: "hashicorp", url: hashicorp.url, mount: "secret" },
        assignments: VaultApi.normalizeAssignments(
          both.map((entry) => ({ ...entry, environmentIds: [] })),
        ),
      });
      expect(yield* live(other.vaultProviderId)).toMatchObject({
        config: {
          providerType: "aws",
          region: aws.region,
          accessKeyId: aws.accessKeyId,
          endpoint: aws.endpoint,
        },
      });
      for (const text of [JSON.stringify(vault), JSON.stringify(other)]) {
        expect(text).not.toContain("alchemy-test-vault-token");
        expect(text).not.toContain("alchemy-test-aws-secret");
      }
      // A second deploy with the same props writes nothing new.
      expect((yield* stack.deploy(declared(both))).vault).toEqual(vault);

      // An application of the first project refers to it.
      const application = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}vault-app-${tag}`,
        appName: `${TEST_PREFIX}vault-app-${tag}`,
        environmentId: first.environment.environmentId,
      });
      made.applicationId = application.applicationId;
      yield* ApplicationApi.update({
        applicationId: application.applicationId,
        env: Redacted.make(refersTo(name)),
      });
      const users = [{ kind: "application", id: application.applicationId }];
      const narrowed = yield* failure(
        stack.deploy(declared([{ projectId: second.project.projectId }])),
      );
      expect(narrowed).toMatchObject({
        _tag: "Dokploy.VaultProviderStillReferenced",
        vaultProviderId: vault.vaultProviderId,
        users,
      });
      expect((yield* live(vault.vaultProviderId))?.assignments).toHaveLength(2);
      expect(yield* failure(stack.destroy())).toMatchObject({
        _tag: "Dokploy.VaultProviderStillReferenced",
        users,
      });
      expect(yield* live(vault.vaultProviderId)).toBeDefined();
      expect(yield* live(other.vaultProviderId)).toBeUndefined();

      // A database env in the second project is found as well.
      const database = yield* DatabaseApi.create("postgres", {
        name: `${TEST_PREFIX}vault-db-${tag}`,
        appName: `${TEST_PREFIX}vault-db-${tag}`,
        environmentId: second.environment.environmentId,
        dockerImage: "postgres:16-alpine",
        password: Redacted.make("alchemy-test-db-password"),
        databaseName: "alchemy_test",
        databaseUser: "alchemy_test",
      });
      made.postgres = { id: database.databaseId, appName: database.appName };
      yield* DatabaseApi.update("postgres", database.databaseId, {
        env: Redacted.make(refersTo(name)),
      });
      yield* ApplicationApi.update({ applicationId: application.applicationId, env: null });
      expect(yield* failure(stack.destroy())).toMatchObject({
        _tag: "Dokploy.VaultProviderStillReferenced",
        users: [{ kind: "postgres", id: database.databaseId }],
      });

      yield* DatabaseApi.update("postgres", database.databaseId, { env: null });
      yield* stack.destroy();
      expect(yield* live(vault.vaultProviderId)).toBeUndefined();
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (made.applicationId !== undefined) {
            yield* ApplicationApi.remove(made.applicationId).pipe(Effect.ignore);
          }
          if (made.postgres !== undefined) {
            yield* removeDatabase("postgres", made.postgres.id, made.postgres.appName).pipe(
              Effect.ignore,
            );
          }
          for (const vaultProviderId of made.vaultIds) {
            yield* VaultApi.remove(vaultProviderId).pipe(Effect.ignore);
          }
          for (const projectId of made.projectIds) {
            yield* ProjectApi.remove(projectId).pipe(Effect.ignore);
          }
        }),
      ),
    );
  },
  { timeout: 300_000 },
);

test.provider(
  "creates a 1Password vault provider that shows no token, then deletes it",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const name = `${TEST_PREFIX}vault-1password-${suffix()}`;
      const token = "ops_alchemy-test-1password-token";
      // Assigned to nothing, so no deploy asks 1Password for a variable.
      const declared = VaultProvider("Vault", {
        name,
        config: {
          providerType: "onepassword",
          serviceAccountToken: Redacted.make(token),
          environmentId: "alchemy-test-environment",
        },
      });
      const vault = yield* stack.deploy(declared);
      const { vaultProviderId } = vault;
      expect(yield* live(vaultProviderId)).toEqual({
        vaultProviderId,
        name,
        config: { providerType: "onepassword", environmentId: "alchemy-test-environment" },
        assignments: [],
      });
      expect(JSON.stringify(vault)).not.toContain(token);
      // The masked token reads back as no change.
      expect(yield* stack.deploy(declared)).toEqual(vault);
      yield* stack.destroy();
      expect(yield* live(vaultProviderId)).toBeUndefined();
    }),
  { timeout: 120_000 },
);

test.provider(
  "refuses a taken name and another organization's project before writing either",
  (stack) => {
    const made: { vaultIds: Array<string> } = { vaultIds: [] };
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const tag = suffix();
      const name = `${TEST_PREFIX}vault-taken-${tag}`;
      const holder = yield* VaultApi.create({ name, config: hashicorp, assignments: [] });
      made.vaultIds.push(holder.vaultProviderId);
      const taken = yield* failure(
        stack.deploy(VaultProvider("Vault", { name, config: hashicorp })),
      );
      expect(taken).toMatchObject({
        _tag: "Dokploy.VaultProviderNameTaken",
        vaultName: name,
        vaultProviderId: holder.vaultProviderId,
      });
      // The inert create went out under its token; the destroy removes it.
      yield* stack.destroy();
      expect((yield* VaultApi.all()).map((row) => row.name)).toEqual(
        expect.not.arrayContaining([expect.stringMatching(/^alchemy-attempt-/)]),
      );

      const refused = yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* secondOrganization;
          const theirs = yield* Effect.acquireRelease(
            ProjectApi.create({ name: `${TEST_PREFIX}vault-other-${tag}` }).pipe(
              Effect.provide(other.clients),
            ),
            (created) =>
              ProjectApi.remove(created.project.projectId).pipe(
                Effect.provide(other.clients),
                Effect.orDie,
              ),
          );
          return yield* failureTag(
            stack.deploy(
              VaultProvider("Vault", {
                name: `${TEST_PREFIX}vault-assigned-${tag}`,
                config: hashicorp,
                assignments: [{ projectId: theirs.project.projectId }],
              }),
            ),
          );
        }),
      );
      expect(refused).toBe("Dokploy.VaultAssignmentRefused");
      expect((yield* VaultApi.all()).map((row) => row.name)).not.toContain(
        `${TEST_PREFIX}vault-assigned-${tag}`,
      );
    }).pipe(
      Effect.ensuring(
        Effect.forEach(made.vaultIds, (vaultProviderId) =>
          VaultApi.remove(vaultProviderId).pipe(Effect.ignore),
        ),
      ),
    );
  },
  { timeout: 300_000 },
);
