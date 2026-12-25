import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Logger, Redacted, References } from "effect";
import { CHANNEL_TYPES, EVENTS, type ChannelType } from "../src/api/notification.ts";
import {
  HIDDEN_URL,
  PLACEHOLDER_TOKEN,
  PLACEHOLDER_URL,
  type NotificationChannel,
} from "../src/internal/NotificationChannels.ts";
import { Target } from "../src/internal/Target.ts";
import { workloadMarker } from "../src/internal/WorkloadMarker.ts";
import {
  checkProps,
  Notification,
  NotificationProvider,
  type NotificationAttributes,
  type NotificationProps,
} from "../src/Notification.ts";
import { Providers } from "../src/Providers.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakeNotification, lost, NOTIFY_CANARY, type Intercept } from "./fakeNotification.ts";
import { EMPTY } from "./fakeReferences.ts";
import { diffArgs, inPlan, providerOf, stamp } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exported, recordingLogger, recordingTracer, telemetryDebug } from "./telemetry.ts";

// The Notification provider driven by the Alchemy engine, against a fake
// Dokploy that keeps notifications and their channel rows in memory and
// answers every read with the channel's secrets, as Dokploy does.

const fake = fakeNotification();

const layer = (dokploy: { readonly layer: Layer.Layer<any> } = fake) =>
  Layer.effect(Providers, Provider.collection([Notification])).pipe(
    Layer.provide(NotificationProvider()),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
  );

const { test } = Test.make({ providers: layer() as never });

/** In every secret the props declare; never in attributes, errors, logs or spans. */
const CANARY = "alchemy-test-prop-canary-3b8e";

/** In a server URL's password that only the live row holds, never the declaration. */
const LIVE_CANARY = "alchemy-test-live-canary-9c41";

const secret = (label: string) => Redacted.make(`${label}-${CANARY}`);
const hook = (label: string) => Redacted.make(`https://${label}.alchemy-test.invalid/${CANARY}`);

/** A channel of each type, every field set. */
const CHANNELS: { readonly [T in ChannelType]: Extract<NotificationChannel, { type: T }> } = {
  slack: { type: "slack", webhookUrl: hook("slack"), channel: "#alchemy-test" },
  telegram: { type: "telegram", botToken: secret("bot"), chatId: "-100", messageThreadId: "7" },
  discord: { type: "discord", webhookUrl: hook("discord"), decoration: false },
  email: {
    type: "email",
    smtpServer: "smtp.alchemy-test.invalid",
    smtpPort: 2525,
    username: "alchemy-test",
    password: secret("password"),
    fromAddress: "from@alchemy-test.invalid",
    toAddresses: ["to@alchemy-test.invalid"],
  },
  resend: {
    type: "resend",
    apiKey: secret("key"),
    fromAddress: "from@alchemy-test.invalid",
    toAddresses: ["to@alchemy-test.invalid"],
  },
  gotify: {
    type: "gotify",
    serverUrl: "https://gotify.alchemy-test.invalid",
    appToken: secret("gotify"),
    priority: 7,
    decoration: false,
  },
  ntfy: {
    type: "ntfy",
    serverUrl: "https://ntfy.alchemy-test.invalid",
    topic: "alchemy-test",
    accessToken: secret("ntfy"),
    priority: 4,
  },
  mattermost: {
    type: "mattermost",
    webhookUrl: hook("mattermost"),
    channel: "alchemy-test",
    username: "alchemy-test",
  },
  pushover: {
    type: "pushover",
    userKey: secret("user"),
    apiToken: secret("api"),
    priority: 2,
    retry: 60,
    expire: 600,
  },
  custom: {
    type: "custom",
    endpoint: hook("custom"),
    headers: Redacted.make({ Authorization: `Bearer ${CANARY}` }),
  },
  lark: { type: "lark", webhookUrl: hook("lark") },
  teams: { type: "teams", webhookUrl: hook("teams") },
};

/** The request fields of a channel, secrets unwrapped. */
const sent = (channel: NotificationChannel) =>
  Object.fromEntries(
    Object.entries(channel)
      .filter(([key]) => key !== "type")
      .map(([key, value]) => [key, Redacted.isRedacted(value) ? Redacted.value(value) : value]),
  );

const ntfy = (change: Partial<typeof CHANNELS.ntfy> = {}) => ({ ...CHANNELS.ntfy, ...change });

const props = (change: Partial<NotificationProps> = {}): NotificationProps => ({
  events: { appDeploy: true },
  channel: ntfy(),
  ...change,
});

const declare = (change: Partial<NotificationProps> = {}) => Notification("Alerts", props(change));

type Row = { readonly status: string; readonly attr: any; readonly props: unknown };

/** The state row of `Alerts`. */
const recorded = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({
      stack: stack.name,
      stage: stack.stage,
      fqn: "Alerts",
    })) as unknown as Row | undefined;
  });

const markerOf = (stack: ScratchStack, notificationId = "n1") =>
  workloadMarker(
    { stack: stack.name, stage: stack.stage, logicalId: "Alerts" },
    "created",
    notificationId,
  );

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

/** The error the delete of `Alerts` failed with, out of the engine's `DestroyError`. */
const destroyFailure = (stack: ScratchStack) =>
  Effect.map(
    Effect.flip(stack.destroy()),
    (error: any) => Cause.squash(error.failures[0].cause) as any,
  );

const capitalized = (type: ChannelType) => `${type[0]!.toUpperCase()}${type.slice(1)}`;

const TOKEN = /^alchemy-create-attempt\/v1\/[0-9a-f-]{36}$/;
const attemptOf = (token: string) => `alchemy-create-attempt/v1/${token}`;

const silent = Object.fromEntries(EVENTS.map((event) => [event, false]));

