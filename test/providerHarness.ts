import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Artifacts,
  ArtifactStore,
  createArtifactStore,
  makeScopedArtifacts,
} from "alchemy/Artifacts";
import type * as Drift from "alchemy/Drift";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, Clock, ConfigProvider, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { AiProvider, AiProviderProvider } from "../src/AiProvider.ts";
import { ApiKey, ApiKeyProvider } from "../src/ApiKey.ts";
import { Application, ApplicationProvider } from "../src/Application.ts";
import { BitbucketConnection, BitbucketConnectionProvider } from "../src/BitbucketConnection.ts";
import { Certificate, CertificateProvider } from "../src/Certificate.ts";
import { Compose, ComposeProvider } from "../src/Compose.ts";
import { DnsProvider, DnsProviderProvider } from "../src/DnsProvider.ts";
import { Environment, EnvironmentProvider } from "../src/Environment.ts";
import { GiteaConnection, GiteaConnectionProvider } from "../src/GiteaConnection.ts";
import { GitLabConnection, GitLabConnectionProvider } from "../src/GitLabConnection.ts";
import {
  InstanceMaintenancePolicy,
  InstanceMaintenancePolicyProvider,
} from "../src/InstanceMaintenancePolicy.ts";
import { Target, type TargetStamp } from "../src/internal/Target.ts";
import { Member, MemberProvider } from "../src/Member.ts";
import { Notification, NotificationProvider } from "../src/Notification.ts";
import { Organization, OrganizationProvider } from "../src/Organization.ts";
import {
  OrganizationInvitation,
  OrganizationInvitationProvider,
} from "../src/OrganizationInvitation.ts";
import { Postgres, PostgresProvider } from "../src/Postgres.ts";
import { Project, ProjectProvider } from "../src/Project.ts";
import { ProjectTag, ProjectTagProvider } from "../src/ProjectTag.ts";
import { Providers } from "../src/Providers.ts";
import { ServiceResource } from "../src/Service.ts";
import { ServiceProvider } from "../src/ServiceProvider.ts";
import { SshKey, SshKeyProvider } from "../src/SshKey.ts";
import { Tag, TagProvider } from "../src/Tag.ts";
import { TelemetryProvider, TelemetryProviderProvider } from "../src/TelemetryProvider.ts";
import { VaultProvider, VaultProviderProvider } from "../src/VaultProvider.ts";
import { fakeDokploy, fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";

// The resource providers wired as `providers()` wires them, against a fake
// Dokploy, with the engine services their hooks read.

export const stamp: TargetStamp = {
  origin: "https://dokploy.test",
  organizationId: "org-1",
  instanceId: "instance-1",
};

/** A fake Dokploy that resolves to {@link stamp}, plus `routes`. */
export const instance = (routes: Record<string, Reply | ((url: URL) => Reply)>) =>
  fakeDokploy({
    "user.get": { status: 200, body: { organizationId: "org-1", role: "owner" } },
    "settings.isCloud": fixtureReply("settings.isCloud"),
    "settings.getWebServerSettings": { status: 200, body: { id: "instance-1" } },
    "settings.getDokployVersion": { status: 200, body: "v0.32.1" },
    ...routes,
  });

/** The Dokploy providers, wired as `providers()` wires them, against a fake instance. */
export const providersLayer = () =>
  Layer.effect(
    Providers,
    Provider.collection([
      Tag,
      Project,
      ProjectTag,
      Environment,
      Application,
      ServiceResource,
      Postgres,
      Compose,
      SshKey,
      Certificate,
      Notification,
      GiteaConnection,
      GitLabConnection,
      BitbucketConnection,
      Organization,
      ApiKey,
      Member,
      OrganizationInvitation,
      AiProvider,
      DnsProvider,
      VaultProvider,
      TelemetryProvider,
      InstanceMaintenancePolicy,
    ]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        TagProvider(),
        ProjectProvider(),
        ProjectTagProvider(),
        EnvironmentProvider(),
        ApplicationProvider(),
        ServiceProvider(),
        PostgresProvider(),
        ComposeProvider(),
        SshKeyProvider(),
        CertificateProvider(),
        NotificationProvider(),
        GiteaConnectionProvider(),
        GitLabConnectionProvider(),
        BitbucketConnectionProvider(),
        OrganizationProvider(),
        ApiKeyProvider(),
        MemberProvider(),
        OrganizationInvitationProvider(),
        AiProviderProvider(),
        DnsProviderProvider(),
        VaultProviderProvider(),
        TelemetryProviderProvider(),
        InstanceMaintenancePolicyProvider(),
      ),
    ),
    Layer.provideMerge(Target.layer),
    // The Service provider bundles its program from local files.
    Layer.provide(NodeServices.layer),
  );

