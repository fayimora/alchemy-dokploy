import * as Test from "@alchemy.run/test/Vitest";
import { describe, expect, it } from "@effect/vitest";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import { stringify } from "yaml";
import * as MiddlewareApi from "../src/api/applicationMiddleware.ts";
import * as RedirectApi from "../src/api/redirect.ts";
import * as SecurityApi from "../src/api/security.ts";
import {
  BasicAuth,
  BasicAuthProvider,
  type BasicAuthChangeOpen,
  desiredCredentials,
  type BasicAuthAttributes,
  type BasicAuthProps,
} from "../src/BasicAuth.ts";
import * as Dokploy from "../src/index.ts";
import { withMiddlewareLock } from "../src/internal/ApplicationMiddleware.ts";
import { withApplicationRoutes } from "../src/internal/RouteLock.ts";
import { Target } from "../src/internal/Target.ts";
import { Providers } from "../src/Providers.ts";
import {
  Redirect,
  RedirectProvider,
  type RedirectAttributes,
  type RedirectProps,
} from "../src/Redirect.ts";
import { fixtureReply, refusal, type Reply } from "./fakeDokploy.ts";
import { inPlan, instance, stamp } from "./providerHarness.ts";
import { secretTrail } from "./secretTrail.ts";

// This file wires the Redirect and BasicAuth providers alone, against a
// fake Dokploy that keeps the rows of one application as `application.one`
// lists them. Rows of other
// applications are kept too, and only a direct read by id answers them.

const APP = "app-1";
const OTHER_APP = "app-2";
const CANARY = "canary-basic-auth-password-5d1f";
const ROTATED = "canary-rotated-password-a7c2";
const BASIC_MARKER = /^alchemy-attempt-[0-9a-f]{32}$/;
const GUARD = /^alchemy-guard-[0-9a-f]{32}$/;
const ACK = /^alchemy-ack-[0-9a-f]{32}$/;
const REDIRECT_MARKER = /^\^alchemy-attempt-[0-9a-f]{32}\$$/;

interface RedirectRow {
  redirectId: string;
  applicationId: string;
  regex: string;
  replacement: string;
  permanent: boolean;
  uniqueConfigKey: number;
  createdAt: string;
}

interface SecurityRow {
  securityId: string;
  applicationId: string;
  username: string;
  password: string;
  createdAt: string;
}

interface Faults {
  /** Lose the answer of a create, after the row was inserted or not. */
  loseCreate?: "after-insert" | "before-insert";
  /** Refuse every create with a 400, inserting nothing. */
  refuseCreate?: boolean;
  /** Answer every create with this, inserting nothing, as a proxy's page or Dokploy's denial. */
  createReply?: Reply;
  /** Answer `security.update` with this, changing nothing. */
  updateReply?: Reply;
  /**
   * Lose the answer of `security.update` while Dokploy still runs it: it
   * changes nothing until the test calls `landUpdates`.
   */
  delayUpdate?: boolean;
  /**
   * Lose the answer of `security.update` after Dokploy read the row: it
   * changes nothing until the test calls `landUpdates`, then removes every
   * line with the username it read, and saves the row and writes its line
   * only when the row still exists, as `updateSecurityById` does.
   */
  delayAfterRead?: boolean;
  /** Insert this many rows per create. */
  copies?: number;
  /** `redirects.one`/`security.one` say 404 while the listing still shows the row. */
  oneSaysGone?: boolean;
  /** `security.update` answers without changing the row. */
  ignoreUpdate?: boolean;
  /** Lose the answer of `security.update` or `redirects.update`, after the change. */
  loseUpdate?: boolean;
  /**
   * `security.update` removes the user line, then fails and rolls the row
   * back, as Dokploy does when a write after `removeSecurityMiddleware` fails.
   */
  updateFailsAfterRemove?: boolean;
  /**
   * `security.update` removes the old line and writes the new one, then
   * fails to save the row and rolls it back, keeping the files.
   */
  updateFailsAfterWrite?: boolean;
  /** {@link OTHER_APP} runs on the Dokploy host too, named `app2`. */
  secondApp?: boolean;
  /** `security.delete` deletes the row, then fails before it rewrites the middleware. */
  deleteFailsAfterRow?: boolean;
  /** The application runs on a remote server. */
  remote?: boolean;
  /** `settings.readMiddlewareTraefikConfig` answers `true`, as Dokploy Cloud does. */
  cloud?: boolean;
  /** `settings.readMiddlewareTraefikConfig` is refused, as for a member's API key. */
  middlewaresRefused?: boolean;
  /** Another router in the route file, as {@link HTTP_REDIRECT}, which never gets `auth-app`. */
  extraRouter?: Record<string, unknown>;
  /** Runs after a create inserted its rows, as another writer would. */
  afterCreate?: (rows: {
    readonly redirects: Array<RedirectRow>;
    readonly security: Array<SecurityRow>;
  }) => void;
}

/**
 * The BasicAuth users of {@link APP} in Traefik's files, as Dokploy writes
 * them: one line per entry, plus what a failed write left. `extra` are
 * lines whose entry is gone; `missing` are entries whose line is gone;
 * `stripped`: the routers lost `auth-app` when the last line went.
 */
interface Traefik {
  extra: Array<string>;
  missing: Array<string>;
  stripped: boolean;
}

/**
 * The HTTP router of a domain with `https: true` that Dokploy writes after
 * the entries: it only redirects to HTTPS.
 */
const HTTP_REDIRECT = {
  rule: "Host(`app.example.com`)",
  service: "app-service-1",
  middlewares: ["redirect-to-https"],
  entryPoints: ["web"],
};

const dropOne = (list: Array<string>, item: string) => {
  const index = list.indexOf(item);
  if (index >= 0) list.splice(index, 1);
};

/** A fake Dokploy holding the redirect and BasicAuth rows of {@link APP} and others. */
const fakeApplication = (faults: Faults = {}) => {
  const redirects: Array<RedirectRow> = [];
  const security: Array<SecurityRow> = [];
  const traefik: Traefik = { extra: [], missing: [], stripped: false };
  /** The user names of `auth-app`, one per line. */
  const users = () => {
    const lines = security.filter((row) => row.applicationId === APP).map((row) => row.username);
    for (const name of traefik.missing) dropOne(lines, name);
    return [...lines, ...traefik.extra];
  };
  const routed = () => users().length > 0 && !traefik.stripped;
  /** The user names of `auth-app2`: one line per entry of {@link OTHER_APP}. */
  const otherUsers = () =>
    security.filter((row) => row.applicationId === OTHER_APP).map((row) => row.username);
  const local = (applicationId: string) =>
    applicationId === APP || (faults.secondApp === true && applicationId === OTHER_APP);
  /** `removeSecurityMiddleware`: every line named `username` goes. */
  const removeLines = (username: string) => {
    traefik.extra = traefik.extra.filter((name) => name !== username);
    const held = security.some((row) => row.applicationId === APP && row.username === username);
    if (held && !traefik.missing.includes(username)) traefik.missing.push(username);
  };
  const middlewaresFile = () =>
    stringify({
      http: {
        middlewares: Object.fromEntries(
          [
            ["auth-app", users()],
            ["auth-app2", otherUsers()],
          ]
            .filter(([, names]) => names!.length > 0)
            .map(([name, names]) => [
              name,
              {
                basicAuth: {
                  removeHeader: true,
                  users: (names as Array<string>).map(
                    (user, index) => `${user}:$2b$10$hash${index}`,
                  ),
                },
              },
            ]),
        ),
      },
    });
  const routeFile = (applicationId: string | null) =>
    stringify({
      http: {
        routers:
          applicationId === OTHER_APP
            ? {
                "app2-router-1": {
                  rule: "Host(`app2.example.com`)",
                  service: "app2-service-1",
                  middlewares: otherUsers().length > 0 ? ["auth-app2"] : [],
                },
              }
            : {
                "app-router-1": {
                  rule: "Host(`app.example.com`)",
                  service: "app-service-1",
                  middlewares: routed() ? ["auth-app"] : [],
                },
                ...(faults.extraRouter ? { "app-router-web": faults.extraRouter } : {}),
              },
      },
    });
  let next = 1;
  let fake: ReturnType<typeof instance>;
  const delayed: Array<() => void> = [];
  /** Run the updates {@link Faults.delayUpdate} held, as Dokploy finishing them. */
  const landUpdates = () => delayed.splice(0).forEach((land) => land());
  const last = (procedure: string) => fake.bodies[procedure]!.at(-1) as any;
  const ok = (body: unknown): Reply => ({ status: 200, body });
  const lost: Reply = { status: 0, body: null, unreachable: new Error("connection reset") };
  const create = (procedure: string, insert: (body: any) => void) => () => {
    const body = last(procedure);
    if (!local(body.applicationId)) return refusal(procedure, 404, "Service not found");
    if (faults.refuseCreate) return refusal(procedure, 400, "Bad request");
    if (faults.createReply) return faults.createReply;
    if (faults.loseCreate === "before-insert") return lost;
    for (let copy = 0; copy < (faults.copies ?? 1); copy++) insert(body);
    faults.afterCreate?.({ redirects, security });
    return faults.loseCreate === "after-insert" ? lost : ok(true);
  };
  const byId =
    <R>(rows: Array<R>, key: keyof R, procedure: string, message: string) =>
    (url: URL): Reply => {
      const id = url.searchParams.get(key as string);
      const row = rows.find((item) => item[key] === id);
      return row === undefined || faults.oneSaysGone ? refusal(procedure, 404, message) : ok(row);
    };
  fake = instance({
    "application.one": (url) => {
      const applicationId = url.searchParams.get("applicationId") ?? "";
      return local(applicationId)
        ? ok({
            applicationId,
            appName: applicationId === APP ? "app" : "app2",
            serverId: faults.remote ? "server-1" : null,
            redirects: redirects.filter((row) => row.applicationId === applicationId),
            security: security.filter((row) => row.applicationId === applicationId),
          })
        : refusal("application.one", 404, "Service not found");
    },
    "redirects.create": create("redirects.create", (body) =>
      redirects.push({
        redirectId: `r${next}`,
        uniqueConfigKey: next++,
        createdAt: "2026-12-13T00:00:00.000Z",
        ...body,
      }),
    ),
    "redirects.one": byId(redirects, "redirectId", "redirects.one", "Redirect not found"),
    "redirects.update": () => {
      const body = last("redirects.update");
      const row = redirects.find((item) => item.redirectId === body.redirectId);
      if (row === undefined) return refusal("redirects.update", 404, "Redirect not found");
      Object.assign(row, body);
      return faults.loseUpdate ? lost : ok(row);
    },
    "redirects.delete": () => {
      const { redirectId } = last("redirects.delete");
      const index = redirects.findIndex((item) => item.redirectId === redirectId);
      if (index < 0) return refusal("redirects.delete", 404, "Redirect not found");
      return ok(redirects.splice(index, 1)[0]);
    },
    "settings.readMiddlewareTraefikConfig": () =>
      faults.middlewaresRefused
        ? {
            status: 403,
            body: {
              message: "Forbidden",
              code: "FORBIDDEN",
              data: { code: "FORBIDDEN", httpStatus: 403 },
            },
          }
        : ok(faults.cloud ? true : middlewaresFile()),
    "application.readTraefikConfig": (url) => ok(routeFile(url.searchParams.get("applicationId"))),
    "security.create": create("security.create", (body) => {
      security.push({
        securityId: `s${next++}`,
        createdAt: "2026-12-13T00:00:00.000Z",
        ...body,
      });
      if (body.applicationId === APP) traefik.stripped = false;
    }),
    "security.one": byId(security, "securityId", "security.one", "Security not found"),
    "security.update": () => {
      const body = last("security.update");
      const row = security.find((item) => item.securityId === body.securityId);
      if (row === undefined) return refusal("security.update", 404, "Security not found");
      if (faults.updateReply) return faults.updateReply;
      if (faults.delayUpdate) {
        delayed.push(() => {
          removeLines(row.username);
          dropOne(traefik.missing, row.username);
          Object.assign(row, body);
          traefik.stripped = false;
        });
        return lost;
      }
      if (faults.delayAfterRead) {
        const read = row.username;
        delayed.push(() => {
          removeLines(read);
          const now = security.find((item) => item.securityId === body.securityId);
          if (now === undefined) {
            // Saving the row fails, and the files stay as written.
            if (users().length === 0) traefik.stripped = true;
            return;
          }
          dropOne(traefik.missing, read);
          Object.assign(now, body);
          traefik.stripped = false;
        });
        return lost;
      }
      if (faults.ignoreUpdate) return { status: 200, body: "", contentType: "application/json" };
      if (row.applicationId !== APP) {
        Object.assign(row, body);
        return { status: 200, body: "", contentType: "application/json" };
      }
      removeLines(row.username);
      if (users().length === 0) traefik.stripped = true;
      if (faults.updateFailsAfterRemove) return refusal("security.update", 400, "write failed");
      if (faults.updateFailsAfterWrite) {
        traefik.extra.push(body.username);
        traefik.stripped = false;
        return refusal("security.update", 400, "write failed");
      }
      // The row's own line comes back under its new name.
      dropOne(traefik.missing, row.username);
      Object.assign(row, body);
      traefik.stripped = false;
      if (faults.loseUpdate) return lost;
      return { status: 200, body: "", contentType: "application/json" };
    },
    "security.delete": () => {
      const { securityId } = last("security.delete");
      const index = security.findIndex((item) => item.securityId === securityId);
      if (index < 0) return refusal("security.delete", 404, "Security not found");
      const [row] = security.splice(index, 1);
      if (row!.applicationId !== APP) return ok(row);
      if (faults.deleteFailsAfterRow) {
        traefik.extra.push(row!.username);
        return refusal("security.delete", 400, "write failed");
      }
      traefik.extra = traefik.extra.filter((name) => name !== row!.username);
      dropOne(traefik.missing, row!.username);
      return ok(row);
    },
  });
  return { ...fake, redirects, security, traefik, users, routed, otherUsers, landUpdates };
};

type Fake = ReturnType<typeof fakeApplication>;

/** The requests that change something, by procedure. */
const writes = (fake: Fake) =>
  Object.keys(fake.calls).filter((procedure) => /\.(create|update|delete)$/.test(procedure));

const providersLayer = () =>
  Layer.effect(Providers, Provider.collection([Redirect, BasicAuth])).pipe(
    Layer.provide(Layer.mergeAll(RedirectProvider(), BasicAuthProvider())),
    Layer.provideMerge(Target.layer),
  );

const provide =
  (fake: { readonly layer: Layer.Layer<any> }, rows: Record<string, unknown> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      inPlan,
      Effect.provide(providersLayer().pipe(Layer.provideMerge(fake.layer))),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
      Effect.provideService(
        State.State,
        State.InMemoryService({ "test-stack": { test: rows } } as never),
      ),
      Effect.provideService(Stack, {
        name: "test-stack",
        stage: "test",
        resources: {},
        bindings: {},
      } as never),
      Effect.provideService(Stage, "test"),
    ) as Effect.Effect<A, E, never>;

const providerOf = <R extends ResourceLike>(type: string) =>
  Effect.map(Providers, (collection) => collection.get<R>(type) as ProviderService<R>);

/** The state row of a create in flight, as the engine writes it before reconcile. */
const creating = (resourceType: string, props: object, createIntent?: object) => ({
  status: "creating",
  fqn: "Res",
  logicalId: "Res",
  instanceId: "instance",
  namespace: undefined,
  resourceType,
  props,
  attr: undefined,
  providerVersion: 0,
  bindings: [],
  downstream: [],
  ...(createIntent === undefined ? {} : { createIntent }),
});

/** The state row of an update in flight, as the engine writes it before reconcile. */
const updating = (resourceType: string, props: object, attr: object) => ({
  ...creating(resourceType, props),
  status: "updating",
  attr,
});

