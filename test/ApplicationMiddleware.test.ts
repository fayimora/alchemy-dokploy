import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import type { ProviderService } from "alchemy/Provider";
import type { ResourceLike } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { ConfigProvider, Effect, Layer, Redacted } from "effect";
import * as MiddlewareApi from "../src/api/applicationMiddleware.ts";
import * as RedirectApi from "../src/api/redirect.ts";
import * as SecurityApi from "../src/api/security.ts";
import {
  BasicAuth,
  BasicAuthProvider,
  type BasicAuthAttributes,
  type BasicAuthProps,
} from "../src/BasicAuth.ts";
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

// Redirect and BasicAuth are not registered in `providers()` yet, so this
// file wires their providers alone, against a fake Dokploy that keeps the
// rows of one application as `application.one` lists them.

const APP = "app-1";
const CANARY = "canary-basic-auth-password-5d1f";
const ROTATED = "canary-rotated-password-a7c2";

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
  /** Insert this many rows per create. */
  copies?: number;
  /** `redirects.one`/`security.one` say 404 while the listing still shows the row. */
  oneSaysGone?: boolean;
  /** `security.update` answers without changing the row. */
  ignoreUpdate?: boolean;
}

/** A fake Dokploy holding the redirect and BasicAuth rows of {@link APP}. */
const fakeApplication = (faults: Faults = {}) => {
  const redirects: Array<RedirectRow> = [];
  const security: Array<SecurityRow> = [];
  let next = 1;
  let fake: ReturnType<typeof instance>;
  const last = (procedure: string) => fake.bodies[procedure]!.at(-1) as any;
  const ok = (body: unknown): Reply => ({ status: 200, body });
  const lost: Reply = { status: 0, body: null, unreachable: new Error("connection reset") };
  const create = (procedure: string, insert: (body: any) => void) => () => {
    const body = last(procedure);
    if (body.applicationId !== APP) return refusal(procedure, 404, "Service not found");
    if (faults.loseCreate === "before-insert") return lost;
    for (let copy = 0; copy < (faults.copies ?? 1); copy++) insert(body);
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
    "application.one": (url) =>
      url.searchParams.get("applicationId") === APP
        ? ok({ applicationId: APP, appName: "app", redirects, security })
        : refusal("application.one", 404, "Service not found"),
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
      return ok(row);
    },
    "redirects.delete": () => {
      const { redirectId } = last("redirects.delete");
      const index = redirects.findIndex((item) => item.redirectId === redirectId);
      if (index < 0) return refusal("redirects.delete", 404, "Redirect not found");
      return ok(redirects.splice(index, 1)[0]);
    },
    "security.create": create("security.create", (body) =>
      security.push({
        securityId: `s${next++}`,
        createdAt: "2026-12-13T00:00:00.000Z",
        ...body,
      }),
    ),
    "security.one": byId(security, "securityId", "security.one", "Security not found"),
    "security.update": () => {
      const body = last("security.update");
      const row = security.find((item) => item.securityId === body.securityId);
      if (row === undefined) return refusal("security.update", 404, "Security not found");
      if (!faults.ignoreUpdate) Object.assign(row, body);
      return { status: 200, body: "", contentType: "application/json" };
    },
    "security.delete": () => {
      const { securityId } = last("security.delete");
      const index = security.findIndex((item) => item.securityId === securityId);
      if (index < 0) return refusal("security.delete", 404, "Security not found");
      return ok(security.splice(index, 1)[0]);
    },
  });
  return { ...fake, redirects, security };
};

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
const creating = (resourceType: string, props: object) => ({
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

const stateRow = Effect.gen(function* () {
  const state = yield* yield* State.State;
  return (yield* state.get({ stack: "test-stack", stage: "test", fqn: "Res" })) as any;
});

const WWW: RedirectProps = {
  applicationId: APP,
  regex: "^https?://www\\.example\\.com/(.*)",
  replacement: "https://example.com/$1",
};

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
        SecurityApi.remove("s0"),
      ]);
      expect(trail.exits).toEqual([
        "Success",
        "Success",
        "Success",
        "Success",
        "Failure",
        "Success",
      ]);
      expect(trail.text).not.toContain(CANARY);
    }),
  );
});

