import * as DokployNotification from "@distilled.cloud/dokploy/notification";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Data, Effect, Redacted, Schema } from "effect";
import {
  mutation,
  query,
  whenBadRequest,
  whenKnown,
  whenNotFound,
  type ErrorRule,
  type SdkFailure,
} from "./operation.ts";
import { withUnlisted } from "./sdkGaps.ts";

// Every read of a notification answers its channel's secrets in plain text:
// webhook URLs, tokens, the SMTP password, the Resend key, custom headers
// (`deps-b/channels/notification.one.slack.json`, `notification.all.json`).
// `one` decodes the event switches, the channel ids and each channel's
// fields that are not secrets; `all` and `remove` decode ids, names and
// types. Secrets arrive as `Redacted`. Those the SDK marks sensitive are
// passed on as they are, and it unwraps them only into the request; the
// others, which it does not mark, are unwrapped here.

/** The channel types, each with its own create and update procedure. */
export const CHANNEL_TYPES = [
  "slack",
  "telegram",
  "discord",
  "email",
  "resend",
  "gotify",
  "ntfy",
  "mattermost",
  "pushover",
  "custom",
  "lark",
  "teams",
] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];

/** No notification with this id exists in the caller's organization. */
export class NotificationNotFound extends Data.TaggedError("Dokploy.NotificationNotFound")<{
  readonly notificationId: string;
}> {
  override get message() {
    return `Dokploy has no notification ${this.notificationId}.`;
  }
}

/**
 * Dokploy refused an update of `type`: the notification is of another type,
 * or the channel id is not its channel's
 * (`notification.updateGotify.type-change.json`,
 * `notification.updateNtfy.other-channel-id.json`). Nothing was written.
 */
export class NotificationTypeMismatch extends Data.TaggedError("Dokploy.NotificationTypeMismatch")<{
  readonly notificationId: string;
  readonly type: ChannelType;
}> {
  override get message() {
    return `Dokploy refused a ${this.type} update of notification ${this.notificationId}: it is of another type, or the channel id is not its own. Nothing was written.`;
  }
}

/** Dokploy refused a notification's fields before writing anything. */
export class NotificationInputRefused extends Data.TaggedError("Dokploy.NotificationInputRefused")<
  Record<never, never>
> {
  override get message() {
    return "Dokploy refused the notification's fields, so nothing was written.";
  }
}

/**
 * `projectIds` names projects Dokploy does not have in the organization.
 * Dokploy drops such ids without a word, and refuses a write none of whose
 * ids it has (`findNotificationProjectIds` in
 * `P/services/notification.ts`). With no `notificationId`, nothing was
 * written.
 *
 * Its Telegram, Discord, email and Resend updates answer every failure with
 * one text, so there such a refusal stays a `RequestFailed`.
 */
export class NotificationProjectsNotFound extends Data.TaggedError(
  "Dokploy.NotificationProjectsNotFound",
)<{
  readonly projectIds: ReadonlyArray<string>;
  /** The notification a write went to. */
  readonly notificationId?: string;
  /** Dokploy refused that write. Absent when it stored the write without the ids. */
  readonly refused?: true;
}> {
  override get message() {
    const written =
      this.notificationId === undefined
        ? "Nothing was written."
        : this.refused === true
          ? `Dokploy refused the write, so notification ${this.notificationId} was not changed; one this deploy just created has every event off.`
          : `Dokploy left them out of notification ${this.notificationId}, which reports only the other projects.`;
    return `The projectIds prop of a Dokploy Notification names projects this organization does not have: ${this.projectIds.join(", ")}. ${written} Correct the ids and deploy again.`;
  }
}

/** The events a notification can send, each switched on or off. */
export const EVENTS = [
  "appDeploy",
  "appBuildError",
  "databaseBackup",
  "volumeBackup",
  "dokployRestart",
  "dokployBackup",
  "dockerCleanup",
  "serverThreshold",
] as const;
export type Event = (typeof EVENTS)[number];
export type Events = { readonly [K in Event]: boolean };

type Secret = Redacted.Redacted<string>;