/** The state row of a destroy in flight, as the engine writes it before delete. */
const deleting = (resourceType: string, props: object, attr: object) => ({
  ...creating(resourceType, props),
  status: "deleting",
  attr,
});

/** A settled state row of another resource, recording `attr`. */
const settled = (fqn: string, resourceType: string, attr: object) => ({
  ...creating(resourceType, {}),
  status: "created",
  fqn,
  logicalId: fqn,
  instanceId: `instance-${fqn}`,
  attr,
});

const hookArgs = (news: object, output?: object) => ({
  id: "Res",
  fqn: "Res",
  instanceId: "instance",
  news: news as never,
  olds: news as never,
  output: output as never,
  session: { note: () => Effect.void } as never,
  bindings: [],
});

const diffArgs = (news: object, output: object) => ({
  ...hookArgs(news, output),
  oldBindings: [],
  newBindings: [],
});

const deleteArgs = (news: object, output: object) =>
  ({ ...hookArgs(news, output), output }) as never;

const stateRow = Effect.gen(function* () {
  const state = yield* yield* State.State;
  return (yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" })) as any;
});

const WWW: RedirectProps = {
  applicationId: APP,
  regex: "^https?://www\\.example\\.com/(.*)",
  replacement: "https://example.com/$1",
};

const redirectRow = (redirectId: string, change: Partial<RedirectRow> = {}): RedirectRow => ({
  redirectId,
  applicationId: APP,
  regex: WWW.regex,
  replacement: WWW.replacement,
  permanent: false,
  uniqueConfigKey: 0,
  createdAt: "2026-12-13T00:00:00.000Z",
  ...change,
});

const redirectProvider = providerOf<Redirect>("Dokploy.Redirect");
const basicAuthProvider = providerOf<BasicAuth>("Dokploy.BasicAuth");

describe("redirect and security API", () => {
  it.effect("decodes the probed rows, with the password only in Redacted", () =>
    Effect.gen(function* () {
      const redirect = yield* Effect.provide(
        RedirectApi.one("z3woEHbEGirVFbE3qJoX6"),
        instance({ "redirects.one": fixtureReply("extras/redirects.one") }).layer,
      );
      expect(redirect).toMatchObject({ permanent: false, uniqueConfigKey: 5 });
      const entry = yield* Effect.provide(
        SecurityApi.one("iI_Pra-W00_JDn3JEEdB5"),
        instance({ "security.one": fixtureReply("extras/security.one") }).layer,
      );
      expect(entry.username).toBe("alchemy-test-user");
      expect(Redacted.isRedacted(entry.password)).toBe(true);
      expect(JSON.stringify(entry)).not.toContain("canary");
    }),
  );

  it.effect("reads Dokploy's 404s as gone", () =>
    Effect.gen(function* () {
      const layer = instance({
        "redirects.one": fixtureReply("extras/redirects.one.not-found"),
        "redirects.update": fixtureReply("extras/redirects.update.not-found"),
        "redirects.delete": fixtureReply("extras/redirects.delete.not-found"),
        "security.one": fixtureReply("extras/security.one.not-found"),
        "security.update": fixtureReply("extras/security.update.not-found"),
        "security.delete": fixtureReply("extras/security.delete.not-found"),
      }).layer;
      const id = "alchemy-test-missing-id";
      const tags = yield* Effect.provide(
        Effect.all([
          Effect.flip(RedirectApi.one(id)),
          Effect.flip(RedirectApi.update({ redirectId: id, ...WWW, permanent: true })),
          Effect.flip(RedirectApi.remove(id)),
          Effect.flip(SecurityApi.one(id)),
          Effect.flip(
            SecurityApi.update({
              securityId: id,
              username: "u",
              password: Redacted.make(CANARY),
            }),
          ),
          Effect.flip(SecurityApi.remove(id)),
        ]),
        layer,
      );
      expect(tags.map((error) => error._tag)).toEqual([
        "Dokploy.RedirectNotFound",
        "Dokploy.RedirectNotFound",
        "Dokploy.RedirectNotFound",
        "Dokploy.SecurityNotFound",
        "Dokploy.SecurityNotFound",
        "Dokploy.SecurityNotFound",
      ]);
    }),
  );

  it.effect("leaves no password in results, logs or spans", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push({
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        password: CANARY,
        createdAt: "2026-12-13T00:00:00.000Z",
      });
      const password = Redacted.make(CANARY);
      const trail = yield* secretTrail(fake.layer, [
        MiddlewareApi.middlewaresOf(APP),
        SecurityApi.one("s0"),
        SecurityApi.update({ securityId: "s0", username: "stage", password }),
        SecurityApi.create({ applicationId: APP, username: "other", password }),
        SecurityApi.create({ applicationId: "missing", username: "stage", password }),
        // The middlewares file holds each user's hash: only names come out.
        MiddlewareApi.authUsersOf("app"),
        MiddlewareApi.routerMiddlewaresOf(APP),
        SecurityApi.remove("s0"),
      ]);
      expect(trail.exits).toEqual([
        "Success",
        "Success",
        "Success",
        "Success",
        "Failure",
        "Success",
        "Success",
        "Success",
      ]);
      expect(trail.text).not.toContain(CANARY);
      expect(trail.text).not.toContain("$2b$");
    }),
  );

  it("takes only Dokploy's exact HTTP redirect router for one that never serves the application", () => {
    const routers = (value: unknown) =>
      MiddlewareApi.routerMiddlewaresIn(stringify({ http: { routers: value } }));
    const redirectOf = (router: Record<string, unknown>) => {
      const read = routers({ r: router });
      return read === "unreadable" ? read : read.map((one) => one.httpRedirect);
    };
    expect(redirectOf(HTTP_REDIRECT)).toEqual([true]);
    for (const router of [
      { ...HTTP_REDIRECT, entryPoints: ["websecure"] },
      { ...HTTP_REDIRECT, entryPoints: ["web", "websecure"] },
      { ...HTTP_REDIRECT, entryPoints: "web" },
      { ...HTTP_REDIRECT, entryPoints: undefined },
      { ...HTTP_REDIRECT, tls: { certResolver: "letsencrypt" } },
      { ...HTTP_REDIRECT, tls: null },
      { ...HTTP_REDIRECT, middlewares: ["redirect-to-https", "headers@file"] },
      { ...HTTP_REDIRECT, middlewares: ["redirect-to-https", 1] },
      { ...HTTP_REDIRECT, middlewares: "redirect-to-https" },
      { ...HTTP_REDIRECT, middlewares: undefined },
    ]) {
      expect(redirectOf(router)).toEqual([false]);
    }
    expect(routers(["redirect-to-https"])).toEqual([]);
    expect(routers({ r: "redirect-to-https" })).toEqual([{ middlewares: [], httpRedirect: false }]);
    // No domain, no router: nothing is left unprotected. Dokploy answers
    // `null` for no file; any other answer that is not text is unreadable.
    expect(MiddlewareApi.routerMiddlewaresIn(null)).toEqual([]);
    expect(MiddlewareApi.routerMiddlewaresIn(stringify({ http: {} }))).toEqual([]);
    expect(MiddlewareApi.routerMiddlewaresIn({})).toBe("unreadable");
    expect(MiddlewareApi.authUsersIn(null, "auth-app")).toEqual([]);
    expect(MiddlewareApi.authUsersIn({}, "auth-app")).toBe("unreadable");
  });
});

describe("Redirect", () => {
  it.effect("creates under an inert marker, records its id, then sets the declared props", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push(
        redirectRow("r0", { regex: "^http://old/(.*)", replacement: "http://new/$1" }),
      );
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const output = yield* provider.reconcile(hookArgs(WWW));
        return { output, row: yield* stateRow };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(result.output).toEqual({
        redirectId: "r1",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        target: stamp,
      });
      const [sent] = fake.bodies["redirects.create"] as Array<any>;
      expect(sent).toMatchObject({ applicationId: APP, replacement: WWW.replacement });
      expect(sent.regex).toMatch(REDIRECT_MARKER);
      // The marker never matches a URL Traefik sees, which starts with a scheme.
      expect(new RegExp(sent.regex).test("https://example.com/")).toBe(false);
      expect(result.row.createIntent).toEqual({
        target: stamp,
        applicationId: APP,
        before: ["r0"],
        token: sent.regex,
        id: "r1",
      });
      expect(fake.bodies["redirects.update"]).toEqual([
        { redirectId: "r1", regex: WWW.regex, replacement: WWW.replacement, permanent: false },
      ]);
      expect(fake.redirects.map((row) => row.regex)).toEqual(["^http://old/(.*)", WWW.regex]);
    }),
  );

  it.effect("claims the marked row of a create whose answer was lost", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "after-insert" });
      const output = yield* Effect.flatMap(redirectProvider, (provider) =>
        provider.reconcile(hookArgs(WWW)),
      ).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(output).toMatchObject({ redirectId: "r1", regex: WWW.regex });
      expect(fake.calls["redirects.create"]).toBe(1);
      expect(fake.redirects[0]!.regex).toBe(WWW.regex);
    }),
  );

  it.effect("keeps the attempt when a lost create left no row, and recovers it later", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "before-insert" });
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const error = yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        const intent = (yield* stateRow).createIntent;
        // The marked row arrives late: the next run claims it by its marker.
        fake.redirects.push(redirectRow("late", { regex: intent.token, uniqueConfigKey: 9 }));
        const read = yield* provider.read!({ ...hookArgs(WWW), olds: WWW });
        const claimed = yield* provider.reconcile(hookArgs(WWW));
        return { error, intent, read, claimed, after: (yield* stateRow).createIntent };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(result.error).toMatchObject({
        _tag: "Dokploy.MiddlewareCreateUnconfirmed",
        object: "redirect",
        answered: false,
      });
      expect(result.intent).toEqual({
        target: stamp,
        applicationId: APP,
        before: [],
        token: expect.stringMatching(REDIRECT_MARKER),
      });
      expect(result.read).toMatchObject({ redirectId: "late", applicationId: APP });
      expect(result.claimed).toMatchObject({ redirectId: "late", regex: WWW.regex });
      expect(result.after).toMatchObject({ token: result.intent.token, id: "late" });
      expect(fake.calls["redirects.create"]).toBe(1);
    }),
  );

  it.effect("sends no second create while a lost create's row has not appeared", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "before-insert" });
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        const { token } = (yield* stateRow).createIntent;
        // The plan's read and diff, a deploy's reconcile, and a destroy's read.
        const errors = [
          yield* Effect.flip(provider.read!({ ...hookArgs(WWW), olds: WWW })),
          yield* Effect.flip(provider.diff!({ ...diffArgs(WWW, {}), output: undefined })),
          yield* Effect.flip(provider.reconcile(hookArgs(WWW))),
        ];
        return { token, errors, intent: (yield* stateRow).createIntent };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      for (const error of result.errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareAttemptOpen",
          object: "redirect",
          applicationId: APP,
          marker: result.token,
          statePath: "test-stack/test/Res",
        });
        // The recovery adds the exact marker for the next run to claim; it
        // never edits state, which may hold an older generation.
        expect(error.message).toContain(`a redirect whose regex is exactly ${result.token}`);
        expect(error.message).not.toContain("alchemy state delete");
      }
      expect(result.intent).toMatchObject({ token: result.token });
      expect(fake.calls["redirects.create"]).toBe(1);
    }),
  );

  it.effect("never claims a redirect someone added with the declared regex after a refusal", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ refuseCreate: true });
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const refused = yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        const intent = (yield* stateRow).createIntent;
        // Someone adds the declared redirect in the dashboard.
        fake.redirects.push(redirectRow("theirs", { replacement: "https://theirs/$1" }));
        const read = yield* provider.read!({ ...hookArgs(WWW), olds: WWW });
        const again = yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        return { refused, intent, read, again };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(result.refused).not.toHaveProperty("_tag", "Dokploy.MiddlewareCreateUnconfirmed");
      expect(result.intent).toMatchObject({ refused: true });
      expect(result.read).toBeUndefined();
      expect(result.again).toMatchObject({
        _tag: "Dokploy.RedirectConflict",
        redirectId: "theirs",
      });
      expect(fake.redirects).toEqual([redirectRow("theirs", { replacement: "https://theirs/$1" })]);
      expect(fake.calls["redirects.update"]).toBeUndefined();
      expect(fake.calls["redirects.delete"]).toBeUndefined();
    }),
  );

  it.effect("fails on an open attempt on another application, not on a refused one", () =>
    Effect.gen(function* () {
      const open = {
        target: stamp,
        applicationId: "app-old",
        before: [],
        token: "^alchemy-attempt-0$",
      };
      const fake = fakeApplication();
      const error = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) => provider.reconcile(hookArgs(WWW))).pipe(
          provide(fake, { Res: creating("Dokploy.Redirect", WWW, open) }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.MiddlewareAttemptOpen",
        applicationId: "app-old",
        marker: open.token,
      });
      expect(fake.calls["redirects.create"]).toBeUndefined();
      const output = yield* Effect.flatMap(redirectProvider, (provider) =>
        provider.reconcile(hookArgs(WWW)),
      ).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW, { ...open, refused: true }) }));
      expect(output).toMatchObject({ redirectId: "r1", applicationId: APP });
    }),
  );

  it.effect("claims nothing when two rows carry the marker", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ copies: 2 });
      const error = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) => provider.reconcile(hookArgs(WWW))).pipe(
          provide(fake, { Res: creating("Dokploy.Redirect", WWW) }),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.MiddlewareCreateAmbiguous",
        ids: ["r1", "r2"],
      });
      expect(fake.calls["redirects.update"]).toBeUndefined();
    }),
  );

  it.effect("keeps the marked row when the declared regex is taken before it is set", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({
        afterCreate: (self) => {
          self.redirects.push(redirectRow("theirs", { replacement: "https://theirs/$1" }));
        },
      });
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const error = yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        return { error, intent: (yield* stateRow).createIntent };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(result.error).toMatchObject({
        _tag: "Dokploy.RedirectConflict",
        redirectId: "theirs",
      });
      expect(result.intent).toMatchObject({ id: "r1" });
      expect(fake.redirects.find((row) => row.redirectId === "r1")!.regex).toMatch(REDIRECT_MARKER);
      expect(fake.redirects.find((row) => row.redirectId === "theirs")!.replacement).toBe(
        "https://theirs/$1",
      );
      expect(fake.calls["redirects.update"]).toBeUndefined();
    }),
  );

  it.effect("a destroy finds a lost create's marked row and deletes only it", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "before-insert" });
      yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        const { token } = (yield* stateRow).createIntent;
        fake.redirects.push(
          redirectRow("theirs", { replacement: "https://theirs/$1" }),
          redirectRow("late", { regex: token }),
        );
        const found = yield* provider.read!({ ...hookArgs(WWW), olds: WWW });
        expect(found).toMatchObject({ redirectId: "late" });
        yield* provider.delete(deleteArgs(WWW, found!));
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(fake.redirects.map((row) => row.redirectId)).toEqual(["theirs"]);
    }),
  );

  it.effect("refuses a recorded id that Dokploy answers on another application", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push(redirectRow("r0", { applicationId: OTHER_APP }));
      const output: RedirectAttributes = { ...redirectRow("r0"), target: stamp };
      const errors = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        return [
          yield* Effect.flip(provider.read!({ ...hookArgs(WWW, output), olds: WWW })),
          yield* Effect.flip(provider.diff!(diffArgs({ ...WWW, permanent: true }, output))),
          yield* Effect.flip(provider.reconcile(hookArgs({ ...WWW, permanent: true }, output))),
          yield* Effect.flip(provider.delete(deleteArgs(WWW, output))),
        ];
      }).pipe(provide(fake));
      for (const error of errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareRowMismatch",
          id: "r0",
          applicationId: APP,
          foundApplicationId: OTHER_APP,
        });
      }
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("refuses an attempt's recorded id that Dokploy answers on another application", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push(redirectRow("r5", { applicationId: OTHER_APP }));
      const proven = {
        target: stamp,
        applicationId: APP,
        before: [],
        token: "^alchemy-attempt-0$",
        id: "r5",
      };
      const errors = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        return [
          yield* Effect.flip(provider.read!({ ...hookArgs(WWW), olds: WWW })),
          yield* Effect.flip(provider.reconcile(hookArgs(WWW))),
        ];
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW, proven) }));
      expect(errors).toMatchObject([
        { _tag: "Dokploy.MiddlewareRowMismatch", id: "r5" },
        { _tag: "Dokploy.MiddlewareRowMismatch", id: "r5" },
      ]);
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("refuses a regex another redirect holds, before any write", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const row = redirectRow("r0", { replacement: "https://elsewhere/$1" });
      fake.redirects.push(row);
      const foreign = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) => provider.reconcile(hookArgs(WWW))).pipe(
          provide(fake),
        ),
      );
      expect(foreign).toMatchObject({ _tag: "Dokploy.RedirectConflict", redirectId: "r0" });
      expect(foreign).not.toHaveProperty("managedBy");
      const other: RedirectAttributes = { ...row, target: stamp };
      const managed = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) => provider.reconcile(hookArgs(WWW))).pipe(
          provide(fake, { Other: settled("Other", "Dokploy.Redirect", other) }),
        ),
      );
      expect(managed).toMatchObject({ _tag: "Dokploy.RedirectConflict", managedBy: "Other" });
      expect(fake.calls["redirects.create"]).toBeUndefined();
    }),
  );

  it.effect("plans an update for dashboard drift and writes the declared redirect back", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push(
        redirectRow("r0", { replacement: "https://drifted/$1", permanent: true }),
      );
      const output: RedirectAttributes = {
        redirectId: "r0",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        target: stamp,
      };
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const diff = yield* provider.diff!(diffArgs(WWW, output));
        const written = yield* provider.reconcile(hookArgs(WWW, output));
        return { diff, written };
      }).pipe(provide(fake));
      expect(result.diff).toEqual({ action: "update" });
      expect(result.written).toEqual(output);
      expect(fake.redirects[0]).toMatchObject({ replacement: WWW.replacement, permanent: false });
      expect(fake.calls["redirects.create"]).toBeUndefined();
    }),
  );

  it.effect("replaces a redirect deleted outside the stack, or moved to another application", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const output: RedirectAttributes = {
        redirectId: "gone",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        target: stamp,
      };
      const diffs = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        return [
          yield* provider.diff!(diffArgs(WWW, output)),
          yield* provider.diff!(diffArgs({ ...WWW, applicationId: OTHER_APP }, output)),
        ];
      }).pipe(provide(fake));
      expect(diffs).toEqual([{ action: "replace" }, { action: "replace" }]);
    }),
  );

  it.effect("plans nothing when a read says gone and the listing still shows the row", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ oneSaysGone: true });
      fake.redirects.push(redirectRow("r0"));
      const output: RedirectAttributes = { ...fake.redirects[0]!, target: stamp };
      const error = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) => provider.diff!(diffArgs(WWW, output))).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.MiddlewareAbsenceNotConfirmed", id: "r0" });
    }),
  );

  it.effect("deletes, and counts a redirect already gone as deleted", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push(redirectRow("r0"));
      const output: RedirectAttributes = { ...fake.redirects[0]!, target: stamp };
      yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        yield* provider.delete(deleteArgs(WWW, output));
        yield* provider.delete(deleteArgs(WWW, output));
      }).pipe(provide(fake));
      expect(fake.redirects).toEqual([]);
      expect(fake.calls["redirects.delete"]).toBe(1);
    }),
  );

  it.effect("refuses empty props before any request", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const error = yield* Effect.flip(
        Effect.flatMap(redirectProvider, (provider) =>
          provider.reconcile(hookArgs({ ...WWW, regex: "" })),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.InvalidRedirectProps", field: "regex" });
      expect(fake.calls["application.one"]).toBeUndefined();
    }),
  );
});

