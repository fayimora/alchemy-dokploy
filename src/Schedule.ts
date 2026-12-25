import { randomUUID } from "node:crypto";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Effect } from "effect";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import * as ScheduleApi from "./api/schedule.ts";
import { MAX_CRON_LENGTH, nextRun } from "./internal/Cron.ts";
import { confirmedExists, existsNow, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  attemptText,
  holdsToken,
  isWitnessed,
  keepsDescription,
  mayBeUnidentified,
} from "./internal/RowOwnership.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import {
  checkpointAttributes,
  destroyUnfinishedAdvice,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { markerLabel, workloadMarker } from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Schedule";

/**
 * Where the command runs: in the container of an application, or of one
 * service of a Compose, on the Dokploy server or on the remote server the
 * workload runs on. Either must be managed by an Alchemy stack: this one or
 * another.
 */
export type ScheduleWorkload =
  | { readonly applicationId: string }
  | { readonly composeId: string; readonly service: string };

export interface ScheduleProps {
  /**
   * What the command runs in. Changing it replaces the schedule: the old
   * one is deleted, and shown gone, before the new one is created.
   */
  workload: ScheduleWorkload;
  /**
   * When to run, as a cron expression Dokploy's scheduler reads: five
   * fields, or six with seconds first, or a macro such as `@daily`.
   */
  cron: string;
  /**
   * The command, run with `<shell> -c` in a running container of the
   * workload. It sits in state and attributes as given: keep secrets in
   * the workload's env and read them from there.
   */
  command: string;
  /** Default `sh`, which `busybox` and Alpine images have; Dokploy's own default `bash` is often missing. */
  shell?: "sh" | "bash";
  /** An IANA time zone for `cron`, such as `Europe/Berlin`. Default UTC. */
  timezone?: string;
  /** Default `true`. */
  enabled?: boolean;
  /** Display name. Defaults to a generated name. */
  name?: string;
}

export interface ScheduleAttributes {
  scheduleId: string;
  /** Dokploy's generated name for the schedule, such as `schedule-hack-neural-card-3k4axr`. */
  appName: string;
  name: string;
  /** What the command runs in. */
  workload: ScheduleWorkload;
  cron: string;
  command: string;
  shell: "sh" | "bash";
  timezone?: string;
  enabled: boolean;
  /** The Dokploy instance and organization the schedule lives in. */
  target: TargetStamp;
  /**
   * The remote server the workload ran on when the schedule was made, where
   * Dokploy runs the command. Absent for the Dokploy server itself.
   */
  serverId?: string;
  /** That server's Swarm node, which each write and delete checks again. */
  nodeId?: string;
  /**
   * The ownership marker. Where the row has a `description`, it holds this
   * marker, and destroy and every write go ahead only while it still does.
   * Dokploy v0.32.0 has no such field, so there `scheduleId` alone names
   * the row.
   */
  markerValue?: string;
  /** The create's random token, kept until the name and the marker replace it in the row. */
  attempt?: string;
  /** Whether the create sent that token in the row's name; kept as long as `attempt`. */
  tokenInName?: true;
}

/**
 * What state holds from right before the create is sent until Dokploy
 * answers it: the random token the create puts in the row, which is
 * the only thing a retry claims a schedule by, and the server and Swarm
 * node checked for the workload, which a retry checks again.
 */
interface ScheduleAttempt {
  readonly attempt: string;
  readonly target: TargetStamp;
  readonly workload: ScheduleWorkload;
  readonly serverId?: string;
  readonly nodeId?: string;
  /**
   * The create sends the token in `name` too, which every release keeps.
   * Absent in state an older provider version wrote, whose create sent it
   * only in `description`.
   */
  readonly tokenInName?: true;
  readonly scheduleId?: undefined;
  readonly markerValue?: undefined;
}

type Recorded = ScheduleAttributes | ScheduleAttempt;

export type Schedule = Resource<
  "Dokploy.Schedule",
  ScheduleProps,
  ScheduleAttributes,
  never,
  Providers
>;

/**
 * A cron job Dokploy runs in the container of an application or a Compose
 * service: at each time `cron` gives, `docker exec <container> <shell> -c
 * <command>`, and each run leaves a deployment row with its log. For a
 * workload on a remote server, Dokploy runs that command on the server over
 * SSH; the schedule records the server and refuses to follow the workload
 * to another one.
 *
 * Ownership is the row's `description`, which holds the marker, and on
 * Dokploy v0.32.0, which has no such field, the id state records. A change
 * of workload replaces the schedule, deleting the old one first, so the
 * two never run side by side. Existing schedules cannot be adopted.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * yield* Dokploy.Schedule("Cleanup", {
 *   workload: { composeId: stack.composeId, service: "worker" },
 *   cron: "0 3 * * *",
 *   timezone: "Europe/Berlin",
 *   command: "rm -rf /tmp/cache/*",
 * });
 * ```
 */
export const Schedule = Resource<Schedule>(TYPE);

/** A prop is invalid or not supported. Nothing was sent. */
export class ScheduleInvalidProps extends Data.TaggedError("Dokploy.ScheduleInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy Schedule ${this.reason} Nothing was written.`;
  }
}

/**
 * The props ask for something this provider does not do: adopt an
 * existing schedule, run in a workload no Alchemy stack manages, move a
 * schedule to another workload in place, or replace one that
 * `RemovalPolicy.retain()` keeps. Nothing was written.
 */
