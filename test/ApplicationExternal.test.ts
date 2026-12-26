import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import { ResourceContext } from "alchemy/ResourceContext";
import { Stack } from "alchemy/Stack";
import * as State from "alchemy/State";
import { Cause, Effect, Exit, Layer, Redacted } from "effect";
import type { ApplicationDetail } from "../src/api/application.ts";
import type {
  Application,
  ApplicationAttributes,
  ApplicationExternalDockerSource,
  ApplicationProps,
  ApplicationSourceProps,
} from "../src/Application.ts";
import { Application as ApplicationResource, appNameBase, checkProps } from "../src/Application.ts";
import { inRepository, sourceChange, sourceChanged } from "../src/internal/Source.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Tag } from "../src/Tag.ts";
import { DOCKER_APP_COLUMNS, OTHER_SOURCE_COLUMNS, type Reply, type Route } from "./fakeDokploy.ts";
import {
  diffArgs,
  instance,
  noteTaker,
  notFound,
  provide,
  providerOf,
  providersLayer,
  stamp,
} from "./providerHarness.ts";

// An image CI writes and deploys: the provider manages the rest of the
// application, never writes the image and never deploys.

const REPO = "ghcr.io/example/web";
const CI_IMAGE = `${REPO}:sha-1`;
const FOREIGN = "ghcr.io/example/web-evil:sha-1";
const CANARY = "alchemy-test-password-canary-e7a2";
const credentials = {
  registryUrl: "ghcr.io",
  username: "alchemy-test-user",
  password: Redacted.make(CANARY),
};
const external = { type: "docker", deployment: "external", repository: REPO } as const;

const desiredOf = (source: unknown, change: object = {}) =>
  checkProps({ environmentId: "e1", source, ...change } as unknown as ApplicationProps);

describe("external deployment props", () => {
  it.effect("names only the repository, with no image", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf(external);
      expect(desired).toMatchObject({
        image: "",
        external: { repository: REPO },
        git: undefined,
        credentials: undefined,
      });
      const pulled = yield* desiredOf({ ...external, credentials });
      expect(pulled.credentials).toEqual(credentials);
    }),
  );

  it.effect("keeps a managed image managed, also when deployment says so", () =>
    Effect.gen(function* () {
      const implicit = yield* desiredOf({ type: "docker", image: CI_IMAGE });
      const explicit = yield* desiredOf({ type: "docker", deployment: "managed", image: CI_IMAGE });
      expect(explicit).toEqual(implicit);
      expect(explicit.external).toBeUndefined();
      expect(explicit.image).toBe(CI_IMAGE);
    }),
  );

  it.effect.each([
    ["a tag", { ...external, repository: `${REPO}:1` }, "source.repository"],
    [
      "a digest",
      { ...external, repository: `${REPO}@sha256:${"a".repeat(64)}` },
      "source.repository",
    ],
    ["user info", { ...external, repository: `u:${CANARY}@ghcr.io/x/y` }, "source.repository"],
    ["a scheme", { ...external, repository: `https://${REPO}` }, "source.repository"],
    ["upper case", { ...external, repository: "ghcr.io/Example/web" }, "source.repository"],
    ["no repository", { type: "docker", deployment: "external" }, "source.repository"],
    ["an image", { ...external, image: CI_IMAGE }, "source.image"],
    ["a repository without external", { type: "docker", repository: REPO }, "source.repository"],
    [
      "a repository with managed",
      { type: "docker", deployment: "managed", image: CI_IMAGE, repository: REPO },
      "source.repository",
    ],
    [
      "another deployment",
      { type: "docker", deployment: "ci", image: CI_IMAGE },
      "source.deployment",
    ],
    [
      "a deployment on a Git source",
      {
        type: "git",
        deployment: "external",
        url: "https://gitea.invalid/a/b.git",
        branch: "main",
        build: { type: "dockerfile" },
      },
      "source.deployment",
    ],
    ["a push registry", { ...external, push: { registryId: "r1" } }, "source.push"],
    [
      "credentials for another host",
      { ...external, credentials: { ...credentials, registryUrl: "registry.invalid" } },
      "source.credentials.registryUrl",
    ],
    [
      "a plain password",
      { ...external, credentials: { ...credentials, password: CANARY } },
      "source.credentials.password",
    ],
  ] as const)("refuses %s, quoting no value", ([, source, field]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(desiredOf(source));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationInvalidProps", field });
      expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
    }),
  );

  it.effect("refuses mounts, whose volumes only the provider's own deploys check", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        desiredOf(external, { mounts: { data: { type: "volume", mountPath: "/data" } } }),
      );
      expect(error).toMatchObject({ field: "mounts" });
    }),
  );

  it("types an external source with a repository and no image", () => {
    expectTypeOf<ApplicationExternalDockerSource>().toExtend<ApplicationSourceProps>();
    const ok: ApplicationSourceProps = external;
    expect(ok).toBe(external);
    // @ts-expect-error CI writes the image of an external deployment.
    const withImage: ApplicationSourceProps = { ...external, image: CI_IMAGE };
    // @ts-expect-error A repository alone is not an external deployment.
    const bare: ApplicationSourceProps = { type: "docker", repository: REPO };
    expect([withImage, bare]).toHaveLength(2);
  });
});

