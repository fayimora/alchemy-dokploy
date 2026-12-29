import { describe, expect, it } from "@effect/vitest";
import { ResourceContext } from "alchemy/ResourceContext";
import { Effect, Redacted } from "effect";
import * as ApplicationApi from "../src/api/application.ts";
import {
  admit,
  checkConfigured,
  checkOwned,
  configure,
  createApplication,
  deleteApplication,
  findIntent,
  intentName,
  markCreated,
  newCreateIntent,
  refusedField,
  type ServiceCreateIntent,
} from "../src/internal/ServiceApplication.ts";
import { MARKER_LABEL, serviceMarker, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { against, refusal, type Reply } from "./fakeDokploy.ts";
import { instance, noteTaker, notFound, provide, stamp } from "./providerHarness.ts";

// A generated Service's application row, as the upload probes read it:
// a new row has the blank `github` source, a nixpacks build and the env
// file on; the Service turns it into a Dockerfile build of the uploaded
// archive with the env file off (`runtime/e2e/application.serviceDetail.configured.json`).

const APP_ID = "a1";
const OWNER = { stack: "test-stack", stage: "test", logicalId: "Api" };
const MARKER = serviceMarker(OWNER, APP_ID);
const ENV = Redacted.make("PORT=3000\nTOKEN=secret-canary");
const PARENT = { environmentId: "e1", organizationId: "org-1", serverId: null };

const ok = (body: unknown): Reply => ({ status: 200, body });

/** The columns `application.one` holds for a row `application.create` just made. */
const blank = (change: Record<string, unknown> = {}) => ({
  applicationId: APP_ID,
  name: "api",
  appName: "api-k2m9xq",
  description: null,
  environmentId: "e1",
  environment: { projectId: "p1", project: { organizationId: "org-1" } },
  serverId: null,
  buildServerId: null,
  applicationStatus: "idle",
  sourceType: "github",
  dropBuildPath: null,
  dockerImage: null,
  customGitUrl: null,
  repository: null,
  githubId: null,
  gitlabId: null,
  giteaId: null,
  bitbucketId: null,
  registryId: null,
  buildRegistryId: null,
  rollbackRegistryId: null,
  buildType: "nixpacks",
  dockerfile: null,
  dockerContextPath: null,
  dockerBuildStage: null,
  publishDirectory: null,
  createEnvFile: true,
  cleanCache: false,
  buildArgs: null,
  buildSecrets: null,
  env: null,
  command: null,
  args: null,
  autoDeploy: true,
  triggerType: "push",
  triggerTags: null,
  isPreviewDeploymentsActive: false,
  rollbackActive: false,
  replicas: 1,
  labelsSwarm: null,
  healthCheckSwarm: null,
  restartPolicySwarm: null,
  placementSwarm: null,
  updateConfigSwarm: null,
  rollbackConfigSwarm: null,
  modeSwarm: null,
  networkSwarm: null,
  stopGracePeriodSwarm: null,
  endpointSpecSwarm: null,
  shmSize: null,
  logDriverSwarm: null,
  ulimitsSwarm: null,
  detachDokployNetwork: false,
  networkIds: [],
  mounts: [],
  ports: [],
  customGitSSHKeyId: null,
  domains: [],
  ...change,
});

/** The row once the Service marked and configured it, after an upload. */
const configured = (change: Record<string, unknown> = {}) =>
  blank({
    sourceType: "drop",
    dropBuildPath: "",
    buildType: "dockerfile",
    dockerfile: "Dockerfile",
    createEnvFile: false,
    autoDeploy: false,
    env: Redacted.value(ENV),
    labelsSwarm: { team: "web", [MARKER_LABEL]: MARKER },
    ...change,
  });

const decode = (row: unknown) =>
  against("application.one", ok(row), ApplicationApi.serviceDetail(APP_ID));

/** `patch.byEntityId` listing one patch per entry, enabled or not. */
const patches = (...enabled: ReadonlyArray<boolean>) =>
  ok(enabled.map((on, index) => ({ patchId: `patch-${index}`, enabled: on })));

/** A fake Dokploy that answers only `patch.byEntityId`, with no patch unless given. */
const patchesOnly = (reply: Reply = patches()) => instance({ "patch.byEntityId": reply });

/**
 * A fake Dokploy holding one application: `application.update` bodies are
 * applied to `row` in order, `application.create` lists it in its
 * environment, and once `application.delete` was sent it is gone unless
 * `survives`.
 */
const stateful = (
  row: Record<string, unknown> | undefined,
  options: {
    readonly create?: Reply;
    readonly listed?: () => ReadonlyArray<Record<string, unknown>>;
    readonly survives?: boolean;
    readonly patches?: Reply;
  } = {},
) => {
  const current = () =>
    Object.assign(
      structuredClone(row ?? {}),
      ...(fake.bodies["application.update"] ?? []).map((body) => {
        const { applicationId: _, ...rest } = body as Record<string, unknown>;
        return rest;
      }),
    );
  const deleted = () => (fake.calls["application.delete"] ?? 0) > 0 && options.survives !== true;
  const created = () => (fake.calls["application.create"] ?? 0) > 0;
  const fake = instance({
    "application.one": () =>
      row === undefined || deleted()
        ? notFound("application.one", "Service not found")
        : ok(current()),
    "application.update": ok(true),
    "application.create":
      options.create ??
      ok({
        applicationId: APP_ID,
        name: row?.name,
        appName: row?.appName,
        description: null,
        environmentId: "e1",
      }),
    "application.delete": ok({ applicationId: APP_ID, name: "api" }),
    "environment.one": ok({
      environmentId: "e1",
      name: "production",
      description: null,
      projectId: "p1",
      isDefault: true,
      env: "",
    }),
    "project.one": () =>
      ok({
        environments: [
          {
            environmentId: "e1",
            applications:
              options.listed?.() ??
              (created() && row !== undefined
                ? [{ applicationId: APP_ID, name: row.name, appName: row.appName }]
                : []),
          },
        ],
      }),
    "patch.byEntityId": options.patches ?? patches(),
    "deployment.all": ok([]),
    "deployment.queueList": ok([]),
    "docker.getConfig": ok({}),
    "docker.getServiceContainersByAppName": ok([]),
    "swarm.getNodeApps": ok([{ ID: "dokploy00000", Name: "dokploy" }]),
  });
  return fake;
};

const WRITES = ["application.create", "application.update", "application.delete"];
const written = (calls: Record<string, number>) =>
  Object.fromEntries(WRITES.flatMap((write) => (calls[write] ? [[write, calls[write]]] : [])));

/** An intent for `Api`, generation `instance`, in `e1`, and the row its create makes. */
const intentAndRow = Effect.gen(function* () {
  const intent = yield* newCreateIntent({
    id: "Api",
    instanceId: "instance",
    environmentId: "e1",
    target: stamp,
  });
  return { intent, row: blank({ name: intentName(intent), appName: `${intent.base}-k2m9xq` }) };
});

const withIntent = <A, E, R>(
  run: (input: {
    readonly intent: ServiceCreateIntent;
    readonly row: ReturnType<typeof blank>;
  }) => Effect.Effect<A, E, R>,
) =>
  // The name base needs the stack and stage; any fake gives them.
  Effect.flatMap(
    intentAndRow.pipe(
      Effect.provideService(ResourceContext, {
        logicalId: "Api",
        fqn: "Api",
        instanceId: "instance",
        type: "Dokploy.Service",
      }),
      provide(instance({})),
    ),
    run,
  );

describe("Service create", () => {
  it.effect(
    "sends one create with a token in the name, then marks the row and keeps its labels",
    () =>
      withIntent(({ intent, row }) =>
        Effect.gen(function* () {
          expect(intent.token).toMatch(/^[0-9a-f]{32}$/);
          expect(intentName(intent)).toBe(`${intent.base} alchemy-attempt-${intent.token}`);
          const fake = stateful({ ...row, labelsSwarm: { team: "web" } });
          const made = yield* createApplication(intent, Effect.void).pipe(provide(fake));
          expect(made.applicationId).toBe(APP_ID);
          expect(fake.bodies["application.create"]).toEqual([
            { name: intentName(intent), appName: intent.base, environmentId: "e1" },
          ]);
          const marked = yield* markCreated(made, intent, OWNER, Effect.void).pipe(provide(fake));
          expect(marked.labelsSwarm).toEqual({ team: "web", [MARKER_LABEL]: MARKER });
          expect(written(fake.calls)).toEqual({ "application.create": 1, "application.update": 1 });
          // Marking again writes nothing.
          yield* markCreated(made, intent, OWNER, Effect.void).pipe(provide(fake));
          expect(written(fake.calls)).toEqual({ "application.create": 1, "application.update": 1 });
        }),
      ),
  );

  it.effect("finds the row of a create whose answer was lost, and sends no second create", () =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        const lost = { status: 502, body: "<html>Bad Gateway</html>" };
        const fake = stateful(row, { create: lost });
        const made = yield* createApplication(intent, Effect.void).pipe(provide(fake));
        expect(made).toMatchObject({ applicationId: APP_ID, name: intentName(intent) });
        expect(written(fake.calls)).toEqual({ "application.create": 1 });
      }),
    ),
  );

  it.effect("fails closed when a lost create left no row with its token", () =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        const fake = stateful(row, {
          create: { status: 502, body: "<html>Bad Gateway</html>" },
          listed: () => [],
        });
        const error = yield* Effect.flip(
          createApplication(intent, Effect.void).pipe(provide(fake)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceCreateUnconfirmed",
          attemptName: intentName(intent),
        });
        expect(written(fake.calls)).toEqual({ "application.create": 1 });
      }),
    ),
  );

  const trpc = (status: number, code: string, message: string): Reply => ({
    status,
    body: { message, code, data: { code, httpStatus: status, path: "application.create" } },
  });

  it.effect.each([
    ["a refused input", refusal("application.create", 400, "Input validation failed")],
    ["a missing environment", refusal("application.create", 404, "Environment not found")],
    ["a missing project", refusal("application.create", 404, "Project not found")],
    [
      "a project of another organization",
      trpc(401, "UNAUTHORIZED", "You are not authorized to access this project"),
    ],
    ["a member with no valid role", trpc(401, "UNAUTHORIZED", "Invalid role")],
    [
      "no access to the project",
      trpc(401, "UNAUTHORIZED", "You don't have access to this project"),
    ],
    [
      "no access to the environment",
      trpc(401, "UNAUTHORIZED", "You don't have access to this environment"),
    ],
    [
      "an instance that builds only on remote servers",
      trpc(401, "UNAUTHORIZED", "You need to use a server to create an application"),
    ],
    ["a taken appName", trpc(409, "CONFLICT", "Application with this 'AppName' already exists")],
  ] satisfies ReadonlyArray<readonly [string, Reply]>)(
    "passes on %s, which Dokploy refuses before the insert",
    ([, refused]) =>
      withIntent(({ intent, row }) =>
        Effect.gen(function* () {
          const fake = stateful(row, { create: refused });
          const error = yield* Effect.flip(
            createApplication(intent, Effect.void).pipe(provide(fake)),
          );
          expect(error._tag).not.toBe("Dokploy.ServiceCreateUnconfirmed");
          expect(fake.calls["project.one"] ?? 0).toBe(1);
          expect(written(fake.calls)).toEqual({ "application.create": 1 });
        }),
      ),
  );

  it.effect.each([
    ["a later failure", refusal("application.create", 400, "Error creating the application")],
    ["a denied member lookup", trpc(401, "UNAUTHORIZED", "Permission denied")],
    ["a 401 whose body a proxy replaced", { status: 401, body: "<html>Unauthorized</html>" }],
    ["a 401 Unauthorized", { status: 401, body: { message: "Unauthorized" } }],
    ["a 403", trpc(403, "FORBIDDEN", "Forbidden")],
    ["a server error", trpc(500, "INTERNAL_SERVER_ERROR", "Failed query")],
  ] satisfies ReadonlyArray<readonly [string, Reply]>)(
    "finds the row of a create answered with %s after the insert",
    ([, answer]) =>
      withIntent(({ intent, row }) =>
        Effect.gen(function* () {
          const fake = stateful(row, { create: answer });
          const made = yield* createApplication(intent, Effect.void).pipe(provide(fake));
          expect(made).toMatchObject({ applicationId: APP_ID, name: intentName(intent) });
          expect(written(fake.calls)).toEqual({ "application.create": 1 });
          const none = stateful(row, { create: answer, listed: () => [] });
          expect(
            yield* Effect.flip(createApplication(intent, Effect.void).pipe(provide(none))),
          ).toMatchObject({
            _tag: "Dokploy.ServiceCreateUnconfirmed",
          });
          expect(written(none.calls)).toEqual({ "application.create": 1 });
        }),
      ),
  );

  it.effect("sends no create when a row already holds the token, and refuses several", () =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        const entry = { applicationId: APP_ID, name: row.name, appName: row.appName };
        const once = stateful(row, { listed: () => [entry] });
        const error = yield* Effect.flip(
          createApplication(intent, Effect.void).pipe(provide(once)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipAmbiguous",
          applicationIds: [APP_ID],
        });
        expect(written(once.calls)).toEqual({});
        const twice = stateful(row, {
          listed: () => [
            entry,
            { ...entry, applicationId: "a2", appName: `${intent.base}-zz9zz9` },
          ],
        });
        expect(yield* Effect.flip(findIntent(intent).pipe(provide(twice)))).toMatchObject({
          _tag: "Dokploy.ServiceOwnershipAmbiguous",
          applicationIds: [APP_ID, "a2"],
        });
        // A namesake without the generated name pattern holds no token.
        const namesake = stateful(row, { listed: () => [{ ...entry, appName: "api-other" }] });
        expect(yield* findIntent(intent).pipe(provide(namesake))).toBe(undefined);
      }),
    ),
  );

  it.effect.each([
    ["another environment", { environmentId: "e2" }, "environmentId"],
    [
      "another organization",
      { environment: { projectId: "p1", project: { organizationId: "org-2" } } },
      "organizationId",
    ],
    ["another server", { serverId: "s1" }, "serverId"],
    ["another name", { name: "api" }, "name"],
    ["a source", { sourceType: "drop" }, "sourceType"],
    ["a mount", { mounts: [{ mountId: "m1" }] }, "mounts"],
  ] as const)("marks no row with %s", ([, change, field]) =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        const fake = stateful({ ...row, ...change });
        const error = yield* Effect.flip(
          markCreated(
            { applicationId: APP_ID, appName: row.appName },
            intent,
            OWNER,
            Effect.void,
          ).pipe(provide(fake)),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceUnsupported", field });
        expect(written(fake.calls)).toEqual({});
      }),
    ),
  );

  it.effect("marks no row that carries any marker", () =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        for (const value of [workloadMarker(OWNER, "created", APP_ID), "something"]) {
          const fake = stateful({ ...row, labelsSwarm: { [MARKER_LABEL]: value } });
          const error = yield* Effect.flip(
            markCreated(
              { applicationId: APP_ID, appName: row.appName },
              intent,
              OWNER,
              Effect.void,
            ).pipe(provide(fake)),
          );
          expect(error).toMatchObject({ _tag: "Dokploy.ServiceOwnershipChanged" });
          expect(written(fake.calls)).toEqual({});
        }
      }),
    ),
  );
});