const STAGE: BasicAuthProps = {
  applicationId: APP,
  username: "stage",
  password: Redacted.make(CANARY),
};

const entry = (securityId: string, username: string, password = CANARY): SecurityRow => ({
  securityId,
  applicationId: APP,
  username,
  password,
  createdAt: "2026-12-13T00:00:00.000Z",
});

const STAGE_OUTPUT: BasicAuthAttributes = {
  securityId: "s0",
  applicationId: APP,
  username: "stage",
  target: stamp,
};

describe("BasicAuth", () => {
  it.effect("creates under a marker with a password never stored, then sets the declared one", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const output = yield* provider.reconcile(hookArgs(STAGE));
        return { output, row: yield* stateRow };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.output).toEqual({
        securityId: "s1",
        applicationId: APP,
        username: "stage",
        target: stamp,
      });
      const [sent, guard] = fake.bodies["security.create"] as Array<any>;
      expect(sent.username).toMatch(BASIC_MARKER);
      expect(sent.password).not.toBe(CANARY);
      expect(sent.password.length).toBeGreaterThanOrEqual(32);
      // The marked entry is the only user, so the rename goes behind a
      // guard user, which goes once the declared user is in Traefik.
      expect(guard.username).toMatch(GUARD);
      expect(guard.password).not.toBe(sent.password);
      expect(fake.calls["security.delete"]).toBe(1);
      expect(fake.users()).toEqual(["stage"]);
      expect(fake.routed()).toBe(true);
      expect(result.row.createIntent).toEqual({
        target: stamp,
        applicationId: APP,
        before: [],
        token: sent.username,
        id: "s1",
      });
      expect(fake.bodies["security.update"]).toEqual([
        { securityId: "s1", username: "stage", password: CANARY },
      ]);
      const recorded = JSON.stringify({ output: result.output, intent: result.row.createIntent });
      expect(recorded).not.toContain(CANARY);
      expect(recorded).not.toContain(sent.password);
      expect(recorded).not.toContain(guard.password);
      expect(fake.security).toMatchObject([{ securityId: "s1", username: "stage" }]);
    }),
  );

  it.effect("claims a lost create's entry by its marker, and records no password", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "after-insert" });
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const output = yield* provider.reconcile(hookArgs(STAGE));
        return { output, row: yield* stateRow };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.output).toMatchObject({ securityId: "s1", username: "stage" });
      expect(result.row.createIntent).toEqual({
        target: stamp,
        applicationId: APP,
        before: [],
        token: expect.stringMatching(BASIC_MARKER),
        id: "s1",
      });
      expect((fake.bodies["security.create"] as Array<any>).map((body) => body.username)).toEqual([
        expect.stringMatching(BASIC_MARKER),
        expect.stringMatching(GUARD),
      ]);
    }),
  );

  it.effect("never claims an entry someone added with the declared username after a refusal", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ refuseCreate: true });
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const refused = yield* Effect.flip(provider.reconcile(hookArgs(STAGE)));
        // Someone adds the declared username in the dashboard.
        fake.security.push(entry("theirs", "stage", "their-password"));
        const read = yield* provider.read!({ ...hookArgs(STAGE), olds: STAGE });
        const again = yield* Effect.flip(provider.reconcile(hookArgs(STAGE)));
        return { refused, read, again, intent: (yield* stateRow).createIntent };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.intent).toMatchObject({ refused: true });
      expect(result.read).toBeUndefined();
      expect(result.again).toMatchObject({
        _tag: "Dokploy.BasicAuthUsernameTaken",
        securityId: "theirs",
      });
      expect(result.again.message).not.toContain("their-password");
      expect(fake.security).toEqual([entry("theirs", "stage", "their-password")]);
      expect(fake.calls["security.update"]).toBeUndefined();
      expect(fake.calls["security.delete"]).toBeUndefined();
    }),
  );

  it.effect("never claims an entry with a refused attempt's marker", () =>
    Effect.gen(function* () {
      const token = `alchemy-attempt-${"0".repeat(32)}`;
      const refused = { target: stamp, applicationId: APP, before: [], token, refused: true };
      const fake = fakeApplication();
      fake.security.push(entry("late", token, "unknown"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const read = yield* provider.read!({ ...hookArgs(STAGE), olds: STAGE });
        const output = yield* provider.reconcile(hookArgs(STAGE));
        return { read, output };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE, refused) }));
      expect(result.read).toBeUndefined();
      expect(result.output.securityId).not.toBe("late");
      expect(fake.security).toContainEqual(entry("late", token, "unknown"));
      expect((fake.bodies["security.update"] as Array<any>).map((body) => body.securityId)).toEqual(
        [result.output.securityId],
      );
    }),
  );

  it.effect("keeps the marked entry when the username is taken before the rename", () =>
    Effect.gen(function* () {
      let race = true;
      const fake = fakeApplication({
        afterCreate: (self) => {
          if (race) self.security.push(entry("theirs", "stage", "their-password"));
        },
      });
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const error = yield* Effect.flip(provider.reconcile(hookArgs(STAGE)));
        const intent = (yield* stateRow).createIntent;
        // Once theirs goes, the next run renames the entry it recorded.
        race = false;
        fake.security.splice(
          fake.security.findIndex((row) => row.securityId === "theirs"),
          1,
        );
        const output = yield* provider.reconcile(hookArgs(STAGE));
        return { error, intent, output };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.error).toMatchObject({
        _tag: "Dokploy.BasicAuthUsernameTaken",
        securityId: "theirs",
      });
      expect(result.intent).toMatchObject({ id: "s1" });
      expect(result.output).toMatchObject({ securityId: "s1", username: "stage" });
      // The marked entry and, once it is the only user, a guard for the rename.
      expect(fake.calls["security.create"]).toBe(2);
      expect(fake.bodies["security.update"]).toEqual([
        { securityId: "s1", username: "stage", password: CANARY },
      ]);
    }),
  );

  it.effect("finishes the rename of an attempt whose id is recorded", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const token = "alchemy-attempt-00000000000000000000000000000000";
      fake.security.push(entry("s5", token, "unknown"));
      const proven = { target: stamp, applicationId: APP, before: [], token, id: "s5" };
      const output = yield* Effect.flatMap(basicAuthProvider, (provider) =>
        provider.reconcile(hookArgs(STAGE)),
      ).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE, proven) }));
      expect(output).toMatchObject({ securityId: "s5", username: "stage" });
      expect(fake.security).toMatchObject([{ securityId: "s5", username: "stage" }]);
      expect((fake.bodies["security.create"] as Array<any>).map((body) => body.username)).toEqual([
        expect.stringMatching(GUARD),
      ]);
    }),
  );

  it.effect("a destroy finds a lost create's marked entry and deletes only it", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "before-insert" });
      yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(STAGE)));
        const { token } = (yield* stateRow).createIntent;
        fake.security.push(entry("theirs", "stage", "their-password"), entry("late", token));
        const found = yield* provider.read!({ ...hookArgs(STAGE), olds: STAGE });
        expect(found).toMatchObject({ securityId: "late", username: token });
        yield* provider.delete(deleteArgs(STAGE, found!));
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(fake.security.map((row) => row.securityId)).toEqual(["theirs"]);
    }),
  );

  it.effect("refuses a recorded id that Dokploy answers on another application", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push({ ...entry("s0", "stage"), applicationId: OTHER_APP });
      const rotated = { ...STAGE, password: Redacted.make(ROTATED) };
      const errors = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        return [
          yield* Effect.flip(provider.read!({ ...hookArgs(STAGE, STAGE_OUTPUT), olds: STAGE })),
          yield* Effect.flip(provider.diff!(diffArgs(rotated, STAGE_OUTPUT))),
          yield* Effect.flip(provider.reconcile(hookArgs(rotated, STAGE_OUTPUT))),
          yield* Effect.flip(provider.delete(deleteArgs(STAGE, STAGE_OUTPUT))),
        ];
      }).pipe(provide(fake));
      for (const error of errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareRowMismatch",
          id: "s0",
          applicationId: APP,
          foundApplicationId: OTHER_APP,
        });
        expect(error.message).not.toContain(CANARY);
      }
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("refuses a username another entry holds, before any write", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage", "someone-else"));
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) => provider.reconcile(hookArgs(STAGE))).pipe(
          provide(fake),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.BasicAuthUsernameTaken",
        securityId: "s0",
        username: "stage",
      });
      expect(fake.calls["security.create"]).toBeUndefined();
      expect(error.message).not.toContain("someone-else");
    }),
  );

  it.effect("rotates the password in place and reads the change back", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"));
      const rotated = { ...STAGE, password: Redacted.make(ROTATED) };
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const unchanged = yield* provider.diff!(diffArgs(STAGE, STAGE_OUTPUT));
        const diff = yield* provider.diff!(diffArgs(rotated, STAGE_OUTPUT));
        const written = yield* provider.reconcile(hookArgs(rotated, STAGE_OUTPUT));
        return { unchanged, diff, written };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.unchanged).toBeUndefined();
      expect(result.diff).toEqual({ action: "update" });
      expect(result.written).toEqual(STAGE_OUTPUT);
      expect(fake.security[0]!.password).toBe(ROTATED);
      expect(fake.bodies["security.update"]).toEqual([
        { securityId: "s0", username: "stage", password: ROTATED },
      ]);
    }),
  );

  it.effect("fails when a read after the change does not show it", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ ignoreUpdate: true });
      fake.security.push(entry("s0", "stage"));
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.reconcile(
            hookArgs({ ...STAGE, password: Redacted.make(ROTATED) }, STAGE_OUTPUT),
          ),
        ).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) })),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BasicAuthUpdateUnconfirmed" });
      expect(error.message).not.toContain(ROTATED);
    }),
  );

  it.effect("refuses a rename onto a taken username", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"), entry("s9", "admin"));
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.reconcile(hookArgs({ ...STAGE, username: "admin" }, STAGE_OUTPUT)),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BasicAuthUsernameTaken", securityId: "s9" });
      expect(fake.calls["security.update"]).toBeUndefined();
    }),
  );

  it.effect("refuses to delete an entry whose username another entry shares", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"), entry("s9", "stage"));
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.delete(deleteArgs(STAGE, STAGE_OUTPUT)),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BasicAuthUsernameShared", others: ["s9"] });
      expect(fake.calls["security.delete"]).toBeUndefined();
    }),
  );

  it.effect("deletes, and counts an entry already gone as deleted", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"));
      yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* provider.delete(deleteArgs(STAGE, STAGE_OUTPUT));
        yield* provider.delete(deleteArgs(STAGE, STAGE_OUTPUT));
      }).pipe(provide(fake));
      expect(fake.security).toEqual([]);
      expect(fake.calls["security.delete"]).toBe(1);
    }),
  );

  it.effect("refuses a username with a colon and a password that is not Redacted", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const errors = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        return [
          yield* Effect.flip(provider.reconcile(hookArgs({ ...STAGE, username: "a:b" }))),
          yield* Effect.flip(provider.reconcile(hookArgs({ ...STAGE, password: CANARY }))),
          // The provider names its guard users and markers so.
          yield* Effect.flip(
            provider.reconcile(hookArgs({ ...STAGE, username: "alchemy-guard-0123" })),
          ),
          // The plan runs diff on a new resource with no output.
          yield* Effect.flip(
            provider.diff!({ ...diffArgs({ ...STAGE, password: CANARY }, {}), output: undefined }),
          ),
        ];
      }).pipe(provide(fake));
      expect(errors).toMatchObject([
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "username" },
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "password" },
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "username" },
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "password" },
      ]);
      expect(errors.map((error) => error.message).join("\n")).not.toContain(CANARY);
      expect(fake.calls["application.one"]).toBeUndefined();
    }),
  );

  it.effect("dies at declaration on a plain password, also while applicationId waits", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const declare = BasicAuth as unknown as (id: string, props: unknown) => Effect.Effect<any>;
      const declarations = {
        resolved: declare("Stage", { ...STAGE, password: CANARY }),
        "partly resolved": Effect.flatMap(Redirect("Up", WWW), (up) =>
          declare("Stage", {
            ...STAGE,
            applicationId: Output.map(up.applicationId, (id: string) => id),
            password: CANARY,
          }),
        ),
      };
      for (const declaration of Object.values(declarations)) {
        const exit = yield* Effect.exit(declaration.pipe(provide(fake)));
        expect(Exit.isFailure(exit)).toBe(true);
        const error: any = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
        expect(error).toMatchObject({ _tag: "Dokploy.InvalidBasicAuthProps", field: "password" });
        expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
      }
      const accepted = yield* Effect.exit(declare("Stage", STAGE).pipe(provide(fake)));
      expect(Exit.isSuccess(accepted)).toBe(true);
    }),
  );
});

