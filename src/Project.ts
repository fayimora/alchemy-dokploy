import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Config, Data, Effect } from "effect";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import * as TagApi from "./api/tag.ts";
import * as UserApi from "./api/user.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { droppedEnvKeys, envChange, envRevision, prepareEnv, type EnvMap } from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { parseInstanceUrl } from "./internal/InstanceUrl.ts";
import {
  decodeMarker,
  encodeMarker,
  hasAnyMarker,
  isMarkerName,
  isOwner,
  otherProjectOwners,
  projectMarkers,
  verifiedMarker,
  type Owner,
} from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  duringReplacement,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** The settings of the default `production` environment Dokploy creates with a project. */
export interface DefaultEnvironmentProps {
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The environment's env variables. Omitted leaves the live env alone; when
   * given, it replaces the whole env, so keys missing here are removed.
   */
  env?: EnvMap;
}

export interface ProjectProps {
  /**
   * Project name. Dokploy does not require names to be unique. Changing it
   * renames the project in place. Defaults to a name generated from the
   * stack, logical id and stage.
   */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The project-level env variables, which every environment and service in
   * the project can reference as `${{project.NAME}}`. Omitted leaves the live
   * env alone; when given, it replaces the whole env.
   */
  env?: EnvMap;
  /** The default `production` environment. Dokploy does not allow it to be renamed or removed. */
  defaultEnvironment?: DefaultEnvironmentProps;
  /**
   * The id of an existing project to adopt. Needs `adopt(true)` on the
   * declaration. The first deploy only attaches the ownership marker; later
   * deploys apply the other props. Cannot change once deployed. An id that
   * names no project fails before anything in the stack is applied.
   *
   * It also recovers this resource's own project after its state is lost:
   * a project whose ownership marker names this stack, stage and logical id
   * is taken back without `adopt(true)`.
   */
  projectId?: string;
}

export interface ProjectAttributes {
  projectId: string;
  name: string;
  description: string | null;
  /** The default `production` environment Dokploy created with the project. */
  defaultEnvironmentId: string;
  defaultEnvironmentDescription: string | null;
  /**
   * SHA-256 of the project env string, present when `env` is managed. It
   * changes whenever the env does. It is a digest, not encryption: a value
   * with little entropy can be guessed from it.
   */
  envRevision?: string;
  /** Like `envRevision`, for the default environment's env. */
  defaultEnvironmentEnvRevision?: string;
  /** The tag that marks the project as owned by this resource. */
  markerTagId?: string;
  /**
   * That tag's name, which says who owns the project, how, and which
   * project it is. Destroy deletes a project only while its marker still
   * has this name, and nuke only while it has the name `list` found.
   */
  markerName?: string;
  /** The Dokploy instance and organization the project lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing project rather than creating it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. A project found for adoption is only a
   * candidate until its first deploy attaches the marker, and destroy never
   * deletes a candidate or removes anything from it.
   */
  claimed: boolean;
}

/** Find a project this stack does not manage, by id. */
export type ProjectLookup = { readonly projectId: string };

export type Project = Resource<
  "Dokploy.Project",
  ProjectProps,
  ProjectAttributes,
  never,
  Providers,
  ProjectLookup
>;

