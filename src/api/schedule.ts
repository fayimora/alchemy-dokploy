import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as DokploySchedule from "@distilled.cloud/dokploy/schedule";
import { Data, Effect, Schema } from "effect";
import { missingApplication } from "./application.ts";
import { missingCompose } from "./compose.ts";
import { ID_FIELDS, markedPlaceOf, missingDatabase, type DatabaseKind } from "./database.ts";
import { Ignored, IdsOf, mutation, query, whenNotFound } from "./operation.ts";
import { withUnlisted } from "./sdkGaps.ts";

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

/** What a schedule runs in: the container of an application, a Compose service or a database. */
export type ScheduleKind = "application" | "compose" | DatabaseKind;

/** The column of a schedule that names its workload, by kind. */
export const WORKLOAD_IDS = {
  application: "applicationId",
  compose: "composeId",
  ...ID_FIELDS,
  libsql: "libsqlId",
} as const satisfies Record<ScheduleKind, string>;

/** The same "Service not found" 404 as on the workload's own routes. */
const missingWorkload = (kind: ScheduleKind, id: string) =>
  kind === "application"
    ? missingApplication(id)
    : kind === "compose"
      ? missingCompose(id)
      : missingDatabase(kind, id);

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
  cronExpression: Schema.String,
  appName: Schema.String,
  serviceName: Schema.NullOr(Schema.String),
  shellType: Schema.String,
  scheduleType: Schema.String,
  command: Schema.String,
  applicationId: Schema.NullOr(Schema.String),
  composeId: Schema.NullOr(Schema.String),
  postgresId: Schema.NullOr(Schema.String),
  mysqlId: Schema.NullOr(Schema.String),
  mariadbId: Schema.NullOr(Schema.String),
  mongoId: Schema.NullOr(Schema.String),
  redisId: Schema.NullOr(Schema.String),
  libsqlId: Schema.NullOr(Schema.String),
  /**
   * The schedule's own server, apart from its workload's. Dokploy sets it
   * for host scripts, and an earlier release also took it for a workload's.
   * Delete checks this server before the workload's (`deleteSchedule` in
   * `packages/server/src/services/schedule.ts`).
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
 * workload runs on, which Dokploy's tick and delete use
 * (`findScheduleById` in `packages/server/src/services/schedule.ts`;
 * fixture `compose/schedules/schedule.one.application.json`).
 */
export const ScheduleDetail = Schema.Struct({
  ...ScheduleRow.fields,
  application: NestedWorkload,
  compose: NestedWorkload,
  postgres: NestedWorkload,
  mysql: NestedWorkload,
  mariadb: NestedWorkload,
  mongo: NestedWorkload,
  redis: NestedWorkload,
  libsql: NestedWorkload,
});
export type ScheduleDetail = typeof ScheduleDetail.Type;

/** The fields a create and a full update both send. */
export interface ScheduleWrite {
  readonly name: string;
  readonly cronExpression: string;
  readonly command: string;
  readonly shellType: "sh" | "bash";
  readonly scheduleType: ScheduleKind;
  /** The workload's id, sent as the one `WORKLOAD_IDS` names for the kind. */
  readonly workloadId: string;
  /** For a Compose, the service the command runs in. */
  readonly serviceName?: string;
  /** `null` clears it: Dokploy then runs the schedule in UTC. */
  readonly timezone: string | null;
  readonly enabled: boolean;
}

/** The fields as Dokploy takes them. The SDK does not list a database's id. */
const writeBody = ({ workloadId, ...fields }: ScheduleWrite) =>
  withUnlisted(fields, { [WORKLOAD_IDS[fields.scheduleType]]: workloadId });

/**
 * Create a schedule. Dokploy generates `appName`, and registers a job only
 * for an enabled row. Sent once, never retried.
 */
export const create = (input: ScheduleWrite) =>
  DokploySchedule.createSchedule(writeBody(input)).pipe(
    mutation("schedule.create", ScheduleRow, missingWorkload(input.scheduleType, input.workloadId)),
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
export const update = (scheduleId: string, input: ScheduleWrite) =>
  DokploySchedule.updateSchedule({ scheduleId, ...writeBody(input) }).pipe(
    mutation("schedule.update", Ignored, missingSchedule(scheduleId)),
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
 * The server a workload runs on, `null` for the Dokploy server itself, and
 * the field that holds its ownership marker: the Swarm labels of an
 * application or a database, the description of a Compose. Nothing else of
 * the row is decoded: it holds the env, and a database's password.
 */
export const workload = (kind: ScheduleKind, id: string) =>
  kind === "application"
    ? DokployApplication.getApplication({ applicationId: id }).pipe(
        query("application.one", ApplicationTarget, missingApplication(id)),
      )
    : kind === "compose"
      ? DokployCompose.getCompose({ composeId: id }).pipe(
          query("compose.one", ComposeTarget, missingCompose(id)),
        )
      : markedPlaceOf(kind, id);

/** The schedules that run in a workload's containers. */
export const list = (kind: ScheduleKind, id: string) =>
  DokploySchedule.listSchedules({ id, scheduleType: kind }).pipe(
    query("schedule.list", Schema.Array(ScheduleRow), missingWorkload(kind, id)),
  );

/**
 * The ids of the schedules that run in a workload's containers, and nothing
 * else of them: a row holds its command, and a Compose's nests its env.
 */
export const idsOf = (kind: ScheduleKind, id: string) =>
  DokploySchedule.listSchedules({ id, scheduleType: kind }).pipe(
    query("schedule.list", IdsOf("scheduleId"), missingWorkload(kind, id)),
  );