/** Dokploy's tRPC denial of `procedure`, with the code and status in `data` too. */
const denial = (procedure: string, status: 401 | 403): Reply => {
  const code = status === 401 ? "UNAUTHORIZED" : "FORBIDDEN";
  return {
    status,
    body: { message: "Denied", code, data: { code, httpStatus: status, path: procedure } },
  };
};

describe("create attempts of either kind", () => {
  const OTHER_TARGET = { ...stamp, origin: "https://other-dokploy.test" };
  const kinds = [
    {
      type: "Dokploy.Redirect",
      props: WWW,
      provider: redirectProvider as Effect.Effect<any, never, any>,
      token: "^alchemy-attempt-00000000000000000000000000000000$",
      create: "redirects.create",
      one: "redirects.one",
      add: (fake: Fake, id: string, token: string) =>
        fake.redirects.push(redirectRow(id, { regex: token })),
      markers: (fake: Fake) => fake.redirects.map((row) => row.regex),
    },
    {
      type: "Dokploy.BasicAuth",
      props: STAGE,
      provider: basicAuthProvider as Effect.Effect<any, never, any>,
      token: "alchemy-attempt-00000000000000000000000000000000",
      create: "security.create",
      one: "security.one",
      add: (fake: Fake, id: string, token: string) => fake.security.push(entry(id, token)),
      markers: (fake: Fake) => fake.security.map((row) => row.username),
    },
  ] as const;

  for (const kind of kinds) {
    it.effect(
      `${kind.type}: never looks for an attempt on another target than the one it was sent to`,
      () =>
        Effect.gen(function* () {
          // The credentials now reach another instance, where a row with the
          // same id, carrying the same marker, happens to exist.
          const fake = fakeApplication();
          kind.add(fake, "x1", kind.token);
          const sent = { target: OTHER_TARGET, applicationId: APP, before: [], token: kind.token };
          for (const intent of [sent, { ...sent, id: "x1" }]) {
            const errors = yield* Effect.gen(function* () {
              const provider = yield* kind.provider;
              return [
                // A deploy, and a destroy, recover a `creating` row through read.
                yield* Effect.flip(provider.read({ ...hookArgs(kind.props), olds: kind.props })),
                yield* Effect.flip(provider.reconcile(hookArgs(kind.props))),
              ];
            }).pipe(provide(fake, { Res: creating(kind.type, kind.props, intent) }));
            expect(errors).toMatchObject([
              { _tag: "Dokploy.TargetMismatch", part: "origin" },
              { _tag: "Dokploy.TargetMismatch", part: "origin" },
            ]);
          }
          expect(fake.calls["application.one"]).toBeUndefined();
          expect(fake.calls[kind.one]).toBeUndefined();
          expect(writes(fake)).toEqual([]);
        }),
    );

    it.effect(`${kind.type}: refuses an attempt state records without its target`, () =>
      Effect.gen(function* () {
        const fake = fakeApplication();
        kind.add(fake, "x1", kind.token);
        const unstamped = { applicationId: APP, before: [], token: kind.token };
        const errors = yield* Effect.gen(function* () {
          const provider = yield* kind.provider;
          return [
            yield* Effect.flip(provider.read({ ...hookArgs(kind.props), olds: kind.props })),
            yield* Effect.flip(provider.reconcile(hookArgs(kind.props))),
          ];
        }).pipe(provide(fake, { Res: creating(kind.type, kind.props, unstamped) }));
        expect(errors).toMatchObject([
          { _tag: "Dokploy.MiddlewareAttemptUnreadable", fqn: "Res" },
          { _tag: "Dokploy.MiddlewareAttemptUnreadable", fqn: "Res" },
        ]);
        expect(fake.calls["application.one"]).toBeUndefined();
        expect(writes(fake)).toEqual([]);
      }),
    );

    it.effect(
      `${kind.type}: a fresh process fails on an open attempt, then claims its late row`,
      () =>
        Effect.gen(function* () {
          // Nothing of an earlier process is kept: only the state row records the attempt.
          const fake = fakeApplication();
          const open = { target: stamp, applicationId: APP, before: [], token: kind.token };
          const rows = { Res: creating(kind.type, kind.props, open) };
          const errors = yield* Effect.gen(function* () {
            const provider = yield* kind.provider;
            return [
              yield* Effect.flip(provider.read({ ...hookArgs(kind.props), olds: kind.props })),
              yield* Effect.flip(provider.diff({ ...diffArgs(kind.props, {}), output: undefined })),
              yield* Effect.flip(provider.reconcile(hookArgs(kind.props))),
            ];
          }).pipe(provide(fake, rows));
          for (const error of errors) {
            expect(error).toMatchObject({
              _tag: "Dokploy.MiddlewareAttemptOpen",
              applicationId: APP,
              marker: kind.token,
            });
          }
          expect(writes(fake)).toEqual([]);
          kind.add(fake, "late", kind.token);
          const found = yield* Effect.flatMap(kind.provider, (provider) =>
            provider.read({ ...hookArgs(kind.props), olds: kind.props }),
          ).pipe(provide(fake, rows));
          expect(found).toMatchObject({ applicationId: APP });
          expect(writes(fake)).toEqual([]);
        }),
    );

    it.effect(`${kind.type}: takes only Dokploy's 401 or 403 for a refused create`, () =>
      Effect.gen(function* () {
        for (const [reply, denied] of [
          [{ status: 403, body: "<html>Forbidden</html>" }, false],
          [{ status: 401, body: "<html>Unauthorized</html>" }, false],
          [denial(kind.create, 403), true],
        ] as const) {
          const faults: Faults = { createReply: reply };
          const fake = fakeApplication(faults);
          const result = yield* Effect.gen(function* () {
            const provider = yield* kind.provider;
            const failed = yield* Effect.flip(provider.reconcile(hookArgs(kind.props)));
            faults.createReply = undefined;
            const intent = (yield* stateRow).createIntent;
            // The create a proxy answered for lands late.
            kind.add(fake, "late", intent.token);
            const found = yield* provider.read({ ...hookArgs(kind.props), olds: kind.props });
            return { failed, intent, found };
          }).pipe(provide(fake, { Res: creating(kind.type, kind.props) }));
          if (denied) {
            expect(result.failed).toMatchObject({
              _tag: "Dokploy.RequestFailed",
              reason: "Forbidden",
            });
            expect(result.intent.refused).toBe(true);
            expect(result.found).toBeUndefined();
          } else {
            expect(result.failed).toMatchObject({
              _tag: "Dokploy.MiddlewareCreateUnconfirmed",
              answered: false,
            });
            expect(result.intent.refused).toBeUndefined();
            expect(result.found).toMatchObject({ applicationId: APP });
          }
          expect(fake.calls[kind.create]).toBe(1);
        }
      }),
    );

    it.effect(`${kind.type}: sends no create when state cannot record the attempt`, () =>
      Effect.gen(function* () {
        const fake = fakeApplication();
        // A row out of flight, as in drift repair, takes no create intent.
        const settledRow = { ...creating(kind.type, kind.props), status: "created" };
        const error = yield* Effect.flip(
          Effect.flatMap(kind.provider, (provider) =>
            provider.reconcile(hookArgs(kind.props)),
          ).pipe(provide(fake, { Res: settledRow })),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareRepairNeedsDeploy",
          applicationId: APP,
          step: "create",
        });
        expect(writes(fake)).toEqual([]);
      }),
    );

    it.effect(`${kind.type}: leaves a created row marked when state cannot record its id`, () =>
      Effect.gen(function* () {
        const rows: Record<string, any> = { Res: creating(kind.type, kind.props) };
        // The row leaves flight once the create is sent, so the id cannot be recorded.
        const fake = fakeApplication({
          afterCreate: () => {
            rows.Res = { ...rows.Res, status: "created" };
          },
        });
        const error = yield* Effect.flip(
          Effect.flatMap(kind.provider, (provider) =>
            provider.reconcile(hookArgs(kind.props)),
          ).pipe(provide(fake, rows)),
        );
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareRepairNeedsDeploy",
          applicationId: APP,
          step: "proof",
        });
        expect(rows.Res.createIntent).toMatchObject({ target: stamp, applicationId: APP });
        expect(rows.Res.createIntent).not.toHaveProperty("id");
        expect(kind.markers(fake)).toEqual([rows.Res.createIntent.token]);
        expect(writes(fake)).toEqual([kind.create]);
      }),
    );
  }
});

const ROTATED_STAGE: BasicAuthProps = { ...STAGE, password: Redacted.make(ROTATED) };

const guardRows = (fake: Fake) => fake.security.filter((row) => GUARD.test(row.username));

