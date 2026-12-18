import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import { expect } from "@effect/vitest";
import type { Input } from "alchemy/Input";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted, Schedule } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as GitProviderApi from "../../src/api/gitProvider.ts";
import * as SshKeyApi from "../../src/api/sshKey.ts";
import {
  Application,
  type ApplicationAttributes,
  type ApplicationProps,
} from "../../src/Application.ts";
import { GiteaConnection, GiteaConnectionProvider } from "../../src/GiteaConnection.ts";
import { readInventory } from "../../src/internal/References.ts";
import { Project } from "../../src/Project.ts";
import { providers, Providers } from "../../src/Providers.ts";
import { Registry, RegistryProvider } from "../../src/Registry.ts";
import { SshKey, SshKeyProvider } from "../../src/SshKey.ts";
import { leftoverConnections, type RecordedConnection } from "./gitConnectionLeftovers.ts";
import {
  createRepository,
  createToken,
  dataVolumeOf,
  Gitea,
  giteaApi,
  giteaKeys,
  GITEA_USER,
  internalUrlOf,
  sshUrlOf,
  startGitea,
} from "./gitea.ts";
import { guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import {
  awaitRegistry,
  createRegistryRow,
  REGISTRY_URL,
  REGISTRY_USER,
  registryPassword,
  RegistryService,
  removeRegistryRow,
  removeRegistryVolumes,
} from "./registry.ts";
import { leftoverKeys } from "./sourceKeyLeftovers.ts";

// Application sources against the registry and Gitea fixtures, one at a
// time, since both publish 30081: a private pull with the application's own
// credentials, a build pushed to a registry, a Gitea source through a
// connection and a Git source over SSH with a generated key.

/** The Dokploy providers with SshKey and GiteaConnection added, and Registry lookups. */
const withSources = Layer.effect(
  Providers,
  Effect.gen(function* () {
    const base = yield* Providers;
    const own = yield* Provider.collection([SshKey, GiteaConnection]);
    const all = { ...base.providers, ...own.providers };
    return { ...base, get: ((type: string) => all[type]) as typeof base.get, providers: all };
  }),
).pipe(
  Layer.provide(Layer.mergeAll(SshKeyProvider(), GiteaConnectionProvider())),
  Layer.provideMerge(RegistryProvider()),
  Layer.provideMerge(providers()),
);

const { test } = liveTest({ providers: withSources as never });

const rollout = { queueTimeout: "2 minutes", timeout: "8 minutes", settle: "3 seconds" } as const;
const WHOAMI = "traefik/whoami:v1.11";
const SEED_REPO = `${TEST_PREFIX}seed/whoami`;
const PRIVATE_IMAGE = `${REGISTRY_URL}/${SEED_REPO}:v1.11`;

/** The body `http://127.0.0.1:<port>/` answers with once it holds `text`, within a minute. */
const answers = (port: number, text: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.text();
  }).pipe(
    Effect.flatMap((body) => (body.includes(text) ? Effect.succeed(body) : Effect.fail(body))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );

/** The application `Web` in `environmentId`, from `source`, published on 30080. */
const web = (environmentId: Input<string>, source: Input<ApplicationProps["source"]>) =>
  Application("Web", {
    name: `${TEST_PREFIX}sources-web`,
    environmentId,
    source,
    ports: [{ published: 30080, target: 80 }],
    rollout,
  });

/** The image the application's Swarm service runs. */
const imageOf = (app: ApplicationAttributes) =>
  DockerApi.resolveService(
    {
      applicationId: app.applicationId,
      appName: app.appName,
      serviceId: app.serviceId,
      neverDeployed: false,
    },
    DockerApi.LOCAL,
  ).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Found" ? Effect.succeed(resolved.service.image) : Effect.fail(resolved),
    ),
  );

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

interface RegistryInit {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array<ArrayBuffer>;
}

