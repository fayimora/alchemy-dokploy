import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import type { ResourceState } from "alchemy/State";
import { Data, Effect } from "effect";
import * as ProjectApi from "./api/project.ts";
import * as TagApi from "./api/tag.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { isMarkerName } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  destroyUnfinishedAdvice,
  duringReplacement,
  refuseTypeChange,
  resumedDestroy,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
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
  /** Whether this stack adopted an existing link rather than making it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. An existing link found for adoption is
   * only a candidate until its first deploy succeeds.
   */
  claimed: boolean;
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
 * `adopt(true)`; a link that appears while a new one is being made fails
 * the deploy. Destroying an adopted link leaves the tag attached.
 *
 * A new pair replaces the link, except for an adopted link, which is never
 * replaced: the deploy fails with {@link ProjectTagReplacementRefused}
 * instead. A replacement never takes over a link that already exists. The
 * logical id cannot be renamed with `renamedFrom`: the plan fails with
 * {@link ProjectTagRenameUnsupported} and nothing changes.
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

/**
 * A new link was asked for, and the pair is already linked: someone
 * attached it while this resource was making it, or this is a replacement,
 * which never takes over an existing link.
 */
export class ProjectTagLinkExists extends Data.TaggedError("Dokploy.ProjectTagLinkExists")<{
  readonly projectId: string;
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy tag ${this.tagId} is already attached to project ${this.projectId}, and this resource did not attach it, so nothing was changed. To manage that link here, remove this link from the stack and deploy, then declare it again with adopt(true).`;
  }
}

/**
 * Dokploy refused to attach the tag, and a read right after finds no link,
 * so nothing is attached. The tag or the project may have gone meanwhile.
 */
export class ProjectTagAssignFailed extends Data.TaggedError("Dokploy.ProjectTagAssignFailed")<{
  readonly projectId: string;
  readonly tagId: string;
}> {
  override get message() {
    return `Dokploy refused to attach tag ${this.tagId} to project ${this.projectId}, and the project does not have it. Check that both still exist, then deploy again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ProjectTagTypeChanged extends Data.TaggedError("Dokploy.ProjectTagTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("project tag link", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy project tag link cannot move to another logical id. Refused before the
 * engine moves any state, so nothing was changed.
 */
export class ProjectTagRenameUnsupported extends Data.TaggedError(
  "Dokploy.ProjectTagRenameUnsupported",
)<{
  readonly fqn: string;
  /** The former fqns `renamedFrom` claims. */
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("project tag link", this.fqn, this.formerFqns);
  }
}

/**
 * The link was adopted, so it never takes part in a replacement, and the
 * declaration names another pair. Nothing was changed.
 */
export class ProjectTagReplacementRefused extends Data.TaggedError(
  "Dokploy.ProjectTagReplacementRefused",
)<{
  readonly projectId: string;
  readonly tagId: string;
}> {
  override get message() {
    return `The link between project ${this.projectId} and tag ${this.tagId} was adopted, so it is never replaced by another pair, and nothing was changed. Make the change by hand in Dokploy, then declare the new pair under a new logical id, or set the pair back.`;
  }
}

/**
 * A replacement of this link has not finished, and the cleanup after it
 * detaches the links listed. The new pair is one of them, or is not known
 * yet, so it could be detached right after it is attached. Nothing was
 * changed.
 */
export class ProjectTagCleanupPending extends Data.TaggedError("Dokploy.ProjectTagCleanupPending")<{
  /** The links the cleanup detaches, each as `<project id>/<tag id>`. */
  readonly links: ReadonlyArray<string>;
}> {
  override get message() {
    return `A replacement of this link has not finished, and its cleanup detaches ${this.links.join(", ")}. The new pair is one of those, or is not known yet, so it was refused and nothing was changed. Deploy the pair the replacement was making until it succeeds, or remove the link from the stack and deploy, then declare it again.`;
  }
}

/**
 * The declaration names another pair than the link this reconcile resumes,
 * as when a deploy after a destroy that did not finish declares a new
 * pair. A link cannot change in place, and attaching the new pair would
 * leave the recorded link unmanaged, so nothing was changed.
 */
export class ProjectTagPairChanged extends Data.TaggedError("Dokploy.ProjectTagPairChanged")<{
  /** The recorded link, as `<project id>/<tag id>`. */
  readonly recorded: string;
  /** The declared pair, as `<project id>/<tag id>`. */
  readonly declared: string;
  /** The engine resumes this generation after a destroy that did not finish. */
  readonly destroyUnfinished: boolean;
}> {
  override get message() {
    const next = this.destroyUnfinished
      ? destroyUnfinishedAdvice("link")
      : "Deploy again: the plan then replaces the link.";
    return `State records the link ${this.recorded}, and the declaration names ${this.declared}. A link cannot change in place, so nothing was changed. ${next}`;
  }
}

/**
 * Every claimed link the state row at `fqn` records: its own, and that of
 * each generation it still replaces. Cleanup after a replacement detaches
 * each of them. A generation without a claimed link is only looked up by
 * its props, and a link found that way is left attached.
 */
const linksToDetach = Effect.fn(function* (fqn: string) {
  const links: Array<ProjectTagAttributes> = [];
  let generation: ResourceState | undefined = yield* stateRow(fqn, "Dokploy.ProjectTag");
  while (generation !== undefined) {
    const attr = generation.attr as ProjectTagAttributes | undefined;
    if (attr?.claimed === true) links.push(attr);
    generation =
      generation.status === "replacing" || generation.status === "replaced"
        ? generation.old
        : undefined;
  }
  return links;
});

const samePair = (a: ProjectTagProps, b: ProjectTagProps) =>
  a.projectId === b.projectId && a.tagId === b.tagId;

/** The project's link to `tagId` with the tag's name, or `undefined`. A missing project has none. */
const findLink = (projectId: string, tagId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.map((project) => project.projectTags.find((link) => link.tagId === tagId)),
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

const refuseMarker = (link: ProjectApi.ProjectTagLink) =>
  isMarkerName(link.tag.name)
    ? Effect.fail(new MarkerTagRefused({ tagId: link.tagId }))
    : Effect.void;

export const ProjectTagProvider = () =>
  Provider.succeed(ProjectTag, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["projectId", "tagId"],

    diff: Effect.fn(function* ({ fqn, news, olds, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ProjectTagRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.ProjectTag", ProjectTagTypeChanged);
      // A link has no identity of its own, so a new pair is a new link. It
      // is made before the old one goes, so a failure leaves the old link
      // attached.
      if (isResolved(news) && samePair(news, olds)) return undefined;
      // An adopted link is not this stack's to replace.
      if (output?.adopted === true) {
        return yield* new ProjectTagReplacementRefused({
          projectId: output.projectId,
          tagId: output.tagId,
        });
      }
      // Cleanup then detaches every claimed link the state records: the
      // current one, and any an unfinished replacement still holds. A new
      // pair that is one of them would be detached right after it is made,
      // even when the old link was detached by hand meanwhile, so reconcile
      // finds nothing in the way. A pair still unresolved here may only be
      // the current link, which reconcile then finds attached.
      const pending = yield* linksToDetach(fqn);
      const refused = isResolved(news)
        ? pending.some((link) => samePair(link, news))
        : pending.some((link) => output === undefined || !samePair(link, output));
      if (refused) {
        return yield* new ProjectTagCleanupPending({
          links: pending.map((link) => `${link.projectId}/${link.tagId}`),
        });
      }
      return { action: "replace" as const };
    }),

    read: Effect.fn(function* ({ fqn, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ProjectTagRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.ProjectTag", ProjectTagTypeChanged);
      const target = yield* Target;
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        return (yield* findLink(output.projectId, output.tagId)) === undefined ? undefined : output;
      }
      if (olds === undefined) return undefined;
      // During a replacement, a pair the cleanup after it detaches would be
      // made and then detached, even when nothing is attached now, so it is
      // refused. Any other link already there is never taken over; its
      // reconcile then fails on it.
      if (yield* duringReplacement(fqn, "Dokploy.ProjectTag", previous)) {
        const generations = [previous, ...(yield* linksToDetach(fqn))];
        const links = new Set(
          generations.flatMap((link) =>
            link?.claimed === true ? [`${link.projectId}/${link.tagId}`] : [],
          ),
        );
        if (links.has(`${olds.projectId}/${olds.tagId}`)) {
          return yield* new ProjectTagCleanupPending({ links: [...links] });
        }
        return undefined;
      }
      const link = yield* findLink(olds.projectId, olds.tagId);
      if (link === undefined) return undefined;
      // Only a candidate. Reconcile refuses a marker before it writes
      // anything, and destroy never detaches a candidate. Refusing here
      // instead would make a destroy that reads the candidate again fail
      // every time.
      return Unowned({
        projectId: olds.projectId,
        tagId: olds.tagId,
        target: stamp,
        adopted: true,
        claimed: false,
      });
    }),

    /**
     * Always empty: a link has no place for an ownership marker, so an
     * account-wide scan cannot tell this provider's links from anyone else's.
     */
    list: () => Effect.succeed([]),

    nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Tag"] },

    reconcile: Effect.fn(function* ({ fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ProjectTagRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.ProjectTag", ProjectTagTypeChanged);
      // The engine hands over the recorded link even for another pair when
      // it resumes a destroy that did not finish.
      if (output !== undefined && !samePair(output, news)) {
        return yield* new ProjectTagPairChanged({
          recorded: `${output.projectId}/${output.tagId}`,
          declared: `${news.projectId}/${news.tagId}`,
          destroyUnfinished:
            (yield* resumedDestroy(fqn, "Dokploy.ProjectTag", instanceId)) !== undefined,
        });
      }
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const tag = yield* TagApi.one(news.tagId);
      if (isMarkerName(tag.name)) return yield* new MarkerTagRefused({ tagId: news.tagId });
      const project = yield* ProjectApi.one(news.projectId);
      const attributes = {
        projectId: news.projectId,
        tagId: news.tagId,
        target: stamp,
        adopted: output === undefined ? false : output.adopted !== false,
        claimed: true,
      } satisfies ProjectTagAttributes;
      const pair = { projectId: news.projectId, tagId: news.tagId };
      // Without an output this is a new link, so a link that is already
      // there belongs to someone else: another stack may be making it too.
      const collision = new ProjectTagLinkExists(pair);
      if (project.projectTags.some((link) => link.tagId === news.tagId)) {
        return output === undefined ? yield* collision : attributes;
      }
      yield* target.assertWritable;
      yield* TagApi.assignToProject(pair).pipe(
        // The failed insert does not say why, so only a read that finds the
        // link shows it is there: someone else's for a new link, this one's
        // for an existing output. Without it, the insert just failed.
        Effect.catchTag("Dokploy.TagAlreadyAssigned", () =>
          Effect.gen(function* () {
            if ((yield* findLink(news.projectId, news.tagId)) === undefined) {
              return yield* new ProjectTagAssignFailed(pair);
            }
            if (output === undefined) return yield* collision;
          }),
        ),
      );
      return attributes;
    }),

    delete: Effect.fn(function* ({ fqn, output, session }) {
      yield* refuseTypeChange(fqn, "Dokploy.ProjectTag", ProjectTagTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const kept = keptOnDestroy(output);
      if (kept === "unclaimed") {
        yield* session.note("Left the tag attached: the link's adoption never completed.");
        return;
      }
      if (kept === "adopted") {
        yield* session.note("Left the tag attached: the link was adopted.");
        return;
      }
      const link = yield* findLink(output.projectId, output.tagId);
      if (link === undefined) return;
      // Checked again right before detaching: the tag may have been renamed
      // into the marker namespace since the link was made.
      yield* refuseMarker(link);
      yield* target.assertDeletable;
      yield* TagApi.removeFromProject({ projectId: output.projectId, tagId: output.tagId }).pipe(
        // Dokploy gives "not found" for "no permission" too, so only a read
        // that also finds no link counts as already removed.
        Effect.catchTag("Dokploy.NotFoundOrNotPermitted", (error) =>
          Effect.flatMap(findLink(output.projectId, output.tagId), (still) =>
            still === undefined ? Effect.void : Effect.fail(error),
          ),
        ),
      );
    }),
  });
