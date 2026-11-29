import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect, Redacted } from "effect";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import { envKeys, envRevision, serializeEnv, type EnvMap } from "./internal/Env.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export interface EnvironmentProps {
  /** The project the environment belongs to. Changing it replaces the environment. */
  projectId: string;
  /**
   * Environment name. Dokploy does not require names to be unique in a
   * project, and reserves `production` for the default environment. Changing
   * it renames the environment in place. Defaults to a name generated from
   * the stack, logical id and stage.
   */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The environment's env variables. Omitted leaves the live env alone; when
   * given, it replaces the whole env, so keys missing here are removed.
   */
  env?: EnvMap;
  /**
   * The id of an existing environment to adopt. Needs `adopt(true)` on the
   * declaration. The first deploy changes nothing; later deploys apply the
   * other props. Cannot change once deployed.
   */
  environmentId?: string;
  /** Delete the environment on destroy even though it was adopted. An adopted environment is kept by default. */
  deleteAdopted?: boolean;
}

export interface EnvironmentAttributes {
  environmentId: string;
  projectId: string;
  name: string;
  description: string | null;
  /**
   * SHA-256 of the env string, present when `env` is managed. It changes
   * whenever the env does. It is a digest, not encryption: a value with
   * little entropy can be guessed from it.
   */
  envRevision?: string;
  /** The Dokploy instance and organization the environment lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing environment rather than creating it. */
  adopted: boolean;
}

/** Find an environment this stack does not manage, by id. */
export type EnvironmentLookup = { readonly environmentId: string };

export type Environment = Resource<
  "Dokploy.Environment",
  EnvironmentProps,
  EnvironmentAttributes,
  never,
  Providers,
  EnvironmentLookup
>;

/**
 * An additional environment in a Dokploy project. The default `production`
 * environment comes with the project and is managed through `Project`'s
 * `defaultEnvironment` prop; this resource refuses it.
 *
 * Environments have no place for an ownership marker, so ownership is the id
 * in state. After a create interrupted before its state was saved, the
 * environment is found again by its generated name, which ends in this
 * resource's instance id. A name you chose proves nothing: Dokploy allows
 * several environments with one name in a project, so a new one is created
 * next to it. Adopt an existing environment by id instead.
 *
 * Destroy refuses an environment that still holds services. An adopted
 * environment is kept unless `deleteAdopted` is set.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const project = yield* Dokploy.Project("App", { name: "app" });
 * const staging = yield* Dokploy.Environment("Staging", {
 *   projectId: project.projectId,
 *   name: "staging",
 *   env: { LOG_LEVEL: "debug" },
 * });
 *
 * // Take over an environment made in the dashboard.
 * const preview = yield* Dokploy.Environment("Preview", {
 *   projectId: project.projectId,
 *   environmentId: "Xyz123",
 * }).pipe(adopt(true));
 *
 * // Read an environment without managing it.
 * const shared = Dokploy.Environment.lookup({ environmentId: "Abc456" });
 * ```
 */
export const Environment = Resource<Environment>("Dokploy.Environment");

/** The declaration names the default environment, which `Project` manages. */
export class DefaultEnvironmentRefused extends Data.TaggedError(
  "Dokploy.DefaultEnvironmentRefused",
)<{
  /** `name` when the props ask for the name `production`, `default` when the environment is the default one. */
  readonly reason: "name" | "default";
  readonly environmentId?: string;
}> {
  override get message() {
    const what =
      this.reason === "name"
        ? "The name production belongs to a project's default environment"
        : `Dokploy environment ${this.environmentId} is its project's default environment`;
    return `${what}. Manage it through the defaultEnvironment prop of Dokploy.Project.`;
  }
}

/** The environment belongs to another project than the one declared. */
export class EnvironmentNotInProject extends Data.TaggedError("Dokploy.EnvironmentNotInProject")<{
  readonly environmentId: string;
  readonly projectId: string;
}> {
  override get message() {
    return `Dokploy environment ${this.environmentId} does not belong to project ${this.projectId}.`;
  }
}

