import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Config, Data, Effect, Redacted } from "effect";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import * as TagApi from "./api/tag.ts";
import * as UserApi from "./api/user.ts";
import { envKeys, envRevision, serializeEnv, type EnvMap } from "./internal/Env.ts";
import { parseInstanceUrl } from "./internal/InstanceUrl.ts";
import {
  decodeMarker,
  encodeMarker,
  hasAnyMarker,
  projectMarkers,
  verifiedMarker,
  type Owner,
  type TaggedProject,
} from "./internal/Ownership.ts";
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
   * deploys apply the other props. Cannot change once deployed.
   */
  projectId?: string;
  /**
   * Delete the project on destroy even though it was adopted. An adopted
   * project is kept by default, and only its ownership marker is removed.
   */
  deleteAdopted?: boolean;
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
  /** The Dokploy instance and organization the project lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing project rather than creating it. */
  adopted: boolean;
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
 * the project's own id. After lost state the provider finds the project by
 * that tag. A copy made with `project.duplicate` has another id and no tags,
 * so it never reads as owned.
 *
 * Destroy deletes the project only when it holds nothing but its default
 * environment and that environment has no services, and only with an owner
 * or admin key. An adopted project is kept unless `deleteAdopted` is set.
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
export class AdoptionWouldDropEnvKeys extends Data.TaggedError("Dokploy.AdoptionWouldDropEnvKeys")<{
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

/**
 * The owners other than `owner` that the project's verifying markers name,
 * each as `<stack>/<stage>/<logical id>`. A marker that does not name the
 * project's own id proves nothing and is not counted.
 */
export const otherProjectOwners = (project: TaggedProject, owner: Owner): ReadonlyArray<string> =>
  projectMarkers(project)
    .filter(
      (marker) =>
        marker.stack !== owner.stack ||
        marker.stage !== owner.stage ||
        marker.logicalId !== owner.logicalId,
    )
    .map((marker) => `${marker.stack}/${marker.stage}/${marker.logicalId}`);

const checkSingleOwner = (project: ProjectApi.ProjectDetail, owner: Owner) => {
  const owners = otherProjectOwners(project, owner);
  return owners.length === 0
    ? Effect.void
    : Effect.fail(new ProjectOwnedElsewhere({ projectId: project.projectId, owners }));
};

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
  readonly markerTagId: string | undefined;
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
  target: observed.target,
  adopted: observed.adopted,
});

/** Read the project and its default environment and build its attributes. */
const observe = (live: ProjectApi.ProjectDetail, observed: Observed) =>
  Effect.map(defaultEnvironmentOf(live), (environment) =>
    toAttributes(live, environment, observed),
  );

/**
 * Attach the marker that names `owner` to the project, reusing a marker tag
 * an interrupted run left behind. Returns the marker tag's id.
 */
const ensureMarker = Effect.fn(function* (
  live: ProjectApi.ProjectDetail,
  owner: Owner,
  origin: "created" | "adopted",
) {
  const existing = verifiedMarker(live, owner);
  if (existing !== undefined) return existing.tagId;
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
    Effect.catchTag("Dokploy.TagAlreadyAssigned", () => Effect.void),
  );
  return tag.tagId;
});

/** Remove the marker tag, but only if it is a marker naming this project. */
const removeMarker = Effect.fn(function* (markerTagId: string | undefined, projectId: string) {
  if (markerTagId === undefined) return;
  const tag = yield* TagApi.one(markerTagId).pipe(
    Effect.catchTag("Dokploy.TagNotFound", () => Effect.undefined),
  );
  if (tag === undefined || decodeMarker(tag.name)?.projectId !== projectId) return;
  yield* TagApi.remove(markerTagId).pipe(Effect.catchTag("Dokploy.TagNotFound", () => Effect.void));
});

const serializeOptional = (env: EnvMap | undefined) =>
  env === undefined ? Effect.undefined : serializeEnv(env);

const missingKeys = (live: Redacted.Redacted<string>, env: EnvMap): ReadonlyArray<string> =>
  envKeys(live).filter((key) => !Object.hasOwn(env, key));