describe("Notification of each channel type", () => {
  for (const type of CHANNEL_TYPES) {
    test.provider(
      `creates a silent ${type} notification, writes it whole, scrubs it on destroy`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          const channel = CHANNELS[type];
          const alerts = yield* stack.deploy(declare({ channel }));
          const procedure = capitalized(type);
          expect(fake.writes()).toEqual([
            `notification.create${procedure}`,
            `notification.update${procedure}`,
          ]);
          const [create] = fake.bodies(`notification.create${procedure}`);
          expect(create.name).toMatch(TOKEN);
          expect(create).toMatchObject({ ...silent, ...sent(channel) });
          expect(fake.bodies(`notification.update${procedure}`)).toEqual([
            {
              notificationId: "n1",
              [`${type}Id`]: `${type}-n1`,
              name: markerOf(stack),
              ...silent,
              appDeploy: true,
              ...sent(channel),
            },
          ]);
          expect(alerts).toMatchObject({
            notificationId: "n1",
            type,
            channelId: `${type}-n1`,
            events: { appDeploy: true, appBuildError: false },
            markerValue: markerOf(stack),
            target: stamp,
          });
          expect(JSON.stringify(alerts)).not.toContain(CANARY);

          yield* stack.destroy();
          const scrub = fake.bodies(`notification.update${procedure}`).at(-1);
          expect(scrub).toMatchObject({ notificationId: "n1", name: markerOf(stack), ...silent });
          expect(JSON.stringify(scrub)).not.toContain(CANARY);
          expect(fake.writes().slice(2)).toEqual([
            `notification.update${procedure}`,
            "notification.remove",
          ]);
          expect(fake.notifications.size).toBe(0);
          // Dokploy keeps the channel row; it holds placeholders only.
          const left = fake.channels.get(`${type}-n1`)!;
          expect(JSON.stringify(left)).not.toContain(CANARY);
          for (const [key, value] of Object.entries(sent(channel))) {
            if (Redacted.isRedacted((channel as any)[key])) {
              expect([PLACEHOLDER_URL, PLACEHOLDER_TOKEN, {}, null]).toContainEqual(
                left[key] ?? null,
              );
            } else {
              expect(left[key]).toEqual(value);
            }
          }
        }),
    );
  }

  test.provider("writes the default or the clear value of each optional field left out", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const cases: ReadonlyArray<[NotificationChannel, Record<string, unknown>]> = [
        [{ type: "slack", webhookUrl: hook("slack") }, { channel: "" }],
        [{ type: "telegram", botToken: secret("bot"), chatId: "-1" }, { messageThreadId: "" }],
        [{ type: "discord", webhookUrl: hook("discord") }, { decoration: true }],
        [
          { type: "gotify", serverUrl: "https://g.invalid", appToken: secret("g") },
          { priority: 5, decoration: true },
        ],
        [
          { type: "mattermost", webhookUrl: hook("mm") },
          { channel: "", username: "" },
        ],
        [
          { type: "pushover", userKey: secret("u"), apiToken: secret("a") },
          { priority: 0, retry: null, expire: null },
        ],
        [{ type: "custom", endpoint: hook("custom") }, { headers: {} }],
      ];
      for (const [channel, expected] of cases) {
        yield* stack.deploy(declare({ channel }));
        const update = fake.bodies(`notification.update${capitalized(channel.type)}`).at(-1);
        expect(update).toMatchObject(expected);
      }
    }),
  );
});

describe("Notification updates", () => {
  test.provider(
    "sends the ntfy token as declared with every write, and none once dropped",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        yield* stack.deploy(declare());
        yield* stack.deploy(declare({ events: { appDeploy: true, appBuildError: true } }));
        const updates = fake.bodies("notification.updateNtfy");
        expect(updates.map((body) => body.accessToken)).toEqual([
          `ntfy-${CANARY}`,
          `ntfy-${CANARY}`,
        ]);
        expect(fake.channels.get("ntfy-n1")!.accessToken).toBe(`ntfy-${CANARY}`);
        const { accessToken: _, ...tokenless } = ntfy();
        yield* stack.deploy(declare({ channel: tokenless as never }));
        expect(fake.bodies("notification.updateNtfy").at(-1)).not.toHaveProperty("accessToken");
        expect(fake.channels.get("ntfy-n1")!.accessToken).toBeNull();
      }),
  );

  test.provider("writes nothing for unchanged props, and writes a changed secret", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      yield* stack.deploy(declare());
      expect(fake.writes()).toHaveLength(2);
      yield* stack.deploy(declare({ channel: ntfy({ accessToken: secret("rotated") }) }));
      expect(fake.writes()).toHaveLength(3);
      expect(fake.channels.get("ntfy-n1")!.accessToken).toBe(`rotated-${CANARY}`);
    }),
  );

  test.provider("writes back a switch or a field changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.appBuildError = true;
      yield* stack.deploy(declare());
      expect(fake.notifications.get("n1")!.appBuildError).toBe(false);
      fake.channels.get("ntfy-n1")!.topic = "theirs";
      yield* stack.deploy(declare());
      expect(fake.channels.get("ntfy-n1")!.topic).toBe("alchemy-test");
      expect(fake.writes()).toHaveLength(4);
    }),
  );

  test.provider("fails a write that does not read back as declared", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.updateNtfy", (_body, _url, real) => {
        const reply = real();
        fake.channels.get("ntfy-n1")!.priority = 1;
        fake.notifications.get("n1")!.serverThreshold = true;
        return reply;
      });
      const error = yield* Effect.flip(stack.deploy(declare({ channel: ntfy({ priority: 5 }) })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationWriteNotApplied",
        notificationId: "n1",
        fields: ["events.serverThreshold", "channel.priority"],
      });
    }),
  );

  test.provider("fails with the type mismatch Dokploy answers", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.updateNtfy", () => ({
        status: 401,
        body: {
          message: "You are not authorized to update this notification",
          code: "UNAUTHORIZED",
          data: { code: "UNAUTHORIZED", httpStatus: 401, path: "notification.updateNtfy" },
        },
      }));
      const error = yield* Effect.flip(stack.deploy(declare({ channel: ntfy({ priority: 5 }) })));
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationTypeMismatch", type: "ntfy" });
    }),
  );

  test.provider("makes a notification removed outside the stack again", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.delete("n1");
      const again = yield* stack.deploy(declare());
      expect(again.notificationId).toBe("n2");
    }),
  );

  test.provider("plans nothing while the list still shows a notification reported gone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.intercepts["notification.one"] = (_body, url, real) =>
        url.searchParams.get("notificationId") === "n1"
          ? {
              status: 404,
              body: {
                message: "Notification not found",
                code: "NOT_FOUND",
                data: { code: "NOT_FOUND", httpStatus: 404, path: "notification.one" },
              },
            }
          : real();
      const error = yield* Effect.flip(stack.deploy(declare()));
      delete fake.intercepts["notification.one"];
      expect(error).toMatchObject({
        _tag: "Dokploy.AbsenceNotConfirmed",
        object: "notification",
        id: "n1",
      });
      expect(fake.writes()).toHaveLength(2);
    }),
  );

  test.provider("writes nothing to a notification whose name changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.name = "theirs";
      const error = yield* Effect.flip(stack.deploy(declare({ channel: ntfy({ priority: 5 }) })));
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationOwnershipChanged", reason: "name" });
      expect(fake.writes()).toHaveLength(2);
    }),
  );

  test.provider("writes nothing to a notification whose channel row changed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const row = fake.notifications.get("n1")!;
      fake.channels.set("ntfy-other", fake.channels.get("ntfy-n1")!);
      row.ntfyId = "ntfy-other";
      const error = yield* Effect.flip(stack.deploy(declare({ channel: ntfy({ priority: 5 }) })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationOwnershipChanged",
        reason: "channel",
      });
      expect(fake.writes()).toHaveLength(2);
    }),
  );
});