describe("inRepository", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  it.each([
    [REPO, REPO],
    [CI_IMAGE, REPO],
    [`${REPO}@${digest}`, REPO],
    [`${REPO}:sha-1@${digest}`, REPO],
    ["localhost:5000/web:1", "localhost:5000/web"],
    ["nginx:1", "nginx"],
    ["library/nginx:1", "nginx"],
    ["docker.io/library/nginx:1", "nginx"],
    ["index.docker.io/library/nginx", "docker.io/library/nginx"],
  ])("takes %s from %s", (image, repository) => {
    expect(inRepository(image, repository)).toBe(true);
  });

  it.each([
    [FOREIGN, REPO],
    [`${REPO}/sub:1`, REPO],
    ["ghcr.io/example/we:1", REPO],
    ["ghcr.io/other/web:1", REPO],
    ["evil.invalid/example/web:1", REPO],
    [`${REPO}@sha256:abc`, REPO],
    [`${REPO}:`, REPO],
    [`${REPO}:bad tag`, REPO],
    ["", REPO],
    ["localhost:5001/web:1", "localhost:5000/web"],
    ["example/nginx:1", "nginx"],
  ])("refuses %s for %s", (image, repository) => {
    expect(inRepository(image, repository)).toBe(false);
  });
});

const owner = { stack: "test-stack", stage: "test", logicalId: "Res" };
const created = workloadMarker(owner, "created", "a1");
const adopted = workloadMarker(owner, "adopted", "a1");
const port = {
  portId: "p1",
  publishedPort: 30080,
  targetPort: 80,
  protocol: "tcp",
  publishMode: "ingress",
};

/** A live row as `application.one` returns it, with `change`. */
const row = (change: Record<string, unknown> = {}): Record<string, unknown> => ({
  applicationId: "a1",
  appName: "res-instance-abc123",
  name: "web",
  description: "old",
  environmentId: "e1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  applicationStatus: "done",
  sourceType: "docker",
  dockerImage: CI_IMAGE,
  username: null,
  registryUrl: null,
  password: null,
  env: "",
  command: null,
  args: null,
  replicas: 1,
  memoryLimit: null,
  memoryReservation: null,
  cpuLimit: null,
  cpuReservation: null,
  labelsSwarm: { [MARKER_LABEL]: created },
  modeSwarm: null,
  endpointSpecSwarm: null,
  shmSize: null,
  logDriverSwarm: null,
  serverId: null,
  ports: [port],
  ...DOCKER_APP_COLUMNS,
  ...OTHER_SOURCE_COLUMNS,
  createEnvFile: false,
  autoDeploy: false,
  ...change,
});

/** The row Dokploy gives a new application: GitHub with nothing set, deploy on push on. */
const blank = () =>
  row({
    sourceType: "github",
    dockerImage: null,
    labelsSwarm: null,
    ports: [],
    createEnvFile: true,
    autoDeploy: true,
  });

