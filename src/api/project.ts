import * as DokployProject from "@distilled.cloud/dokploy/project";
import { Data, Effect, Redacted, Schema } from "effect";
import {
  EnvironmentRow,
  EnvironmentSummary,
  WORKLOAD_LISTS,
  WorkloadCounts,
  type WorkloadList,
} from "./environment.ts";
import { IdsOf, mutation, query, whenNotFound } from "./operation.ts";

/** No project with this id exists in the caller's organization. */
export class ProjectNotFound extends Data.TaggedError("Dokploy.ProjectNotFound")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy has no project ${this.projectId}.`;
  }
}

/** The project belongs to another organization, whose ids Dokploy answers with a 401. */
export class ProjectOfAnotherOrganization extends Data.TaggedError(
  "Dokploy.ProjectOfAnotherOrganization",
)<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} belongs to another organization.`;
  }
}

// Dokploy returns a project's `env` in plain text. It is decoded straight
// into `Redacted` and only where the provider reads it.

/** A project row. Fixtures: `project.update.json`, `project.remove.json`. */
export const ProjectRow = Schema.Struct({
  projectId: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
});
export type ProjectRow = typeof ProjectRow.Type;

/** A project's tag link with the tag's name. Fixture: `project.one.with-tag.json`. */
export const ProjectTagLink = Schema.Struct({
  tagId: Schema.String,
  tag: Schema.Struct({ name: Schema.String }),
});
export type ProjectTagLink = typeof ProjectTagLink.Type;

/**
 * An environment as nested in a project, with its service counts. Fixtures:
 * `project.one.json`, `project.one.duplicate.json`, `project.all.json`.
 */
export const ProjectEnvironment = Schema.Struct({
  ...EnvironmentSummary.fields,
  ...WorkloadCounts.fields,
});
export type ProjectEnvironment = typeof ProjectEnvironment.Type;

/**
 * A project with its organization, env, environments and tag links.
 * Fixtures: `project.one.json`, `project.one.with-tag.json`, `project.all.json`.
 */
export const ProjectDetail = Schema.Struct({
  ...ProjectRow.fields,
  organizationId: Schema.String,
  env: Schema.RedactedFromValue(Schema.String),
  environments: Schema.Array(ProjectEnvironment),
  projectTags: Schema.Array(ProjectTagLink),
});
export type ProjectDetail = typeof ProjectDetail.Type;

/** What `project.create` returns: the project and its default environment. Fixture: `project.create.json`. */
export const CreatedProject = Schema.Struct({
  project: ProjectRow,
  environment: EnvironmentRow,
});
export type CreatedProject = typeof CreatedProject.Type;

// `project.one` and `project.remove` answer a missing id with a 404 and the
// message "Project not found" (`project.one.not-found.json`,
// `project.remove.not-found.json`); `project.update` does the same (checked
// live against v0.31.4).
const missing = (projectId: string) =>
  whenNotFound(/^Project not found$/, () => new ProjectNotFound({ projectId }));

const withEnv = <A extends object>(input: A, env: Redacted.Redacted<string> | undefined) =>
  env === undefined ? input : { ...input, env: Redacted.value(env) };

/**
 * Create a project. Dokploy also creates its default `production`
 * environment. `env` is unwrapped only for the request.
 */
export const create = ({
  env,
  ...input
}: {
  readonly name: string;
  readonly description?: string | null;
  readonly env?: Redacted.Redacted<string>;
}) =>
  DokployProject.createProject(withEnv(input, env)).pipe(
    mutation("project.create", CreatedProject),
  );

export const one = (projectId: string) =>
  DokployProject.getProject({ projectId }).pipe(
    query("project.one", ProjectDetail, missing(projectId)),
  );

/**
 * The ids of a project's environments. Dokploy answers a missing project
 * with a 404 and another organization's with a 401.
 */
export const environmentIds = (projectId: string) =>
  DokployProject.getProject({ projectId }).pipe(
    query(
      "project.one",
      Schema.Struct({ environments: IdsOf("environmentId") }),
      missing(projectId),
      (failure) =>
        failure._tag === "Unauthorized" &&
        /^You are not authorized to access this project$/.test(failure.message)
          ? new ProjectOfAnotherOrganization({ projectId })
          : undefined,
    ),
    Effect.map(({ environments }) => environments),
  );

/** Every project in the caller's organization. */
export const all = () =>
  DokployProject.listProjects({}).pipe(query("project.all", Schema.Array(ProjectDetail)));

/** The id field of each service list's entries. */
const LIST_IDS: Record<WorkloadList, string> = {
  applications: "applicationId",
  compose: "composeId",
  libsql: "libsqlId",
  mariadb: "mariadbId",
  mongo: "mongoId",
  mysql: "mysqlId",
  postgres: "postgresId",
  redis: "redisId",
};

/** The ids of an environment's services, by service list. */
export type ServiceIds = Readonly<Record<WorkloadList, ReadonlyArray<string>>>;

const ServiceIdsOf = Schema.Struct(
  Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, IdsOf(LIST_IDS[list])])) as Record<
    WorkloadList,
    ReturnType<typeof IdsOf>
  >,
);

/**
 * The ids of the services of every environment of every project in the
 * caller's organization, read with `project.all`. For a key that is not
 * an owner or an admin, Dokploy lists only what the key was given.
 * Fixture: `project.all.json` records the lists by type.
 */
export const serviceIds = () =>
  DokployProject.listProjects({}).pipe(
    query("project.all", Schema.Array(Schema.Struct({ environments: Schema.Array(ServiceIdsOf) }))),
    Effect.map((projects): ReadonlyArray<ServiceIds> =>
      projects.flatMap((project) => project.environments),
    ),
  );

/** Update a project. `env` is unwrapped only for the request. */
export const update = ({
  env,
  ...input
}: {
  readonly projectId: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly env?: Redacted.Redacted<string>;
}) =>
  DokployProject.updateProject(withEnv(input, env)).pipe(
    mutation("project.update", ProjectRow, missing(input.projectId)),
  );

/** Remove a project with everything in it. */
export const remove = (projectId: string) =>
  DokployProject.deleteProject({ projectId }).pipe(
    mutation("project.remove", ProjectRow, missing(projectId)),
  );

/**
 * Copy a project from one of its environments into a new project. Dokploy
 * copies neither the tags nor the project `env`, and answers with the new
 * project's default environment (`project.duplicate.json`).
 */
export const duplicate = (input: {
  readonly sourceEnvironmentId: string;
  readonly name: string;
  readonly description?: string;
}) =>
  DokployProject.duplicateProject({
    ...input,
    includeServices: false,
    duplicateInSameProject: false,
  }).pipe(mutation("project.duplicate", EnvironmentRow));
