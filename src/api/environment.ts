import * as DokployEnvironment from "@distilled.cloud/dokploy/environment";
import * as DokployProject from "@distilled.cloud/dokploy/project";
import { Data, Effect, Redacted, Schema, SchemaGetter } from "effect";
import { mutation, query, whenBadRequest, whenKnown, whenNotFound } from "./operation.ts";

/** No environment with this id exists in the caller's organization. */
export class EnvironmentNotFound extends Data.TaggedError("Dokploy.EnvironmentNotFound")<{
  readonly environmentId: string;
}> {
  override get message() {
    return `Dokploy has no environment ${this.environmentId}.`;
  }
}

/** Dokploy reserves the name `production` for a project's default environment. */
export class EnvironmentNameReserved extends Data.TaggedError("Dokploy.EnvironmentNameReserved")<{
  readonly environmentName: string;
}> {
  override get message() {
    return `Dokploy reserves the environment name ${this.environmentName} for the default environment.`;
  }
}

/** Dokploy refuses to rename or remove a project's default environment. */
export class DefaultEnvironmentProtected extends Data.TaggedError(
  "Dokploy.DefaultEnvironmentProtected",
)<{
  readonly environmentId: string;
  readonly change: "rename" | "remove";
}> {
  override get message() {
    return `Dokploy does not allow a ${this.change} of the default environment ${this.environmentId}.`;
  }
}

/** Dokploy refuses to remove an environment that still holds services. */
export class EnvironmentNotEmpty extends Data.TaggedError("Dokploy.EnvironmentNotEmpty")<{
  readonly environmentId: string;
  /** How many services the environment holds, or `undefined` when Dokploy refused without saying. */
  readonly workloads: number | undefined;
}> {
  override get message() {
    const count = this.workloads === undefined ? "" : ` ${this.workloads}`;
    return `Dokploy environment ${this.environmentId} still holds${count} service(s). Remove them before the environment.`;
  }
}

// Dokploy returns an environment's `env` in plain text. It is decoded
// straight into `Redacted` and only where the provider reads it.

/**
 * An environment row. Fixtures: `environment.create.json`,
 * `environment.one.json`, `environment.update.json`, `environment.remove.json`.
 */
export const EnvironmentRow = Schema.Struct({
  environmentId: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  projectId: Schema.String,
  isDefault: Schema.Boolean,
});
export type EnvironmentRow = typeof EnvironmentRow.Type;

/** An environment row with its env. Fixtures: `environment.one.json`, `environment.one.after-update.json`. */
export const EnvironmentDetail = Schema.Struct({
  ...EnvironmentRow.fields,
  env: Schema.RedactedFromValue(Schema.String),
});
export type EnvironmentDetail = typeof EnvironmentDetail.Type;

/** An environment as a workload nests it, with only its project's and organization's ids. */
export const NestedEnvironment = Schema.Struct({
  projectId: Schema.String,
  project: Schema.Struct({ organizationId: Schema.String }),
});

/** The service lists of an environment, one per kind. */
export const WORKLOAD_LISTS = [
  "applications",
  "compose",
  "libsql",
  "mariadb",
  "mongo",
  "mysql",
  "postgres",
  "redis",
] as const;

export type WorkloadList = (typeof WORKLOAD_LISTS)[number];

/** The kind of workload a service list holds, as Dokploy names it; its id field is `<kind>Id`. */
export const kindOfList = (list: WorkloadList) => (list === "applications" ? "application" : list);

// A service list decodes to its length, so no field of a service is kept.
const WorkloadCount = Schema.Array(Schema.Record(Schema.String, Schema.Unknown)).pipe(
  Schema.decodeTo(Schema.Number, {
    decode: SchemaGetter.transform((rows) => rows.length),
    encode: SchemaGetter.transform((count) => Array.from({ length: count }, () => ({}))),
  }),
);

/**
 * How many services an environment holds of each kind, decoded from its
 * service lists. Fixtures: `environment.one.json`, `project.one.json`.
 */
export const WorkloadCounts = Schema.Struct(
  Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, WorkloadCount])) as Record<
    WorkloadList,
    typeof WorkloadCount
  >,
);
export type WorkloadCounts = typeof WorkloadCounts.Type;

/** How many services an environment holds, over every service list. */
export const countWorkloads = (counts: WorkloadCounts): number =>
  WORKLOAD_LISTS.reduce((sum, list) => sum + counts[list], 0);

/**
 * An environment with its organization and its service counts, as
 * `environment.one` returns it. Fixture: `environment.one.json` records the
 * fields by type.
 */
export const EnvironmentTree = Schema.Struct({
  ...EnvironmentDetail.fields,
  project: Schema.Struct({ organizationId: Schema.String }),
  ...WorkloadCounts.fields,
});
export type EnvironmentTree = typeof EnvironmentTree.Type;

/**
 * An environment as nested in a project or listed by project; these carry no
 * `projectId`. Fixtures: `environment.byProjectId.json`, `project.one.with-tag.json`.
 */
export const EnvironmentSummary = Schema.Struct({
  environmentId: Schema.String,
  name: Schema.String,
  isDefault: Schema.Boolean,
});
export type EnvironmentSummary = typeof EnvironmentSummary.Type;

