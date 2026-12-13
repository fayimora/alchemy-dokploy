import { describe, expect, it } from "@effect/vitest";
import { Unowned } from "alchemy/AdoptPolicy";
import {
  Artifacts,
  ArtifactStore,
  createArtifactStore,
  makeScopedArtifacts,
} from "alchemy/Artifacts";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Deferred, Effect, Layer } from "effect";
import { stringify } from "yaml";
import {
  canonicalHost,
  canonicalPath,
  desiredDomain,
  Domain,
  findConflict,
  DomainProvider,
  type DomainAttributes,
  type DomainProps,
} from "../src/Domain.ts";
import { withMiddlewareLock } from "../src/internal/ApplicationMiddleware.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { ok, recordingDokploy, stamp, type Route } from "./recordingDokploy.ts";

/** The application `a1` on the Dokploy host, as a domain write reads it. */
const hostApplication = { applicationId: "a1", appName: "web-abc123", serverId: null };

/** A fake Dokploy where `a1` runs on the Dokploy host, plus `routes`. */
const instance = (routes: Record<string, Route>) =>
  recordingDokploy({ "application.one": ok(hostApplication), ...routes });

type Fake = ReturnType<typeof instance>;

const providersLayer = () =>
  Layer.effect(Providers, Provider.collection([Domain])).pipe(
    Layer.provide(DomainProvider()),
    Layer.provideMerge(Target.layer),
  );

/** State rows of the test stack and stage, by fqn. */
type Rows = Record<string, unknown>;

/** Run as the engine runs one deploy plan and its apply: with a fresh artifact store. */
const provide =
  (fake: Fake, rows: Rows = {}, resources: Record<string, Partial<ResourceLike>> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const store = createArtifactStore();
    return effect.pipe(
      Effect.provideService(Artifacts, makeScopedArtifacts(store, "Res")),
      Effect.provideService(ArtifactStore, store),
      Effect.provide(providersLayer().pipe(Layer.provideMerge(fake.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      Effect.provideService(Stack, { name: "test-stack", resources } as never),
      Effect.provideService(Stage, "test"),
    );
  };

const provider = Effect.map(
  Providers,
  (collection) => collection.get<Domain>("Dokploy.Domain") as ProviderService<Domain>,
);

/** A domain row as Dokploy returns it, from the recorded update. */
const row = (change: Partial<Record<string, unknown>> = {}) => ({
  ...(fixtureReply("deploy/domain.update").body as Record<string, unknown>),
  domainId: "d1",
  applicationId: "a1",
  host: "alchemy-test-a.invalid",
  ...change,
});

const notFound = (procedure: string, message: string) => refusal(procedure, 404, message);

const props: DomainProps = { applicationId: "a1", host: "alchemy-test-a.invalid", port: 80 };

/** What state records of the domain `d1`, but for where its route is. */
const unplaced: DomainAttributes = {
  domainId: "d1",
  applicationId: "a1",
  host: "alchemy-test-a.invalid",
  path: "/",
  port: 80,
  https: false,
  certificateType: "none",
  target: stamp,
  adopted: false,
  claimed: true,
};

/** What state records of `d1` with its route on the Dokploy host. */
const output: DomainAttributes = { ...unplaced, panelRoute: true };

const hookArgs = (
  news: object | undefined,
  attributes: DomainAttributes | undefined,
  extra: object = {},
) => ({
  id: "Res",
  fqn: "Res",
  instanceId: "instance",
  olds: news as never,
  news: news as never,
  output: attributes as never,
  oldBindings: [],
  newBindings: [],
  bindings: [],
  session: { note: () => Effect.void } as never,
  ...extra,
});

const diff = (news: object, attributes: DomainAttributes) =>
  Effect.flatMap(provider, (domain) => domain.diff!(hookArgs(news, attributes)));
const read = (olds: object | undefined, attributes?: DomainAttributes, extra: object = {}) =>
  Effect.flatMap(provider, (domain) => domain.read!(hookArgs(olds, attributes, extra)));
const reconcile = (news: object, attributes?: DomainAttributes) =>
  Effect.flatMap(provider, (domain) => domain.reconcile(hookArgs(news, attributes)));
const destroy = (attributes: DomainAttributes) =>
  Effect.flatMap(provider, (domain) => domain.delete(hookArgs(props, attributes)));

/** A state row of `resourceType` that records an attempt with no attributes yet. */
const attemptRow = (resourceType: string, change: object = {}) => ({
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
  ...change,
});

describe("domain props", () => {
  it.effect.each([
    ["App.Example.COM", "app.example.com"],
    ["app.example.com.", "app.example.com"],
    ["localhost", "localhost"],
  ])("stores host %s as %s", ([host, expected]) =>
    Effect.gen(function* () {
      expect((yield* desiredDomain({ ...props, host })).host).toBe(expected);
    }),
  );

  it.effect.each([
    [undefined, "/"],
    ["", "/"],
    ["/", "/"],
    ["api", "/api"],
    ["/api/v1", "/api/v1"],
  ])("stores path %j as %s", ([path, expected]) =>
    Effect.gen(function* () {
      expect((yield* desiredDomain({ ...props, path })).path).toBe(expected);
    }),
  );

  it.effect("defaults to HTTP with no certificate", () =>
    Effect.gen(function* () {
      expect(yield* desiredDomain(props)).toEqual({
        host: "alchemy-test-a.invalid",
        path: "/",
        port: 80,
        https: false,
        certificateType: "none",
      });
      expect(
        yield* desiredDomain({ ...props, https: true, certificateType: "letsencrypt" }),
      ).toMatchObject({ https: true, certificateType: "letsencrypt" });
    }),
  );

  it.effect.each([
    ["a leading space", { host: " app.example.com" }, "host"],
    ["a trailing space", { host: "app.example.com " }, "host"],
    ["an underscore", { host: "my_app.example.com" }, "host"],
    ["an empty host", { host: "" }, "host"],
    ["a label ending in a hyphen", { host: "app-.example.com" }, "host"],
    ["a wildcard", { host: "*.example.com" }, "host"],
    ["a scheme", { host: "http://app.example.com" }, "host"],
    ["a path with a space", { path: "/a b" }, "path"],
    ["a path with a backtick", { path: "/a`b" }, "path"],
    ["a path with a dollar", { path: "/$x" }, "path"],
    ["port 0", { port: 0 }, "port"],
    ["port 65536", { port: 65536 }, "port"],
    ["a fractional port", { port: 80.5 }, "port"],
    ["https without a certificate", { https: true }, "certificateType"],
    [
      "https with certificate none",
      { https: true, certificateType: "none" as const },
      "certificateType",
    ],
    ["a certificate without https", { certificateType: "letsencrypt" as const }, "https"],
    [
      "a custom certificate",
      { https: true, certificateType: "custom" as never },
      "certificateType",
    ],
  ] as const)("refuses %s", ([, change, field]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(desiredDomain({ ...props, ...change }));
      expect(error).toMatchObject({ _tag: "Dokploy.InvalidDomainProps", field });
    }),
  );

  it.effect("refuses invalid props in reconcile before any request to Dokploy", () =>
    Effect.gen(function* () {
      const fake = instance({});
      const error = yield* Effect.flip(reconcile({ ...props, https: true }).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.InvalidDomainProps" });
      expect(fake.domainCalls()).toEqual([]);
    }),
  );
});

describe("route conflicts", () => {
  const routes = [
    { domainId: "d1", host: "App.Example.com", path: null },
    { domainId: "d2", host: "app.example.com", path: "/api" },
  ];

  it("compares routes in canonical form", () => {
    expect(findConflict(routes, { host: "app.example.com", path: "/" })?.domainId).toBe("d1");
    expect(findConflict(routes, { host: "app.example.com.", path: "" })?.domainId).toBe("d1");
    expect(findConflict(routes, { host: "APP.example.com", path: "api" })?.domainId).toBe("d2");
    expect(findConflict(routes, { host: "app.example.com", path: "/api/" })).toBe(undefined);
    expect(findConflict(routes, { host: "other.example.com", path: "/" })).toBe(undefined);
  });

  it("leaves the domain's own row out", () => {
    expect(findConflict(routes, { host: "app.example.com", path: "/" }, "d1")).toBe(undefined);
  });

  it("canonicalizes hosts and paths", () => {
    expect(canonicalHost("A.B.")).toBe("a.b");
    expect(canonicalPath(null)).toBe("/");
  });
});

describe("Domain create", () => {
  it.effect("creates the canonical route when the application has no such route", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.byApplicationId": ok([{ domainId: "d0", host: "other.invalid", path: "/" }]),
        "domain.create": ok(row()),
      });
      const created = yield* reconcile({ ...props, host: "ALCHEMY-test-a.invalid." }).pipe(
        provide(fake),
      );
      expect(created).toEqual(output);
      expect(fake.bodies("domain.create")).toMatchObject([
        { applicationId: "a1", host: "alchemy-test-a.invalid", path: "/", port: 80 },
      ]);
    }),
  );

  it.effect("fails with DomainConflict, and creates nothing, when the route is taken", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.byApplicationId": ok([
          { domainId: "d9", host: "Alchemy-Test-A.invalid", path: null },
        ]),
        "domain.create": ok(row()),
      });
      const error = yield* Effect.flip(reconcile(props).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainConflict",
        applicationId: "a1",
        domainId: "d9",
        host: "alchemy-test-a.invalid",
        path: "/",
      });
      expect(error.message).toContain("domainId d9 and adopt(true)");
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("refuses a host another domain routes under another spelling of it", () =>
    Effect.gen(function* () {
      // Dokploy writes both into the rule as 127.0.0.1, here to two ports.
      const fake = instance({
        "domain.byApplicationId": ok([
          { domainId: "d9", host: "127.0.0.1", path: "/", port: 8080, uniqueConfigKey: 9 },
        ]),
        "domain.create": ok(row({ host: "127.1" })),
      });
      const error = yield* Effect.flip(
        reconcile({ ...props, host: "127.1", port: 80 }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DomainConflict", domainId: "d9" });
      expect(fake.count("domain.create")).toBe(0);
      expect(fake.count("application.one")).toBe(0);
    }),
  );

  it.effect("lets only one of two concurrent creates of a route through", () =>
    Effect.gen(function* () {
      const live: Array<{ domainId: string; host: string; path: string }> = [];
      const fake = instance({
        // Yield between the read and its answer, so that without the lock
        // the other create reads the same empty list.
        "domain.byApplicationId": () => Effect.as(Effect.yieldNow, ok([...live])),
        "domain.create": (body) => {
          const domainId = `d${live.length + 1}`;
          live.push({ domainId, host: body.host, path: body.path });
          return ok(row({ domainId, host: body.host }));
        },
      });
      const results = yield* Effect.all(
        [
          Effect.result(reconcile(props)),
          Effect.result(reconcile({ ...props, host: "Alchemy-test-a.invalid" })),
        ],
        { concurrency: 2 },
      ).pipe(provide(fake));
      expect(fake.count("domain.create")).toBe(1);
      const failures = results.filter((result) => result._tag === "Failure");
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        failure: { _tag: "Dokploy.DomainConflict", domainId: "d1" },
      });
    }),
  );

  it.effect("never claims an unrecorded row on resume, and reports it as a conflict", () =>
    Effect.gen(function* () {
      // What an interrupted create leaves: the row exists, the state has no attributes.
      const fake = instance({
        "domain.byApplicationId": ok([{ domainId: "d1", host: props.host, path: "/" }]),
        "domain.one": ok(row()),
        "domain.create": ok(row({ domainId: "d2" })),
      });
      const rows = { Res: attemptRow("Dokploy.Domain", { props }) };
      const declared = { Res: {} };
      const found = yield* read(props).pipe(provide(fake, rows, declared));
      expect(found).toBe(undefined);
      const error = yield* Effect.flip(reconcile(props).pipe(provide(fake, rows, declared)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainConflict", domainId: "d1" });
      expect(fake.count("domain.create")).toBe(0);
      expect(fake.count("domain.one")).toBe(0);
    }),
  );

  it.effect("keeps the attempt of a reverted cutover while its application has the route", () =>
    Effect.gen(function* () {
      // A cutover made the domain on the new application and stopped before
      // the state recorded it. The revert drops the declaration, so the
      // engine reads the attempt from its props before it drops the row.
      const next = { ...props, applicationId: "a2", host: "Alchemy-test-a.invalid." };
      const rows = { Res: attemptRow("Dokploy.Domain", { props: next }) };
      let routes = [
        { domainId: "d1", host: "alchemy-test-b.invalid", path: "/" },
        { domainId: "d2", host: props.host, path: "/" },
      ];
      const fake = instance({ "domain.byApplicationId": () => ok(routes) });
      const error = yield* Effect.flip(read(next).pipe(provide(fake, rows)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainConflict",
        applicationId: "a2",
        domainId: "d2",
        host: props.host,
        path: "/",
      });

      // A domain another resource records is not the attempt's.
      const other = { fqn: "Other", status: "created", attr: { ...output, domainId: "d2" } };
      const recorded = { ...rows, Other: { ...attemptRow("Dokploy.Domain"), ...other } };
      expect(yield* read(next).pipe(provide(fake, recorded))).toBe(undefined);

      // Nor is there anything once the domain or its application is gone.
      routes = routes.slice(0, 1);
      expect(yield* read(next).pipe(provide(fake, rows))).toBe(undefined);
      const gone = instance({
        "domain.byApplicationId": notFound("domain.byApplicationId", "Service not found"),
      });
      expect(yield* read(next).pipe(provide(gone, rows))).toBe(undefined);
      expect(fake.domainCalls().length).toBe(3);
    }),
  );
});

