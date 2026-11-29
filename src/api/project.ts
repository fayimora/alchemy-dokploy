import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Schema } from "effect";
import { EnvironmentRow, EnvironmentSummary } from "./environment.ts";
import { mutation, query, whenNotFound } from "./operation.ts";

/** No project with this id exists in the caller's organization. */
export class ProjectNotFound extends Data.TaggedError("Dokploy.ProjectNotFound")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy has no project ${this.projectId}.`;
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

// Each workload is only counted, so its fields are dropped.
const Workloads = Schema.Array(Schema.Struct({}));

/**
 * An environment as nested in a project, with its workload lists. Fixtures:
 * `project.one.json`, `project.one.duplicate.json`, `project.all.json`.
 */
export const ProjectEnvironment = Schema.Struct({
  ...EnvironmentSummary.fields,
  applications: Workloads,
  compose: Workloads,
  libsql: Workloads,
  mariadb: Workloads,
  mongo: Workloads,
  mysql: Workloads,
  postgres: Workloads,
  redis: Workloads,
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

/** Create a project. Dokploy also creates its default `production` environment. */
export const create = (input: {
  readonly name: string;
  readonly description?: string | null;
  readonly env?: string;
}) => Dokploy.project.createProject(input).pipe(mutation("project.create", CreatedProject));

export const one = (projectId: string) =>
  Dokploy.project
    .getProject({ projectId })
    .pipe(query("project.one", ProjectDetail, missing(projectId)));

/** Every project in the caller's organization. */
export const all = () =>
  Dokploy.project.listProjects({}).pipe(query("project.all", Schema.Array(ProjectDetail)));

export const update = (input: {
  readonly projectId: string;
  readonly name?: string;
  readonly description?: string | null;
  readonly env?: string;
}) =>
  Dokploy.project
    .updateProject(input)
    .pipe(mutation("project.update", ProjectRow, missing(input.projectId)));

/** Remove a project with everything in it. */
export const remove = (projectId: string) =>
  Dokploy.project
    .deleteProject({ projectId })
    .pipe(mutation("project.remove", ProjectRow, missing(projectId)));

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
  Dokploy.project
    .duplicateProject({ ...input, includeServices: false, duplicateInSameProject: false })
    .pipe(mutation("project.duplicate", EnvironmentRow));