describe("Redirect", () => {
  it.effect("finds the row a create made, since Dokploy answers true with no id", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.redirects.push({
        redirectId: "r0",
        applicationId: APP,
        regex: "^http://old/(.*)",
        replacement: "http://new/$1",
        permanent: true,
        uniqueConfigKey: 0,
        createdAt: "2026-12-13T00:00:00.000Z",
      });
      const output = yield* Effect.flatMap(redirectProvider, (provider) =>
        provider.reconcile(hookArgs(WWW)),
      ).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(output).toEqual({
        redirectId: "r1",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        target: stamp,
      });
      expect(fake.bodies["redirects.create"]).toEqual([
        { applicationId: APP, regex: WWW.regex, replacement: WWW.replacement, permanent: false },
      ]);
    }),
  );

  it.effect("claims the row of a create whose answer was lost", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "after-insert" });
      const output = yield* Effect.flatMap(redirectProvider, (provider) =>
        provider.reconcile(hookArgs(WWW)),
      ).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(output.redirectId).toBe("r1");
      expect(fake.calls["redirects.create"]).toBe(1);
    }),
  );

  it.effect("keeps the attempt when a lost create left no row, and recovers it later", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "before-insert" });
      const result = yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        const error = yield* Effect.flip(provider.reconcile(hookArgs(WWW)));
        const intent = (yield* stateRow).createIntent;
        // The row arrives late: the next run claims it from the attempt.
        fake.redirects.push({
          redirectId: "late",
          applicationId: APP,
          regex: WWW.regex,
          replacement: WWW.replacement,
          permanent: false,
          uniqueConfigKey: 9,
          createdAt: "2026-12-13T00:00:00.000Z",
        });
        const read = yield* provider.read!({ ...hookArgs(WWW), olds: WWW });
        const claimed = yield* provider.reconcile(hookArgs(WWW));
        return { error, intent, read, claimed };
      }).pipe(provide(fake, { Res: creating("Dokploy.Redirect", WWW) }));
      expect(result.error).toMatchObject({
        _tag: "Dokploy.MiddlewareCreateUnconfirmed",
        object: "redirect",
        answered: false,
      });
      expect(result.intent).toEqual({
        applicationId: APP,
        before: [],
        match: { regex: WWW.regex, replacement: WWW.replacement, permanent: false },
      });
      expect(result.read).toMatchObject({ redirectId: "late", applicationId: APP });
      expect(result.claimed).toMatchObject({ redirectId: "late" });
      expect(fake.calls["redirects.create"]).toBe(1);
    }),
  );

  it.effect("claims nothing when two new rows match", () =>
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
    }),
  );

  it.effect("refuses a regex another redirect holds, before any write", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const row = {
        redirectId: "r0",
        applicationId: APP,
        regex: WWW.regex,
        replacement: "https://elsewhere/$1",
        permanent: false,
        uniqueConfigKey: 0,
        createdAt: "2026-12-13T00:00:00.000Z",
      };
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
      fake.redirects.push({
        redirectId: "r0",
        applicationId: APP,
        regex: WWW.regex,
        replacement: "https://drifted/$1",
        permanent: true,
        uniqueConfigKey: 0,
        createdAt: "2026-12-13T00:00:00.000Z",
      });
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
          yield* provider.diff!(diffArgs({ ...WWW, applicationId: "app-2" }, output)),
        ];
      }).pipe(provide(fake));
      expect(diffs).toEqual([{ action: "replace" }, { action: "replace" }]);
    }),
  );

  it.effect("plans nothing when a read says gone and the listing still shows the row", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ oneSaysGone: true });
      fake.redirects.push({
        redirectId: "r0",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        uniqueConfigKey: 0,
        createdAt: "2026-12-13T00:00:00.000Z",
      });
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
      fake.redirects.push({
        redirectId: "r0",
        applicationId: APP,
        regex: WWW.regex,
        replacement: WWW.replacement,
        permanent: false,
        uniqueConfigKey: 0,
        createdAt: "2026-12-13T00:00:00.000Z",
      });
      const output: RedirectAttributes = { ...fake.redirects[0]!, target: stamp };
      yield* Effect.gen(function* () {
        const provider = yield* redirectProvider;
        yield* provider.delete({ ...hookArgs(WWW, output), output } as never);
        yield* provider.delete({ ...hookArgs(WWW, output), output } as never);
      }).pipe(provide(fake));
      expect(fake.redirects).toEqual([]);
      expect(fake.calls["redirects.delete"]).toBe(2);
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

