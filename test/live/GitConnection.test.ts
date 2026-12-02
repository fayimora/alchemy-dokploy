import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted, Schedule } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as GitProviderApi from "../../src/api/gitProvider.ts";
import { BitbucketConnection, BitbucketConnectionProvider } from "../../src/BitbucketConnection.ts";
import { Compose, ComposeProvider } from "../../src/Compose.ts";
import { GiteaConnection, GiteaConnectionProvider } from "../../src/GiteaConnection.ts";
import { GitLabConnection, GitLabConnectionProvider } from "../../src/GitLabConnection.ts";
import { decodeMarker } from "../../src/internal/ProjectMarker.ts";
import { readInventory } from "../../src/internal/References.ts";
import { Project, ProjectProvider } from "../../src/Project.ts";
import { apiClients, Providers } from "../../src/Providers.ts";
import { leftoverConnections, type RecordedConnection } from "./gitConnectionLeftovers.ts";
import {
  createRepository,
  createToken,
  dataVolumeOf,
  Gitea,
  giteaKeys,
  internalUrlOf,
  startGitea,
} from "./gitea.ts";
import {
  failure,
  guardResolvedCredentials,
  liveTest,
  type StackName,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest({
  providers: Layer.effect(
    Providers,
    Provider.collection([Project, Compose, GiteaConnection, GitLabConnection, BitbucketConnection]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ProjectProvider(),
        ComposeProvider(),
        GiteaConnectionProvider(),
        GitLabConnectionProvider(),
        BitbucketConnectionProvider(),
      ),
    ),
    Layer.provideMerge(apiClients()),
  ) as never,
});

/** The connections whose names are the stack's markers. */
const connectionsOf = (stack: StackName) =>
  Effect.map(GitProviderApi.all(), (rows) =>
    rows.filter((row) => {
      const marker = decodeMarker(row.name);
      return marker?.stack === stack.name && marker.stage === stack.stage;
    }),
  );

/** What a test made that its stack's destroy may leave. */
interface Left {
  applicationId?: string;
  gitea?: string;
  readonly connections: Array<RecordedConnection>;
}

/** Record the connections a deploy returned, with the markers their names hold. */
const recordConnections = (
  left: Left,
  ...connections: ReadonlyArray<{ readonly gitProviderId: string; readonly markerValue?: string }>
) => {
  for (const { gitProviderId, markerValue } of connections) {
    if (markerValue !== undefined) left.connections.push({ gitProviderId, markerValue });
  }
};

/**
 * Remove what a test leaves after its stack is destroyed: the application
 * first, so the connection's delete is not refused. A connection is
 * removed only as {@link leftoverConnections} selects it: one this run
 * recorded, whose name still holds the marker recorded, and that nothing
 * uses, read again right before.
 */
const removeLeft = (stack: ScratchStack, left: Left) =>
  Effect.gen(function* () {
    if (left.applicationId !== undefined) {
      yield* ApplicationApi.remove(left.applicationId).pipe(Effect.ignore);
    }
    yield* stack.destroy().pipe(Effect.ignore);
    if (left.connections.length > 0) {
      const rows = yield* GitProviderApi.all().pipe(Effect.orElseSucceed(() => []));
      const inventory = yield* readInventory().pipe(Effect.orElseSucceed(() => undefined));
      const leftover =
        inventory === undefined ? [] : leftoverConnections(rows, left.connections, inventory);
      for (const { gitProviderId } of leftover) {
        yield* GitProviderApi.remove(gitProviderId).pipe(Effect.ignore);
      }
    }
    if (left.gitea !== undefined) {
      yield* Dokploy.dockerVolume
        .removeDockerVolume({ volumeName: dataVolumeOf(left.gitea) })
        .pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }), Effect.ignore);
    }
  });