export class ScheduleUnsupported extends Data.TaggedError("Dokploy.ScheduleUnsupported")<{
  /**
   * `remote-server` is deprecated and never raised: a workload on a remote
   * server is supported. It stays so that code handling it still compiles.
   */
  readonly reason: "adoption" | "remote-server" | "unmanaged" | "move" | "retained";
  /** The schedule id for `adoption`, `move` and `retained`, the workload id otherwise. */
  readonly id: string | undefined;
  /** For `move`: the engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished?: boolean;
}> {
  override get message() {
    if (this.reason === "adoption") {
      return `Adopting an existing Dokploy schedule${this.id === undefined ? "" : ` (${this.id})`} is not supported, so nothing was written. Remove scheduleId to create a new one.`;
    }
    if (this.reason === "remote-server") {
      return `Dokploy workload ${this.id} runs on a remote server, which this provider does not support, so no schedule was written for it.`;
    }
    if (this.reason === "unmanaged") {
      return `Dokploy workload ${this.id} holds no ownership marker of an Alchemy stack, so no schedule was written for it. A schedule runs only in an application or Compose an Alchemy stack manages.`;
    }
    if (this.reason === "retained") {
      return `Dokploy schedule ${this.id} is kept by RemovalPolicy.retain(), so no schedule replacing it in another workload was written: both would run. Deploy without retain() so the old one is deleted first, then add retain() back.`;
    }
    const next = this.destroyUnfinished
      ? destroyUnfinishedAdvice("schedule")
      : "Deploy again: the plan replaces it.";
    return `Dokploy schedule ${this.id} would move to another workload in place, which this provider never does, so nothing was written. ${next}`;
  }
}

/** More than one schedule holds this resource's create token, so none is claimed. */
export class ScheduleOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ScheduleOwnershipAmbiguous",
)<{
  readonly scheduleIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy schedules hold this resource's create token: ${this.scheduleIds.join(", ")}. Delete the extra ones in the dashboard and deploy again.`;
  }
}

/**
 * An older provider version may have sent a create and kept its token only
 * in the row's `description`, and the Dokploy release that runs now has
 * dropped that field, so nothing shows whether one of the workload's
 * schedules is that one. Nothing was sent.
 */
export class ScheduleAttemptUnidentifiable extends Data.TaggedError(
  "Dokploy.ScheduleAttemptUnidentifiable",
)<{
  readonly workloadId: string;
  /** The workload's schedules, one of which may be the create's. */
  readonly scheduleIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `An older version of this provider may have created a schedule for Dokploy workload ${this.workloadId}, and marked it only in its description, which Dokploy v0.32.0 removed. So the provider cannot tell whether it is one of the workload's schedules (${this.scheduleIds.join(", ")}), and nothing was sent. That create left its schedule disabled. Look for it in the dashboard and delete it if you find it. Then remove only this Schedule declaration and deploy, which forgets the attempt, and restore the declaration.`;
  }
}

/**
 * The row no longer holds the description or the workload state
 * recorded, so it is not shown to be this resource's. Nothing was changed.
 */
export class ScheduleOwnershipChanged extends Data.TaggedError("Dokploy.ScheduleOwnershipChanged")<{
  readonly scheduleId: string;
  readonly reason: "description" | "workload";
}> {
  override get message() {
    const what =
      this.reason === "description"
        ? "its description no longer holds this resource's marker"
        : "it runs in another workload than the one recorded";
    return `Dokploy schedule ${this.scheduleId} is not shown to be this resource's: ${what}. Nothing was changed. Check it in the dashboard.`;
  }
}

/**
 * The workload runs on another server than the one the schedule was made
 * for, or moved between a remote server and the Dokploy server, as a
 * transfer in the dashboard does. Dokploy runs an enabled schedule
 * wherever its workload runs at each tick, but this provider writes and
 * deletes nothing there, so nothing was written or deleted.
 */
export class ScheduleWorkloadMoved extends Data.TaggedError("Dokploy.ScheduleWorkloadMoved")<{
  readonly workloadId: string;
  /** The schedule, or for a create not yet answered the row that holds its token, if any. */
  readonly scheduleId: string | undefined;
  /** The server state records, `null` for the Dokploy server. */
  readonly serverId: string | null;
  /** The server the workload runs on now, `null` for the Dokploy server. */
  readonly live: string | null;
  /**
   * For a create whose answer state does not hold yet: its token, which the
   * row it made holds as `alchemy-create-attempt/v1/<token>`.
   */
  readonly attempt?: string;
}> {
  override get message() {
    const place = (serverId: string | null) =>
      serverId === null ? "the Dokploy server" : `server ${serverId}`;
    const moved = `Dokploy workload ${this.workloadId} runs on ${place(this.live)}, not on ${place(this.serverId)}`;
    const restore =
      "remove only this Schedule declaration, apply that removal, then restore the declaration: the deploy makes the schedule where the workload runs now.";
    if (this.attempt !== undefined) {
      const token = attemptText(this.attempt);
      if (this.scheduleId === undefined) {
        return `${moved}, where this schedule's create was checked, so nothing was written or deleted. No schedule of the workload holds the create's token (${token}), so none was made. To make it, ${restore}`;
      }
      return `${moved}, where this schedule's create was sent, so nothing was written or deleted. That create made schedule ${this.scheduleId}, disabled, with ${token} as its name or description. Delete that schedule in the dashboard, then ${restore}`;
    }
    const schedule =
      this.scheduleId === undefined ? "this schedule" : `schedule ${this.scheduleId}`;
    return `${moved}, where ${schedule} was made, so nothing was written or deleted. Dokploy runs an enabled schedule wherever its workload runs at each tick, so it may already run on ${place(this.live)}; only this provider does not follow it. To keep it, delete ${schedule} in the dashboard: the next deploy makes it again where the workload runs now, and a destroy finds it gone. Before a planned transfer, deploy the schedule with enabled: false, so it does not run in the new place before then.`;
  }
}

/**
 * The schedule row names a server of its own. Dokploy's delete removes the
 * schedule's log folder on that server, not on the workload's
 * (`packages/server/src/services/schedule.ts:142-160`, v0.31.4), and this
 * provider never sets it for a schedule in a workload, so nothing was
 * written or deleted.
 */
