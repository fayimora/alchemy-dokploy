import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as State from "alchemy/State";
import { Effect, Redacted, Schema } from "effect";
import * as EnvironmentApi from "../../src/api/environment.ts";
import { mutation } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as TagApi from "../../src/api/tag.ts";
import { Environment, Project, Tag } from "../../src/index.ts";
import { envKeys, serializeEnv, type EnvMap } from "../../src/internal/Env.ts";
import {
  failure,
  failureTag,
  forgetAttributes,
  liveTest,
  stateKey,
  TEST_PREFIX,
} from "./helpers.ts";

const { test } = liveTest();

const findEnvironment = (environmentId: string) =>
  EnvironmentApi.one(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.undefined),
  );

const findProject = (projectId: string) =>
  ProjectApi.one(projectId).pipe(
    Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.undefined),
  );

/** The non-default environments of a project with this name. */
const namedEnvironments = (projectId: string, name: string) =>
  Effect.map(ProjectApi.one(projectId), (project) =>
    project.environments.filter((environment) => environment.name === name),
  );

/** A project made outside the stack, with a name inside the cleanup prefix. */
const scratchProject = (suffix: string) =>
  Effect.map(ProjectApi.create({ name: `${TEST_PREFIX}${suffix}` }), (created) => created.project);

/** Whether the live env string is exactly what the provider writes for `env`, compared in memory. */
const sameEnv = (live: Redacted.Redacted<string>, env: EnvMap) =>
  Effect.map(serializeEnv(env), (expected) => Redacted.value(live) === Redacted.value(expected));