/** What each channel type sends; secrets are `Redacted`. */
export interface ChannelFields {
  readonly slack: { readonly webhookUrl: Secret; readonly channel: string };
  readonly telegram: {
    readonly botToken: Secret;
    readonly chatId: string;
    readonly messageThreadId: string;
  };
  readonly discord: { readonly webhookUrl: Secret; readonly decoration: boolean };
  readonly email: {
    readonly smtpServer: string;
    readonly smtpPort: number;
    readonly username: string;
    readonly password: Secret;
    readonly fromAddress: string;
    readonly toAddresses: ReadonlyArray<string>;
  };
  readonly resend: {
    readonly apiKey: Secret;
    readonly fromAddress: string;
    readonly toAddresses: ReadonlyArray<string>;
  };
  readonly gotify: {
    readonly serverUrl: string;
    readonly appToken: Secret;
    readonly priority: number;
    readonly decoration: boolean;
  };
  /**
   * Without `accessToken` none is sent, and Dokploy stores none: its ntfy
   * update writes the token as sent or as null (`notification.updateNtfy.ntfy.partial.json`).
   */
  readonly ntfy: {
    readonly serverUrl: string;
    readonly topic: string;
    readonly accessToken?: Secret;
    readonly priority: number;
  };
  readonly mattermost: {
    readonly webhookUrl: Secret;
    readonly channel?: string;
    readonly username?: string;
  };
  readonly pushover: {
    readonly userKey: Secret;
    readonly apiToken: Secret;
    readonly priority: number;
    readonly retry: number | null;
    readonly expire: number | null;
  };
  /** Header values are tokens, so the whole map is one secret. */
  readonly custom: {
    readonly endpoint: Secret;
    readonly headers: Redacted.Redacted<Readonly<Record<string, string>>>;
  };
  readonly lark: { readonly webhookUrl: Secret };
  readonly teams: { readonly webhookUrl: Secret };
}

/** A channel of type `T`, tagged with its type. */
export type ChannelOf<T extends ChannelType> = { readonly type: T } & ChannelFields[T];
export type Channel = { [T in ChannelType]: ChannelOf<T> }[ChannelType];

const secret = Redacted.value;

// Each type's channel fields as the request carries them, with the secrets
// the SDK does not mark sensitive unwrapped. Every field is named, so
// nothing else reaches the request.
const FIELDS = {
  slack: (c: ChannelFields["slack"]) => ({ webhookUrl: secret(c.webhookUrl), channel: c.channel }),
  telegram: (c: ChannelFields["telegram"]) => ({
    botToken: c.botToken,
    chatId: c.chatId,
    messageThreadId: c.messageThreadId,
  }),
  discord: (c: ChannelFields["discord"]) => ({
    webhookUrl: secret(c.webhookUrl),
    decoration: c.decoration,
  }),
  email: (c: ChannelFields["email"]) => ({
    smtpServer: c.smtpServer,
    smtpPort: c.smtpPort,
    username: c.username,
    password: c.password,
    fromAddress: c.fromAddress,
    toAddresses: [...c.toAddresses],
  }),
  resend: (c: ChannelFields["resend"]) => ({
    apiKey: c.apiKey,
    fromAddress: c.fromAddress,
    toAddresses: [...c.toAddresses],
  }),
  gotify: (c: ChannelFields["gotify"]) => ({
    serverUrl: c.serverUrl,
    appToken: c.appToken,
    priority: c.priority,
    decoration: c.decoration,
  }),
  ntfy: (c: ChannelFields["ntfy"]) => ({
    serverUrl: c.serverUrl,
    topic: c.topic,
    priority: c.priority,
    ...(c.accessToken === undefined ? {} : { accessToken: c.accessToken }),
  }),
  mattermost: (c: ChannelFields["mattermost"]) => ({
    webhookUrl: secret(c.webhookUrl),
    ...(c.channel === undefined ? {} : { channel: c.channel }),
    ...(c.username === undefined ? {} : { username: c.username }),
  }),
  pushover: (c: ChannelFields["pushover"]) => ({
    userKey: secret(c.userKey),
    apiToken: c.apiToken,
    priority: c.priority,
    retry: c.retry,
    expire: c.expire,
  }),
  custom: (c: ChannelFields["custom"]) => ({
    endpoint: secret(c.endpoint),
    headers: { ...Redacted.value(c.headers) },
  }),
  lark: (c: ChannelFields["lark"]) => ({ webhookUrl: secret(c.webhookUrl) }),
  teams: (c: ChannelFields["teams"]) => ({ webhookUrl: secret(c.webhookUrl) }),
};

