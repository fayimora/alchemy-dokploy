import { describe, expect, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import * as NotificationApi from "../src/api/notification.ts";
import { CHANNEL_TYPES, EVENTS, type Channel, type ChannelType } from "../src/api/notification.ts";
import { failAgainst, fixtureReply } from "./fakeDokploy.ts";
import { fakeNotification, NOTIFY_CANARY } from "./fakeNotification.ts";
import { secretTrail } from "./secretTrail.ts";

// Against the fake of `fakeNotification.ts`, which answers as the probes of
// `probes/fixtures/deps-b/channels/` show, every channel's secrets included.

const fake = fakeNotification();
const run = <A, E>(call: Effect.Effect<A, E, any>) =>
  Effect.provide(call, fake.layer) as Effect.Effect<A, E>;
const fixture = (name: string) => fixtureReply(`deps-b/channels/${name}`);

const secret = (label: string) => Redacted.make(`${label}-${NOTIFY_CANARY}`);

/** A channel of each type, every secret a canary. */
const CHANNELS: { readonly [T in ChannelType]: Extract<Channel, { type: T }> } = {
  slack: { type: "slack", webhookUrl: secret("hook"), channel: "#alchemy-test" },
  telegram: { type: "telegram", botToken: secret("bot"), chatId: "-100", messageThreadId: "" },
  discord: { type: "discord", webhookUrl: secret("hook"), decoration: true },
  email: {
    type: "email",
    smtpServer: "smtp.alchemy-test.invalid",
    smtpPort: 2525,
    username: "alchemy-test",
    password: secret("password"),
    fromAddress: "from@example.invalid",
    toAddresses: ["to@example.invalid"],
  },
  resend: {
    type: "resend",
    apiKey: secret("key"),
    fromAddress: "from@example.invalid",
    toAddresses: ["to@example.invalid"],
  },
  gotify: {
    type: "gotify",
    serverUrl: "https://gotify.alchemy-test.invalid",
    appToken: secret("token"),
    priority: 5,
    decoration: true,
  },
  ntfy: {
    type: "ntfy",
    serverUrl: "https://ntfy.alchemy-test.invalid",
    topic: "alchemy-test",
    accessToken: secret("token"),
    priority: 3,
  },
  mattermost: {
    type: "mattermost",
    webhookUrl: secret("hook"),
    channel: "alchemy-test",
    username: "alchemy-test",
  },
  pushover: {
    type: "pushover",
    userKey: secret("user"),
    apiToken: secret("token"),
    priority: 0,
    retry: null,
    expire: null,
  },
  custom: {
    type: "custom",
    endpoint: secret("https://alchemy-test.invalid/custom"),
    headers: Redacted.make({ "X-Alchemy-Test": NOTIFY_CANARY }),
  },
  lark: { type: "lark", webhookUrl: secret("hook") },
  teams: { type: "teams", webhookUrl: secret("hook") },
};

const EVENTS_OFF = Object.fromEntries(
  EVENTS.map((event) => [event, false]),
) as NotificationApi.Events;
const EVENTS_ON = { ...EVENTS_OFF, appDeploy: true, databaseBackup: true };

/** What a channel puts in a request: every field, secrets unwrapped, without the tag. */
const sentFields = ({ type: _, ...fields }: Channel) =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );

const capitalized = (type: ChannelType) => `${type[0]!.toUpperCase()}${type.slice(1)}`;