describe("Service ownership", () => {
  it.effect("owns only a row with its own Service marker", () =>
    Effect.gen(function* () {
      yield* checkOwned(yield* decode(configured()), OWNER, PARENT);
      const marked = (value: string) =>
        Effect.flatMap(decode(configured({ labelsSwarm: { [MARKER_LABEL]: value } })), (detail) =>
          Effect.flip(checkOwned(detail, OWNER, PARENT)),
        );
      expect(yield* marked(serviceMarker({ ...OWNER, stage: "prod" }, APP_ID))).toMatchObject({
        _tag: "Dokploy.ServiceOwnedElsewhere",
        owner: "test-stack/prod/Api",
      });
      for (const value of [
        workloadMarker(OWNER, "created", APP_ID),
        serviceMarker(OWNER, "a0"),
        "alchemy-service/v2/created/test-stack/test/Api/a1",
      ]) {
        expect(yield* marked(value)).toMatchObject({ _tag: "Dokploy.ServiceOwnershipChanged" });
      }
    }),
  );

  it.effect("owns a row only on the server it was created on", () =>
    Effect.gen(function* () {
      const onServer = { ...PARENT, serverId: "s1" };
      yield* checkOwned(yield* decode(configured({ serverId: "s1" })), OWNER, onServer);
      // Moved off the server, onto it, or to another one, as a transfer does.
      for (const [serverId, parent] of [
        [null, onServer],
        ["s1", PARENT],
        ["s2", onServer],
      ] as const) {
        const detail = yield* decode(configured({ serverId }));
        expect(yield* Effect.flip(checkOwned(detail, OWNER, parent))).toMatchObject({
          _tag: "Dokploy.ServiceMoved",
          applicationId: APP_ID,
          part: "server",
        });
      }
    }),
  );
});

