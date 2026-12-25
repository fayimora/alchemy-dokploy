import { readFileSync } from "node:fs";
import { CHANNEL_TYPES, EVENTS, type ChannelType } from "../src/api/notification.ts";
import { refusal, type Reply } from "./fakeDokploy.ts";
import {
  EMPTY,
  fakeServices,
  intercepted,
  lost,
  PROJECT_ID,
  type Intercept,
} from "./fakeReferences.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps notifications and their channel rows in
// memory, and answers as Dokploy v0.31.4 does
// (`probes/fixtures/deps-b/channels/`, `routers/notification.ts`,
// `services/notification.ts`). Every read nests the channel with its
// secrets; seeded rows carry {@link NOTIFY_CANARY} there. Creates and
// updates answer an empty body. An update writes the fields it is sent; one
// with no channel field fails with a 500 `No values to set`, except ntfy,
// whose token is always written, as sent or null. Telegram, Discord, email
// and Resend updates answer every failure with the same 400. A removal
// leaves the channel row behind. `upgrade()` turns the instance into
// v0.32.0, whose rows hold `projectIds`: a write keeps the ids of projects
// the organization has and those the row held, drops the others, and refuses
// a list with none left; an earlier release drops the field
// (`findNotificationProjectIds`). Every request is recorded.

export const NOTIFY_CANARY = "alchemy-test-notify-canary-c46a";

const sample = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/deps-b/channels/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

// The probe's channel rows, with the canary where the probe redacted a secret.
const CHANNELS = Object.fromEntries(
  CHANNEL_TYPES.map((type) => [
    type,
    JSON.parse(
      JSON.stringify(sample(`notification.one.${type}`)[type]).replaceAll(
        "canary-<redacted>",
        NOTIFY_CANARY,
      ),
    ),
  ]),
) as Record<ChannelType, Record<string, unknown>>;

/** The fields of a type's channel row, its id aside. */
export const channelFields = (type: ChannelType) =>
  Object.keys(CHANNELS[type]).filter((key) => key !== `${type}Id`);

// These routes turn every failure into this 400 (`routers/notification.ts`).
const WRAPPED: ReadonlyArray<ChannelType> = ["telegram", "discord", "email", "resend"];

const capitalized = (type: ChannelType) => `${type[0]!.toUpperCase()}${type.slice(1)}`;

const NO_PROJECT = "None of the selected projects exist in this organization";

/** A notification row as Dokploy stores it, without its channel. */
export type NotificationRecord = Record<string, any> & {
  notificationId: string;
  name: string;
  notificationType: ChannelType;
};

/** A tRPC error with a status the SDK's refusal check does not inspect. */
const failure = (procedure: string, status: 401 | 500, message: string): Reply => {
  const code = status === 401 ? "UNAUTHORIZED" : "INTERNAL_SERVER_ERROR";
  return { status, body: { message, code, data: { code, httpStatus: status, path: procedure } } };
};

