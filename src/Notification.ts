import { randomUUID } from "node:crypto";
import { havePropsChanged, isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect, Result } from "effect";
import * as NotificationApi from "./api/notification.ts";
import type { ChannelType, Event } from "./api/notification.ts";
import * as ProjectApi from "./api/project.ts";
import * as UserApi from "./api/user.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import {
  checkChannel,
  checkKnownChannel,
  liveSettings,
  scrubbedChannel,
  settingsOf,
  unappliedSettings,
  type ChannelSettings,
  type NotificationChannel,
} from "./internal/NotificationChannels.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { requireRelease } from "./internal/Release.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

export type * from "./internal/NotificationChannels.ts";

const TYPE = "Dokploy.Notification";

/** The events a notification can send. Dokploy's `serverThreshold` never fires for its own server. */
export type NotificationEvent = Exclude<Event, "serverThreshold">;

const NOTIFICATION_EVENTS: ReadonlyArray<NotificationEvent> = [
  "appDeploy",
  "appBuildError",
  "databaseBackup",
  "volumeBackup",
  "dokployRestart",
  "dokployBackup",
  "dockerCleanup",
];

export interface NotificationProps {
  /**
   * Which events send a message. Each defaults to `false`; at least one
   * must be `true`.
   */
  events: { readonly [K in NotificationEvent]?: boolean };
  /**
   * The projects whose `appDeploy`, `appBuildError`, `databaseBackup` and
   * `volumeBackup` events send a message, at least one. Left out, every
   * project of the organization. The other events ignore it. Order and
   * repeats do not matter. Needs Dokploy v0.32.0.
   */
  projectIds?: ReadonlyArray<string>;
  /**
   * Where messages go. Secrets are `Redacted`: sent with every write and
   * never read back, so one changed in the dashboard is not seen. Changing
   * `type` replaces the notification.
   */
  channel: NotificationChannel;
}

export interface NotificationAttributes {
  notificationId: string;
  type: ChannelType;
  /** The id of the channel row, which every write names. */
  channelId: string;
  /**
   * Every event's switch. Dokploy's `serverThreshold` shows only while the
   * row has it on, which every write turns off.
   */
  events: { readonly [K in NotificationEvent]: boolean } & { readonly serverThreshold?: true };
  /** The projects it is limited to, sorted. Absent when it hears every project. */
  projectIds?: ReadonlyArray<string>;
  /** The channel's fields that are not secrets. */
  settings: ChannelSettings;
  /** The Dokploy instance and organization the notification lives in. */
  target: TargetStamp;
  /**
   * The exact ownership marker the row's `name` holds. Destroy and every
   * write go ahead only while it still does.
   */
  markerValue?: string;
  /** The create's random token, kept so a late duplicate holding it can be removed. */
  attempt?: string;
}

/**
 * What state holds from right before the create is sent until the row is
 * found: the random token the create puts in `name`, which is the only
 * thing a retry claims a notification by.
 */
interface NotificationAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly type: ChannelType;
  readonly notificationId?: string;
  readonly channelId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = NotificationAttributes | NotificationAttempt;

export type Notification = Resource<
  "Dokploy.Notification",
  NotificationProps,
  NotificationAttributes,
  never,
  Providers
>;

/**
 * A Dokploy notification: messages sent to one channel (Slack, Telegram,
 * Discord, email, Resend, Gotify, ntfy, Mattermost, Pushover, a custom
 * endpoint, Lark or Teams) when the chosen events happen in the
 * organization, or only in the projects `projectIds` names.
 *
 * Ownership is the row's `name`, which holds the marker, so the dashboard
 * shows the marker as its name. A change of channel type replaces the
 * notification; both send until the old one is removed in the same run.
 * Destroy first overwrites the channel's secrets with placeholders, since
 * Dokploy keeps the channel row after the removal. Existing notifications
 * cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * yield* Dokploy.Notification("Deploys", {
 *   events: { appDeploy: true, appBuildError: true },
 *   channel: {
 *     type: "ntfy",
 *     serverUrl: "https://ntfy.example.com",
 *     topic: "deploys",
 *     accessToken: Redacted.make(process.env.NTFY_TOKEN!),
 *   },
 * });
 * ```
 *
 * While some props wait on another resource, the plan does not check
 * them, so the declaration does: a server URL with a user name or
 * password, or a webhook, token or header map that is not `Redacted`,
 * makes it die with `NotificationInvalidProps` before the plan can
 * print it.
 */
