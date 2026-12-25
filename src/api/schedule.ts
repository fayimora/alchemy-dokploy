import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as DokploySchedule from "@distilled.cloud/dokploy/schedule";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "./application.ts";
import { missingCompose } from "./compose.ts";
import { mutation, query, whenNotFound } from "./operation.ts";

/** No schedule with this id exists in the caller's organization. */
export class ScheduleNotFound extends Data.TaggedError("Dokploy.ScheduleNotFound")<{
  readonly scheduleId: string;
}> {
  override get message() {
    return `Dokploy has no schedule ${this.scheduleId}.`;
  }
}

// Every procedure that takes a schedule id looks it up first and answers a
// missing one with a 404 "Schedule not found"
// (`compose/schedules/schedule.delete.absent.json`, then `schedule.one`).
const missingSchedule = (scheduleId: string) =>
  whenNotFound(/^Schedule not found$/, () => new ScheduleNotFound({ scheduleId }));

/** What a schedule runs in: an application's container, or a Compose service's. */
export type ScheduleKind = "application" | "compose";

/** A missing application or Compose answers "Service not found", as on their own routes. */
const missingWorkload = (kind: ScheduleKind, id: string) =>
  kind === "application" ? missingApplication(id) : missingCompose(id);

/**
 * A schedule row as `schedule.create`, `schedule.list` and `schedule.one`
 * answer it, with only the fields the provider reads. `command` is kept: it
 * is a prop, stored in state as given. Fixtures:
 * `compose/schedules/schedule.create.compose.json`,
 * `schedule.one.application.json`, `schedule.list.compose.json`.
 */
export const ScheduleRow = Schema.Struct({
  scheduleId: Schema.String,
  name: Schema.String,
  /** Absent from Dokploy v0.32.0 on, which dropped the column. */
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  cronExpression: Schema.String,
  appName: Schema.String,
  serviceName: Schema.NullOr(Schema.String),
  shellType: Schema.String,
  scheduleType: Schema.String,
  command: Schema.String,
  applicationId: Schema.NullOr(Schema.String),
  composeId: Schema.NullOr(Schema.String),
  /**
   * The schedule's own server, apart from its workload's. Dokploy sets it
   * for host scripts. v0.31.4 also accepts it on workload updates. From
   * v0.31.5 the target cannot change. Delete checks this server before the
   * workload's (`packages/server/src/services/schedule.ts:142-160`,
   * v0.31.4).
   */
  serverId: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  timezone: Schema.NullOr(Schema.String),
});
export type ScheduleRow = typeof ScheduleRow.Type;

/** The server of the workload `schedule.one` nests, and nothing else of it. */
const NestedWorkload = Schema.NullOr(Schema.Struct({ serverId: Schema.NullOr(Schema.String) }));

/**
 * A schedule row as `schedule.one` answers it, with the server its
 * application or Compose runs on, which Dokploy's tick and delete use
 * (`findScheduleById` in `packages/server/src/services/schedule.ts`;
 * fixture `compose/schedules/schedule.one.application.json`).
 */
export const ScheduleDetail = Schema.Struct({
  ...ScheduleRow.fields,
  application: NestedWorkload,
  compose: NestedWorkload,
});
export type ScheduleDetail = typeof ScheduleDetail.Type;

/** The fields a create and a full update both send. */
export interface ScheduleWrite {
  readonly name: string;
  /** Ignored from v0.32.0 on. */
  readonly description: string;
  readonly cronExpression: string;
  readonly command: string;
  readonly shellType: "sh" | "bash";
  readonly scheduleType: ScheduleKind;
  readonly applicationId?: string;
  readonly composeId?: string;
  readonly serviceName?: string;
  /** `null` clears it: Dokploy then runs the schedule in UTC. */
  readonly timezone: string | null;
  readonly enabled: boolean;
}

/** The workload id of a write, for its not-found rule. */
const workloadId = (input: ScheduleWrite) => input.applicationId ?? input.composeId ?? "";

/**
 * Create a schedule. Dokploy generates `appName`, and registers a job only
 * for an enabled row. Sent once, never retried.
 */
export const create = (input: ScheduleWrite) =>
  DokploySchedule.createSchedule(input).pipe(
    mutation(
      "schedule.create",
      ScheduleRow,
      missingWorkload(input.scheduleType, workloadId(input)),
    ),
  );

/**
 * Read a schedule. Dokploy nests the whole Compose row, env and file
 * included, and the application's environment and project, env included
 * (`compose/schedules/schedule.one.compose.json`); only the row's own
 * fields and its workload's server are decoded.
 */
export const one = (scheduleId: string) =>
  DokploySchedule.getSchedule({ scheduleId }).pipe(
    query("schedule.one", ScheduleDetail, missingSchedule(scheduleId)),
  );

/**
 * Write the whole schedule: Dokploy validates an update as a create, so
 * `name`, `cronExpression` and `command` are required, and it sets only
 * the fields sent (`compose/schedules/schedule.update.only-enabled.json`,
 * `schedule.update.command.json`). It cancels the row's job, then
 * registers a new one when the row is enabled. The answer is not kept.
 */
export const update = (input: ScheduleWrite & { readonly scheduleId: string }) =>
  DokploySchedule.updateSchedule(input).pipe(
    mutation("schedule.update", Schema.Unknown, missingSchedule(input.scheduleId)),
    Effect.asVoid,
  );

/**
 * Delete the row and cancel its job. Dokploy answers `true` without
 * checking that a row went (`services/schedule.ts`, `deleteSchedule`;
 * `compose/schedules/schedule.delete.absent.json`), so only a read that
 * finds none shows the delete.
 */
export const remove = (scheduleId: string) =>
  DokploySchedule.deleteSchedule({ scheduleId }).pipe(
    mutation("schedule.delete", Schema.Literal(true), missingSchedule(scheduleId)),
    Effect.asVoid,
  );

const ApplicationTarget = Schema.Struct({
  serverId: Schema.NullOr(Schema.String),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
});

const ComposeTarget = Schema.Struct({
  serverId: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
});

/**
 * The server an application or a Compose runs on, `null` for the Dokploy
 * server itself, and the field that holds its ownership marker: the Swarm
 * labels of an application, the description of a Compose. Nothing else of
 * the row is decoded: it holds the env.
 */
export const workload = (kind: ScheduleKind, id: string) =>
  kind === "application"
    ? DokployApplication.getApplication({ applicationId: id }).pipe(
        query("application.one", ApplicationTarget, missingApplication(id)),
      )
    : DokployCompose.getCompose({ composeId: id }).pipe(
        query("compose.one", ComposeTarget, missingCompose(id)),
      );

/** The schedules that run in an application's or a Compose's containers. */
export const list = (kind: ScheduleKind, id: string) =>
  DokploySchedule.listSchedules({ id, scheduleType: kind }).pipe(
    query("schedule.list", Schema.Array(ScheduleRow), missingWorkload(kind, id)),
  );