/** One request to the registry fixture, at a `/v2/` path or an upload URL it gave. */
const toRegistry = (password: Redacted.Redacted<string>, path: string, init: RegistryInit = {}) => {
  const credential = Buffer.from(`${REGISTRY_USER}:${Redacted.value(password)}`);
  return fetch(path.startsWith("http") ? path : `http://${REGISTRY_URL}/v2/${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Basic ${credential.toString("base64")}`, ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
};

interface Manifests {
  readonly manifests: ReadonlyArray<{
    readonly digest: string;
    readonly mediaType: string;
    readonly platform?: { readonly os?: string; readonly architecture?: string };
  }>;
}

/**
 * Copy whoami from Docker Hub into the registry fixture under
 * {@link SEED_REPO}, for linux/amd64 and linux/arm64, through the
 * registry's HTTP API, so a pull does not depend on a Dokploy push.
 */
const seedRegistry = (password: Redacted.Redacted<string>) =>
  Effect.tryPromise(async () => {
    const auth = await fetch(
      "https://auth.docker.io/token?service=registry.docker.io&scope=repository:traefik/whoami:pull",
      { signal: AbortSignal.timeout(30_000) },
    );
    const { token } = (await auth.json()) as { token: string };
    const hub = async (path: string, accept = MANIFEST_TYPES) => {
      const response = await fetch(`https://registry-1.docker.io/v2/traefik/whoami/${path}`, {
        headers: { authorization: `Bearer ${token}`, accept },
        signal: AbortSignal.timeout(120_000),
      });
      if (!response.ok) throw new Error(`Docker Hub answered ${response.status}`);
      return {
        type: response.headers.get("content-type") ?? "",
        body: new Uint8Array(await response.arrayBuffer()),
      };
    };
    const pushBlob = async (digest: string) => {
      const blobPath = `${SEED_REPO}/blobs/${digest}`;
      if ((await toRegistry(password, blobPath, { method: "HEAD" })).status === 200) return;
      const blob = await hub(`blobs/${digest}`, "*/*");
      const started = await toRegistry(password, `${SEED_REPO}/blobs/uploads/`, {
        method: "POST",
      });
      const location = started.headers.get("location") ?? "";
      const target = location.startsWith("http") ? location : `http://${REGISTRY_URL}${location}`;
      const separator = target.includes("?") ? "&" : "?";
      const put = await toRegistry(
        password,
        `${target}${separator}digest=${encodeURIComponent(digest)}`,
        { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: blob.body },
      );
      if (put.status !== 201) throw new Error(`pushing a blob answered ${put.status}`);
    };
    const pushManifest = async (reference: string, type: string, body: Uint8Array<ArrayBuffer>) => {
      const put = await toRegistry(password, `${SEED_REPO}/manifests/${reference}`, {
        method: "PUT",
        headers: { "content-type": type },
        body,
      });
      if (put.status !== 201) throw new Error(`pushing a manifest answered ${put.status}`);
    };
    const index = await hub("manifests/v1.11");
    const parsed = JSON.parse(new TextDecoder().decode(index.body)) as Manifests;
    const wanted = parsed.manifests.filter(
      (item) =>
        item.platform?.os === "linux" &&
        (item.platform.architecture === "amd64" || item.platform.architecture === "arm64"),
    );
    for (const item of wanted) {
      const manifest = await hub(`manifests/${item.digest}`);
      const body = JSON.parse(new TextDecoder().decode(manifest.body)) as {
        config: { digest: string };
        layers: ReadonlyArray<{ digest: string }>;
      };
      for (const digest of [body.config.digest, ...body.layers.map((layer) => layer.digest)]) {
        await pushBlob(digest);
      }
      await pushManifest(item.digest, item.mediaType, manifest.body);
    }
    await pushManifest(
      "v1.11",
      index.type,
      new TextEncoder().encode(JSON.stringify({ ...parsed, manifests: wanted })),
    );
  });

/** The repositories the registry fixture holds. */
const catalog = (password: Redacted.Redacted<string>) =>
  Effect.tryPromise(async () => {
    const answer = await toRegistry(password, "_catalog");
    return ((await answer.json()) as { repositories: ReadonlyArray<string> }).repositories;
  });

test.provider(
  "pulls a private image with the application's own credentials, then pushes a build to a registry",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const password = registryPassword();
      const left: { readonly rows: Array<string>; volumes: ReadonlyArray<string> } = {
        rows: [],
        volumes: [],
      };
      const base = Effect.gen(function* () {
        const project = yield* Project("SourcesProject", {
          name: `${TEST_PREFIX}sources-project`,
        });
        const registry = yield* RegistryService(project.defaultEnvironmentId, password);
        return { project, registry };
      });
      const withApp = (source: ApplicationProps["source"]) =>
        Effect.gen(function* () {
          const { project } = yield* base;
          return yield* web(project.defaultEnvironmentId, source);
        });
      yield* Effect.gen(function* () {
        const { registry } = yield* stack.deploy(base);
        left.volumes = registry.volumes;
        yield* awaitRegistry(password);
        yield* seedRegistry(password);

        // A registry row on the same host, removed, logs the server out of
        // it, so only the application's own credentials make the pull work.
        const twin = yield* createRegistryRow(password);
        left.rows.push(twin.registryId);
        yield* removeRegistryRow(twin.registryId);

        const credentials = { registryUrl: REGISTRY_URL, username: REGISTRY_USER, password };
        const pulled = yield* stack.deploy(
          withApp({ type: "docker", image: PRIVATE_IMAGE, credentials }),
        );
        expect(pulled).toMatchObject({
          image: PRIVATE_IMAGE,
          source: {
            type: "docker",
            credentials: { registryUrl: REGISTRY_URL, username: REGISTRY_USER, hasPassword: true },
          },
        });
        expect(JSON.stringify(pulled)).not.toContain(Redacted.value(password));
        expect(yield* answers(30080, "Hostname")).toContain("Hostname");
        expect(yield* imageOf(pulled)).toBe(PRIVATE_IMAGE);
        expect(yield* ApplicationApi.one(pulled.applicationId)).toMatchObject({
          autoDeploy: false,
        });

        // A static build pushed to a looked-up registry runs from there, and
        // the switch clears the pull credentials.
        const row = yield* createRegistryRow(password);
        left.rows.push(row.registryId);
        const pushed = yield* stack.deploy(
          Effect.gen(function* () {
            const { project } = yield* base;
            const target = Registry.lookup({ registryId: row.registryId });
            return yield* web(project.defaultEnvironmentId, {
              type: "git",
              url: "https://github.com/mdn/beginner-html-site.git",
              branch: "main",
              build: { type: "static" },
              push: target,
            });
          }),
        );
        expect(pushed.source).toMatchObject({ type: "git", registryId: row.registryId });
        expect(yield* imageOf(pushed)).toBe(
          `${REGISTRY_URL}/${REGISTRY_USER}/${pushed.appName}:latest`,
        );
        expect(yield* catalog(password)).toContain(`${REGISTRY_USER}/${pushed.appName}`);
        expect(yield* answers(30080, "Mozilla is cool")).toContain("My test page");
        expect(yield* ApplicationApi.one(pushed.applicationId)).toMatchObject({
          username: null,
          registryUrl: null,
          hasPassword: false,
          registryId: row.registryId,
          autoDeploy: false,
        });

        // Back to a public image, which clears the push registry.
        yield* stack.deploy(withApp({ type: "docker", image: WHOAMI }));
        expect(yield* ApplicationApi.one(pushed.applicationId)).toMatchObject({
          sourceType: "docker",
          registryId: null,
        });
        yield* stack.destroy();
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* stack.destroy().pipe(Effect.ignore);
            for (const registryId of left.rows) {
              yield* removeRegistryRow(registryId).pipe(Effect.ignore);
            }
            yield* removeRegistryVolumes(left.volumes);
          }),
        ),
      );
    }),
  { timeout: 1_200_000 },
);