/** The environment belongs to another organization than the target's. */
export class EnvironmentNotInOrganization extends Data.TaggedError(
  "Dokploy.EnvironmentNotInOrganization",
)<{
  readonly environmentId: string;
}> {
  override get message() {
    return `Dokploy environment ${this.environmentId} belongs to another organization.`;
  }
}

/** More than one environment could be this resource, so none is claimed. */
export class EnvironmentOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.EnvironmentOwnershipAmbiguous",
)<{
  readonly environmentIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy environments could belong to this resource: ${this.environmentIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/**
 * Adopting the environment with the given env would drop keys the live env
 * has. It names the keys, never the values.
 */
export class EnvironmentAdoptionWouldDropEnvKeys extends Data.TaggedError(
  "Dokploy.EnvironmentAdoptionWouldDropEnvKeys",
)<{
  readonly environmentId: string;
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    return `The env of Dokploy environment ${this.environmentId} has keys the props lack: ${this.keys.join(", ")}. Add them to the props or remove them in Dokploy first.`;
  }
}

/** The `environmentId` prop changed after the environment was deployed. */
export class EnvironmentIdChanged extends Data.TaggedError("Dokploy.EnvironmentIdChanged")<{
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages Dokploy environment ${this.from}; it cannot switch to ${this.to}. Declare the other environment under a new logical id.`;
  }
}

/** Fail when the props name the default environment's reserved name. */
export const checkEnvironmentName = (
  name: string | undefined,
): Effect.Effect<void, DefaultEnvironmentRefused> =>
  name === "production"
    ? Effect.fail(new DefaultEnvironmentRefused({ reason: "name" }))
    : Effect.void;

/**
 * Fail unless the live environment may be managed as this resource: not a
 * default environment, in the declared project and in the target's
 * organization.
 */
export const checkEnvironmentManageable = (
  live: Pick<
    EnvironmentApi.EnvironmentTree,
    "environmentId" | "projectId" | "isDefault" | "project"
  >,
  projectId: string,
  stamp: Pick<TargetStamp, "organizationId">,
): Effect.Effect<
  void,
  DefaultEnvironmentRefused | EnvironmentNotInOrganization | EnvironmentNotInProject
> => {
  if (live.project.organizationId !== stamp.organizationId) {
    return Effect.fail(new EnvironmentNotInOrganization({ environmentId: live.environmentId }));
  }
  if (live.isDefault) {
    return Effect.fail(
      new DefaultEnvironmentRefused({ reason: "default", environmentId: live.environmentId }),
    );
  }
  if (live.projectId !== projectId) {
    return Effect.fail(
      new EnvironmentNotInProject({ environmentId: live.environmentId, projectId }),
    );
  }
  return Effect.void;
};

/** The live env keys that `env` lacks, sorted. Values are never read out. */
export const droppedEnvKeys = (
  live: Redacted.Redacted<string>,
  env: EnvMap,
): ReadonlyArray<string> => envKeys(live).filter((key) => !Object.hasOwn(env, key));

/** Why the environment may not be deleted, or `undefined` when it may: it must hold no services. */
export const environmentDeleteBlocker = (
  live: Pick<
    EnvironmentApi.EnvironmentTree,
    "environmentId" | (typeof EnvironmentApi.WORKLOAD_LISTS)[number]
  >,
): EnvironmentApi.EnvironmentNotEmpty | undefined => {
  const workloads = EnvironmentApi.countWorkloads(live);
  return workloads === 0
    ? undefined
    : new EnvironmentApi.EnvironmentNotEmpty({ environmentId: live.environmentId, workloads });
};

const findEnvironment = (environmentId: string) =>
  EnvironmentApi.tree(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.undefined),
  );

const findProject = (projectId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

const serializeOptional = (env: EnvMap | undefined) =>
  env === undefined ? Effect.undefined : serializeEnv(env);

const revisionOf = (env: Redacted.Redacted<string> | undefined) =>
  env === undefined ? undefined : envRevision(env);

const toAttributes = (
  live: EnvironmentApi.EnvironmentDetail,
  observed: {
    readonly target: TargetStamp;
    readonly adopted: boolean;
    readonly managesEnv: boolean;
  },
): EnvironmentAttributes => ({
  environmentId: live.environmentId,
  projectId: live.projectId,
  name: live.name,
  description: live.description,
  envRevision: observed.managesEnv ? envRevision(live.env) : undefined,
  target: observed.target,
  adopted: observed.adopted,
});

export const EnvironmentProvider = () =>
  Provider.succeed(Environment, {
    stables: ["environmentId", "projectId", "target"],

    diff: Effect.fn(function* ({ news, output }) {
      if (output === undefined) return undefined;
      if (!isResolved(news)) {
        // A project id that is not known yet comes from a project being replaced.
        const projectId = (news as { readonly projectId?: unknown }).projectId;
        return isResolved(projectId) ? undefined : { action: "replace" as const };
      }
      if (news.projectId !== output.projectId) return { action: "replace" as const };
      if (news.environmentId !== undefined && news.environmentId !== output.environmentId) {
        return yield* new EnvironmentIdChanged({
          from: output.environmentId,
          to: news.environmentId,
        });
      }
      yield* checkEnvironmentName(news.name);
      // Compare with what the last reconcile observed: an adoption records
      // the live environment, and a `Redacted` value looks the same as any
      // other to a plain props comparison.
      const env = revisionOf(yield* serializeOptional(news.env));
      const changed =
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        (env !== undefined && env !== output.envRevision);
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, instanceId, olds, output }) {
      const target = yield* Target;
      if (output !== undefined) {
        yield* target.assertSame(output.target);
        const live = yield* findEnvironment(output.environmentId);
        if (live === undefined) return undefined;
        return toAttributes(live, {
          target: output.target,
          adopted: output.adopted,
          managesEnv: output.envRevision !== undefined,
        });
      }
      if (olds === undefined) return undefined;
      const stamp = yield* target.current;
      const managesEnv = olds.env !== undefined;

      if (olds.environmentId !== undefined) {
        const live = yield* EnvironmentApi.tree(olds.environmentId);
        yield* checkEnvironmentManageable(live, olds.projectId, stamp);
        return Unowned(toAttributes(live, { target: stamp, adopted: true, managesEnv }));
      }

      yield* checkEnvironmentName(olds.name);
      // A generated name ends in this resource's instance id, so an
      // environment with it is the one an interrupted create of this resource
      // made. A name the user chose can belong to anyone, and Dokploy allows
      // duplicates, so a new environment is created next to it.
      if (olds.name !== undefined) return undefined;
      const project = yield* findProject(olds.projectId);
      if (project === undefined) return undefined;
      const name = yield* createPhysicalName({ id, instanceId });
      const named = project.environments.filter(
        (environment) => environment.name === name && !environment.isDefault,
      );
      if (named.length > 1) {
        return yield* new EnvironmentOwnershipAmbiguous({
          environmentIds: named.map((environment) => environment.environmentId),
        });
      }
      const [interrupted] = named;
      if (interrupted === undefined) return undefined;
      const live = yield* EnvironmentApi.tree(interrupted.environmentId);
      yield* checkEnvironmentManageable(live, olds.projectId, stamp);
      return toAttributes(live, { target: stamp, adopted: false, managesEnv });
    }),

    lookup: Effect.fn(function* ({ environmentId }) {
      const stamp = yield* (yield* Target).current;
      const live = yield* findEnvironment(environmentId);
      if (live === undefined) return undefined;
      if (live.project.organizationId !== stamp.organizationId) {
        return yield* new EnvironmentNotInOrganization({ environmentId });
      }
      return toAttributes(live, { target: stamp, adopted: false, managesEnv: false });
    }),

    /**
     * Always empty: an environment has no place for an ownership marker, so
     * an account-wide scan cannot tell this provider's environments from
     * anyone else's. Account-wide scans cannot find environments.
     */
    list: () => Effect.succeed([]),

    // Environments go before the projects that hold them.
    nuke: { dependsOn: ["Dokploy.Project"] },

    reconcile: Effect.fn(function* ({ id, instanceId, news, olds, output }) {
      const target = yield* Target;
      if (output !== undefined) yield* target.assertSame(output.target);
      const stamp = yield* target.current;
      yield* checkEnvironmentName(news.name);
      const env = yield* serializeOptional(news.env);
      const adopted = output?.adopted ?? false;

      let live = output === undefined ? undefined : yield* findEnvironment(output.environmentId);
      if (live === undefined) {
        if (adopted || news.environmentId !== undefined) {
          return yield* new EnvironmentApi.EnvironmentNotFound({
            environmentId: output?.environmentId ?? news.environmentId!,
          });
        }
        const name = news.name ?? output?.name ?? (yield* createPhysicalName({ id, instanceId }));
        yield* target.assertWritable;
        const created = yield* EnvironmentApi.create({
          projectId: news.projectId,
          name,
          description: news.description,
        });
        live = yield* EnvironmentApi.tree(created.environmentId);
      }
      yield* checkEnvironmentManageable(live, news.projectId, stamp);

      // The first reconcile after adoption changes nothing, after checking
      // that the managed env would not drop live keys. Later deploys apply
      // the props, because `diff` compares them with what this reconcile
      // records.
      if (adopted && olds === undefined) {
        if (news.env !== undefined) {
          const keys = droppedEnvKeys(live.env, news.env);
          if (keys.length > 0) {
            return yield* new EnvironmentAdoptionWouldDropEnvKeys({
              environmentId: live.environmentId,
              keys,
            });
          }
        }
        return toAttributes(live, { target: stamp, adopted, managesEnv: env !== undefined });
      }

      const name = news.name ?? output?.name ?? live.name;
      const change = {
        ...(live.name === name ? {} : { name }),
        ...(news.description === undefined || news.description === live.description
          ? {}
          : { description: news.description }),
        ...(env === undefined || envRevision(env) === envRevision(live.env)
          ? {}
          : { env: Redacted.value(env) }),
      };
      if (Object.keys(change).length > 0) {
        yield* target.assertWritable;
        yield* EnvironmentApi.update({ environmentId: live.environmentId, ...change });
      }

      return {
        environmentId: live.environmentId,
        projectId: live.projectId,
        name: change.name ?? live.name,
        description: change.description ?? live.description,
        envRevision: revisionOf(env),
        target: stamp,
        adopted,
      } satisfies EnvironmentAttributes;
    }),

    delete: Effect.fn(function* ({ olds, output, session }) {
      const target = yield* Target;
      yield* target.assertSame(output.target);
      if (output.adopted && olds?.deleteAdopted !== true) {
        yield* session.note(
          `Kept adopted environment ${output.name}. Set deleteAdopted to delete it.`,
        );
        return;
      }
      // An environment goes with its project, so a missing project reads as
      // a missing environment here.
      const live = yield* findEnvironment(output.environmentId);
      if (live === undefined) return;
      if (live.isDefault) {
        return yield* new DefaultEnvironmentRefused({
          reason: "default",
          environmentId: live.environmentId,
        });
      }
      const blocker = environmentDeleteBlocker(live);
      if (blocker !== undefined) return yield* blocker;
      yield* target.assertDeletable;
      yield* EnvironmentApi.remove(output.environmentId).pipe(
        Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.void),
      );
    }),
  });