export const Notification = guardDeclaration(Resource<Notification>(TYPE), (props) => {
  const refused = checkKnownChannel(isRecord(props) ? props.channel : undefined);
  return refused === undefined ? Effect.void : Effect.fail(new NotificationInvalidProps(refused));
});

/** A prop is invalid or not supported. Nothing was sent. */
export class NotificationInvalidProps extends Data.TaggedError("Dokploy.NotificationInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Notification ${this.reason} Nothing was written.`;
  }
}

/**
 * The props ask for something this provider does not do: adopt an
 * existing notification, run on Dokploy Cloud, or replace one that
 * `RemovalPolicy.retain()` keeps. Nothing was written.
 */
export class NotificationUnsupported extends Data.TaggedError("Dokploy.NotificationUnsupported")<{
  readonly reason: "adoption" | "cloud" | "retained";
  readonly notificationId: string | undefined;
}> {
  override get message() {
    const id = this.notificationId === undefined ? "" : ` (${this.notificationId})`;
    switch (this.reason) {
      case "adoption":
        return `Adopting an existing Dokploy notification${id} is not supported, so nothing was written. Remove notificationId to create a new one.`;
      case "cloud":
        return "Dokploy Cloud is not supported for notifications, so nothing was written.";
      case "retained":
        return `Dokploy notification${id} is kept by RemovalPolicy.retain(), so no notification replacing it was written: both would send. Deploy without retain() so the old one is removed, then add retain() back.`;
    }
  }
}