/**
 * The name and every switch, which a create and a full update both send. A
 * full update also carries the scope in here, which every update passes on
 * whole (see {@link withUnlisted}).
 */
type Head = { readonly name: string } & Events;

type Write<T extends ChannelType> = {
  readonly create: (
    head: Head,
    channel: ChannelFields[T],
  ) => Effect.Effect<unknown, SdkFailure, DokployOpContext>;
  readonly update: (
    head: Head & { readonly notificationId: string },
    channelId: string,
    channel: ChannelFields[T],
  ) => Effect.Effect<unknown, SdkFailure, DokployOpContext>;
};

const N = DokployNotification;

const WRITES: { readonly [T in ChannelType]: Write<T> } = {
  slack: {
    create: (head, c) => N.createNotificationSlack({ ...head, ...FIELDS.slack(c) }),
    update: (head, slackId, c) =>
      N.updateNotificationSlack({ ...head, slackId, ...FIELDS.slack(c) }),
  },
  telegram: {
    create: (head, c) => N.createNotificationTelegram({ ...head, ...FIELDS.telegram(c) }),
    update: (head, telegramId, c) =>
      N.updateNotificationTelegram({ ...head, telegramId, ...FIELDS.telegram(c) }),
  },
  discord: {
    create: (head, c) => N.createNotificationDiscord({ ...head, ...FIELDS.discord(c) }),
    update: (head, discordId, c) =>
      N.updateNotificationDiscord({ ...head, discordId, ...FIELDS.discord(c) }),
  },
  email: {
    create: (head, c) => N.createNotificationEmail({ ...head, ...FIELDS.email(c) }),
    update: (head, emailId, c) =>
      N.updateNotificationEmail({ ...head, emailId, ...FIELDS.email(c) }),
  },
  resend: {
    create: (head, c) => N.createNotificationResend({ ...head, ...FIELDS.resend(c) }),
    update: (head, resendId, c) =>
      N.updateNotificationResend({ ...head, resendId, ...FIELDS.resend(c) }),
  },
  gotify: {
    create: (head, c) => N.createNotificationGotify({ ...head, ...FIELDS.gotify(c) }),
    update: (head, gotifyId, c) =>
      N.updateNotificationGotify({ ...head, gotifyId, ...FIELDS.gotify(c) }),
  },
  ntfy: {
    // The SDK requires a token on create; Dokploy sends none when it is empty.
    create: (head, c) =>
      N.createNotificationNtfy({ accessToken: Redacted.make(""), ...head, ...FIELDS.ntfy(c) }),
    update: (head, ntfyId, c) => N.updateNotificationNtfy({ ...head, ntfyId, ...FIELDS.ntfy(c) }),
  },
  mattermost: {
    create: (head, c) => N.createNotificationMattermost({ ...head, ...FIELDS.mattermost(c) }),
    update: (head, mattermostId, c) =>
      N.updateNotificationMattermost({ ...head, mattermostId, ...FIELDS.mattermost(c) }),
  },
  pushover: {
    create: (head, c) => N.createNotificationPushover({ ...head, ...FIELDS.pushover(c) }),
    update: (head, pushoverId, c) =>
      N.updateNotificationPushover({ ...head, pushoverId, ...FIELDS.pushover(c) }),
  },
  custom: {
    create: (head, c) => N.createNotificationCustom({ ...head, ...FIELDS.custom(c) }),
    update: (head, customId, c) =>
      N.updateNotificationCustom({ ...head, customId, ...FIELDS.custom(c) }),
  },
  lark: {
    create: (head, c) => N.createNotificationLark({ ...head, ...FIELDS.lark(c) }),
    update: (head, larkId, c) => N.updateNotificationLark({ ...head, larkId, ...FIELDS.lark(c) }),
  },
  teams: {
    create: (head, c) => N.createNotificationTeams({ ...head, ...FIELDS.teams(c) }),
    update: (head, teamsId, c) =>
      N.updateNotificationTeams({ ...head, teamsId, ...FIELDS.teams(c) }),
  },
};