/** Run as the engine runs one deploy plan and its apply: with a fresh artifact store. */
export const inPlan = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const store = createArtifactStore();
  return effect.pipe(
    Effect.provideService(Artifacts, makeScopedArtifacts(store, "Res")),
    Effect.provideService(ArtifactStore, store),
  );
};

/** A test clock of its own: `timed` runs an effect under it, and `now` is its time. */
export const makeTimed = () => {
  /** The test clock's time when the last `timed` effect ended, so time only moves forward. */
  let clockAt = 0;

  /** Run `effect` under a test clock that moves one second per turn of the event loop. */
  const timed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(clockAt);
      const fiber = yield* Effect.forkChild(Effect.exit(effect));
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 second");
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
      }
      clockAt = yield* Clock.currentTimeMillis;
      return yield* Effect.flatten(Fiber.join(fiber));
    }).pipe(Effect.provide(TestClock.layer()));

  return { timed, now: () => clockAt };
};

/** Drift detection or repair of a stack, as `run` is, with a fresh `layer` of the providers. */
export const driftWith =
  <ROut, E, RIn>(layer: () => Layer.Layer<ROut, E, RIn>, run: typeof Drift.detect) =>
  (stack: ScratchStack) =>
    run({ name: stack.name, stage: stack.stage }).pipe(
      // Only the run reads the state, not the layer, so the two stay apart.
      // oxlint-disable-next-line effecttsgo/multiple-effect-provide
      Effect.provide(stack.state),
      Effect.provide(layer()),
      Effect.provideService(Stack, { name: stack.name, resources: {} } as never),
      Effect.provideService(Stage, stack.stage),
      inPlan,
    );

/** The state row of `fqn` in `stack`. */
export const recordedAt = <Row>(stack: ScratchStack, fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn })) as unknown as
      | Row
      | undefined;
  });

/** The error the first failed delete of `destroy` failed with, out of the engine's `DestroyError`. */
export const firstDestroyFailure = <A, E, R>(destroy: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.flip(destroy), (error: any) => Cause.squash(error.failures[0].cause) as any);

/** The error the first failed delete of `stack` failed with. */
// ScratchStack.destroy exposes `any` errors in @alchemy.run/test.
// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context
export const destroyFailure = (stack: ScratchStack) => firstDestroyFailure(stack.destroy());

/** State rows of the test stack and stage, by fqn. */
export type Rows = Record<string, unknown>;

/** The declarations in the test stack, by fqn. */
export type Declarations = Record<string, Partial<ResourceLike>>;

export const provide =
  (
    fake: Pick<ReturnType<typeof instance>, "layer">,
    rows: Rows = {},
    resources: Declarations = {},
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(providersLayer().pipe(Layer.provideMerge(fake.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      // The hooks read only the stack's name, declarations and bindings.
      Effect.provideService(Stack, {
        name: "test-stack",
        stage: "test",
        resources,
        bindings: {},
      } as never),
      Effect.provideService(Stage, "test"),
    );

export const providerOf = <R extends ResourceLike>(type: string) =>
  Effect.map(Providers, (collection) => collection.get<R>(type) as ProviderService<R>);

export const diffArgs = <Attributes>(output: Attributes, props: object) => ({
  id: "Res",
  fqn: "Res",
  instanceId: "instance",
  olds: props as never,
  news: props as never,
  output: output as never,
  oldBindings: [],
  newBindings: [],
});

export const notFound = (procedure: string, message: string) => refusal(procedure, 404, message);

/** A plan session that keeps the notes a hook writes. */
export const noteTaker = () => {
  const notes: Array<string> = [];
  const session = {
    note: (note: string) => Effect.sync(() => void notes.push(note)),
  } as never;
  return { notes, session };
};