describe("BasicAuth in Traefik", () => {
  it.effect("rotates the only user behind a guard, which a failure after the removal keeps", () =>
    Effect.gen(function* () {
      const faults: Faults = { updateFailsAfterRemove: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const failed = yield* Effect.flip(
          provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)),
        );
        // Dokploy rolled the row back and kept the removal: only the guard
        // keeps the routers asking for credentials, and state records it.
        const during = { users: fake.users(), routed: fake.routed() };
        const recorded = (yield* stateRow).attr;
        // The old password declared again plans an update: the guard is left.
        const diff = yield* provider.diff!(diffArgs(STAGE, recorded));
        faults.updateFailsAfterRemove = false;
        const written = yield* provider.reconcile(hookArgs(STAGE, recorded));
        const after = yield* provider.diff!(diffArgs(STAGE, written));
        return { failed, during, recorded, diff, written, after };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.failed).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      // Dokploy refused the change, so its recorded recovery name is settled.
      expect(result.recorded).toEqual({
        ...STAGE_OUTPUT,
        guard: {
          username: expect.stringMatching(GUARD),
          before: ["s0"],
          securityId: expect.any(String),
        },
        renaming: expect.stringMatching(/^alchemy-attempt-update-[0-9a-f]{32}$/),
        renameSettled: true,
        acknowledgement: expect.stringMatching(ACK),
        // Dokploy's 400 may come after it wrote the line, so the revert writes again.
        rewrite: true,
      });
      expect(JSON.stringify(result.recorded)).not.toContain(CANARY);
      expect(result.during.routed).toBe(true);
      expect(result.during.users).toEqual([expect.stringMatching(GUARD)]);
      expect(result.diff).toEqual({ action: "update" });
      expect(result.written).toEqual(STAGE_OUTPUT);
      expect(result.after).toBeUndefined();
      // The second run found the guard and made no other.
      expect(fake.calls["security.create"]).toBe(1);
      expect(guardRows(fake)).toEqual([]);
      expect(fake.users()).toEqual(["stage"]);
      expect(fake.routed()).toBe(true);
      expect(fake.security[0]!.password).toBe(CANARY);
    }),
  );

  it.effect("needs no guard while another user keeps the middleware", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"), entry("s9", "other"));
      const written = yield* Effect.flatMap(basicAuthProvider, (provider) =>
        provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)),
      ).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(written).toEqual(STAGE_OUTPUT);
      expect(writes(fake)).toEqual(["security.update"]);
    }),
  );

  it.effect("sends no change that keeps the username when state cannot record it first", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"), entry("s9", "other"));
      // No row in flight, as in drift repair: the recovery name cannot be recorded.
      const error = yield* Effect.flatMap(basicAuthProvider, (provider) =>
        Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT))),
      ).pipe(provide(fake));
      expect(error).toMatchObject({ _tag: "Dokploy.MiddlewareRepairNeedsDeploy", step: "update" });
      expect(error.message).toContain("no change was sent");
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("sends a guard once, and keeps one not answered open until its entry shows", () =>
    Effect.gen(function* () {
      const faults: Faults = { loseCreate: "before-insert" };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const first = yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
        faults.loseCreate = undefined;
        const recorded = (yield* stateRow).attr;
        // A retry, a revert, the plan and a destroy all wait for it.
        const waiting = yield* Effect.all([
          Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
          Effect.flip(provider.diff!(diffArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
        ]);
        // The create lands late: the guard is claimed, and goes after the rotation.
        fake.security.push(entry("late-guard", recorded.guard.username, "unknown"));
        const written = yield* provider.reconcile(hookArgs(ROTATED_STAGE, recorded));
        return { first, recorded, waiting, written };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      const open = {
        _tag: "Dokploy.BasicAuthGuardOpen",
        applicationId: APP,
        username: result.recorded.guard.username,
      };
      expect(result.first).toMatchObject(open);
      expect(result.recorded).toEqual({
        ...STAGE_OUTPUT,
        guard: { username: expect.stringMatching(GUARD), before: ["s0"] },
      });
      expect(result.waiting).toEqual(Array(4).fill(expect.objectContaining(open)));
      expect(result.written).toEqual(STAGE_OUTPUT);
      expect(fake.calls["security.create"]).toBe(1);
      expect(writes(fake)).toEqual(["security.create", "security.update", "security.delete"]);
      expect(guardRows(fake)).toEqual([]);
      expect(fake.users()).toEqual(["stage"]);
      expect(fake.security[0]!.password).toBe(ROTATED);
    }),
  );

  it.effect("records a guard Dokploy refused, and sends a new one on the next run", () =>
    Effect.gen(function* () {
      const faults: Faults = { refuseCreate: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const refused = yield* Effect.flip(
          provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)),
        );
        faults.refuseCreate = false;
        const recorded = (yield* stateRow).attr;
        const written = yield* provider.reconcile(hookArgs(ROTATED_STAGE, recorded));
        return { refused, recorded, written };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.refused).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      expect(result.recorded.guard).toEqual({
        username: expect.stringMatching(GUARD),
        before: ["s0"],
        refused: true,
      });
      expect(result.written).toEqual(STAGE_OUTPUT);
      const sent = (fake.bodies["security.create"] as Array<any>).map((body) => body.username);
      expect(sent).toEqual([result.recorded.guard.username, expect.stringMatching(GUARD)]);
      expect(sent[1]).not.toBe(sent[0]);
      expect(fake.users()).toEqual(["stage"]);
    }),
  );

  it.effect("never takes an entry named as a refused guard for it", () =>
    Effect.gen(function* () {
      const faults: Faults = { refuseCreate: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
        faults.refuseCreate = false;
        const recorded = (yield* stateRow).attr;
        // A later entry takes the refused guard's name.
        fake.security.push(entry("theirs", recorded.guard.username, "their-password"));
        const errors = yield* Effect.all([
          Effect.flip(provider.diff!(diffArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
        ]);
        return { recorded, errors, after: (yield* stateRow).attr };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.errors).toEqual(
        Array(3).fill(
          expect.objectContaining({
            _tag: "Dokploy.BasicAuthGuardConflict",
            username: result.recorded.guard.username,
            ids: ["theirs"],
          }),
        ),
      );
      expect(result.after.guard).toEqual(result.recorded.guard);
      expect(fake.security).toContainEqual(
        entry("theirs", result.recorded.guard.username, "their-password"),
      );
      expect(fake.calls["security.create"]).toBe(1);
      expect(fake.calls["security.update"]).toBeUndefined();
      expect(fake.calls["security.delete"]).toBeUndefined();
    }),
  );

  it.effect("refuses a guard renamed in the dashboard by its id, before any write", () =>
    Effect.gen(function* () {
      const faults: Faults = { updateFailsAfterRemove: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
        faults.updateFailsAfterRemove = false;
        const recorded = (yield* stateRow).attr;
        const guard = fake.security.find((row) => row.securityId === recorded.guard.securityId)!;
        guard.username = "renamed-guard";
        const errors = yield* Effect.all([
          Effect.flip(provider.diff!(diffArgs(STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
        ]);
        return { recorded, errors };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      const { guard } = result.recorded;
      expect(result.errors).toEqual(
        Array(4).fill(
          expect.objectContaining({
            _tag: "Dokploy.BasicAuthGuardRenamed",
            applicationId: APP,
            securityId: guard.securityId,
            username: guard.username,
          }),
        ),
      );
      // Only the failed rotation wrote; the renamed guard and its line stay.
      expect(fake.calls["security.update"]).toBe(1);
      expect(fake.calls["security.delete"]).toBeUndefined();
      expect(fake.users()).toContain("renamed-guard");
    }),
  );

  it.effect("keeps a rename's name until confirmed, and fails on a line its rollback left", () =>
    Effect.gen(function* () {
      const faults: Faults = { updateFailsAfterWrite: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const RENAMED = { ...STAGE, username: "renamed" };
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const failed = yield* Effect.flip(provider.reconcile(hookArgs(RENAMED, STAGE_OUTPUT)));
        faults.updateFailsAfterWrite = false;
        const recorded = (yield* stateRow).attr;
        const diff = yield* provider.diff!(diffArgs(STAGE, recorded));
        // A revert, a rotation and the rename again: none can tell the
        // line apart, so none writes.
        const stray = yield* Effect.all([
          Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, recorded))),
          Effect.flip(provider.reconcile(hookArgs(RENAMED, recorded))),
        ]);
        const sentBefore = [fake.calls["security.create"], fake.calls["security.update"]];
        // The dashboard fix removes every line with the name.
        fake.traefik.extra.length = 0;
        const written = yield* provider.reconcile(hookArgs(STAGE, recorded));
        return { failed, recorded, diff, stray, sentBefore, written };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.failed).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      expect(result.recorded).toEqual({
        ...STAGE_OUTPUT,
        guard: expect.objectContaining({ securityId: expect.any(String) }),
        renaming: "renamed",
        // Dokploy refused it, so its request ended.
        renameSettled: true,
        acknowledgement: expect.stringMatching(ACK),
      });
      expect(result.diff).toEqual({ action: "update" });
      expect(result.stray).toEqual(
        Array(3).fill(
          expect.objectContaining({
            _tag: "Dokploy.BasicAuthStrayUser",
            applicationId: APP,
            securityId: "s0",
            username: "renamed",
          }),
        ),
      );
      for (const error of result.stray) {
        expect(error.message).not.toContain(CANARY);
        expect(error.message).not.toContain("$2b$");
      }
      expect(result.sentBefore).toEqual([1, 1]);
      expect(fake.calls["security.delete"]).toBe(1);
      expect(result.written).toEqual(STAGE_OUTPUT);
      expect(fake.users()).toEqual(["stage"]);
      expect(guardRows(fake)).toEqual([]);
    }),
  );

  it.effect("a destroy fails on a line a rename's rollback left, and ends once it is gone", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ updateFailsAfterWrite: true });
      fake.security.push(entry("s0", "stage"));
      const errors = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(
          provider.reconcile(hookArgs({ ...STAGE, username: "renamed" }, STAGE_OUTPUT)),
        );
        const recorded = (yield* stateRow).attr;
        const first = yield* Effect.flip(provider.delete(deleteArgs(STAGE, recorded)));
        const retry = yield* Effect.flip(provider.delete(deleteArgs(STAGE, recorded)));
        fake.traefik.extra.length = 0;
        yield* provider.delete(deleteArgs(STAGE, recorded));
        return [first, retry];
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(errors).toEqual(
        Array(2).fill(
          expect.objectContaining({
            _tag: "Dokploy.BasicAuthRevocationUnconfirmed",
            applicationId: APP,
            username: "renamed",
          }),
        ),
      );
      expect(fake.security).toEqual([]);
      expect(fake.users()).toEqual([]);
    }),
  );

  it.effect(
    "a rename not answered blocks the plan, a revert, a retry and a destroy until it lands",
    () =>
      Effect.gen(function* () {
        const faults: Faults = { delayUpdate: true };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"), entry("s9", "other"));
        const RENAMED = { ...STAGE, username: "renamed" };
        const result = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          const failed = yield* Effect.flip(provider.reconcile(hookArgs(RENAMED, STAGE_OUTPUT)));
          faults.delayUpdate = undefined;
          const recorded = (yield* stateRow).attr;
          // Each could race it: no Traefik read proves it will not land.
          const open = yield* Effect.all([
            Effect.flip(provider.diff!(diffArgs(STAGE, recorded))),
            Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
            Effect.flip(provider.reconcile(hookArgs(RENAMED, recorded))),
            Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
          ]);
          const sentBefore = writes(fake).map((procedure) => [procedure, fake.calls[procedure]]);
          // Dokploy saves it late, and another write put the old name's line back.
          fake.landUpdates();
          fake.traefik.extra.push("stage");
          const stray = yield* Effect.flip(provider.reconcile(hookArgs(STAGE, recorded)));
          fake.traefik.extra.length = 0;
          const reverted = yield* provider.reconcile(hookArgs(STAGE, recorded));
          return { failed, recorded, open, sentBefore, stray, reverted };
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        expect(result.failed).toMatchObject({ _tag: "Dokploy.RequestFailed" });
        expect(result.recorded).toEqual({
          ...STAGE_OUTPUT,
          renaming: "renamed",
          acknowledgement: expect.stringMatching(ACK),
        });
        expect(result.open).toEqual(
          Array(4).fill(
            expect.objectContaining({
              _tag: "Dokploy.BasicAuthRenameOpen",
              applicationId: APP,
              securityId: "s0",
              username: "renamed",
            }),
          ),
        );
        expect(result.sentBefore).toEqual([["security.update", 1]]);
        expect(result.stray).toMatchObject({
          _tag: "Dokploy.BasicAuthStrayUser",
          securityId: "s0",
          username: "stage",
        });
        expect(result.reverted).toEqual(STAGE_OUTPUT);
        expect(fake.calls["security.update"]).toBe(2);
        expect(fake.calls["security.delete"]).toBeUndefined();
        expect(fake.users().sort()).toEqual(["other", "stage"]);
      }),
  );

  it.effect("ends a rename that never lands once the entry has its name in the dashboard", () =>
    Effect.gen(function* () {
      const faults: Faults = { delayUpdate: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"), entry("s9", "other"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(
          provider.reconcile(hookArgs({ ...STAGE, username: "renamed" }, STAGE_OUTPUT)),
        );
        faults.delayUpdate = undefined;
        const recorded = (yield* stateRow).attr;
        // Dokploy's logs show the request died: the operator renames the
        // entry as BasicAuthRenameOpen says, with a password used nowhere else.
        Object.assign(fake.security[0]!, { username: "renamed", password: "operator-only-3e1a" });
        const reverted = yield* provider.reconcile(hookArgs(STAGE, recorded));
        return { reverted };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.reverted).toEqual(STAGE_OUTPUT);
      expect(fake.security).toMatchObject([{ username: "stage", password: CANARY }, {}]);
      expect(fake.users().sort()).toEqual(["other", "stage"]);
    }),
  );

  it.effect("keeps the rename of a marked entry open until it lands", () =>
    Effect.gen(function* () {
      const faults: Faults = { delayUpdate: true };
      const fake = fakeApplication(faults);
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const failed = yield* Effect.flip(provider.reconcile(hookArgs(STAGE)));
        faults.delayUpdate = undefined;
        const recorded = (yield* stateRow).attr;
        const open = yield* Effect.flip(provider.reconcile(hookArgs(STAGE, recorded)));
        fake.landUpdates();
        const written = yield* provider.reconcile(hookArgs(STAGE, recorded));
        return { failed, recorded, open, written };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.failed).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      expect(result.recorded).toMatchObject({
        username: expect.stringMatching(BASIC_MARKER),
        renaming: "stage",
      });
      expect(result.recorded.renameSettled).toBeUndefined();
      expect(result.open).toMatchObject({ _tag: "Dokploy.BasicAuthRenameOpen", username: "stage" });
      expect(result.written).toMatchObject({ username: "stage" });
      // The late rename set the declared credentials: nothing more to send.
      expect(fake.calls["security.update"]).toBe(1);
      expect(fake.users()).toEqual(["stage"]);
      expect(guardRows(fake)).toEqual([]);
    }),
  );

  it.effect("takes only Dokploy's 401 or 403 as the end of a guard create or a rename", () =>
    Effect.gen(function* () {
      const PROXY: Reply = { status: 401, body: "<html>Unauthorized</html>" };
      for (const [reply, denied] of [
        [PROXY, false],
        [denial("security.create", 401), true],
      ] as const) {
        const faults: Faults = { createReply: reply };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"));
        const recorded = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
          return (yield* stateRow).attr;
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        // A guard behind a proxy's page may still land, so it stays open.
        expect(recorded.guard.refused).toBe(denied ? true : undefined);
        expect(fake.calls["security.update"]).toBeUndefined();
      }
      for (const [reply, denied] of [
        [{ ...PROXY, status: 403 }, false],
        [denial("security.update", 403), true],
      ] as const) {
        const faults: Faults = { updateReply: reply };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"), entry("s9", "other"));
        const result = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          yield* Effect.flip(
            provider.reconcile(hookArgs({ ...STAGE, username: "renamed" }, STAGE_OUTPUT)),
          );
          faults.updateReply = undefined;
          const recorded = (yield* stateRow).attr;
          return {
            recorded,
            next: yield* provider
              .reconcile(hookArgs(STAGE, recorded))
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          };
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        expect(result.recorded.renaming).toBe("renamed");
        expect(result.recorded.renameSettled).toBe(denied ? true : undefined);
        // Denied, the rename ended; behind a proxy's page it may still land.
        expect(result.next).toEqual(
          denied
            ? STAGE_OUTPUT
            : expect.objectContaining({ _tag: "Dokploy.BasicAuthRenameOpen", username: "renamed" }),
        );
      }
      for (const [reply, denied] of [
        [{ ...PROXY, status: 403 }, false],
        [denial("security.update", 403), true],
      ] as const) {
        const faults: Faults = { updateReply: reply };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"), entry("s9", "other"));
        const result = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
          faults.updateReply = undefined;
          const recorded = (yield* stateRow).attr;
          return {
            recorded,
            next: yield* provider
              .reconcile(hookArgs(STAGE, recorded))
              .pipe(Effect.catch((error) => Effect.succeed(error))),
          };
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        // A change that keeps the username is recorded under a recovery name.
        expect(result.recorded.renaming).toMatch(/^alchemy-attempt-update-[0-9a-f]{32}$/);
        expect(result.recorded.renameSettled).toBe(denied ? true : undefined);
        expect(result.next).toEqual(
          denied
            ? STAGE_OUTPUT
            : expect.objectContaining({ _tag: "Dokploy.BasicAuthUpdateOpen", username: "stage" }),
        );
        // A denied change ends with no write beyond it.
        expect(fake.calls["security.update"]).toBe(1);
        expect(JSON.stringify(result)).not.toContain(CANARY);
        expect(JSON.stringify(result)).not.toContain(ROTATED);
      }
    }),
  );

  it.effect(
    "writes a reverted password again after a refused change may have written its line",
    () =>
      Effect.gen(function* () {
        const faults: Faults = { updateFailsAfterWrite: true };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"));
        const result = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          // Dokploy writes the rotated line, then fails to save the row and
          // answers 400: the row keeps the old password, Traefik the new one.
          const failed = yield* Effect.flip(
            provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)),
          );
          faults.updateFailsAfterWrite = undefined;
          const recorded = (yield* stateRow).attr;
          const diff = yield* provider.diff!(diffArgs(STAGE, recorded));
          // A repair Dokploy denies keeps the evidence, and so does a refresh.
          faults.updateReply = denial("security.update", 403);
          const denied = yield* Effect.flip(provider.reconcile(hookArgs(STAGE, recorded)));
          faults.updateReply = undefined;
          const kept = (yield* stateRow).attr;
          const refreshed = yield* provider.read!(hookArgs(STAGE, kept));
          const written = yield* provider.reconcile(hookArgs(STAGE, refreshed));
          return { failed, recorded, diff, denied, kept, refreshed, written };
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        expect(result.failed).toMatchObject({
          _tag: "Dokploy.RequestFailed",
          reason: "BadRequest",
        });
        expect(result.recorded).toMatchObject({ renameSettled: true, rewrite: true });
        expect(result.diff).toEqual({ action: "update" });
        expect(result.denied).toMatchObject({ _tag: "Dokploy.RequestFailed", reason: "Forbidden" });
        expect(result.kept.rewrite).toBe(true);
        expect(result.refreshed?.rewrite).toBe(true);
        expect(result.written).toEqual(STAGE_OUTPUT);
        // The failed change, the denied repair and the rewrite of the declared password.
        expect(fake.calls["security.update"]).toBe(3);
        expect((fake.bodies["security.update"] as Array<any>).at(-1)).toMatchObject({
          securityId: "s0",
          username: "stage",
          password: CANARY,
        });
        expect(fake.security).toMatchObject([{ username: "stage", password: CANARY }]);
        // The rotated line is gone: the one line left is the entry's own.
        expect(fake.traefik).toEqual({ extra: [], missing: [], stripped: false });
        expect(fake.users()).toEqual(["stage"]);
        expect(guardRows(fake)).toEqual([]);
        expect(JSON.stringify(result)).not.toContain(CANARY);
        expect(JSON.stringify(result)).not.toContain(ROTATED);
      }),
  );

  it.effect("keeps a change not answered open once its entry is gone, until acknowledged", () =>
    Effect.gen(function* () {
      for (const renamed of [false, true]) {
        const faults: Faults = { delayAfterRead: true };
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"));
        const changed = renamed ? { ...STAGE, username: "renamed" } : ROTATED_STAGE;
        const result = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          yield* Effect.flip(provider.reconcile(hookArgs(changed, STAGE_OUTPUT)));
          faults.delayAfterRead = undefined;
          const recorded = (yield* stateRow).attr;
          // The entry is deleted in the dashboard, and the request may still
          // remove every line named stage.
          fake.security.splice(0, 1);
          const open = yield* Effect.all([
            Effect.flip(provider.read!(hookArgs(STAGE, recorded))),
            Effect.flip(provider.diff!(diffArgs(STAGE, recorded))),
            Effect.flip(provider.diff!(diffArgs({ ...STAGE, applicationId: OTHER_APP }, recorded))),
            Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
            Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
          ]);
          const sentBefore = writes(fake).map((procedure) => [procedure, fake.calls[procedure]]);
          fake.landUpdates();
          // Dokploy's logs rule the request out: the operator adds the
          // acknowledgement user, which the provider never changes.
          const ack = (open[0] as BasicAuthChangeOpen).acknowledgementUsername!;
          fake.security.push(entry("ack-s", ack, "operator-only-8e3b"));
          const read = yield* provider.read!(hookArgs(STAGE, recorded));
          const diff = yield* provider.diff!(diffArgs(STAGE, recorded));
          yield* provider.delete(deleteArgs(STAGE, recorded));
          // An application that is gone took its entries and lines along.
          yield* provider.delete(deleteArgs(STAGE, { ...recorded, applicationId: OTHER_APP }));
          return { recorded, open, sentBefore, ack, read, diff };
        }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
        expect(result.recorded.renameSettled).toBeUndefined();
        expect(result.recorded.acknowledgement).toBe(result.ack);
        expect(result.ack).toMatch(/^alchemy-ack-[0-9a-f]{32}$/);
        expect(result.open).toEqual(
          Array(5).fill(
            expect.objectContaining({
              _tag: "Dokploy.BasicAuthChangeOpen",
              applicationId: APP,
              securityId: "s0",
              username: "stage",
              change: renamed ? "rename" : "update",
              acknowledgementUsername: result.ack,
            }),
          ),
        );
        // Only the change went out, and the guard stayed through all of it.
        expect(result.sentBefore).toEqual([
          ["security.create", 1],
          ["security.update", 1],
        ]);
        expect(result.read).toBeUndefined();
        expect(result.diff).toEqual({ action: "replace" });
        expect(fake.security).toEqual([entry("ack-s", result.ack, "operator-only-8e3b")]);
        expect(fake.users()).toEqual([result.ack]);
        const shown = result.open.map((error) => JSON.stringify(error) + error.message).join("");
        expect(shown).not.toContain(CANARY);
        expect(shown).not.toContain(ROTATED);
      }
    }),
  );

  it.effect("a move records a rename the entry shows committed as ended before it replaces", () =>
    Effect.gen(function* () {
      const faults: Faults = { delayUpdate: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const MOVED = { ...STAGE, username: "renamed", applicationId: OTHER_APP };
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(
          provider.reconcile(hookArgs({ ...STAGE, username: "renamed" }, STAGE_OUTPUT)),
        );
        faults.delayUpdate = undefined;
        fake.landUpdates();
        const committed = (yield* stateRow).attr;
        const first = yield* provider.diff!(diffArgs(MOVED, committed));
        const changed = yield* Effect.flip(provider.reconcile(hookArgs(MOVED, committed)));
        const settled = (yield* stateRow).attr;
        const next = yield* provider.diff!(diffArgs(MOVED, settled));
        return { committed, first, changed, settled, next };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.committed.renameSettled).toBeUndefined();
      expect(result.first).toEqual({ action: "update" });
      expect(result.changed).toMatchObject({ _tag: "Dokploy.BasicAuthApplicationChanged" });
      expect(result.settled).toMatchObject({ renaming: "renamed", renameSettled: true });
      expect(result.next).toEqual({ action: "replace" });
      expect(fake.calls["security.update"]).toBe(1);
    }),
  );

  it.effect("a destroy that saw a change committed retries once the entry is gone", () =>
    Effect.gen(function* () {
      const faults: Faults = { delayUpdate: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const errors = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(
          provider.reconcile(hookArgs({ ...STAGE, username: "renamed" }, STAGE_OUTPUT)),
        );
        faults.delayUpdate = undefined;
        fake.landUpdates();
        // The delete removes the row and fails before it rewrites the middleware.
        faults.deleteFailsAfterRow = true;
        const first = yield* Effect.flip(
          provider.delete(deleteArgs(STAGE, (yield* stateRow).attr)),
        );
        faults.deleteFailsAfterRow = undefined;
        const retry = yield* Effect.flip(
          provider.delete(deleteArgs(STAGE, (yield* stateRow).attr)),
        );
        fake.traefik.extra.length = 0;
        yield* provider.delete(deleteArgs(STAGE, (yield* stateRow).attr));
        return [first, retry];
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(errors).toMatchObject([
        { _tag: "Dokploy.RequestFailed" },
        { _tag: "Dokploy.BasicAuthRevocationUnconfirmed", username: "renamed" },
      ]);
      expect(fake.security).toEqual([]);
      expect(fake.users()).toEqual([]);
    }),
  );

  it.effect("writes back a user the middleware lost although the row holds it", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"));
      fake.traefik.missing.push("stage");
      fake.traefik.stripped = true;
      const written = yield* Effect.flatMap(basicAuthProvider, (provider) =>
        provider.reconcile(hookArgs(STAGE, STAGE_OUTPUT)),
      ).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(written).toEqual(STAGE_OUTPUT);
      expect(fake.users()).toEqual(["stage"]);
      expect(fake.routed()).toBe(true);
      expect(guardRows(fake)).toEqual([]);
    }),
  );

  it.effect("never takes a missing row for a removed user, also on a retry", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ deleteFailsAfterRow: true });
      fake.security.push(entry("s0", "stage"));
      const errors = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const first = yield* Effect.flip(provider.delete(deleteArgs(STAGE, STAGE_OUTPUT)));
        const retry = yield* Effect.flip(provider.delete(deleteArgs(STAGE, STAGE_OUTPUT)));
        // Once the line is gone, as after the dashboard fix, the destroy ends.
        fake.traefik.extra.length = 0;
        yield* provider.delete(deleteArgs(STAGE, STAGE_OUTPUT));
        return [first, retry];
      }).pipe(provide(fake));
      expect(errors).toMatchObject([
        { _tag: "Dokploy.RequestFailed" },
        { _tag: "Dokploy.BasicAuthRevocationUnconfirmed", applicationId: APP, username: "stage" },
      ]);
      expect(fake.calls["security.delete"]).toBe(1);
    }),
  );

  it.effect("counts an entry of a deleted application as removed", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      yield* Effect.flatMap(basicAuthProvider, (provider) =>
        provider.delete(deleteArgs(STAGE, { ...STAGE_OUTPUT, applicationId: OTHER_APP })),
      ).pipe(provide(fake));
      expect(fake.calls["settings.readMiddlewareTraefikConfig"]).toBeUndefined();
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("refuses before any write where Traefik cannot be read or is remote", () =>
    Effect.gen(function* () {
      const cases: Array<[Faults, object]> = [
        [{ remote: true }, { _tag: "Dokploy.MiddlewareRemoteUnsupported", serverId: "server-1" }],
        [
          { cloud: true },
          { _tag: "Dokploy.BasicAuthUnverifiable", reason: "unreadable", written: false },
        ],
        [
          { middlewaresRefused: true },
          { _tag: "Dokploy.BasicAuthUnverifiable", reason: "refused", written: false },
        ],
      ];
      for (const [faults, expected] of cases) {
        const fake = fakeApplication(faults);
        fake.security.push(entry("s0", "stage"));
        const errors = yield* Effect.gen(function* () {
          const provider = yield* basicAuthProvider;
          return [
            yield* Effect.flip(provider.reconcile(hookArgs({ ...STAGE, username: "new" }))),
            yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT))),
            yield* Effect.flip(provider.reconcile(hookArgs(STAGE, STAGE_OUTPUT))),
            yield* Effect.flip(provider.delete(deleteArgs(STAGE, STAGE_OUTPUT))),
          ];
        }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
        for (const error of errors) expect(error).toMatchObject(expected);
        expect(writes(fake)).toEqual([]);
      }
    }),
  );

  it.effect("never removes a guard whose name another entry has, copied or substituted", () =>
    Effect.gen(function* () {
      const faults: Faults = { updateFailsAfterRemove: true };
      const fake = fakeApplication(faults);
      fake.security.push(entry("s0", "stage"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* Effect.flip(provider.reconcile(hookArgs(ROTATED_STAGE, STAGE_OUTPUT)));
        faults.updateFailsAfterRemove = false;
        const recorded = (yield* stateRow).attr;
        const attempt = () =>
          Effect.all([
            Effect.flip(provider.reconcile(hookArgs(STAGE, recorded))),
            Effect.flip(provider.delete(deleteArgs(STAGE, recorded))),
          ]);
        // Someone copies the guard's name, shown in the dashboard, into an entry.
        fake.security.push(entry("theirs", recorded.guard.username, "their-password"));
        const copied = yield* attempt();
        // The guard goes in the dashboard, and theirs keeps its name.
        fake.security.splice(
          fake.security.findIndex((row) => row.securityId === recorded.guard.securityId),
          1,
        );
        const substituted = yield* attempt();
        return { recorded, copied, substituted };
      }).pipe(provide(fake, { Res: updating("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      const { guard } = result.recorded;
      for (const error of [...result.copied, ...result.substituted]) {
        expect(error).toMatchObject({
          _tag: "Dokploy.BasicAuthGuardConflict",
          applicationId: APP,
          username: guard.username,
          guardId: guard.securityId,
        });
        expect(error.message).not.toContain("their-password");
      }
      expect(result.copied[0]).toMatchObject({ ids: [guard.securityId, "theirs"] });
      expect(result.substituted[0]).toMatchObject({ ids: ["theirs"] });
      // Theirs, and its user line, are untouched; only the failed rotation wrote.
      expect(fake.security).toContainEqual(entry("theirs", guard.username, "their-password"));
      expect(fake.users()).toContain(guard.username);
      expect(fake.calls["security.update"]).toBe(1);
      expect(fake.calls["security.delete"]).toBeUndefined();
    }),
  );

  it.effect("an old generation's cleanup counts one line only as its proven successor's", () =>
    Effect.gen(function* () {
      const OLD = { ...STAGE_OUTPUT, securityId: "s-old" };
      const cleanup = (input: {
        successor: object;
        security: Array<SecurityRow>;
        extra: Array<string>;
        old?: BasicAuthAttributes;
      }) => {
        const fake = fakeApplication();
        fake.security.push(...input.security);
        fake.traefik.extra.push(...input.extra);
        const row = {
          ...creating("Dokploy.BasicAuth", STAGE),
          status: "created",
          instanceId: "instance-new",
          ...input.successor,
          old: deleting("Dokploy.BasicAuth", STAGE, input.old ?? OLD),
        };
        return Effect.flatMap(basicAuthProvider, (provider) =>
          provider.delete(deleteArgs(STAGE, input.old ?? OLD)),
        ).pipe(provide(fake, { Res: row }));
      };
      const proven = { attr: { ...STAGE_OUTPUT, securityId: "s1" } };
      yield* cleanup({ successor: proven, security: [entry("s1", "stage")], extra: [] });
      const left = (username: string) =>
        expect.objectContaining({ _tag: "Dokploy.BasicAuthRevocationUnconfirmed", username });
      const failed = yield* Effect.all(
        [
          // A second line beside the successor's own.
          cleanup({ successor: proven, security: [entry("s1", "stage")], extra: ["stage"] }),
          // No live successor, or one with another username.
          cleanup({ successor: proven, security: [], extra: ["stage"] }),
          cleanup({ successor: proven, security: [entry("s1", "other")], extra: ["stage"] }),
          // A refused attempt on the application proves no entry.
          cleanup({
            successor: {
              createIntent: {
                target: stamp,
                applicationId: APP,
                before: [],
                token: "t",
                refused: true,
              },
            },
            security: [entry("s1", "stage")],
            extra: ["stage"],
          }),
          // A rename's name is never the successor's.
          cleanup({
            successor: proven,
            security: [entry("s1", "stage")],
            extra: ["renamed"],
            old: { ...OLD, renaming: "renamed", renameSettled: true },
          }),
        ].map(Effect.flip),
      );
      expect(failed).toEqual([
        left("stage"),
        left("stage"),
        left("stage"),
        left("stage"),
        left("renamed"),
      ]);
    }),
  );

  it.effect("keeps the name Traefik has across a failed delete of an entry renamed outside", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ deleteFailsAfterRow: true });
      fake.security.push(entry("s0", "renamed"));
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const first = yield* Effect.flip(provider.delete(deleteArgs(STAGE, STAGE_OUTPUT)));
        const recorded = (yield* stateRow).attr;
        const retry = yield* Effect.flip(provider.delete(deleteArgs(STAGE, recorded)));
        // An entry with the name whose own line is gone: one row, one line,
        // which proves nothing.
        fake.security.push(entry("theirs", "renamed"));
        fake.traefik.missing.push("renamed");
        const matching = yield* Effect.flip(provider.delete(deleteArgs(STAGE, recorded)));
        return { first, recorded, retry, matching };
      }).pipe(provide(fake, { Res: deleting("Dokploy.BasicAuth", STAGE, STAGE_OUTPUT) }));
      expect(result.first).toMatchObject({ _tag: "Dokploy.RequestFailed" });
      expect(result.recorded).toEqual({ ...STAGE_OUTPUT, username: "renamed" });
      for (const error of [result.retry, result.matching]) {
        expect(error).toMatchObject({
          _tag: "Dokploy.BasicAuthRevocationUnconfirmed",
          applicationId: APP,
          username: "renamed",
        });
      }
      expect(fake.calls["security.delete"]).toBe(1);
    }),
  );

  it.effect("deletes nothing renamed outside when state cannot record the name", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "renamed"));
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.delete(deleteArgs(STAGE, STAGE_OUTPUT)),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.BasicAuthUsernameUnrecorded",
        securityId: "s0",
        recorded: "stage",
        live: "renamed",
      });
      expect(writes(fake)).toEqual([]);
    }),
  );

  it.effect("plans a write-back when Traefik lost the user, not for a redirect-only router", () =>
    Effect.gen(function* () {
      const plan = (faults: Faults, lost: boolean) =>
        Effect.gen(function* () {
          const fake = fakeApplication(faults);
          fake.security.push(entry("s0", "stage"));
          if (lost) {
            fake.traefik.missing.push("stage");
            fake.traefik.stripped = true;
          }
          return yield* Effect.flatMap(basicAuthProvider, (provider) =>
            provider.diff!(diffArgs(STAGE, STAGE_OUTPUT)),
          ).pipe(provide(fake));
        });
      expect(yield* plan({}, true)).toEqual({ action: "update" });
      expect(yield* plan({}, false)).toBeUndefined();
      expect(yield* plan({ extraRouter: HTTP_REDIRECT }, false)).toBeUndefined();
      expect(yield* plan({ extraRouter: HTTP_REDIRECT }, true)).toEqual({ action: "update" });
      // A redirect does nothing on HTTPS: a router serving it without
      // `auth-app` is open, whatever its only middleware is.
      for (const extraRouter of [
        { ...HTTP_REDIRECT, entryPoints: ["websecure"] },
        { ...HTTP_REDIRECT, entryPoints: ["web", "websecure"] },
        { ...HTTP_REDIRECT, tls: { certResolver: "letsencrypt" } },
        { ...HTTP_REDIRECT, entryPoints: undefined },
      ]) {
        expect(yield* plan({ extraRouter }, false)).toEqual({ action: "update" });
      }
      const unreadable = yield* Effect.flip(plan({ cloud: true }, false));
      expect(unreadable).toMatchObject({
        _tag: "Dokploy.BasicAuthUnverifiable",
        reason: "unreadable",
        written: false,
      });
    }),
  );

  it.effect("refuses a password over 72 bytes in UTF-8, counted in bytes", () =>
    Effect.gen(function* () {
      const check = (text: string) =>
        Effect.exit(desiredCredentials({ username: "stage", password: Redacted.make(text) }));
      const accepted = ["a".repeat(72), "é".repeat(36), "😀".repeat(18)];
      const refused = ["a".repeat(73), `${"é".repeat(36)}a`, `${"😀".repeat(18)}a`, "é".repeat(37)];
      for (const text of accepted) expect(Exit.isSuccess(yield* check(text))).toBe(true);
      for (const text of refused) {
        const error = yield* Effect.flip(
          desiredCredentials({ username: "stage", password: Redacted.make(text) }),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.InvalidBasicAuthProps", field: "password" });
        expect(error.message).toContain("72 bytes");
        expect(error.message).not.toContain(text);
      }
    }),
  );
});

