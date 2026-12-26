import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Unowned } from "alchemy/AdoptPolicy";
import { AuthProvidersLive } from "alchemy/Auth/AuthProvider";
import type { ProviderService } from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Effect, Layer, Redacted } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type { AiProviderAttributes } from "../src/AiProvider.ts";
import { WORKLOAD_LISTS } from "../src/api/environment.ts";
import type { ApiKeyAttributes } from "../src/ApiKey.ts";
import type { ApplicationAttributes } from "../src/Application.ts";
import type { BitbucketConnectionAttributes } from "../src/BitbucketConnection.ts";
import type { CertificateAttributes } from "../src/Certificate.ts";
import type { DnsProviderAttributes } from "../src/DnsProvider.ts";
import type { EnvironmentAttributes } from "../src/Environment.ts";
import type { GiteaConnectionAttributes } from "../src/GiteaConnection.ts";
import type { GitLabConnectionAttributes } from "../src/GitLabConnection.ts";
import * as Dokploy from "../src/index.ts";
import type { InstanceMaintenancePolicyAttributes } from "../src/InstanceMaintenancePolicy.ts";
import { encodeMarker } from "../src/internal/ProjectMarker.ts";
import type { MemberAttributes } from "../src/Member.ts";
import type { NotificationAttributes } from "../src/Notification.ts";
import type { OrganizationAttributes } from "../src/Organization.ts";
import type { OrganizationInvitationAttributes } from "../src/OrganizationInvitation.ts";
import type { Project, ProjectAttributes } from "../src/Project.ts";
import type { ProjectTag } from "../src/ProjectTag.ts";
import { providers, Providers } from "../src/Providers.ts";
import type { SshKeyAttributes } from "../src/SshKey.ts";
import type { Tag, TagAttributes } from "../src/Tag.ts";
import type { TelemetryProviderAttributes } from "../src/TelemetryProvider.ts";
import type { VaultProviderAttributes } from "../src/VaultProvider.ts";
import { DEFAULT_SWARM, DOCKER_APP_COLUMNS, fixtureReply, type Reply } from "./fakeDokploy.ts";
import {
  diffArgs,
  inPlan,
  instance,
  notFound,
  provide,
  providerOf,
  stamp,
} from "./providerHarness.ts";

const tagOutput: TagAttributes = {
  tagId: "t1",
  name: "team",
  color: null,
  target: stamp,
  adopted: false,
  claimed: true,
};

const projectOutput: ProjectAttributes = {
  projectId: "p1",
  name: "app",
  description: null,
  defaultEnvironmentId: "e0",
  defaultEnvironmentDescription: null,
  markerTagId: "m1",
  target: stamp,
  adopted: false,
  claimed: true,
};

const environmentOutput: EnvironmentAttributes = {
  environmentId: "e1",
  projectId: "p1",
  name: "staging",
  description: null,
  target: stamp,
  adopted: false,
  claimed: true,
};

const applicationOutput: ApplicationAttributes = {
  applicationId: "a1",
  appName: "res-instance-abc123",
  name: "web",
  description: null,
  environmentId: "e1",
  projectId: "p1",
  image: "traefik/whoami:v1.10",
  source: { type: "docker" },
  envFile: false,
  command: null,
  args: null,
  replicas: 1,
  resources: { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null },
  swarm: DEFAULT_SWARM,
  labels: {},
  ports: [],
  target: stamp,
  adopted: false,
  claimed: true,
};

/** Application props that name `a1` in `e1`. */
const applicationProps = {
  environmentId: "e1",
  applicationId: "a1",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
};

const sshKeyOutput: SshKeyAttributes = {
  sshKeyId: "k1",
  name: "deploy",
  publicKey: "ssh-ed25519 AAAA",
  target: stamp,
};

const certificateOutput: CertificateAttributes = {
  certificateId: "c1",
  certificatePath: "c1",
  names: ["app.example.com"],
  notAfter: "2030-01-01T00:00:00.000Z",
  fingerprint: "f1",
  chainSha256: "s1",
  revision: "r1",
  target: stamp,
};