/** What the Gitea test made that its stack's destroy may leave. */
interface GiteaLeft {
  gitea?: string;
  readonly connections: Array<RecordedConnection>;
  readonly keys: Map<string, string>;
}

/**
 * Remove what the Gitea test leaves after its stack is destroyed: a
 * connection or key this run recorded that still holds the marker
 * recorded and that nothing uses, by one fresh inventory, then Gitea's
 * data volume. When the inventory cannot be read, both stay.
 */
const removeGiteaLeft = (stack: ScratchStack, left: GiteaLeft) =>
  Effect.gen(function* () {
    yield* stack.destroy().pipe(Effect.ignore);
    if (left.connections.length > 0 || left.keys.size > 0) {
      const rows = yield* GitProviderApi.all().pipe(Effect.orElseSucceed(() => []));
      const keys = yield* SshKeyApi.all().pipe(Effect.orElseSucceed(() => []));
      const inventory = yield* readInventory().pipe(Effect.orElseSucceed(() => undefined));
      if (inventory !== undefined) {
        for (const { gitProviderId } of leftoverConnections(rows, left.connections, inventory)) {
          yield* GitProviderApi.remove(gitProviderId).pipe(Effect.ignore);
        }
        for (const { sshKeyId } of leftoverKeys(keys, left.keys, inventory)) {
          yield* SshKeyApi.remove(sshKeyId).pipe(Effect.ignore);
        }
      }
    }
    if (left.gitea !== undefined) {
      yield* DokployDockerVolume.removeDockerVolume({ volumeName: dataVolumeOf(left.gitea) }).pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }),
        Effect.ignore,
      );
    }
  });

/** A Dockerfile whose whoami answers `Name: <marker>`. */
const dockerfile = (marker: string) => `FROM traefik/whoami:v1.11\nENV WHOAMI_NAME=${marker}\n`;