describe("Redirect on a remote server", () => {
  it.effect("refuses before any write", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ remote: true });
      fake.redirects.push(redirectRow("r0", { replacement: "https://drifted/$1" }));
      const output: RedirectAttributes = { ...redirectRow("r0"), target: stamp };
      const errors = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        return [
          yield* Effect.flip(provider.reconcile(hookArgs({ ...WWW, regex: "^https?://a/(.*)" }))),
          yield* Effect.flip(provider.reconcile(hookArgs(WWW, output))),
        ];
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      for (const error of errors) {
        expect(error).toMatchObject({
          _tag: "Dokploy.MiddlewareRemoteUnsupported",
          object: "redirect",
          applicationId: APP,
          serverId: "server-1",
        });
      }
      expect(writes(fake)).toEqual([]);
    }),
  );
});

describe("writes on one application's routes", () => {
  it.effect("domain and middleware writes on one application take turns", () =>
    Effect.gen(function* () {
      const order: Array<string> = [];
      const step = (name: string) =>
        Effect.gen(function* () {
          order.push(`${name}:start`);
          for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;
          order.push(`${name}:end`);
        });
      yield* Effect.all(
        [
          withApplicationRoutes(stamp.origin, APP)(step("domain")),
          withMiddlewareLock(stamp.origin, APP)(step("auth")),
          withMiddlewareLock(stamp.origin, APP)(step("redirect")),
        ],
        { concurrency: "unbounded" },
      );
      expect(order).toEqual([
        "domain:start",
        "domain:end",
        "auth:start",
        "auth:end",
        "redirect:start",
        "redirect:end",
      ]);
    }),
  );
});