// `environment.one` and `environment.remove` answer a missing id with a 404
// and the message "Environment not found" (`environment.one.not-found.json`;
// `environment.remove` checked live against v0.31.4).
export const missingEnvironment = (environmentId: string) =>
  whenNotFound(/^Environment not found$/, () => new EnvironmentNotFound({ environmentId }));

/** `environment.create.production.json` */
export const create = (input: {
  readonly projectId: string;
  readonly name: string;
  readonly description?: string;
}) =>
  DokployEnvironment.createEnvironment(input).pipe(
    mutation(
      "environment.create",
      EnvironmentRow,
      whenBadRequest(
        /^You cannot create a environment with the name/,
        () => new EnvironmentNameReserved({ environmentName: input.name }),
      ),
    ),
  );

export const one = (environmentId: string) =>
  DokployEnvironment.getEnvironment({ environmentId }).pipe(
    query("environment.one", EnvironmentDetail, missingEnvironment(environmentId)),
  );

/**
 * Read an environment with its organization and service lists. For a key
 * that is not an owner or admin, Dokploy leaves out the services the key
 * cannot see.
 */
export const tree = (environmentId: string) =>
  DokployEnvironment.getEnvironment({ environmentId }).pipe(
    query("environment.one", EnvironmentTree, missingEnvironment(environmentId)),
  );

/** An application as an environment lists it: its ids and nothing else. */
export const ApplicationEntry = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  name: Schema.String,
});
export type ApplicationEntry = typeof ApplicationEntry.Type;

/**
 * One service list of an environment, by the list's name, with each entry's
 * `appName`. `environment.one` lists services without `appName`;
 * `project.one` lists them with it (`findProjectById`, `serviceColumns`),
 * so this reads the environment, then its project. A project that is gone
 * in between means the environment is gone too. For a key that is not an
 * owner or admin, Dokploy leaves out the services the key cannot see.
 */
export const listed = <K extends WorkloadList, A>(
  environmentId: string,
  list: K,
  entry: Schema.Decoder<A>,
) =>
  Effect.gen(function* () {
    const environment = yield* one(environmentId);
    const project = yield* DokployProject.getProject({ projectId: environment.projectId }).pipe(
      query(
        "project.one",
        Schema.Struct({
          environments: Schema.Array(
            Schema.Struct({ environmentId: Schema.String, [list]: Schema.Array(entry) }),
          ),
        }),
        whenNotFound(/^Project not found$/, () => new EnvironmentNotFound({ environmentId })),
      ),
    );
    const found = project.environments.find((item) => item.environmentId === environmentId);
    return found === undefined
      ? yield* new EnvironmentNotFound({ environmentId })
      : (found[list] as ReadonlyArray<A>);
  });

/** The applications of an environment with their `appName` (see {@link listed}). */
export const applications = (environmentId: string) =>
  listed(environmentId, "applications", ApplicationEntry);

/**
 * A Compose service as an environment lists it: its ids and its
 * description, which holds the ownership marker (`findProjectById`,
 * `serviceColumns`, in Dokploy v0.31.4; no fixture lists one).
 */
export const ComposeEntry = Schema.Struct({
  composeId: Schema.String,
  appName: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
});
export type ComposeEntry = typeof ComposeEntry.Type;

/** The Compose services of an environment with their `appName` (see {@link listed}). */
export const composes = (environmentId: string) => listed(environmentId, "compose", ComposeEntry);

/** The environments of a project. An unknown project id gives an empty list. */
export const byProjectId = (projectId: string) =>
  DokployEnvironment.listEnvironmentsByProjectId({ projectId }).pipe(
    query("environment.byProjectId", Schema.Array(EnvironmentSummary)),
  );

/**
 * Update an environment. `env` is unwrapped only for the request. Dokploy
 * wraps a missing id in a 400 (`environment.update.not-found.json`), the
 * same status as other refusals, so this cannot report absence: read with
 * {@link one} first.
 */
export const update = ({
  env,
  ...input
}: {
  readonly environmentId: string;
  readonly name?: string;
  readonly description?: string;
  readonly env?: Redacted.Redacted<string>;
}) =>
  DokployEnvironment.updateEnvironment({
    ...input,
    ...(env === undefined ? {} : { env: Redacted.value(env) }),
  }).pipe(
    mutation(
      "environment.update",
      EnvironmentRow,
      whenKnown(
        "BadRequest",
        /^Error updating the environment: Environment not found$/,
        "Dokploy found no such environment",
      ),
      whenBadRequest(
        /^Error updating the environment: You cannot rename the default environment$/,
        () =>
          new DefaultEnvironmentProtected({
            environmentId: input.environmentId,
            change: "rename",
          }),
      ),
    ),
  );

/**
 * Remove an environment. The default environment goes only with its
 * project, and Dokploy refuses an environment that still holds services.
 */
export const remove = (environmentId: string) =>
  DokployEnvironment.deleteEnvironment({ environmentId }).pipe(
    mutation(
      "environment.remove",
      EnvironmentRow,
      missingEnvironment(environmentId),
      // `packages/server/src/services/environment.ts`, `deleteEnvironment`.
      whenBadRequest(
        /^Cannot delete environment: it has active services/,
        () => new EnvironmentNotEmpty({ environmentId, workloads: undefined }),
      ),
      whenBadRequest(
        /^You cannot delete the default environment$/,
        () => new DefaultEnvironmentProtected({ environmentId, change: "remove" }),
      ),
    ),
  );