const notificationOutput: NotificationAttributes = {
  notificationId: "n1",
  type: "ntfy",
  channelId: "ntfy-1",
  events: {
    appDeploy: true,
    appBuildError: false,
    databaseBackup: false,
    volumeBackup: false,
    dokployRestart: false,
    dokployBackup: false,
    dockerCleanup: false,
  },
  settings: {},
  target: stamp,
};

const giteaOutput: GiteaConnectionAttributes = {
  gitProviderId: "gp1",
  giteaId: "gt1",
  url: "https://git.example.com",
  internalUrl: null,
  target: stamp,
};

const gitLabOutput: GitLabConnectionAttributes = {
  gitProviderId: "gp2",
  gitlabId: "gl1",
  url: "https://gitlab.example.com",
  internalUrl: null,
  applicationId: "app",
  redirectUri: "https://dokploy.example.com/api/providers/gitlab/callback",
  groupName: null,
  configured: false,
  target: stamp,
};

const bitbucketOutput: BitbucketConnectionAttributes = {
  gitProviderId: "gp3",
  bitbucketId: "bb1",
  username: "deploy",
  email: null,
  workspace: null,
  target: stamp,
};

const organizationOutput: OrganizationAttributes = {
  organizationId: "org-2",
  slug: "slug-org-2",
  name: "alchemy-test-staging",
  logo: "",
  defaultRole: null,
  ownerId: "user-1",
  target: stamp,
  createdBy: "answered",
};

const maintenanceOutput: InstanceMaintenancePolicyAttributes = {
  settingsId: "instance-1",
  target: stamp,
  claimed: true,
};

const apiKeyOutput: ApiKeyAttributes = {
  apiKeyId: "key-1",
  name: "alchemy-k-0123456789abcdef012345",
  organizationId: "org-1",
  userId: "user-1",
  prefix: null,
  start: null,
  expiresAt: null,
  key: Redacted.make("not-a-key"),
  target: stamp,
};

const memberOutput: MemberAttributes = {
  userId: "user-x",
  memberId: "member-x",
  email: "alchemy-test-user-x@example.com",
  role: "member",
  permissions: {
    accessedProjects: [],
    accessedEnvironments: [],
    accessedServices: [],
    accessedGitProviders: [],
    accessedServers: [],
    canCreateProjects: false,
    canCreateServices: false,
    canDeleteProjects: false,
    canDeleteServices: false,
    canAccessToDocker: false,
    canAccessToTraefikFiles: false,
    canAccessToAPI: false,
    canAccessToSSHKeys: false,
    canAccessToGitProviders: false,
    canDeleteEnvironments: false,
    canCreateEnvironments: false,
  },
  origin: "created",
  target: stamp,
};

const invitationOutput: OrganizationInvitationAttributes = {
  invitationId: Redacted.make("invitation-1"),
  digest: "digest-1",
  email: "alchemy-test-user-x@example.com",
  role: "member",
  status: "pending",
  expiresAt: "2099-12-04T00:00:00.000Z",
  reissue: 0,
  deliveryRevision: 0,
  link: Redacted.make("https://dokploy.test/invitation?token=x"),
  target: stamp,
};

const aiProviderOutput: AiProviderAttributes = {
  aiId: "ai-1",
  apiUrl: "http://127.0.0.1:1/v1",
  model: "alchemy-test-model",
  enabled: true,
  target: stamp,
  markerValue: "alchemy-test-marker",
};

const dnsProviderOutput: DnsProviderAttributes = {
  dnsProviderId: "dns-1",
  providerType: "cloudflare",
  settings: {},
  target: stamp,
  markerValue: "alchemy-o1-x-dns-1",
};

const vaultProviderOutput: VaultProviderAttributes = {
  vaultProviderId: "vault-1",
  name: "alchemy-test-vault",
  config: { providerType: "hashicorp", url: "http://127.0.0.1:1", mount: "secret" },
  assignments: [],
  target: stamp,
};

const telemetryProviderOutput: TelemetryProviderAttributes = {
  telemetryProviderId: "telemetry-1",
  name: "alchemy-test-logs",
  providerType: "loki",
  signals: ["logs"],
  extraConfig: {},
  enabled: true,
  credentials: ["endpoint"],
  target: stamp,
  markerValue: "alchemy-test-marker",
};