/**
 * A Dokploy project with its default `production` environment.
 *
 * Dokploy projects have no labels and names are not unique, so ownership is
 * recorded in a tag the provider attaches to the project. The tag's name
 * starts with `alchemy-owner/v1/` and names the stack, stage, logical id and
 * the project's own id. A copy made with `project.duplicate` has another id
 * and no tags, so it never reads as owned.
 *
 * Without state, a project is found again only by the name generated for
 * this resource, which ends in its instance id, as after a create
 * interrupted before its state was saved. A marker alone is not enough,
 * because it reads the same on whichever instance the credentials reach.
 * After lost state, set `projectId`: a project whose marker names this
 * resource is then taken back as its own.
 *
 * Destroy deletes the project only when it holds nothing but its default
 * environment and that environment has no services, only with an owner or
 * admin key, and only while its one marker is still the one this resource
 * recorded. An adopted project is never deleted: destroy removes only its
 * ownership marker. A project removed outside the stack is replaced with a
 * new one on the next deploy. One that was adopted or that the declaration
 * names by id is never replaced: the deploy fails with
 * {@link ProjectReplacementRefused} instead. A replacement never takes over
 * an existing project. The logical id cannot be renamed with
 * `renamedFrom`: the plan fails with {@link ProjectRenameUnsupported} and
 * nothing changes.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Config } from "effect";
 *
 * const project = yield* Dokploy.Project("App", {
 *   name: "app",
 *   env: { DATABASE_URL: yield* Config.Redacted("DATABASE_URL") },
 *   defaultEnvironment: { env: { LOG_LEVEL: "info" } },
 * });
 *
 * // Take over a project made in the dashboard.
 * const legacy = yield* Dokploy.Project("Legacy", { projectId: "Xyz123" }).pipe(adopt(true));
 *
 * // Take this resource's own project back after its state was lost.
 * const recovered = yield* Dokploy.Project("App", { name: "app", projectId: "Def789" });
 *
 * // Read a project without managing it.
 * const shared = Dokploy.Project.lookup({ projectId: "Abc456" });
 * ```
 */
export const Project = Resource<Project>("Dokploy.Project");

/** A project has no default environment, for example after an interrupted create. */
export class ProjectIncomplete extends Data.TaggedError("Dokploy.ProjectIncomplete")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} has no default environment. The provider leaves it alone; inspect it in the dashboard and remove it by hand.`;
  }
}

/** More than one project could be this resource, so none is claimed. */
export class ProjectOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ProjectOwnershipAmbiguous",
)<{
  readonly projectIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy projects could belong to this resource: ${this.projectIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/** The project belongs to another organization than the target's. */
export class ProjectNotInOrganization extends Data.TaggedError("Dokploy.ProjectNotInOrganization")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} belongs to another organization.`;
  }
}

/**
 * Adopting the project with the given env would drop keys the live env has.
 * It names the keys, never the values.
 */
export class ProjectAdoptionWouldDropEnvKeys extends Data.TaggedError(
  "Dokploy.ProjectAdoptionWouldDropEnvKeys",
)<{
  readonly projectId: string;
  readonly scope: "project" | "defaultEnvironment";
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    const where = this.scope === "project" ? "project env" : "default environment env";
    return `The ${where} of Dokploy project ${this.projectId} has keys the props lack: ${this.keys.join(", ")}. Add them to the props or remove them in Dokploy first.`;
  }
}

/**
 * Adoption refused: the project already carries a marker for another stack,
 * stage or logical id, and a project has one owner.
 */
export class ProjectOwnedElsewhere extends Data.TaggedError("Dokploy.ProjectOwnedElsewhere")<{
  readonly projectId: string;
  /** The other owners, each as `<stack>/<stage>/<logical id>`. */
  readonly owners: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} is already managed by ${this.owners.join(", ")}. Remove it from that stack before adopting it here.`;
  }
}

const checkSingleOwner = (project: ProjectApi.ProjectDetail, owner: Owner) => {
  const owners = otherProjectOwners(project, owner);
  return owners.length === 0
    ? Effect.void
    : Effect.fail(new ProjectOwnedElsewhere({ projectId: project.projectId, owners }));
};

/**
 * Destroy refused: the project's markers no longer say it is this
 * resource's alone. The project is left in place.
 */
export class ProjectOwnershipChanged extends Data.TaggedError("Dokploy.ProjectOwnershipChanged")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} no longer carries only this resource's ownership marker, so it was not deleted. Check its tags in the dashboard.`;
  }
}

/**
 * An adoption by id never completed, and the declaration no longer names
 * the project, so the candidate was left unclaimed.
 */
