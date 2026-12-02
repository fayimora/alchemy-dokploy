import { expect } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import * as NotificationApi from "../../src/api/notification.ts";
import { Application } from "../../src/Application.ts";
import {
  Notification,
  NotificationProvider,
  type NotificationProps,
} from "../../src/Notification.ts";
import { Project } from "../../src/Project.ts";
import { providers } from "../../src/Providers.ts";
import { failureTag, guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import { awaitMessages, awaitNtfy, Ntfy, ntfyAlias, ntfyUrl, readTopic } from "./ntfy.ts";

const { test } = liveTest({
  providers: NotificationProvider().pipe(Layer.provideMerge(providers())) as never,
});

const WHOAMI = "traefik/whoami:v1.11";
const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;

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
        name: `${TEST_PREFIX}notify-web`,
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
      const ntfyMessages = yield* awaitMessages(`${topic}-ntfy`, 0);
      expect(ntfyMessages.map((message) => message.title)).toEqual(["Build Success"]);
      const customMessages = yield* awaitMessages(`${topic}-custom`, 0);
      expect(customMessages).toHaveLength(1);
      expect(customMessages[0]!.body).toContain('"title":"Build Success"');

      // appDeploy goes off in a deploy of its own, which leaves the application as it is.
      const off = { ...quiet, events: { appBuildError: true }, run: "1" };
      const updated = yield* stack.deploy(declared(alias, topic, off));
      expect(updated.deploys.notificationId).toBe(first.deploys.notificationId);
      expect((yield* NotificationApi.one(first.deploys.notificationId)).appDeploy).toBe(false);
      expect(yield* readTopic(`${topic}-custom`)).toHaveLength(1);

      // Then the next deploy of the application reaches only the custom endpoint.
      const redeployed = { ...off, run: "2" };
      yield* stack.deploy(declared(alias, topic, redeployed));
      expect(yield* awaitMessages(`${topic}-custom`, 1)).toHaveLength(2);
      yield* Effect.sleep("5 seconds");
      expect(yield* readTopic(`${topic}-ntfy`)).toHaveLength(1);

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