describe("Notification interruptions", () => {
  test.provider("keeps the token in state before the create is sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const atSend: Array<Row | undefined> = [];
      once(
        "notification.createNtfy",
        () =>
          Effect.map(recorded(stack), (row) => {
            atSend.push(row);
            return lost;
          }) as never,
      );
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error._tag).toBe("Dokploy.NotificationCreateUnconfirmed");
      const attr = (yield* recorded(stack))!.attr;
      expect(atSend).toEqual([expect.objectContaining({ attr })]);
      expect(attr).toMatchObject({ type: "ntfy", target: stamp });
      expect(attr.notificationId).toBeUndefined();
      expect(attemptOf(attr.attempt)).toMatch(TOKEN);
      expect(fake.notifications.size).toBe(0);
      const alerts = yield* stack.deploy(declare());
      expect(fake.bodies("notification.createNtfy").map((body) => body.name)).toEqual([
        attemptOf(attr.attempt),
        attemptOf(attr.attempt),
      ]);
      expect(alerts.notificationId).toBe("n1");
    }),
  );

  test.provider("claims the silent notification a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", appliedThenLost);
      once("notification.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.notifications.get("n1")).toMatchObject(silent);
      const alerts = yield* stack.deploy(declare());
      expect(alerts.notificationId).toBe("n1");
      expect(fake.writes().filter((write) => write === "notification.createNtfy")).toHaveLength(1);
      expect(fake.notifications.get("n1")!.name).toBe(markerOf(stack));
    }),
  );

  test.provider("records the claimed notification before its marker replaces the token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", appliedThenLost);
      once("notification.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      expect((yield* recorded(stack))!.attr.notificationId).toBeUndefined();
      once("notification.updateNtfy", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      expect(fake.notifications.get("n1")!.name).toBe(markerOf(stack));
      expect((yield* recorded(stack))!.attr.notificationId).toBe("n1");
      const alerts = yield* stack.deploy(declare());
      expect(alerts.notificationId).toBe("n1");
      expect([...fake.notifications.keys()]).toEqual(["n1"]);
    }),
  );

  test.provider("claims the row of a create that answered with an error", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", appliedThenLost);
      const alerts = yield* stack.deploy(declare());
      expect(alerts.notificationId).toBe("n1");
      expect(fake.notifications.size).toBe(1);
    }),
  );

  test.provider("fails a create that answered and made nothing, and retries its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", () => EMPTY);
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationCreateUnconfirmed", fqn: "Alerts" });
      const token = (yield* recorded(stack))!.attr.attempt;
      yield* stack.deploy(declare());
      expect(fake.bodies("notification.createNtfy").at(-1).name).toBe(attemptOf(token));
    }),
  );

  test.provider("claims nothing when two rows hold its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", (_body, _url, real) => {
        real();
        return real();
      });
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationOwnershipAmbiguous",
        notificationIds: ["n2", "n1"],
      });
      expect([...fake.notifications.values()].map((row) => row.name)).toEqual([
        expect.stringMatching(TOKEN),
        expect.stringMatching(TOKEN),
      ]);
    }),
  );

  test.provider("never claims a notification of another type, or by its name", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const token = attemptOf((yield* recorded(stack))!.attr.attempt);
      fake.addNotification("gotify", "theirs", { name: token });
      fake.addNotification("ntfy", "named", { name: "Alerts" });
      const alerts = yield* stack.deploy(declare());
      expect(alerts.notificationId).toBe("n1");
      expect(fake.notifications.get("theirs")!.name).toBe(token);
      expect(fake.notifications.get("named")!.name).toBe("Alerts");
    }),
  );

  test.provider("scrubs and removes a late duplicate of its create", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      const token = attemptOf((yield* recorded(stack))!.attr.attempt);
      const alerts = yield* stack.deploy(declare());
      expect(alerts.attempt).toBeDefined();
      // The lost create lands after the retry made its own.
      fake.addNotification("ntfy", "late", { name: token }, sent(ntfy()));
      fake.addNotification("ntfy", "loud", { name: token, appDeploy: true }, sent(ntfy()));
      yield* stack.deploy(declare());
      expect(fake.notifications.has("late")).toBe(false);
      expect(JSON.stringify(fake.channels.get("ntfy-late"))).not.toContain(CANARY);
      // One with an event on was changed since: it is not this create's.
      expect(fake.notifications.has("loud")).toBe(true);
      expect(fake.notifications.has("n1")).toBe(true);
    }),
  );

  test.provider("destroys the notification a lost create made, by its token", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.createNtfy", appliedThenLost);
      once("notification.all", () => ok([]));
      yield* Effect.flip(stack.deploy(declare()));
      yield* stack.destroy();
      expect(fake.notifications.size).toBe(0);
      expect(JSON.stringify(fake.channels.get("ntfy-n1"))).not.toContain(CANARY);
    }),
  );

  test.provider("finishes a notification whose marker write answer was lost", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      once("notification.updateNtfy", appliedThenLost);
      yield* Effect.flip(stack.deploy(declare()));
      const alerts = yield* stack.deploy(declare());
      expect(alerts.markerValue).toBe(markerOf(stack));
      expect(fake.writes()).toEqual([
        "notification.createNtfy",
        "notification.updateNtfy",
        "notification.updateNtfy",
      ]);
    }),
  );
});

