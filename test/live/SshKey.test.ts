import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import * as State from "alchemy/State";
import { Effect, Layer, Redacted } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as SshKeyApi from "../../src/api/sshKey.ts";
import { providers, Providers } from "../../src/Providers.ts";
import { SshKey, SshKeyProvider, type SshKeyProps } from "../../src/SshKey.ts";
import { ed25519Pair, rsaPemPair } from "../sshKeyPair.ts";
import { failure, guardResolvedCredentials, liveTest, stateKey, TEST_PREFIX } from "./helpers.ts";

/** The Dokploy providers with the SshKey provider added. */
const withSshKey = Layer.effect(
  Providers,
  Effect.gen(function* () {
    const base = yield* Providers;
    const own = yield* Provider.collection([SshKey]);
    const all = { ...base.providers, ...own.providers };
    return { ...base, get: ((type: string) => all[type]) as typeof base.get, providers: all };
  }),
).pipe(Layer.provide(SshKeyProvider()), Layer.provideMerge(providers()));

const { test } = liveTest({ providers: withSshKey as never });

const declare = (props: SshKeyProps = {}) =>
  SshKey("DeployKey", { name: `${TEST_PREFIX}ssh-key`, ...props });

const listed = (sshKeyId: string) =>
  Effect.map(SshKeyApi.all(), (rows) => rows.find((row) => row.sshKeyId === sshKeyId));

/**
 * Delete the keys this test recorded that still hold the marker it
 * recorded, after a failure that left them; a passing test leaves none.
 */
const removeRecorded = (recorded: Map<string, string>) =>
  Effect.forEach([...recorded], ([sshKeyId, marker]) =>
    Effect.flatMap(listed(sshKeyId), (row) =>
      row?.description === marker
        ? SshKeyApi.remove(sshKeyId).pipe(
            Effect.catchTag("Dokploy.SshKeyNotFound", () => Effect.void),
          )
        : Effect.void,
    ),
  );

test.provider(
  "generates a key, renames it, refuses to delete it while an application uses it, then deletes it",
  (stack) => {
    const recorded = new Map<string, string>();
    const made: { projectId?: string; applicationId?: string } = {};
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const key = yield* stack.deploy(declare());
      recorded.set(key.sshKeyId, key.markerValue!);
      expect(yield* listed(key.sshKeyId)).toEqual({
        sshKeyId: key.sshKeyId,
        name: `${TEST_PREFIX}ssh-key`,
        description: key.markerValue,
        publicKey: key.publicKey,
      });
      expect(key.publicKey).toMatch(/^ssh-ed25519 /);
      const state = yield* yield* State.State;
      const row = yield* state.get(stateKey(stack, "DeployKey"));
      for (const text of [JSON.stringify(key), JSON.stringify(State.encodeState(row))]) {
        expect(text).not.toContain("PRIVATE KEY");
      }

      const renamed = yield* stack.deploy(declare({ name: `${TEST_PREFIX}ssh-key-renamed` }));
      expect(renamed.sshKeyId).toBe(key.sshKeyId);
      expect(yield* listed(key.sshKeyId)).toMatchObject({
        name: `${TEST_PREFIX}ssh-key-renamed`,
        description: key.markerValue,
      });

      const { project, environment } = yield* ProjectApi.create({
        name: `${TEST_PREFIX}ssh-key-project`,
      });
      made.projectId = project.projectId;
      const application = yield* ApplicationApi.create({
        name: `${TEST_PREFIX}ssh-key-app`,
        appName: `${TEST_PREFIX}ssh-key-app`,
        environmentId: environment.environmentId,
      });
      made.applicationId = application.applicationId;
      yield* Dokploy.application.saveApplicationGitProvider({
        applicationId: application.applicationId,
        customGitUrl: "git@git.invalid:alchemy-test/repo.git",
        customGitBranch: "main",
        customGitBuildPath: "/",
        watchPaths: null,
        customGitSSHKeyId: key.sshKeyId,
      });
      expect(yield* ApplicationApi.referencesOf(application.applicationId)).toMatchObject({
        customGitSSHKeyId: key.sshKeyId,
      });
      const refused = yield* failure(stack.destroy());
      expect(refused).toMatchObject({
        _tag: "Dokploy.SshKeyInUse",
        sshKeyId: key.sshKeyId,
        applicationIds: [application.applicationId],
      });
      expect(yield* listed(key.sshKeyId)).toBeDefined();
      expect(yield* ApplicationApi.referencesOf(application.applicationId)).toMatchObject({
        customGitSSHKeyId: key.sshKeyId,
      });

      yield* ApplicationApi.remove(application.applicationId);
      made.applicationId = undefined;
      yield* stack.destroy();
      expect(yield* listed(key.sshKeyId)).toBeUndefined();
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (made.applicationId !== undefined) {
            yield* ApplicationApi.remove(made.applicationId).pipe(Effect.ignore);
          }
          if (made.projectId !== undefined) {
            yield* ProjectApi.remove(made.projectId).pipe(Effect.ignore);
          }
          yield* removeRecorded(recorded).pipe(Effect.ignore);
        }),
      ),
    );
  },
  { timeout: 300_000 },
);

test.provider(
  "creates a given OpenSSH Ed25519 pair, replaces it with a given RSA pair, then deletes it",
  (stack) => {
    const recorded = new Map<string, string>();
    return Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const first = ed25519Pair();
      const created = yield* stack.deploy(
        declare({
          key: { privateKey: Redacted.make(first.privateKey), publicKey: first.publicKey },
        }),
      );
      recorded.set(created.sshKeyId, created.markerValue!);
      expect(yield* listed(created.sshKeyId)).toMatchObject({
        description: created.markerValue,
        publicKey: first.publicKey,
      });

      const second = rsaPemPair();
      const replaced = yield* stack.deploy(
        declare({
          key: { privateKey: Redacted.make(second.privateKey), publicKey: second.publicKey },
        }),
      );
      recorded.set(replaced.sshKeyId, replaced.markerValue!);
      expect(replaced.sshKeyId).not.toBe(created.sshKeyId);
      expect(yield* listed(replaced.sshKeyId)).toMatchObject({
        description: replaced.markerValue,
        publicKey: second.publicKey,
      });
      expect(yield* listed(created.sshKeyId)).toBeUndefined();

      yield* stack.destroy();
      expect(yield* listed(replaced.sshKeyId)).toBeUndefined();
    }).pipe(Effect.ensuring(Effect.suspend(() => removeRecorded(recorded)).pipe(Effect.ignore)));
  },
  { timeout: 300_000 },
);
