import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import type { ResourceState } from "alchemy/State";
import { Data, Effect } from "effect";
import * as EnvironmentApi from "./api/environment.ts";
import * as ProjectApi from "./api/project.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { droppedEnvKeys, envChange, envRevision, prepareEnv, type EnvMap } from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  duringReplacement,
  refuseTypeChange,
  stateRow,
  stateRows,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { compareTargets, Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

export interface EnvironmentProps {
  /**
   * The project the environment belongs to. Changing it replaces the
   * environment, unless it was adopted or is declared by `environmentId`.
   */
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
   * other props. Cannot change once deployed. An id that names no
   * environment fails before anything in the stack is applied.
   */
  environmentId?: string;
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
  /**
   * Whether the claim is complete. An environment found for adoption is only
   * a candidate until its first deploy succeeds, and destroy never deletes a
   * candidate.
   */
  claimed: boolean;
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
 * environment is never deleted. An environment removed outside the stack,
 * or whose `projectId` changes, is replaced with a new one on the next
 * deploy. One that was adopted or that the declaration names by id is never
 * replaced: the deploy fails with {@link EnvironmentReplacementRefused}
 * instead. A replacement never takes over an existing environment. The
 * logical id cannot be renamed with `renamedFrom`: the plan fails with
 * {@link EnvironmentRenameUnsupported} and nothing changes.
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

/**
 * An adoption by id never completed, and the declaration no longer names
 * the environment, so the candidate was left unclaimed.
 */
export class EnvironmentAdoptionWithdrawn extends Data.TaggedError(
  "Dokploy.EnvironmentAdoptionWithdrawn",
)<{
  readonly environmentId: string;
}> {
  override get message() {
    return `Adopting Dokploy environment ${this.environmentId} never completed, and the declaration no longer names it by environmentId, so it was not claimed. To finish the adoption, set environmentId to ${this.environmentId} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the environment alone, then declare it again.`;
  }
}

/**
 * Another resource in this stack and stage records the environment, even
 * one this deploy deletes, so it was not adopted. Nothing was changed.
 */
export class EnvironmentManagedElsewhere extends Data.TaggedError(
  "Dokploy.EnvironmentManagedElsewhere",
)<{
  readonly environmentId: string;
  /** The fqn of the resource that records it. */
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy environment ${this.environmentId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed. Keep it declared as ${this.fqn}: a logical id cannot move, and removing that declaration deletes an environment the stack created.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class EnvironmentTypeChanged extends Data.TaggedError("Dokploy.EnvironmentTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("environment", this.fqn, this.recordedType);
  }
}

/**
 * The declaration claims former logical ids with `renamedFrom`, and a
 * Dokploy environment cannot move to another logical id. Refused before the
 * engine moves any state, so nothing was changed.
 */
export class EnvironmentRenameUnsupported extends Data.TaggedError(
  "Dokploy.EnvironmentRenameUnsupported",
)<{
  readonly fqn: string;
  /** The former fqns `renamedFrom` claims. */
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("environment", this.fqn, this.formerFqns);
  }
}

/**
 * The environment was adopted or is declared by `environmentId`, so it
 * never takes part in a replacement, and the deploy would replace it:
 * `projectId` changed or is not known yet (`project`), or the environment
 * no longer exists (`gone`). Nothing was changed.
 */
export class EnvironmentReplacementRefused extends Data.TaggedError(
  "Dokploy.EnvironmentReplacementRefused",
)<{
  readonly environmentId: string;
  readonly reason: "project" | "gone";
}> {
  override get message() {
    const why = this.reason === "project" ? "would move to another project" : "no longer exists";
    return `Dokploy environment ${this.environmentId} ${why}. It was adopted or is declared by environmentId, so it is never replaced, and nothing was changed. Make the change by hand in Dokploy, then declare the environment by environmentId under a new logical id, or set the props back.`;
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

export { droppedEnvKeys } from "./internal/Env.ts";

/** Fail when adopting with `env` would drop live env keys. */
const checkAdoptedEnv = (live: EnvironmentApi.EnvironmentDetail, env: EnvMap | undefined) => {
  const keys = env === undefined ? [] : droppedEnvKeys(live.env, env);
  return keys.length === 0
    ? Effect.void
    : Effect.fail(
        new EnvironmentAdoptionWouldDropEnvKeys({ environmentId: live.environmentId, keys }),
      );
};

/** Why the environment may not be deleted, or `undefined` when it may: it must hold no services. */
export const environmentDeleteBlocker = (
  live: Pick<EnvironmentApi.EnvironmentTree, "environmentId" | EnvironmentApi.WorkloadList>,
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

/**
 * Whether the environment exists, with a reported absence confirmed by the
 * project's environment list, which answers an unknown project with an
 * empty list rather than a 404.
 */
const environmentExists = (target: TargetStamp, environmentId: string, projectId: string) =>
  confirmedExists(
    "environment",
    target,
    environmentId,
    Effect.map(findEnvironment(environmentId), (live) => live !== undefined),
    Effect.map(EnvironmentApi.byProjectId(projectId), (environments) =>
      environments.some((environment) => environment.environmentId === environmentId),
    ),
  );

const toAttributes = (
  live: EnvironmentApi.EnvironmentDetail,
  observed: {
    readonly target: TargetStamp;
    readonly adopted: boolean;
    readonly claimed: boolean;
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
  claimed: observed.claimed,
});

/**
 * The fqn of another resource in this stack and stage that records the
 * environment on this target, in any generation it still replaces, or
 * `undefined`. A row this deploy deletes counts: deleting it deletes the
 * environment.
 */
const managedElsewhere = Effect.fn(function* (
  fqn: string,
  environmentId: string,
  stamp: TargetStamp,
) {
  for (const other of yield* stateRows("Dokploy.Environment")) {
    let generation: ResourceState | undefined = other.fqn === fqn ? undefined : other;
    while (generation !== undefined) {
      const attr = generation.attr as EnvironmentAttributes | undefined;
      if (
        attr?.environmentId === environmentId &&
        compareTargets(stamp, attr.target) === undefined
      ) {
        return other.fqn;
      }
      generation =
        generation.status === "replacing" || generation.status === "replaced"
          ? generation.old
          : undefined;
    }
  }
  return undefined;
});

export const EnvironmentProvider = () =>
  Provider.succeed(Environment, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["environmentId", "projectId"],

    diff: Effect.fn(function* ({ fqn, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new EnvironmentRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.Environment", EnvironmentTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      // An environment adopted or named by id is not this stack's to replace.
      const pinned = output.adopted || environmentId !== undefined;
      const refuse = (reason: EnvironmentReplacementRefused["reason"]) =>
        new EnvironmentReplacementRefused({ environmentId: output.environmentId, reason });
      // A project id that is not known yet comes from a project being replaced.
      const projectId = (news as { readonly projectId?: unknown }).projectId;
      if (!isResolved(projectId) || projectId !== output.projectId) {
        // A candidate found by id in another project was never this stack's.
        if (output.claimed !== true && typeof projectId === "string") {
          return yield* new EnvironmentNotInProject({
            environmentId: output.environmentId,
            projectId,
          });
        }
        if (pinned) return yield* refuse("project");
        return { action: "replace" as const };
      }
      // A string is a resolved id; an unresolved one is checked in reconcile.
      if (typeof environmentId === "string" && environmentId !== output.environmentId) {
        return yield* new EnvironmentIdChanged({ from: output.environmentId, to: environmentId });
      }
      // The environment id is stable, so an environment that is gone is
      // replaced, not recreated by an update: everything that uses the old
      // id replans. Every diff in this deploy plan gets the same answer.
      if (!(yield* environmentExists(output.target, output.environmentId, output.projectId))) {
        if (pinned) return yield* refuse("gone");
        return { action: "replace" as const };
      }
      if (!isResolved(news)) return undefined;
      yield* checkEnvironmentName(news.name);
      // Compare with what the last reconcile observed: an adoption records
      // the live environment, and a `Redacted` value looks the same as any
      // other to a plain props comparison.
      const env = (yield* prepareEnv(news.env))?.revision;
      const changed =
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        (env !== undefined && env !== output.envRevision);
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new EnvironmentRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.Environment", EnvironmentTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findEnvironment(output.environmentId);
        if (live === undefined) return undefined;
        return toAttributes(live, { ...output, managesEnv: output.envRevision !== undefined });
      }
      if (olds === undefined) return undefined;
      const managesEnv = olds.env !== undefined;

      if (olds.environmentId !== undefined) {
        // A replacement never takes over an existing environment; its
        // reconcile then fails on the id instead.
        if (yield* duringReplacement(fqn, "Dokploy.Environment", previous)) return undefined;
        const owner = yield* managedElsewhere(fqn, olds.environmentId, stamp);
        if (owner !== undefined) {
          return yield* new EnvironmentManagedElsewhere({
            environmentId: olds.environmentId,
            fqn: owner,
          });
        }
        const live = yield* findEnvironment(olds.environmentId);
        // A fresh declaration cannot create an environment it names by id,
        // so a missing one fails the deploy plan before anything is applied.
        // An attempt the state records, as a destroy recovers it, is just
        // gone.
        if (live === undefined) {
          if ((yield* stateRow(fqn, "Dokploy.Environment")) !== undefined) return undefined;
          return yield* new EnvironmentApi.EnvironmentNotFound({
            environmentId: olds.environmentId,
          });
        }
        // Only a candidate. Reconcile refuses a default environment, another
        // project or organization, or dropped env keys before it writes
        // anything, and destroy never acts on a candidate. Refusing here
        // instead would make a destroy that reads the candidate again fail
        // every time.
        return Unowned(
          toAttributes(live, { target: stamp, adopted: true, claimed: false, managesEnv }),
        );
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
      return toAttributes(live, { target: stamp, adopted: false, claimed: true, managesEnv });
    }),

    lookup: Effect.fn(function* ({ environmentId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findEnvironment(environmentId);
      if (live === undefined) return undefined;
      if (live.project.organizationId !== stamp.organizationId) {
        return yield* new EnvironmentNotInOrganization({ environmentId });
      }
      return toAttributes(live, {
        target: stamp,
        adopted: false,
        claimed: false,
        managesEnv: false,
      });
    }),

    /**
     * Always empty: an environment has no place for an ownership marker, so
     * an account-wide scan cannot tell this provider's environments from
     * anyone else's. Account-wide scans cannot find environments.
     */
    list: () => Effect.succeed([]),

    // Environments go before the projects that hold them.
    nuke: { dependsOn: ["Dokploy.Project"] },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new EnvironmentRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, "Dokploy.Environment", EnvironmentTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      // The ids cannot change in place. Checked against the resolved props
      // before anything is written.
      if (output !== undefined) {
        if (news.environmentId !== undefined && news.environmentId !== output.environmentId) {
          return yield* new EnvironmentIdChanged({
            from: output.environmentId,
            to: news.environmentId,
          });
        }
        if (news.projectId !== output.projectId) {
          return yield* new EnvironmentNotInProject({
            environmentId: output.environmentId,
            projectId: news.projectId,
          });
        }
        // A candidate found by id is claimed only while the declaration
        // still names it. The engine does not pass the adoption policy to
        // reconcile, so naming the id is all that can be checked.
        if (output.claimed !== true && output.adopted && news.environmentId === undefined) {
          return yield* new EnvironmentAdoptionWithdrawn({ environmentId: output.environmentId });
        }
      }
      yield* checkEnvironmentName(news.name);
      const env = yield* prepareEnv(news.env);

      let live: EnvironmentApi.EnvironmentTree;
      if (output === undefined) {
        if (news.environmentId !== undefined) {
          return yield* new EnvironmentApi.EnvironmentNotFound({
            environmentId: news.environmentId,
          });
        }
        const name = news.name ?? (yield* createPhysicalName({ id, instanceId }));
        yield* target.assertWritable;
        const created = yield* EnvironmentApi.create({
          projectId: news.projectId,
          name,
          description: news.description,
        });
        live = yield* EnvironmentApi.tree(created.environmentId);
      } else {
        const found = yield* findEnvironment(output.environmentId);
        if (found === undefined) {
          return yield* new ObjectGone({
            object: "environment",
            id: output.environmentId,
            replaceable: !output.adopted && news.environmentId === undefined,
          });
        }
        live = found;
      }
      yield* checkEnvironmentManageable(live, news.projectId, stamp);

      // The first reconcile of an adoption changes nothing, after checking
      // that the managed env would not drop live keys; a retry does the
      // same, and so does any state without `claimed: true`. Later deploys
      // apply the props, because `diff` compares them with what this
      // reconcile records.
      if (output !== undefined && output.claimed !== true) {
        yield* checkAdoptedEnv(live, news.env);
        return toAttributes(live, {
          target: stamp,
          adopted: output.adopted,
          claimed: true,
          managesEnv: env !== undefined,
        });
      }

      const name = news.name ?? output?.name ?? live.name;
      const change = {
        ...(live.name === name ? {} : { name }),
        ...(news.description === undefined || news.description === live.description
          ? {}
          : { description: news.description }),
        ...envChange(env, live.env),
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
        envRevision: env?.revision,
        target: stamp,
        adopted: output?.adopted ?? false,
        claimed: true,
      } satisfies EnvironmentAttributes;
    }),

    delete: Effect.fn(function* ({ fqn, output, session }) {
      yield* refuseTypeChange(fqn, "Dokploy.Environment", EnvironmentTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      const kept = keptOnDestroy(output);
      if (kept === "unclaimed") {
        yield* session.note(`Left environment ${output.name} alone: its adoption never completed.`);
        return;
      }
      if (kept === "adopted") {
        yield* session.note(`Kept adopted environment ${output.name}.`);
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