describe("Notification drift repair", () => {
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

  test.provider("detects and repairs a switch and a field changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      expect((yield* detect(stack)).resources.Alerts).toMatchObject({ action: "unchanged" });
      fake.notifications.get("n1")!.appDeploy = false;
      fake.channels.get("ntfy-n1")!.topic = "theirs";
      expect((yield* detect(stack)).resources.Alerts).toMatchObject({
        action: "drifted",
        attr: { events: { appDeploy: false }, settings: { topic: "theirs" } },
      });
      expect(fake.writes()).toHaveLength(2);
      expect((yield* repair(stack)).resources.Alerts).toMatchObject({ action: "repaired" });
      expect(fake.notifications.get("n1")!.appDeploy).toBe(true);
      expect(fake.channels.get("ntfy-n1")!.topic).toBe("alchemy-test");
      expect((yield* recorded(stack))!.attr).toMatchObject({
        markerValue: markerOf(stack),
        events: { appDeploy: true },
        settings: { topic: "alchemy-test" },
      });
      expect((yield* detect(stack)).resources.Alerts).toMatchObject({ action: "unchanged" });
    }),
  );

  test.provider("detects and repairs a scope changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      fake.upgrade();
      yield* stack.deploy(declare({ projectIds: ["p1"] }));
      expect((yield* detect(stack)).resources.Alerts?.action).toBe("unchanged");
      for (const changed of [null, ["other"]]) {
        fake.notifications.get("n1")!.projectIds = changed;
        expect((yield* detect(stack)).resources.Alerts?.action).toBe("drifted");
        yield* repair(stack);
        expect(fake.notifications.get("n1")!.projectIds).toEqual(["p1"]);
      }
    }),
  );

  test.provider("detects and repairs the server threshold switch turned on alone", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.serverThreshold = true;
      expect((yield* detect(stack)).resources.Alerts).toMatchObject({
        action: "drifted",
        attr: { events: { appDeploy: true, serverThreshold: true } },
      });
      expect(fake.writes()).toHaveLength(2);
      expect((yield* repair(stack)).resources.Alerts).toMatchObject({ action: "repaired" });
      expect(fake.notifications.get("n1")!.serverThreshold).toBe(false);
      expect((yield* detect(stack)).resources.Alerts).toMatchObject({ action: "unchanged" });
    }),
  );

  test.provider("reports a notification whose channel row changed, and writes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.channels.set("ntfy-other", fake.channels.get("ntfy-n1")!);
      fake.notifications.get("n1")!.ntfyId = "ntfy-other";
      for (const run of [detect, repair]) {
        const error: any = yield* Effect.flip(run(stack));
        expect(error.cause).toMatchObject({
          _tag: "Dokploy.NotificationOwnershipChanged",
          reason: "channel",
        });
      }
      expect(fake.writes()).toHaveLength(2);
    }),
  );

  test.provider("hides a live server URL with a password, and repairs it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.channels.get("ntfy-n1")!.serverUrl =
        `https://alchemy-test:${LIVE_CANARY}@ntfy.alchemy-test.invalid`;
      const detected = yield* detect(stack);
      expect(detected.resources.Alerts).toMatchObject({
        action: "drifted",
        attr: { settings: { serverUrl: HIDDEN_URL } },
      });
      expect(JSON.stringify(detected)).not.toContain(LIVE_CANARY);
      const repaired = yield* repair(stack);
      expect(repaired.resources.Alerts).toMatchObject({ action: "repaired" });
      expect(JSON.stringify(repaired)).not.toContain(LIVE_CANARY);
      expect(fake.channels.get("ntfy-n1")!.serverUrl).toBe("https://ntfy.alchemy-test.invalid");
      expect(JSON.stringify(State.encodeState((yield* recorded(stack))!))).not.toContain(
        LIVE_CANARY,
      );
    }),
  );

  test.provider("reports a notification whose name changed, and writes nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.name = "theirs";
      fake.notifications.get("n1")!.appDeploy = false;
      const error: any = yield* Effect.flip(repair(stack));
      expect(error.cause).toMatchObject({
        _tag: "Dokploy.NotificationOwnershipChanged",
        reason: "name",
      });
      expect(fake.writes()).toHaveLength(2);
    }),
  );

  test.provider("recreates nothing it cannot record, so a deploy makes one notification", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.delete("n1");
      const error: any = yield* Effect.flip(repair(stack));
      expect(error._tag).toBe("DriftResourceError");
      expect(error.cause).toMatchObject({ _tag: "Dokploy.NotificationRepairNeedsDeploy" });
      expect(fake.writes()).toEqual(["notification.createNtfy", "notification.updateNtfy"]);
      const alerts = yield* stack.deploy(declare());
      expect(alerts.notificationId).toBe("n2");
    }),
  );
});