describe("notification writes", () => {
  it.effect.each(CHANNEL_TYPES)("creates a %s notification from an empty answer", (type) =>
    Effect.gen(function* () {
      fake.reset();
      const created = yield* run(
        NotificationApi.create({
          name: "alchemy-test-n",
          events: EVENTS_ON,
          channel: CHANNELS[type],
        }),
      );
      expect(created).toBeUndefined();
      expect(fake.bodies(`notification.create${capitalized(type)}`)).toEqual([
        { name: "alchemy-test-n", ...EVENTS_ON, ...sentFields(CHANNELS[type]) },
      ]);
      const listed = yield* run(NotificationApi.all());
      expect(listed).toEqual([
        { notificationId: "n1", name: "alchemy-test-n", notificationType: type },
      ]);
    }),
  );

  it.effect.each(CHANNEL_TYPES)("writes every field of a %s notification", (type) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addNotification(type, "n1");
      yield* run(
        NotificationApi.update({
          notificationId: "n1",
          channelId: `${type}-n1`,
          name: "renamed",
          events: EVENTS_ON,
          channel: CHANNELS[type],
        }),
      );
      expect(fake.bodies(`notification.update${capitalized(type)}`)).toEqual([
        {
          notificationId: "n1",
          name: "renamed",
          ...EVENTS_ON,
          [`${type}Id`]: `${type}-n1`,
          ...sentFields(CHANNELS[type]),
        },
      ]);
      expect(fake.notifications.get("n1")).toMatchObject({ name: "renamed", ...EVENTS_ON });
    }),
  );

  it.effect("sends no ntfy token when none is given, which Dokploy stores as none", () =>
    Effect.gen(function* () {
      fake.reset();
      const { accessToken: _, ...channel } = CHANNELS.ntfy;
      yield* run(NotificationApi.create({ name: "n", events: EVENTS_OFF, channel }));
      expect(fake.bodies("notification.createNtfy")[0].accessToken).toBe("");
      yield* run(
        NotificationApi.update({
          notificationId: "n1",
          channelId: "ntfy-n1",
          name: "n",
          events: EVENTS_OFF,
          channel,
        }),
      );
      expect(fake.bodies("notification.updateNtfy")[0]).not.toHaveProperty("accessToken");
      expect(fake.channels.get("ntfy-n1")!.accessToken).toBeNull();
    }),
  );

  it.effect.each([
    ["notification.updateGotify", "notification.updateGotify.type-change", "gotify"],
    ["notification.updateNtfy", "notification.updateNtfy.other-channel-id", "ntfy"],
  ] as const)("reads %s's 401 as NotificationTypeMismatch", ([procedure, name, type]) =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        procedure,
        fixture(name),
        NotificationApi.update({
          notificationId: "n1",
          channelId: "c",
          name: "n",
          events: EVENTS_OFF,
          channel: CHANNELS[type],
        }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.NotificationTypeMismatch",
        notificationId: "n1",
        type,
      });
    }),
  );

  it.effect("reads an update of another type's notification as NotificationTypeMismatch", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addNotification("gotify", "n1");
      const error = yield* Effect.flip(
        run(
          NotificationApi.update({
            notificationId: "n1",
            channelId: "gotify-n1",
            name: "n",
            events: EVENTS_OFF,
            channel: CHANNELS.slack,
          }),
        ),
      );
      expect(error._tag).toBe("Dokploy.NotificationTypeMismatch");
      expect(fake.notifications.get("n1")!.name).toBe("alchemy-test-n1");
    }),
  );

  it.effect("reads a 404 update as NotificationNotFound, and a 400 one as a failure", () =>
    Effect.gen(function* () {
      const update = (type: ChannelType) =>
        NotificationApi.update({
          notificationId: "gone",
          channelId: "c",
          name: "n",
          events: EVENTS_OFF,
          channel: CHANNELS[type],
        });
      const missing = yield* failAgainst(
        "notification.updateSlack",
        fixture("notification.updateSlack.slack.not-found"),
        update("slack"),
      );
      expect(missing).toMatchObject({
        _tag: "Dokploy.NotificationNotFound",
        notificationId: "gone",
      });
      const wrapped = yield* failAgainst(
        "notification.updateEmail",
        fixture("notification.updateEmail.email.not-found"),
        update("email"),
      );
      expect(wrapped).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
    }),
  );

  it.effect("sends a write Dokploy answers with 500 No values to set only once", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.intercepts["notification.updateSlack"] = () =>
        fixture("notification.updateSlack.slack.name-only");
      fake.addNotification("slack", "n1");
      const error = yield* Effect.flip(
        run(
          NotificationApi.update({
            notificationId: "n1",
            channelId: "slack-n1",
            name: "n",
            events: EVENTS_OFF,
            channel: CHANNELS.slack,
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "InternalServerError" });
      expect(fake.count("notification.updateSlack")).toBe(1);
    }),
  );
});