test.provider("creates, plans a no-op, updates in place and deletes", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-lifecycle");
    const projectId = project.projectId;
    const env = { PLAIN: "it's # here", SECRET: Redacted.make("first-secret") };
    const first = { projectId, name: `${TEST_PREFIX}env-a`, description: "first", env };

    const created = yield* stack.deploy(Environment("Env", first));
    expect(created).toMatchObject({
      projectId,
      name: first.name,
      description: "first",
      adopted: false,
    });
    expect(created.envRevision).toEqual(expect.any(String));
    expect(JSON.stringify(created)).not.toContain("first-secret");
    const live = (yield* findEnvironment(created.environmentId))!;
    expect(live.isDefault).toBe(false);
    expect(live.description).toBe("first");
    expect(yield* sameEnv(live.env, env)).toBe(true);

    expect((yield* stack.plan(Environment("Env", first))).resources.Env?.action).toBe("noop");

    // A changed secret looks the same as the old one to a plain props
    // comparison; the env revision still picks it up.
    const secretOnly = { ...first, env: { ...env, SECRET: Redacted.make("second-secret") } };
    expect((yield* stack.plan(Environment("Env", secretOnly))).resources.Env?.action).toBe(
      "update",
    );

    const second = {
      projectId,
      name: `${TEST_PREFIX}env-b`,
      description: "second",
      env: { SECRET: Redacted.make("second-secret") },
    };
    expect((yield* stack.plan(Environment("Env", second))).resources.Env?.action).toBe("update");
    const updated = yield* stack.deploy(Environment("Env", second));
    expect(updated.environmentId).toBe(created.environmentId);
    expect(updated.name).toBe(second.name);
    expect(updated.envRevision).not.toBe(created.envRevision);
    const after = (yield* findEnvironment(created.environmentId))!;
    expect(after.name).toBe(second.name);
    expect(after.description).toBe("second");
    expect(envKeys(after.env)).toEqual(["SECRET"]);
    expect(yield* sameEnv(after.env, second.env)).toBe(true);

    expect((yield* stack.plan(Environment("Env", second))).resources.Env?.action).toBe("noop");

    // Leaving `env` out leaves the live env alone.
    yield* stack.deploy(Environment("Env", { projectId, name: second.name }));
    expect(yield* sameEnv((yield* findEnvironment(created.environmentId))!.env, second.env)).toBe(
      true,
    );

    yield* stack.destroy();
    expect(yield* findEnvironment(created.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("replaces the environment when its project changes", (stack) =>
  Effect.gen(function* () {
    const from = yield* scratchProject("environment-from");
    const to = yield* scratchProject("environment-to");
    const name = `${TEST_PREFIX}env-moved`;

    const created = yield* stack.deploy(Environment("Moved", { projectId: from.projectId, name }));
    const moved = Environment("Moved", { projectId: to.projectId, name });
    expect((yield* stack.plan(moved)).resources.Moved?.action).toBe("replace");
    const replaced = yield* stack.deploy(moved);
    expect(replaced.environmentId).not.toBe(created.environmentId);
    expect(replaced.projectId).toBe(to.projectId);
    expect(yield* findEnvironment(created.environmentId)).toBe(undefined);
    expect((yield* findEnvironment(replaced.environmentId))!.projectId).toBe(to.projectId);

    yield* stack.destroy();
    expect(yield* findEnvironment(replaced.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(from.projectId);
    yield* ProjectApi.remove(to.projectId);
  }),
);

test.provider("refuses the name production and the default environment", (stack) =>
  Effect.gen(function* () {
    const { project, environment } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}environment-production`,
    });
    const projectId = project.projectId;

    const named = yield* failure(
      stack.deploy(Environment("Prod", { projectId, name: "production" })),
    );
    expect(named).toMatchObject({ _tag: "Dokploy.DefaultEnvironmentRefused", reason: "name" });
    expect(String((named as Error).message)).toContain("defaultEnvironment");

    const adopted = yield* failure(
      stack.deploy(
        Environment("Prod", { projectId, environmentId: environment.environmentId }).pipe(
          adopt(true),
        ),
      ),
    );
    expect(adopted).toMatchObject({
      _tag: "Dokploy.DefaultEnvironmentRefused",
      reason: "default",
      environmentId: environment.environmentId,
    });
    expect((yield* ProjectApi.one(projectId)).environments).toHaveLength(1);

    yield* stack.destroy();
    yield* ProjectApi.remove(projectId);
  }),
);

// The generated name starts with the stack name, which the harness takes from
// the test name, so this title keeps it inside the cleanup prefix.
test.provider("alchemy-test generated environment survives a crash before its state", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-crashed");
    const projectId = project.projectId;
    const props = { projectId, env: { LEVEL: "one" } };
    const created = yield* stack.deploy(Environment("Crashed", props));
    expect(created.name.startsWith(TEST_PREFIX)).toBe(true);

    // The closest the harness gets to a crash between `environment.create`
    // and the state write: the row goes back to creating, with no attributes.
    yield* forgetAttributes(stack, "Crashed");

    const recovered = yield* stack.deploy(
      Environment("Crashed", { projectId, env: { LEVEL: "two" } }),
    );
    expect(recovered.environmentId).toBe(created.environmentId);
    expect(recovered.adopted).toBe(false);
    expect(yield* namedEnvironments(projectId, created.name)).toHaveLength(1);
    const live = (yield* findEnvironment(created.environmentId))!;
    expect(yield* sameEnv(live.env, { LEVEL: "two" })).toBe(true);

    yield* stack.destroy();
    expect(yield* findEnvironment(created.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("creates a second environment rather than claim one by a chosen name", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-chosen-name");
    const projectId = project.projectId;
    const name = `${TEST_PREFIX}env-chosen`;
    const created = yield* stack.deploy(Environment("Chosen", { projectId, name }));
    yield* forgetAttributes(stack, "Chosen");

    // Dokploy allows several environments with one name in a project, so the
    // name proves nothing: the existing one is left alone and a new one made.
    const fresh = yield* stack.deploy(Environment("Chosen", { projectId, name }));
    expect(fresh.environmentId).not.toBe(created.environmentId);
    expect(yield* namedEnvironments(projectId, name)).toHaveLength(2);

    yield* stack.destroy();
    expect(yield* findEnvironment(fresh.environmentId)).toBe(undefined);
    expect((yield* findEnvironment(created.environmentId))!.name).toBe(name);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("adopts an environment by id only when asked and keeps it on destroy", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-adopted");
    const projectId = project.projectId;
    const made = yield* EnvironmentApi.create({
      projectId,
      name: `${TEST_PREFIX}env-adopted`,
      description: "made by hand",
    });
    const environmentId = made.environmentId;
    yield* EnvironmentApi.update({ environmentId, env: Redacted.make("KEEP=one\nEXTRA=two") });

    expect(
      yield* failureTag(stack.deploy(Environment("Adopted", { projectId, environmentId }))),
    ).toBe("OwnedBySomeoneElse");

    const dropping = yield* failure(
      stack.deploy(
        Environment("Adopted", { projectId, environmentId, env: { KEEP: "one" } }).pipe(
          adopt(true),
        ),
      ),
    );
    expect(dropping).toMatchObject({
      _tag: "Dokploy.EnvironmentAdoptionWouldDropEnvKeys",
      environmentId,
      keys: ["EXTRA"],
    });
    expect(String((dropping as Error).message)).not.toContain("two");

    // A refused adoption leaves nothing a destroy could act on.
    yield* stack.destroy();
    const untouched = (yield* findEnvironment(environmentId))!;
    expect(untouched.description).toBe("made by hand");
    expect(Redacted.value(untouched.env) === "KEEP=one\nEXTRA=two").toBe(true);

    const props = {
      projectId,
      environmentId,
      name: `${TEST_PREFIX}env-adopted-renamed`,
      description: "managed now",
      env: { KEEP: "uno", EXTRA: "dos" },
    };
    const adopted = yield* stack.deploy(Environment("Adopted", props).pipe(adopt(true)));
    expect(adopted).toMatchObject({ environmentId, projectId, adopted: true });
    const claimed = (yield* findEnvironment(environmentId))!;
    expect(claimed.name).toBe(made.name);
    expect(claimed.description).toBe("made by hand");
    expect(Redacted.value(claimed.env) === "KEEP=one\nEXTRA=two").toBe(true);

    // The next deploy applies the props.
    expect((yield* stack.plan(Environment("Adopted", props))).resources.Adopted?.action).toBe(
      "update",
    );
    yield* stack.deploy(Environment("Adopted", props));
    const converged = (yield* findEnvironment(environmentId))!;
    expect(converged.name).toBe(props.name);
    expect(converged.description).toBe("managed now");
    expect(yield* sameEnv(converged.env, props.env)).toBe(true);

    yield* stack.destroy();
    expect((yield* findEnvironment(environmentId))!.environmentId).toBe(environmentId);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("destroy leaves an adopted project and environment, with their env", (stack) =>
  Effect.gen(function* () {
    const { project } = yield* ProjectApi.create({
      name: `${TEST_PREFIX}project-kept`,
      env: Redacted.make("SHARED=one"),
    });
    const projectId = project.projectId;
    const made = yield* EnvironmentApi.create({ projectId, name: `${TEST_PREFIX}env-kept` });
    const environmentId = made.environmentId;
    yield* EnvironmentApi.update({ environmentId, env: Redacted.make("LOCAL=one") });

    const projectEnv = { SHARED: "two" };
    const environmentEnv = { LOCAL: "two" };
    const program = Effect.gen(function* () {
      yield* Project("Kept", { projectId, env: projectEnv });
      yield* Environment("KeptEnv", { projectId, environmentId, env: environmentEnv });
    });
    // The first deploy claims both; the second applies the env.
    yield* stack.deploy(program.pipe(adopt(true)));
    yield* stack.deploy(program);

    yield* stack.destroy();
    const keptProject = (yield* findProject(projectId))!;
    expect(keptProject.projectTags).toEqual([]);
    expect(yield* sameEnv(keptProject.env, projectEnv)).toBe(true);
    const keptEnvironment = (yield* findEnvironment(environmentId))!;
    expect(yield* sameEnv(keptEnvironment.env, environmentEnv)).toBe(true);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("never replaces an adopted environment, and a rollback keeps it", (stack) =>
  Effect.gen(function* () {
    const from = yield* scratchProject("environment-pinned-from");
    const to = yield* scratchProject("environment-pinned-to");
    const made = yield* EnvironmentApi.create({
      projectId: from.projectId,
      name: `${TEST_PREFIX}env-pinned`,
    });
    const environmentId = made.environmentId;
    yield* EnvironmentApi.update({ environmentId, env: Redacted.make("KEEP=one") });
    const env = { KEEP: "one" };
    const declared = (projectId: string) =>
      Environment("Pinned", { projectId, environmentId, env });
    yield* stack.deploy(declared(from.projectId).pipe(adopt(true)));

    // A new project would replace the environment, which is not this
    // stack's to replace: the plan fails, and nothing changes.
    expect(yield* failure(stack.plan(declared(to.projectId)))).toMatchObject({
      _tag: "Dokploy.EnvironmentReplacementRefused",
      environmentId,
      reason: "project",
    });
    expect(yield* failureTag(stack.deploy(declared(to.projectId)))).toBe(
      "Dokploy.EnvironmentReplacementRefused",
    );
    expect((yield* ProjectApi.one(to.projectId)).environments).toHaveLength(1);
    const kept = (yield* findEnvironment(environmentId))!;
    expect(kept.projectId).toBe(from.projectId);
    expect(Redacted.value(kept.env) === "KEEP=one").toBe(true);

    // Rolling back is an ordinary deploy, which applies the props as the
    // second deploy of an adoption does, and destroy leaves the environment.
    expect((yield* stack.plan(declared(from.projectId))).resources.Pinned?.action).toBe("update");
    yield* stack.deploy(declared(from.projectId));
    yield* stack.destroy();
    const after = (yield* findEnvironment(environmentId))!;
    expect(after.projectId).toBe(from.projectId);
    expect(yield* sameEnv(after.env, env)).toBe(true);
    yield* ProjectApi.remove(from.projectId);
    yield* ProjectApi.remove(to.projectId);
  }),
);

test.provider("refuses to adopt by id an environment the stack already manages", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-managed");
    const projectId = project.projectId;
    const env = { KEEP: "one" };
    const created = yield* stack.deploy(
      Environment("Staging", { projectId, name: `${TEST_PREFIX}env-managed`, env }),
    );
    const environmentId = created.environmentId;

    // The old declaration is gone, so this deploy would delete the
    // environment right after the new one claims it.
    const moved = Environment("Adopted", { projectId, environmentId }).pipe(adopt(true));
    const refused = yield* failure(stack.deploy(moved));
    expect(refused).toMatchObject({
      _tag: "Dokploy.EnvironmentManagedElsewhere",
      environmentId,
      fqn: "Staging",
    });
    const kept = (yield* findEnvironment(environmentId))!;
    expect(yield* sameEnv(kept.env, env)).toBe(true);

    yield* stack.destroy();
    expect(yield* findEnvironment(environmentId)).toBe(undefined);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("does not claim a refused candidate once the declaration drops its id", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-withdrawn");
    const projectId = project.projectId;
    const made = yield* EnvironmentApi.create({
      projectId,
      name: `${TEST_PREFIX}env-withdrawn`,
      description: "made by hand",
    });
    const environmentId = made.environmentId;
    yield* EnvironmentApi.update({ environmentId, env: Redacted.make("KEEP=one\nEXTRA=two") });
    const refused = Environment("Withdrawn", { projectId, environmentId, env: { KEEP: "one" } });
    expect(yield* failureTag(stack.deploy(refused.pipe(adopt(true))))).toBe(
      "Dokploy.EnvironmentAdoptionWouldDropEnvKeys",
    );

    // The same logical id, now an ordinary new environment: no id, no
    // adoption, and no env that would drop keys.
    const ordinary = Environment("Withdrawn", { projectId, description: "mine now" });
    const withdrawn = yield* failure(stack.deploy(ordinary));
    expect(withdrawn).toMatchObject({
      _tag: "Dokploy.EnvironmentAdoptionWithdrawn",
      environmentId,
    });
    const untouched = (yield* findEnvironment(environmentId))!;
    expect(untouched.description).toBe("made by hand");
    expect(Redacted.value(untouched.env) === "KEEP=one\nEXTRA=two").toBe(true);

    // Removing the resource leaves the candidate alone.
    yield* stack.destroy();
    expect((yield* findEnvironment(environmentId))!.description).toBe("made by hand");
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("fails before applying anything when the environment id does not exist", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-missing");
    const projectId = project.projectId;
    const missing = `${TEST_PREFIX}no-such-environment`;
    const tagName = `${TEST_PREFIX}tag-beside-missing-env`;
    const program = Effect.gen(function* () {
      yield* Tag("Beside", { name: tagName });
      return yield* Environment("Missing", { projectId, environmentId: missing });
    });
    expect(yield* failure(stack.plan(program))).toMatchObject({
      _tag: "Dokploy.EnvironmentNotFound",
      environmentId: missing,
    });
    expect(yield* failureTag(stack.deploy(program))).toBe("Dokploy.EnvironmentNotFound");
    expect((yield* TagApi.all()).filter((tag) => tag.name === tagName)).toEqual([]);

    // With a prop known only once the tag exists, the id is checked during
    // the deploy instead, and the attempt it leaves in state is destroyed
    // as one that found nothing.
    const deferred = Effect.gen(function* () {
      const tag = yield* Tag("Beside", { name: tagName });
      return yield* Environment("Missing", {
        projectId,
        environmentId: missing,
        description: tag.name,
      });
    });
    expect(yield* failureTag(stack.deploy(deferred))).toBe("Dokploy.EnvironmentNotFound");
    expect(yield* failureTag(stack.destroy())).toBe("success");
    expect((yield* ProjectApi.one(projectId)).environments).toHaveLength(1);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("refuses to adopt an environment from another project", (stack) =>
  Effect.gen(function* () {
    const declared = yield* scratchProject("environment-declared");
    const other = yield* scratchProject("environment-other");
    const foreign = yield* EnvironmentApi.create({
      projectId: other.projectId,
      name: `${TEST_PREFIX}env-foreign`,
    });

    const refused = yield* failure(
      stack.deploy(
        Environment("Foreign", {
          projectId: declared.projectId,
          environmentId: foreign.environmentId,
        }).pipe(adopt(true)),
      ),
    );
    expect(refused).toMatchObject({
      _tag: "Dokploy.EnvironmentNotInProject",
      environmentId: foreign.environmentId,
      projectId: declared.projectId,
    });

    yield* stack.destroy();
    expect((yield* findEnvironment(foreign.environmentId))!.projectId).toBe(other.projectId);
    yield* ProjectApi.remove(declared.projectId);
    yield* ProjectApi.remove(other.projectId);
  }),
);

test.provider("refuses to delete an environment that holds a service", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-busy");
    const created = yield* stack.deploy(
      Environment("Busy", { projectId: project.projectId, name: `${TEST_PREFIX}env-busy` }),
    );
    // A made-up application record; nothing is deployed for it.
    const application = yield* Dokploy.application
      .createApplication({
        name: `${TEST_PREFIX}app`,
        appName: `${TEST_PREFIX}app`,
        environmentId: created.environmentId,
      })
      .pipe(mutation("application.create", Schema.Struct({ applicationId: Schema.String })));

    const refused = yield* failure(stack.destroy());
    expect(refused).toMatchObject({
      _tag: "Dokploy.EnvironmentNotEmpty",
      environmentId: created.environmentId,
      workloads: 1,
    });
    expect((yield* findEnvironment(created.environmentId))!.environmentId).toBe(
      created.environmentId,
    );

    yield* Dokploy.application
      .deleteApplication({ applicationId: application.applicationId })
      .pipe(mutation("application.delete", Schema.Unknown));
    yield* stack.destroy();
    expect(yield* findEnvironment(created.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(project.projectId);
  }),
);

test.provider("refuses to change an environment whose state names another target", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-target");
    const projectId = project.projectId;
    const name = `${TEST_PREFIX}env-target`;
    const created = yield* stack.deploy(
      Environment("Bound", { projectId, name, description: "first" }),
    );

    const state = yield* yield* State.State;
    const key = stateKey(stack, "Bound");
    const row = yield* state.get(key);
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    const forged = { ...row.attr, target: { ...created.target, organizationId: "another-org" } };
    yield* state.set({ ...key, value: { ...row, attr: forged } });

    expect(
      yield* failureTag(
        stack.deploy(Environment("Bound", { projectId, name, description: "second" })),
      ),
    ).toBe("Dokploy.TargetMismatch");
    // A new project means a replacement, which must not create anything
    // before the old environment's target is checked.
    const other = yield* scratchProject("environment-target-other");
    expect(
      yield* failureTag(stack.deploy(Environment("Bound", { projectId: other.projectId, name }))),
    ).toBe("Dokploy.TargetMismatch");
    expect(yield* namedEnvironments(other.projectId, name)).toEqual([]);
    expect(yield* failureTag(stack.destroy())).toBe("Dokploy.TargetMismatch");
    expect((yield* findEnvironment(created.environmentId))!.description).toBe("first");

    yield* state.set({ ...key, value: row });
    yield* stack.destroy();
    expect(yield* findEnvironment(created.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(projectId);
    yield* ProjectApi.remove(other.projectId);
  }),
);

test.provider("checks the environment id before applying resolved props", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-pinned");
    const projectId = project.projectId;
    const first = yield* EnvironmentApi.create({ projectId, name: `${TEST_PREFIX}env-pin-a` });
    const second = yield* EnvironmentApi.create({ projectId, name: `${TEST_PREFIX}env-pin-b` });
    yield* stack.deploy(
      Environment("Pinned", { projectId, environmentId: first.environmentId }).pipe(adopt(true)),
    );

    // The description is not known until the tag exists, so the plan cannot
    // compare every prop; the id change is still refused before any write.
    const changed = Effect.gen(function* () {
      const tag = yield* Tag("Upstream", { name: `${TEST_PREFIX}tag-env-upstream` });
      return yield* Environment("Pinned", {
        projectId,
        environmentId: second.environmentId,
        description: tag.name,
      });
    });
    expect(yield* failureTag(stack.deploy(changed))).toBe("Dokploy.EnvironmentIdChanged");
    expect((yield* findEnvironment(first.environmentId))!.description).toBe(first.description);
    expect((yield* findEnvironment(second.environmentId))!.description).toBe(second.description);

    yield* stack.destroy();
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("replaces an environment removed outside the stack", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-removed");
    const projectId = project.projectId;
    const name = `${TEST_PREFIX}env-removed`;
    const created = yield* stack.deploy(
      Environment("Removed", { projectId, name, description: "first" }),
    );
    yield* EnvironmentApi.remove(created.environmentId);

    // The environment id is stable, so an update never makes a new one.
    const program = Environment("Removed", { projectId, name, description: "second" });
    expect((yield* stack.plan(program)).resources.Removed?.action).toBe("replace");
    const replaced = yield* stack.deploy(program);
    expect(replaced.environmentId).not.toBe(created.environmentId);
    expect((yield* findEnvironment(replaced.environmentId))!.description).toBe("second");

    yield* stack.destroy();
    expect(yield* findEnvironment(replaced.environmentId)).toBe(undefined);
    yield* ProjectApi.remove(projectId);
  }),
);

test.provider("looks an environment up by id without managing it", (stack) =>
  Effect.gen(function* () {
    const project = yield* scratchProject("environment-lookup");
    const made = yield* EnvironmentApi.create({
      projectId: project.projectId,
      name: `${TEST_PREFIX}env-lookup`,
      description: "looked up",
    });

    const found = yield* stack.deploy(
      Effect.succeed({
        name: Environment.lookup({ environmentId: made.environmentId }).name,
        projectId: Environment.lookup({ environmentId: made.environmentId }).projectId,
      }),
    );
    expect(found).toEqual({ name: made.name, projectId: project.projectId });

    yield* stack.destroy();
    expect((yield* findEnvironment(made.environmentId))!.description).toBe("looked up");
    yield* ProjectApi.remove(project.projectId);
  }),
);

test.provider("destroys a project after its environments", (stack) =>
  Effect.gen(function* () {
    const program = Effect.gen(function* () {
      const project = yield* Project("App", { name: `${TEST_PREFIX}environment-stack` });
      const staging = yield* Environment("Staging", {
        projectId: project.projectId,
        name: `${TEST_PREFIX}staging`,
        env: { REF: "${{project.NAME}}" },
      });
      const preview = yield* Environment("Preview", {
        projectId: project.projectId,
        name: `${TEST_PREFIX}preview`,
      });
      return {
        projectId: project.projectId,
        stagingId: staging.environmentId,
        previewId: preview.environmentId,
      };
    });

    const deployed = yield* stack.deploy(program);
    const live = (yield* findProject(deployed.projectId))!;
    expect(live.environments.map((environment) => environment.environmentId).toSorted()).toEqual(
      [
        ...live.environments
          .filter((environment) => environment.isDefault)
          .map((e) => e.environmentId),
        deployed.stagingId,
        deployed.previewId,
      ].toSorted(),
    );
    expect((yield* stack.plan(program)).resources.Staging?.action).toBe("noop");

    yield* stack.destroy();
    expect(yield* findProject(deployed.projectId)).toBe(undefined);
    expect(yield* findEnvironment(deployed.stagingId)).toBe(undefined);
    expect(yield* findEnvironment(deployed.previewId)).toBe(undefined);
  }),
);
