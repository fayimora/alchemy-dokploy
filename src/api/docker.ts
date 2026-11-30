import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schema, SchemaGetter } from "effect";
import { Timestamp } from "./deployment.ts";
import { UnexpectedResponse } from "./errors.ts";
import { query, type ErrorRule } from "./operation.ts";

/**
 * The API key may not read Docker state, so a rollout cannot be checked.
 * Dokploy lets only owners, admins and members with Docker access do so.
 */
export class RolloutUnverifiable extends Data.TaggedError("Dokploy.RolloutUnverifiable")<{
  readonly operation: string;
}> {
  override get message() {
    return `Dokploy refused ${this.operation} for this API key, so the rollout cannot be verified. Use a key that may read Docker state.`;
  }
}

const refused: ErrorRule<RolloutUnverifiable> = (failure, operation) =>
  failure._tag === "Forbidden" || failure._tag === "Unauthorized"
    ? new RolloutUnverifiable({ operation })
    : undefined;

// `docker inspect` and `docker service ps` write to stderr when the name or
// id is no Docker object, and Dokploy then answers 200 with an empty body,
// which the SDK reads as `{}` (`deploy/docker.getConfig.service-missing.json`).
const NoObject = Schema.Record(Schema.String, Schema.Never).pipe(
  Schema.decodeTo(Schema.Undefined, {
    decode: SchemaGetter.transform(() => undefined),
    encode: SchemaGetter.transform(() => ({})),
  }),
);

// Docker leaves `ForceUpdate` out while it is 0
// (`deploy/docker.getConfig.service-fresh.json`).
const ForceUpdate = Schema.optional(Schema.Number).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((value) => value ?? 0),
    encode: SchemaGetter.transform((value) => value),
  }),
);

// Inspection holds the env, secrets included, under `ContainerSpec.Env`.
// These schemas never name it, so it is dropped while decoding.

/**
 * `docker inspect` of a Swarm service. Fixtures:
 * `deploy/docker.getConfig.service-fresh.json`, `service-update.json`,
 * `service-rollback-first.json`, `service-rollback.json`.
 */
const ServiceInspect = Schema.Struct({
  Spec: Schema.Struct({
    Name: Schema.String,
    Mode: Schema.Struct({
      Replicated: Schema.optional(Schema.Struct({ Replicas: Schema.Number })),
    }),
    TaskTemplate: Schema.Struct({
      ForceUpdate,
      ContainerSpec: Schema.Struct({ Image: Schema.String }),
    }),
  }),
  UpdateStatus: Schema.optional(Schema.Struct({ State: Schema.String })),
});

/**
 * `docker inspect` of a Swarm task. Fixtures: `deploy/docker.getConfig.healthy.json`,
 * `deploy/docker.getConfig.rollback.json`.
 */
const TaskInspect = Schema.Struct({
  CreatedAt: Timestamp,
  Spec: Schema.Struct({
    ForceUpdate,
    ContainerSpec: Schema.Struct({ Image: Schema.String }),
  }),
});

/**
 * One line of `docker service ps`, as Dokploy parses it. Fixtures:
 * `deploy/docker.getServiceContainersByAppName.*.json`.
 */
const TaskLine = Schema.Struct({
  containerId: Schema.String,
  state: Schema.String,
  currentState: Schema.String,
  error: Schema.String,
});

/** A Swarm service as the waiter reads it. */
export interface Service {
  /** `Spec.TaskTemplate.ForceUpdate`. Dokploy raises it by one on every deploy. */
  readonly forceUpdate: number;
  readonly image: string;
  /** The replica count, or `undefined` when the service is not in replicated mode. */
  readonly replicas: number | undefined;
  /** `UpdateStatus.State`, or `undefined` before the service's first update. */
  readonly updateState: string | undefined;
}

/** A task's spec. It never changes for a task id. */
export interface TaskSpec {
  readonly taskId: string;
  /** When Swarm created the task, in milliseconds since the epoch, by the server's clock. */
  readonly createdAt: number;
  readonly forceUpdate: number;
  readonly image: string;
}

/** A task of a service as `docker service ps` lists it, without its free text. */
export interface Task {
  readonly taskId: string;
  /** The desired state, lowercased: `running`, `shutdown`, `ready`. */
  readonly desired: string;
  /** The first word of the current state, lowercased: `running`, `failed`, `preparing`. */
  readonly state: string;
  /** Whether Docker reported an error for the task. */
  readonly hasError: boolean;
  /** The exit code from an error `task: non-zero exit (N)`. */
  readonly exitCode: number | undefined;
}

const unexpected = (operation: string, path: string) =>
  Effect.fail(new UnexpectedResponse({ operation, path }));

// Dokploy trims each line before it strips `Error: `, so the last task's
// empty error arrives as `Error:`.
const toTask = (line: typeof TaskLine.Type): Task => {
  const error = line.error === "Error:" ? "" : line.error;
  const exit = /non-zero exit \((\d+)\)/.exec(error);
  return {
    taskId: line.containerId,
    desired: line.state.toLowerCase(),
    state: (line.currentState.split(" ")[0] ?? "").toLowerCase(),
    hasError: error !== "",
    exitCode: exit === null ? undefined : Number(exit[1]),
  };
};

/**
 * The Swarm service named `appName`, or `undefined` when there is none, as
 * before an application's first deploy
 * (`deploy/docker.getConfig.service-before-deploy.json`).
 */
export const service = (appName: string) =>
  Dokploy.docker.getDockerConfig({ containerId: appName }).pipe(
    query("docker.getConfig", Schema.Union([ServiceInspect, NoObject]), refused),
    Effect.flatMap((inspect) =>
      inspect === undefined
        ? Effect.succeed(undefined)
        : inspect.Spec.Name !== appName
          ? unexpected("docker.getConfig", "$.Spec.Name")
          : Effect.succeed<Service>({
              forceUpdate: inspect.Spec.TaskTemplate.ForceUpdate,
              image: inspect.Spec.TaskTemplate.ContainerSpec.Image,
              replicas: inspect.Spec.Mode.Replicated?.Replicas,
              updateState: inspect.UpdateStatus?.State,
            }),
    ),
  );

/** The spec of the task `taskId`, or `undefined` when Docker no longer has it. */
export const taskSpec = (taskId: string) =>
  Dokploy.docker.getDockerConfig({ containerId: taskId }).pipe(
    query("docker.getConfig", Schema.Union([TaskInspect, NoObject]), refused),
    Effect.map((inspect): TaskSpec | undefined =>
      inspect === undefined
        ? undefined
        : {
            taskId,
            createdAt: inspect.CreatedAt,
            forceUpdate: inspect.Spec.ForceUpdate,
            image: inspect.Spec.ContainerSpec.Image,
          },
    ),
  );

/**
 * The tasks of the service `appName`, current and past. Dokploy answers
 * `[]` whenever `docker service ps` writes to stderr, so an empty list means
 * no tasks or no service, never that the service is healthy
 * (`deploy/docker.getServiceContainersByAppName.missing.json`).
 */
export const tasks = (appName: string) =>
  Dokploy.docker.getDockerServiceContainersByAppName({ appName }).pipe(
    query(
      "docker.getServiceContainersByAppName",
      Schema.Union([Schema.Array(TaskLine), NoObject]),
      refused,
    ),
    Effect.map((lines): ReadonlyArray<Task> => (lines === undefined ? [] : lines.map(toTask))),
  );