test.provider(
  "connects to a self-hosted Gitea, verifies the token, refuses to delete it in use, and deletes it",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const keys = giteaKeys();
      const left: Left = { connections: [] };
      const base = Effect.gen(function* () {
        const project = yield* Project("GitProject", { name: `${TEST_PREFIX}git-project` });
        const gitea = yield* Gitea(project.defaultEnvironmentId, keys);
        return { project, gitea };
      });
      const withConnection = (accessToken: Redacted.Redacted<string>, url: string) =>
        Effect.gen(function* () {
          const { project } = yield* base;
          const connection = yield* GiteaConnection("Git", {
            url,
            internalUrl: internalUrlOf(keys),
            accessToken,
          });
          return { project, connection };
        });
      yield* Effect.gen(function* () {
        const { project, gitea } = yield* stack.deploy(base);
        left.gitea = gitea.appName;
        yield* startGitea(keys);
        yield* createRepository(keys, `${TEST_PREFIX}repo`, {
          "alchemy-test.txt": "alchemy-test\n",
        });
        const token = yield* createToken(keys, `${TEST_PREFIX}token`);

        // Created, written with the marker as its name, and verified with the
        // token: `gitea.testConnection` lists the private repository.
        const url = "https://alchemy-test-gitea.invalid";
        const { connection } = yield* stack.deploy(withConnection(token, url));
        recordConnections(left, connection);
        const row = yield* GitProviderApi.oneGitea(connection.giteaId);
        expect(row).toMatchObject({
          giteaUrl: url,
          giteaInternalUrl: internalUrlOf(keys),
          gitProvider: { name: connection.markerValue, providerType: "gitea" },
        });
        expect(decodeMarker(connection.markerValue!)).toMatchObject({
          origin: "created",
          projectId: connection.gitProviderId,
        });

        // An update writes in place.
        const moved = "https://alchemy-test-gitea-moved.invalid";
        const updated = yield* stack.deploy(withConnection(token, moved));
        expect(updated.connection.giteaId).toBe(connection.giteaId);
        expect((yield* GitProviderApi.oneGitea(connection.giteaId)).giteaUrl).toBe(moved);

        // A token Gitea refuses fails the deploy; the right one passes again.
        const wrong = yield* failure(
          stack.deploy(withConnection(Redacted.make(`${TEST_PREFIX}wrong-token`), moved)),
        );
        expect(wrong).toMatchObject({
          _tag: "Dokploy.GitConnectionFailed",
          giteaId: connection.giteaId,
          reason: "unauthorized",
        });
        yield* stack.deploy(withConnection(token, moved));

        // An application using it blocks the delete, which removes nothing.
        const application = yield* ApplicationApi.create({
          name: `${TEST_PREFIX}git-app`,
          appName: `${TEST_PREFIX}git-app`,
          environmentId: project.defaultEnvironmentId,
        });
        left.applicationId = application.applicationId;
        yield* Dokploy.application.saveApplicationGiteaProvider({
          applicationId: application.applicationId,
          giteaId: connection.giteaId,
          giteaOwner: "alchemy-test-gitea",
          giteaRepository: `${TEST_PREFIX}repo`,
          giteaBranch: "main",
          giteaBuildPath: "/",
          enableSubmodules: false,
          watchPaths: [],
        } as never);
        const inUse = yield* failure(stack.deploy(base));
        expect(inUse).toMatchObject({
          _tag: "Dokploy.GitConnectionInUse",
          gitProviderId: connection.gitProviderId,
          applicationIds: [application.applicationId],
          composeIds: [],
        });
        expect((yield* GitProviderApi.oneGitea(connection.giteaId)).giteaId).toBe(
          connection.giteaId,
        );

        // Without the application, the delete goes ahead and a read confirms it.
        yield* ApplicationApi.remove(application.applicationId);
        delete left.applicationId;
        yield* stack.deploy(base);
        const gone = yield* failure(GitProviderApi.oneGitea(connection.giteaId));
        expect(gone).toMatchObject({ _tag: "Dokploy.GitConnectionNotFound" });
        yield* stack.destroy();
        expect(yield* connectionsOf(stack)).toEqual([]);
      }).pipe(Effect.ensuring(removeLeft(stack, left)));
    }),
  { timeout: 600_000 },
);

test.provider(
  "creates, updates, replaces and deletes GitLab and Bitbucket connections with made-up values",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const gitlab = (url: string, groupName?: string) =>
        GitLabConnection("GitLab", {
          url,
          applicationId: `${TEST_PREFIX}gitlab-app`,
          secret: Redacted.make(`${TEST_PREFIX}gitlab-secret`),
          redirectUri: "http://alchemy-test-dokploy.invalid/api/providers/gitlab/callback",
          groupName,
        });
      const bitbucket = (workspace?: string) =>
        BitbucketConnection("Bitbucket", {
          username: `${TEST_PREFIX}bitbucket`,
          email: "alchemy-test@example.invalid",
          workspace,
          auth: { apiToken: Redacted.make(`${TEST_PREFIX}bitbucket-token`) },
        });
      const both = (url: string, group?: string, workspace?: string) =>
        Effect.all({ gitlab: gitlab(url, group), bitbucket: bitbucket(workspace) });
      const left: Left = { connections: [] };
      yield* Effect.gen(function* () {
        const first = "https://alchemy-test-gitlab.invalid";
        const created = yield* stack.deploy(both(first));
        recordConnections(left, created.gitlab, created.bitbucket);
        expect(yield* GitProviderApi.oneGitLab(created.gitlab.gitlabId)).toMatchObject({
          gitlabUrl: first,
          groupName: "",
          hasAccessToken: false,
          gitProvider: { name: created.gitlab.markerValue },
        });
        expect(created.gitlab.configured).toBe(false);
        expect(yield* GitProviderApi.oneBitbucket(created.bitbucket.bitbucketId)).toMatchObject({
          bitbucketWorkspaceName: null,
          gitProvider: { name: created.bitbucket.markerValue },
        });

        // A group and a workspace are written in place.
        const updated = yield* stack.deploy(both(first, `${TEST_PREFIX}group`, "alchemy-test"));
        expect(updated.gitlab.gitlabId).toBe(created.gitlab.gitlabId);
        expect(updated.bitbucket.bitbucketId).toBe(created.bitbucket.bitbucketId);
        expect((yield* GitProviderApi.oneGitLab(created.gitlab.gitlabId)).groupName).toBe(
          `${TEST_PREFIX}group`,
        );
        expect(
          (yield* GitProviderApi.oneBitbucket(created.bitbucket.bitbucketId))
            .bitbucketWorkspaceName,
        ).toBe("alchemy-test");

        // Another GitLab URL replaces the connection, and the old one goes.
        const second = "https://alchemy-test-gitlab-moved.invalid";
        const replaced = yield* stack.deploy(both(second, `${TEST_PREFIX}group`, "alchemy-test"));
        recordConnections(left, replaced.gitlab);
        expect(replaced.gitlab.gitlabId).not.toBe(created.gitlab.gitlabId);
        expect(yield* failure(GitProviderApi.oneGitLab(created.gitlab.gitlabId))).toMatchObject({
          _tag: "Dokploy.GitConnectionNotFound",
        });
        expect((yield* GitProviderApi.oneGitLab(replaced.gitlab.gitlabId)).gitlabUrl).toBe(second);

        yield* stack.destroy();
        expect(yield* connectionsOf(stack)).toEqual([]);
      }).pipe(Effect.ensuring(removeLeft(stack, left)));
    }),
  { timeout: 300_000 },
);