describe("Domain writes beside middleware writes", () => {
  it.effect("an update waits for a delayed BasicAuth write on another application", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const holding = yield* Deferred.make<void>();
      const fake = instance({
        "domain.one": ok(row()),
        "domain.byApplicationId": ok([{ domainId: "d1", host: props.host, path: "/" }]),
        "domain.update": (body) =>
          Effect.sync(() => {
            order.push("domain:update");
            return ok(row(body));
          }),
      });
      // Dokploy reads the middlewares file, awaits bcrypt, then writes back
      // what it read; a domain update rewrites path middlewares in between.
      const basicAuth = withMiddlewareLock(
        stamp.origin,
        "a2",
      )(
        Effect.gen(function* () {
          order.push("auth:read");
          yield* Deferred.succeed(holding, undefined);
          for (let turn = 0; turn < 200; turn++) yield* Effect.yieldNow;
          order.push("auth:write");
        }),
      );
      yield* Effect.all(
        [
          basicAuth,
          Effect.andThen(Deferred.await(holding), reconcile({ ...props, port: 8080 }, output)),
        ],
        { concurrency: "unbounded" },
      ).pipe(provide(fake));
      expect(order).toEqual(["auth:read", "auth:write", "domain:update"]);
    }),
  );
});

describe("Domain update", () => {
  it.effect("writes nothing when the live row already has the tuple", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row()) });
      const updated = yield* reconcile({ ...props, host: "Alchemy-test-a.invalid." }, output).pipe(
        provide(fake),
      );
      expect(updated).toEqual(output);
      expect(fake.count("domain.update")).toBe(0);
      expect(fake.count("domain.byApplicationId")).toBe(0);
    }),
  );

  it.effect("sends the full tuple after checking the other routes", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.one": ok(row()),
        "domain.byApplicationId": ok([
          { domainId: "d1", host: props.host, path: "/" },
          { domainId: "d2", host: "alchemy-test-b.invalid", path: "/api" },
        ]),
        "domain.update": (body) => ok(row(body)),
      });
      const updated = yield* reconcile(
        { ...props, host: "alchemy-test-b.invalid", port: 8080 },
        output,
      ).pipe(provide(fake));
      expect(updated).toMatchObject({ domainId: "d1", host: "alchemy-test-b.invalid", port: 8080 });
      expect(fake.bodies("domain.update")).toEqual([
        {
          domainId: "d1",
          host: "alchemy-test-b.invalid",
          path: "/",
          port: 8080,
          https: false,
          certificateType: "none",
        },
      ]);
    }),
  );

  it.effect("sends the update again when the row has the props but state does not", () =>
    Effect.gen(function* () {
      // A first update that changed the row, then failed writing the route.
      const fake = instance({
        "domain.one": ok(row({ port: 8080 })),
        "domain.byApplicationId": ok([{ domainId: "d1", host: props.host, path: "/" }]),
        "domain.update": (body) => ok(row(body)),
      });
      const updated = yield* reconcile({ ...props, port: 8080 }, output).pipe(provide(fake));
      expect(updated).toMatchObject({ domainId: "d1", port: 8080 });
      expect(fake.bodies("domain.update")).toMatchObject([{ domainId: "d1", port: 8080 }]);
    }),
  );

  it.effect("fails with DomainConflict, and writes nothing, onto another row's route", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.one": ok(row()),
        "domain.byApplicationId": ok([
          { domainId: "d1", host: props.host, path: "/" },
          { domainId: "d2", host: "alchemy-test-b.invalid", path: "/" },
        ]),
        "domain.update": (body) => ok(row(body)),
      });
      const error = yield* Effect.flip(
        reconcile({ ...props, host: "alchemy-test-b.invalid" }, output).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DomainConflict", domainId: "d2" });
      expect(fake.count("domain.update")).toBe(0);
    }),
  );

  it.effect("plans an update only when the canonical tuple changes", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row()) });
      expect(
        yield* diff({ ...props, host: "ALCHEMY-test-a.invalid." }, output).pipe(provide(fake)),
      ).toBe(undefined);
      expect(yield* diff({ ...props, port: 81 }, output).pipe(provide(fake))).toEqual({
        action: "update",
      });
      expect(yield* diff({ ...props, path: "api" }, output).pipe(provide(fake))).toEqual({
        action: "update",
      });
    }),
  );
});

