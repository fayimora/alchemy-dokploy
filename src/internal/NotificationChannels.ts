import { isResolved } from "alchemy/Diff";
import { Redacted } from "effect";
import {
  CHANNEL_TYPES,
  type Channel,
  type ChannelType,
  channelIdOf,
  type NotificationDetail,
} from "../api/notification.ts";

// The twelve channel types a Dokploy notification sends to, as props: each
// type's fields, the checks Dokploy's own schemas make, the defaults its
// dashboard uses, and the value that clears each optional field in a full
// write (`probes/fixtures/deps-b/payloads/`). Secrets are `Redacted` and
// never read back.

type Secret = Redacted.Redacted<string>;

/** An incoming Slack webhook. */
export interface SlackChannel {
  readonly type: "slack";
  readonly webhookUrl: Secret;
  /** Such as `#deploys`. Default: the webhook's own channel. */
  readonly channel?: string;
}

/** A Telegram bot posting to a chat. */
export interface TelegramChannel {
  readonly type: "telegram";
  readonly botToken: Secret;
  readonly chatId: string;
  /** A topic of a forum chat. */
  readonly messageThreadId?: string;
}

/** A Discord webhook. */
export interface DiscordChannel {
  readonly type: "discord";
  readonly webhookUrl: Secret;
  /** Embeds with colours and emoji. Default `true`. */
  readonly decoration?: boolean;
}

/** Mail sent through an SMTP server. */
export interface EmailChannel {
  readonly type: "email";
  readonly smtpServer: string;
  readonly smtpPort: number;
  readonly username: string;
  readonly password: Secret;
  readonly fromAddress: string;
  readonly toAddresses: ReadonlyArray<string>;
}

/** Mail sent through Resend's API. */
export interface ResendChannel {
  readonly type: "resend";
  readonly apiKey: Secret;
  readonly fromAddress: string;
  readonly toAddresses: ReadonlyArray<string>;
}

/** A Gotify server. */
export interface GotifyChannel {
  readonly type: "gotify";
  /** http or https, without a user name or password. */
  readonly serverUrl: string;
  readonly appToken: Secret;
  /** From 1 to 10. Default 5. */
  readonly priority?: number;
  /** Markdown with emoji. Default `true`. */
  readonly decoration?: boolean;
}

/** A topic on an ntfy server. */
export interface NtfyChannel {
  readonly type: "ntfy";
  /** http or https, without a user name or password. */
  readonly serverUrl: string;
  readonly topic: string;
  /** Sent with every write: Dokploy clears the token on an update without one. */
  readonly accessToken?: Secret;
  /** From 1 to 5. Default 3. */
  readonly priority?: number;
}

/** A Mattermost incoming webhook. */
export interface MattermostChannel {
  readonly type: "mattermost";
  readonly webhookUrl: Secret;
  readonly channel?: string;
  readonly username?: string;
}

/** Pushover. */
export interface PushoverChannel {
  readonly type: "pushover";
  readonly userKey: Secret;
  readonly apiToken: Secret;
  /** From -2 to 2. Default 0. Priority 2 needs `retry` and `expire`. */
  readonly priority?: number;
  /** Seconds between retries of an emergency message, at least 30. */
  readonly retry?: number;
  /** Seconds an emergency message is retried for, from 1 to 10800. */
  readonly expire?: number;
}

/** A JSON POST to any endpoint. */
export interface CustomChannel {
  readonly type: "custom";
  /** http or https, without a user name or password: credentials go in `headers`. */
  readonly endpoint: Secret;
  /** Header values are often tokens, so the whole map is one secret. */
  readonly headers?: Redacted.Redacted<Readonly<Record<string, string>>>;
}

/** A Lark webhook. */
export interface LarkChannel {
  readonly type: "lark";
  readonly webhookUrl: Secret;
}

/** A Microsoft Teams webhook. */
export interface TeamsChannel {
  readonly type: "teams";
  readonly webhookUrl: Secret;
}