describe("Service admission", () => {
  it.effect(
    "admits a new blank row and an uploaded one, with labels and cleanCache it does not own",
    () =>
      Effect.gen(function* () {
        expect(refusedField(yield* decode(blank()))).toBe(undefined);
        expect(
          refusedField(yield* decode(configured({ shmSize: null, logDriverSwarm: null }))),
        ).toBe(undefined);
        expect(refusedField(yield* decode(configured({ cleanCache: true })))).toBe(undefined);
        expect(refusedField(yield* decode(configured({ dropBuildPath: null })))).toBe(undefined);
        yield* admit(yield* decode(configured())).pipe(provide(patchesOnly(patches(false))));
      }),
  );

  it.effect("refuses an enabled file patch, which Dokploy applies to the upload", () =>
    Effect.gen(function* () {
      const detail = yield* decode(configured());
      expect(
        yield* Effect.flip(admit(detail).pipe(provide(patchesOnly(patches(false, true))))),
      ).toMatchObject({ _tag: "Dokploy.ServiceUnsupported", field: "patches" });
    }),
  );

  it.effect.each([
    ["buildServerId", { buildServerId: "s1" }],
    ["sourceType", { sourceType: "docker" }],
    ["dropBuildPath", { dropBuildPath: "bundle" }],
    ["source (Docker image)", { dockerImage: "nginx" }, "source"],
    ["source (custom Git URL)", { customGitUrl: "https://example.invalid/repo.git" }, "source"],
    ["source (repository name)", { repository: "repo" }, "source"],
    ["source (GitHub connection)", { githubId: "gh1" }, "source"],
    ["source (Gitea connection)", { giteaId: "g1" }, "source"],
    ["registry (push registry)", { registryId: "r1" }, "registry"],
    ["registry (rollback registry)", { rollbackRegistryId: "r1" }, "registry"],
    ["rollbackActive", { rollbackActive: true }],
    ["buildArgs", { buildArgs: "A=1" }],
    ["buildSecrets", { buildSecrets: "S=1" }],
    ["command", { command: "node other.js" }],
    ["args", { args: ["--inspect"] }],
    ["isPreviewDeploymentsActive", { isPreviewDeploymentsActive: true }],
    ["swarm (log driver)", { logDriverSwarm: { Name: "none" } }, "swarm"],
    ["mounts (shared memory)", { shmSize: "67108864" }, "mounts"],
    ["swarm (health check)", { healthCheckSwarm: { Test: ["CMD", "true"] } }, "swarm"],
    [
      "swarm (update config)",
      { updateConfigSwarm: { Parallelism: 1, Order: "stop-first" } },
      "swarm",
    ],
    ["swarm (endpoint spec)", { endpointSpecSwarm: { Mode: "dnsrr" } }, "swarm"],
    ["labelsSwarm", { labelsSwarm: { "run.alchemy.service.bundle": "forged" } }],
    ["network (custom network)", { networkIds: ["n1"] }, "network"],
    ["network (detached Dokploy network)", { detachDokployNetwork: true }, "network"],
    ["mounts", { mounts: [{ mountId: "m1" }] }],
    ["ports", { ports: [{ portId: "p1" }] }],
  ] as const)("refuses %s", ([title, change, field = title]) =>
    Effect.gen(function* () {
      const detail = yield* decode(configured(change));
      expect(yield* Effect.flip(admit(detail).pipe(provide(patchesOnly())))).toMatchObject({
        _tag: "Dokploy.ServiceUnsupported",
        applicationId: APP_ID,
        field,
      });
    }),
  );
});