const serviceOutput = {
  applicationId: "a1",
  appName: "api-x1y2z3",
  environmentId: "e1",
  port: 3000,
  bundleHash: "b".repeat(64),
  imageId: `sha256:${"c".repeat(64)}`,
  serviceId: "s1",
  observedDeploymentId: "d1",
  target: stamp,
};

const serviceProps = { environmentId: "e1", main: "main.ts", env: {} };

/**
 * The prefix of a resource type's own errors: the Git connections share
 * theirs, and an invitation's drop the organization.
 */
const errorsOf = (type: string) =>
  type.endsWith("Connection")
    ? "Dokploy.GitConnection"
    : type === "Dokploy.OrganizationInvitation"
      ? "Dokploy.Invitation"
      : type;

/** A project row as `project.all` lists it. */
const listedProject = (projectId: string) => ({
  projectId,
  name: "app",
  description: null,
  organizationId: "org-1",
  env: "",
  projectTags: [],
  environments: [],
});

describe("providers()", () => {
  it.effect(
    "holds a provider for every resource the package exports and Random, and no other",
    () =>
      Effect.gen(function* () {
        const exported = Object.values(Dokploy).flatMap((value) => {
          const type = (value as { readonly Type?: unknown }).Type;
          return typeof type === "string" ? [type] : [];
        });
        expect(exported).toEqual(
          expect.arrayContaining([
            "Dokploy.Organization",
            "Dokploy.ApiKey",
            "Dokploy.Member",
            "Dokploy.OrganizationInvitation",
            "Dokploy.AiProvider",
            "Dokploy.AiProviderAllowlist",
            "Dokploy.DnsProvider",
            "Dokploy.VaultProvider",
            "Dokploy.TelemetryProvider",
            "Dokploy.InstanceMaintenancePolicy",
            "Dokploy.InstancePanelSettings",
            "Dokploy.TraefikConfiguration",
            "Dokploy.MonitoringConfiguration",
            "Dokploy.Redirect",
            "Dokploy.BasicAuth",
            "Dokploy.LibSQL",
          ]),
        );
        const expected = [...exported, "Alchemy.Random"];
        const collection = yield* Providers;
        expect(Object.keys(collection.providers).toSorted()).toEqual(expected.toSorted());
        for (const type of expected) expect(collection.get(type)).toBeDefined();
      }).pipe(
        Effect.provide(
          providers().pipe(
            Layer.provide(
              Layer.mergeAll(NodeServices.layer, AuthProvidersLive, SecureRandom.layerWebCrypto),
            ),
          ),
        ),
        Effect.provideService(Stack, { name: "test-stack", resources: {} } as never),
        Effect.provideService(Stage, "test"),
      ),
  );
});