const procedure = (verb: "create" | "update", type: ChannelType) =>
  `notification.${verb}${type[0]!.toUpperCase()}${type.slice(1)}`;

// `notification.one` and the updates of most types answer a missing id with
// a 404 (`notification.one.not-found.json`,
// `notification.updateSlack.slack.not-found.json`).
const missing = (notificationId: string) =>
  whenNotFound(/^Notification not found$/, () => new NotificationNotFound({ notificationId }));

const typeMismatch =
  (notificationId: string, type: ChannelType): ErrorRule<NotificationTypeMismatch> =>
  (failure) =>
    failure._tag === "Unauthorized" &&
    /^You are not authorized to update this notification$/.test(failure.message)
      ? new NotificationTypeMismatch({ notificationId, type })
      : undefined;

const inputRefused = whenBadRequest(
  /^Input validation failed$/,
  () => new NotificationInputRefused(),
);

/**
 * Create a notification of the channel's type. Dokploy answers an empty
 * body (`notification.createSlack.slack.json`), so the row is found with
 * {@link all}; names are not unique. Sent once, never retried.
 */
export const create = <T extends ChannelType>(input: {
  readonly name: string;
  readonly events: Events;
  readonly channel: ChannelOf<T>;
}) =>
  WRITES[input.channel.type]
    .create({ name: input.name, ...input.events }, input.channel)
    .pipe(
      mutation(procedure("create", input.channel.type), Schema.Unknown, inputRefused),
      Effect.asVoid,
    );

/**
 * Write the name, every switch and every channel field. A write without
 * channel fields fails for most types (500 `No values to set` or 400,
 * `notification.updateSlack.slack.name-only.json`), and an ntfy write
 * without a token clears it, so there is no partial form. Dokploy answers
 * an empty body. Telegram, Discord, email and Resend updates answer every
 * failure, a missing id or another type included, with the same 400
 * (`notification.updateEmail.email.not-found.json`), which is never read as
 * absence or as {@link NotificationTypeMismatch}. Sent once: the SDK's
 * default retry would repeat a 500 that cannot succeed.
 */
export const update = <T extends ChannelType>(input: {
  readonly notificationId: string;
  readonly channelId: string;
  readonly name: string;
  readonly events: Events;
  readonly channel: ChannelOf<T>;
  /**
   * The projects whose events it reports, `null` for all. Left out, the
   * stored scope stays; releases before v0.32.0 have none and drop it.
   */
  readonly projectIds?: ReadonlyArray<string> | null;
}) =>
  WRITES[input.channel.type]
    .update(
      withUnlisted(
        { notificationId: input.notificationId, name: input.name, ...input.events },
        input.projectIds === undefined ? {} : { projectIds: input.projectIds },
      ),
      input.channelId,
      input.channel,
    )
    .pipe(
      mutation(
        procedure("update", input.channel.type),
        Schema.Unknown,
        missing(input.notificationId),
        whenBadRequest(
          /^None of the selected projects exist in this organization$/,
          () =>
            new NotificationProjectsNotFound({
              projectIds: input.projectIds ?? [],
              notificationId: input.notificationId,
              refused: true,
            }),
        ),
        typeMismatch(input.notificationId, input.channel.type),
        whenKnown(
          "InternalServerError",
          /^No values to set$/,
          "Dokploy had no channel field to write",
        ),
        whenKnown(
          "BadRequest",
          /^Error updating the notification$/,
          "Dokploy did not update the notification",
        ),
      ),
      Effect.asVoid,
    );

const NullOrString = Schema.NullOr(Schema.String);
const ChannelRow = <Fields extends Schema.Struct.Fields>(fields: Fields) =>
  Schema.NullOr(Schema.Struct(fields));