export class ProjectAdoptionWithdrawn extends Data.TaggedError("Dokploy.ProjectAdoptionWithdrawn")<{
  readonly projectId: string;
}> {
  override get message() {
    return `Adopting Dokploy project ${this.projectId} never completed, and the declaration no longer names it by projectId, so it was not claimed. To finish the adoption, set projectId to ${this.projectId} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the project alone, then declare it again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ProjectTypeChanged extends Data.TaggedError("Dokploy.ProjectTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("project", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy project cannot move to another logical id. Refused before the
 * engine moves any state, so nothing was changed.
 */
export class ProjectRenameUnsupported extends Data.TaggedError("Dokploy.ProjectRenameUnsupported")<{
  readonly fqn: string;
  /** The former fqns `renamedFrom` claims. */
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("project", this.fqn, this.formerFqns);
  }
}

/**
 * The project was adopted or is declared by `projectId`, so it never takes
 * part in a replacement, and it no longer exists. Nothing was changed.
 */
export class ProjectReplacementRefused extends Data.TaggedError(
  "Dokploy.ProjectReplacementRefused",
)<{
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} no longer exists. It was adopted or is declared by projectId, so it is never replaced, and nothing was changed. Make the change by hand in Dokploy, then declare the project by projectId under a new logical id, or remove the declaration.`;
  }
}

/** The `projectId` prop changed after the project was deployed. */
export class ProjectIdChanged extends Data.TaggedError("Dokploy.ProjectIdChanged")<{
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages Dokploy project ${this.from}; it cannot switch to ${this.to}. Declare the other project under a new logical id.`;
  }
}

/** Destroy refused: the project holds more than an empty default environment. */
export class ProjectNotEmpty extends Data.TaggedError("Dokploy.ProjectNotEmpty")<{
  readonly projectId: string;
  /** How many environments the project has, the default one included. */
  readonly environments: number;
  /** How many services those environments hold. */
  readonly workloads: number;
}> {
  override get message() {
    return `Dokploy project ${this.projectId} still has ${this.environments} environment(s) and ${this.workloads} service(s). Only a project with nothing but an empty default environment is deleted.`;
  }
}

/** Destroy refused: the API key's role may not delete projects. */
export class ProjectDeleteNotPermitted extends Data.TaggedError(
  "Dokploy.ProjectDeleteNotPermitted",
)<{
  readonly role: string;
}> {
  override get message() {
    return `Deleting a Dokploy project needs an owner or admin API key; this key's role is ${this.role}.`;
  }
}

export const NUKE_ORIGIN_ENV = "DOKPLOY_NUKE_ORIGIN";

/** An account-wide scan was refused: `DOKPLOY_NUKE_ORIGIN` does not name the target. */
export class NukeOriginMismatch extends Data.TaggedError("Dokploy.NukeOriginMismatch")<{
  readonly reason: "unset" | "different";
}> {
  override get message() {
    const why = this.reason === "unset" ? "is not set" : "names another origin";
    return `${NUKE_ORIGIN_ENV} ${why}. Set it to the origin of DOKPLOY_URL to list projects for deletion.`;
  }
}

/**
 * Why a project may not be deleted, or `undefined` when it may: it must hold
 * only its default environment, with no services in it, and the key's role
 * must be `owner` or `admin`.
 */
export const deleteBlocker = (
  project: Pick<ProjectApi.ProjectDetail, "projectId" | "environments">,
  role: string,
): ProjectNotEmpty | ProjectDeleteNotPermitted | undefined => {
  const workloads = project.environments.reduce(
    (total, environment) => total + EnvironmentApi.countWorkloads(environment),
    0,
  );
  const onlyDefault =
    project.environments.length === 1 && project.environments[0]!.isDefault === true;
  if (!onlyDefault || workloads > 0) {
    return new ProjectNotEmpty({
      projectId: project.projectId,
      environments: project.environments.length,
      workloads,
    });
  }
  if (role !== "owner" && role !== "admin") return new ProjectDeleteNotPermitted({ role });
  return undefined;
};