describe("Domain replacement", () => {
  const exists = { "domain.one": ok(row()) };
  const gone = {
    "domain.one": notFound("domain.one", "Domain not found"),
    "domain.byApplicationId": ok([]),
  };

  it.effect("refuses to move a stack-created domain to another application", () =>
    Effect.gen(function* () {
      const fake = instance({
        ...exists,
        "domain.byApplicationId": ok([{ domainId: "d7", host: "other.invalid", path: "/" }]),
      });
      const error = yield* Effect.flip(
        diff({ ...props, applicationId: "a2" }, output).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReplacementRefused",
        domainId: "d1",
        reason: "application",
      });
      expect(error.message).toContain("new logical id");
      expect(fake.domainCalls().map((call) => call.procedure)).toEqual(["domain.one"]);
    }),
  );

  it.effect("plans an update for an application id not known yet, which reconcile checks", () =>
    Effect.gen(function* () {
      const fake = instance({ ...exists, "domain.update": (body) => ok(row(body)) });
      const unknown = { ...props, applicationId: Effect.succeed("a1") };
      expect(yield* diff(unknown, output).pipe(provide(fake))).toEqual({ action: "update" });
      // The same application: reconcile goes ahead.
      expect(yield* reconcile(props, output).pipe(provide(fake))).toEqual(output);
      // Another one: refused before any request.
      fake.sent.length = 0;
      const error = yield* Effect.flip(
        reconcile({ ...props, applicationId: "a2" }, output).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReplacementRefused",
        domainId: "d1",
        reason: "application",
      });
      expect(fake.domainCalls()).toEqual([]);
    }),
  );

  it.effect("plans an update for a domain named by id whose application id is not known yet", () =>
    Effect.gen(function* () {
      const unknown = { ...props, domainId: "d1", applicationId: Effect.succeed("a1") };
      expect(yield* diff(unknown, output).pipe(provide(instance(exists)))).toEqual({
        action: "update",
      });
    }),
  );

  it.effect("makes a stack-created domain that is gone again, deleting nothing first", () =>
    Effect.gen(function* () {
      expect(yield* diff(props, output).pipe(provide(instance(gone)))).toEqual({
        action: "replace",
      });
      expect(
        yield* diff({ ...props, applicationId: "a2" }, output).pipe(provide(instance(gone))),
      ).toEqual({ action: "replace" });
    }),
  );

  it.effect.each([
    [
      "an adopted domain moved",
      { ...output, adopted: true },
      { ...props, applicationId: "a2" },
      exists,
      "application",
    ],
    [
      "a domain named by id moved",
      output,
      { ...props, applicationId: "a2", domainId: "d1" },
      exists,
      "application",
    ],
    ["an adopted domain that is gone", { ...output, adopted: true }, props, gone, "gone"],
    ["a domain named by id that is gone", output, { ...props, domainId: "d1" }, gone, "gone"],
  ] as const)("refuses to replace %s", ([, attributes, news, routes, reason]) =>
    Effect.gen(function* () {
      const fake = instance(routes);
      const error = yield* Effect.flip(diff(news, attributes).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReplacementRefused",
        domainId: "d1",
        reason,
      });
    }),
  );

  it.effect("refuses another domain id once deployed", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        diff({ ...props, domainId: "d2" }, output).pipe(provide(instance(exists))),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DomainIdChanged", from: "d1", to: "d2" });
    }),
  );

  it.effect.each([
    ["another domain id", { ...props, domainId: "d2" }, output, "Dokploy.DomainIdChanged"],
    [
      "another application",
      { ...props, applicationId: "a2" },
      output,
      "Dokploy.DomainReplacementRefused",
    ],
  ] as const)("reconcile refuses %s before any request", ([, news, attributes, tag]) =>
    Effect.gen(function* () {
      const fake = instance(exists);
      const error = yield* Effect.flip(reconcile(news, attributes).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: tag });
      expect(fake.domainCalls()).toEqual([]);
    }),
  );

  it.effect("refuses a candidate's move to another application in the plan", () =>
    Effect.gen(function* () {
      const candidate = { ...output, adopted: true, claimed: false };
      const error = yield* Effect.flip(
        diff({ ...props, applicationId: "a2", domainId: "d1" }, candidate).pipe(
          provide(instance(exists)),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainNotInApplication",
        domainId: "d1",
        applicationId: "a2",
      });
    }),
  );

  it.effect("fails an update of a domain gone since the plan, and creates nothing", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.one": notFound("domain.one", "Domain not found"),
        "domain.create": ok(row({ domainId: "d2" })),
      });
      const created = yield* Effect.flip(reconcile(props, output).pipe(provide(fake)));
      expect(created).toMatchObject({
        _tag: "Dokploy.ObjectGone",
        object: "domain",
        replaceable: true,
      });
      const pinned = yield* Effect.flip(
        reconcile(props, { ...output, adopted: true }).pipe(provide(fake)),
      );
      expect(pinned).toMatchObject({ _tag: "Dokploy.ObjectGone", replaceable: false });
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("makes no new domain for a resumed destroy whose domain is gone", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.one": notFound("domain.one", "Domain not found"),
        "domain.create": ok(row({ domainId: "d2" })),
      });
      const deleting = attemptRow("Dokploy.Domain", { status: "deleting", props, attr: output });
      const error = yield* Effect.flip(
        Effect.flatMap(provider, (domain) =>
          domain.reconcile(hookArgs(props, output, { olds: undefined })),
        ).pipe(provide(fake, { Res: deleting })),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DestroyUnfinished",
        object: "domain",
        id: "d1",
      });
      expect(error.message).toContain("Finish the destroy first");
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("offers nothing for adoption during a replacement", () =>
    Effect.gen(function* () {
      const fake = instance(exists);
      const pinned = { ...props, domainId: "d1" };
      expect(yield* read(pinned, undefined, { previous: output }).pipe(provide(fake))).toBe(
        undefined,
      );
      const replacing = { Res: attemptRow("Dokploy.Domain", { status: "replacing", old: {} }) };
      expect(yield* read(pinned).pipe(provide(fake, replacing))).toBe(undefined);
      expect(fake.count("domain.one")).toBe(0);
      // Its reconcile then refuses the id instead of creating anything.
      const error = yield* Effect.flip(reconcile(pinned).pipe(provide(fake, replacing)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReplacementRefused",
        reason: "replacing",
      });
      expect(fake.count("domain.create")).toBe(0);
    }),
  );
});

describe("Domain adoption", () => {
  const pinned = { ...props, domainId: "d1", port: 8080 };

  it.effect("offers a domain named by id only as a candidate", () =>
    Effect.gen(function* () {
      const found = yield* read(pinned).pipe(provide(instance({ "domain.one": ok(row()) })));
      expect(Unowned.is(found)).toBe(true);
      expect(found).toMatchObject({ domainId: "d1", port: 80, adopted: true, claimed: false });
    }),
  );

  it.effect("claims the candidate without a write, and applies the props next time", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.one": ok(row()),
        "domain.byApplicationId": ok([{ domainId: "d1", host: props.host, path: "/" }]),
        "domain.update": (body) => ok(row(body)),
      });
      const candidate = { ...output, adopted: true, claimed: false };
      const claimed = yield* reconcile(pinned, candidate).pipe(provide(fake));
      expect(claimed).toEqual({ ...output, adopted: true, claimed: true });
      expect(fake.count("domain.update")).toBe(0);
      expect(fake.count("domain.create")).toBe(0);
      expect(yield* diff(pinned, claimed).pipe(provide(fake))).toEqual({ action: "update" });
      const applied = yield* reconcile(pinned, claimed).pipe(provide(fake));
      expect(applied).toMatchObject({ port: 8080, adopted: true, claimed: true });
      expect(fake.count("domain.update")).toBe(1);
    }),
  );

  it.effect.each([
    ["another application's", row({ applicationId: "a2" })],
    ["a Compose", row({ applicationId: null, domainType: "compose" })],
  ])("refuses %s domain before anything is applied", ([, live]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        read(pinned).pipe(provide(instance({ "domain.one": ok(live) }))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainNotInApplication",
        domainId: "d1",
        applicationId: "a1",
      });
    }),
  );

  it.effect("fails the plan for an id that names nothing", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": notFound("domain.one", "Domain not found") });
      const error = yield* Effect.flip(read(pinned).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainNotFound", domainId: "d1" });
      // An attempt the state records is just gone.
      const rows = { Res: attemptRow("Dokploy.Domain") };
      expect(yield* read(pinned).pipe(provide(fake, rows))).toBe(undefined);
    }),
  );

  it.effect("refuses a domain another resource in the stack records", () =>
    Effect.gen(function* () {
      const rows = {
        Other: { ...attemptRow("Dokploy.Domain"), fqn: "Other", status: "created", attr: output },
      };
      const fake = instance({ "domain.one": ok(row()) });
      const error = yield* Effect.flip(read(pinned).pipe(provide(fake, rows)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainManagedElsewhere",
        domainId: "d1",
        fqn: "Other",
      });
      expect(fake.count("domain.one")).toBe(0);
    }),
  );

  it.effect("claims a domain for only one of two declarations in one deploy", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row({ domainId: "d5" })) });
      const candidate = { ...output, domainId: "d5", adopted: true, claimed: false };
      const claim = (fqn: string) =>
        Effect.flatMap(provider, (domain) =>
          domain.reconcile(hookArgs({ ...pinned, domainId: "d5" }, candidate, { id: fqn, fqn })),
        );
      const results = yield* Effect.all(
        [Effect.result(claim("One")), Effect.result(claim("Two"))],
        {
          concurrency: 2,
        },
      ).pipe(provide(fake));
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect(results.filter((result) => result._tag === "Failure")).toMatchObject([
        { failure: { _tag: "Dokploy.DomainManagedElsewhere", domainId: "d5" } },
      ]);
      expect(fake.count("domain.update")).toBe(0);
    }),
  );

  it.effect("reserves a claim only for the rest of its run", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row({ domainId: "d8" })) });
      const candidate = { ...output, domainId: "d8", adopted: true, claimed: false };
      const claim = (fqn: string) =>
        Effect.flatMap(provider, (domain) =>
          domain.reconcile(hookArgs({ ...pinned, domainId: "d8" }, candidate, { id: fqn, fqn })),
        );
      // One claims it, and its row is then dropped without a delete, as
      // `retain` does. A later run, whose state records no claim, may give
      // it to another declaration.
      expect(yield* claim("One").pipe(provide(fake))).toMatchObject({ claimed: true });
      expect(yield* claim("Two").pipe(provide(fake))).toMatchObject({ claimed: true });
    }),
  );

  it.effect("refuses a claim another resource's state records, but not its candidate", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row({ domainId: "d6" })) });
      const candidate = { ...output, domainId: "d6", adopted: true, claimed: false };
      const other = (status: string, claimed: boolean) => ({
        Other: {
          ...attemptRow("Dokploy.Domain"),
          fqn: "Other",
          status,
          attr: { ...candidate, claimed },
        },
      });
      const news = { ...pinned, domainId: "d6" };
      expect(
        yield* reconcile(news, candidate).pipe(provide(fake, other("updating", false))),
      ).toMatchObject({ domainId: "d6", claimed: true });
      yield* destroy({ ...candidate, claimed: true }).pipe(provide(fake));
      const error = yield* Effect.flip(
        reconcile(news, candidate).pipe(provide(fake, other("updated", true))),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainManagedElsewhere",
        domainId: "d6",
        fqn: "Other",
      });
    }),
  );

  it.effect("does not claim a candidate once the declaration drops its id", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.one": ok(row()) });
      const candidate = { ...output, adopted: true, claimed: false };
      const error = yield* Effect.flip(reconcile(props, candidate).pipe(provide(fake)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainAdoptionWithdrawn", domainId: "d1" });
      expect(fake.domainCalls()).toEqual([]);
    }),
  );

  it.effect("looks a domain up by id, and refuses one that is not an application's", () =>
    Effect.gen(function* () {
      const lookup = Effect.flatMap(provider, (domain) => domain.lookup!({ domainId: "d1" }));
      expect(yield* lookup.pipe(provide(instance({ "domain.one": ok(row()) })))).toEqual({
        ...unplaced,
        adopted: false,
        claimed: false,
      });
      const compose = instance({ "domain.one": ok(row({ applicationId: null })) });
      expect(yield* Effect.flip(lookup.pipe(provide(compose)))).toMatchObject({
        _tag: "Dokploy.DomainNotInApplication",
        domainId: "d1",
      });
    }),
  );

  it.effect("lists nothing", () =>
    Effect.gen(function* () {
      const fake = instance({});
      const listed = yield* Effect.flatMap(provider, (domain) => domain.list!()).pipe(
        provide(fake),
      );
      expect(listed).toEqual([]);
      expect(fake.domainCalls()).toEqual([]);
    }),
  );
});