/** More than one notification holds this resource's create token, so none is claimed. */
export class NotificationOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.NotificationOwnershipAmbiguous",
)<{
  readonly notificationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy notifications hold this resource's create token: ${this.notificationIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * The row no longer holds the name or the channel recorded, so it is not
 * shown to be this resource's. Nothing was changed.
 */
export class NotificationOwnershipChanged extends Data.TaggedError(
  "Dokploy.NotificationOwnershipChanged",
)<{
  readonly notificationId: string;
  readonly reason: "name" | "channel";
}> {
  override get message() {
    const what =
      this.reason === "name"
        ? "its name no longer holds this resource's marker"
        : "its channel is not the one recorded";
    return `Dokploy notification ${this.notificationId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * Dokploy was sent the create, but no notification holds its token. The
 * next deploy looks for the token again and creates only if none holds it.
 */
export class NotificationCreateUnconfirmed extends Data.TaggedError(
  "Dokploy.NotificationCreateUnconfirmed",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy was sent the create of the notification of ${this.fqn}, but no notification holds its token. Deploy again: it looks for the token first and creates only if none holds it.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class NotificationWriteNotApplied extends Data.TaggedError(
  "Dokploy.NotificationWriteNotApplied",
)<{
  readonly notificationId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of notification ${this.notificationId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/**
 * The write that turns every event off and overwrites the channel's
 * secrets before the removal failed, or did not read back with every
 * event off, so nothing was removed.
 */
export class NotificationScrubFailed extends Data.TaggedError("Dokploy.NotificationScrubFailed")<{
  readonly notificationId: string;
  /** The tag of the failure, or `events` when the read back still had an event on. */
  readonly reason: string;
}> {
  override get message() {
    return `Dokploy notification ${this.notificationId} was not removed: the write that overwrites its secrets before the removal failed (${this.reason}). Run the destroy again.`;
  }
}

/** Dokploy answered the removal, but the notification is still there. */
export class NotificationDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.NotificationDeleteUnconfirmed",
)<{
  readonly notificationId: string;
}> {
  override get message() {
    return `Dokploy accepted the removal of notification ${this.notificationId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The notification would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost could
 * not be found again. Nothing was written.
 */
export class NotificationRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.NotificationRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy notification of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class NotificationTypeChanged extends Data.TaggedError("Dokploy.NotificationTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Notification", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class NotificationRenameUnsupported extends Data.TaggedError(
  "Dokploy.NotificationRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Notification", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in: what a full write sends. */
export interface DesiredNotification {
  readonly events: NotificationAttributes["events"];
  readonly channel: NotificationApi.Channel;
  /** Sorted, each once; `null` for every project. */
  readonly projectIds: ReadonlyArray<string> | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (field: string, reason: string) => new NotificationInvalidProps({ field, reason });

const checkEvents = (value: unknown) => {
  if (!isRecord(value)) return Effect.fail(invalid("events", "must be an object."));
  for (const [key, on] of Object.entries(value)) {
    if (on === undefined) continue;
    if (key === "serverThreshold") {
      return Effect.fail(
        invalid("events.serverThreshold", "is not offered: it never fires for Dokploy's server."),
      );
    }
    if (!(NOTIFICATION_EVENTS as ReadonlyArray<string>).includes(key)) {
      return Effect.fail(invalid(`events.${key}`, "is not an event."));
    }
    if (typeof on !== "boolean") return Effect.fail(invalid(`events.${key}`, "must be a boolean."));
  }
  const events = Object.fromEntries(
    NOTIFICATION_EVENTS.map((event) => [event, value[event] === true]),
  ) as NotificationAttributes["events"];
  return Object.values(events).includes(true)
    ? Effect.succeed(events)
    : Effect.fail(invalid("events", "must turn at least one event on."));
};

/** A scope as state and comparisons hold it: sorted, each id once, `null` for every project. */
const scopeOf = (projectIds: ReadonlyArray<string> | null | undefined) =>
  projectIds == null ? null : [...new Set(projectIds)].sort();

const checkProjectIds = (value: unknown) =>
  value === undefined
    ? Effect.succeed(null)
    : Array.isArray(value) &&
        value.length > 0 &&
        value.every((id): id is string => typeof id === "string" && id.trim() !== "")
      ? Effect.succeed(scopeOf(value))
      : Effect.fail(
          invalid(
            "projectIds",
            "must be a list of at least one project id. Leave it out to hear every project.",
          ),
        );

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never a value.
 */
export const checkProps = Effect.fn(function* (props: NotificationProps) {
  const notificationId = (props as { readonly notificationId?: unknown }).notificationId;
  if (notificationId !== undefined) {
    return yield* new NotificationUnsupported({
      reason: "adoption",
      notificationId: typeof notificationId === "string" ? notificationId : undefined,
    });
  }
  const events = yield* checkEvents(props.events);
  const projectIds = yield* checkProjectIds(props.projectIds);
  const checked = checkChannel(props.channel);
  if ("field" in checked) return yield* invalid(checked.field, checked.reason);
  return { events, channel: checked.channel, projectIds } satisfies DesiredNotification;
});

/** The name a create sends: a random token only this attempt knows. */
const attemptName = (token: string) => `alchemy-create-attempt/v1/${token}`;

/** Every switch, `serverThreshold` off. */
const switches = (events: NotificationAttributes["events"]): NotificationApi.Events => ({
  ...events,
  serverThreshold: false,
});

const SILENT = switches(
  Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, false])) as Record<
    NotificationEvent,
    boolean
  >,
);

/** The row's switches, with `serverThreshold` only while it is on, so drift shows it. */
const eventsOf = (live: NotificationApi.NotificationDetail): NotificationAttributes["events"] => ({
  ...(Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, live[event]])) as Record<
    NotificationEvent,
    boolean
  >),
  ...(live.serverThreshold ? { serverThreshold: true } : {}),
});

/** The switches of `events` the row does not hold. */
const unappliedEvents = (
  live: NotificationApi.NotificationDetail,
  events: NotificationApi.Events,
) =>
  NotificationApi.EVENTS.filter((event) => live[event] !== events[event]).map(
    (event) => `events.${event}`,
  );

/** Whether the row holds the scope; one of a release before v0.32.0 hears every project. */
const holdsScope = (
  live: NotificationApi.NotificationDetail,
  projectIds: DesiredNotification["projectIds"],
) => JSON.stringify(scopeOf(live.projectIds)) === JSON.stringify(projectIds);

/**
 * Fail unless Dokploy would keep every id of the scope: the organization
 * has the project, or the row already holds the id, which Dokploy then
 * keeps after the project is deleted. Only an owner's or an admin's API key
 * lists every project; with another the read after the write decides.
 */
const refuseUnknownProjects = Effect.fn(function* (
  projectIds: DesiredNotification["projectIds"],
  held: ReadonlyArray<string>,
) {
  if (projectIds === null || projectIds.every((id) => held.includes(id))) return;
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") return;
  const known = new Set([...held, ...(yield* ProjectApi.all()).map((row) => row.projectId)]);
  const unknown = projectIds.filter((id) => !known.has(id));
  if (unknown.length > 0)
    return yield* new NotificationApi.NotificationProjectsNotFound({ projectIds: unknown });
});

/** The fields of the full write the row does not hold, secrets aside. */
const unapplied = (
  live: NotificationApi.NotificationDetail,
  name: string,
  desired: DesiredNotification,
) => [
  ...(live.name === name ? [] : ["name"]),
  ...unappliedEvents(live, switches(desired.events)),
  ...(holdsScope(live, desired.projectIds) ? [] : ["projectIds"]),
  ...unappliedSettings(live, desired.channel),
];

/** The scope in attributes: absent for every project, as on releases without one. */
const scopeAttribute = (projectIds: ReadonlyArray<string> | null | undefined) => {
  const scope = scopeOf(projectIds);
  return scope === null ? {} : { projectIds: scope };
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findNotification = (notificationId: string) =>
  NotificationApi.one(notificationId).pipe(
    Effect.catchTag("Dokploy.NotificationNotFound", () => Effect.undefined),
  );

/** The rows of the organization whose name is the token of `recorded`, of its type. */
const attemptRows = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return [];
  const name = attemptName(recorded.attempt);
  return (yield* NotificationApi.all()).filter(
    (row) => row.name === name && row.notificationType === recorded.type,
  );
});