describe("Notification projectIds", () => {
  /** A Dokploy v0.32.0 with projects p1, p2 and p3. */
  const upgraded = () => {
    fake.reset();
    fake.upgrade();
    fake.serviceState.projects = ["p2", "p3"];
  };
  const scopeOf = () => fake.notifications.get("n1")!.projectIds;

  for (const type of CHANNEL_TYPES) {
    test.provider(`limits a ${type} notification, changes the scope and clears it`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        const channel = CHANNELS[type];
        const alerts = yield* stack.deploy(declare({ channel, projectIds: ["p2", "p1"] }));
        expect(alerts.projectIds).toEqual(["p1", "p2"]);
        const update = `notification.update${capitalized(type)}`;
        expect(fake.bodies(update).at(-1).projectIds).toEqual(["p1", "p2"]);
        // The create sends every event off, so no scope yet.
        expect(fake.bodies(`notification.create${capitalized(type)}`)[0]).toMatchObject(silent);
        expect(scopeOf()).toEqual(["p1", "p2"]);

        yield* stack.deploy(declare({ channel, projectIds: ["p3"] }));
        expect(scopeOf()).toEqual(["p3"]);
        const all = yield* stack.deploy(declare({ channel }));
        expect(all).not.toHaveProperty("projectIds");
        expect(fake.bodies(update).at(-1).projectIds).toBeNull();
        expect(scopeOf()).toBeNull();
      }),
    );
  }

  test.provider("sees no change in another order or a repeat", (stack) =>
    Effect.gen(function* () {
      upgraded();
      yield* stack.deploy(declare({ projectIds: ["p1", "p2"] }));
      const writes = fake.writes();
      yield* stack.deploy(declare({ projectIds: ["p2", "p1", "p2"] }));
      fake.notifications.get("n1")!.projectIds = ["p2", "p1"];
      yield* stack.deploy(declare({ projectIds: ["p1", "p2"] }));
      expect(fake.writes()).toEqual(writes);
      // A secret that changes with the order is still written.
      const channel = ntfy({ accessToken: Redacted.make("next") });
      yield* stack.deploy(declare({ projectIds: ["p2", "p1"], channel }));
      expect(fake.writes()).toHaveLength(writes.length + 1);
    }),
  );

  test.provider("writes back a scope changed in the dashboard", (stack) =>
    Effect.gen(function* () {
      upgraded();
      yield* stack.deploy(declare({ projectIds: ["p1"] }));
      fake.notifications.get("n1")!.projectIds = null;
      yield* stack.deploy(declare({ projectIds: ["p1"] }));
      expect(scopeOf()).toEqual(["p1"]);
      // Without the prop, every project is what the declaration says.
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.projectIds = ["p2"];
      yield* stack.deploy(declare());
      expect(scopeOf()).toBeNull();
    }),
  );

  test.provider("refuses unknown projects before any write", (stack) =>
    Effect.gen(function* () {
      upgraded();
      const error = yield* Effect.flip(
        stack.deploy(declare({ projectIds: ["p1", "nope", "gone"] })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationProjectsNotFound",
        projectIds: ["gone", "nope"],
      });
      expect(error).not.toHaveProperty("notificationId");
      expect(error.message).toContain("gone, nope. Nothing was written.");
      expect(fake.writes()).toEqual([]);

      yield* stack.deploy(declare({ projectIds: ["p1"] }));
      const writes = fake.writes();
      yield* Effect.flip(stack.deploy(declare({ projectIds: ["p1", "nope"] })));
      expect(fake.writes()).toEqual(writes);
    }),
  );

  test.provider("names the projects Dokploy dropped when it could not check first", (stack) =>
    Effect.gen(function* () {
      upgraded();
      // Dokploy shows a member only its projects, so nothing is proved before.
      fake.serviceState.role = "member";
      const error = yield* Effect.flip(stack.deploy(declare({ projectIds: ["p1", "nope"] })));
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationProjectsNotFound",
        projectIds: ["nope"],
        notificationId: "n1",
      });
      expect(scopeOf()).toEqual(["p1"]);
      expect((yield* stack.deploy(declare({ projectIds: ["p1"] }))).projectIds).toEqual(["p1"]);
    }),
  );

  /** The types whose updates answer every failure with one text. */
  const HIDING: ReadonlyArray<ChannelType> = ["telegram", "discord", "email", "resend"];
  for (const type of CHANNEL_TYPES) {
    const hides = HIDING.includes(type);
    test.provider(
      `${hides ? "keeps the plain failure" : "names every id"} when Dokploy has none of them for a ${type} channel`,
      (stack) =>
        Effect.gen(function* () {
          upgraded();
          fake.serviceState.role = "member";
          const channel = CHANNELS[type];
          const error: any = yield* Effect.flip(
            stack.deploy(declare({ channel, projectIds: ["nope", "gone"] })),
          );
          // The silent row the create made is there, not written.
          expect(scopeOf()).toBeNull();
          expect(fake.notifications.get("n1")!.appBuildError).toBe(false);
          if (hides) {
            expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
            return;
          }
          expect(error).toMatchObject({
            _tag: "Dokploy.NotificationProjectsNotFound",
            projectIds: ["gone", "nope"],
            notificationId: "n1",
            refused: true,
          });
          expect(error.message).toContain("notification n1 was not changed");
          expect(error.message).not.toContain("Nothing was written");
        }),
    );
  }

  test.provider("keeps the id of a project deleted since", (stack) =>
    Effect.gen(function* () {
      upgraded();
      yield* stack.deploy(declare({ projectIds: ["p1", "p2"] }));
      fake.serviceState.projects = [];
      yield* stack.deploy(declare({ projectIds: ["p1", "p2"], events: { appBuildError: true } }));
      expect(scopeOf()).toEqual(["p1", "p2"]);
    }),
  );

  test.provider("refuses the scope before v0.32.0, with nothing sent", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(stack.deploy(declare({ projectIds: ["p1"] })));
      expect(error).toMatchObject({
        _tag: "Dokploy.DokployReleaseRequired",
        feature: "Notification projectIds",
        version: "v0.31.4",
        required: "v0.32.0",
      });
      expect(fake.writes()).toEqual([]);
      yield* stack.deploy(declare());
      const writes = fake.writes();
      expect(fake.bodies("notification.updateNtfy")[0]).not.toHaveProperty("projectIds");
      yield* Effect.flip(stack.deploy(declare({ projectIds: ["p1"] })));
      expect(fake.writes()).toEqual(writes);
    }),
  );

  test.provider("sees no drift in an upgrade to v0.32.0", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const before = yield* stack.deploy(declare());
      const writes = fake.writes();
      fake.upgrade();
      expect(yield* stack.deploy(declare())).toEqual(before);
      expect(fake.writes()).toEqual(writes);
    }),
  );

  for (const projectIds of [[], [""], "p1", [7]]) {
    test.provider(`refuses projectIds ${JSON.stringify(projectIds)}`, (stack) =>
      Effect.gen(function* () {
        upgraded();
        const error = yield* Effect.flip(
          stack.deploy(declare({ projectIds: projectIds as never })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.NotificationInvalidProps",
          field: "projectIds",
        });
        expect(fake.writes()).toEqual([]);
      }),
    );
  }
});

describe("Notification channel type changes", () => {
  test.provider("makes the new notification, then scrubs and removes the old one", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare({ channel: CHANNELS.custom }));
      const moved = yield* stack.deploy(declare());
      expect(moved).toMatchObject({ notificationId: "n2", type: "ntfy" });
      expect(fake.writes()).toEqual([
        "notification.createCustom",
        "notification.updateCustom",
        "notification.createNtfy",
        "notification.updateNtfy",
        "notification.updateCustom",
        "notification.remove",
      ]);
      expect([...fake.notifications.keys()]).toEqual(["n2"]);
      expect(JSON.stringify(fake.channels.get("custom-n1"))).not.toContain(CANARY);
    }),
  );

  test.provider("refuses at plan a type change under retain()", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare({ channel: CHANNELS.custom }));
      const error = yield* Effect.flip(stack.deploy(declare().pipe(RemovalPolicy.retain())));
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationUnsupported",
        reason: "retained",
        notificationId: "n1",
      });
      expect(fake.writes()).toEqual(["notification.createCustom", "notification.updateCustom"]);
      expect(yield* recorded(stack)).toMatchObject({ status: "created" });
    }),
  );

  test.provider("creates nothing while a retained old notification is still there", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare({ channel: CHANNELS.custom }));
      once("notification.remove", () => lost);
      yield* Effect.flip(stack.deploy(declare()));
      expect([...fake.notifications.keys()]).toEqual(["n1", "n2"]);
      const error = yield* Effect.flip(
        stack.deploy(declare({ channel: ntfy({ topic: "other" }) }).pipe(RemovalPolicy.retain())),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationUnsupported",
        reason: "retained",
        notificationId: "n1",
      });
      yield* stack.deploy(declare());
      expect([...fake.notifications.keys()]).toEqual(["n2"]);
    }),
  );

  test.provider("updates a retained notification of the same type", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare().pipe(RemovalPolicy.retain()));
      const alerts = yield* stack.deploy(
        declare({ channel: ntfy({ topic: "other" }) }).pipe(RemovalPolicy.retain()),
      );
      expect(alerts).toMatchObject({ notificationId: "n1", settings: { topic: "other" } });
    }),
  );
});