describe("Domain delete", () => {
  it.effect.each<readonly [string, DomainAttributes]>([
    ["an adopted domain", { ...output, adopted: true }],
    ["an unclaimed candidate", { ...output, adopted: true, claimed: false }],
  ])("keeps %s", ([, attributes]) =>
    Effect.gen(function* () {
      const fake = instance({ "domain.delete": ok(row()) });
      yield* destroy(attributes).pipe(provide(fake));
      expect(fake.domainCalls()).toEqual([]);
    }),
  );

  it.effect("deletes a stack-created domain, and counts one already gone as deleted", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.delete": ok(row()) });
      yield* destroy(output).pipe(provide(fake));
      expect(fake.bodies("domain.delete")).toEqual([{ domainId: "d1" }]);
      const gone = instance({ "domain.delete": notFound("domain.delete", "Domain not found") });
      yield* destroy(output).pipe(provide(gone));
      expect(gone.count("domain.delete")).toBe(1);
    }),
  );

  it.effect("deletes nothing for a domain whose state names another target", () =>
    Effect.gen(function* () {
      const fake = instance({ "domain.delete": ok(row()) });
      const error = yield* Effect.flip(
        destroy({ ...output, target: { ...stamp, organizationId: "org-2" } }).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch", part: "organizationId" });
      expect(fake.domainCalls()).toEqual([]);
    }),
  );
});

describe("Domain state refusals", () => {
  const hooks: Record<string, () => Effect.Effect<unknown, unknown, Providers>> = {
    diff: () => diff(props, output),
    read: () => read(props),
    reconcile: () => reconcile(props),
    delete: () => destroy(output),
  };

  it.effect.each(["diff", "read", "reconcile"] as const)(
    "%s refuses a declaration that claims a former fqn",
    (hook) =>
      Effect.gen(function* () {
        const fake = instance({});
        const error = yield* Effect.flip(
          hooks[hook]().pipe(provide(fake, {}, { Res: { FormerFqns: ["Old"] } })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainRenameUnsupported",
          fqn: "Res",
          formerFqns: ["Old"],
        });
        expect(fake.sent).toEqual([]);
      }),
  );

  it.effect.each(["diff", "read", "reconcile", "delete"] as const)(
    "%s refuses a state row of another resource type before any request",
    (hook) =>
      Effect.gen(function* () {
        const fake = instance({});
        const error = yield* Effect.flip(
          hooks[hook]().pipe(provide(fake, { Res: attemptRow("Dokploy.Tag") })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainTypeChanged",
          fqn: "Res",
          recordedType: "Dokploy.Tag",
        });
        expect(fake.sent).toEqual([]);
      }),
  );
});

describe("Domain certificate revision", () => {
  const served = { ...props, https: true, certificateRevision: "rev-1" };
  const servedOutput: DomainAttributes = {
    ...output,
    https: true,
    certificateType: "none",
    certificateRevision: "rev-1",
  };
  const routes = () => ({
    "domain.one": ok(row({ https: true })),
    "domain.byApplicationId": ok([{ domainId: "d1", host: props.host, path: "/" }]),
    "domain.update": (body: Record<string, unknown>) => ok(row(body)),
  });

  it.effect("allows HTTPS with certificate none only with a certificate revision", () =>
    Effect.gen(function* () {
      expect(yield* desiredDomain(served)).toMatchObject({ https: true, certificateType: "none" });
      const error = yield* Effect.flip(
        desiredDomain({ ...served, certificateRevision: undefined }),
      );
      expect(error).toMatchObject({ field: "certificateType" });
    }),
  );

  it.effect("plans an update when only the certificate revision changes", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      expect(yield* diff(served, servedOutput).pipe(provide(fake))).toBe(undefined);
      expect(
        yield* diff({ ...served, certificateRevision: "rev-2" }, servedOutput).pipe(provide(fake)),
      ).toEqual({ action: "update" });
    }),
  );

  it.effect("sends the same values again for a new revision, and records it after the write", () =>
    Effect.gen(function* () {
      const fake = instance(routes());
      const same = yield* reconcile(served, servedOutput).pipe(provide(fake));
      expect(same).toEqual(servedOutput);
      expect(fake.count("domain.update")).toBe(0);
      const rotated = yield* reconcile(
        { ...served, certificateRevision: "rev-2" },
        servedOutput,
      ).pipe(provide(fake));
      expect(fake.bodies("domain.update")).toEqual([
        {
          domainId: "d1",
          host: props.host,
          path: "/",
          port: 80,
          https: true,
          certificateType: "none",
        },
      ]);
      expect(rotated).toEqual({ ...servedOutput, certificateRevision: "rev-2" });
    }),
  );

  it.effect("records the revision on create", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.byApplicationId": ok([]),
        "domain.create": (body: Record<string, unknown>) => ok(row(body)),
      });
      const created = yield* reconcile(served).pipe(provide(fake));
      expect(created).toMatchObject({
        https: true,
        certificateType: "none",
        certificateRevision: "rev-1",
      });
    }),
  );

  it.effect("writes again after a write for a new revision whose answer was lost", () =>
    Effect.gen(function* () {
      let answers = 0;
      const fake = instance({
        ...routes(),
        "domain.update": (body: Record<string, unknown>) =>
          ++answers === 1 ? { status: 502, body: "<html>502 Bad Gateway</html>" } : ok(row(body)),
      });
      const next = { ...served, certificateRevision: "rev-2" };
      yield* Effect.flip(reconcile(next, servedOutput).pipe(provide(fake)));
      // State still records rev-1, so the next deploy sends it again.
      expect(yield* diff(next, servedOutput).pipe(provide(fake))).toEqual({ action: "update" });
      const written = yield* reconcile(next, servedOutput).pipe(provide(fake));
      expect(fake.count("domain.update")).toBe(2);
      expect(written.certificateRevision).toBe("rev-2");
    }),
  );
});