describe("sourceChange of an external deployment", () => {
  const change = (live: Record<string, unknown>, source: unknown) =>
    Effect.map(desiredOf(source), (desired) =>
      sourceChange(
        row({
          githubId: null,
          gitlabId: null,
          giteaId: null,
          hasPassword: false,
          ...live,
        }) as unknown as ApplicationDetail,
        desired,
        false,
      ),
    );

  it.effect.each([
    ["Dokploy's new row", blank()],
    ["a row CI set", {}],
    ["a row with no image", { dockerImage: null }],
    ["a Git row with a stale image", { sourceType: "git", customGitSSHKeyId: "k1" }],
    ["deploy on push on", { autoDeploy: true }],
  ] as const)("never writes the image of %s", ([, live]) =>
    Effect.gen(function* () {
      for (const source of [external, { ...external, credentials }]) {
        const written = yield* change(live, source);
        expect(Object.keys(written)).not.toContain("dockerImage");
      }
    }),
  );

  it.effect("writes the source type, deploy on push and credentials, and nothing else", () =>
    Effect.gen(function* () {
      expect(yield* change(blank(), external)).toEqual({
        sourceType: "docker",
        autoDeploy: false,
      });
      expect(yield* change({}, external)).toEqual({});
      expect(yield* change({ sourceType: "git", customGitSSHKeyId: "k1" }, external)).toEqual({
        sourceType: "docker",
        customGitSSHKeyId: null,
      });
      expect(yield* change({}, { ...external, credentials })).toEqual({
        username: credentials.username,
        registryUrl: credentials.registryUrl,
        password: credentials.password,
      });
    }),
  );

  it.effect("plans no write for an image CI changed, but one for credentials", () =>
    Effect.gen(function* () {
      const desired = yield* desiredOf(external);
      const state = {
        image: "anything:else",
        source: { type: "docker" } as const,
        rollout: undefined,
      };
      expect(sourceChanged(state, desired, false)).toBe(false);
      expect(sourceChanged({ ...state, image: null }, desired, false)).toBe(false);
      const pulled = yield* desiredOf({ ...external, credentials });
      expect(sourceChanged(state, pulled, false)).toBe(true);
    }),
  );
});

const ok = (body: unknown): Reply => ({ status: 200, body });

/** Every write a reconcile or delete can send. */
const WRITES = [
  "application.create",
  "application.update",
  "application.saveDockerProvider",
  "application.deploy",
  "application.redeploy",
  "application.reload",
  "application.start",
  "application.stop",
  "application.delete",
  "port.create",
  "port.update",
  "port.delete",
];

const written = (calls: Record<string, number>) =>
  Object.fromEntries(WRITES.flatMap((write) => (calls[write] ? [[write, calls[write]]] : [])));

/**
 * A fake Dokploy whose application row takes each update and port write,
 * so later reads see them. Swarm has no service for the application.
 */
const dokploy = (initial: Record<string, unknown>, extra: Record<string, Route> = {}) => {
  let live = initial;
  let next = 2;
  const last = (procedure: string) =>
    fake.bodies[procedure]!.at(-1) as Record<string, unknown> & { readonly applicationId?: string };
  const fake = instance({
    "application.one": () => ok(live),
    "application.create": () => ok(live),
    "application.update": () => {
      const { applicationId: _, ...body } = last("application.update");
      live = { ...live, ...body };
      return ok(true);
    },
    "application.saveDockerProvider": ok(true),
    "application.deploy": ok(true),
    "application.delete": ok({ applicationId: "a1", name: "web" }),
    "port.create": () => {
      const { applicationId: _, ...body } = last("port.create");
      const made = { ...port, ...body, portId: `p${next++}` };
      live = { ...live, ports: [...(live.ports as Array<object>), made] };
      return ok(made);
    },
    "port.delete": () => {
      const { portId } = last("port.delete");
      live = {
        ...live,
        ports: (live.ports as Array<{ portId: string }>).filter((one) => one.portId !== portId),
      };
      return ok(port);
    },
    "deployment.all": ok([]),
    "deployment.queueList": ok([]),
    "docker.getConfig": ok({}),
    "docker.getServiceContainersByAppName": ok([]),
    // Dokploy runs as a Swarm service itself, so the listing is never empty.
    "swarm.getNodeApps": ok([{ ID: "dokploy00000", Name: "dokploy" }]),
    "environment.one": ok({
      environmentId: "e1",
      name: "production",
      description: null,
      projectId: "p1",
      isDefault: true,
      env: "",
    }),
    "project.one": ok({ environments: [{ environmentId: "e1", applications: [] }] }),
    ...extra,
  });
  return {
    ...fake,
    live: () => live,
    set: (change: Record<string, unknown>) => {
      live = { ...live, ...change };
    },
  };
};

/** How often a fake was asked to write the image. */
const imageWrites = (fake: ReturnType<typeof dokploy>) =>
  (fake.bodies["application.update"] ?? []).filter((body) => "dockerImage" in (body as object))
    .length + (fake.calls["application.saveDockerProvider"] ?? 0);