/** Fail when adopting with these props would drop live env keys. */
const checkAdoptedEnv = Effect.fn(function* (
  live: ProjectApi.ProjectDetail,
  environment: EnvironmentApi.EnvironmentDetail,
  props: ProjectProps,
) {
  if (props.env !== undefined) {
    const keys = missingKeys(live.env, props.env);
    if (keys.length > 0) {
      return yield* new AdoptionWouldDropEnvKeys({
        projectId: live.projectId,
        scope: "project",
        keys,
      });
    }
  }
  const defaultEnv = props.defaultEnvironment?.env;
  if (defaultEnv !== undefined) {
    const keys = missingKeys(environment.env, defaultEnv);
    if (keys.length > 0) {
      return yield* new AdoptionWouldDropEnvKeys({
        projectId: live.projectId,
        scope: "defaultEnvironment",
        keys,
      });
    }
  }
});

const revisionOf = (env: Redacted.Redacted<string> | undefined) =>
  env === undefined ? undefined : envRevision(env);

export const ProjectProvider = () =>
  Provider.succeed(Project, {
    stables: ["projectId", "defaultEnvironmentId", "target"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined || !isResolved(news)) return undefined;
      const props: ProjectProps = news ?? {};
      if (props.projectId !== undefined && props.projectId !== output.projectId) {
        return yield* new ProjectIdChanged({ from: output.projectId, to: props.projectId });
      }
      // Compare with what the last reconcile observed, not only with the old
      // props: an adoption records the live project, and a `Redacted` value
      // looks the same as any other to a plain props comparison.
      const env = revisionOf(yield* serializeOptional(props.env));
      const defaultEnv = revisionOf(yield* serializeOptional(props.defaultEnvironment?.env));
      const description = props.defaultEnvironment?.description;
      const changed =
        (props.name !== undefined && props.name !== output.name) ||
        (props.description !== undefined && props.description !== output.description) ||
        (env !== undefined && env !== output.envRevision) ||
        (defaultEnv !== undefined && defaultEnv !== output.defaultEnvironmentEnvRevision) ||
        (description !== undefined && description !== output.defaultEnvironmentDescription);
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output }) {
      const target = yield* Target;
      if (output !== undefined) {
        yield* target.assertSame(output.target);
        const live = yield* findProject(output.projectId);
        if (live === undefined) return undefined;
        return yield* observe(live, {
          target: output.target,
          adopted: output.adopted,
          markerTagId: output.markerTagId,
          props: olds ?? {},
        });
      }
      const stamp = yield* target.current;
      const owner = yield* currentOwner(fqn);
      const props: ProjectProps = olds ?? {};

      if (props.projectId !== undefined) {
        const live = yield* ProjectApi.one(props.projectId);
        yield* checkOrganization(live, stamp);
        yield* checkSingleOwner(live, owner);
        const marker = verifiedMarker(live, owner);
        const attributes = yield* observe(live, {
          target: stamp,
          adopted: marker?.origin !== "created",
          markerTagId: marker?.tagId,
          props,
        });
        return marker === undefined ? Unowned(attributes) : attributes;
      }

      const projects = yield* ProjectApi.all();
      const marked = projects.filter((project) => verifiedMarker(project, owner) !== undefined);
      if (marked.length > 1) {
        return yield* new ProjectOwnershipAmbiguous({
          projectIds: marked.map((project) => project.projectId),
        });
      }
      const [owned] = marked;
      if (owned !== undefined) {
        const marker = verifiedMarker(owned, owner)!;
        return yield* observe(owned, {
          target: stamp,
          adopted: marker.origin === "adopted",
          markerTagId: marker.tagId,
          props,
        });
      }
      // A generated name ends in this resource's instance id, so an unmarked
      // project with it is the one an interrupted create of this resource
      // made. A name the user chose can belong to anyone.
      if (props.name !== undefined) return undefined;
      const name = yield* createPhysicalName({ id, instanceId });
      const named = projects.filter((project) => project.name === name && !hasAnyMarker(project));
      if (named.length > 1) {
        return yield* new ProjectOwnershipAmbiguous({
          projectIds: named.map((project) => project.projectId),
        });
      }
      const [interrupted] = named;
      if (interrupted === undefined) return undefined;
      return yield* observe(interrupted, {
        target: stamp,
        adopted: false,
        markerTagId: undefined,
        props,
      });
    }),

    lookup: Effect.fn(function* ({ projectId }) {
      const stamp = yield* (yield* Target).current;
      const live = yield* findProject(projectId);
      if (live === undefined) return undefined;
      yield* checkOrganization(live, stamp);
      return yield* observe(live, {
        target: stamp,
        adopted: false,
        markerTagId: undefined,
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
      const target = yield* Target;
      const stamp = yield* target.current;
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
        observe(project, { target: stamp, adopted: false, markerTagId: marker.tagId, props: {} }),
      );
    }),

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, olds, output }) {
      const target = yield* Target;
      if (output !== undefined) yield* target.assertSame(output.target);
      const stamp = yield* target.current;
      const owner = yield* currentOwner(fqn);
      const props: ProjectProps = news ?? {};
      const env = yield* serializeOptional(props.env);
      const defaultEnv = yield* serializeOptional(props.defaultEnvironment?.env);

      let live = output === undefined ? undefined : yield* findProject(output.projectId);
      const adopted = output?.adopted ?? false;
      if (live === undefined) {
        if (adopted || props.projectId !== undefined) {
          return yield* new ProjectApi.ProjectNotFound({
            projectId: output?.projectId ?? props.projectId!,
          });
        }
        const name = props.name ?? output?.name ?? (yield* createPhysicalName({ id, instanceId }));
        yield* target.assertWritable;
        const created = yield* ProjectApi.create({
          name,
          description: props.description,
          env: env === undefined ? undefined : Redacted.value(env),
        });
        live = yield* ProjectApi.one(created.project.projectId);
      }
      yield* checkOrganization(live, stamp);
      const environment = yield* defaultEnvironmentOf(live);

      // The first reconcile after adoption only claims the project, after
      // checking that the managed envs would not drop live keys. Later
      // deploys apply the props, because `diff` compares them with what this
      // reconcile records.
      if (adopted && olds === undefined && verifiedMarker(live, owner) === undefined) {
        yield* checkSingleOwner(live, owner);
        yield* checkAdoptedEnv(live, environment, props);
        const markerTagId = yield* ensureMarker(live, owner, "adopted");
        return toAttributes(live, environment, { target: stamp, adopted, markerTagId, props });
      }

      const markerTagId = yield* ensureMarker(live, owner, adopted ? "adopted" : "created");

      const name = props.name ?? output?.name ?? live.name;
      const projectChange = {
        ...(live.name === name ? {} : { name }),
        ...(props.description === undefined || props.description === live.description
          ? {}
          : { description: props.description }),
        ...(env === undefined || envRevision(env) === envRevision(live.env)
          ? {}
          : { env: Redacted.value(env) }),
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
        ...(defaultEnv === undefined || envRevision(defaultEnv) === envRevision(environment.env)
          ? {}
          : { env: Redacted.value(defaultEnv) }),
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
        envRevision: revisionOf(env),
        defaultEnvironmentEnvRevision: revisionOf(defaultEnv),
        markerTagId,
        target: stamp,
        adopted,
      } satisfies ProjectAttributes;
    }),

    delete: Effect.fn(function* ({ olds, output, session }) {
      const target = yield* Target;
      yield* target.assertSame(output.target);
      if (output.adopted && olds?.deleteAdopted !== true) {
        yield* target.assertDeletable;
        yield* removeMarker(output.markerTagId, output.projectId);
        yield* session.note(`Kept adopted project ${output.name}. Set deleteAdopted to delete it.`);
        return;
      }
      const live = yield* findProject(output.projectId);
      if (live !== undefined) {
        const membership = yield* UserApi.get();
        const blocker = deleteBlocker(live, membership.role);
        if (blocker !== undefined) return yield* blocker;
        yield* target.assertDeletable;
        yield* ProjectApi.remove(output.projectId).pipe(
          Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
        );
      } else {
        yield* target.assertDeletable;
      }
      yield* removeMarker(output.markerTagId, output.projectId);
    }),
  });
