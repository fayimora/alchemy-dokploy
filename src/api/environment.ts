import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Schema } from "effect";
import { mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";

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

// Each workload is only counted, so its fields are dropped.
const Workloads = Schema.Array(Schema.Struct({}));

/**
 * An environment with its organization and its service lists, as
 * `environment.one` returns it. Fixture: `environment.one.json` records the
 * fields by type.
 */
export const EnvironmentTree = Schema.Struct({
  ...EnvironmentDetail.fields,
  project: Schema.Struct({ organizationId: Schema.String }),
  applications: Workloads,
  compose: Workloads,
  libsql: Workloads,
  mariadb: Workloads,
  mongo: Workloads,
  mysql: Workloads,
  postgres: Workloads,
  redis: Workloads,
});
export type EnvironmentTree = typeof EnvironmentTree.Type;

/** How many services an environment holds, over every service list. */
export const countWorkloads = (
  environment: Readonly<Record<(typeof WORKLOAD_LISTS)[number], ReadonlyArray<unknown>>>,
): number => WORKLOAD_LISTS.reduce((sum, list) => sum + environment[list].length, 0);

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
const missing = (environmentId: string) =>
  whenNotFound(/^Environment not found$/, () => new EnvironmentNotFound({ environmentId }));

/** `environment.create.production.json` */
export const create = (input: {
  readonly projectId: string;
  readonly name: string;
  readonly description?: string;
}) =>
  Dokploy.environment.createEnvironment(input).pipe(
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
  Dokploy.environment
    .getEnvironment({ environmentId })
    .pipe(query("environment.one", EnvironmentDetail, missing(environmentId)));

/**
 * Read an environment with its organization and service lists. For a key
 * that is not an owner or admin, Dokploy leaves out the services the key
 * cannot see.
 */
export const tree = (environmentId: string) =>
  Dokploy.environment
    .getEnvironment({ environmentId })
    .pipe(query("environment.one", EnvironmentTree, missing(environmentId)));

/** The environments of a project. An unknown project id gives an empty list. */
export const byProjectId = (projectId: string) =>
  Dokploy.environment
    .listEnvironmentsByProjectId({ projectId })
    .pipe(query("environment.byProjectId", Schema.Array(EnvironmentSummary)));

/**
 * Update an environment. Dokploy wraps a missing id in a 400
 * (`environment.update.not-found.json`), the same status as other refusals,
 * so this cannot report absence: read with {@link one} first.
 */
export const update = (input: {
  readonly environmentId: string;
  readonly name?: string;
  readonly description?: string;
  readonly env?: string;
}) =>
  Dokploy.environment.updateEnvironment(input).pipe(
    mutation(
      "environment.update",
      EnvironmentRow,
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
  Dokploy.environment.deleteEnvironment({ environmentId }).pipe(
    mutation(
      "environment.remove",
      EnvironmentRow,
      missing(environmentId),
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