export const fakeNotification = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const notifications = new Map<string, NotificationRecord>();
  /** Channel rows by their id, orphans included. */
  const channels = new Map<string, Record<string, unknown>>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0, version: "v0.31.4" };
  const scoped = () => state.version === "v0.32.0";

  /** The `projectIds` a write stores, or `undefined` when it leaves them. */
  const scope = (body: Record<string, any>, held: ReadonlyArray<string>) => {
    if (!scoped() || body.projectIds === undefined) return {};
    if (body.projectIds === null) return { projectIds: null };
    const known = [PROJECT_ID, ...services.serviceState.projects, ...held];
    return { projectIds: body.projectIds.filter((id: string) => known.includes(id)) };
  };

  const upgrade = () => {
    state.version = "v0.32.0";
    for (const row of notifications.values()) row.projectIds = null;
  };

  const detail = (row: NotificationRecord) => ({
    ...row,
    ...Object.fromEntries(
      CHANNEL_TYPES.map((type) => {
        const id = row[`${type}Id`];
        return [type, id === null ? null : { [`${type}Id`]: id, ...channels.get(id) }];
      }),
    ),
  });

  const pick = (type: ChannelType, body: Record<string, unknown>) =>
    Object.fromEntries(
      channelFields(type)
        .filter((key) => key in body)
        .map((key) => [key, body[key]]),
    );

  const head = (body: Record<string, unknown>) =>
    Object.fromEntries(
      ["name", ...EVENTS].filter((key) => key in body).map((key) => [key, body[key]]),
    );

  const add = (
    type: ChannelType,
    notificationId: string,
    change: Record<string, unknown> = {},
    channel: Record<string, unknown> = {},
  ) => {
    const channelId = `${type}-${notificationId}`;
    channels.set(channelId, { ...pick(type, CHANNELS[type]), ...channel });
    notifications.set(notificationId, {
      notificationId,
      name: `alchemy-test-${notificationId}`,
      ...Object.fromEntries(EVENTS.map((event) => [event, false])),
      notificationType: type,
      createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, notifications.size)).toISOString(),
      ...Object.fromEntries(CHANNEL_TYPES.map((other) => [`${other}Id`, null])),
      [`${type}Id`]: channelId,
      organizationId: "org-1",
      ...(scoped() ? { projectIds: null } : {}),
      ...change,
    });
  };

  const create = (type: ChannelType) => (body: any) => {
    if (typeof body.name !== "string") {
      return refusal(`notification.create${capitalized(type)}`, 400, "Input validation failed");
    }
    const projects = scope(body, []);
    if (projects.projectIds?.length === 0) {
      return refusal(`notification.create${capitalized(type)}`, 400, NO_PROJECT);
    }
    add(type, `n${++state.ids}`, { ...head(body), ...projects }, pick(type, body));
    return EMPTY;
  };

  const update = (type: ChannelType) => (body: any) => {
    const procedure = `notification.update${capitalized(type)}`;
    const refused = (reply: Reply) =>
      WRAPPED.includes(type) ? refusal(procedure, 400, "Error updating the notification") : reply;
    const row = notifications.get(body.notificationId);
    if (row === undefined) return refused(refusal(procedure, 404, "Notification not found"));
    if (row[`${type}Id`] !== body[`${type}Id`]) {
      return refused(failure(procedure, 401, "You are not authorized to update this notification"));
    }
    const projects = scope(body, row.projectIds ?? []);
    if (projects.projectIds?.length === 0) return refused(refusal(procedure, 400, NO_PROJECT));
    // Dokploy writes `accessToken ?? null`, so an ntfy update always sets it.
    const fields =
      type === "ntfy"
        ? { ...pick(type, body), accessToken: body.accessToken ?? null }
        : pick(type, body);
    if (Object.keys(fields).length === 0)
      return refused(failure(procedure, 500, "No values to set"));
    Object.assign(row, head(body), projects);
    Object.assign(channels.get(body[`${type}Id`])!, fields);
    return EMPTY;
  };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "settings.getDokployVersion": () => ok(state.version),
    ...Object.fromEntries(
      CHANNEL_TYPES.flatMap((type) => [
        [`notification.create${capitalized(type)}`, create(type)],
        [`notification.update${capitalized(type)}`, update(type)],
      ]),
    ),
    "notification.one": (_body, url) => {
      const row = notifications.get(url.searchParams.get("notificationId") ?? "");
      return row === undefined
        ? refusal("notification.one", 404, "Notification not found")
        : ok(detail(row));
    },
    "notification.all": () => ok([...notifications.values()].reverse().map(detail)),
    "notification.remove": (body) => {
      const row = notifications.get(body.notificationId);
      if (row === undefined) return refusal("notification.remove", 400, "Notification not found");
      notifications.delete(body.notificationId);
      return ok(row);
    },
  };

  const fake = recordingDokploy({ ...intercepted(real, intercepts), ...routes });
  /** Every request that changes a notification, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) =>
        /^notification\.(create|update)\w+$|^notification\.remove$/.test(call.procedure),
      )
      .map((call) => call.procedure);
  const reset = () => {
    services.reset();
    notifications.clear();
    channels.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
    state.version = "v0.31.4";
  };
  return {
    ...fake,
    ...services,
    notifications,
    channels,
    intercepts,
    writes,
    addNotification: add,
    upgrade,
    reset,
  };
};

export type FakeNotification = ReturnType<typeof fakeNotification>;