/** The notification an interrupted create made: the one row whose name is the token. */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  const found = yield* attemptRows(recorded);
  if (found.length > 1) {
    return yield* new NotificationOwnershipAmbiguous({
      notificationIds: found.map((row) => row.notificationId),
    });
  }
  return found[0];
});

/**
 * Whether the row's name is this resource's witness: the marker state
 * recorded, or, before the marker was recorded, the create's token or the
 * marker a write whose answer was lost left.
 */
const witnessed = (name: string, recorded: Recorded, expected: string) =>
  recorded.markerValue !== undefined
    ? recorded.markerValue === expected && name === expected
    : name === expected ||
      (recorded.attempt !== undefined && name === attemptName(recorded.attempt));

/** Whether the row has the channel recorded: its type and, once recorded, its channel id. */
const sameChannel = (live: NotificationApi.NotificationDetail, recorded: Recorded) => {
  const channelId = NotificationApi.channelIdOf(live);
  return (
    live.notificationType === recorded.type &&
    channelId !== null &&
    (recorded.channelId === undefined || channelId === recorded.channelId)
  );
};

/** The attributes of a row, as Dokploy answers it. */
const toAttributes = (
  live: NotificationApi.NotificationDetail,
  target: TargetStamp,
): NotificationAttributes => ({
  notificationId: live.notificationId,
  type: live.notificationType,
  channelId: NotificationApi.channelIdOf(live) ?? "",
  events: eventsOf(live),
  ...scopeAttribute(live.projectIds),
  settings: liveSettings(live) ?? {},
  target,
});