test.provider(
  "builds from Gitea through a connection, then over SSH with a key, destroying each one it leaves",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const keys = giteaKeys();
      const left: GiteaLeft = { connections: [], keys: new Map() };
      const build = { type: "dockerfile" } as const;
      const base = Effect.gen(function* () {
        const project = yield* Project("SourcesProject", {
          name: `${TEST_PREFIX}sources-project`,
        });
        const gitea = yield* Gitea(project.defaultEnvironmentId, keys);
        return { project, gitea };
      });
      const key = SshKey("Deploy", { name: `${TEST_PREFIX}sources-key` });
      yield* Effect.gen(function* () {
        const { gitea } = yield* stack.deploy(base);
        left.gitea = gitea.appName;
        yield* startGitea(keys);
        const overHttp = `${TEST_PREFIX}over-http`;
        const overSsh = `${TEST_PREFIX}over-ssh`;
        yield* createRepository(keys, overHttp, { Dockerfile: dockerfile(overHttp) });
        yield* createRepository(keys, overSsh, { Dockerfile: dockerfile(overSsh) });
        const token = yield* createToken(keys, `${TEST_PREFIX}token`);

        const viaGitea = yield* stack.deploy(
          Effect.gen(function* () {
            const { project } = yield* base;
            const connection = yield* GiteaConnection("Git", {
              url: "https://alchemy-test-gitea.invalid",
              internalUrl: internalUrlOf(keys),
              accessToken: token,
            });
            const deployKey = yield* key;
            const app = yield* web(project.defaultEnvironmentId, {
              type: "gitea",
              giteaId: connection.giteaId,
              owner: GITEA_USER,
              repository: overHttp,
              branch: "main",
              build,
            });
            return { connection, deployKey, app };
          }),
        );
        const { connection, deployKey, app } = viaGitea;
        left.connections.push({
          gitProviderId: connection.gitProviderId,
          markerValue: connection.markerValue!,
        });
        left.keys.set(deployKey.sshKeyId, deployKey.markerValue!);
        expect(app.source).toMatchObject({ type: "gitea", giteaId: connection.giteaId });
        expect(yield* ApplicationApi.one(app.applicationId)).toMatchObject({ autoDeploy: false });
        expect(yield* answers(30080, `Name: ${overHttp}`)).toContain("Hostname");

        // Gitea takes the generated key as a read-only deploy key.
        const added = yield* giteaApi(keys, "POST", `/repos/${GITEA_USER}/${overSsh}/keys`, {
          title: `${TEST_PREFIX}deploy`,
          key: deployKey.publicKey,
          read_only: true,
        });
        expect(added.status).toBe(201);

        // Over SSH with the key; the connection, no longer used, goes in the same deploy.
        const viaSsh = yield* stack.deploy(
          Effect.gen(function* () {
            const { project } = yield* base;
            const { sshKeyId } = yield* key;
            return yield* web(project.defaultEnvironmentId, {
              type: "git",
              url: sshUrlOf(keys, overSsh),
              sshKeyId,
              branch: "main",
              build,
            });
          }),
        );
        expect(viaSsh.source).toMatchObject({
          type: "git",
          url: sshUrlOf(keys, overSsh),
          sshKeyId: deployKey.sshKeyId,
        });
        expect(yield* answers(30080, `Name: ${overSsh}`)).toContain("Hostname");
        expect(yield* ApplicationApi.one(app.applicationId)).toMatchObject({
          sourceType: "git",
          giteaId: null,
          customGitSSHKeyId: deployKey.sshKeyId,
          autoDeploy: false,
        });
        const goneConnection = yield* Effect.flip(GitProviderApi.oneGitea(connection.giteaId));
        expect(goneConnection).toMatchObject({ _tag: "Dokploy.GitConnectionNotFound" });

        // Back to a public image; the key, no longer used, goes in the same deploy.
        yield* stack.deploy(
          Effect.gen(function* () {
            const { project } = yield* base;
            return yield* web(project.defaultEnvironmentId, { type: "docker", image: WHOAMI });
          }),
        );
        expect(yield* ApplicationApi.one(app.applicationId)).toMatchObject({
          sourceType: "docker",
          customGitSSHKeyId: null,
        });
        const listed = yield* SshKeyApi.all();
        expect(listed.map((row) => row.sshKeyId)).not.toContain(deployKey.sshKeyId);
        yield* stack.destroy();
      }).pipe(Effect.ensuring(removeGiteaLeft(stack, left)));
    }),
  { timeout: 1_200_000 },
);