describe("Notification refusals before any write", () => {
  for (const [title, change, field] of [
    ["no event on", { events: { appDeploy: false } }, "events"],
    [
      "the server threshold event",
      { events: { serverThreshold: true } as never },
      "events.serverThreshold",
    ],
    ["an unknown event", { events: { appDeploy: true, other: true } as never }, "events.other"],
    ["an unknown channel type", { channel: { type: "sms" } as never }, "channel.type"],
    [
      "a secret that is not Redacted",
      { channel: ntfy({ accessToken: "plain" as never }) },
      "channel.accessToken",
    ],
    [
      "a webhook that is no URL",
      { channel: { type: "lark", webhookUrl: secret("x") } },
      "channel.webhookUrl",
    ],
    [
      "a webhook with a user name and password",
      {
        channel: {
          type: "lark",
          webhookUrl: Redacted.make(`https://alchemy-test:${CANARY}@lark.alchemy-test.invalid/`),
        },
      },
      "channel.webhookUrl",
    ],
    [
      "a custom endpoint with a user name",
      {
        channel: {
          type: "custom",
          endpoint: Redacted.make(`https://${CANARY}@alchemy-test.invalid/`),
        },
      },
      "channel.endpoint",
    ],
    [
      "a webhook that is not http or https",
      { channel: { type: "teams", webhookUrl: Redacted.make("ftp://alchemy-test.invalid/") } },
      "channel.webhookUrl",
    ],
    [
      "an ntfy server URL with a password",
      { channel: ntfy({ serverUrl: `https://alchemy-test:${CANARY}@ntfy.alchemy-test.invalid` }) },
      "channel.serverUrl",
    ],
    [
      "a Gotify server URL with a user name",
      {
        channel: {
          ...CHANNELS.gotify,
          serverUrl: `https://${CANARY}@gotify.alchemy-test.invalid`,
        },
      },
      "channel.serverUrl",
    ],
    ["a server URL that is no URL", { channel: ntfy({ serverUrl: "ntfy" }) }, "channel.serverUrl"],
    [
      "a field of another type",
      { channel: { ...CHANNELS.lark, topic: "x" } as never },
      "channel.topic",
    ],
    ["an empty required field", { channel: ntfy({ topic: " " }) }, "channel.topic"],
    ["a priority out of range", { channel: ntfy({ priority: 9 }) }, "channel.priority"],
    [
      "an emergency priority without retry",
      {
        channel: {
          type: "pushover",
          userKey: secret("u"),
          apiToken: secret("a"),
          priority: 2,
          expire: 60,
        },
      },
      "channel.retry",
    ],
    ["no addresses", { channel: { ...CHANNELS.resend, toAddresses: [] } }, "channel.toAddresses"],
    [
      "headers that are not strings",
      { channel: { ...CHANNELS.custom, headers: Redacted.make({ a: 1 } as never) } },
      "channel.headers",
    ],
    [
      "a header value with a line break",
      {
        channel: {
          ...CHANNELS.custom,
          headers: Redacted.make({ Authorization: `Bearer ${CANARY}\r\nX-Injected: 1` }),
        },
      },
      "channel.headers",
    ],
    [
      "a header value ending in a line break",
      {
        channel: {
          ...CHANNELS.custom,
          headers: Redacted.make({ Authorization: `Bearer ${CANARY}\n` }),
        },
      },
      "channel.headers",
    ],
    [
      "a header value with a character beyond Latin-1",
      {
        channel: {
          ...CHANNELS.custom,
          headers: Redacted.make({ Authorization: `${CANARY}\u2028` }),
        },
      },
      "channel.headers",
    ],
    [
      "an ntfy token with a line break",
      { channel: ntfy({ accessToken: Redacted.make(`${CANARY}\r\nX-Injected: 1`) }) },
      "channel.accessToken",
    ],
    [
      "a Gotify token ending in a line break",
      { channel: { ...CHANNELS.gotify, appToken: Redacted.make(`${CANARY}\n`) } },
      "channel.appToken",
    ],
    [
      "a Gotify token with a character beyond Latin-1",
      { channel: { ...CHANNELS.gotify, appToken: Redacted.make(`${CANARY}\u2028`) } },
      "channel.appToken",
    ],
    [
      "a header name that is no token",
      { channel: { ...CHANNELS.custom, headers: Redacted.make({ [`X ${CANARY}`]: "1" }) } },
      "channel.headers",
    ],
  ] as const) {
    test.provider(`refuses ${title}`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const error = yield* Effect.flip(stack.deploy(declare(change as never)));
        expect(error).toMatchObject({ _tag: "Dokploy.NotificationInvalidProps", field });
        expect(error.message).not.toContain(CANARY);
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  /** In a server URL's password, which only the refused declaration holds. */
  const URL_CANARY = "alchemy-test-url-canary-61d0";
  for (const [title, before] of [
    ["a new notification", () => Effect.void],
    [
      "a notification that changes type",
      (stack: ScratchStack) => stack.deploy(declare({ channel: CHANNELS.custom })),
    ],
    [
      "a notification removed outside the stack",
      (stack: ScratchStack) =>
        Effect.map(stack.deploy(declare()), () => fake.notifications.delete("n1")),
    ],
  ] as const) {
    test.provider(
      `refuses at plan a server URL with a password for ${title}, and shows it nowhere`,
      (stack) =>
        Effect.gen(function* () {
          fake.reset();
          yield* before(stack);
          const saved = yield* recorded(stack);
          const writes = fake.writes();
          const { logger, logged } = recordingLogger();
          const unsafe = declare({
            channel: ntfy({
              serverUrl: `https://alchemy-test:${URL_CANARY}@ntfy.alchemy-test.invalid`,
            }),
          });
          const error = yield* Effect.flip(stack.plan(unsafe)).pipe(
            Effect.provide(
              Layer.mergeAll(
                Logger.layer([logger]),
                Layer.succeed(References.MinimumLogLevel, "Debug"),
              ),
            ),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.NotificationInvalidProps",
            field: "channel.serverUrl",
          });
          const after = yield* recorded(stack);
          expect(after).toEqual(saved);
          expect(fake.writes()).toEqual(writes);
          for (const text of [
            JSON.stringify(error),
            String(error.message),
            JSON.stringify(after === undefined ? null : State.encodeState(after)),
            ...logged,
          ]) {
            expect(text).not.toContain(URL_CANARY);
          }
        }),
    );
  }

  // Each new notification has a field that is an output of a notification
  // this deploy creates too, so the plan checks none of its props.
  for (const [title, channel, field] of [
    [
      "a server URL with a password",
      (later: string) =>
        ntfy({
          serverUrl: `https://alchemy-test:${URL_CANARY}@ntfy.alchemy-test.invalid`,
          topic: later,
        }),
      "channel.serverUrl",
    ],
    [
      "a webhook that is not Redacted",
      (later: string) => ({
        ...CHANNELS.slack,
        webhookUrl: `https://slack.alchemy-test.invalid/${URL_CANARY}` as never,
        channel: later,
      }),
      "channel.webhookUrl",
    ],
    [
      "a token that is not Redacted",
      (later: string) => ({ ...CHANNELS.telegram, botToken: URL_CANARY as never, chatId: later }),
      "channel.botToken",
    ],
  ] as const) {
    test.provider(`refuses ${title} at declaration, recording and showing nothing`, (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const exit = yield* Effect.exit(
          stack.deploy(
            Effect.gen(function* () {
              const upstream = yield* Notification("Upstream", props());
              return yield* declare({ channel: channel(upstream.channelId as never) });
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
        expect(error).toMatchObject({ _tag: "Dokploy.NotificationInvalidProps", field });
        for (const text of [JSON.stringify(error), String(error.message), ...logged]) {
          expect(text).not.toContain(URL_CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(fake.writes()).toEqual([]);
      }),
    );
  }

  test.provider(
    "refuses a token that is not Redacted in props given as an Effect, keeping it out of the plan and state",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        // The props are an Effect, and the chat an output of a notification
        // this plan creates too.
        const deferred = Effect.gen(function* () {
          const upstream = yield* Notification("Upstream", props());
          return yield* Notification(
            "Alerts",
            Effect.succeed(
              props({
                channel: {
                  ...CHANNELS.telegram,
                  botToken: URL_CANARY as never,
                  chatId: upstream.channelId as never,
                },
              }),
            ) as never,
          );
        });
        const runs: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
          stack.plan(deferred),
          stack.deploy(deferred),
        ];
        for (const run of runs) {
          const exit = yield* Effect.exit(run);
          expect(Exit.isFailure(exit)).toBe(true);
          const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
          expect(error).toMatchObject({
            _tag: "Dokploy.NotificationInvalidProps",
            field: "channel.botToken",
          });
          expect(JSON.stringify(error) + String(error.message)).not.toContain(URL_CANARY);
        }
        expect(yield* recorded(stack)).toBeUndefined();
        expect(fake.writes()).toEqual([]);
      }),
  );

  test.provider(
    "refuses a token that is not Redacted given to the constructor yielding Notification gives",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const exit = yield* Effect.exit(
          stack.plan(
            Effect.gen(function* () {
              const upstream = yield* Notification("Upstream", props());
              const make = yield* Notification;
              return yield* make(
                "Alerts",
                props({
                  channel: {
                    ...CHANNELS.telegram,
                    botToken: URL_CANARY as never,
                    chatId: upstream.channelId as never,
                  },
                }),
              );
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as any;
        expect(error).toMatchObject({
          _tag: "Dokploy.NotificationInvalidProps",
          field: "channel.botToken",
        });
        expect(JSON.stringify(error) + String(error.message)).not.toContain(URL_CANARY);
      }),
  );

  test.provider("refuses to adopt a notification", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      const error = yield* Effect.flip(
        stack.deploy(Notification("Alerts", { ...props(), notificationId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationUnsupported", reason: "adoption" });
      expect(fake.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a notificationId added to a notification it created", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      const error = yield* Effect.flip(
        stack.deploy(Notification("Alerts", { ...props(), notificationId: "theirs" } as never)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationUnsupported", reason: "adoption" });
      expect(fake.writes()).toHaveLength(2);
    }),
  );

  it.effect("explains why the server threshold event is not offered", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkProps(props({ events: { appDeploy: true, serverThreshold: true } as never })),
      );
      expect(error.message).toContain("never fires for Dokploy's server");
    }),
  );

  it.effect("fills in the events left out", () =>
    Effect.gen(function* () {
      const desired = yield* checkProps(props({ events: { dockerCleanup: true } }));
      expect(desired.events).toEqual({
        appDeploy: false,
        appBuildError: false,
        databaseBackup: false,
        volumeBackup: false,
        dokployRestart: false,
        dokployBackup: false,
        dockerCleanup: true,
      });
    }),
  );
});

describe("Notification on Dokploy Cloud", () => {
  const cloud = fakeNotification({ "settings.isCloud": ok(true) });
  const { test: cloudTest } = Test.make({ providers: layer(cloud) as never });

  cloudTest.provider("refuses before any write", (stack) =>
    Effect.gen(function* () {
      cloud.reset();
      const error = yield* Effect.flip(stack.deploy(declare()));
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationUnsupported", reason: "cloud" });
      expect(cloud.writes()).toEqual([]);
    }),
  );
});

describe("Notification destroy", () => {
  test.provider("removes nothing whose name is not this resource's marker", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.get("n1")!.name = "theirs";
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationOwnershipChanged", reason: "name" });
      expect(fake.writes()).toHaveLength(2);
      fake.notifications.get("n1")!.name = markerOf(stack);
      yield* stack.destroy();
    }),
  );

  test.provider("overwrites a live server URL with a password before the removal", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.channels.get("ntfy-n1")!.serverUrl =
        `https://alchemy-test:${LIVE_CANARY}@ntfy.alchemy-test.invalid`;
      yield* stack.destroy();
      expect(fake.bodies("notification.updateNtfy").at(-1)).toMatchObject({
        serverUrl: PLACEHOLDER_URL,
      });
      expect(fake.notifications.size).toBe(0);
      expect(JSON.stringify(fake.channels.get("ntfy-n1"))).not.toContain(LIVE_CANARY);
    }),
  );

  test.provider("removes nothing whose scrub failed", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.updateNtfy", () => lost);
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationScrubFailed",
        notificationId: "n1",
      });
      expect(fake.notifications.has("n1")).toBe(true);
      once("notification.updateNtfy", (_body, _url, real) => {
        const reply = real();
        fake.notifications.get("n1")!.appDeploy = true;
        return reply;
      });
      const loud = yield* destroyFailure(stack);
      expect(loud).toMatchObject({ _tag: "Dokploy.NotificationScrubFailed", reason: "events" });
      expect(fake.notifications.has("n1")).toBe(true);
      yield* stack.destroy();
      expect(fake.notifications.size).toBe(0);
    }),
  );

  test.provider("counts the removal's 400 as done once a fresh read finds nothing", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.remove", (_body, _url, real) => {
        real();
        return refusal("notification.remove", 400, "Notification not found");
      });
      yield* stack.destroy();
      expect(fake.notifications.size).toBe(0);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );

  test.provider("fails on the removal's 400 while a fresh read still finds it", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.remove", () =>
        refusal("notification.remove", 400, "Notification not found"),
      );
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationDeleteUnconfirmed",
        notificationId: "n1",
      });
      expect(fake.notifications.has("n1")).toBe(true);
      yield* stack.destroy();
      expect(fake.notifications.size).toBe(0);
    }),
  );

  test.provider("fails when the notification is still there after the removal", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      once("notification.remove", () =>
        ok({ notificationId: "n1", name: "x", notificationType: "ntfy" }),
      );
      const error = yield* destroyFailure(stack);
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationDeleteUnconfirmed",
        notificationId: "n1",
      });
      yield* stack.destroy();
      expect(fake.notifications.size).toBe(0);
    }),
  );

  test.provider("counts a notification removed outside the stack as deleted", (stack) =>
    Effect.gen(function* () {
      fake.reset();
      yield* stack.deploy(declare());
      fake.notifications.delete("n1");
      yield* stack.destroy();
      expect(fake.writes()).toHaveLength(2);
      expect(yield* recorded(stack)).toBeUndefined();
    }),
  );
});