const limits = { memoryLimit: null, memoryReservation: null, cpuLimit: null, cpuReservation: null };

const props: ApplicationProps = {
  environmentId: "e1",
  name: "web",
  description: "old",
  source: external,
  ports: [{ published: 30080, target: 80 }],
};

/** What state records for `a1` while CI deploys it. */
const output: ApplicationAttributes = {
  applicationId: "a1",
  appName: "res-instance-abc123",
  name: "web",
  description: "old",
  environmentId: "e1",
  projectId: "p1",
  image: CI_IMAGE,
  external: { repository: REPO },
  source: { type: "docker" },
  envFile: false,
  command: null,
  args: null,
  replicas: 1,
  resources: limits,
  swarm: {},
  labels: {},
  ports: [{ portId: "p1", published: 30080, target: 80, protocol: "tcp", publishMode: "ingress" }],
  markerValue: created,
  target: stamp,
  adopted: false,
  claimed: true,
};

/** What state records for `a1` after this resource deployed the managed image. */
const managed: ApplicationAttributes = {
  ...output,
  external: undefined,
  rollout: {
    image: CI_IMAGE,
    command: null,
    args: null,
    replicas: 1,
    resources: limits,
    env: "unmanaged",
    ports: ["30080:80/tcp/ingress"],
  },
  deploymentId: "d1",
  serviceId: "svc-a1",
};
const managedProps: ApplicationProps = { ...props, source: { type: "docker", image: CI_IMAGE } };

const reconcile = (
  current: ApplicationAttributes | undefined,
  news: ApplicationProps,
  olds: ApplicationProps | undefined = props,
) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      news,
      olds,
      output: current,
      session: noteTaker().session,
      bindings: [],
    }),
  );

const diff = (current: ApplicationAttributes, news: object, olds: object = props) =>
  Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
    provider.diff!({ ...diffArgs(current, olds), news: news as never }),
  );

/** Fail unless `result` keeps none of the bookkeeping of a rollout of this resource. */
const expectNoRollout = (result: ApplicationAttributes) => {
  const kept = [
    "rollout",
    "deploymentId",
    "serviceId",
    "rolloutPending",
    "portsPending",
    "portsUnsettled",
    "neverDeployed",
  ] as const;
  expect(kept.filter((key) => result[key] !== undefined)).toEqual([]);
};