// The engine drives the public resources through a whole lifecycle, with
// state kept between deploys, against one fake kept for this block.
const engineFake = fakeApplication();

const { test } = Test.make({
  providers: Layer.effect(
    Providers,
    Provider.collection([Dokploy.Redirect, Dokploy.BasicAuth]),
  ).pipe(
    Layer.provide(Layer.mergeAll(RedirectProvider(), BasicAuthProvider())),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(engineFake.layer),
  ) as never,
});

describe("Redirect and BasicAuth through the engine", () => {
  test.provider("deploy creates, a change updates in place, and destroy deletes", (stack) =>
    Effect.gen(function* () {
      const declare = (permanent: boolean, password: string) =>
        Effect.gen(function* () {
          const redirect = yield* Dokploy.Redirect("WWW", { ...WWW, permanent });
          const auth = yield* Dokploy.BasicAuth("Stage", {
            ...STAGE,
            password: Redacted.make(password),
          });
          return { redirect, auth };
        });

      const first = yield* stack.deploy(declare(false, CANARY));
      expect(first.redirect).toEqual({
        redirectId: expect.any(String),
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        target: stamp,
      });
      expect(first.auth).toEqual({
        securityId: expect.any(String),
        applicationId: APP,
        username: "stage",
        target: stamp,
      });
      expect(JSON.stringify(first)).not.toContain(CANARY);
      const plan = yield* stack.plan(declare(false, CANARY));
      expect([plan.resources.WWW?.action, plan.resources.Stage?.action]).toEqual(["noop", "noop"]);

      const second = yield* stack.deploy(declare(true, ROTATED));
      expect(second.redirect.redirectId).toBe(first.redirect.redirectId);
      expect(second.auth.securityId).toBe(first.auth.securityId);
      expect(engineFake.redirects).toMatchObject([{ regex: WWW.regex, permanent: true }]);
      expect(engineFake.security).toMatchObject([{ username: "stage", password: ROTATED }]);

      yield* stack.destroy();
      expect(engineFake.redirects).toEqual([]);
      expect(engineFake.security).toEqual([]);
      expect(engineFake.calls["redirects.create"]).toBe(1);
      // The marked entry, then a guard for its rename and one for the rotation.
      expect(
        (engineFake.bodies["security.create"] as Array<any>).map((body) => body.username),
      ).toEqual([
        expect.stringMatching(BASIC_MARKER),
        expect.stringMatching(GUARD),
        expect.stringMatching(GUARD),
      ]);
    }),
  );
});

/** An engine harness of its own, against a fake whose faults a test changes between deploys. */
const engineWith = () => {
  const faults: Faults = {};
  const fake = fakeApplication(faults);
  const { test } = Test.make({
    providers: Layer.effect(
      Providers,
      Provider.collection([Dokploy.Redirect, Dokploy.BasicAuth]),
    ).pipe(
      Layer.provide(Layer.mergeAll(RedirectProvider(), BasicAuthProvider())),
      Layer.provideMerge(Target.layer),
      Layer.provideMerge(fake.layer),
    ) as never,
  });
  return { faults, fake, test };
};

const lostThenLate = engineWith();
const lostThenMoved = engineWith();
const lostRename = engineWith();
const lostThenDestroyed = engineWith();
const lostUser = engineWith();

describe("interrupted creates through the engine", () => {
  const declare = (applicationId = APP) =>
    Effect.gen(function* () {
      const redirect = yield* Dokploy.Redirect("WWW", { ...WWW, applicationId });
      const auth = yield* Dokploy.BasicAuth("Stage", { ...STAGE, applicationId });
      return { redirect, auth };
    });
  const markers = (fake: Fake) => ({
    redirect: (fake.bodies["redirects.create"] as Array<any>)[0].regex as string,
    auth: (fake.bodies["security.create"] as Array<any>)[0].username as string,
  });
  const late = (fake: Fake) => {
    const { redirect, auth } = markers(fake);
    fake.redirects.push(redirectRow("late-r", { regex: redirect, uniqueConfigKey: 7 }));
    fake.security.push(entry("late-s", auth, "unknown"));
  };
  const open = { _tag: "Dokploy.MiddlewareAttemptOpen", applicationId: APP };

  lostThenLate.test.provider(
    "fails before admission while a lost create's rows are missing, then claims them",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = lostThenLate;
        faults.loseCreate = "before-insert";
        const error = yield* Effect.flip(stack.deploy(declare()));
        expect(error).toMatchObject({ _tag: "Dokploy.MiddlewareCreateUnconfirmed" });
        faults.loseCreate = undefined;
        // No row yet: the plan fails, so the engine admits nothing and nothing is sent.
        expect(yield* Effect.flip(stack.plan(declare()))).toMatchObject(open);
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(open);
        expect(fake.calls["redirects.create"]).toBe(1);
        expect(fake.calls["security.create"]).toBe(1);
        late(fake);
        const deployed = yield* stack.deploy(declare());
        expect(deployed.redirect).toMatchObject({ redirectId: "late-r", regex: WWW.regex });
        expect(deployed.auth).toMatchObject({ securityId: "late-s", username: "stage" });
        expect(fake.calls["redirects.create"]).toBe(1);
        expect((fake.bodies["security.create"] as Array<any>).map((body) => body.username)).toEqual(
          [expect.stringMatching(BASIC_MARKER), expect.stringMatching(GUARD)],
        );
        expect(fake.users()).toEqual(["stage"]);
      }),
  );

  lostThenMoved.test.provider(
    "refuses another application while a lost create is open, and sends nothing",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = lostThenMoved;
        faults.loseCreate = "before-insert";
        yield* Effect.flip(stack.deploy(declare()));
        faults.loseCreate = undefined;
        expect(yield* Effect.flip(stack.deploy(declare(OTHER_APP)))).toMatchObject(open);
        expect(yield* Effect.flip(stack.deploy(declare()))).toMatchObject(open);
        expect(writes(fake)).toEqual(["redirects.create", "security.create"]);
        expect(fake.calls["redirects.create"]).toBe(1);
        expect(fake.calls["security.create"]).toBe(1);
      }),
  );

  lostRename.test.provider(
    "records a row the plan recovered before it renames it, so a lost rename is found again",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = lostRename;
        faults.loseCreate = "before-insert";
        yield* Effect.flip(stack.deploy(declare()));
        faults.loseCreate = undefined;
        late(fake);
        // The plan recovers the late rows; their renames land and the answers are lost.
        faults.loseUpdate = true;
        yield* Effect.flip(stack.deploy(declare()));
        faults.loseUpdate = undefined;
        const deployed = yield* stack.deploy(declare());
        expect(deployed.redirect).toMatchObject({ redirectId: "late-r", regex: WWW.regex });
        expect(deployed.auth).toMatchObject({ securityId: "late-s", username: "stage" });
        expect(fake.redirects.map((row) => row.redirectId)).toEqual(["late-r"]);
        expect(fake.security.map((row) => row.securityId)).toEqual(["late-s"]);
        expect(fake.calls["redirects.create"]).toBe(1);
        yield* stack.destroy();
        expect(fake.redirects).toEqual([]);
        expect(fake.security).toEqual([]);
        expect(fake.users()).toEqual([]);
      }),
  );

  lostThenDestroyed.test.provider(
    "a destroy keeps an open attempt, and deletes its rows once they land",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = lostThenDestroyed;
        faults.loseCreate = "before-insert";
        yield* Effect.flip(stack.deploy(declare()));
        faults.loseCreate = undefined;
        const kept: any = yield* Effect.flip(stack.destroy());
        expect(kept._tag).toBe("DestroyError");
        expect(kept.failures.map((failure: any) => Cause.squash(failure.cause))).toEqual([
          expect.objectContaining(open),
          expect.objectContaining(open),
        ]);
        late(fake);
        yield* stack.destroy();
        expect(fake.redirects).toEqual([]);
        expect(fake.security).toEqual([]);
        expect(fake.users()).toEqual([]);
        expect(writes(fake)).toEqual([
          "redirects.create",
          "security.create",
          "redirects.delete",
          "security.delete",
        ]);
      }),
  );

  lostUser.test.provider(
    "plans the write-back of a user Traefik lost, and a failed one keeps the guard",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = lostUser;
        const auth = Dokploy.BasicAuth("Stage", STAGE);
        yield* stack.deploy(auth);
        expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("noop");
        // A change that failed inside Dokploy: the row is as declared, the user is not in Traefik.
        fake.traefik.missing.push("stage");
        fake.traefik.stripped = true;
        expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("update");
        faults.updateFailsAfterRemove = true;
        const failed = yield* Effect.flip(stack.deploy(auth));
        faults.updateFailsAfterRemove = undefined;
        expect(fake.routed()).toBe(true);
        expect(fake.users()).toEqual([expect.stringMatching(GUARD)]);
        const retry = yield* stack.plan(auth);
        expect(retry.resources.Stage?.action).toBe("update");
        yield* stack.deploy(auth);
        expect(fake.users()).toEqual(["stage"]);
        expect(fake.routed()).toBe(true);
        expect(guardRows(fake)).toEqual([]);
        expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("noop");
        const shown = JSON.stringify(failed) + String((failed as Error).message);
        expect(shown).not.toContain(CANARY);
        expect(shown).not.toContain("$2b$");
      }),
  );
});

const restored = engineWith();
const leftLine = engineWith();
const movedThenLost = engineWith();
const guardLost = engineWith();
const renameRolledBack = engineWith();
const movedNeverLands = engineWith();
const guardThenMoved = engineWith();
const guardThenGone = engineWith();