/** Where a notification sends, by `type`. */
export type NotificationChannel =
  | SlackChannel
  | TelegramChannel
  | DiscordChannel
  | EmailChannel
  | ResendChannel
  | GotifyChannel
  | NtfyChannel
  | MattermostChannel
  | PushoverChannel
  | CustomChannel
  | LarkChannel
  | TeamsChannel;

/** A channel's fields that are not secrets, as attributes show them. */
export type ChannelSettings = Readonly<
  Record<string, string | number | boolean | null | ReadonlyArray<string>>
>;

type Kind =
  | "text"
  | "boolean"
  | "addresses"
  /** An http or https URL without a user name or password. */
  | "url"
  /** A {@link url} that is itself the credential. */
  | "webhook"
  | "token"
  | "headers"
  | readonly [min: number, max: number];

interface FieldSpec {
  readonly kind: Kind;
  readonly optional?: true;
  /** A {@link token} Dokploy sends as an HTTP header value. */
  readonly header?: true;
}

const text: FieldSpec = { kind: "text" };
const url: FieldSpec = { kind: "url" };
const optionalText: FieldSpec = { kind: "text", optional: true };
const optionalBoolean: FieldSpec = { kind: "boolean", optional: true };
const webhook: FieldSpec = { kind: "webhook" };
const token: FieldSpec = { kind: "token" };
const addresses: FieldSpec = { kind: "addresses" };

const FIELDS: { readonly [T in ChannelType]: Readonly<Record<string, FieldSpec>> } = {
  slack: { webhookUrl: webhook, channel: optionalText },
  telegram: { botToken: token, chatId: text, messageThreadId: optionalText },
  discord: { webhookUrl: webhook, decoration: optionalBoolean },
  email: {
    smtpServer: text,
    smtpPort: { kind: [1, 65535] },
    username: text,
    password: token,
    fromAddress: text,
    toAddresses: addresses,
  },
  resend: { apiKey: token, fromAddress: text, toAddresses: addresses },
  gotify: {
    serverUrl: url,
    appToken: { kind: "token", header: true },
    priority: { kind: [1, 10], optional: true },
    decoration: optionalBoolean,
  },
  ntfy: {
    serverUrl: url,
    topic: text,
    accessToken: { kind: "token", optional: true, header: true },
    priority: { kind: [1, 5], optional: true },
  },
  mattermost: { webhookUrl: webhook, channel: optionalText, username: optionalText },
  pushover: {
    userKey: token,
    apiToken: token,
    priority: { kind: [-2, 2], optional: true },
    retry: { kind: [30, 2 ** 31 - 1], optional: true },
    expire: { kind: [1, 10800], optional: true },
  },
  custom: { endpoint: webhook, headers: { kind: "headers", optional: true } },
  lark: { webhookUrl: webhook },
  teams: { webhookUrl: webhook },
};

// What a full write sends for an optional field the props leave out: the
// dashboard's default, or the value that clears the field. ntfy's token is
// left out, which clears it.
const DEFAULTS: { readonly [T in ChannelType]: Readonly<Record<string, unknown>> } = {
  slack: { channel: "" },
  telegram: { messageThreadId: "" },
  discord: { decoration: true },
  email: {},
  resend: {},
  gotify: { priority: 5, decoration: true },
  ntfy: { priority: 3 },
  mattermost: { channel: "", username: "" },
  pushover: { priority: 0, retry: null, expire: null },
  custom: { headers: Redacted.make({}) },
  lark: {},
  teams: {},
};

const isSecret = (spec: FieldSpec) =>
  spec.kind === "webhook" || spec.kind === "token" || spec.kind === "headers";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

/**
 * Whether `value` is an http or https URL without a user name or password.
 * Node's `fetch` refuses a URL with either and puts the whole URL in its
 * error, which Dokploy logs.
 */
const isPlainUrl = (value: unknown) => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return (protocol === "http:" || protocol === "https:") && username === "" && password === "";
};

/**
 * Whether `fetch` takes every header of `map` as it is. `Headers` strips a
 * line break at either end of a value before it checks it, so a raw one is
 * refused first. Its error quotes the refused value, so the error is dropped.
 */