const findProject = (projectId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

/** Whether the project exists, with a reported absence confirmed by `project.all`. */
const projectExists = (target: TargetStamp, projectId: string) =>
  confirmedExists(
    "project",
    target,
    projectId,
    Effect.map(findProject(projectId), (live) => live !== undefined),
    Effect.map(ProjectApi.all(), (projects) =>
      projects.some((project) => project.projectId === projectId),
    ),
  );

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/** The project's default environment as Dokploy returns it, or `ProjectIncomplete`. */
const defaultEnvironmentOf = Effect.fn(function* (live: ProjectApi.ProjectDetail) {
  const summary = live.environments.find((environment) => environment.isDefault);
  if (summary === undefined) return yield* new ProjectIncomplete({ projectId: live.projectId });
  return yield* EnvironmentApi.one(summary.environmentId);
});

const checkOrganization = (live: ProjectApi.ProjectDetail, stamp: TargetStamp) =>
  live.organizationId === stamp.organizationId
    ? Effect.void
    : Effect.fail(new ProjectNotInOrganization({ projectId: live.projectId }));

interface Observed {
  readonly target: TargetStamp;
  readonly adopted: boolean;
  readonly claimed: boolean;
  readonly markerTagId: string | undefined;
  readonly markerName: string | undefined;
  /** The props, to tell which envs are managed. */
  readonly props: ProjectProps;
}

const toAttributes = (
  live: ProjectApi.ProjectDetail,
  environment: EnvironmentApi.EnvironmentDetail,
  observed: Observed,
): ProjectAttributes => ({
  projectId: live.projectId,
  name: live.name,
  description: live.description,
  defaultEnvironmentId: environment.environmentId,
  defaultEnvironmentDescription: environment.description,
  envRevision: observed.props.env === undefined ? undefined : envRevision(live.env),
  defaultEnvironmentEnvRevision:
    observed.props.defaultEnvironment?.env === undefined ? undefined : envRevision(environment.env),
  markerTagId: observed.markerTagId,
  markerName: observed.markerName,
  target: observed.target,
  adopted: observed.adopted,
  claimed: observed.claimed,
});

/** Read the project and its default environment and build its attributes. */
const observe = (live: ProjectApi.ProjectDetail, observed: Observed) =>
  Effect.map(defaultEnvironmentOf(live), (environment) =>
    toAttributes(live, environment, observed),
  );

/** Whether every marker-named tag on the project is a marker that verifies for `owner`. */
const carriesOnlyOwnMarkers = (project: ProjectApi.ProjectDetail, owner: Owner) => {
  const own = new Set(
    projectMarkers(project)
      .filter((marker) => isOwner(marker, owner))
      .map((marker) => marker.tagId),
  );
  return project.projectTags.every((link) => !isMarkerName(link.tag.name) || own.has(link.tagId));
};

/** A marker tag: its id and its name. */
interface MarkerTag {
  readonly tagId: string;
  readonly name: string;
}

/**
 * Attach the marker that names `owner` to the project, reusing a marker tag
 * an interrupted run left behind. Returns the marker tag.
 */
const ensureMarker = Effect.fn(function* (
  live: ProjectApi.ProjectDetail,
  owner: Owner,
  origin: "created" | "adopted",
) {
  const existing = verifiedMarker(live, owner);
  if (existing !== undefined) {
    return { tagId: existing.tagId, name: encodeMarker(existing) } satisfies MarkerTag;
  }
  const name = encodeMarker({ ...owner, origin, projectId: live.projectId });
  const target = yield* Target;
  yield* target.assertWritable;
  const byName = TagApi.all().pipe(Effect.map((tags) => tags.find((tag) => tag.name === name)));
  const tag =
    (yield* byName) ??
    (yield* TagApi.create({ name }).pipe(
      Effect.catchTag("Dokploy.TagNameTaken", () =>
        Effect.flatMap(byName, (found) =>
          found === undefined
            ? Effect.fail(new TagApi.TagNameTaken({ tagName: name }))
            : Effect.succeed(found),
        ),
      ),
    ));
  yield* TagApi.assignToProject({ projectId: live.projectId, tagId: tag.tagId }).pipe(
    // The failed insert does not say why, so the marker counts as attached
    // only when a read finds exactly this tag on the project.
    Effect.catchTag("Dokploy.TagAlreadyAssigned", (error) =>
      Effect.flatMap(ProjectApi.one(live.projectId), (project) =>
        project.projectTags.some((link) => link.tagId === tag.tagId && link.tag.name === name)
          ? Effect.void
          : Effect.fail(error),
      ),
    ),
  );
  return { tagId: tag.tagId, name } satisfies MarkerTag;
});

/**
 * Remove the marker tag, but only if it is a marker naming this project and,
 * when given, `owner`.
 */
const removeMarker = Effect.fn(function* (
  markerTagId: string | undefined,
  projectId: string,
  owner: Owner | undefined,
) {
  if (markerTagId === undefined) return;
  const findTag = TagApi.one(markerTagId).pipe(
    Effect.catchTag("Dokploy.TagNotFound", () => Effect.undefined),
  );
  const tag = yield* findTag;
  const marker = tag === undefined ? undefined : decodeMarker(tag.name);
  if (marker === undefined || marker.projectId !== projectId) return;
  if (owner !== undefined && !isOwner(marker, owner)) return;
  yield* TagApi.remove(markerTagId).pipe(
    Effect.catchTag("Dokploy.NotFoundOrNotPermitted", (error) =>
      Effect.flatMap(findTag, (still) => (still === undefined ? Effect.void : Effect.fail(error))),
    ),
  );
});

/** Fail when adopting with these props would drop live env keys. */
const checkAdoptedEnv = Effect.fn(function* (
  live: ProjectApi.ProjectDetail,
  environment: EnvironmentApi.EnvironmentDetail,
  props: ProjectProps,
) {
  if (props.env !== undefined) {
    const keys = droppedEnvKeys(live.env, props.env);
    if (keys.length > 0) {
      return yield* new ProjectAdoptionWouldDropEnvKeys({
        projectId: live.projectId,
        scope: "project",
        keys,
      });
    }
  }
  const defaultEnv = props.defaultEnvironment?.env;
  if (defaultEnv !== undefined) {
    const keys = droppedEnvKeys(environment.env, defaultEnv);
    if (keys.length > 0) {
      return yield* new ProjectAdoptionWouldDropEnvKeys({
        projectId: live.projectId,
        scope: "defaultEnvironment",
        keys,
      });
    }
  }
});

/**
 * Fail with {@link ProjectOwnershipChanged} unless the live markers still
 * prove the project is this resource's, and return the owner they name.
 * The proof is the whole marker: the project carries exactly one
 * marker-named tag, it has the tag id that was recorded, and its name, which
 * says who owns the project, how and which project, is the expected one. A
 * state-backed delete expects this stack, stage and logical id with the
 * origin state records, and the name state records when it has one. Nuke passes the attributes `list` returned, so it
 * expects the `created` marker name `list` found. The one exception is a
 * project with no marker at all and this resource's generated name, which a
 * create interrupted before its marker leaves.
 */
const checkStillOwned = Effect.fn(function* (
  live: ProjectApi.ProjectDetail,
  output: ProjectAttributes,
  input: { readonly id: string; readonly fqn: string; readonly instanceId: string },
  force: boolean,
) {
  const changed = new ProjectOwnershipChanged({ projectId: live.projectId });
  const markers = live.projectTags.filter((link) => isMarkerName(link.tag.name));
  const proves = (name: string) =>
    markers.length === 1 &&
    markers[0]!.tagId === output.markerTagId &&
    markers[0]!.tag.name === name;
  if (force) {
    const listed = output.markerName === undefined ? undefined : decodeMarker(output.markerName);
    const valid =
      listed !== undefined &&
      listed.origin === "created" &&
      listed.projectId === live.projectId &&
      proves(output.markerName!);
    return valid ? (listed satisfies Owner) : yield* changed;
  }
  const owner = yield* currentOwner(input.fqn);
  if (output.markerTagId === undefined) {
    const unmarked =
      !hasAnyMarker(live) &&
      live.name === (yield* createPhysicalName({ id: input.id, instanceId: input.instanceId }));
    return unmarked ? owner : yield* changed;
  }
  const expected = encodeMarker({
    ...owner,
    origin: output.adopted ? "adopted" : "created",
    projectId: output.projectId,
  });
  const recorded = output.markerName ?? expected;
  return recorded === expected && proves(expected) ? owner : yield* changed;
});

export const ProjectProvider = () =>
  Provider.succeed(Project, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["projectId", "defaultEnvironmentId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ProjectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Project", ProjectTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const projectId = (news as { readonly projectId?: unknown } | undefined)?.projectId;
      // A string is a resolved id; an unresolved one is checked in reconcile.
      if (typeof projectId === "string" && projectId !== output.projectId) {
        return yield* new ProjectIdChanged({ from: output.projectId, to: projectId });
      }
      // The project id is stable, so a project that is gone is replaced, not
      // recreated by an update: everything that uses the old id replans. One
      // adopted or named by id is not this stack's to replace. Every diff in
      // this deploy plan gets the same answer.
      if (!(yield* projectExists(output.target, output.projectId))) {
        if (output.adopted || projectId !== undefined) {
          return yield* new ProjectReplacementRefused({ projectId: output.projectId });
        }
        return { action: "replace" as const };
      }
      if (!isResolved(news)) return undefined;
      const props: ProjectProps = news ?? {};
      // Compare with what the last reconcile observed, not only with the old
      // props: an adoption records the live project, and a `Redacted` value
      // looks the same as any other to a plain props comparison.
      const env = (yield* prepareEnv(props.env))?.revision;
      const defaultEnv = (yield* prepareEnv(props.defaultEnvironment?.env))?.revision;
      const description = props.defaultEnvironment?.description;
      const changed =
        (props.name !== undefined && props.name !== output.name) ||
        (props.description !== undefined && props.description !== output.description) ||
        (env !== undefined && env !== output.envRevision) ||
        (defaultEnv !== undefined && defaultEnv !== output.defaultEnvironmentEnvRevision) ||
        (description !== undefined && description !== output.defaultEnvironmentDescription);
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(fqn, (formerFqns) => new ProjectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Project", ProjectTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      const props: ProjectProps = olds ?? {};
      if (output !== undefined) {
        const live = yield* findProject(output.projectId);
        if (live === undefined) return undefined;
        return yield* observe(live, {
          target: output.target,
          adopted: output.adopted,
          claimed: output.claimed,
          markerTagId: output.markerTagId,
          markerName: output.markerName,
          props,
        });
      }
      const owner = yield* currentOwner(fqn);

      if (props.projectId !== undefined) {
        // A replacement never takes over an existing project; its reconcile
        // then fails on the id instead.
        if (yield* duringReplacement(fqn, "Dokploy.Project", previous)) return undefined;
        const live = yield* findProject(props.projectId);
        // A fresh declaration cannot create a project it names by id, so a
        // missing one fails the deploy plan before anything is applied. An
        // attempt the state records, as a destroy recovers it, is just gone.
        if (live === undefined) {
          if ((yield* stateRow(fqn, "Dokploy.Project")) !== undefined) return undefined;
          return yield* new ProjectApi.ProjectNotFound({ projectId: props.projectId });
        }
        const environment = yield* defaultEnvironmentOf(live);
        // The declaration names the project, so a marker for this stack,
        // stage and logical id proves it is this resource's, as after lost
        // state, when it is in the target's organization and carries no
        // other owner's marker.
        const marker =
          live.organizationId === stamp.organizationId &&
          otherProjectOwners(live, owner).length === 0
            ? verifiedMarker(live, owner)
            : undefined;
        if (marker !== undefined) {
          return toAttributes(live, environment, {
            target: stamp,
            adopted: marker.origin === "adopted",
            claimed: true,
            markerTagId: marker.tagId,
            markerName: encodeMarker(marker),
            props,
          });
        }
        // Anything else is only a candidate. Reconcile refuses another
        // organization, another owner's marker or dropped env keys before it
        // writes anything, and destroy never acts on a candidate. Refusing
        // here instead would make a destroy that reads the candidate again
        // fail every time.
        return Unowned(
          toAttributes(live, environment, {
            target: stamp,
            adopted: true,
            claimed: false,
            markerTagId: undefined,
            markerName: undefined,
            props,
          }),
        );
      }

      // A generated name ends in this resource's instance id, so a project
      // with it, and with no marker but this resource's, is the one an
      // interrupted create of this resource made. A name the user chose can
      // belong to anyone, and a marker alone reads the same on any instance.
      if (props.name !== undefined) return undefined;
      const name = yield* createPhysicalName({ id, instanceId });
      const named = (yield* ProjectApi.all()).filter(
        (project) => project.name === name && carriesOnlyOwnMarkers(project, owner),
      );
      if (named.length > 1) {
        return yield* new ProjectOwnershipAmbiguous({
          projectIds: named.map((project) => project.projectId),
        });
      }
      const [interrupted] = named;
      if (interrupted === undefined) return undefined;
      const marker = verifiedMarker(interrupted, owner);
      return yield* observe(interrupted, {
        target: stamp,
        adopted: marker?.origin === "adopted",
        claimed: true,
        markerTagId: marker?.tagId,
        markerName: marker === undefined ? undefined : encodeMarker(marker),
        props,
      });
    }),

    lookup: Effect.fn(function* ({ projectId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findProject(projectId);
      if (live === undefined) return undefined;
      yield* checkOrganization(live, stamp);
      return yield* observe(live, {
        target: stamp,
        adopted: false,
        claimed: false,
        markerTagId: undefined,
        markerName: undefined,
        props: {},
      });
    }),

    /**
     * Every project an Alchemy stack created on the target, from any stack
     * and stage: those with a `created` marker that names the project's own
     * id. `alchemy unsafe nuke` scans with a placeholder stage, so the list
     * cannot be narrowed to the current one. Projects with an `adopted`
     * marker are left out. Refuses unless `DOKPLOY_NUKE_ORIGIN` is the
     * origin of the target, so an account-wide delete only runs against the
     * instance it names.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      const named = yield* Config.String(NUKE_ORIGIN_ENV).pipe(
        Config.withDefault(""),
        Effect.orElseSucceed(() => ""),
      );
      if (named.trim() === "") return yield* new NukeOriginMismatch({ reason: "unset" });
      const parsed = parseInstanceUrl(named);
      if (!parsed.ok || parsed.origin !== stamp.origin) {
        return yield* new NukeOriginMismatch({ reason: "different" });
      }
      const projects = yield* ProjectApi.all();
      const owned = projects.flatMap((project) => {
        const markers = projectMarkers(project);
        if (markers.some((marker) => marker.origin === "adopted")) return [];
        const marker = markers.find((candidate) => candidate.origin === "created");
        return marker === undefined ? [] : [{ project, marker }];
      });
      return yield* Effect.forEach(owned, ({ project, marker }) =>
        observe(project, {
          target: stamp,
          adopted: false,
          claimed: true,
          markerTagId: marker.tagId,
          markerName: encodeMarker(marker),
          props: {},
        }),
      );
    }),

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(fqn, (formerFqns) => new ProjectRenameUnsupported({ fqn, formerFqns }));
      yield* refuseTypeChange(fqn, "Dokploy.Project", ProjectTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const props: ProjectProps = news ?? {};
      // The id cannot change in place. Checked against the resolved props
      // before anything is written.
      if (output !== undefined && props.projectId !== undefined) {
        if (props.projectId !== output.projectId) {
          return yield* new ProjectIdChanged({ from: output.projectId, to: props.projectId });
        }
      }
      // A candidate found by id is claimed only while the declaration still
      // names it. The engine does not pass the adoption policy to reconcile,
      // so naming the id is all that can be checked.
      if (output?.claimed !== true && output?.adopted === true && props.projectId === undefined) {
        return yield* new ProjectAdoptionWithdrawn({ projectId: output.projectId });
      }
      const owner = yield* currentOwner(fqn);
      const env = yield* prepareEnv(props.env);
      const defaultEnv = yield* prepareEnv(props.defaultEnvironment?.env);

      let live: ProjectApi.ProjectDetail;
      if (output === undefined) {
        if (props.projectId !== undefined) {
          return yield* new ProjectApi.ProjectNotFound({ projectId: props.projectId });
        }
        const name = props.name ?? (yield* createPhysicalName({ id, instanceId }));
        yield* target.assertWritable;
        const created = yield* ProjectApi.create({
          name,
          description: props.description,
          env: env?.text,
        });
        live = yield* ProjectApi.one(created.project.projectId);
      } else {
        const found = yield* findProject(output.projectId);
        if (found === undefined) {
          return yield* new ObjectGone({
            object: "project",
            id: output.projectId,
            replaceable: !output.adopted && props.projectId === undefined,
          });
        }
        live = found;
      }
      yield* checkOrganization(live, stamp);
      const environment = yield* defaultEnvironmentOf(live);
      // A project has one owner: another owner's marker is refused, never
      // joined by a second one, even when it is the tag state recorded.
      yield* checkSingleOwner(live, owner);

      // The first reconcile of an adoption only claims the project, after
      // checking that the managed envs would not drop live keys. A retry,
      // after a run that attached the marker and lost the answer, does the
      // same, and so does any state without `claimed: true`. Later deploys
      // apply the props, because `diff` compares them with what this
      // reconcile records.
      if (output !== undefined && output.claimed !== true) {
        yield* checkAdoptedEnv(live, environment, props);
        const marker = yield* ensureMarker(live, owner, "adopted");
        return toAttributes(live, environment, {
          target: stamp,
          adopted: output.adopted,
          claimed: true,
          markerTagId: marker.tagId,
          markerName: marker.name,
          props,
        });
      }

      const adopted = output?.adopted ?? false;
      const marker = yield* ensureMarker(live, owner, adopted ? "adopted" : "created");

      const name = props.name ?? output?.name ?? live.name;
      const projectChange = {
        ...(live.name === name ? {} : { name }),
        ...(props.description === undefined || props.description === live.description
          ? {}
          : { description: props.description }),
        ...envChange(env, live.env),
      };
      if (Object.keys(projectChange).length > 0) {
        yield* target.assertWritable;
        yield* ProjectApi.update({ projectId: live.projectId, ...projectChange });
      }

      const description = props.defaultEnvironment?.description;
      const environmentChange = {
        ...(description === undefined || description === environment.description
          ? {}
          : { description }),
        ...envChange(defaultEnv, environment.env),
      };
      if (Object.keys(environmentChange).length > 0) {
        yield* target.assertWritable;
        yield* EnvironmentApi.update({
          environmentId: environment.environmentId,
          ...environmentChange,
        });
      }

      return {
        projectId: live.projectId,
        name: projectChange.name ?? live.name,
        description: projectChange.description ?? live.description,
        defaultEnvironmentId: environment.environmentId,
        defaultEnvironmentDescription: environmentChange.description ?? environment.description,
        envRevision: env?.revision,
        defaultEnvironmentEnvRevision: defaultEnv?.revision,
        markerTagId: marker.tagId,
        markerName: marker.name,
        target: stamp,
        adopted,
        claimed: true,
      } satisfies ProjectAttributes;
    }),

    delete: Effect.fn(function* ({ id, fqn, instanceId, output, session, force }) {
      yield* refuseTypeChange(fqn, "Dokploy.Project", ProjectTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const kept = keptOnDestroy(output);
      if (kept === "unclaimed") {
        yield* session.note(`Left project ${output.name} alone: its adoption never completed.`);
        return;
      }
      if (kept === "adopted") {
        const owner = yield* currentOwner(fqn);
        yield* target.assertDeletable;
        yield* removeMarker(output.markerTagId, output.projectId, owner);
        yield* session.note(`Kept adopted project ${output.name} and removed its marker.`);
        return;
      }
      const live = yield* findProject(output.projectId);
      if (live === undefined) {
        yield* target.assertDeletable;
        const owner = force === true ? undefined : yield* currentOwner(fqn);
        yield* removeMarker(output.markerTagId, output.projectId, owner);
        return;
      }
      const membership = yield* UserApi.get();
      const blocker = deleteBlocker(live, membership.role);
      if (blocker !== undefined) return yield* blocker;
      const owner = yield* checkStillOwned(live, output, { id, fqn, instanceId }, force === true);
      yield* target.assertDeletable;
      yield* ProjectApi.remove(output.projectId).pipe(
        Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
      );
      yield* removeMarker(output.markerTagId, output.projectId, owner);
    }),
  });