describe("diff on a stored object reported gone", () => {
  it.effect.each([
    [
      "a body that is not JSON",
      { status: 404, body: "Project not found", contentType: "application/json" },
    ],
    ["another code", { status: 404, body: { message: "Project not found", code: "BAD_GATEWAY" } }],
  ] as const)("fails, and plans no replacement, on a JSON-labelled 404 with %s", ([, reply]) =>
    Effect.gen(function* () {
      // The project is healthy: the listing still shows it.
      const fake = instance({
        "project.one": reply,
        "project.all": { status: 200, body: [listedProject("p1")] },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.diff!(diffArgs(projectOutput, {})),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
    }),
  );

  it.effect.each([
    [
      "Dokploy.Tag",
      tagOutput,
      {
        "tag.one": notFound("tag.one", "Tag not found"),
        "tag.all": { status: 200, body: [tagOutput] },
      },
      "tag",
    ],
    [
      "Dokploy.Project",
      projectOutput,
      {
        "project.one": notFound("project.one", "Project not found"),
        "project.all": { status: 200, body: [listedProject("p1")] },
      },
      "project",
    ],
    [
      "Dokploy.Environment",
      environmentOutput,
      {
        "environment.one": notFound("environment.one", "Environment not found"),
        "environment.byProjectId": {
          status: 200,
          body: [{ environmentId: "e1", name: "staging", isDefault: false }],
        },
      },
      "environment",
    ],
  ] as const)(
    "%s fails when a listing still shows what the read reported gone",
    ([type, output, routes, object]) =>
      Effect.gen(function* () {
        const fake = instance(routes);
        const props = type === "Dokploy.Environment" ? { projectId: "p1" } : {};
        const error = yield* Effect.flip(
          Effect.flatMap(providerOf(type), (provider) =>
            provider.diff!(diffArgs(output, props)),
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", object });
      }),
  );

  it.effect("replaces a tag that the listing confirms is gone", () =>
    Effect.gen(function* () {
      const fake = instance({
        "tag.one": notFound("tag.one", "Tag not found"),
        "tag.all": { status: 200, body: [] },
      });
      const diff = yield* Effect.flatMap(providerOf<Tag>("Dokploy.Tag"), (provider) =>
        provider.diff!(diffArgs(tagOutput, {})),
      ).pipe(provide(fake));
      expect(diff).toMatchObject({ action: "replace" });
    }),
  );
});

/** A state row of `resourceType` that records an attempt with no attributes yet. */
const attemptRow = (resourceType: string) => ({
  status: "creating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType,
  props: {},
  attr: undefined,
  providerVersion: 0,
  bindings: [],
  downstream: [],
});

/** The state row of an action at the same fqn. */
const actionRow = {
  kind: "action",
  actionType: "Sync",
  namespace: undefined,
  fqn: "Res",
  logicalId: "Res",
  status: "ran",
  downstream: [],
  inputHash: "hash",
  input: {},
  output: undefined,
};

describe("read of an explicit id that names nothing", () => {
  const cases = [
    [
      "Dokploy.Project",
      { projectId: "missing" },
      { "project.one": notFound("project.one", "Project not found") },
      "Dokploy.ProjectNotFound",
    ],
    [
      "Dokploy.Environment",
      { projectId: "p1", environmentId: "missing" },
      { "environment.one": notFound("environment.one", "Environment not found") },
      "Dokploy.EnvironmentNotFound",
    ],
    [
      "Dokploy.Application",
      { ...applicationProps, applicationId: "missing" },
      { "application.one": notFound("application.one", "Service not found") },
      "Dokploy.ApplicationNotFound",
    ],
  ] as const;
  const read = (type: string, olds: object) =>
    Effect.flatMap(providerOf(type), (provider) =>
      provider.read!({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: olds as never,
        output: undefined,
      }),
    );

  it.effect.each(cases)(
    "%s fails when the only row at the fqn is an action's",
    ([type, olds, routes, error]) =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(
          read(type, olds).pipe(provide(instance(routes), { Res: actionRow })),
        );
        expect(failed).toMatchObject({ _tag: error });
      }),
  );

  it.effect.each(cases)("%s finds nothing for an attempt state records", ([type, olds, routes]) =>
    Effect.gen(function* () {
      const found = yield* read(type, olds).pipe(
        provide(instance(routes), { Res: attemptRow(type) }),
      );
      expect(found).toBe(undefined);
    }),
  );
});

describe("Project delete", () => {
  it.effect("fails, and removes nothing, on a 404 whose data names another status", () =>
    Effect.gen(function* () {
      // Dokploy's codes and wording for a missing project, but its data says 403.
      const fake = instance({
        "project.one": {
          status: 404,
          body: {
            message: "Project not found",
            code: "NOT_FOUND",
            data: { code: "NOT_FOUND", httpStatus: 403, path: "project.one" },
          },
        },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<Project>("Dokploy.Project"), (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: {},
            output: projectOutput,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
      expect(fake.calls["project.remove"]).toBe(undefined);
      expect(fake.calls["tag.one"]).toBe(undefined);
      expect(fake.calls["tag.remove"]).toBe(undefined);
    }),
  );
});

describe("existence within one deploy plan", () => {
  it.effect("gives every diff in a deploy plan the first answer, and reads again in the next", () =>
    Effect.gen(function* () {
      let present = true;
      const fake = instance({
        "tag.one": () =>
          present ? { status: 200, body: tagOutput } : notFound("tag.one", "Tag not found"),
        "tag.all": () => ({ status: 200, body: present ? [tagOutput] : [] }),
      });
      const diff = Effect.flatMap(providerOf<Tag>("Dokploy.Tag"), (provider) =>
        provider.diff!(diffArgs(tagOutput, {})),
      );

      // The providers are built once, as a test harness or a program that
      // keeps the provider context builds them, and serve both deploy plans.
      yield* Effect.gen(function* () {
        // One deploy plan asks twice: once to expose the tag's attributes to the
        // link that uses them, once to pick the tag's own action. The tag
        // goes in between; both answers must still agree.
        const [exposed, own] = yield* inPlan(
          Effect.gen(function* () {
            const first = yield* diff;
            present = false;
            return [first, yield* diff] as const;
          }),
        );
        expect(exposed).toBe(undefined);
        expect(own).toBe(undefined);
        expect(fake.calls["tag.one"]).toBe(1);

        // The next deploy plan starts with fresh artifacts and sees the tag gone.
        const later = yield* inPlan(diff);
        expect(later).toMatchObject({ action: "replace" });
        expect(fake.calls["tag.one"]).toBe(2);
      }).pipe(provide(fake));
    }),
  );
});

describe("ProjectTag reconcile", () => {
  it.effect("reports a failed insert as a collision only when a read finds the link", () =>
    Effect.gen(function* () {
      // The pair was missing before the insert and is still missing after
      // it, as when the tag is removed in between.
      const fake = instance({
        "tag.one": { status: 200, body: { tagId: "t1", name: "team", color: null } },
        "project.one": { status: 200, body: listedProject("p1") },
        "tag.assignToProject": fixtureReply("tag.assignToProject.duplicate"),
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf<ProjectTag>("Dokploy.ProjectTag"), (provider) =>
          provider.reconcile({
            id: "Link",
            fqn: "Link",
            instanceId: "instance",
            news: { projectId: "p1", tagId: "t1" },
            olds: undefined,
            output: undefined,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ProjectTagAssignFailed",
        projectId: "p1",
        tagId: "t1",
      });
      expect(fake.calls["project.one"]).toBe(2);
    }),
  );
});

/** The service lists of an environment with no services. */
const noWorkloads = Object.fromEntries(WORKLOAD_LISTS.map((list) => [list, []]));

/** A live project `p1` with its default environment and tag `t1` attached. */
const liveProject = {
  ...listedProject("p1"),
  environments: [{ environmentId: "e0", name: "production", isDefault: true, ...noWorkloads }],
  projectTags: [{ tagId: "t1", tag: { name: "team" } }],
};

/** Routes under which every resource's object, or link, exists. */
const everythingExists: Record<string, Reply> = {
  "tag.all": { status: 200, body: [{ tagId: "t1", name: "team", color: null }] },
  "project.one": { status: 200, body: liveProject },
  "environment.one": {
    status: 200,
    body: {
      environmentId: "e1",
      name: "staging",
      description: null,
      projectId: "p1",
      isDefault: false,
      env: "",
      project: { organizationId: "org-1" },
      ...noWorkloads,
    },
  },
  "application.one": {
    status: 200,
    body: {
      ...applicationOutput,
      environment: { projectId: "p1", project: { organizationId: "org-1" } },
      applicationStatus: "done",
      sourceType: "docker",
      dockerImage: "traefik/whoami:v1.10",
      username: null,
      registryUrl: null,
      password: null,
      env: "",
      memoryLimit: null,
      memoryReservation: null,
      cpuLimit: null,
      cpuReservation: null,
      labelsSwarm: null,
      modeSwarm: null,
      endpointSpecSwarm: null,
      shmSize: null,
      logDriverSwarm: null,
      serverId: null,
      ports: [],
      ...DOCKER_APP_COLUMNS,
    },
  },
};

describe("replacement of an adopted or id-named resource", () => {
  const gone = {
    "tag.one": notFound("tag.one", "Tag not found"),
    "tag.all": { status: 200, body: [] },
    "project.one": notFound("project.one", "Project not found"),
    "project.all": { status: 200, body: [] },
    "environment.one": notFound("environment.one", "Environment not found"),
    "environment.byProjectId": { status: 200, body: [] },
    "application.one": notFound("application.one", "Service not found"),
  };
  const adopted = { adopted: true };

  it.effect.each([
    ["an adopted tag that is gone", "Dokploy.Tag", { ...tagOutput, ...adopted }, {}, gone],
    [
      "an adopted project that is gone",
      "Dokploy.Project",
      { ...projectOutput, ...adopted },
      {},
      gone,
    ],
    [
      "a project named by id that is gone",
      "Dokploy.Project",
      projectOutput,
      { projectId: "p1" },
      gone,
    ],
    [
      "an adopted environment that is gone",
      "Dokploy.Environment",
      { ...environmentOutput, ...adopted },
      { projectId: "p1" },
      gone,
    ],
    [
      "an adopted environment moved to another project",
      "Dokploy.Environment",
      { ...environmentOutput, ...adopted },
      { projectId: "p2" },
      {},
    ],
    [
      "an environment named by id moved to another project",
      "Dokploy.Environment",
      environmentOutput,
      { projectId: "p2", environmentId: "e1" },
      {},
    ],
    [
      "an adopted application that is gone",
      "Dokploy.Application",
      { ...applicationOutput, ...adopted },
      { ...applicationProps, applicationId: undefined },
      gone,
    ],
    [
      "an application named by id that is gone",
      "Dokploy.Application",
      applicationOutput,
      applicationProps,
      gone,
    ],
    [
      "an application named by id moved to another environment",
      "Dokploy.Application",
      applicationOutput,
      { ...applicationProps, environmentId: "e2" },
      {},
    ],
    [
      "an adopted link given another pair",
      "Dokploy.ProjectTag",
      { projectId: "p1", tagId: "t1", target: stamp, ...adopted, claimed: true },
      { projectId: "p1", tagId: "t2" },
      {},
    ],
  ] as const)("refuses %s", ([, type, output, news, routes]) =>
    Effect.gen(function* () {
      const fake = instance(routes);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), (provider) =>
          provider.diff!({ ...diffArgs(output, output), news: news as never }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: `${type}ReplacementRefused` });
      expect(fake.calls["tag.create"]).toBe(undefined);
    }),
  );
});

describe("read during a replacement", () => {
  const cases = [
    ["Dokploy.Tag", { name: "team" }],
    ["Dokploy.Project", { projectId: "p1" }],
    ["Dokploy.Environment", { projectId: "p1", environmentId: "e1" }],
    ["Dokploy.ProjectTag", { projectId: "p1", tagId: "t1" }],
    ["Dokploy.Application", applicationProps],
  ] as const;
  const read = (type: string, olds: object, previous?: object) =>
    Effect.flatMap(providerOf(type), (provider) =>
      provider.read!({
        id: "Res",
        fqn: "Res",
        instanceId: "instance",
        olds: olds as never,
        output: undefined,
        previous: previous as never,
      }),
    );
  const replacing = (type: string) => ({ ...attemptRow(type), status: "replacing", old: {} });

  it.effect.each(cases)("%s offers an existing object for adoption otherwise", ([type, olds]) =>
    Effect.gen(function* () {
      const found = yield* read(type, olds).pipe(provide(instance(everythingExists)));
      expect(Unowned.is(found)).toBe(true);
    }),
  );

  it.effect.each(cases)(
    "%s offers nothing when the engine passes the replaced generation",
    ([type, olds]) =>
      Effect.gen(function* () {
        const found = yield* read(type, olds, { target: stamp }).pipe(
          provide(instance(everythingExists)),
        );
        expect(found).toBe(undefined);
      }),
  );

  it.effect("Dokploy.ProjectTag refuses the pair the cleanup after it detaches", () =>
    Effect.gen(function* () {
      const pair = { projectId: "p1", tagId: "t1" };
      const replaced = { ...pair, target: stamp, adopted: false, claimed: true };
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        read("Dokploy.ProjectTag", pair, replaced).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ProjectTagCleanupPending", links: ["p1/t1"] });
      expect(fake.calls["project.one"]).toBe(undefined);
    }),
  );

  it.effect.each(cases)(
    "%s offers nothing while the state row records a replacement",
    ([type, olds]) =>
      Effect.gen(function* () {
        const found = yield* read(type, olds).pipe(
          provide(instance(everythingExists), { Res: replacing(type) }),
        );
        expect(found).toBe(undefined);
      }),
  );
});

describe("renamedFrom", () => {
  const renamed = { Res: { FormerFqns: ["Old"] } };
  const outputs = {
    "Dokploy.Tag": [tagOutput, { name: "team" }],
    "Dokploy.Project": [projectOutput, {}],
    "Dokploy.Environment": [environmentOutput, { projectId: "p1" }],
    "Dokploy.ProjectTag": [
      { projectId: "p1", tagId: "t1", target: stamp, adopted: false, claimed: true },
      { projectId: "p1", tagId: "t1" },
    ],
    "Dokploy.Application": [applicationOutput, applicationProps],
    "Dokploy.Service": [serviceOutput, serviceProps],
    "Dokploy.SshKey": [sshKeyOutput, { name: "deploy" }],
    "Dokploy.Certificate": [certificateOutput, {}],
    "Dokploy.Notification": [notificationOutput, {}],
    "Dokploy.GiteaConnection": [giteaOutput, {}],
    "Dokploy.GitLabConnection": [gitLabOutput, {}],
    "Dokploy.BitbucketConnection": [bitbucketOutput, {}],
    "Dokploy.Organization": [organizationOutput, {}],
    "Dokploy.ApiKey": [apiKeyOutput, {}],
    "Dokploy.Member": [memberOutput, {}],
    "Dokploy.OrganizationInvitation": [invitationOutput, {}],
    "Dokploy.AiProvider": [aiProviderOutput, {}],
    "Dokploy.DnsProvider": [dnsProviderOutput, {}],
    "Dokploy.VaultProvider": [vaultProviderOutput, {}],
    "Dokploy.TelemetryProvider": [telemetryProviderOutput, {}],
    "Dokploy.InstanceMaintenancePolicy": [maintenanceOutput, {}],
  } as const;
  const hooks = (type: keyof typeof outputs) => {
    const [output, props] = outputs[type];
    return [
      ["diff", (provider: ProviderService<any>) => provider.diff!(diffArgs(output, props))],
      [
        "read",
        (provider: ProviderService<any>) =>
          provider.read!({ ...diffArgs(undefined, props), output: undefined }),
      ],
      [
        "reconcile",
        (provider: ProviderService<any>) =>
          provider.reconcile({
            ...diffArgs(output, props),
            bindings: [],
            session: undefined as never,
          }),
      ],
    ] as const;
  };
  const cases = Object.keys(outputs).flatMap((type) =>
    hooks(type as keyof typeof outputs).map(([hook, call]) => [type, hook, call] as const),
  );

  it.effect.each(cases)("%s %s refuses a declaration that claims a former fqn", ([type, , call]) =>
    Effect.gen(function* () {
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), call).pipe(provide(fake, {}, renamed)),
      );
      expect(error).toMatchObject({
        _tag: `${errorsOf(type)}RenameUnsupported`,
        fqn: "Res",
        formerFqns: ["Old"],
      });
      expect(Object.keys(fake.calls)).toEqual([]);
    }),
  );

  it.effect("ignores a declaration that claims only its own fqn", () =>
    Effect.gen(function* () {
      const found = yield* Effect.flatMap(providerOf("Dokploy.Tag"), (provider) =>
        provider.read!({ ...diffArgs(undefined, { name: "team" }), output: undefined }),
      ).pipe(provide(instance(everythingExists), {}, { Res: { FormerFqns: ["Res"] } }));
      expect(Unowned.is(found)).toBe(true);
    }),
  );
});

describe("a state row of another resource type", () => {
  const outputs = {
    "Dokploy.Tag": [tagOutput, { name: "team" }],
    "Dokploy.Project": [projectOutput, { projectId: "p1" }],
    "Dokploy.Environment": [environmentOutput, { projectId: "p1", environmentId: "e1" }],
    "Dokploy.ProjectTag": [
      { projectId: "p1", tagId: "t1", target: stamp, adopted: false, claimed: true },
      { projectId: "p1", tagId: "t1" },
    ],
    "Dokploy.Application": [applicationOutput, applicationProps],
    "Dokploy.Service": [serviceOutput, serviceProps],
    "Dokploy.SshKey": [sshKeyOutput, { name: "deploy" }],
    "Dokploy.Certificate": [certificateOutput, {}],
    "Dokploy.Notification": [notificationOutput, {}],
    "Dokploy.GiteaConnection": [giteaOutput, {}],
    "Dokploy.GitLabConnection": [gitLabOutput, {}],
    "Dokploy.BitbucketConnection": [bitbucketOutput, {}],
    "Dokploy.Organization": [organizationOutput, {}],
    "Dokploy.ApiKey": [apiKeyOutput, {}],
    "Dokploy.Member": [memberOutput, {}],
    "Dokploy.OrganizationInvitation": [invitationOutput, {}],
    "Dokploy.AiProvider": [aiProviderOutput, {}],
    "Dokploy.DnsProvider": [dnsProviderOutput, {}],
    "Dokploy.VaultProvider": [vaultProviderOutput, {}],
    "Dokploy.TelemetryProvider": [telemetryProviderOutput, {}],
    "Dokploy.InstanceMaintenancePolicy": [maintenanceOutput, {}],
  } as const;
  const hooks = {
    diff: (provider: ProviderService<any>, output: object, props: object) =>
      provider.diff!(diffArgs(output, props)),
    read: (provider: ProviderService<any>, output: object, props: object) =>
      provider.read!({ ...diffArgs(output, props), output: output as never }),
    reconcile: (provider: ProviderService<any>, output: object, props: object) =>
      provider.reconcile({ ...diffArgs(output, props), bindings: [], session: undefined as never }),
    delete: (provider: ProviderService<any>, output: object, props: object) =>
      provider.delete({ ...diffArgs(output, props), bindings: [], session: undefined as never }),
  } as const;
  const types = Object.keys(outputs) as Array<keyof typeof outputs>;
  const cases = types.flatMap((type) =>
    Object.keys(hooks).map((hook) => [type, hook as keyof typeof hooks] as const),
  );

  it.effect.each(cases)("%s %s refuses it before any request", ([type, hook]) =>
    Effect.gen(function* () {
      const [output, props] = outputs[type];
      const recordedType = types.find((other) => other !== type)!;
      const fake = instance(everythingExists);
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf(type), (provider) => hooks[hook](provider, output, props)).pipe(
          provide(fake, { Res: attemptRow(recordedType) }),
        ),
      );
      expect(error).toMatchObject({
        _tag: `${errorsOf(type)}TypeChanged`,
        fqn: "Res",
        recordedType,
      });
      expect(Object.keys(fake.calls)).toEqual([]);
    }),
  );
});

