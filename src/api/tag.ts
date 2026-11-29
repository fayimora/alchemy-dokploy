import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Schema } from "effect";
import { Success, mutation, query, whenBadRequest, whenNotFound } from "./operation.ts";
import { ProjectNotFound } from "./project.ts";

/** No tag with this id exists in the caller's organization. */
export class TagNotFound extends Data.TaggedError("Dokploy.TagNotFound")<{
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy has no tag ${this.tagId}.`;
  }
}

/** Another tag in the organization already has this name. */
export class TagNameTaken extends Data.TaggedError("Dokploy.TagNameTaken")<{
  readonly tagName: string;
}> {
  override get message() {
    return `A Dokploy tag named ${this.tagName} already exists.`;
  }
}

/** The tag is already assigned to the project. */
export class TagAlreadyAssigned extends Data.TaggedError("Dokploy.TagAlreadyAssigned")<{
  readonly projectId: string;
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy tag ${this.tagId} is already assigned to project ${this.projectId}.`;
  }
}

/** A tag row. Fixtures: `tag.create.json`, `tag.one.json`, `tag.update.json`, `tag.all.json`. */
export const TagRow = Schema.Struct({
  tagId: Schema.String,
  name: Schema.String,
  color: Schema.NullOr(Schema.String),
});
export type TagRow = typeof TagRow.Type;

/** A project-to-tag link. Fixture: `tag.assignToProject.json`. */
export const ProjectTagRow = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  tagId: Schema.String,
});
export type ProjectTagRow = typeof ProjectTagRow.Type;

// `tag.one`, `tag.update` and `tag.remove` answer a missing id with a 404
// whose message starts "Tag not found" (the last two add "or you don't have
// permission to ..."). Checked live against v0.31.4; there is no fixture.
const missing = (tagId: string) =>
  whenNotFound(/^Tag not found\b/, () => new TagNotFound({ tagId }));

/**
 * Create a tag. A clashing name is a 400 whose message is the failed SQL
 * insert with the row's values (`tag.create.duplicate.json`); it becomes
 * {@link TagNameTaken} and the message is dropped.
 */
export const create = (input: { readonly name: string; readonly color?: string }) =>
  Dokploy.tag.createTag(input).pipe(
    mutation(
      "tag.create",
      TagRow,
      whenBadRequest(
        /^Error creating tag: Failed query: insert into "tag"/,
        () => new TagNameTaken({ tagName: input.name }),
      ),
    ),
  );

export const one = (tagId: string) =>
  Dokploy.tag.getTag({ tagId }).pipe(query("tag.one", TagRow, missing(tagId)));

/** Every tag in the caller's organization. */
export const all = () => Dokploy.tag.listTags({}).pipe(query("tag.all", Schema.Array(TagRow)));

export const update = (input: {
  readonly tagId: string;
  readonly name?: string;
  readonly color?: string;
}) => Dokploy.tag.updateTag(input).pipe(mutation("tag.update", TagRow, missing(input.tagId)));

/** Remove a tag (`tag.remove.json`). */
export const remove = (tagId: string) =>
  Dokploy.tag.deleteTag({ tagId }).pipe(mutation("tag.remove", Success, missing(tagId)));

// `tag.assignToProject` and `tag.removeFromProject` answer a project or tag
// outside the caller's organization with a 404 whose message starts "Project
// not found or" or "Tag not found or" (`apps/dokploy/server/api/routers/tag.ts`
// in Dokploy v0.31.4). "Not found" also covers "no permission", so a caller
// that wants to treat it as absence reads the object again first.
const linkTargetMissing = (input: { readonly projectId: string; readonly tagId: string }) =>
  [
    whenNotFound(
      /^Project not found or you don't have permission\b/,
      () => new ProjectNotFound({ projectId: input.projectId }),
    ),
    whenNotFound(
      /^Tag not found or you don't have permission\b/,
      () => new TagNotFound({ tagId: input.tagId }),
    ),
  ] as const;

/**
 * Assign a tag to a project. Assigning the same pair twice is a 400 with the
 * failed SQL insert (`tag.assignToProject.duplicate.json`); it becomes
 * {@link TagAlreadyAssigned}.
 */
export const assignToProject = (input: { readonly projectId: string; readonly tagId: string }) =>
  Dokploy.tag.assignTagToProject(input).pipe(
    mutation(
      "tag.assignToProject",
      ProjectTagRow,
      whenBadRequest(
        /^Error assigning tag to project: Failed query: insert into "project_tag"/,
        () => new TagAlreadyAssigned(input),
      ),
      ...linkTargetMissing(input),
    ),
  );

/**
 * Remove a tag from a project (`tag.removeFromProject.json`). A pair that is
 * not linked is a success.
 */
export const removeFromProject = (input: { readonly projectId: string; readonly tagId: string }) =>
  Dokploy.tag
    .removeTagFromProject(input)
    .pipe(mutation("tag.removeFromProject", Success, ...linkTargetMissing(input)));
