import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { EnvironmentNotFound } from "./environment.ts";
import { mutation, query, whenNotFound } from "./operation.ts";
import { PortRow } from "./port.ts";

/** No application with this id exists in the caller's organization. */
export class ApplicationNotFound extends Data.TaggedError("Dokploy.ApplicationNotFound")<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy has no application ${this.applicationId}.`;
  }
}

// Dokploy returns an application's `env`, registry `password` and webhook
// `refreshToken` in plain text, and `application.one` nests the project and
// environment `env` too. Only the application's own `env` is decoded, straight
// into `Redacted`; the password is read as present or not, and nothing else.

/**
 * An application row as `application.create` returns it. Fixture:
 * `application.create.json`.
 */
export const ApplicationRow = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
});
export type ApplicationRow = typeof ApplicationRow.Type;

/** Whether a field Dokploy may leave null or empty holds anything; its value is not kept. */
const Present = Schema.NullOr(Schema.Unknown).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value !== null && value !== ""),
    encode: SchemaGetter.transform((present) => (present ? "set" : null)),
  }),
);

/** How the live row overrides the Swarm mode Dokploy derives from `replicas`. */
export type SwarmModeOverride = "replicated" | "global" | "other";

// `modeSwarm` is `null` unless someone set it; only its kind is kept.
const SwarmMode = Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)).pipe(
  Schema.decodeTo(Schema.NullOr(Schema.Literals(["replicated", "global", "other"])), {
    decode: SchemaGetter.transform((mode): SwarmModeOverride | null => {
      if (mode === null) return null;
      const keys = Object.keys(mode);
      if (keys.length !== 1) return "other";
      return keys[0] === "Replicated" ? "replicated" : keys[0] === "Global" ? "global" : "other";
    }),
    encode: SchemaGetter.transform((kind) =>
      kind === null ? null : { [kind === "replicated" ? "Replicated" : "Global"]: {} },
    ),
  }),
);

/**
 * An application as `application.one` returns it, with only the fields the
 * provider reads. Fixtures: `deploy/application.one.with-port.json`,
 * `application.one.json`.
 */
export const ApplicationDetail = Schema.Struct({
  ...ApplicationRow.fields,
  environment: Schema.Struct({
    projectId: Schema.String,
    project: Schema.Struct({ organizationId: Schema.String }),
  }),
  applicationStatus: Schema.String,
  sourceType: Schema.String,
  dockerImage: Schema.NullOr(Schema.String),
  username: Schema.NullOr(Schema.String),
  registryUrl: Schema.NullOr(Schema.String),
  /** Whether a registry password is set. */
  hasPassword: Present,
  env: Schema.NullOr(Schema.RedactedFromValue(Schema.String)),
  command: Schema.NullOr(Schema.String),
  args: Schema.NullOr(Schema.Array(Schema.String)),
  replicas: Schema.Number,
  memoryLimit: Schema.NullOr(Schema.String),
  memoryReservation: Schema.NullOr(Schema.String),
  cpuLimit: Schema.NullOr(Schema.String),
  cpuReservation: Schema.NullOr(Schema.String),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  /** The kind of `modeSwarm`, or `null` when the row derives the mode from `replicas`. */
  modeSwarm: SwarmMode,
  /** Whether `endpointSpecSwarm` is set; Dokploy then ignores the port rows. */
  hasEndpointSpec: Present,
  serverId: Schema.NullOr(Schema.String),
  ports: Schema.Array(PortRow),
}).pipe(Schema.encodeKeys({ hasPassword: "password", hasEndpointSpec: "endpointSpecSwarm" }));
export type ApplicationDetail = typeof ApplicationDetail.Type;

/** What `application.delete` returns, narrowed. Fixture: `application.delete.json`. */
export const DeletedApplication = Schema.Struct({
  applicationId: Schema.String,
  name: Schema.String,
});
export type DeletedApplication = typeof DeletedApplication.Type;

// Every procedure that takes an application id answers a missing one with a
// 404 and the message "Service not found" (`application.one.not-found.json`,
// `deploy/application.update.not-found.json`,
// `deploy/application.saveDockerProvider.not-found.json`,
// `deploy/application.deploy.not-found.json`,
// `deploy/application.delete.not-found.json`).
export const missingApplication = (applicationId: string) =>
  whenNotFound(/^Service not found$/, () => new ApplicationNotFound({ applicationId }));

/**
 * Create an application. Dokploy appends `-` and six characters to
 * `appName` (`application.create.json`); a missing environment is a 404
 * (`deploy/application.create.not-found.json`).
 */
export const create = (input: {
  readonly name: string;
  readonly appName: string;
  readonly environmentId: string;
  readonly description?: string | null;
}) =>
  Dokploy.application.createApplication(input).pipe(
    mutation(
      "application.create",
      ApplicationRow,
      whenNotFound(
        /^Environment not found$/,
        () => new EnvironmentNotFound({ environmentId: input.environmentId }),
      ),
    ),
  );

export const one = (applicationId: string) =>
  Dokploy.application
    .getApplication({ applicationId })
    .pipe(query("application.one", ApplicationDetail, missingApplication(applicationId)));

/**
 * Update the listed fields of an application; omitted fields keep their
 * value. `env` is unwrapped only for the request. Sending `labelsSwarm`
 * replaces the whole map (probe 15). Answers `true` (`application.update.json`).
 */
export const update = ({
  env,
  ...input
}: {
  readonly applicationId: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly env?: Redacted.Redacted<string> | null;
  readonly command?: string | null;
  readonly args?: ReadonlyArray<string> | null;
  readonly replicas?: number;
  readonly memoryLimit?: string | null;
  readonly memoryReservation?: string | null;
  readonly cpuLimit?: string | null;
  readonly cpuReservation?: string | null;
  readonly labelsSwarm?: Readonly<Record<string, string>> | null;
}) =>
  Dokploy.application
    .updateApplication({
      ...input,
      args: input.args === undefined || input.args === null ? input.args : [...input.args],
      labelsSwarm:
        input.labelsSwarm === undefined || input.labelsSwarm === null
          ? input.labelsSwarm
          : { ...input.labelsSwarm },
      ...(env === undefined ? {} : { env: env === null ? null : Redacted.value(env) }),
    })
    .pipe(
      mutation("application.update", Schema.Literal(true), missingApplication(input.applicationId)),
    );

/**
 * Point an application at a public Docker image, with no registry
 * credentials. It also sets `sourceType` to `docker`. Answers `true`.
 */
export const saveDockerProvider = (input: {
  readonly applicationId: string;
  readonly dockerImage: string;
}) =>
  Dokploy.application
    .saveApplicationDockerProvider({ ...input, username: null, password: null, registryUrl: null })
    .pipe(
      mutation(
        "application.saveDockerProvider",
        Schema.Literal(true),
        missingApplication(input.applicationId),
      ),
    );

/**
 * Queue a deploy. Dokploy answers 200 with an empty body before the job
 * starts, so there is no deployment id (`deploy/application.deploy.json`);
 * the row carries `title` and `description` (probe 5). Sent once, never
 * retried.
 */
export const deploy = (input: {
  readonly applicationId: string;
  readonly title: string;
  readonly description: string;
}) =>
  Dokploy.application
    .deployApplication(input)
    .pipe(
      mutation("application.deploy", Schema.Unknown, missingApplication(input.applicationId)),
      Effect.asVoid,
    );

/**
 * Delete an application with its ports, domains, deployment rows, queued
 * jobs and Swarm service. Dokploy swallows every cleanup error.
 */
export const remove = (applicationId: string) =>
  Dokploy.application
    .deleteApplication({ applicationId })
    .pipe(mutation("application.delete", DeletedApplication, missingApplication(applicationId)));
