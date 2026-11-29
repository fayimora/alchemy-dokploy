import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import * as ProjectApi from "./api/project.ts";
import * as TagApi from "./api/tag.ts";
import { isMarkerName } from "./internal/Ownership.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export interface ProjectTagProps {
  /** The project to tag. Changing it replaces the link. */
  projectId: string;
  /** The tag to attach. Changing it replaces the link. */
  tagId: string;
}

export interface ProjectTagAttributes {
  projectId: string;
  tagId: string;
  /** The Dokploy instance and organization the link lives in. */
  target: TargetStamp;
}

export type ProjectTag = Resource<
  "Dokploy.ProjectTag",
  ProjectTagProps,
  ProjectTagAttributes,
  never,
  Providers
>;

/**
 * Attaches a tag to a project. Removing the resource detaches only that tag;
 * the project's other tags, its ownership marker included, stay. A link that
 * already exists when no state records it is reported as someone else's,
 * because it may have been made in the dashboard, so taking it over needs
 * `adopt(true)`. Destroying an adopted link detaches the tag.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const team = yield* Dokploy.Tag("Team", { name: "team-platform" });
 * const project = yield* Dokploy.Project("App", { name: "app" });
 * yield* Dokploy.ProjectTag("AppTeam", { projectId: project.projectId, tagId: team.tagId });
 * ```
 */
export const ProjectTag = Resource<ProjectTag>("Dokploy.ProjectTag");

/** The tag is a project ownership marker, which only the `Project` resource manages. */
export class MarkerTagRefused extends Data.TaggedError("Dokploy.MarkerTagRefused")<{
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy tag ${this.tagId} is a project ownership marker; a ProjectTag cannot attach it.`;
  }
}

const isLinked = (projectId: string, tagId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.map((project) => project.projectTags.some((link) => link.tagId === tagId)),
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.succeed(false)),
  );

export const ProjectTagProvider = () =>
  Provider.succeed(ProjectTag, {
    stables: ["projectId", "tagId", "target"],

    diff: Effect.fn(function* ({ news, olds }) {
      // A link has no identity of its own, so a new pair is a new link. The
      // old one goes first: if both pairs turn out the same, deleting the old
      // link after creating the new one would remove the link just made.
      if (!isResolved(news)) return { action: "replace" as const, deleteFirst: true };
      if (news.projectId !== olds.projectId || news.tagId !== olds.tagId) {
        return { action: "replace" as const, deleteFirst: true };
      }
      return undefined;
    }),

    read: Effect.fn(function* ({ olds, output }) {
      const target = yield* Target;
      if (output !== undefined) {
        yield* target.assertSame(output.target);
        return (yield* isLinked(output.projectId, output.tagId)) ? output : undefined;
      }
      if (olds === undefined) return undefined;
      const stamp = yield* target.current;
      if (!(yield* isLinked(olds.projectId, olds.tagId))) return undefined;
      return Unowned({ projectId: olds.projectId, tagId: olds.tagId, target: stamp });
    }),

    /**
     * Always empty: a link has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's links from anyone else's.
     */
    list: () => Effect.succeed([]),

    nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Tag"] },

    reconcile: Effect.fn(function* ({ news, output }) {
      const target = yield* Target;
      if (output !== undefined) yield* target.assertSame(output.target);
      const stamp = yield* target.current;
      const tag = yield* TagApi.one(news.tagId);
      if (isMarkerName(tag.name)) return yield* new MarkerTagRefused({ tagId: news.tagId });
      const project = yield* ProjectApi.one(news.projectId);
      const attributes = { projectId: news.projectId, tagId: news.tagId, target: stamp };
      if (project.projectTags.some((link) => link.tagId === news.tagId)) return attributes;
      yield* target.assertWritable;
      yield* TagApi.assignToProject({ projectId: news.projectId, tagId: news.tagId }).pipe(
        Effect.catchTag("Dokploy.TagAlreadyAssigned", () => Effect.void),
      );
      return attributes;
    }),

    delete: Effect.fn(function* ({ output }) {
      const target = yield* Target;
      yield* target.assertSame(output.target);
      if (!(yield* isLinked(output.projectId, output.tagId))) return;
      yield* target.assertDeletable;
      yield* TagApi.removeFromProject({ projectId: output.projectId, tagId: output.tagId }).pipe(
        // Dokploy gives "not found" for "no permission" too, so only a read
        // that also finds no link counts as already removed.
        Effect.catchTags({
          "Dokploy.ProjectNotFound": (error) =>
            Effect.flatMap(isLinked(output.projectId, output.tagId), (linked) =>
              linked ? Effect.fail(error) : Effect.void,
            ),
          "Dokploy.TagNotFound": (error) =>
            Effect.flatMap(isLinked(output.projectId, output.tagId), (linked) =>
              linked ? Effect.fail(error) : Effect.void,
            ),
        }),
      );
    }),
  });