describe("Service build settings", () => {
  it.effect("writes every owned setting in one update, then nothing while they hold", () =>
    Effect.gen(function* () {
      const fake = stateful(blank({ labelsSwarm: { [MARKER_LABEL]: MARKER } }));
      const read = ApplicationApi.serviceDetail(APP_ID).pipe(provide(fake));
      expect(yield* configure(yield* read, ENV).pipe(provide(fake))).toBe(true);
      expect(fake.bodies["application.update"]).toEqual([
        {
          applicationId: APP_ID,
          buildType: "dockerfile",
          dockerfile: "Dockerfile",
          createEnvFile: false,
          autoDeploy: false,
          env: Redacted.value(ENV),
        },
      ]);
      const after = yield* read;
      yield* checkConfigured(after, ENV, OWNER, PARENT, "send").pipe(provide(fake));
      expect(yield* configure(after, ENV).pipe(provide(fake))).toBe(false);
      expect(written(fake.calls)).toEqual({ "application.update": 1 });
    }),
  );

  it.effect("turns an env file someone turned on off again, with the env, before an upload", () =>
    Effect.gen(function* () {
      const fake = stateful(configured({ createEnvFile: true, replicas: 2 }));
      const detail = yield* ApplicationApi.serviceDetail(APP_ID).pipe(provide(fake));
      yield* configure(detail, ENV).pipe(provide(fake));
      expect(fake.bodies["application.update"]).toEqual([
        { applicationId: APP_ID, createEnvFile: false, replicas: 1 },
      ]);
    }),
  );

  it.effect("writes nothing while a file patch is enabled", () =>
    Effect.gen(function* () {
      const fake = stateful(blank({ labelsSwarm: { [MARKER_LABEL]: MARKER } }), {
        patches: patches(true),
      });
      const detail = yield* ApplicationApi.serviceDetail(APP_ID).pipe(provide(fake));
      expect(yield* Effect.flip(configure(detail, ENV).pipe(provide(fake)))).toMatchObject({
        _tag: "Dokploy.ServiceUnsupported",
        field: "patches",
      });
      expect(written(fake.calls)).toEqual({});
    }),
  );

  it.effect.each(["send", "success"] as const)(
    "refuses a file patch enabled since the settings were written, at %s",
    (at) =>
      Effect.gen(function* () {
        const detail = yield* decode(configured());
        yield* checkConfigured(detail, ENV, OWNER, PARENT, at).pipe(provide(patchesOnly()));
        expect(
          yield* Effect.flip(
            checkConfigured(detail, ENV, OWNER, PARENT, at).pipe(
              provide(patchesOnly(patches(true))),
            ),
          ),
        ).toMatchObject({ _tag: "Dokploy.ServiceConfigChanged", at });
      }),
  );

  it.effect.each([
    ["the env", { env: "PORT=3000" }, "Dokploy.ServiceConfigChanged"],
    ["the env file", { createEnvFile: true }, "Dokploy.ServiceConfigChanged"],
    ["the build type", { buildType: "nixpacks" }, "Dokploy.ServiceConfigChanged"],
    ["the context path", { dockerContextPath: "app" }, "Dokploy.ServiceConfigChanged"],
    ["automatic deploys", { autoDeploy: true }, "Dokploy.ServiceConfigChanged"],
    ["a refused setting", { buildArgs: "A=1" }, "Dokploy.ServiceConfigChanged"],
    ["the marker", { labelsSwarm: { team: "web" } }, "Dokploy.ServiceOwnershipChanged"],
  ] as const)("refuses to upload after another writer changed %s", ([, change, tag]) =>
    Effect.gen(function* () {
      const detail = yield* decode(configured(change));
      expect(
        yield* Effect.flip(
          checkConfigured(detail, ENV, OWNER, PARENT, "send").pipe(provide(patchesOnly())),
        ),
      ).toMatchObject({ _tag: tag });
    }),
  );
});