describe("Notification secrets", () => {
  test.provider(
    "keeps every secret out of attributes, checkpoints, errors, logs and spans",
    (stack) =>
      Effect.gen(function* () {
        fake.reset();
        const { logger, logged } = recordingLogger();
        const traced = recordingTracer();
        const debug = Layer.mergeAll(
          Logger.layer([logger]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
          yield* telemetryDebug,
        );
        const telemetry = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.withTracer(traced.tracer), Effect.provide(debug));
        const custom = declare({ channel: CHANNELS.custom });
        once("notification.createCustom", () => lost);
        const lostError = yield* telemetry(Effect.flip(stack.deploy(custom)));
        const checkpoint = (yield* recorded(stack))!.attr;
        const alerts = yield* telemetry(stack.deploy(custom));
        once("notification.updateCustom", (_body, _url, real) => {
          const reply = real();
          fake.notifications.get("n1")!.appDeploy = false;
          return reply;
        });
        const notApplied = yield* telemetry(
          Effect.flip(
            stack.deploy(declare({ channel: { ...CHANNELS.custom, endpoint: hook("x") } })),
          ),
        );
        expect(notApplied._tag).toBe("Dokploy.NotificationWriteNotApplied");
        yield* telemetry(stack.deploy(declare({ channel: CHANNELS.custom })));
        yield* telemetry(stack.destroy());
        for (const text of [
          JSON.stringify(State.encodeState(alerts)),
          JSON.stringify(State.encodeState(checkpoint)),
          ...[lostError, notApplied].flatMap((error) => [
            JSON.stringify(error),
            String(error.message),
          ]),
          ...logged,
          ...traced.spans.map(exported),
        ]) {
          expect(text).not.toContain(CANARY);
        }
        expect(traced.spans.map((span) => span.name)).toContain("Dokploy.notification.one");
      }),
  );
});