/** Whether the notification exists, with a reported absence confirmed by the list of every notification. */
const notificationExists = (recorded: NotificationAttributes) =>
  confirmedExists(
    "notification",
    recorded.target,
    recorded.notificationId,
    Effect.map(findNotification(recorded.notificationId), (live) => live !== undefined),
    Effect.map(NotificationApi.all(), (rows) =>
      rows.some((row) => row.notificationId === recorded.notificationId),
    ),
  );

/** The notification is gone; a deploy replaces it. */
const gone = (notificationId: string) =>
  new ObjectGone({ object: "notification", id: notificationId, replaceable: true });

/**
 * Turn every event off and overwrite the channel's secrets with fixed
 * placeholders, since Dokploy keeps the channel row after the removal,
 * then remove the notification and read it gone.
 */
const scrubAndRemove = Effect.fn(function* (live: NotificationApi.NotificationDetail) {
  const { notificationId } = live;
  const channel = scrubbedChannel(live);
  const channelId = NotificationApi.channelIdOf(live);
  if (channel !== undefined && channelId !== null) {
    const scrubFailed = (reason: string) => new NotificationScrubFailed({ notificationId, reason });
    yield* NotificationApi.update({
      notificationId,
      channelId,
      name: live.name,
      events: SILENT,
      channel,
    }).pipe(Effect.mapError((error) => scrubFailed(error._tag)));
    const scrubbed = yield* findNotification(notificationId);
    if (scrubbed === undefined) return;
    if (unappliedEvents(scrubbed, SILENT).length > 0) return yield* scrubFailed("events");
  }
  // Its 400 "Notification not found", the only one with a description,
  // means gone; the read below decides.
  yield* NotificationApi.remove(notificationId).pipe(
    Effect.catchTag("Dokploy.RequestFailed", (error) =>
      error.reason === "BadRequest" && error.description !== undefined
        ? Effect.void
        : Effect.fail(error),
    ),
  );
  if ((yield* findNotification(notificationId)) !== undefined) {
    return yield* new NotificationDeleteUnconfirmed({ notificationId });
  }
});

/**
 * The notifications other than `own` that a create of this resource whose
 * answer was lost made after its retry claimed its own: silent, holding
 * its token in `name`, and of the type state records.
 */
const strays = Effect.fn(function* (recorded: Recorded, own: string) {
  const found: Array<NotificationApi.NotificationDetail> = [];
  for (const entry of yield* attemptRows(recorded)) {
    if (entry.notificationId === own) continue;
    const live = yield* findNotification(entry.notificationId);
    if (
      live !== undefined &&
      live.name === entry.name &&
      live.notificationType === recorded.type &&
      unappliedEvents(live, SILENT).length === 0
    ) {
      found.push(live);
    }
  }
  return found;
});

/** Scrub and remove each of {@link strays}. */
const removeStrays = Effect.fn(function* (recorded: Recorded, own: string) {
  const found = yield* strays(recorded, own);
  if (found.length > 0) yield* (yield* Target).assertDeletable;
  for (const live of found) yield* scrubAndRemove(live);
});

/**
 * The id of a notification of an older generation of this resource that
 * is still there under `RemovalPolicy.retain()`, while a replacement is in
 * flight or its removal of the old one has not finished: the engine would
 * keep it, and it would send beside the new one.
 */