const isSendable = (map: Readonly<Record<string, string>>) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(map)) {
      if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) return false;
      headers.append(name, value);
    }
    return true;
  } catch {
    return false;
  }
};

/** Why `value` does not fit `spec`, or `undefined` when it does. */
const refusal = (spec: FieldSpec, value: unknown): string | undefined => {
  const { kind } = spec;
  if (Array.isArray(kind)) {
    const [min, max] = kind as readonly [number, number];
    return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
      ? undefined
      : `must be a whole number from ${min} to ${max}.`;
  }
  switch (kind) {
    case "text":
      return spec.optional === true
        ? typeof value === "string"
          ? undefined
          : "must be a string."
        : isText(value)
          ? undefined
          : "must be a non-empty string.";
    case "boolean":
      return typeof value === "boolean" ? undefined : "must be a boolean.";
    case "addresses":
      return Array.isArray(value) && value.length > 0 && value.every(isText)
        ? undefined
        : "must be a non-empty list of non-empty strings.";
    case "token": {
      const secret = Redacted.isRedacted(value) ? Redacted.value(value) : undefined;
      if (!isText(secret)) return "must be a Redacted non-empty string.";
      return spec.header !== true || isSendable({ token: secret })
        ? undefined
        : "must be a string an HTTP header value can carry.";
    }
    case "url":
      return isPlainUrl(value)
        ? undefined
        : "must be an http or https URL without a user name or password.";
    case "webhook":
      return Redacted.isRedacted(value) && isPlainUrl(Redacted.value(value))
        ? undefined
        : "must be a Redacted http or https URL without a user name or password.";
    case "headers": {
      const map = Redacted.isRedacted(value) ? Redacted.value(value) : undefined;
      if (!isRecord(map) || !Object.values(map).every((item) => typeof item === "string")) {
        return "must be a Redacted map of header names to strings.";
      }
      return isSendable(map as Record<string, string>)
        ? undefined
        : "must hold only header names and values an HTTP request can carry.";
    }
  }
};

/**
 * The channel the props declare, with every optional field it leaves out
 * set to its default or clear value: what a full write sends. Or the first
 * field that is wrong, and why; the reason never holds a value.
 */
export const checkChannel = (
  value: unknown,
): { readonly channel: Channel } | { readonly field: string; readonly reason: string } => {
  if (!isRecord(value) || !(CHANNEL_TYPES as ReadonlyArray<unknown>).includes(value.type)) {
    return { field: "channel.type", reason: `must be one of ${CHANNEL_TYPES.join(", ")}.` };
  }
  const type = value.type as ChannelType;
  const specs = FIELDS[type];
  for (const key of Object.keys(value)) {
    if (key !== "type" && !(key in specs) && value[key] !== undefined) {
      return { field: `channel.${key}`, reason: `is not a field of a ${type} channel.` };
    }
  }
  for (const [key, spec] of Object.entries(specs)) {
    if (value[key] === undefined && spec.optional === true) continue;
    const reason = refusal(spec, value[key]);
    if (reason !== undefined) return { field: `channel.${key}`, reason };
  }
  if (type === "pushover" && value.priority === 2) {
    for (const key of ["retry", "expire"]) {
      if (value[key] === undefined) {
        return { field: `channel.${key}`, reason: "is required when priority is 2." };
      }
    }
  }
  const given = Object.fromEntries(
    Object.keys(specs)
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, value[key]]),
  );
  return { channel: { type, ...DEFAULTS[type], ...given } as Channel };
};

/**
 * The first URL, header or token field of the channel that is known and
 * wrong, and why, while other fields may still wait on another resource.
 * `undefined` when none is, or while the type is not known.
 */
export const checkKnownChannel = (
  value: unknown,
): { readonly field: string; readonly reason: string } | undefined => {
  if (!isRecord(value) || !(CHANNEL_TYPES as ReadonlyArray<unknown>).includes(value.type)) {
    return undefined;
  }
  for (const [key, spec] of Object.entries(FIELDS[value.type as ChannelType])) {
    const field = value[key];
    if (spec.kind !== "url" && !isSecret(spec)) continue;
    if (field === undefined || !isResolved(field)) continue;
    const reason = refusal(spec, field);
    if (reason !== undefined) return { field: `channel.${key}`, reason };
  }
  return undefined;
};