// Hooks called directly, for what the engine's own runs cannot show in a
// unit test: the nuke listing.

const hooks = providerOf<Notification>("Dokploy.Notification");

/** Run a hook as the engine runs it, against the fake, with no state. */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    inPlan,
    Effect.provide(layer()),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    Effect.provideService(State.State, State.InMemoryService({} as never)),
    Effect.provideService(Stack, { name: "nuke", resources: {} } as never),
    Effect.provideService(Stage, "test"),
  );

describe("Notification hooks", () => {
  it.effect("fails a write to a notification gone since the plan as gone", () =>
    Effect.gen(function* () {
      fake.reset();
      const output: NotificationAttributes = {
        notificationId: "gone",
        type: "ntfy",
        channelId: "ntfy-gone",
        events: (yield* checkProps(props())).events,
        settings: {},
        target: stamp,
        markerValue: "alchemy-test-marker",
      };
      const error = yield* Effect.flatMap(hooks, (provider) =>
        provider.reconcile({
          ...diffArgs(output, props()),
          bindings: [],
          session: undefined as never,
        }),
      ).pipe(provide, Effect.flip);
      expect(error).toMatchObject({
        _tag: "Dokploy.ObjectGone",
        object: "notification",
        id: "gone",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );

  it.effect("asks Dokploy once per plan whether a notification exists", () =>
    Effect.gen(function* () {
      fake.reset();
      const output: NotificationAttributes = {
        notificationId: "gone",
        type: "ntfy",
        channelId: "ntfy-gone",
        events: (yield* checkProps(props())).events,
        settings: {},
        target: stamp,
        markerValue: "alchemy-test-marker",
      };
      const plans = yield* Effect.flatMap(hooks, (provider) =>
        Effect.all([
          provider.diff!(diffArgs(output, props())),
          provider.diff!(diffArgs(output, props())),
        ]),
      ).pipe(provide);
      expect(plans).toEqual([{ action: "replace" }, { action: "replace" }]);
      expect(fake.count("notification.one")).toBe(1);
      expect(fake.count("notification.all")).toBe(1);
    }),
  );

  it.effect("lists only notifications a stack created, without a secret, for the nuke origin", () =>
    Effect.gen(function* () {
      fake.reset();
      const owner = { stack: "other-stack", stage: "prod", logicalId: "Alerts" };
      for (const type of CHANNEL_TYPES) {
        fake.addNotification(type, `${type}1`, {
          name: workloadMarker(owner, "created", `${type}1`),
          appDeploy: true,
        });
      }
      fake.addNotification("ntfy", "copy", { name: workloadMarker(owner, "created", "ntfy1") });
      fake.addNotification("ntfy", "plain", { name: "alchemy-test-plain" });
      fake.addNotification("ntfy", "adopted", {
        name: workloadMarker(owner, "adopted", "adopted"),
      });
      const listing = Effect.flatMap(hooks, (provider) => provider.list!());
      const refused = yield* Effect.flip(provide(listing));
      expect(refused._tag).toBe("Dokploy.NukeOriginMismatch");
      const listed: Array<NotificationAttributes> = yield* listing.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOKPLOY_NUKE_ORIGIN: stamp.origin } }),
        ),
        provide,
      );
      expect(listed.map((item) => item.notificationId).toSorted()).toEqual(
        CHANNEL_TYPES.map((type) => `${type}1`).toSorted(),
      );
      expect(listed.find((item) => item.type === "email")).toMatchObject({
        channelId: "email-email1",
        events: { appDeploy: true },
        settings: { smtpPort: expect.any(Number) },
      });
      expect(JSON.stringify(listed)).not.toContain(NOTIFY_CANARY);
      const nuke = (output: NotificationAttributes) =>
        Effect.flatMap(hooks, (provider) =>
          provider.delete({
            id: "Alerts",
            fqn: "Alerts",
            instanceId: "i",
            olds: {} as never,
            output,
            session: {} as never,
            bindings: [],
            force: true,
          } as never),
        ).pipe(provide);
      const ntfy1 = listed.find((item) => item.notificationId === "ntfy1")!;
      // A copy whose name is the marker of another notification is not listed, nor deleted.
      const copy = { ...ntfy1, notificationId: "copy", channelId: "ntfy-copy" };
      expect(yield* Effect.flip(nuke(copy))).toMatchObject({ reason: "name" });
      const moved = yield* Effect.flip(nuke({ ...ntfy1, channelId: "ntfy-elsewhere" }));
      expect(moved).toMatchObject({ reason: "channel" });
      expect(fake.notifications.has("ntfy1")).toBe(true);
      for (const item of listed) yield* nuke(item);
      expect([...fake.notifications.keys()].toSorted()).toEqual(["adopted", "copy", "plain"]);
      for (const type of CHANNEL_TYPES) {
        expect(JSON.stringify(fake.channels.get(`${type}-${type}1`))).not.toContain(NOTIFY_CANARY);
      }
    }),
  );
});