describe("lifecycle failures through the engine", () => {
  restored.test.provider(
    "replaces an entry deleted in the dashboard, then deploys again and destroys",
    (stack) =>
      Effect.gen(function* () {
        const { fake } = restored;
        const auth = Dokploy.BasicAuth("Stage", STAGE);
        const first = yield* stack.deploy(auth);
        // Dokploy deletes the row and its line.
        fake.security.length = 0;
        expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("replace");
        const second = yield* stack.deploy(auth);
        expect(second.securityId).not.toBe(first.securityId);
        expect(fake.users()).toEqual(["stage"]);
        expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("noop");
        yield* stack.deploy(auth);
        yield* stack.destroy();
        expect(fake.security).toEqual([]);
        expect(fake.users()).toEqual([]);
      }),
  );

  leftLine.test.provider(
    "replaces an entry deleted in the dashboard only once no line has its name",
    (stack) =>
      Effect.gen(function* () {
        const { fake } = leftLine;
        const auth = Dokploy.BasicAuth("Stage", STAGE);
        yield* stack.deploy(auth);
        // Dokploy deleted the row and failed before it rewrote the middleware.
        fake.security.length = 0;
        fake.traefik.extra.push("stage");
        const left = { _tag: "Dokploy.BasicAuthRevocationUnconfirmed", username: "stage" };
        expect(yield* Effect.flip(stack.plan(auth))).toMatchObject(left);
        expect(yield* Effect.flip(stack.deploy(auth))).toMatchObject(left);
        expect(fake.calls["security.create"]).toBe(2);
        fake.traefik.extra.length = 0;
        yield* stack.deploy(auth);
        expect(fake.users()).toEqual(["stage"]);
        yield* stack.destroy();
        expect(fake.users()).toEqual([]);
      }),
  );

  movedThenLost.test.provider(
    "a destroy keeps the old rows while a moved create is open, also once its rows land",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = movedThenLost;
        faults.secondApp = true;
        const declare = (applicationId: string) =>
          Effect.gen(function* () {
            const redirect = yield* Dokploy.Redirect("WWW", { ...WWW, applicationId });
            const auth = yield* Dokploy.BasicAuth("Stage", { ...STAGE, applicationId });
            return { redirect, auth };
          });
        yield* stack.deploy(declare(APP));
        faults.loseCreate = "before-insert";
        yield* Effect.flip(stack.deploy(declare(OTHER_APP)));
        faults.loseCreate = undefined;
        const kept = {
          _tag: "Dokploy.MiddlewareReplacementOpen",
          applicationId: APP,
          replacementApplicationId: OTHER_APP,
        };
        const failures = (error: any) => {
          expect(error._tag).toBe("DestroyError");
          return error.failures.map((failure: any) => Cause.squash(failure.cause));
        };
        expect(failures(yield* Effect.flip(stack.destroy()))).toEqual([
          expect.objectContaining(kept),
          expect.objectContaining(kept),
        ]);
        // The moved creates land late: the old rows still stay.
        const redirectMarker = (fake.bodies["redirects.create"] as Array<any>).at(-1).regex;
        const authMarker = (fake.bodies["security.create"] as Array<any>).at(-1).username;
        fake.redirects.push(
          redirectRow("late-r", { applicationId: OTHER_APP, regex: redirectMarker }),
        );
        fake.security.push({ ...entry("late-s", authMarker, "unknown"), applicationId: OTHER_APP });
        expect(failures(yield* Effect.flip(stack.destroy()))).toEqual([
          expect.objectContaining(kept),
          expect.objectContaining(kept),
        ]);
        expect(fake.redirects.map((row) => row.applicationId)).toEqual([APP, OTHER_APP]);
        expect(fake.users()).toEqual(["stage"]);
        // A deploy claims the late rows and deletes the old ones; then the destroy ends.
        const moved = yield* stack.deploy(declare(OTHER_APP));
        expect(moved.redirect).toMatchObject({ redirectId: "late-r", applicationId: OTHER_APP });
        expect(moved.auth).toMatchObject({ securityId: "late-s", username: "stage" });
        expect(fake.users()).toEqual([]);
        expect(fake.otherUsers()).toEqual(["stage"]);
        yield* stack.destroy();
        expect(fake.redirects).toEqual([]);
        expect(fake.security).toEqual([]);
      }),
  );

  guardLost.test.provider(
    "a guard create not answered keeps the plan, deploys and a destroy waiting until it lands",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = guardLost;
        yield* stack.deploy(Dokploy.BasicAuth("Stage", STAGE));
        const rotated = Dokploy.BasicAuth("Stage", ROTATED_STAGE);
        faults.loseCreate = "before-insert";
        const open = { _tag: "Dokploy.BasicAuthGuardOpen", applicationId: APP };
        expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject(open);
        faults.loseCreate = undefined;
        expect(yield* Effect.flip(stack.plan(rotated))).toMatchObject(open);
        expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject(open);
        const destroyed: any = yield* Effect.flip(stack.destroy());
        expect(Cause.squash(destroyed.failures[0].cause)).toMatchObject(open);
        // The marked entry, the guard of its rename, and the one guard not answered.
        const sent = (fake.bodies["security.create"] as Array<any>).map((body) => body.username);
        expect(sent).toHaveLength(3);
        fake.security.push(entry("late-guard", sent[2], "unknown"));
        yield* stack.deploy(rotated);
        expect(fake.users()).toEqual(["stage"]);
        expect(fake.security).toMatchObject([{ username: "stage", password: ROTATED }]);
        yield* stack.destroy();
        expect(fake.security).toEqual([]);
        expect(fake.calls["security.create"]).toBe(3);
      }),
  );

  renameRolledBack.test.provider(
    "a rename rolled back after its line was written fails a revert and a destroy until fixed",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = renameRolledBack;
        const auth = Dokploy.BasicAuth("Stage", STAGE);
        yield* stack.deploy(auth);
        faults.updateFailsAfterWrite = true;
        yield* Effect.flip(
          stack.deploy(Dokploy.BasicAuth("Stage", { ...STAGE, username: "renamed" })),
        );
        faults.updateFailsAfterWrite = undefined;
        const stray = { _tag: "Dokploy.BasicAuthStrayUser", username: "renamed" };
        expect(yield* Effect.flip(stack.deploy(auth))).toMatchObject(stray);
        const destroyed: any = yield* Effect.flip(stack.destroy());
        expect(Cause.squash(destroyed.failures[0].cause)).toMatchObject({
          _tag: "Dokploy.BasicAuthRevocationUnconfirmed",
          username: "renamed",
        });
        fake.traefik.extra.length = 0;
        yield* stack.destroy();
        expect(fake.security).toEqual([]);
        expect(fake.users()).toEqual([]);
      }),
  );
  movedNeverLands.test.provider(
    "a moved create that never lands keeps the old rows, and an exact placeholder recovers it",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = movedNeverLands;
        faults.secondApp = true;
        const declare = (applicationId: string) =>
          Effect.gen(function* () {
            const redirect = yield* Dokploy.Redirect("WWW", { ...WWW, applicationId });
            const auth = yield* Dokploy.BasicAuth("Stage", { ...STAGE, applicationId });
            return { redirect, auth };
          });
        yield* stack.deploy(declare(APP));
        faults.loseCreate = "before-insert";
        yield* Effect.flip(stack.deploy(declare(OTHER_APP)));
        faults.loseCreate = undefined;
        const open: any = yield* Effect.flip(stack.deploy(declare(OTHER_APP)));
        expect(open).toMatchObject({
          _tag: "Dokploy.MiddlewareAttemptOpen",
          applicationId: OTHER_APP,
        });
        // State also holds the old generation, so the recovery never edits it.
        expect(open.message).not.toContain("state delete");
        const destroyed: any = yield* Effect.flip(stack.destroy());
        expect(destroyed.failures.map((failure: any) => Cause.squash(failure.cause))).toEqual([
          expect.objectContaining({ _tag: "Dokploy.MiddlewareReplacementOpen" }),
          expect.objectContaining({ _tag: "Dokploy.MiddlewareReplacementOpen" }),
        ]);
        expect(fake.redirects.map((row) => row.applicationId)).toEqual([APP]);
        expect(fake.users()).toEqual(["stage"]);
        // Dokploy's logs rule the creates out: the operator adds the exact markers.
        const redirectMarker = (fake.bodies["redirects.create"] as Array<any>).at(-1).regex;
        const authMarker = (fake.bodies["security.create"] as Array<any>).at(-1).username;
        fake.redirects.push(
          redirectRow("placeholder-r", {
            applicationId: OTHER_APP,
            regex: redirectMarker,
            replacement: "/",
          }),
        );
        fake.security.push({
          ...entry("placeholder-s", authMarker, "operator-only-9b2d"),
          applicationId: OTHER_APP,
        });
        const moved = yield* stack.deploy(declare(OTHER_APP));
        expect(moved.redirect).toMatchObject({
          redirectId: "placeholder-r",
          applicationId: OTHER_APP,
          regex: WWW.regex,
          replacement: WWW.replacement,
        });
        expect(moved.auth).toMatchObject({ securityId: "placeholder-s", username: "stage" });
        expect(fake.security).toMatchObject([{ securityId: "placeholder-s", password: CANARY }]);
        // The deploy deleted the old generation's rows.
        expect(fake.redirects.map((row) => row.redirectId)).toEqual(["placeholder-r"]);
        expect(fake.users()).toEqual([]);
        expect(fake.otherUsers()).toEqual(["stage"]);
        yield* stack.destroy();
        expect(fake.redirects).toEqual([]);
        expect(fake.security).toEqual([]);
      }),
  );

  guardThenMoved.test.provider(
    "a guard that lands late is recorded before the entry moves, then goes with it",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = guardThenMoved;
        faults.secondApp = true;
        const declare = (applicationId: string, password = CANARY) =>
          Dokploy.BasicAuth("Stage", {
            ...STAGE,
            applicationId,
            password: Redacted.make(password),
          });
        yield* stack.deploy(declare(APP));
        faults.loseCreate = "before-insert";
        expect(yield* Effect.flip(stack.deploy(declare(APP, ROTATED)))).toMatchObject({
          _tag: "Dokploy.BasicAuthGuardOpen",
        });
        faults.loseCreate = undefined;
        const guard = (fake.bodies["security.create"] as Array<any>).at(-1).username;
        fake.security.push(entry("late-guard", guard, "unknown"));
        // The move plans an update of this generation first, which records
        // the guard's id and writes nothing.
        expect((yield* stack.plan(declare(OTHER_APP))).resources.Stage?.action).toBe("update");
        const sent = writes(fake).map((procedure) => [procedure, fake.calls[procedure]]);
        expect(yield* Effect.flip(stack.deploy(declare(OTHER_APP)))).toMatchObject({
          _tag: "Dokploy.BasicAuthApplicationChanged",
        });
        expect(writes(fake).map((procedure) => [procedure, fake.calls[procedure]])).toEqual(sent);
        expect(fake.users().sort()).toEqual([guard, "stage"].sort());
        expect((yield* stack.plan(declare(OTHER_APP))).resources.Stage?.action).toBe("replace");
        yield* stack.deploy(declare(OTHER_APP));
        expect(fake.users()).toEqual([]);
        expect(fake.otherUsers()).toEqual(["stage"]);
        expect(guardRows(fake)).toEqual([]);
        yield* stack.destroy();
        expect(fake.security).toEqual([]);
      }),
  );

  guardThenGone.test.provider(
    "a guard that lands late is recorded before a deleted entry is replaced, and goes after",
    (stack) =>
      Effect.gen(function* () {
        const { faults, fake } = guardThenGone;
        const rotated = Dokploy.BasicAuth("Stage", ROTATED_STAGE);
        yield* stack.deploy(Dokploy.BasicAuth("Stage", STAGE));
        faults.loseCreate = "before-insert";
        expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject({
          _tag: "Dokploy.BasicAuthGuardOpen",
        });
        faults.loseCreate = undefined;
        const guard = (fake.bodies["security.create"] as Array<any>).at(-1).username;
        fake.security.push(entry("late-guard", guard, "unknown"));
        // The entry is deleted in the dashboard; the guard keeps the routes asking.
        fake.security.splice(
          fake.security.findIndex((row) => row.username === "stage"),
          1,
        );
        expect((yield* stack.plan(rotated)).resources.Stage?.action).toBe("update");
        expect(yield* Effect.flip(stack.deploy(rotated))).toMatchObject({
          _tag: "Dokploy.BasicAuthGone",
        });
        expect(fake.users()).toEqual([guard]);
        expect(fake.routed()).toBe(true);
        expect((yield* stack.plan(rotated)).resources.Stage?.action).toBe("replace");
        yield* stack.deploy(rotated);
        expect(fake.users()).toEqual(["stage"]);
        expect(fake.routed()).toBe(true);
        expect(guardRows(fake)).toEqual([]);
        expect(fake.security).toMatchObject([{ username: "stage", password: ROTATED }]);
        yield* stack.destroy();
        expect(fake.security).toEqual([]);
      }),
  );
});

const lostRotationGuarded = engineWith();
const lostRotationShared = engineWith();

describe("a password change not answered through the engine", () => {
  const RECOVERY = /^alchemy-attempt-update-[0-9a-f]{32}$/;
  for (const [harness, shared] of [
    [lostRotationGuarded, false],
    [lostRotationShared, true],
  ] as const) {
    harness.test.provider(
      `blocks a revert, a retry and a destroy until the entry has its recovery name, ${shared ? "beside another user" : "behind a guard"}`,
      (stack) =>
        Effect.gen(function* () {
          const { faults, fake } = harness;
          const auth = Dokploy.BasicAuth("Stage", STAGE);
          const rotated = Dokploy.BasicAuth("Stage", ROTATED_STAGE);
          if (shared) fake.security.push(entry("s9", "other"));
          yield* stack.deploy(auth);
          faults.delayUpdate = true;
          const failed = yield* Effect.flip(stack.deploy(rotated));
          faults.delayUpdate = undefined;
          const users = fake.users().sort();
          expect(users.some((user) => (shared ? user === "other" : GUARD.test(user)))).toBe(true);
          const sent = writes(fake).map((procedure) => [procedure, fake.calls[procedure]]);
          const open = {
            _tag: "Dokploy.BasicAuthUpdateOpen",
            applicationId: APP,
            username: "stage",
          };
          // The row and the line still show the reverted password, and the
          // change may still land after it.
          const errors: Array<any> = [
            yield* Effect.flip(stack.plan(auth)),
            yield* Effect.flip(stack.deploy(auth)),
            yield* Effect.flip(stack.deploy(rotated)),
          ];
          const destroyed: any = yield* Effect.flip(stack.destroy());
          errors.push(Cause.squash(destroyed.failures[0].cause));
          expect(errors).toEqual(Array(4).fill(expect.objectContaining(open)));
          const recovery = errors[0].recoveryUsername as string;
          expect(recovery).toMatch(RECOVERY);
          expect(errors.map((error) => error.recoveryUsername)).toEqual(Array(4).fill(recovery));
          expect(writes(fake).map((procedure) => [procedure, fake.calls[procedure]])).toEqual(sent);
          expect(fake.users().sort()).toEqual(users);
          // Dokploy runs it late: the row and line now hold the rotated
          // password, and that read does not end it either.
          fake.landUpdates();
          const row = fake.security.find((item) => item.username === "stage")!;
          expect(row.password).toBe(ROTATED);
          expect(yield* Effect.flip(stack.deploy(auth))).toMatchObject(open);
          // Dokploy's logs rule out another request: the operator renames
          // the entry to the recovery name, with a password used nowhere else.
          Object.assign(row, { username: recovery, password: "operator-only-4c7e" });
          yield* stack.deploy(auth);
          expect(row).toMatchObject({ username: "stage", password: CANARY });
          expect(fake.users().sort()).toEqual(shared ? ["other", "stage"] : ["stage"]);
          expect(fake.routed()).toBe(true);
          expect(guardRows(fake)).toEqual([]);
          expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("noop");
          const shown = [failed, ...errors]
            .map((error) => JSON.stringify(error) + String(error.message))
            .join("\n");
          for (const secret of [CANARY, ROTATED, "operator-only-4c7e", "$2b$"]) {
            expect(shown).not.toContain(secret);
          }
          yield* stack.destroy();
          expect(fake.security).toEqual(shared ? [entry("s9", "other")] : []);
        }),
    );
  }
});

const goneRotation = engineWith();
const goneRename = engineWith();

describe("a change not answered whose entry is deleted, through the engine", () => {
  const failure = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value;
  for (const [harness, renamed] of [
    [goneRotation, false],
    [goneRename, true],
  ] as const) {
    harness.test.provider(
      `keeps the guard and blocks a replacement until acknowledged, after a ${renamed ? "rename" : "password change"}`,
      (stack) =>
        Effect.gen(function* () {
          const { faults, fake } = harness;
          const auth = Dokploy.BasicAuth("Stage", STAGE);
          const changed = Dokploy.BasicAuth(
            "Stage",
            renamed ? { ...STAGE, username: "renamed" } : ROTATED_STAGE,
          );
          yield* stack.deploy(auth);
          // Dokploy reads the row, then stalls before it removes the line by that name.
          faults.delayAfterRead = true;
          const failed = yield* Effect.flip(stack.deploy(changed));
          faults.delayAfterRead = undefined;
          const guard = guardRows(fake)[0]!.username;
          // The entry is deleted in the dashboard; the guard keeps the routes asking.
          fake.security.splice(
            fake.security.findIndex((row) => row.username === "stage"),
            1,
          );
          expect(fake.users()).toEqual([guard]);
          const sent = writes(fake).map((procedure) => [procedure, fake.calls[procedure]]);
          const planned = yield* Effect.exit(stack.plan(auth));
          const deployed = yield* Effect.exit(stack.deploy(auth));
          // The stalled request resumes: it removes every line named stage,
          // then fails to save the row it read, keeping the files.
          fake.landUpdates();
          expect({ users: fake.users(), routed: fake.routed() }).toEqual({
            users: [guard],
            routed: true,
          });
          const open = {
            _tag: "Dokploy.BasicAuthChangeOpen",
            applicationId: APP,
            username: "stage",
            change: renamed ? "rename" : "update",
          };
          const errors: Array<any> = [
            failure(planned),
            failure(deployed),
            yield* Effect.flip(stack.deploy(changed)),
          ];
          // One harness tries a destroy too, the other recovers by replacement.
          if (renamed) {
            const destroyed: any = yield* Effect.flip(stack.destroy());
            errors.push(Cause.squash(destroyed.failures[0].cause));
          }
          expect(errors).toEqual(errors.map(() => expect.objectContaining(open)));
          const ack = errors[0].acknowledgementUsername as string;
          expect(ack).toMatch(ACK);
          expect(errors.map((error) => error.acknowledgementUsername)).toEqual(
            errors.map(() => ack),
          );
          expect(writes(fake).map((procedure) => [procedure, fake.calls[procedure]])).toEqual(sent);
          expect(fake.users()).toEqual([guard]);
          // Dokploy's logs rule the request out: the operator adds the
          // acknowledgement user and keeps it until a deploy succeeds.
          const acknowledgement = entry("ack-s", ack, "operator-only-2f9c");
          fake.security.push(acknowledgement);
          if (renamed) {
            // The destroy resumes and removes the guard, then a deploy creates anew.
            yield* stack.destroy();
            expect(fake.users()).toEqual([ack]);
            expect(fake.routed()).toBe(true);
          }
          yield* stack.deploy(auth);
          expect(fake.users().sort()).toEqual([ack, "stage"].sort());
          expect(fake.routed()).toBe(true);
          expect(guardRows(fake)).toEqual([]);
          expect(fake.security).toContainEqual(acknowledgement);
          expect(fake.security.find((row) => row.username === "stage")).toMatchObject({
            password: CANARY,
          });
          // Then removes it by hand.
          fake.security.splice(fake.security.indexOf(acknowledgement), 1);
          expect(fake.users()).toEqual(["stage"]);
          expect(fake.routed()).toBe(true);
          expect((yield* stack.plan(auth)).resources.Stage?.action).toBe("noop");
          const shown = [failed, ...errors]
            .map((error) => JSON.stringify(error) + String(error.message))
            .join("\n");
          for (const secret of [CANARY, ROTATED, "operator-only-2f9c", "$2b$"]) {
            expect(shown).not.toContain(secret);
          }
          yield* stack.destroy();
          expect(fake.security).toEqual([]);
        }),
    );
  }
});
