import { expect } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as NotificationApi from "../../src/api/notification.ts";
import { Application } from "../../src/Application.ts";
import { Notification, type NotificationProps } from "../../src/Notification.ts";
import { Project } from "../../src/Project.ts";
import {
  failure,
  failureTag,
  guardResolvedCredentials,
  liveTest,
  since032,
  TEST_PREFIX,
} from "./helpers.ts";
import { awaitNtfy, Ntfy, ntfyAlias, ntfyUrl, readTopic } from "./ntfy.ts";

const { test } = liveTest();

const WHOAMI = "traefik/whoami:v1.11";
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const WEB = `${TEST_PREFIX}notify-web`;

/**
 * The messages on `topic` that report `Web`. Dokploy reports a Compose
 * deploy to every appDeploy notification too, so the ntfy Compose's own
 * deploy also reaches the topics when the server answers in time.
 */
const webMessages = (topic: string) =>
  Effect.map(readTopic(topic), (messages) =>
    messages.filter((message) => message.body.includes(WEB)),
  );

/** {@link webMessages} once there are more than `count`, or what there is after 30 seconds. */
const awaitWebMessages = (topic: string, count: number) =>
  Effect.gen(function* () {
    for (let waited = 0; ; waited += 1) {
      const messages = yield* webMessages(topic);
      if (messages.length > count || waited >= 30) return messages;
      yield* Effect.sleep("1 second");
    }
  });

interface Declared {
  /** The events of `Deploys`, an ntfy channel. */
  readonly events: NotificationProps["events"];
  /** Whether `Hook` posts to ntfy as a custom endpoint, or is an ntfy channel itself. */
  readonly hookType: "custom" | "ntfy";
  /** Each value deploys the application again; none declares no application. */
  readonly run?: string;
}

/**
 * The project, the ntfy server, the notifications `Deploys` and `Hook` on
 * its topics, and, with `run`, a whoami application whose deploys they
 * report.
 */
const declared = (alias: string, topic: string, change: Declared) =>
  Effect.gen(function* () {
    const project = yield* Project("NotifyProject", { name: `${TEST_PREFIX}notify-project` });
    yield* Ntfy(project.defaultEnvironmentId, alias);
    const deploys = yield* Notification("Deploys", {
      events: change.events,
      channel: { type: "ntfy", serverUrl: ntfyUrl(alias), topic: `${topic}-ntfy` },
    });
    const hook = yield* Notification("Hook", {
      events: { appDeploy: true },
      channel:
        change.hookType === "custom"
          ? {
              type: "custom",
              endpoint: Redacted.make(`${ntfyUrl(alias)}/${topic}-custom`),
              headers: Redacted.make({ "X-Alchemy-Test": "alchemy-test-header" }),
            }
          : { type: "ntfy", serverUrl: ntfyUrl(alias), topic: `${topic}-hook` },
    });
    if (change.run !== undefined) {
      yield* Application("Web", {
        name: WEB,
        environmentId: project.defaultEnvironmentId,
        source: { type: "docker", image: WHOAMI },
        env: { RUN: change.run },
        rollout,
      });
    }
    return { deploys, hook };
  });

const missing = (notificationId: string) => failureTag(NotificationApi.one(notificationId));

test.provider(
  "reports deploys to ntfy and a custom endpoint, follows updates and is removed on destroy",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const alias = ntfyAlias();
      const topic = alias;
      const quiet = {
        events: { appDeploy: true, appBuildError: true },
        hookType: "custom",
      } as const;
      const first = yield* stack.deploy(declared(alias, topic, quiet));
      yield* awaitNtfy;
      const live = yield* NotificationApi.one(first.deploys.notificationId);
      expect(live).toMatchObject({
        name: first.deploys.markerValue,
        notificationType: "ntfy",
        appDeploy: true,
        appBuildError: true,
        databaseBackup: false,
        serverThreshold: false,
        ntfy: { topic: `${topic}-ntfy`, priority: 3 },
      });
      expect((yield* NotificationApi.one(first.hook.notificationId)).name).toBe(
        first.hook.markerValue,
      );

      // A deploy of the application reaches both channels.
      yield* stack.deploy(declared(alias, topic, { ...quiet, run: "1" }));
      const ntfyMessages = yield* awaitWebMessages(`${topic}-ntfy`, 0);
      expect(ntfyMessages.map((message) => message.title)).toEqual(["Build Success"]);
      const customMessages = yield* awaitWebMessages(`${topic}-custom`, 0);
      expect(customMessages).toHaveLength(1);
      expect(customMessages[0]!.body).toContain('"title":"Build Success"');

      // appDeploy goes off in a deploy of its own, which leaves the application as it is.
      const off = { ...quiet, events: { appBuildError: true }, run: "1" };
      const updated = yield* stack.deploy(declared(alias, topic, off));
      expect(updated.deploys.notificationId).toBe(first.deploys.notificationId);
      expect((yield* NotificationApi.one(first.deploys.notificationId)).appDeploy).toBe(false);
      expect(yield* webMessages(`${topic}-custom`)).toHaveLength(1);

      // Then the next deploy of the application reaches only the custom endpoint.
      const redeployed = { ...off, run: "2" };
      yield* stack.deploy(declared(alias, topic, redeployed));
      expect(yield* awaitWebMessages(`${topic}-custom`, 1)).toHaveLength(2);
      yield* Effect.sleep("5 seconds");
      expect(yield* webMessages(`${topic}-ntfy`)).toHaveLength(1);

      // Another channel type is a new notification; the old one is removed.
      const moved = yield* stack.deploy(
        declared(alias, topic, { ...redeployed, hookType: "ntfy" }),
      );
      expect(moved.hook.notificationId).not.toBe(first.hook.notificationId);
      expect(yield* missing(first.hook.notificationId)).toBe("Dokploy.NotificationNotFound");
      expect((yield* NotificationApi.one(moved.hook.notificationId)).notificationType).toBe("ntfy");

      yield* stack.destroy();
      expect(yield* missing(moved.deploys.notificationId)).toBe("Dokploy.NotificationNotFound");
      expect(yield* missing(moved.hook.notificationId)).toBe("Dokploy.NotificationNotFound");
    }),
  { timeout: 600_000 },
);