const retainedGeneration = Effect.fn(function* (fqn: string) {
  if ((yield* Stack).resources[fqn]?.RemovalPolicy !== "retain") return undefined;
  const row = yield* stateRow(fqn, TYPE);
  let old = row?.status === "replacing" || row?.status === "replaced" ? row.old : undefined;
  while (old !== undefined) {
    const attr = old.attr as Recorded | undefined;
    if (attr !== undefined) {
      const notificationId = attr.notificationId ?? (yield* findAttempt(attr))?.notificationId;
      if (notificationId !== undefined && (yield* findNotification(notificationId)) !== undefined) {
        return notificationId;
      }
    }
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return undefined;
});

/**
 * Bring the notification to the props: read it, check the witness and the
 * channel, then write the name, every switch, the scope and every channel
 * field, secrets included, and read it back. Secrets are never read, so the
 * write is sent every time.
 */
const converge = Effect.fn(function* (input: {
  readonly current: Recorded & { readonly notificationId: string };
  readonly desired: DesiredNotification;
  readonly owner: Owner;
}) {
  const { current, desired } = input;
  const { notificationId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", notificationId);
  const readLive = Effect.flatMap(findNotification(notificationId), (live) =>
    live === undefined ? Effect.fail(gone(notificationId)) : Effect.succeed(live),
  );
  const live = yield* readLive;
  if (!witnessed(live.name, current, expected)) {
    return yield* new NotificationOwnershipChanged({ notificationId, reason: "name" });
  }
  if (!sameChannel(live, current)) {
    return yield* new NotificationOwnershipChanged({ notificationId, reason: "channel" });
  }
  const channelId = NotificationApi.channelIdOf(live)!;
  yield* refuseUnknownProjects(desired.projectIds, live.projectIds ?? []);
  yield* target.assertWritable;
  yield* NotificationApi.update({
    notificationId,
    channelId,
    name: expected,
    events: switches(desired.events),
    channel: desired.channel,
    // `null` clears a scope. A row without the field is of a release that
    // has none, where a declared scope was refused already.
    ...(live.projectIds === undefined ? {} : { projectIds: desired.projectIds }),
  });
  const written = yield* readLive;
  if (
    written.notificationType !== live.notificationType ||
    NotificationApi.channelIdOf(written) !== channelId
  ) {
    return yield* new NotificationOwnershipChanged({ notificationId, reason: "channel" });
  }
  const stored = written.projectIds ?? [];
  const dropped = desired.projectIds?.filter((id) => !stored.includes(id)) ?? [];
  if (dropped.length > 0) {
    return yield* new NotificationApi.NotificationProjectsNotFound({
      notificationId,
      projectIds: dropped,
    });
  }
  const fields = unapplied(written, expected, desired);
  if (fields.length > 0) return yield* new NotificationWriteNotApplied({ notificationId, fields });
  return {
    notificationId,
    type: desired.channel.type,
    channelId,
    events: desired.events,
    ...scopeAttribute(desired.projectIds),
    settings: settingsOf(desired.channel),
    target: current.target,
    markerValue: expected,
    ...(current.attempt === undefined ? {} : { attempt: current.attempt }),
  } satisfies NotificationAttributes;
});

/**
 * The recorded attributes with the switches and the channel fields that are
 * not secrets as the row holds them, once its name and channel are still
 * this resource's: what drift detection compares with state.
 */
const observe = Effect.fn(function* (fqn: string, recorded: NotificationAttributes) {
  const { notificationId } = recorded;
  const live = yield* findNotification(notificationId);
  if (live === undefined) return yield* gone(notificationId);
  const expected = workloadMarker(yield* currentOwner(fqn), "created", notificationId);
  if (!witnessed(live.name, recorded, expected)) {
    return yield* new NotificationOwnershipChanged({ notificationId, reason: "name" });
  }
  if (!sameChannel(live, recorded)) {
    return yield* new NotificationOwnershipChanged({ notificationId, reason: "channel" });
  }
  const { projectIds: _, ...rest } = recorded;
  return {
    ...rest,
    events: eventsOf(live),
    ...scopeAttribute(live.projectIds),
    settings: liveSettings(live) ?? {},
  } satisfies NotificationAttributes;
});

/** Whether the live row differs from what the props would write, secrets aside. */
const drifted = Effect.fn(function* (output: NotificationAttributes, desired: DesiredNotification) {
  const live = yield* findNotification(output.notificationId);
  if (live === undefined || output.markerValue === undefined) return true;
  return !sameChannel(live, output) || unapplied(live, output.markerValue, desired).length > 0;
});

export const NotificationProvider = () =>
  Provider.succeed(Notification, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["notificationId", "channelId"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new NotificationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, NotificationTypeChanged);
      // Checked before any replacement returns, so the plan never prints a
      // credential in a field it shows. Props not resolved yet are checked
      // at apply.
      const desired = isResolved(news) ? yield* checkProps(news as NotificationProps) : undefined;
      if (desired !== undefined && desired.projectIds !== null) {
        yield* requireRelease("Notification projectIds");
      }
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      const replace = { action: "replace" } as const;
      const channel = (news as { readonly channel?: unknown }).channel;
      const type = isRecord(channel) ? channel.type : undefined;
      if (!isResolved(type) || type !== recorded.type) {
        // The engine would keep a retained old notification sending beside
        // the new one, so a replacement that might happen is refused before
        // any write.
        if ((yield* Stack).resources[fqn]?.RemovalPolicy === "retain") {
          return yield* new NotificationUnsupported({
            reason: "retained",
            notificationId: recorded.notificationId,
          });
        }
        return replace;
      }
      // An older generation still there, now under retain(), would be
      // dropped from state still sending once this one settles.
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new NotificationUnsupported({ reason: "retained", notificationId: retained });
      }
      if (recorded.notificationId === undefined || recorded.channelId === undefined) {
        return undefined;
      }
      if (!(yield* notificationExists(recorded))) return replace;
      if (desired === undefined) return undefined;
      // Undefined leaves the engine to compare the props, Redacted values
      // included, so a changed secret is written without being read.
      const changed =
        (yield* drifted(recorded, desired)) ||
        (yield* strays(recorded, recorded.notificationId)).length > 0;
      if (changed) return { action: "update" as const };
      // The same projects in another order, or named twice, are no change.
      const scoped = (props: NotificationProps) => ({
        ...props,
        projectIds: scopeOf(props.projectIds),
      });
      return olds !== undefined &&
        !havePropsChanged(scoped(olds as NotificationProps), scoped(news as NotificationProps))
        ? { action: "noop" as const }
        : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new NotificationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, NotificationTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.notificationId === undefined || recorded.channelId === undefined) {
          return output;
        }
        if (!(yield* notificationExists(recorded))) return undefined;
        return yield* observe(fqn, recorded);
      }
      const notificationId = (olds as { readonly notificationId?: unknown } | undefined)
        ?.notificationId;
      if (notificationId !== undefined) {
        return yield* new NotificationUnsupported({
          reason: "adoption",
          notificationId: typeof notificationId === "string" ? notificationId : undefined,
        });
      }
      // With no state row, the engine admits a fresh declaration before it
      // renders the plan, so its props are checked here: a credential in a
      // field the plan prints never reaches it. With a row, it recovers a
      // create that was recorded, and the props are the ones it was sent with.
      if (previous === undefined && (yield* stateRow(fqn, TYPE)) === undefined) {
        yield* checkProps(olds as NotificationProps);
      }
      // A create is sent only once its token is in state, so a row without
      // attributes sent nothing, and no notification is claimed by its name.
      return undefined;
    }),

    /**
     * Every notification an Alchemy stack created on the target, from any
     * stack and stage: those whose name is a `created` marker naming the
     * notification's own id. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the
     * origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const listed: Array<NotificationAttributes> = [];
      for (const row of yield* NotificationApi.all()) {
        const marker = decodeMarker(row.name);
        if (marker?.origin !== "created" || marker.projectId !== row.notificationId) continue;
        const live = yield* findNotification(row.notificationId);
        if (live === undefined || live.name !== row.name) continue;
        listed.push({ ...toAttributes(live, stamp), markerValue: live.name });
      }
      return listed;
    }),

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new NotificationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, NotificationTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      if (stamp.instanceId === undefined) {
        return yield* new NotificationUnsupported({ reason: "cloud", notificationId: undefined });
      }
      // An older release would drop the scope and report every project.
      if (desired.projectIds !== null) yield* requireRelease("Notification projectIds");
      const owner = yield* currentOwner(fqn);
      const retained = yield* retainedGeneration(fqn);
      if (retained !== undefined) {
        return yield* new NotificationUnsupported({ reason: "retained", notificationId: retained });
      }
      // A type change is planned as a replacement, so the recorded type is
      // the declared one; a write of another type Dokploy refuses with
      // NotificationTypeMismatch.
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      let current =
        recorded?.notificationId === undefined
          ? undefined
          : { ...recorded, notificationId: recorded.notificationId };
      if (current === undefined && recorded !== undefined) {
        const found = yield* findAttempt(recorded);
        if (found !== undefined) {
          // Recorded before the marker replaces the token the row is found by.
          current = { ...recorded, notificationId: found.notificationId };
          yield* checkpoint(current);
        }
      }
      if (current === undefined) {
        // The token is in state before the create is sent, and a retry
        // claims only a row that holds it: never one by its name.
        const token = recorded?.attempt ?? randomUUID();
        const attempt: NotificationAttempt = {
          attempt: token,
          target: stamp,
          type: desired.channel.type,
        };
        yield* target.assertWritable;
        yield* refuseUnknownProjects(desired.projectIds, []);
        if (!(yield* checkpoint(attempt))) return yield* new NotificationRepairNeedsDeploy({ fqn });
        // Every event off until the full write, so a create that lands
        // while its answer is lost sends nothing.
        const sent = yield* Effect.result(
          NotificationApi.create({
            name: attemptName(token),
            events: SILENT,
            channel: desired.channel,
          }),
        );
        const refused = Result.isFailure(sent) ? sent.failure : undefined;
        // The one refusal that proves no row was inserted.
        if (refused?._tag === "Dokploy.NotificationInputRefused") return yield* refused;
        // Dokploy answers no id: the row is found by its token. Its handler
        // has finished once an answer arrives, so then the lookup is final.
        const made = yield* findAttempt(attempt);
        if (made === undefined) {
          if (refused?._tag === "Dokploy.RequestFailed" && refused.reason === "BadRequest") {
            return yield* refused;
          }
          return yield* new NotificationCreateUnconfirmed({ fqn });
        }
        current = { ...attempt, notificationId: made.notificationId };
        yield* checkpoint(current);
      }
      yield* removeStrays(current, current.notificationId);
      return yield* converge({ current, desired, owner });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, NotificationTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const notificationId =
        recorded.notificationId ?? (yield* findAttempt(recorded))?.notificationId;
      if (notificationId === undefined) return;
      const live = yield* findNotification(notificationId);
      if (live !== undefined) {
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
          if (
            listed?.origin !== "created" ||
            listed.projectId !== notificationId ||
            live.name !== recorded.markerValue
          ) {
            return yield* new NotificationOwnershipChanged({ notificationId, reason: "name" });
          }
        } else {
          const expected = workloadMarker(yield* currentOwner(fqn), "created", notificationId);
          if (!witnessed(live.name, recorded, expected)) {
            return yield* new NotificationOwnershipChanged({ notificationId, reason: "name" });
          }
        }
        if (!sameChannel(live, recorded)) {
          return yield* new NotificationOwnershipChanged({ notificationId, reason: "channel" });
        }
      }
      yield* target.assertDeletable;
      yield* removeStrays(recorded, notificationId);
      if (live !== undefined) yield* scrubAndRemove(live);
    }),
  });