const EventFields = {
  appDeploy: Schema.Boolean,
  appBuildError: Schema.Boolean,
  databaseBackup: Schema.Boolean,
  volumeBackup: Schema.Boolean,
  dokployRestart: Schema.Boolean,
  dokployBackup: Schema.Boolean,
  dockerCleanup: Schema.Boolean,
  serverThreshold: Schema.Boolean,
};

const ChannelIds = {
  slackId: NullOrString,
  telegramId: NullOrString,
  discordId: NullOrString,
  emailId: NullOrString,
  resendId: NullOrString,
  gotifyId: NullOrString,
  ntfyId: NullOrString,
  mattermostId: NullOrString,
  pushoverId: NullOrString,
  customId: NullOrString,
  larkId: NullOrString,
  teamsId: NullOrString,
};

const NotificationHead = {
  notificationId: Schema.String,
  name: Schema.String,
  notificationType: Schema.Literals(CHANNEL_TYPES),
};

/**
 * A notification with its switches and its channel's fields that are not
 * secrets. Fixtures: `notification.one.<type>.json` for each type.
 */
export const NotificationDetail = Schema.Struct({
  ...NotificationHead,
  organizationId: Schema.String,
  /**
   * The projects whose events it reports, `null` for all. Absent before
   * Dokploy v0.32.0. Ids of deleted projects stay in it.
   */
  projectIds: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
  ...EventFields,
  ...ChannelIds,
  slack: ChannelRow({ channel: NullOrString }),
  telegram: ChannelRow({ chatId: Schema.String, messageThreadId: NullOrString }),
  discord: ChannelRow({ decoration: Schema.NullOr(Schema.Boolean) }),
  email: ChannelRow({
    smtpServer: Schema.String,
    smtpPort: Schema.Number,
    username: Schema.String,
    fromAddress: Schema.String,
    toAddresses: Schema.Array(Schema.String),
  }),
  resend: ChannelRow({ fromAddress: Schema.String, toAddresses: Schema.Array(Schema.String) }),
  gotify: ChannelRow({
    serverUrl: Schema.String,
    priority: Schema.Number,
    decoration: Schema.NullOr(Schema.Boolean),
  }),
  ntfy: ChannelRow({ serverUrl: Schema.String, topic: Schema.String, priority: Schema.Number }),
  mattermost: ChannelRow({ channel: NullOrString, username: NullOrString }),
  pushover: ChannelRow({
    priority: Schema.Number,
    retry: Schema.NullOr(Schema.Number),
    expire: Schema.NullOr(Schema.Number),
  }),
});
export type NotificationDetail = typeof NotificationDetail.Type;

const CHANNEL_ID = {
  slack: "slackId",
  telegram: "telegramId",
  discord: "discordId",
  email: "emailId",
  resend: "resendId",
  gotify: "gotifyId",
  ntfy: "ntfyId",
  mattermost: "mattermostId",
  pushover: "pushoverId",
  custom: "customId",
  lark: "larkId",
  teams: "teamsId",
} as const satisfies Record<ChannelType, keyof typeof ChannelIds>;

/** The id of the notification's channel row, which every update names. */
export const channelIdOf = (row: NotificationDetail): string | null =>
  row[CHANNEL_ID[row.notificationType]];

/** A notification as `notification.all` and `notification.remove` answer it: id, name and type. */
export const NotificationSummary = Schema.Struct(NotificationHead);
export type NotificationSummary = typeof NotificationSummary.Type;

export const one = (notificationId: string) =>
  N.getNotification({ notificationId }).pipe(
    query("notification.one", NotificationDetail, missing(notificationId)),
  );

/** Every notification of the caller's organization, newest first (`notification.all.json`). */
export const all = () =>
  N.listNotifications({}).pipe(query("notification.all", Schema.Array(NotificationSummary)));

/**
 * Delete the notification row. Its channel row, secrets included, stays in
 * Dokploy's database with nothing pointing at it. A missing id is a 400
 * (`notification.remove.not-found.json`), which is not read as absence.
 * Sent once.
 */
export const remove = (notificationId: string) =>
  N.deleteNotification({ notificationId }).pipe(
    mutation(
      "notification.remove",
      NotificationSummary,
      whenKnown("BadRequest", /^Notification not found$/, "Dokploy found no such notification"),
    ),
  );