describe("Application with an external deployment", () => {
  it.effect(
    "creates the app before CI's first deploy, writing no image and deploying nothing",
    () =>
      Effect.gen(function* () {
        const fake = dokploy(blank());
        const news = { ...props, env: { A: "1" }, replicas: 2 };
        const result = yield* reconcile(undefined, news, undefined).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({
          "application.create": 1,
          "application.update": 2,
          "port.create": 1,
        });
        expect(imageWrites(fake)).toBe(0);
        expect(fake.bodies["application.update"]?.[1]).toEqual({
          applicationId: "a1",
          sourceType: "docker",
          autoDeploy: false,
          createEnvFile: false,
          env: "A='1'",
          replicas: 2,
        });
        expect(fake.live()).toMatchObject({ sourceType: "docker", dockerImage: null });
        expect(result).toMatchObject({
          image: null,
          external: { repository: REPO },
          source: { type: "docker" },
          markerValue: created,
        });
        expectNoRollout(result);
        // The next plan sees nothing to do while CI has not deployed.
        expect(yield* diff(result, news, news).pipe(provide(fake))).toBeUndefined();
      }),
  );

  it.effect("avoids the service names Dokploy hides when a stack is named dokploy", () =>
    Effect.gen(function* () {
      const fake = dokploy(blank(), {
        "application.create": () => {
          const [input] = fake.bodies["application.create"] as [{ appName: string }];
          fake.set({ appName: `${input.appName}-abc123` });
          return ok(fake.live());
        },
      });
      const result = yield* reconcile(undefined, props).pipe(
        Effect.provideService(Stack, {
          name: "dokploy",
          stage: "test",
          resources: {},
          bindings: {},
        } as never),
        provide(fake),
      );
      expect(result.appName).not.toMatch(/^dokploy-/);
      expect(imageWrites(fake)).toBe(0);
    }),
  );

  it.effect("writes config for CI's next deploy, leaving its image, and deploys nothing", () =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      const result = yield* reconcile(output, {
        ...props,
        env: { A: "2" },
        replicas: 3,
        ports: [{ published: 30081, target: 80 }],
        stopGracePeriod: "1 second",
        labels: { team: "web" },
      }).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({
        "application.update": 2,
        "port.create": 1,
        "port.delete": 1,
      });
      expect(imageWrites(fake)).toBe(0);
      expect(fake.live()).toMatchObject({ dockerImage: CI_IMAGE, replicas: 3 });
      expect(result).toMatchObject({
        image: CI_IMAGE,
        external: { repository: REPO },
        labelKeys: ["team"],
      });
      expectNoRollout(result);
      expect(result.ports).toMatchObject([{ published: 30081 }]);
    }),
  );

  it.effect("restores a password when a rotation succeeds but the next port write fails", () =>
    Effect.gen(function* () {
      const original = { ...props, source: { ...external, credentials } };
      const fake = dokploy(row(), { "port.create": notFound("port.create", "Service not found") });
      const current = yield* reconcile(output, original).pipe(provide(fake));
      const rotate = {
        ...original,
        source: {
          ...external,
          credentials: { ...credentials, password: Redacted.make("rotated") },
        },
        ports: [...props.ports!, { published: 30081, target: 8080 }],
      };
      const saved = yield* Effect.gen(function* () {
        yield* Effect.flip(reconcile(current, rotate, original));
        const state = yield* yield* State.State;
        const item = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
        return (item as unknown as { attr: ApplicationAttributes }).attr;
      }).pipe(
        provide(fake, {
          Res: {
            status: "updating",
            fqn: "Res",
            logicalId: "Res",
            instanceId: "instance",
            namespace: undefined,
            resourceType: "Dokploy.Application",
            props: rotate,
            attr: current,
            providerVersion: 0,
            bindings: [],
            downstream: [],
          },
        }),
      );
      expect(fake.live().password).toBe("rotated");
      expect(JSON.stringify(saved)).not.toContain("rotated");
      const result = yield* reconcile(saved, original, original).pipe(provide(fake));
      expect(fake.live().password).toBe(CANARY);
      expect(imageWrites(fake)).toBe(0);
      expectNoRollout(result);
      expect(yield* diff(result, original, original).pipe(provide(fake))).toBeUndefined();
    }),
  );

  it.effect("writes credentials without the image, and keeps no password", () =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      const news = { ...props, source: { ...external, credentials } };
      const result = yield* reconcile(output, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: "a1", ...credentials, password: CANARY },
      ]);
      expect(result.source).toEqual({
        type: "docker",
        credentials: {
          registryUrl: credentials.registryUrl,
          username: credentials.username,
          hasPassword: true,
        },
      });
      expect(JSON.stringify(result)).not.toContain(CANARY);
      // The same password writes nothing again.
      yield* reconcile(result, news, news).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.effect.each([
    ["an unfinished managed rollout", { rolloutPending: true, portsPending: true }],
    ["an interrupted create", { rolloutPending: true, neverDeployed: true }],
  ] as const)("deploys nothing for %s, and forgets it", ([, pending]) =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      const result = yield* reconcile({ ...managed, ...pending }, props, undefined).pipe(
        provide(fake),
      );
      expect(written(fake.calls)).toEqual({});
      expect(result).toMatchObject({ external: { repository: REPO } });
      expectNoRollout(result);
    }),
  );

  it.effect("switches a managed image to CI with no write and no deploy", () =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      expect(yield* diff(managed, props, managedProps).pipe(provide(fake))).toEqual({
        action: "update",
      });
      const result = yield* reconcile(managed, props, managedProps).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({});
      expect(result).toMatchObject({ external: { repository: REPO } });
      expectNoRollout(result);
    }),
  );

  it.live("hands back only when the props name an image, then deploys it even unchanged", () =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      const news: ApplicationProps = {
        ...managedProps,
        rollout: { queueTimeout: "10 millis", timeout: "10 millis" },
      };
      expect(yield* diff(output, news).pipe(provide(fake))).toEqual({ action: "update" });
      // CI's image is the declared one, yet it is not taken as this
      // resource's rollout: the reconcile deploys.
      const error = yield* Effect.flip(reconcile(output, news).pipe(provide(fake)));
      expect(error._tag).toMatch(/^Dokploy\.Deployment/);
      expect(written(fake.calls)).toEqual({ "application.deploy": 1 });
    }),
  );

  it.effect("plans nothing when CI changed the image or settings it deployed", () =>
    Effect.gen(function* () {
      const fake = dokploy(row({ dockerImage: `${REPO}:sha-2`, stopGracePeriodSwarm: 1e9 }));
      const settled = { ...output, swarm: { stopGracePeriod: 1e9 } };
      const news = { ...props, stopGracePeriod: "1 second" };
      expect(yield* diff(settled, news, news).pipe(provide(fake))).toBeUndefined();
      const moved = { ...settled, image: `${REPO}:sha-2` };
      expect(yield* diff(moved, news, news).pipe(provide(fake))).toBeUndefined();
      // A change of repository or of a setting is planned.
      const other = { ...news, source: { ...external, repository: "ghcr.io/example/api" } };
      expect(yield* diff(settled, other, news).pipe(provide(fake))).toEqual({ action: "update" });
      expect(yield* diff(settled, { ...news, replicas: 2 }, news).pipe(provide(fake))).toEqual({
        action: "update",
      });
    }),
  );

  it.effect("refuses an image outside the repository before any write, naming no image", () =>
    Effect.gen(function* () {
      const fake = dokploy(row({ dockerImage: FOREIGN }));
      const error = yield* Effect.flip(
        reconcile(output, { ...props, env: { A: "1" } }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ApplicationImageOutsideRepository",
        applicationId: "a1",
        repository: REPO,
      });
      expect(JSON.stringify(error) + error.message).not.toContain(FOREIGN);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("stops when the image leaves the repository before its first write", () =>
    Effect.gen(function* () {
      // The image changes once the reconcile has checked it, before the write.
      const fake = dokploy(row(), {
        "docker.getConfig": () => {
          fake.set({ dockerImage: FOREIGN });
          return ok({});
        },
      });
      const news = { ...props, source: { ...external, credentials } };
      const error = yield* Effect.flip(reconcile(output, news).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationImageOutsideRepository" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("refuses to switch while it manages mounts, writing nothing", () =>
    Effect.gen(function* () {
      const fake = dokploy(row());
      const withMounts: ApplicationAttributes = {
        ...managed,
        mounts: [
          {
            key: "data",
            mountId: "m1",
            type: "volume",
            mountPath: "/data",
            volumeName: "res-instance-abc123-data",
          },
        ],
      };
      const error = yield* Effect.flip(
        reconcile(withMounts, props, managedProps).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ApplicationUnsupported", field: "mounts" });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect("records an image outside the repository as null on refresh", () =>
    Effect.gen(function* () {
      const fake = dokploy(row({ dockerImage: FOREIGN }));
      const result = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: props,
            output,
            bindings: [],
          } as never),
      ).pipe(provide(fake));
      expect(result).toMatchObject({ image: null, external: { repository: REPO } });
      expectNoRollout(result!);
      expect(JSON.stringify(result)).not.toContain(FOREIGN);
    }),
  );

  it.effect("does not record a foreign image when recovering an interrupted create", () =>
    Effect.gen(function* () {
      const base = yield* appNameBase("Res", "instance").pipe(
        Effect.provideService(ResourceContext, {
          logicalId: "Res",
          fqn: "Res",
          instanceId: "instance",
          type: "Dokploy.Application",
        }),
        provide(instance({})),
      );
      const entry = { applicationId: "a1", appName: `${base}-abc123`, name: "web" };
      const fake = dokploy(row({ ...entry, dockerImage: FOREIGN }), {
        "project.one": ok({ environments: [{ environmentId: "e1", applications: [entry] }] }),
      });
      const recovered = yield* Effect.flatMap(
        providerOf<Application>("Dokploy.Application"),
        (provider) =>
          provider.read!({
            id: "Res",
            fqn: "Res",
            instanceId: "instance",
            olds: props,
            output: undefined,
          }),
      ).pipe(provide(fake));
      expect(recovered).toMatchObject({ image: null, external: { repository: REPO } });
      expect(JSON.stringify(recovered)).not.toContain(FOREIGN);
      expect(written(fake.calls)).toEqual({});
    }),
  );

  describe("adoption", () => {
    const byId: ApplicationProps = { ...props, applicationId: "a1", ports: undefined };
    const candidate: ApplicationAttributes = {
      ...output,
      external: undefined,
      ports: [],
      markerValue: undefined,
      adopted: true,
      claimed: false,
    };

    it.effect("writes only the marker and takes nothing CI deployed as its rollout", () =>
      Effect.gen(function* () {
        const fake = dokploy(row({ labelsSwarm: { team: "web" }, ports: [] }));
        const result = yield* reconcile(candidate, byId).pipe(provide(fake));
        expect(written(fake.calls)).toEqual({ "application.update": 1 });
        expect(fake.bodies["application.update"]).toEqual([
          { applicationId: "a1", labelsSwarm: { team: "web", [MARKER_LABEL]: adopted } },
        ]);
        expect(result).toMatchObject({
          claimed: true,
          external: { repository: REPO },
          image: CI_IMAGE,
        });
        expectNoRollout(result);
      }),
    );

    it.effect("disables a live webhook after the marker-only adoption", () =>
      Effect.gen(function* () {
        const fake = dokploy(row({ autoDeploy: true, labelsSwarm: {}, ports: [] }));
        const claimed = yield* reconcile(candidate, byId).pipe(provide(fake));
        expect(fake.live().autoDeploy).toBe(true);
        expect(yield* diff(claimed, byId, byId).pipe(provide(fake))).toEqual({ action: "update" });
        const settled = yield* reconcile(claimed, byId, byId).pipe(provide(fake));
        expect(fake.live().autoDeploy).toBe(false);
        expect(yield* diff(settled, byId, byId).pipe(provide(fake))).toBeUndefined();
        expect(imageWrites(fake)).toBe(0);
        expectNoRollout(settled);
      }),
    );

    it.effect("refuses an app with an image outside the repository before the marker", () =>
      Effect.gen(function* () {
        const live = row({ labelsSwarm: { team: "web" }, ports: [], dockerImage: FOREIGN });
        const fake = dokploy(live);
        const error = yield* Effect.flip(reconcile(candidate, byId).pipe(provide(fake)));
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationImageOutsideRepository" });
        expect(written(fake.calls)).toEqual({});
      }),
    );
  });

  it.effect.each(["queue drain", "service inspection"])(
    "refuses deletion if CI changes repository during %s",
    (when) =>
      Effect.gen(function* () {
        const move = () => {
          fake.set({ dockerImage: FOREIGN });
          return ok([]);
        };
        const fake = dokploy(
          row(),
          when === "queue drain"
            ? { "deployment.queueList": move }
            : {
                "docker.getServiceContainersByAppName": move,
              },
        );
        const error = yield* Effect.flatMap(
          providerOf<Application>("Dokploy.Application"),
          (provider) =>
            provider.delete({
              id: "Res",
              fqn: "Res",
              instanceId: "instance",
              olds: props,
              output,
              session: noteTaker().session,
              bindings: [],
            }),
        ).pipe(provide(fake), Effect.flip);
        expect(error).toMatchObject({ _tag: "Dokploy.ApplicationImageOutsideRepository" });
        expect(written(fake.calls)).toEqual({});
      }),
  );

  it.effect("deletes an app it created, as with a managed image", () =>
    Effect.gen(function* () {
      let deleted = false;
      const fake = dokploy(row(), {
        "application.one": () =>
          deleted ? notFound("application.one", "Service not found") : ok(fake.live()),
        "application.delete": () => {
          deleted = true;
          return ok({ applicationId: "a1", name: "web" });
        },
      });
      yield* Effect.flatMap(providerOf<Application>("Dokploy.Application"), (provider) =>
        provider.delete({
          id: "Res",
          fqn: "Res",
          instanceId: "instance",
          olds: props,
          output,
          session: noteTaker().session,
          bindings: [],
        }),
      ).pipe(provide(fake));
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );
});

const planned = instance({ "tag.all": { status: 200, body: [] } });
const { test } = Test.make({
  providers: providersLayer().pipe(Layer.provideMerge(planned.layer)) as never,
});

describe("declaration", () => {
  test.provider(
    "refuses a repository with user info while the environment waits on another resource",
    (stack) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          stack.plan(
            Effect.gen(function* () {
              const tag = yield* Tag("Team", { name: "alchemy-test-team", color: "#336699" });
              return yield* ApplicationResource("Web", {
                environmentId: tag.tagId,
                source: { ...external, repository: `u:${CANARY}@ghcr.io/example/web` },
              } as never);
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
        expect(error).toMatchObject({
          _tag: "Dokploy.ApplicationInvalidProps",
          field: "source.repository",
        });
        expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
      }),
  );
});