describe("notification reads", () => {
  it.effect.each(CHANNEL_TYPES)("reads a %s notification without its secrets", (type) =>
    Effect.gen(function* () {
      fake.reset();
      fake.addNotification(type, "n1", { appDeploy: true });
      const row = yield* run(NotificationApi.one("n1"));
      expect(row).toMatchObject({
        notificationId: "n1",
        name: "alchemy-test-n1",
        notificationType: type,
        organizationId: "org-1",
        ...EVENTS_OFF,
        appDeploy: true,
      });
      expect(NotificationApi.channelIdOf(row)).toBe(`${type}-n1`);
      expect(JSON.stringify(row)).not.toContain(NOTIFY_CANARY);
    }),
  );

  it.effect("decodes each channel's fields that are not secrets", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addNotification("email", "n1");
      fake.addNotification("pushover", "n2");
      const email = yield* run(NotificationApi.one("n1"));
      const pushover = yield* run(NotificationApi.one("n2"));
      expect(email.email).toEqual({
        smtpServer: "smtp.alchemy-test-depb.invalid",
        smtpPort: 2525,
        username: "alchemy-test",
        fromAddress: "alchemy-test@example.invalid",
        toAddresses: ["alchemy-test@example.invalid"],
      });
      expect(pushover.pushover).toEqual({ priority: 0, retry: null, expire: null });
      expect(email.slack).toBeNull();
    }),
  );

  it.effect("reads a missing notification as NotificationNotFound", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "notification.one",
        fixture("notification.one.not-found"),
        NotificationApi.one("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.NotificationNotFound", notificationId: "gone" });
    }),
  );
});

describe("notification removal", () => {
  it.effect("removes the row and leaves its channel row behind", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.addNotification("slack", "n1");
      const removed = yield* run(NotificationApi.remove("n1"));
      expect(removed).toEqual({
        notificationId: "n1",
        name: "alchemy-test-n1",
        notificationType: "slack",
      });
      expect(fake.notifications.size).toBe(0);
      expect(fake.channels.has("slack-n1")).toBe(true);
    }),
  );

  it.effect("never reads remove's 400 as absence", () =>
    Effect.gen(function* () {
      const error = yield* failAgainst(
        "notification.remove",
        fixture("notification.remove.not-found"),
        NotificationApi.remove("gone"),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "BadRequest" });
    }),
  );
});

describe("notification secrets", () => {
  it.effect("leaves no channel secret in results, logs or spans", () =>
    Effect.gen(function* () {
      fake.reset();
      for (const type of CHANNEL_TYPES) fake.addNotification(type, `seed-${type}`);
      const trail = yield* secretTrail(fake.layer, [
        ...CHANNEL_TYPES.map((type) =>
          NotificationApi.create({ name: `n-${type}`, events: EVENTS_ON, channel: CHANNELS[type] }),
        ),
        ...CHANNEL_TYPES.map((type) =>
          NotificationApi.update({
            notificationId: `seed-${type}`,
            channelId: `${type}-seed-${type}`,
            name: "n",
            events: EVENTS_ON,
            channel: CHANNELS[type],
          }),
        ),
        ...CHANNEL_TYPES.map((type) => NotificationApi.one(`seed-${type}`)),
        NotificationApi.all(),
        NotificationApi.remove("seed-slack"),
      ]);
      expect(trail.exits.every((exit) => exit === "Success")).toBe(true);
      expect(trail.text).not.toContain(NOTIFY_CANARY);
      expect(trail.spans).toEqual(
        expect.arrayContaining(["Dokploy.notification.createSlack", "Dokploy.notification.one"]),
      );
    }),
  );
});