describe("BasicAuth", () => {
  it.effect("creates an entry, and records no password", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      const output = yield* Effect.flatMap(basicAuthProvider, (provider) =>
        provider.reconcile(hookArgs(STAGE)),
      ).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(output).toEqual({
        securityId: "s1",
        applicationId: APP,
        username: "stage",
        target: stamp,
      });
      expect(fake.bodies["security.create"]).toEqual([
        { applicationId: APP, username: "stage", password: CANARY },
      ]);
      expect(JSON.stringify(output)).not.toContain(CANARY);
    }),
  );

  it.effect("records no password with the attempt, and claims a lost create's entry", () =>
    Effect.gen(function* () {
      const fake = fakeApplication({ loseCreate: "after-insert" });
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const output = yield* provider.reconcile(hookArgs(STAGE));
        return { output, row: yield* stateRow };
      }).pipe(provide(fake, { Res: creating("Dokploy.BasicAuth", STAGE) }));
      expect(result.output.securityId).toBe("s1");
      expect(result.row.createIntent).toEqual({
        applicationId: APP,
        before: [],
        match: { username: "stage" },
      });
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
      const output: BasicAuthAttributes = {
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        target: stamp,
      };
      const rotated = { ...STAGE, password: Redacted.make(ROTATED) };
      const result = yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        const unchanged = yield* provider.diff!(diffArgs(STAGE, output));
        const diff = yield* provider.diff!(diffArgs(rotated, output));
        const written = yield* provider.reconcile(hookArgs(rotated, output));
        return { unchanged, diff, written };
      }).pipe(provide(fake));
      expect(result.unchanged).toBeUndefined();
      expect(result.diff).toEqual({ action: "update" });
      expect(result.written).toEqual(output);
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
      const output: BasicAuthAttributes = {
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        target: stamp,
      };
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.reconcile(hookArgs({ ...STAGE, password: Redacted.make(ROTATED) }, output)),
        ).pipe(provide(fake)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.BasicAuthUpdateUnconfirmed" });
      expect(error.message).not.toContain(ROTATED);
    }),
  );

  it.effect("refuses a rename onto a taken username", () =>
    Effect.gen(function* () {
      const fake = fakeApplication();
      fake.security.push(entry("s0", "stage"), entry("s9", "admin"));
      const output: BasicAuthAttributes = {
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        target: stamp,
      };
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.reconcile(hookArgs({ ...STAGE, username: "admin" }, output)),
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
      const output: BasicAuthAttributes = {
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        target: stamp,
      };
      const error = yield* Effect.flip(
        Effect.flatMap(basicAuthProvider, (provider) =>
          provider.delete({ ...hookArgs(STAGE, output), output } as never),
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
      const output: BasicAuthAttributes = {
        securityId: "s0",
        applicationId: APP,
        username: "stage",
        target: stamp,
      };
      yield* Effect.gen(function* () {
        const provider = yield* basicAuthProvider;
        yield* provider.delete({ ...hookArgs(STAGE, output), output } as never);
        yield* provider.delete({ ...hookArgs(STAGE, output), output } as never);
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
        ];
      }).pipe(provide(fake));
      expect(errors).toMatchObject([
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "username" },
        { _tag: "Dokploy.InvalidBasicAuthProps", field: "password" },
      ]);
      expect(errors.map((error) => error.message).join("\n")).not.toContain(CANARY);
      expect(fake.calls["application.one"]).toBeUndefined();
    }),
  );
});