export class ScheduleServerOverridden extends Data.TaggedError("Dokploy.ScheduleServerOverridden")<{
  readonly scheduleId: string;
  /** The server the row names. */
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy schedule ${this.scheduleId} names server ${this.serverId} as its own, apart from its workload's server, and Dokploy's delete would act there, so nothing was written or deleted. This provider never sets that field for a schedule in an application or Compose. Clear it with Dokploy's schedule.update, sending serverId null with the schedule's other fields, then run again.`;
  }
}

/**
 * Nuke deletes no schedule of a workload on a remote server: it reads no
 * state, so it has no recorded Swarm node to show that the server's address
 * still reaches the machine Dokploy's delete would act on. Nothing was sent.
 */
export class ScheduleNukeRemoteRefused extends Data.TaggedError(
  "Dokploy.ScheduleNukeRemoteRefused",
)<{
  readonly scheduleId: string;
  /** The server it was listed on, or its workload runs on now. */
  readonly serverId: string;
}> {
  override get message() {
    return `Nuke left Dokploy schedule ${this.scheduleId} of a workload on server ${this.serverId}: nuke reads no state, so it has no recorded Swarm node to check that the server's address still reaches the machine that holds the schedule's logs. Nothing was sent. Destroy it from the stack that created it, or delete it in the dashboard.`;
  }
}

/**
 * Dokploy accepted the write, but a read right after it does not hold
 * every declared field. The next deploy writes it again.
 */
export class ScheduleWriteNotApplied extends Data.TaggedError("Dokploy.ScheduleWriteNotApplied")<{
  readonly scheduleId: string;
  readonly fields: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy accepted the write of schedule ${this.scheduleId}, but it does not hold the declared ${this.fields.join(", ")}. Deploy again.`;
  }
}

/** Dokploy answered the delete, but the schedule is still there. */
export class ScheduleDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.ScheduleDeleteUnconfirmed",
)<{
  readonly scheduleId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of schedule ${this.scheduleId}, but still has it. Run the destroy again.`;
  }
}

/**
 * The schedule would be created where state cannot record its create
 * token first, as in drift repair, so a create whose answer is lost
 * could not be found again. Nothing was written.
 */
export class ScheduleRepairNeedsDeploy extends Data.TaggedError(
  "Dokploy.ScheduleRepairNeedsDeploy",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `The Dokploy schedule of ${this.fqn} would be created again where state cannot record the attempt first, as in drift repair, so nothing was written. Run a deploy, which makes it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ScheduleTypeChanged extends Data.TaggedError("Dokploy.ScheduleTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("Schedule", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ScheduleRenameUnsupported extends Data.TaggedError(
  "Dokploy.ScheduleRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("Schedule", this.fqn, this.formerFqns);
  }
}