/** The channel's fields that are not secrets, by name. */
export const settingsOf = (channel: Channel): ChannelSettings =>
  Object.fromEntries(
    Object.entries(FIELDS[channel.type])
      .filter(([, spec]) => !isSecret(spec))
      .map(([key]) => [key, (channel as unknown as Record<string, unknown>)[key]]),
  ) as ChannelSettings;

/**
 * What attributes show in place of a live server URL that is not one a
 * write would send, since it may hold a user name and password.
 */
export const HIDDEN_URL = "(hidden: not an http or https URL without a user name or password)";

/**
 * A live value as a full write would have sent it: a null optional text is
 * the empty string, and a URL a write would refuse is {@link HIDDEN_URL}.
 */
const normalized = (spec: FieldSpec, value: unknown) => {
  if (spec.kind === "url" && !isPlainUrl(value)) return HIDDEN_URL;
  return spec.kind === "text" && spec.optional === true && value === null ? "" : value;
};

/**
 * The live channel's fields that are not secrets, as a full write would
 * have sent them, or `undefined` when the row has no channel of its type.
 * A type whose fields are all secrets has no channel object in the read.
 */
export const liveSettings = (live: NotificationDetail): ChannelSettings | undefined => {
  if (channelIdOf(live) === null) return undefined;
  const row = (live as unknown as Record<string, Record<string, unknown> | null | undefined>)[
    live.notificationType
  ];
  const specs = Object.entries(FIELDS[live.notificationType]).filter(([, spec]) => !isSecret(spec));
  if (specs.length > 0 && (row === null || row === undefined)) return undefined;
  return Object.fromEntries(
    specs.map(([key, spec]) => [key, normalized(spec, row?.[key])]),
  ) as ChannelSettings;
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields of the channel that are not secrets and that the live row
 * does not hold, by name. Secrets are never read, so never compared.
 */
export const unappliedSettings = (
  live: NotificationDetail,
  channel: Channel,
): ReadonlyArray<string> => {
  const held = live.notificationType === channel.type ? liveSettings(live) : undefined;
  if (held === undefined) return ["channel"];
  const wanted = settingsOf(channel);
  return Object.keys(wanted)
    .filter((key) => !same(held[key], wanted[key]))
    .map((key) => `channel.${key}`);
};

/** What overwrites a URL that is a credential before a notification is removed. */
export const PLACEHOLDER_URL = "https://alchemy-removed.invalid/";
/** What overwrites a token or password before a notification is removed. */
export const PLACEHOLDER_TOKEN = "alchemy-removed";

/**
 * The live channel with every secret overwritten by a fixed placeholder, an
 * empty header map and no ntfy token, a hidden server URL overwritten by the
 * placeholder URL, and every other field as it is:
 * what a write sends before the notification is removed, since Dokploy
 * keeps the channel row after the removal. `undefined` when the live row
 * has no channel of its type.
 */
export const scrubbedChannel = (live: NotificationDetail): Channel | undefined => {
  const type = live.notificationType;
  const held = liveSettings(live);
  if (held === undefined) return undefined;
  const fields = Object.entries(FIELDS[type]).flatMap(([key, spec]) => {
    if (spec.kind === "webhook") return [[key, Redacted.make(PLACEHOLDER_URL)]];
    if (spec.kind === "headers") return [[key, Redacted.make({})]];
    if (spec.kind === "token")
      return spec.optional ? [] : [[key, Redacted.make(PLACEHOLDER_TOKEN)]];
    if (spec.kind === "url" && held[key] === HIDDEN_URL) return [[key, PLACEHOLDER_URL]];
    return [[key, held[key] ?? DEFAULTS[type][key] ?? null]];
  });
  return { type, ...Object.fromEntries(fields) } as Channel;
};