/**
 * A project `In` and a project `Out`, the ntfy server in `Out`, and a
 * notification of deploys. `apps` adds a whoami application to each
 * project; `scoped` limits the notification to `In`, or to `ids`.
 */
const twoProjects = (
  alias: string,
  change: {
    readonly scoped: boolean;
    readonly apps?: boolean;
    readonly ids?: ReadonlyArray<string>;
  },
) =>
  Effect.gen(function* () {
    const inside = yield* Project("In", { name: `${TEST_PREFIX}notify-in` });
    const outside = yield* Project("Out", { name: `${TEST_PREFIX}notify-out` });
    yield* Ntfy(outside.defaultEnvironmentId, alias);
    const alerts = yield* Notification("Scoped", {
      events: { appDeploy: true },
      channel: { type: "ntfy", serverUrl: ntfyUrl(alias), topic: `${alias}-scoped` },
      ...(change.scoped ? { projectIds: change.ids ?? [inside.projectId] } : {}),
    });
    if (change.apps === true) {
      for (const [id, project] of [
        ["OutWeb", outside],
        ["InWeb", inside],
      ] as const) {
        yield* Application(id, {
          name: `${WEB}-${id}`,
          environmentId: project.defaultEnvironmentId,
          source: { type: "docker", image: WHOAMI },
          rollout,
        });
      }
    }
    return { alerts, inside, outside };
  });

test.provider(
  "reports only the declared projects, refuses an unknown one and clears the scope",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const alias = ntfyAlias();
      if (!(yield* since032)) {
        const error = yield* failure(stack.deploy(twoProjects(alias, { scoped: true })));
        expect(error).toMatchObject({ _tag: "Dokploy.DokployReleaseRequired" });
        yield* stack.destroy();
        return;
      }
      const first = yield* stack.deploy(twoProjects(alias, { scoped: true }));
      yield* awaitNtfy;
      const live = NotificationApi.one(first.alerts.notificationId);
      expect(first.alerts.projectIds).toEqual([first.inside.projectId]);
      expect((yield* live).projectIds).toEqual([first.inside.projectId]);

      yield* stack.deploy(twoProjects(alias, { scoped: true, apps: true }));
      const messages = yield* awaitWebMessages(`${alias}-scoped`, 0);
      yield* Effect.sleep("5 seconds");
      expect(messages).toHaveLength(1);
      const all = yield* webMessages(`${alias}-scoped`);
      expect(all.map((message) => message.body.includes(`${WEB}-InWeb`))).toEqual([true]);

      // A mix of a known and an unknown project is refused before any write.
      const ids = [first.inside.projectId, "alchemy-test-no-project"];
      const refused = yield* failure(
        stack.deploy(twoProjects(alias, { scoped: true, apps: true, ids })),
      );
      expect(refused).toMatchObject({
        _tag: "Dokploy.NotificationProjectsNotFound",
        projectIds: ["alchemy-test-no-project"],
      });
      expect((yield* live).projectIds).toEqual([first.inside.projectId]);

      const cleared = yield* stack.deploy(twoProjects(alias, { scoped: false, apps: true }));
      expect(cleared.alerts).not.toHaveProperty("projectIds");
      expect((yield* live).projectIds).toBeNull();
      yield* stack.destroy();
    }),
  { timeout: 600_000 },
);