/** The props, checked, with defaults filled in. */
export interface DesiredSchedule {
  readonly workload: ScheduleWorkload;
  readonly cron: string;
  readonly command: string;
  readonly shell: "sh" | "bash";
  readonly timezone: string | undefined;
  readonly enabled: boolean;
  readonly name: string | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

const invalid = (field: string, reason: string) => new ScheduleInvalidProps({ field, reason });

const kindOf = (workload: ScheduleWorkload): ScheduleApi.ScheduleKind =>
  "applicationId" in workload ? "application" : "compose";

const idOf = (workload: ScheduleWorkload) =>
  "applicationId" in workload ? workload.applicationId : workload.composeId;

const sameWorkload = (a: ScheduleWorkload, b: ScheduleWorkload) =>
  "applicationId" in a
    ? "applicationId" in b && a.applicationId === b.applicationId
    : "composeId" in b && a.composeId === b.composeId && a.service === b.service;

/** Fail unless `value` is an application, or a Compose and one of its services. */
export const checkWorkload = (
  value: unknown,
): Effect.Effect<ScheduleWorkload, ScheduleInvalidProps> => {
  if (isRecord(value)) {
    const keys = Object.keys(value).sort().join(",");
    if (keys === "applicationId" && isText(value.applicationId)) {
      return Effect.succeed({ applicationId: value.applicationId });
    }
    if (keys === "composeId,service" && isText(value.composeId) && isText(value.service)) {
      return Effect.succeed({ composeId: value.composeId, service: value.service });
    }
  }
  return Effect.fail(
    invalid(
      "workload",
      "must be { applicationId } or { composeId, service }, each a non-empty string.",
    ),
  );
};

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/**
 * Check the props before any request. Fails with the first refusal, which
 * names a field and never the command.
 */
export const checkProps = Effect.fn(function* (props: ScheduleProps) {
  const scheduleId = (props as { readonly scheduleId?: unknown }).scheduleId;
  if (scheduleId !== undefined) {
    return yield* new ScheduleUnsupported({
      reason: "adoption",
      id: typeof scheduleId === "string" ? scheduleId : undefined,
    });
  }
  const workload = yield* checkWorkload(props.workload);
  if (props.timezone !== undefined && !(isText(props.timezone) && isTimeZone(props.timezone))) {
    return yield* invalid("timezone", "must be an IANA time zone, such as Europe/Berlin.");
  }
  if (!isText(props.cron)) return yield* invalid("cron", "must be a non-empty string.");
  const run = nextRun(props.cron, props.timezone);
  if (!run.ok) {
    return yield* invalid(
      "cron",
      {
        parse: "is not a cron expression Dokploy's scheduler reads.",
        never: "has no next run, so Dokploy would never run it.",
        "too-long": `must be at most ${MAX_CRON_LENGTH} characters.`,
      }[run.reason],
    );
  }
  if (!isText(props.command)) return yield* invalid("command", "must be a non-empty string.");
  if (props.shell !== undefined && props.shell !== "sh" && props.shell !== "bash") {
    return yield* invalid("shell", "must be sh or bash.");
  }
  if (props.enabled !== undefined && typeof props.enabled !== "boolean") {
    return yield* invalid("enabled", "must be a boolean.");
  }
  if (props.name !== undefined && !isText(props.name)) {
    return yield* invalid("name", "must be a non-empty string.");
  }
  return {
    workload,
    cron: props.cron,
    command: props.command,
    shell: props.shell ?? "sh",
    timezone: props.timezone,
    enabled: props.enabled ?? true,
    name: props.name,
  } satisfies DesiredSchedule;
});

/** The full write that gives the row the declared settings, `description` and workload. */
const writeOf = (
  desired: DesiredSchedule,
  name: string,
  description: string,
): ScheduleApi.ScheduleWrite => ({
  name,
  description,
  cronExpression: desired.cron,
  command: desired.command,
  shellType: desired.shell,
  ...("applicationId" in desired.workload
    ? { scheduleType: "application", applicationId: desired.workload.applicationId }
    : {
        scheduleType: "compose",
        composeId: desired.workload.composeId,
        serviceName: desired.workload.service,
      }),
  timezone: desired.timezone ?? null,
  enabled: desired.enabled,
});

/** Whether the row runs in exactly `workload`: its kind, its id and, for a Compose, its service. */
const runsIn = (row: ScheduleApi.ScheduleRow, workload: ScheduleWorkload) =>
  "applicationId" in workload
    ? row.scheduleType === "application" &&
      row.applicationId === workload.applicationId &&
      row.composeId === null
    : row.scheduleType === "compose" &&
      row.composeId === workload.composeId &&
      row.serviceName === workload.service &&
      row.applicationId === null;

/** The fields of `write` the row does not hold. A row without a `description` lacks none. */
const unapplied = (row: ScheduleApi.ScheduleRow, write: ScheduleApi.ScheduleWrite) => {
  const fields: Array<string> = [];
  if (row.name !== write.name) fields.push("name");
  if (keepsDescription(row) && row.description !== write.description) fields.push("description");
  if (row.cronExpression !== write.cronExpression) fields.push("cron");
  if (row.command !== write.command) fields.push("command");
  if (row.shellType !== write.shellType) fields.push("shell");
  if (row.timezone !== write.timezone) fields.push("timezone");
  if (row.enabled !== write.enabled) fields.push("enabled");
  return fields;
};

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

const findSchedule = (scheduleId: string) =>
  ScheduleApi.one(scheduleId).pipe(
    Effect.catchTag("Dokploy.ScheduleNotFound", () => Effect.undefined),
  );

/** The workload's schedules; none once the workload is gone, which takes them with it. */
const workloadSchedules = (workload: ScheduleWorkload) =>
  ScheduleApi.list(kindOf(workload), idOf(workload)).pipe(
    Effect.catchTags({
      "Dokploy.ApplicationNotFound": () => Effect.succeed([]),
      "Dokploy.ComposeNotFound": () => Effect.succeed([]),
    }),
  );

/**
 * Where a schedule's workload runs: the remote server and its Swarm node,
 * or neither for the Dokploy server.
 */
interface Placed {
  readonly serverId?: string;
  readonly nodeId?: string;
}

/** What state records of a generation: its schedule id, once known, and where its workload runs. */
type RecordedPlacement = Placed & { readonly scheduleId?: string };

/**
 * Where the workload runs now, whose row says `live`. With `recorded`,
 * a generation state holds, it must run where that generation was made: on
 * the recorded server, or on the Dokploy server when none is recorded,
 * which also covers state written before remote servers were supported,
 * since those schedules could only be made there. Otherwise
 * {@link ScheduleWorkloadMoved}. On a remote server, the server must take
 * workloads and its Swarm must be one ready manager node, the recorded one
 * when a node is recorded (`WorkloadServerUnusable` otherwise).
 * `cluster.getNodes` fails when Dokploy cannot reach the server, so an
 * unreachable server never passes.
 */
const placeOn = Effect.fn(function* (
  workload: ScheduleWorkload,
  live: string | null,
  recorded: RecordedPlacement | undefined,
) {
  const expected = recorded === undefined ? live : (recorded.serverId ?? null);
  if (live !== expected) {
    return yield* new ScheduleWorkloadMoved({
      workloadId: idOf(workload),
      scheduleId: recorded?.scheduleId,
      serverId: expected,
      live,
    });
  }
  if (live === null) return {} satisfies Placed;
  const placement = yield* serverPlacement(live, recorded?.nodeId);
  return { serverId: placement.serverId, nodeId: placement.nodeId } satisfies Placed;
});

/**
 * The server the workload runs on now, `null` for the Dokploy server,
 * once its row shows it holds the ownership marker of an Alchemy stack,
 * any stack, for its own id.
 */
const managedServer = Effect.fn(function* (workload: ScheduleWorkload) {
  const id = idOf(workload);
  const row = yield* ScheduleApi.workload(kindOf(workload), id);
  const value = "labelsSwarm" in row ? markerLabel(row.labelsSwarm) : row.description;
  const marker = typeof value === "string" ? decodeMarker(value) : undefined;
  if (marker?.projectId !== id) {
    return yield* new ScheduleUnsupported({ reason: "unmanaged", id });
  }
  return row.serverId;
});

/**
 * Fail unless the workload holds the ownership marker of an Alchemy stack
 * and runs where {@link placeOn} accepts. The placement to record.
 */
const checkTarget = Effect.fn(function* (workload: ScheduleWorkload, recorded?: RecordedPlacement) {
  return yield* placeOn(workload, yield* managedServer(workload), recorded);
});

/**
 * Fail unless the recorded server, if any, takes workloads and its Swarm is
 * the recorded node, ready. Only Swarm and the server row are read, never
 * the workload, so each guard below reads what authorizes its request
 * after this, and a transfer while this runs shows in that read.
 */
const checkNode = (recorded: Placed) =>
  recorded.serverId === undefined
    ? Effect.void
    : Effect.asVoid(serverPlacement(recorded.serverId, recorded.nodeId));

/**
 * Fail unless the workload holds its marker and runs where `recorded`
 * says, checked right before a create is sent: the node first, then the
 * workload's row. Dokploy runs the command on the server the workload runs
 * on at each tick (`packages/server/src/utils/schedules/utils.ts:59-109`,
 * v0.31.4).
 */
const authorizeCreate = Effect.fn(function* (workload: ScheduleWorkload, recorded: Placed) {
  yield* checkNode(recorded);
  const live = yield* managedServer(workload);
  const expected = recorded.serverId ?? null;
  if (live !== expected) {
    return yield* new ScheduleWorkloadMoved({
      workloadId: idOf(workload),
      scheduleId: undefined,
      serverId: expected,
      live,
    });
  }
});

/** The server `schedule.one` nests for the row's workload; `undefined` when it nests none. */
const workloadServerOf = (row: ScheduleApi.ScheduleDetail) =>
  row.application !== null
    ? row.application.serverId
    : row.compose !== null
      ? row.compose.serverId
      : undefined;

/**
 * Fail unless the row names no server of its own and nests its workload on
 * the server state records. Dokploy's delete acts on the row's own server
 * first, then the workload's (`packages/server/src/services/schedule.ts:142-160`,
 * v0.31.4).
 */
const checkPlace = Effect.fn(function* (
  live: ScheduleApi.ScheduleDetail,
  recorded: Placed & { readonly workload: ScheduleWorkload },
) {
  if (live.serverId !== null) {
    return yield* new ScheduleServerOverridden({
      scheduleId: live.scheduleId,
      serverId: live.serverId,
    });
  }
  const server = workloadServerOf(live);
  if (server === undefined) {
    return yield* new ScheduleOwnershipChanged({
      scheduleId: live.scheduleId,
      reason: "workload",
    });
  }
  const expected = recorded.serverId ?? null;
  if (server !== expected) {
    return yield* new ScheduleWorkloadMoved({
      workloadId: idOf(recorded.workload),
      scheduleId: live.scheduleId,
      serverId: expected,
      live: server,
    });
  }
});

/**
 * Fail unless `owns` accepts the row as this resource's, it runs in
 * exactly the recorded workload, and it passes {@link checkPlace}.
 */
const checkRow = Effect.fn(function* (
  live: ScheduleApi.ScheduleDetail,
  recorded: Placed & { readonly workload: ScheduleWorkload },
  owns: (row: ScheduleApi.ScheduleRow) => boolean,
) {
  if (!owns(live)) {
    return yield* new ScheduleOwnershipChanged({
      scheduleId: live.scheduleId,
      reason: "description",
    });
  }
  if (!runsIn(live, recorded.workload)) {
    return yield* new ScheduleOwnershipChanged({
      scheduleId: live.scheduleId,
      reason: "workload",
    });
  }
  yield* checkPlace(live, recorded);
});

/**
 * The row read right before an update or delete of it is sent, once
 * {@link checkNode} passed: one `schedule.one` read that {@link checkRow}
 * checks, so the marker, the workload, the workload's server and the
 * row's own server are all read after the node. `undefined` once the row
 * is gone.
 */
const authorize = Effect.fn(function* (
  scheduleId: string,
  recorded: Placed & { readonly workload: ScheduleWorkload },
  owns: (row: ScheduleApi.ScheduleRow) => boolean,
) {
  yield* checkNode(recorded);
  const live = yield* findSchedule(scheduleId);
  if (live !== undefined) yield* checkRow(live, recorded, owns);
  return live;
});

/**
 * Fail unless a recorded schedule still runs where state records, as
 * {@link checkPlace} reads it after {@link checkNode}, so a transfer, a
 * changed node or a server Dokploy cannot reach never plans or reads as
 * unchanged. A schedule on the Dokploy server costs one read of its row and
 * no Swarm read. The row that read found, `undefined` when it found none.
 */
const checkRecorded = Effect.fn(function* (recorded: ScheduleAttributes) {
  yield* checkNode(recorded);
  const live = yield* findSchedule(recorded.scheduleId);
  if (live !== undefined) yield* checkPlace(live, recorded);
  return live;
});

/** The fields of a placement, for attributes and attempts. */
const placedFields = (placed: Placed): Placed => ({
  ...(placed.serverId === undefined ? {} : { serverId: placed.serverId }),
  ...(placed.nodeId === undefined ? {} : { nodeId: placed.nodeId }),
});

/**
 * The schedule an interrupted create made: the one row of the workload
 * that holds the token. Fails with {@link ScheduleAttemptUnidentifiable}
 * when the create sent the token only in `description` and the workload's
 * rows no longer have that field.
 */
const findAttempt = Effect.fn(function* (recorded: Recorded) {
  if (recorded.attempt === undefined) return undefined;
  const rows = yield* workloadSchedules(recorded.workload);
  const found = rows.filter((row) => holdsToken(row, recorded));
  if (found.length > 1) {
    return yield* new ScheduleOwnershipAmbiguous({
      scheduleIds: found.map((row) => row.scheduleId),
    });
  }
  if (found.length === 0 && mayBeUnidentified(rows, recorded)) {
    return yield* new ScheduleAttemptUnidentifiable({
      workloadId: idOf(recorded.workload),
      scheduleIds: rows.map((row) => row.scheduleId),
    });
  }
  return found[0];
});

/**
 * For a create whose first full write has not landed, `moved` with the
 * create's token and the row that holds it, if any, so its advice fits:
 * an established schedule is deleted in the dashboard, a row that holds
 * the token is named by it, and with no row there is nothing to delete.
 * With the schedule's id known, the row is read again, and named by the
 * token only while it still holds it: once the full write landed, it is an
 * established schedule.
 */
const attemptMoved = (recorded: Recorded | undefined) =>
  Effect.fn(function* (moved: ScheduleWorkloadMoved) {
    if (recorded?.attempt === undefined) return yield* moved;
    const found =
      recorded.scheduleId === undefined
        ? yield* findAttempt(recorded)
        : yield* findSchedule(recorded.scheduleId);
    if (
      recorded.scheduleId !== undefined &&
      (found === undefined || !holdsToken(found, recorded))
    ) {
      return yield* moved;
    }
    return yield* new ScheduleWorkloadMoved({
      workloadId: moved.workloadId,
      scheduleId: found?.scheduleId,
      serverId: moved.serverId,
      live: moved.live,
      attempt: recorded.attempt,
    });
  });

/**
 * The id of a schedule of an older generation of this resource that is
 * still there and enabled, while a replacement is in flight. The engine
 * deletes the older ones before the replacement's reconcile, unless
 * `RemovalPolicy.retain()` keeps them; one still enabled would then run
 * beside the new one.
 */
const replacedStillEnabled = Effect.fn(function* (fqn: string) {
  const row = yield* stateRow(fqn, TYPE);
  let old = row?.status === "replacing" ? row.old : undefined;
  while (old !== undefined) {
    const attr = old.attr as Recorded | undefined;
    if (attr !== undefined) {
      // One that cannot be told apart was created disabled, and still is.
      const attempted = findAttempt(attr).pipe(
        Effect.catchTag("Dokploy.ScheduleAttemptUnidentifiable", () => Effect.undefined),
      );
      const scheduleId = attr.scheduleId ?? (yield* attempted)?.scheduleId;
      const live = scheduleId === undefined ? undefined : yield* findSchedule(scheduleId);
      if (live?.enabled === true) return live.scheduleId;
    }
    old = old.status === "replacing" || old.status === "replaced" ? old.old : undefined;
  }
  return undefined;
});

/** The attributes of a row, as Dokploy answers it. */
const toAttributes = (
  row: ScheduleApi.ScheduleRow,
  workload: ScheduleWorkload,
  target: TargetStamp,
): ScheduleAttributes => ({
  scheduleId: row.scheduleId,
  appName: row.appName,
  name: row.name,
  workload,
  cron: row.cronExpression,
  command: row.command,
  shell: row.shellType === "bash" ? "bash" : "sh",
  ...(row.timezone === null ? {} : { timezone: row.timezone }),
  enabled: row.enabled,
  target,
});

/** Whether the workload's list, read now, holds the schedule. */
const listedNow = (output: ScheduleAttributes) =>
  Effect.map(workloadSchedules(output.workload), (rows) =>
    rows.some((row) => row.scheduleId === output.scheduleId),
  );

/** Whether the schedule exists, with a reported absence confirmed by its workload's list. */
const scheduleExists = (output: ScheduleAttributes) =>
  confirmedExists(
    "schedule",
    output.target,
    output.scheduleId,
    Effect.map(findSchedule(output.scheduleId), (live) => live !== undefined),
    listedNow(output),
  );

/**
 * Bring the schedule to the props: read it, check the witness and the
 * workload, then write the whole schedule, the marker in `description`, and
 * read it back.
 */
const converge = Effect.fn(function* (input: {
  readonly current: ScheduleAttributes;
  readonly desired: DesiredSchedule;
  readonly owner: Owner;
  /** Where the workload runs, checked against state. */
  readonly placed: Placed;
}) {
  const { current, desired, placed } = input;
  const { scheduleId } = current;
  const target = yield* Target;
  const expected = workloadMarker(input.owner, "created", scheduleId);
  const readLive = Effect.flatMap(findSchedule(scheduleId), (live) =>
    live === undefined
      ? Effect.fail(new ObjectGone({ object: "schedule", id: scheduleId, replaceable: true }))
      : Effect.succeed(live),
  );
  const live = yield* readLive;
  const owns = (row: ScheduleApi.ScheduleRow) => isWitnessed(row, current, expected);
  const recorded = { workload: current.workload, ...placed };
  // A row that still holds the create's token is named by it.
  yield* checkRow(live, recorded, owns).pipe(
    Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(current)),
  );
  const write = writeOf(desired, desired.name ?? current.name, expected);
  if (unapplied(live, write).length > 0) {
    yield* target.assertWritable;
    const authorized = yield* authorize(scheduleId, recorded, owns).pipe(
      Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(current)),
    );
    if (authorized === undefined) {
      return yield* new ObjectGone({ object: "schedule", id: scheduleId, replaceable: true });
    }
    yield* ScheduleApi.update({ scheduleId, ...write });
    // The row is the only thing to read: Dokploy keeps its jobs in its own
    // process. So this verifies the configuration, not a registered job.
    const written = yield* readLive;
    if (!runsIn(written, current.workload)) {
      return yield* new ScheduleOwnershipChanged({ scheduleId, reason: "workload" });
    }
    const fields = unapplied(written, write);
    if (fields.length > 0) return yield* new ScheduleWriteNotApplied({ scheduleId, fields });
  }
  return {
    scheduleId,
    appName: live.appName,
    name: write.name,
    workload: current.workload,
    cron: desired.cron,
    command: desired.command,
    shell: desired.shell,
    ...(desired.timezone === undefined ? {} : { timezone: desired.timezone }),
    enabled: desired.enabled,
    target: current.target,
    ...placedFields(placed),
    markerValue: expected,
  } satisfies ScheduleAttributes;
});