describe("destroy on an incomplete 404", () => {
  it.effect.each([
    ["no data", { message: "Project not found", code: "NOT_FOUND" }],
    [
      "no HTTP status",
      {
        message: "Project not found",
        code: "NOT_FOUND",
        data: { code: "NOT_FOUND", path: "project.one" },
      },
    ],
    [
      "no procedure",
      {
        message: "Project not found",
        code: "NOT_FOUND",
        data: { code: "NOT_FOUND", httpStatus: 404 },
      },
    ],
  ] as const)("fails and keeps the project and its marker on %s", ([, body]) =>
    Effect.gen(function* () {
      // Were the 404 read as absent, destroy would remove the marker, which
      // these routes allow.
      const marker = encodeMarker({
        origin: "created",
        stack: "test-stack",
        stage: "test",
        logicalId: "Res",
        projectId: "p1",
      });
      const fake = instance({
        "project.one": { status: 404, body },
        "tag.one": { status: 200, body: { tagId: "m1", name: marker, color: null } },
        "tag.remove": { status: 200, body: { success: true } },
      });
      const error = yield* Effect.flip(
        Effect.flatMap(providerOf("Dokploy.Project"), (provider) =>
          provider.delete({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: {} as never,
            output: projectOutput as never,
            session: { note: () => Effect.void } as never,
            bindings: [],
          }),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "HttpClientError" });
      expect(fake.calls["project.remove"]).toBe(undefined);
      expect(fake.calls["tag.remove"]).toBe(undefined);
      expect(fake.calls["tag.removeFromProject"]).toBe(undefined);
    }),
  );
});