describe("Service delete", () => {
  const remove = (fake: ReturnType<typeof stateful>, intent?: ServiceCreateIntent) =>
    deleteApplication({
      applicationId: APP_ID,
      owner: OWNER,
      target: stamp,
      environmentId: "e1",
      ...(intent === undefined ? {} : { intent }),
      session: noteTaker().session,
    }).pipe(provide(fake));

  it.effect("deletes its own row once, after a drain, and confirms it is gone", () =>
    Effect.gen(function* () {
      const fake = stateful(configured());
      yield* remove(fake);
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
      expect(fake.calls["deployment.queueList"]).toBeGreaterThan(0);
      // Gone already: nothing to do.
      yield* remove(fake);
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );

  it.effect("deletes nothing that is not its own", () =>
    Effect.gen(function* () {
      for (const labels of [
        null,
        { [MARKER_LABEL]: workloadMarker(OWNER, "created", APP_ID) },
        { [MARKER_LABEL]: serviceMarker({ ...OWNER, logicalId: "Other" }, APP_ID) },
      ]) {
        const fake = stateful(configured({ labelsSwarm: labels }));
        const error = yield* Effect.flip(remove(fake));
        expect(error._tag).toMatch(/^Dokploy\.Service(OwnershipChanged|OwnedElsewhere)$/);
        expect(written(fake.calls)).toEqual({});
      }
    }),
  );

  it.effect("deletes the unmarked row of an interrupted create only by its intent's name", () =>
    withIntent(({ intent, row }) =>
      Effect.gen(function* () {
        const fake = stateful(row);
        expect((yield* Effect.flip(remove(fake)))._tag).toBe("Dokploy.ServiceOwnershipChanged");
        yield* remove(fake, intent);
        expect(written(fake.calls)).toEqual({ "application.delete": 1 });
        const namesake = stateful({ ...row, name: "api" });
        expect((yield* Effect.flip(remove(namesake, intent)))._tag).toBe(
          "Dokploy.ServiceOwnershipChanged",
        );
        expect(written(namesake.calls)).toEqual({});
      }),
    ),
  );

  it.effect("deletes nothing while a domain routes to it, which Dokploy would delete too", () =>
    Effect.gen(function* () {
      const domain = { domainId: "dom-1", host: "api.alchemy-test.invalid", https: false };
      const fake = stateful(
        configured({
          domains: [
            { ...domain, certificateType: "none" },
            { ...domain, domainId: "dom-2", certificateType: "none" },
          ],
        }),
      );
      const error = yield* Effect.flip(remove(fake));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceHasDomains",
        applicationId: APP_ID,
        count: 2,
      });
      expect(error.message).toContain("2 domains");
      expect(written(fake.calls)).toEqual({});
      expect(fake.calls["deployment.queueList"]).toBeGreaterThan(0);
    }),
  );

  it.effect("fails when the row still reads back after its delete", () =>
    Effect.gen(function* () {
      const fake = stateful(configured(), { survives: true });
      expect(yield* Effect.flip(remove(fake))).toMatchObject({
        _tag: "Dokploy.ServiceDeleteUnconfirmed",
        applicationId: APP_ID,
      });
      expect(written(fake.calls)).toEqual({ "application.delete": 1 });
    }),
  );
});
