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
import { ConfigProvider, Effect, Layer } from "effect";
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
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import { fixtureReply, refusal } from "./fakeDokploy.ts";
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

const output: DomainAttributes = {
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
        ...output,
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
  const APP = "web-abc123";
  const remote = { applicationId: "a1", appName: APP, serverId: SERVER };

  /** The application's route file on the server, routing `host` as domain key 31 does. */
  const routeFile = (host = props.host, port = 80) =>
    [
      "http:",
      "  routers:",
      `    ${APP}-router-31:`,
      `      rule: Host(\`${host}\`)`,
      `      service: ${APP}-service-31`,
      "      middlewares: []",
      "      entryPoints:",
      "        - web",
      "  services:",
      `    ${APP}-service-31:`,
      "      loadBalancer:",
      "        servers:",
      `          - url: http://${APP}:${port}`,
      "        passHostHeader: true",
      "",
    ].join("\n");

  /** A fake Dokploy where `a1` runs on the server and its route file reads `file`. */
  const remoteInstance = (file: string | null, routes: Record<string, Route> = {}) =>
    instance({
      "application.one": ok(remote),
      // Dokploy sends the file as a JSON string, or `null`.
      "application.readTraefikConfig":
        file === null ? ok(null) : { ...ok(JSON.stringify(file)), contentType: "application/json" },
      "domain.byApplicationId": ok([]),
      ...routes,
    });

  const recordedAttr = (fake: Fake) =>
    Effect.gen(function* () {
      const state = yield* yield* State.State;
      const row = yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" });
      void fake;
      return (row as { attr?: unknown } | undefined)?.attr;
    });

  it.effect("creates a domain once its route file on the server routes the host", () =>
    Effect.gen(function* () {
      const fake = remoteInstance(routeFile(), { "domain.create": ok(row()) });
      const created = yield* reconcile(props).pipe(provide(fake));
      expect(created).toEqual(output);
      expect(fake.count("application.readTraefikConfig")).toBe(1);
    }),
  );

  it.effect.each([
    ["is missing or cannot be read", null],
    ["routes another host", "other"],
    ["forwards to another port", "port"],
  ] as const)("fails a create whose route file %s, and records the domain", ([, kind]) =>
    Effect.gen(function* () {
      const file =
        kind === null
          ? null
          : kind === "other"
            ? routeFile("alchemy-test-b.invalid")
            : routeFile(props.host, 8080);
      const fake = remoteInstance(file, { "domain.create": ok(row()) });
      const rows = { Res: attemptRow("Dokploy.Domain") };
      const { error, attr } = yield* Effect.gen(function* () {
        const error = yield* Effect.flip(reconcile(props));
        return { error, attr: yield* recordedAttr(fake) };
      }).pipe(provide(fake, rows));
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRouteNotWritten",
        domainId: "d1",
        host: props.host,
        serverId: SERVER,
      });
      expect(attr).toEqual({ ...output, routePending: true });
    }),
  );

  it.effect("writes the domain again on the next deploy until its route is confirmed", () =>
    Effect.gen(function* () {
      const pending = { ...output, routePending: true as const };
      expect(
        yield* diff(props, pending).pipe(
          provide(remoteInstance(null, { "domain.one": ok(row()) })),
        ),
      ).toEqual({
        action: "update",
      });
      const fake = remoteInstance(routeFile(), {
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const updated = yield* reconcile(props, pending).pipe(provide(fake));
      expect(updated).toEqual(output);
      expect(fake.count("domain.update")).toBe(1);
    }),
  );

  it.effect("keeps a pending route through a read", () =>
    Effect.gen(function* () {
      const pending = { ...output, routePending: true as const };
      const fake = remoteInstance(null, { "domain.one": ok(row()) });
      expect(yield* read(props, pending).pipe(provide(fake))).toEqual(pending);
    }),
  );

  it.effect("fails an update whose route file does not route the new host", () =>
    Effect.gen(function* () {
      const fake = remoteInstance(routeFile(), {
        "domain.one": ok(row()),
        "domain.update": (body) => ok(row(body)),
      });
      const error = yield* Effect.flip(
        reconcile({ ...props, host: "alchemy-test-b.invalid" }, output).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DomainRouteNotWritten",
        host: "alchemy-test-b.invalid",
      });
      expect(fake.count("domain.update")).toBe(1);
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
    }),
  );

  it.effect("reads no route file for a disabled domain, which has no route", () =>
    Effect.gen(function* () {
      const fake = remoteInstance(null, {
        "domain.one": ok(row({ enabled: false })),
        "domain.update": (body) => ok(row({ ...body, enabled: false })),
      });
      yield* reconcile({ ...props, port: 8080 }, output).pipe(provide(fake));
      expect(fake.count("application.readTraefikConfig")).toBe(0);
    }),
  );
});