/** Whether the live row differs from what the props would write. */
const drifted = Effect.fn(function* (output: ScheduleAttributes, desired: DesiredSchedule) {
  const live = yield* findSchedule(output.scheduleId);
  if (live === undefined || output.markerValue === undefined) return true;
  const write = writeOf(desired, desired.name ?? output.name, output.markerValue);
  return !runsIn(live, output.workload) || unapplied(live, write).length > 0;
});

export const ScheduleProvider = () =>
  Provider.succeed(Schedule, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===.
    stables: ["scheduleId", "appName"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ScheduleRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ScheduleTypeChanged);
      if (output === undefined) return undefined;
      const recorded = output as Recorded;
      yield* (yield* Target).bind(recorded.target);
      // The old schedule is deleted, and shown gone, before the new one is
      // created, so the two never both run. Props that would fail are
      // refused here, before the delete.
      const replace = { action: "replace", deleteFirst: true } as const;
      const workload = (news as { readonly workload?: unknown }).workload;
      // A workload made in this deploy is not known yet: check the rest.
      const known: unknown = {
        ...(news as object),
        workload: isResolved(workload) ? workload : { applicationId: "unknown" },
      };
      const desired = isResolved(known) ? yield* checkProps(known as ScheduleProps) : undefined;
      const declared = isResolved(workload)
        ? (desired?.workload ?? (yield* checkWorkload(workload)))
        : undefined;
      if (declared === undefined || !sameWorkload(declared, recorded.workload)) {
        // The engine records the declared policy on the replacement before
        // reconcile runs, and a retained old schedule is never deleted, so a
        // move that might happen is refused before any write.
        if ((yield* Stack).resources[fqn]?.RemovalPolicy === "retain") {
          return yield* new ScheduleUnsupported({ reason: "retained", id: recorded.scheduleId });
        }
        if (declared === undefined) return replace;
        yield* checkTarget(declared);
        return replace;
      }
      if (recorded.scheduleId === undefined) return undefined;
      if (!(yield* scheduleExists(recorded))) {
        yield* checkTarget(declared);
        return replace;
      }
      // A workload moved to another server, a server whose node changed
      // or that cannot be reached, and a row naming a server of its own,
      // fail the plan, also one with nothing to change.
      yield* checkRecorded(recorded).pipe(
        Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(recorded)),
      );
      if (desired === undefined) return undefined;
      return (yield* drifted(recorded, desired)) ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new ScheduleRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ScheduleTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const recorded = output as Recorded | undefined;
      yield* target.bind(recorded?.target);
      if (recorded !== undefined) {
        if (recorded.scheduleId === undefined) return output;
        if (!(yield* scheduleExists(recorded))) return undefined;
        // Drift reads an equal answer as unchanged, so a schedule whose
        // workload moved, or whose server's node changed or cannot be
        // reached, fails rather than read as the attributes state holds.
        // The answer is that last read: a row gone by then is missing once
        // a fresh list of its workload agrees, and fails otherwise.
        const live = yield* checkRecorded(recorded).pipe(
          Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(recorded)),
        );
        if (live !== undefined) return recorded;
        yield* existsNow(
          "schedule",
          recorded.scheduleId,
          Effect.succeed(false),
          listedNow(recorded),
        );
        return undefined;
      }
      const scheduleId = (olds as { readonly scheduleId?: unknown } | undefined)?.scheduleId;
      if (scheduleId !== undefined) {
        return yield* new ScheduleUnsupported({
          reason: "adoption",
          id: typeof scheduleId === "string" ? scheduleId : undefined,
        });
      }
      // The engine admits a replacement with its resolved props before it
      // deletes the schedule replaced: refuse here what reconcile would.
      if (previous !== undefined) yield* checkTarget((yield* checkProps(olds)).workload);
      // A create is sent only once its token is in state, so a row
      // without attributes sent nothing, and no schedule is claimed by
      // its name.
      return undefined;
    }),

    /**
     * Every schedule an Alchemy stack created on the target, from any stack
     * and stage: those whose description is a `created` marker naming the
     * schedule's own id. None on Dokploy v0.32.0, whose rows have no
     * description, so nothing shows which are a stack's. Refuses unless
     * `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const workloads = yield* Effect.forEach(environments, ({ environmentId }) =>
        Effect.all([
          EnvironmentApi.applications(environmentId),
          EnvironmentApi.composes(environmentId),
        ]).pipe(
          Effect.map(([applications, composes]) => [
            ...applications.map((entry) => ({
              kind: "application" as const,
              id: entry.applicationId,
            })),
            ...composes.map((entry) => ({ kind: "compose" as const, id: entry.composeId })),
          ]),
          Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
        ),
      );
      const rows = yield* Effect.forEach(workloads.flat(), ({ kind, id }) =>
        ScheduleApi.list(kind, id).pipe(
          Effect.catchTags({
            "Dokploy.ApplicationNotFound": () => Effect.succeed([]),
            "Dokploy.ComposeNotFound": () => Effect.succeed([]),
          }),
        ),
      );
      const owned = rows.flat().filter((row) => {
        const marker = decodeMarker(row.description ?? "");
        return marker?.origin === "created" && marker.projectId === row.scheduleId;
      });
      // Each with the server its workload runs on now, which the delete
      // checks again with the server's Swarm.
      const listed = yield* Effect.forEach(owned, (row) => {
        const workload: ScheduleWorkload =
          row.applicationId !== null
            ? { applicationId: row.applicationId }
            : { composeId: row.composeId ?? "", service: row.serviceName ?? "" };
        return Effect.gen(function* () {
          const { serverId } = yield* ScheduleApi.workload(kindOf(workload), idOf(workload));
          return [
            {
              ...toAttributes(row, workload, stamp),
              ...(serverId === null ? {} : { serverId }),
              markerValue: row.description!,
            },
          ];
        }).pipe(
          Effect.catchTags({
            "Dokploy.ApplicationNotFound": () => Effect.succeed([]),
            "Dokploy.ComposeNotFound": () => Effect.succeed([]),
          }),
        );
      });
      return listed.flat();
    }),

    // Schedules go before the workloads, environments and projects that hold them.
    nuke: {
      dependsOn: [
        "Dokploy.Application",
        "Dokploy.Compose",
        "Dokploy.Project",
        "Dokploy.Environment",
      ],
    },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ScheduleRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, TYPE, ScheduleTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded | undefined;
      const stamp = yield* target.bind(recorded?.target);
      const desired = yield* checkProps(news);
      if (recorded !== undefined && !sameWorkload(recorded.workload, desired.workload)) {
        return yield* new ScheduleUnsupported({
          reason: "move",
          id: recorded.scheduleId,
          destroyUnfinished: (yield* resumedDestroy(fqn, TYPE, instanceId)) !== undefined,
        });
      }
      const owner = yield* currentOwner(fqn);
      const placed = yield* checkTarget(desired.workload, recorded).pipe(
        Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(recorded)),
      );
      const retained = yield* replacedStillEnabled(fqn);
      if (retained !== undefined) {
        return yield* new ScheduleUnsupported({ reason: "retained", id: retained });
      }
      let current = recorded?.scheduleId === undefined ? undefined : recorded;
      // What a create's row is named once its id is in state, never the token.
      const name = desired.name ?? (yield* createPhysicalName({ id, instanceId }));
      const checkpoint = (attr: Recorded) => checkpointAttributes(fqn, TYPE, instanceId, attr);
      if (current === undefined) {
        const found = recorded === undefined ? undefined : yield* findAttempt(recorded);
        if (found !== undefined) {
          current = {
            ...toAttributes(found, desired.workload, stamp),
            name,
            ...placedFields(placed),
            attempt: recorded!.attempt,
            ...(recorded!.tokenInName === true ? { tokenInName: true } : {}),
          };
          // Recorded before the full write replaces the token it is found by.
          yield* checkpoint(current);
        } else {
          // The token is in state before the create is sent, and a retry
          // claims only a row that holds it: never one by its name.
          const token = recorded?.attempt ?? randomUUID();
          yield* target.assertWritable;
          const attempt = {
            attempt: token,
            target: stamp,
            workload: desired.workload,
            ...placedFields(placed),
            // Also for a token an older provider version drew: this create
            // sends it in the name.
            tokenInName: true,
          } satisfies ScheduleAttempt;
          if (!(yield* checkpoint(attempt))) {
            return yield* new ScheduleRepairNeedsDeploy({ fqn });
          }
          yield* authorizeCreate(desired.workload, attempt).pipe(
            Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(attempt)),
          );
          // Disabled until the full write, so an interrupted create leaves
          // no job running.
          const created = yield* ScheduleApi.create({
            ...writeOf(desired, attemptText(token), attemptText(token)),
            enabled: false,
          });
          current = {
            ...toAttributes(created, desired.workload, stamp),
            name,
            ...placedFields(placed),
            attempt: token,
            tokenInName: true,
          };
          yield* checkpoint(current);
        }
      }
      return yield* converge({ current, desired, owner, placed });
    }),

    delete: Effect.fn(function* ({ fqn, output, force }) {
      yield* refuseTypeChange(fqn, TYPE, ScheduleTypeChanged);
      const target = yield* Target;
      const recorded = output as Recorded;
      yield* target.bind(recorded.target);
      const attempted = findAttempt(recorded).pipe(
        Effect.catchTag("Dokploy.ScheduleAttemptUnidentifiable", (error) =>
          Effect.logWarning(
            `The Dokploy schedule of ${fqn} was forgotten before its id was known. If its create reached Dokploy, it is one of the disabled schedules of workload ${error.workloadId} (${error.scheduleIds.join(", ")}), and nothing shows which. Delete it in the dashboard.`,
          ),
        ),
      );
      const scheduleId = recorded.scheduleId ?? (yield* attempted)?.scheduleId;
      if (scheduleId === undefined) return;
      const live = yield* findSchedule(scheduleId);
      if (live === undefined) return;
      let owns: (row: ScheduleApi.ScheduleRow) => boolean;
      if (force === true) {
        // Nuke passes what `list` saw: a created marker naming this id.
        const listed =
          recorded.markerValue === undefined ? undefined : decodeMarker(recorded.markerValue);
        owns = (row) => row.description === recorded.markerValue;
        if (listed?.origin !== "created" || listed.projectId !== scheduleId) {
          return yield* new ScheduleOwnershipChanged({ scheduleId, reason: "description" });
        }
        // A row naming a server of its own is named by that server, which
        // Dokploy's delete would act on, before any other refusal.
        if (live.serverId !== null) {
          return yield* new ScheduleServerOverridden({ scheduleId, serverId: live.serverId });
        }
        // Nuke has no recorded node to check a server against, so it
        // leaves a schedule listed on one, or whose workload runs on one
        // now, for a destroy from its stack.
        const remote = recorded.serverId ?? workloadServerOf(live) ?? null;
        if (remote !== null) {
          return yield* new ScheduleNukeRemoteRefused({ scheduleId, serverId: remote });
        }
      } else {
        const expected = workloadMarker(yield* currentOwner(fqn), "created", scheduleId);
        owns = (row) => isWitnessed(row, recorded, expected);
      }
      // The row as first read, then once more after the node, right
      // before the delete.
      yield* checkRow(live, recorded, owns).pipe(
        Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(recorded)),
      );
      yield* target.assertDeletable;
      const authorized = yield* authorize(scheduleId, recorded, owns).pipe(
        Effect.catchTag("Dokploy.ScheduleWorkloadMoved", attemptMoved(recorded)),
      );
      if (authorized === undefined) return;
      yield* ScheduleApi.remove(scheduleId).pipe(
        Effect.catchTag("Dokploy.ScheduleNotFound", () => Effect.void),
      );
      if ((yield* findSchedule(scheduleId)) !== undefined) {
        return yield* new ScheduleDeleteUnconfirmed({ scheduleId });
      }
    }),
  });