describe("Domain on a remote server", () => {
  const SERVER = "srv-1";
  const NODE = "node-remote";
  const APP = "web-abc123";
  const OTHER = "alchemy-test-b.invalid";
  const remote = { applicationId: "a1", appName: APP, serverId: SERVER };
  const remoteOutput: DomainAttributes = {
    ...unplaced,
    routeFile: { serverId: SERVER, nodeId: NODE, appName: APP, uniqueConfigKey: 31 },
  };

  /** A domain in a route file: its key, host and port. */
  interface Routed {
    readonly key: number;
    readonly host: string;
    readonly port?: number;
    /** With its secure router, as for HTTPS on the default entrypoints. */
    readonly secure?: boolean;
  }

  /** The application's route file on the server, routing each of `domains` as Dokploy writes it. */
  const routeFile = (...domains: ReadonlyArray<Routed>) =>
    stringify({
      http: {
        routers: Object.fromEntries(
          domains.flatMap(({ key, host, secure }) => [
            [
              `${APP}-router-${key}`,
              {
                rule: `Host(\`${host}\`)`,
                service: `${APP}-service-${key}`,
                middlewares: [],
                entryPoints: ["web"],
              },
            ],
            ...(secure === true
              ? [
                  [
                    `${APP}-router-websecure-${key}`,
                    {
                      rule: `Host(\`${host}\`)`,
                      service: `${APP}-service-${key}`,
                      middlewares: [],
                      entryPoints: ["websecure"],
                      tls: { certResolver: "letsencrypt" },
                    },
                  ],
                ]
              : []),
          ]),
        ),
        services: Object.fromEntries(
          domains.map(({ key, port = 80 }) => [
            `${APP}-service-${key}`,
            { loadBalancer: { servers: [{ url: `http://${APP}:${port}` }], passHostHeader: true } },
          ]),
        ),
      },
    });
  const own: Routed = { key: 31, host: props.host };
  const sibling: Routed = { key: 32, host: OTHER };

  /** The server's one Swarm node as `cluster.getNodes` lists it. */
  const listed = ok([
    { ID: NODE, Spec: { Role: "manager", Availability: "active" }, Status: { State: "ready" } },
  ]);
  const unreachable = {
    status: 500,
    body: { message: "connect ECONNREFUSED", code: "INTERNAL_SERVER_ERROR" },
  };

  /** Answer each request from `answers` in turn, the last one from then on. */
  const inTurn =
    <A>(answers: ReadonlyArray<A>, reply: (answer: A) => Reply) =>
    () => {
      const queue = answers as Array<A>;
      return reply(queue.length > 1 ? queue.shift()! : queue[0]!);
    };

  /**
   * A fake Dokploy where `a1` runs on the server, whose route file reads
   * each of `files` in turn and whose Swarm node answers as `reachable`
   * says in turn.
   */
  const remoteInstance = (
    files: Array<string | null>,
    routes: Record<string, Route> = {},
    reachable: Array<boolean> = [true],
  ) =>
    instance({
      "application.one": ok(remote),
      "server.one": ok({
        serverId: SERVER,
        name: "alchemy-test-server",
        description: null,
        ipAddress: "192.0.2.10",
        port: 22,
        username: "root",
        sshKeyId: "k1",
        serverType: "deploy",
        serverStatus: "active",
        enableDockerCleanup: false,
        command: "",
      }),
      "cluster.getNodes": inTurn(reachable, (up) => (up ? listed : unreachable)),
      // Dokploy sends the file as a JSON string, or `null`.
      "application.readTraefikConfig": inTurn(files, (file) =>
        file === null ? ok(null) : { ...ok(JSON.stringify(file)), contentType: "application/json" },
      ),
      "domain.byApplicationId": ok([]),
      ...routes,
    });

  const recordedAttr = Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
    return (row as { attr?: unknown } | undefined)?.attr;
  });

  /** The engine's row while a create runs. */
  const creating = { Res: attemptRow("Dokploy.Domain") };
  /** The engine's row while an update of `attr` runs. */
  const updating = (attr: DomainAttributes) => ({
    Res: attemptRow("Dokploy.Domain", { status: "updating", attr }),
  });
  /** The engine's row while a delete of `attr` runs. */
  const deleting = (attr: DomainAttributes) => ({
    Res: attemptRow("Dokploy.Domain", { status: "deleting", attr }),
  });

  it.effect("fails a removal that leaves another domain of the application without its route", () =>
    Effect.gen(function* () {
      const fake = remoteInstance([routeFile(own, sibling), null], {
        "domain.byApplicationId": ok([
          row(),
          row({ domainId: "other", host: OTHER, uniqueConfigKey: 32 }),
        ]),
        "domain.delete": ok(row()),
      });
      const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRoutesLost",
        serverId: SERVER,
        hosts: [OTHER],
      });
      expect(fake.count("domain.delete")).toBe(1);
    }),
  );

  it.effect("writes nothing once the application moved to the Dokploy host", () =>
    Effect.gen(function* () {
      const fake = remoteInstance([null], {
        "application.one": ok({ ...remote, serverId: null }),
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const error = yield* Effect.flip(
        reconcile({ ...props, host: OTHER }, remoteOutput).pipe(
          provide(fake, updating(remoteOutput)),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DomainApplicationMoved", written: false });
      expect(fake.count("domain.update")).toBe(0);
      expect(fake.count("application.readTraefikConfig")).toBe(0);
    }),
  );

  it.effect("plans the write a dashboard edit of a claimed adopted domain needs", () =>
    Effect.gen(function* () {
      const adopted = { ...remoteOutput, adopted: true, claimed: true };
      const fake = remoteInstance([], { "domain.one": ok(row({ port: 8080 })) });
      const next = yield* diff({ ...props, domainId: adopted.domainId }, adopted).pipe(
        provide(fake),
      );
      expect(next).toEqual({ action: "update" });
    }),
  );

  it.effect("creates a domain once its route file on the server routes the host", () =>
    Effect.gen(function* () {
      const fake = remoteInstance([null, routeFile(own)], { "domain.create": ok(row()) });
      const created = yield* reconcile(props).pipe(provide(fake, creating));
      expect(created).toEqual(remoteOutput);
      expect(fake.count("application.readTraefikConfig")).toBe(2);
    }),
  );

  it.effect.each([
    ["is missing or cannot be read", null],
    ["routes another host", routeFile({ ...own, host: OTHER })],
    ["forwards to another port", routeFile({ ...own, port: 8080 })],
  ] as const)("fails a create whose route file %s, and records the domain", ([, file]) =>
    Effect.gen(function* () {
      const fake = remoteInstance([null, file], { "domain.create": ok(row()) });
      const { error, attr } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile(props));
        return { error, attr: yield* recordedAttr };
      }).pipe(provide(fake, creating));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRouteNotWritten",
        domainId: "d1",
        host: props.host,
        serverId: SERVER,
      });
      expect(attr).toEqual({ ...remoteOutput, routePending: true });
    }),
  );

  it.effect("writes nothing while the server's Swarm node does not answer", () =>
    Effect.gen(function* () {
      // The server is checked, then cut before its route file is read.
      const fake = remoteInstance([null], { "domain.create": ok(row()) }, [true, false]);
      const error = yield* Effect.flip(reconcile(props).pipe(provide(fake, creating)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainServerUnreachable",
        serverId: SERVER,
        host: props.host,
      });
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("writes the domain again on the next deploy until its route is confirmed", () =>
    Effect.gen(function* () {
      const pending = { ...remoteOutput, routePending: true as const };
      expect(
        yield* diff(props, pending).pipe(
          provide(remoteInstance([null], { "domain.one": ok(row()) })),
        ),
      ).toEqual({ action: "update" });
      const fake = remoteInstance([routeFile(own)], {
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const updated = yield* reconcile(props, pending).pipe(provide(fake, updating(pending)));
      expect(updated).toEqual(remoteOutput);
      expect(fake.count("domain.update")).toBe(1);
    }),
  );

  it.effect("keeps a pending route, its route file and the routes to keep through a read", () =>
    Effect.gen(function* () {
      const pending = {
        ...remoteOutput,
        routePending: true as const,
        siblingRoutes: [{ domainId: "d2", host: OTHER, routers: [`${APP}-router-32`] }],
      };
      const fake = remoteInstance([null], { "domain.one": ok(row()) });
      expect(yield* read(props, pending).pipe(provide(fake))).toEqual(pending);
    }),
  );

  it.effect("records the route as pending before an update, and fails one not routed", () =>
    Effect.gen(function* () {
      const fake = remoteInstance([routeFile(own)], {
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const { error, attr } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile({ ...props, host: OTHER }, remoteOutput));
        return { error, attr: yield* recordedAttr };
      }).pipe(provide(fake, updating(remoteOutput)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainRouteNotWritten", host: OTHER });
      expect(fake.count("domain.update")).toBe(1);
      expect(attr).toEqual({ ...remoteOutput, routePending: true });
    }),
  );

  it.effect("reads no route file for an application on the Dokploy host", () =>
    Effect.gen(function* () {
      const fake = instance({
        "domain.byApplicationId": ok([]),
        "domain.create": ok(row()),
        "application.readTraefikConfig": ok(null),
      });
      expect(yield* reconcile(props).pipe(provide(fake))).toEqual(output);
      expect(fake.count("application.readTraefikConfig")).toBe(0);
      expect(fake.count("cluster.getNodes")).toBe(0);
    }),
  );

  it.effect("fails an update of a disabled domain whose routers are still in the file", () =>
    Effect.gen(function* () {
      const disabled = {
        "domain.one": ok(row({ enabled: false })),
        "domain.update": (body: object) => ok(row({ ...body, enabled: false })),
      };
      const stale = remoteInstance([routeFile(own)], disabled);
      const error = yield* Effect.flip(
        reconcile({ ...props, port: 8080 }, remoteOutput).pipe(
          provide(stale, updating(remoteOutput)),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRouteRemovalUnconfirmed",
        reason: "routed",
        appName: APP,
        uniqueConfigKey: 31,
      });
      const gone = remoteInstance([routeFile(own), null], disabled);
      const updated = yield* reconcile({ ...props, port: 8080 }, remoteOutput).pipe(
        provide(gone, updating(remoteOutput)),
      );
      expect(updated).toMatchObject({ port: 8080 });
    }),
  );

  it.effect("fails a write that drops the route of another domain of the application", () =>
    Effect.gen(function* () {
      const others = ok([{ domainId: "d2", host: OTHER, path: "/", uniqueConfigKey: 32 }]);
      const lost = remoteInstance([routeFile(sibling), routeFile(own)], {
        "domain.byApplicationId": others,
        "domain.create": ok(row()),
      });
      const error = yield* Effect.flip(reconcile(props).pipe(provide(lost, creating)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRoutesLost",
        applicationId: "a1",
        serverId: SERVER,
        hosts: [OTHER],
      });
      expect(error.message).not.toContain("http");
      const kept = remoteInstance([routeFile(sibling), routeFile(sibling, own)], {
        "domain.byApplicationId": others,
        "domain.create": ok(row()),
      });
      expect(yield* reconcile(props).pipe(provide(kept, creating))).toEqual(remoteOutput);
    }),
  );

  describe("other domains of the application", () => {
    const listed = (change: Record<string, unknown> = {}) =>
      ok([
        { domainId: "d1", host: props.host, path: "/", uniqueConfigKey: 31, enabled: true },
        {
          domainId: "d2",
          host: OTHER,
          path: "/",
          uniqueConfigKey: 32,
          enabled: true,
          https: false,
          ...change,
        },
      ]);
    const lostOther = { _tag: "Dokploy.DomainRoutesLost", serverId: SERVER, hosts: [OTHER] };
    const keeps = [{ domainId: "d2", host: OTHER, routers: [`${APP}-router-32`] }];

    it.effect.each([
      ["missing or unreadable", null],
      ["without its router", routeFile(own)],
    ] as const)(
      "creates nothing while the file before it is %s for an enabled domain",
      ([, before]) =>
        Effect.gen(function* () {
          const fake = remoteInstance([before, routeFile(own)], {
            "domain.byApplicationId": ok([
              { domainId: "d2", host: OTHER, path: "/", uniqueConfigKey: 32, enabled: true },
            ]),
            "domain.create": ok(row()),
          });
          const error = yield* Effect.flip(reconcile(props).pipe(provide(fake, creating)));
          expect(error).toMatchObject({ ...lostOther, written: false });
          expect(error.message).toContain("no domain write or delete was sent");
          expect(fake.count("domain.create")).toBe(0);
        }),
    );

    it.effect.each([
      ["fails while a fresh listing has it enabled", true],
      ["lets it go once a fresh listing has no row of it", false],
    ] as const)(
      "requires the route of a domain the file held before a create but the rows did not list: %s",
      ([, enabled]) =>
        Effect.gen(function* () {
          let reads = 0;
          // Committed after the row listing, its router is in the file
          // read before the create, and Dokploy's rewrite drops it.
          const fake = remoteInstance([routeFile(sibling), routeFile(own)], {
            "domain.byApplicationId": () =>
              ++reads === 1 || !enabled
                ? ok([])
                : ok([
                    { domainId: "d2", host: OTHER, path: "/", uniqueConfigKey: 32, enabled: true },
                  ]),
            "domain.create": ok(row()),
          });
          const made = yield* Effect.result(reconcile(props).pipe(provide(fake, creating)));
          expect(fake.count("domain.create")).toBe(1);
          expect(reads).toBe(2);
          if (enabled) {
            expect(made).toMatchObject({
              failure: { ...lostOther, written: true },
            });
          } else {
            expect(made).toMatchObject({ success: remoteOutput });
          }
        }),
    );

    it.effect("deletes once a fresh listing has the domain the file lacks disabled", () =>
      Effect.gen(function* () {
        let count = 0;
        // Disabled after the first listing, before the file was read.
        const fake = remoteInstance([routeFile(own), null], {
          "domain.byApplicationId": () => listed({ enabled: ++count === 1 }),
          "domain.delete": ok(row()),
        });
        yield* destroy(remoteOutput).pipe(provide(fake));
        expect(count).toBe(2);
        expect(fake.count("domain.delete")).toBe(1);
      }),
    );

    it.effect("keeps the routes to keep with the attempt when a create's answer is lost", () =>
      Effect.gen(function* () {
        const siblingOnly = ok([
          { domainId: "d2", host: OTHER, path: "/", uniqueConfigKey: 32, enabled: true },
        ]);
        const fake = remoteInstance([routeFile(sibling)], {
          "domain.byApplicationId": siblingOnly,
          "domain.create": {
            status: 500,
            body: { message: "Internal error", code: "INTERNAL_SERVER_ERROR" },
          },
        });
        const { error, row: kept } = yield* Effect.gen(function* () {
          const error = yield* Effect.flip(reconcile(props));
          const state = yield* yield* State.State;
          const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
          return { error, row };
        }).pipe(provide(fake, creating));
        expect(error).toMatchObject({ _tag: "Dokploy.RequestFailed" });
        expect(fake.count("domain.create")).toBe(1);
        expect(kept).toMatchObject({ status: "creating", createIntent: { siblingRoutes: keeps } });
        // The retry starts from the file the lost create left, without them.
        const retry = remoteInstance([routeFile(own)], {
          "domain.byApplicationId": siblingOnly,
          "domain.create": ok(row()),
        });
        const again = yield* Effect.flip(
          reconcile(props).pipe(provide(retry, { Res: kept as object })),
        );
        expect(again).toMatchObject({ ...lostOther, written: false });
        expect(retry.count("domain.create")).toBe(0);
      }),
    );

    it.effect("deletes two domains of the application run together, and both succeed", () =>
      Effect.gen(function* () {
        const domains = new Map([
          ["d1", own],
          ["d2", sibling],
        ]);
        const rows = () =>
          [...domains].map(([domainId, { key, host }]) => ({
            domainId,
            host,
            path: "/",
            uniqueConfigKey: key,
            enabled: true,
            https: false,
          }));
        // Each answer waits a turn, so that the two deletes interleave
        // wherever nothing holds them apart.
        const later = (reply: () => Reply) => Effect.yieldNow.pipe(Effect.map(reply));
        const fake = remoteInstance([], {
          "application.readTraefikConfig": () =>
            later(() => {
              const left = [...domains.values()];
              return left.length === 0
                ? ok(null)
                : { ...ok(JSON.stringify(routeFile(...left))), contentType: "application/json" };
            }),
          "domain.byApplicationId": () => later(() => ok(rows())),
          "domain.delete": (body) =>
            later(() => {
              domains.delete(body.domainId);
              return ok(row({ domainId: body.domainId }));
            }),
        });
        const second: DomainAttributes = {
          ...remoteOutput,
          domainId: "d2",
          host: OTHER,
          routeFile: { ...remoteOutput.routeFile!, uniqueConfigKey: 32 },
        };
        yield* Effect.all([destroy(remoteOutput), destroy(second)], {
          concurrency: "unbounded",
        }).pipe(provide(fake));
        expect(fake.count("domain.delete")).toBe(2);
        expect(domains.size).toBe(0);
      }),
    );

    it.effect("fails a delete that drops another domain's route, and every retry after it", () =>
      Effect.gen(function* () {
        let deleted = false;
        const rows: Rows = updating(remoteOutput);
        const answer = (files: Array<string | null>) =>
          remoteInstance(files, {
            "domain.byApplicationId": listed(),
            "domain.delete": () => {
              if (deleted) return notFound("domain.delete", "Domain not found");
              deleted = true;
              return ok(row());
            },
          });
        // Dokploy read the file as empty and removed it whole.
        const first = answer([routeFile(own, sibling), null]);
        const { error, attr } = yield* Effect.gen(function* () {
          const error = yield* Effect.flip(destroy(remoteOutput));
          return { error, attr: yield* recordedAttr };
        }).pipe(provide(first, rows));
        expect(error).toMatchObject(lostOther);
        expect(first.count("domain.delete")).toBe(1);
        expect(attr).toMatchObject({ siblingRoutes: keeps });
        // The retry starts from the damaged file and still names it.
        const recorded = attr as DomainAttributes;
        const again = answer([null, null]);
        expect(yield* Effect.flip(destroy(recorded).pipe(provide(again, rows)))).toMatchObject(
          lostOther,
        );
        // Its route is back.
        const restored = answer([routeFile(sibling), routeFile(sibling)]);
        yield* destroy(recorded).pipe(provide(restored, rows));
      }),
    );

    it.effect("names a lost route on every retry of an update until it is disabled", () =>
      Effect.gen(function* () {
        const rows: Rows = updating(remoteOutput);
        const answer = (files: Array<string | null>, change?: Record<string, unknown>) =>
          remoteInstance(files, {
            "domain.byApplicationId": listed(change),
            "domain.one": ok(row()),
            "domain.update": (body) => ok(row(body)),
          });
        const port = { ...props, port: 8080 };
        const moved = { ...own, port: 8080 };
        const first = answer([routeFile(own, sibling), routeFile(moved)]);
        const { error, attr } = yield* Effect.gen(function* () {
          const error = yield* Effect.flip(reconcile(port, remoteOutput));
          return { error, attr: yield* recordedAttr };
        }).pipe(provide(first, rows));
        expect(error).toMatchObject(lostOther);
        expect(attr).toMatchObject({ routePending: true, siblingRoutes: keeps });
        const pending = attr as DomainAttributes;
        // The file the retry starts from no longer holds the lost route.
        const again = answer([routeFile(moved), routeFile(moved)]);
        expect(
          yield* Effect.flip(reconcile(port, pending).pipe(provide(again, rows))),
        ).toMatchObject(lostOther);
        // Disabled in the dashboard, it has no route to keep.
        const disabled = answer([routeFile(moved), routeFile(moved)], { enabled: false });
        const done = yield* reconcile(port, pending).pipe(provide(disabled, rows));
        expect(done).toMatchObject({ port: 8080 });
        expect(done.siblingRoutes).toBeUndefined();
        expect(done.routePending).toBeUndefined();
      }),
    );

    it.effect("requires both routers of an HTTPS domain the file held", () =>
      Effect.gen(function* () {
        const secure = { ...sibling, secure: true };
        const fake = remoteInstance([routeFile(own, secure), routeFile(own, sibling)], {
          "domain.byApplicationId": listed({ https: true }),
          "domain.one": ok(row()),
          "domain.update": (body) => ok(row(body)),
        });
        const error = yield* Effect.flip(
          reconcile(props, { ...remoteOutput, routePending: true }).pipe(
            provide(fake, updating(remoteOutput)),
          ),
        );
        expect(error).toMatchObject(lostOther);
      }),
    );
  });

  describe("a domain written on the Dokploy host", () => {
    const movedThere = (routes: Record<string, Route> = {}) =>
      remoteInstance([routeFile(own)], {
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
        "domain.delete": ok(row()),
        ...routes,
      });

    it.effect.each([["recorded there", output]] as const)(
      "deletes nothing once its application moved to a remote server, %s",
      ([, recorded]) =>
        Effect.gen(function* () {
          const fake = movedThere();
          const error = yield* Effect.flip(destroy(recorded).pipe(provide(fake)));
          expect(error).toMatchObject({
            _tag: "Dokploy.DomainApplicationMoved",
            serverId: null,
            appName: APP,
            live: SERVER,
            written: false,
          });
          expect(error.message).toContain("the Dokploy host");
          expect(fake.count("domain.delete")).toBe(0);
          expect(fake.count("application.one")).toBe(1);
          expect(fake.count("cluster.getNodes")).toBe(0);
          expect(fake.count("application.readTraefikConfig")).toBe(0);
        }),
    );

    it.effect("writes nothing, and reads nothing of the server, once its application moved", () =>
      Effect.gen(function* () {
        const fake = movedThere();
        const error = yield* Effect.flip(
          reconcile({ ...props, port: 8080 }, output).pipe(provide(fake, updating(output))),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainApplicationMoved",
          serverId: null,
          live: SERVER,
          written: false,
        });
        expect(fake.count("domain.update")).toBe(0);
        expect(fake.count("server.one")).toBe(0);
        expect(fake.count("cluster.getNodes")).toBe(0);
      }),
    );

    it.effect("deletes state that records no placement on the Dokploy host, and records it", () =>
      Effect.gen(function* () {
        const fake = instance({ "domain.delete": ok(row()) });
        const attr = yield* Effect.gen(function* () {
          yield* destroy(unplaced);
          return yield* recordedAttr;
        }).pipe(provide(fake, deleting(unplaced)));
        expect(fake.count("domain.delete")).toBe(1);
        expect(fake.count("application.one")).toBe(1);
        expect(fake.count("cluster.getNodes")).toBe(0);
        expect(attr).toEqual(output);
      }),
    );

    it.effect("records the Dokploy host for state that predates the record, on a write", () =>
      Effect.gen(function* () {
        const fake = instance({
          "domain.one": ok(row()),
          "domain.byApplicationId": ok([]),
          "domain.update": (body) => ok(row(body)),
          "domain.delete": ok(row()),
        });
        const updated = yield* reconcile({ ...props, port: 8080 }, unplaced).pipe(provide(fake));
        expect(updated).toEqual({ ...output, port: 8080 });
        yield* destroy(unplaced).pipe(provide(fake));
        expect(fake.count("domain.delete")).toBe(1);
        expect(fake.count("application.one")).toBe(2);
      }),
    );
  });

  describe("state that records no placement, of an application on the server", () => {
    const rows = [
      { domainId: "d1", host: props.host, path: "/", uniqueConfigKey: 31, enabled: true },
      { domainId: "d2", host: OTHER, path: "/", uniqueConfigKey: 32, enabled: true },
    ];

    it.effect("deletes the domain with the route checks of the server, and records its route", () =>
      Effect.gen(function* () {
        const fake = remoteInstance([routeFile(own, sibling), routeFile(sibling)], {
          "domain.byApplicationId": ok(rows),
          "domain.delete": ok(row()),
        });
        const attr = yield* Effect.gen(function* () {
          yield* destroy(unplaced);
          return yield* recordedAttr;
        }).pipe(provide(fake, deleting(unplaced)));
        expect(fake.count("domain.delete")).toBe(1);
        expect(fake.count("cluster.getNodes")).toBeGreaterThanOrEqual(4);
        expect(fake.count("application.readTraefikConfig")).toBe(2);
        expect(attr).toMatchObject({ routeFile: remoteOutput.routeFile });
      }),
    );

    it.effect("deletes nothing while the file lacks another enabled domain's route", () =>
      Effect.gen(function* () {
        const fake = remoteInstance([routeFile(own)], {
          "domain.byApplicationId": ok(rows),
          "domain.delete": ok(row()),
        });
        const error = yield* Effect.flip(destroy(unplaced).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainRoutesLost",
          hosts: [OTHER],
          written: false,
        });
        expect(fake.count("domain.delete")).toBe(0);
      }),
    );

    it.effect("writes an update with the route checks of the server, and records its route", () =>
      Effect.gen(function* () {
        const moved = { ...own, port: 8080 };
        const fake = remoteInstance([routeFile(own), routeFile(moved)], {
          "domain.one": ok(row()),
          "domain.update": (body) => ok(row(body)),
        });
        const updated = yield* reconcile({ ...props, port: 8080 }, unplaced).pipe(
          provide(fake, updating(unplaced)),
        );
        expect(updated).toEqual({ ...remoteOutput, port: 8080 });
        expect(fake.count("domain.update")).toBe(1);
        expect(fake.count("application.readTraefikConfig")).toBe(2);
      }),
    );
  });

  it.effect.each([
    ["the Dokploy host", null],
    ["another server", "srv-2"],
  ] as const)(
    "writes nothing for a domain named by application id once the app moved to %s",
    ([, live]) =>
      Effect.gen(function* () {
        // No managed Application in this stack refuses the move first.
        const fake = remoteInstance([routeFile(own)], {
          "application.one": ok({ ...remote, serverId: live }),
          "domain.one": ok(row()),
          "domain.update": (body) => ok(row(body)),
        });
        const error = yield* Effect.flip(
          reconcile({ ...props, host: OTHER }, remoteOutput).pipe(
            provide(fake, updating(remoteOutput)),
          ),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainApplicationMoved",
          serverId: SERVER,
          appName: APP,
          live,
          written: false,
        });
        expect(error.message).toContain("Nothing was written");
        expect(fake.count("domain.update")).toBe(0);
        expect(fake.count("application.readTraefikConfig")).toBe(0);
      }),
  );

  it.effect("fails the route check of a write the app moved away from after planning", () =>
    Effect.gen(function* () {
      // The app moves once the file before the write was read.
      let reads = 0;
      const fake = remoteInstance([routeFile(own), routeFile({ ...own, host: OTHER })], {
        "application.one": () => ok({ ...remote, serverId: reads++ < 2 ? SERVER : null }),
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const { error, attr } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile({ ...props, host: OTHER }, remoteOutput));
        return { error, attr: yield* recordedAttr };
      }).pipe(provide(fake, updating(remoteOutput)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainApplicationMoved",
        live: null,
        written: true,
      });
      expect(fake.count("domain.update")).toBe(1);
      expect(attr).toMatchObject({ routePending: true, routeFile: remoteOutput.routeFile });
    }),
  );

  it.effect(
    "claims an adopted domain with its route file, so a dashboard edit is written back",
    () =>
      Effect.gen(function* () {
        const declared = { ...props, domainId: "d1" };
        const candidate = { ...output, adopted: true, claimed: false };
        const claiming = remoteInstance([], { "domain.one": ok(row()) });
        const claimed = yield* reconcile(declared, candidate).pipe(provide(claiming));
        expect(claimed).toEqual({ ...remoteOutput, adopted: true });
        expect(claiming.count("domain.update")).toBe(0);
        expect(claiming.count("application.readTraefikConfig")).toBe(0);
        // The dashboard moves it to port 8080. Drift repair writes nothing.
        const drifted = row({ port: 8080 });
        const rows = { Res: attemptRow("Dokploy.Domain", { status: "created", attr: claimed }) };
        const repair = remoteInstance([routeFile(own)], {
          "domain.one": ok(drifted),
          "domain.update": (body) => ok(row(body)),
        });
        expect(
          yield* Effect.flip(
            reconcile(declared, { ...claimed, port: 8080 }).pipe(provide(repair, rows)),
          ),
        ).toMatchObject({ _tag: "Dokploy.DomainRepairNeedsDeploy" });
        expect(repair.count("domain.update")).toBe(0);
        // The ordinary deploy plans the write, makes it and confirms the route.
        const plan = remoteInstance([], { "domain.one": ok(drifted) });
        expect(yield* diff(declared, claimed).pipe(provide(plan, rows))).toEqual({
          action: "update",
        });
        const deploy = remoteInstance([routeFile({ ...own, port: 8080 }), routeFile(own)], {
          "domain.one": ok(drifted),
          "domain.update": (body) => ok(row(body)),
        });
        const written = yield* reconcile(declared, claimed).pipe(
          provide(deploy, updating(claimed)),
        );
        expect(written).toEqual({ ...remoteOutput, adopted: true });
        expect(deploy.count("domain.update")).toBe(1);
        expect(deploy.count("application.readTraefikConfig")).toBe(2);
      }),
  );

  it.effect("refuses drift repair, and the next deploy plans the write", () =>
    Effect.gen(function* () {
      // The dashboard moved the domain to port 8080; drift repair hands
      // reconcile what it observed, while the engine's row stays created.
      const drifted = row({ port: 8080 });
      const observed = { ...remoteOutput, port: 8080 };
      const repair = remoteInstance([routeFile(own)], {
        "domain.one": ok(drifted),
        "domain.update": (body) => ok(row(body)),
      });
      const rows = { Res: attemptRow("Dokploy.Domain", { status: "created", attr: remoteOutput }) };
      const error = yield* Effect.flip(reconcile(props, observed).pipe(provide(repair, rows)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainRepairNeedsDeploy", host: props.host });
      expect(repair.count("domain.update")).toBe(0);
      // State still records port 80, as the props do.
      const plan = remoteInstance([null], { "domain.one": ok(drifted) });
      expect(yield* diff(props, remoteOutput).pipe(provide(plan, rows))).toEqual({
        action: "update",
      });
      const settled = remoteInstance([null], { "domain.one": ok(row()) });
      expect(yield* diff(props, remoteOutput).pipe(provide(settled, rows))).toBeUndefined();
    }),
  );

  it.effect("refuses to create a domain again in drift repair", () =>
    Effect.gen(function* () {
      // The domain was deleted in the dashboard; the engine's row stays created.
      const fake = remoteInstance([null], { "domain.create": ok(row()) });
      const rows = { Res: attemptRow("Dokploy.Domain", { status: "created", attr: remoteOutput }) };
      const error = yield* Effect.flip(reconcile(props).pipe(provide(fake, rows)));
      expect(error).toMatchObject({ _tag: "Dokploy.DomainRepairNeedsDeploy", host: props.host });
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("fails with the permission a domain now needs when the key may not read the app", () =>
    Effect.gen(function* () {
      const fake = instance({
        "application.one": {
          status: 401,
          body: {
            message: "Permission denied",
            code: "UNAUTHORIZED",
            data: { code: "UNAUTHORIZED", httpStatus: 401, path: "application.one" },
          },
        },
        "domain.byApplicationId": ok([]),
        "domain.create": ok(row()),
      });
      const error = yield* Effect.flip(reconcile(props).pipe(provide(fake)));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReadRefused",
        applicationId: "a1",
        operation: "application.one",
      });
      expect(error.message).toContain("service read permission");
      expect(fake.count("domain.create")).toBe(0);
    }),
  );

  it.effect("reports a refused route read after the write as a check that failed", () =>
    Effect.gen(function* () {
      const refusedRead = {
        status: 401,
        body: {
          message: "Permission denied",
          code: "UNAUTHORIZED",
          data: { code: "UNAUTHORIZED", httpStatus: 401, path: "application.readTraefikConfig" },
        },
      };
      let reads = 0;
      const fake = remoteInstance([], {
        "domain.create": ok(row()),
        "application.readTraefikConfig": () => (reads++ === 0 ? ok(null) : refusedRead),
      });
      const { error, attr } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile(props));
        return { error, attr: yield* recordedAttr };
      }).pipe(provide(fake, creating));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainReadRefused",
        operation: "application.readTraefikConfig",
        written: true,
      });
      expect(error.message).not.toContain("Nothing was written");
      expect(error.message).toContain("could not be checked");
      expect(fake.count("domain.create")).toBe(1);
      expect(attr).toMatchObject({ routePending: true });
    }),
  );

  describe("destroy", () => {
    const deletable = (files: Array<string | null>, reachable?: Array<boolean>) => {
      let deleted = false;
      return remoteInstance(
        files,
        {
          "domain.delete": () => {
            if (deleted) return notFound("domain.delete", "Domain not found");
            deleted = true;
            return ok(row());
          },
        },
        reachable,
      );
    };

    it.effect("removes a domain alone and shows its routers gone from the server", () =>
      Effect.gen(function* () {
        const fake = deletable([routeFile(own), null]);
        yield* destroy(remoteOutput).pipe(provide(fake));
        expect(fake.count("domain.delete")).toBe(1);
        expect(fake.count("application.readTraefikConfig")).toBe(2);
      }),
    );

    it.effect("fails while its routers stay, and checks again once the row is gone", () =>
      Effect.gen(function* () {
        // Dokploy deleted the row, then could not write the file.
        const fake = deletable([routeFile(own), routeFile(own), routeFile(own), routeFile(own)]);
        const first = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
        expect(first).toMatchObject({
          _tag: "Dokploy.DomainRouteRemovalUnconfirmed",
          reason: "routed",
          serverId: SERVER,
        });
        expect(first.message).toContain(`/etc/dokploy/traefik/dynamic/${APP}.yml`);
        const again = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
        expect(again).toMatchObject({ _tag: "Dokploy.DomainRouteRemovalUnconfirmed" });
        // Someone removed the routers by hand.
        const cleared = deletable([routeFile(sibling)]);
        yield* destroy(remoteOutput).pipe(provide(cleared));
      }),
    );

    it.effect("deletes nothing while the server's Swarm node does not answer", () =>
      Effect.gen(function* () {
        const fake = deletable([routeFile(own)], [false]);
        const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
        expect(error).toMatchObject({ _tag: "Dokploy.DomainServerUnreachable" });
        expect(fake.count("domain.delete")).toBe(0);
      }),
    );

    it.effect("takes no file for no routers unless the node answers around the read", () =>
      Effect.gen(function* () {
        // The bracket before the delete holds; the one after does not.
        const fake = deletable([routeFile(own), null], [true, true, false]);
        const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainRouteRemovalUnconfirmed",
          reason: "unverified",
        });
      }),
    );

    /** {@link deletable} with `a1` gone, and the route file read by server and path answering `file`. */
    const orphaned = (
      file: Reply,
      reachable?: Array<boolean>,
      extra: Record<string, Route> = {},
    ) => {
      const asked: Array<string | null> = [];
      const routes = {
        "application.one": notFound("application.one", "Service not found"),
        "settings.readTraefikFile": (_: unknown, url: URL) => {
          asked.push(`${url.searchParams.get("serverId")}:${url.searchParams.get("path")}`);
          return file;
        },
        ...extra,
      };
      return {
        fake: remoteInstance([], { ...routes, "domain.delete": ok(row()) }, reachable),
        asked,
      };
    };
    const text = (file: string) => ({
      ...ok(JSON.stringify(file)),
      contentType: "application/json",
    });
    const catFailed = {
      status: 500,
      body: { message: "Remote command failed with exit code 1", code: "INTERNAL_SERVER_ERROR" },
    };

    it.effect.each([
      ["holds no router of it", text(routeFile(sibling))],
      ["is empty", ok(null)],
      ["is missing or cannot be read", catFailed],
    ] as const)(
      "lets a domain go whose application is gone once its route file on the recorded server %s",
      ([, file]) =>
        Effect.gen(function* () {
          const { fake, asked } = orphaned(file);
          yield* destroy(remoteOutput).pipe(provide(fake));
          expect(asked).toEqual([`${SERVER}:dynamic/${APP}.yml`]);
          expect(fake.count("application.readTraefikConfig")).toBe(0);
          expect(fake.count("cluster.getNodes")).toBe(2);
        }),
    );

    it.effect.each([
      ["still routes it", text(routeFile(own)), [true], "routed"],
      ["cannot be reached over SSH", unreachable, [true], "unverified"],
      ["is read while the node does not answer", text(routeFile(sibling)), [false], "unverified"],
    ] as const)(
      "keeps a domain whose application is gone while its route file %s",
      ([, file, reachable, reason]) =>
        Effect.gen(function* () {
          const { fake } = orphaned(file, [...reachable]);
          const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
          expect(error).toMatchObject({
            _tag: "Dokploy.DomainRouteRemovalUnconfirmed",
            reason,
            serverId: SERVER,
            appName: APP,
          });
        }),
    );

    it.effect.each([
      ["both node reads", [2, 2]],
      ["the node read after the file", [1, 2]],
    ] as const)(
      "keeps a domain whose application is gone while its Swarm lists another manager on %s",
      ([, managers]) =>
        Effect.gen(function* () {
          // A manager joined the recorded node's Swarm, and the server's
          // address may reach it: both machines list the recorded node.
          const manager = (ID: string) => ({
            ID,
            Spec: { Role: "manager", Availability: "active" },
            Status: { State: "ready" },
          });
          const swarm = (count: number) =>
            ok([manager(NODE), manager("node-second")].slice(0, count));
          const { fake } = orphaned(text(routeFile(sibling)), undefined, {
            "cluster.getNodes": inTurn([...managers], swarm),
          });
          const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
          expect(error).toMatchObject({
            _tag: "Dokploy.DomainRouteRemovalUnconfirmed",
            reason: "unverified",
          });
        }),
    );

    it.effect("deletes nothing once the application runs on another server", () =>
      Effect.gen(function* () {
        const fake = remoteInstance([null], {
          "application.one": ok({ ...remote, serverId: "srv-2" }),
          "domain.delete": ok(row()),
        });
        const error = yield* Effect.flip(destroy(remoteOutput).pipe(provide(fake)));
        expect(error).toMatchObject({
          _tag: "Dokploy.DomainApplicationMoved",
          serverId: SERVER,
          live: "srv-2",
          written: false,
        });
        expect(fake.count("domain.delete")).toBe(0);
        expect(fake.count("application.readTraefikConfig")).toBe(0);
      }),
    );
  });
});
