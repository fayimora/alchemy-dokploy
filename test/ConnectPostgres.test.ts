import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ScratchStack } from "@alchemy.run/test/Vitest";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import { Action } from "alchemy/Action";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { ref } from "alchemy/Ref";
import * as State from "alchemy/State";
import { encodeState, reviveState } from "alchemy/State/StateEncoding";
import { unzipFiles } from "alchemy/Util/zip";
import {
  Cause,
  Clock,
  Config,
  ConfigProvider,
  Effect,
  Fiber,
  Layer,
  Logger,
  Redacted,
  References,
} from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { ConnectPostgres, ConnectPostgresLive } from "../src/ConnectPostgres.ts";
import {
  connectionKey,
  ConnectionRefused,
  type DatabaseConnection,
} from "../src/internal/Connect.ts";
import { Target } from "../src/internal/Target.ts";
import { Postgres, PostgresProvider, type PostgresProps } from "../src/Postgres.ts";
import { Providers } from "../src/Providers.ts";
import { Service, ServiceResource } from "../src/Service.ts";
import {
  ServicePlanBuildLive,
  ServiceProvider,
  ServiceRolloutReads,
} from "../src/ServiceProvider.ts";
import { combinedDokploy } from "./fakeBindings.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakePostgres } from "./fakePostgres.ts";
import { fakeService } from "./fakeService.ts";
import { noteTaker, providerOf } from "./providerHarness.ts";
import { ok } from "./recordingDokploy.ts";
import { exportedWithValue, recordingLogger, recordingTracer } from "./telemetry.ts";

// ConnectPostgres driven by the Alchemy engine, with the Service and
// Postgres providers against fake Dokploys. A deploy runs under a test
// clock that moves one second per turn of the event loop.

// Every plan and deploy bundles the fixture, which a busy machine makes slow.
vi.setConfig({ testTimeout: 60_000 });

const service = fakeService();
const postgres = fakePostgres();
const dokploy = combinedDokploy(service, { postgres });

const providers = Layer.effect(
  Providers,
  Provider.collection([ServiceResource, Postgres, Alchemy.Random]),
).pipe(
  Layer.provide(Layer.mergeAll(ServiceProvider(), PostgresProvider(), Alchemy.RandomProvider())),
  Layer.merge(ServicePlanBuildLive),
  Layer.provideMerge(Target.layer),
  Layer.provideMerge(dokploy.layer),
  Layer.provideMerge(Layer.succeed(ServiceRolloutReads, service.readsOn)),
  Layer.provide(NodeServices.layer),
);

const { test } = Test.make({ providers: providers as never });

// A main no other test writes to, so its bundle never changes.
const MAIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures/runtime-bundle/service.ts");

const PASSWORD = "canarypassword0123456789";
const ROTATED = "rotatedcanary9876543210";
const KEY = "DOKPLOY_POSTGRES_ORDERS_URL";

const dbProps = (change: Partial<PostgresProps> = {}): PostgresProps => ({
  environmentId: "e1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  settle: "10 millis",
  ...change,
});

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

/** What `effect` failed or died with. */
const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) =>
    exit._tag === "Failure" ? (Cause.squash(exit.cause) as any) : undefined,
  );

/** The connections the last evaluated implementation got. */
let connections: Array<DatabaseConnection> = [];

/** A Service bound with each `[alias, supplier]`. */
const boundApi = (
  bindings: ReadonlyArray<readonly [string, () => unknown]> = [
    ["Orders", () => ref<Postgres>("Db")],
  ],
  env?: Record<string, string>,
) => {
  class Api extends Service<Api>()(
    "Api",
    { environmentId: "e1", main: MAIN, ...(env === undefined ? {} : { env }) },
    Effect.gen(function* () {
      connections = [];
      for (const [alias, supplier] of bindings) {
        connections.push(yield* ConnectPostgres(alias, supplier as () => Postgres));
      }
      return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
    }).pipe(Effect.provide(ConnectPostgresLive)),
  ) {}
  return Api;
};

/** `Db` and a Service bound to it. */
const stackOf = (
  change: Partial<PostgresProps> = {},
  bindings?: ReadonlyArray<readonly [string, () => unknown]>,
) =>
  Effect.gen(function* () {
    const db = yield* Postgres("Db", dbProps(change));
    const api = yield* boundApi(bindings);
    return { db, api };
  });

const fresh = () => {
  service.reset();
  postgres.reset();
  dokploy.reset();
  connections = [];
};

/** The env the Service's application row holds. */
const rowEnv = () => String([...service.rows.values()][0]?.env ?? "");

const url = (password: string, host: string) => `postgresql://app:${password}@${host}:5432/app`;

/** The state row at `fqn`. */
const recorded = (stack: ScratchStack, fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    return (yield* state.get({ stack: stack.name, stage: stack.stage, fqn })) as any;
  });

/** Write each state row back as a store that serializes it would read it. */
const serializeState = (stack: ScratchStack) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const key = { stack: stack.name, stage: stack.stage };
    for (const fqn of yield* state.list(key)) {
      const row = yield* state.get({ ...key, fqn });
      if (row === undefined) continue;
      const value = JSON.parse(JSON.stringify(encodeState(row)), reviveState);
      yield* state.set({ ...key, fqn, value });
    }
  });

/** Application writes and uploads since `count` of them. */
const writesSince = (count: number) => service.writes().slice(count);

describe("the connection key and alias", () => {
  it("is DOKPLOY_<ENGINE>_<ALIAS>_URL, upper case", () => {
    expect(connectionKey("postgres", "Orders_2")).toBe("DOKPLOY_POSTGRES_ORDERS_2_URL");
    expect(connectionKey("mysql", "a")).toBe("DOKPLOY_MYSQL_A_URL");
  });

  it.effect("refuses an alias that is not a short identifier, without showing it", () =>
    Effect.gen(function* () {
      const dsn = url(PASSWORD, "db-host");
      for (const alias of ["", "1a", "_a", "a-b", "a b", "é", "a".repeat(49), dsn, 7]) {
        const error = yield* failureOf(
          ConnectPostgres(alias as string, () => ref<Postgres>("Db")).pipe(
            Effect.provide(ConnectPostgresLive),
          ),
        );
        expect(error).toBeInstanceOf(ConnectionRefused);
        expect(error).toMatchObject({ reason: "alias", alias: "<invalid alias>" });
        expect(error.message).toContain("<invalid alias>");
        expect(JSON.stringify(error) + error.message).not.toContain(PASSWORD);
      }
    }),
  );

  it.effect("binds only inside a Service", () =>
    Effect.gen(function* () {
      const error = yield* failureOf(
        ConnectPostgres("a".repeat(48), () => ref<Postgres>("Db")).pipe(
          Effect.provide(ConnectPostgresLive),
        ),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.ConnectionRefused", reason: "host" });
    }),
  );
});

describe("the deployed process", () => {
  const runtime = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const before = globalThis.__ALCHEMY_RUNTIME__;
        (globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = true;
        return before;
      }),
      () => effect,
      (before) =>
        Effect.sync(() => {
          (globalThis as { __ALCHEMY_RUNTIME__?: boolean }).__ALCHEMY_RUNTIME__ = before;
          delete process.env[KEY];
          delete process.env.DATABASE_URL;
          delete process.env.DOKPLOY_POSTGRES_ORDER_URL;
        }),
    );
  const supplierRan = () => {
    throw new Error("the supplier ran");
  };

  it.effect("reads the URL from its own key and never runs the supplier", () =>
    runtime(
      Effect.gen(function* () {
        process.env[KEY] = url(PASSWORD, "db-host");
        const connection = yield* ConnectPostgres("Orders", supplierRan).pipe(
          Effect.provide(ConnectPostgresLive),
        );
        expect(connection.key).toBe(KEY);
        const value = yield* connection.connectionString;
        expect(Redacted.value(value)).toBe(url(PASSWORD, "db-host"));
        expect(String(value)).not.toContain(PASSWORD);
      }),
    ),
  );

  it.effect("fails by the key's name when it is missing or empty, with no fallback", () =>
    runtime(
      Effect.gen(function* () {
        process.env.DATABASE_URL = url(PASSWORD, "db-host");
        process.env.DOKPLOY_POSTGRES_ORDER_URL = url(PASSWORD, "db-host");
        const connection = yield* ConnectPostgres("Orders", supplierRan).pipe(
          Effect.provide(ConnectPostgresLive),
        );
        for (const value of [undefined, ""]) {
          if (value === undefined) delete process.env[KEY];
          else process.env[KEY] = value;
          const error = yield* Effect.flip(connection.connectionString);
          expect(error).toMatchObject({ _tag: "Dokploy.ConnectionUrlMissing", key: KEY });
          expect(error.message).toContain(KEY);
          expect(JSON.stringify(error) + error.message).not.toContain(PASSWORD);
        }
      }),
    ),
  );
});

describe("ConnectPostgres with the engine", () => {
  test.provider("puts the URL in the env, after the database, with one upload", (stack) =>
    Effect.gen(function* () {
      fresh();
      const out = yield* timed(stack.deploy(stackOf()));
      expect(rowEnv()).toContain(`${KEY}='${url(PASSWORD, out.db.appName)}'`);
      expect(service.uploads.length).toBe(1);
      const sent = dokploy.sent().map((call) => call.procedure);
      expect(sent.indexOf("postgres.deploy")).toBeLessThan(sent.indexOf("application.create"));

      // Unchanged: a noop, nothing sent.
      const plan: any = yield* timed(stack.plan(stackOf()));
      expect(plan.resources.Api.action).toBe("noop");
      const count = service.writes().length;
      yield* timed(stack.deploy(stackOf()));
      expect(writesSince(count)).toEqual([]);

      // During the plan the URL cannot be read.
      const error = yield* failureOf(connections[0]!.connectionString);
      expect(error).toMatchObject({ _tag: "Dokploy.ConnectionRuntimeOnly", key: KEY });
    }),
  );

  test.provider("adds and removes a binding with one upload each, keeping the bundle", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* timed(stack.deploy(stackOf({}, [])));
      expect(rowEnv()).not.toContain(KEY);
      expect(rowEnv()).toContain("PORT='3000'");

      expect(((yield* timed(stack.plan(stackOf()))) as any).resources.Api.action).toBe("update");
      let count = service.writes().length;
      const added = yield* timed(stack.deploy(stackOf()));
      expect(writesSince(count)).toEqual(["application.update", "upload"]);
      expect(added.api.bundleHash).toBe(first.api.bundleHash);
      expect(rowEnv()).toContain(`${KEY}='${url(PASSWORD, first.db.appName)}'`);

      expect(((yield* timed(stack.plan(stackOf({}, [])))) as any).resources.Api.action).toBe(
        "update",
      );
      count = service.writes().length;
      const removed = yield* timed(stack.deploy(stackOf({}, [])));
      expect(writesSince(count)).toEqual(["application.update", "upload"]);
      expect(removed.api.bundleHash).toBe(first.api.bundleHash);
      // The whole env is written again, without the key.
      expect(rowEnv()).not.toContain(KEY);
      expect(rowEnv()).toContain("PORT='3000'");
      expect(service.uploads.map((upload) => upload.bundle)).toEqual(
        Array(3).fill(first.api.bundleHash),
      );
    }),
  );

  test.provider("rolls out a password revision that moved while the URL reads the same", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      expect((yield* recorded(stack, "Api")).attr.bound).toEqual([
        {
          key: KEY,
          databaseId: [...postgres.rows.keys()][0],
          passwordRevision: (yield* recorded(stack, "Db")).attr.passwordRevision,
        },
      ]);
      // As after the database rotated to another password and back, each
      // time without the Service.
      const state = yield* yield* State.State;
      const key = { stack: stack.name, stage: stack.stage, fqn: "Db" };
      const row = yield* recorded(stack, "Db");
      yield* state.set({
        ...key,
        value: { ...row, attr: { ...row.attr, passwordRevision: "moved" } },
      });
      expect(((yield* timed(stack.plan(stackOf()))) as any).resources.Api.action).toBe("update");
      const count = service.writes().length;
      const uploads = service.uploads.length;
      yield* timed(stack.deploy(stackOf()));
      expect(service.uploads.length).toBe(uploads + 1);
      expect(writesSince(count)).toContain("upload");
      expect((yield* recorded(stack, "Api")).attr.bound[0].passwordRevision).toBe("moved");
      expect(((yield* timed(stack.plan(stackOf()))) as any).resources.Api.action).toBe("noop");
    }),
  );

  test.provider("rolls out a password change once, after the database changes it", (stack) =>
    Effect.gen(function* () {
      fresh();
      const first = yield* timed(stack.deploy(stackOf()));
      const revision = (yield* recorded(stack, "Db")).attr.passwordRevision;
      const rotated = { password: Redacted.make(ROTATED) };
      expect(((yield* timed(stack.plan(stackOf(rotated)))) as any).resources.Api.action).toBe(
        "update",
      );
      const before = dokploy.sent().length;
      const count = service.writes().length;
      const after = yield* timed(stack.deploy(stackOf(rotated)));
      expect(writesSince(count)).toEqual(["application.update", "upload"]);
      expect(after.api.bundleHash).toBe(first.api.bundleHash);
      expect((yield* recorded(stack, "Db")).attr.passwordRevision).not.toBe(revision);
      expect(rowEnv()).toContain(`${KEY}='${url(ROTATED, first.db.appName)}'`);
      expect(rowEnv()).not.toContain(PASSWORD);
      const sent = dokploy
        .sent()
        .slice(before)
        .map((call) => call.procedure);
      expect(sent.indexOf("postgres.changePassword")).toBeGreaterThanOrEqual(0);
      expect(sent.indexOf("postgres.changePassword")).toBeLessThan(
        sent.indexOf("application.update"),
      );
      // Neither password is in any file of either upload.
      expect(service.uploads).toHaveLength(2);
      for (const upload of service.uploads) {
        const files = yield* unzipFiles(upload.archive);
        expect(Object.keys(files)).toContain("Dockerfile");
        for (const bytes of Object.values(files)) {
          const text = Buffer.from(bytes).toString("latin1");
          expect(text).not.toContain(PASSWORD);
          expect(text).not.toContain(ROTATED);
          expect(text).not.toContain(encodeURIComponent(ROTATED));
        }
      }
    }),
  );

  test.provider("binds the database declaration a supplier returns", (stack) =>
    Effect.gen(function* () {
      fresh();
      const out = yield* timed(
        stack.deploy(
          Effect.gen(function* () {
            const db = yield* Postgres("Db", dbProps());
            const api = yield* boundApi([["Orders", () => db]]);
            return { db, api };
          }),
        ),
      );
      expect(rowEnv()).toContain(`${KEY}='${url(PASSWORD, out.db.appName)}'`);
      expect(service.uploads.length).toBe(1);
    }),
  );

  test.provider("refuses a database with no password revision, writing nothing", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf({}, [])));
      const state = yield* yield* State.State;
      const row = yield* recorded(stack, "Db");
      yield* state.set({
        stack: stack.name,
        stage: stack.stage,
        fqn: "Db",
        value: { ...row, attr: { ...row.attr, passwordRevision: "" } },
      });
      const count = service.writes().length;
      const writes = postgres.writes().length;
      const error = yield* failureOf(timed(stack.deploy(stackOf())));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceBindingRefused",
        key: KEY,
        reason: "revision",
      });
      expect(writesSince(count)).toEqual([]);
      expect(postgres.writes().length).toBe(writes);
    }),
  );

  test.provider("rebinds two aliases to two databases", (stack) =>
    Effect.gen(function* () {
      fresh();
      const two = (orders: string, reports: string) =>
        Effect.gen(function* () {
          const db = yield* Postgres("Db", dbProps());
          const other = yield* Postgres("Other", dbProps({ databaseName: "other" }));
          const api = yield* boundApi([
            ["Orders", () => ref<Postgres>(orders)],
            ["Reports", () => ref<Postgres>(reports)],
          ]);
          return { db, other, api };
        });
      const first = yield* timed(stack.deploy(two("Db", "Other")));
      const at = (host: string, database: string) =>
        `postgresql://app:${PASSWORD}@${host}:5432/${database}`;
      expect(rowEnv()).toContain(`${KEY}='${at(first.db.appName, "app")}'`);
      expect(rowEnv()).toContain(
        `DOKPLOY_POSTGRES_REPORTS_URL='${at(first.other.appName, "other")}'`,
      );
      const count = service.writes().length;
      yield* timed(stack.deploy(two("Other", "Db")));
      expect(writesSince(count)).toEqual(["application.update", "upload"]);
      expect(rowEnv()).toContain(`${KEY}='${at(first.other.appName, "other")}'`);
      expect(rowEnv()).toContain(`DOKPLOY_POSTGRES_REPORTS_URL='${at(first.db.appName, "app")}'`);
    }),
  );

  test.provider("refuses two aliases with one key, before anything is sent", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* failureOf(
        timed(
          stack.plan(
            Effect.gen(function* () {
              yield* Postgres("Db", dbProps());
              yield* Postgres("Other", dbProps());
              return yield* boundApi([
                ["Orders", () => ref<Postgres>("Db")],
                ["ORDERS", () => ref<Postgres>("Other")],
              ]);
            }),
          ),
        ),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ConnectionRefused",
        alias: "ORDERS",
        reason: "key",
      });
      expect(dokploy.sent()).toEqual([]);
      // The same database under the same alias twice is one binding.
      const plan: any = yield* timed(
        stack.plan(
          stackOf({}, [
            ["Orders", () => ref<Postgres>("Db")],
            ["Orders", () => ref<Postgres>("Db")],
          ]),
        ),
      );
      expect(plan.resources.Api.action).toBe("create");
    }),
  );

  test.provider(
    "refuses a binding key the env prop sets too, before any application write",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const error = yield* failureOf(
          timed(
            stack.deploy(
              Effect.gen(function* () {
                yield* Postgres("Db", dbProps());
                return yield* boundApi(undefined, { [KEY]: "postgresql://elsewhere" });
              }),
            ),
          ),
        );
        // DOKPLOY_ is reserved for bindings: the env prop cannot set the key.
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceInvalidProps" });
        expect(error.message).toContain(KEY);
        expect(service.writes()).toEqual([]);
      }),
  );

  test.provider(
    "refuses what is not a database declared in this stack, evaluating none of it",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        let evaluated = false;
        const unregistered = Postgres(
          "Elsewhere",
          Effect.sync(() => {
            evaluated = true;
            return dbProps();
          }),
        );
        const lookalike = {
          Type: "Dokploy.Postgres",
          FQN: "Ghost",
          get Props() {
            evaluated = true;
            return dbProps();
          },
        };
        const cases: ReadonlyArray<readonly [() => unknown, string]> = [
          [() => "pg1", "declaration"],
          [() => (ref<Postgres>("Db") as any).appName, "declaration"],
          [() => unregistered, "declaration"],
          [() => lookalike, "unregistered"],
          [() => ref<Postgres>("Nowhere"), "unregistered"],
          [() => ref<Postgres>("Db", { stage: "other" }), "other-stack"],
          [() => ref<Postgres>("Db", { stack: "other" }), "other-stack"],
          [() => ref<Postgres>("Api"), "type"],
          ["not a function" as never, "supplier"],
        ];
        for (const [supplier, reason] of cases) {
          const error = yield* failureOf(timed(stack.plan(stackOf({}, [["Orders", supplier]]))));
          expect(error).toMatchObject({
            _tag: "Dokploy.ConnectionRefused",
            alias: "Orders",
            reason,
          });
        }
        expect(evaluated).toBe(false);

        // A database adopted by id is not bound.
        const adopted = yield* failureOf(timed(stack.plan(stackOf({ postgresId: "pgx" }))));
        expect(adopted).toMatchObject({ reason: "adopted" });
        // Nor one on a remote server, which the Service cannot reach.
        const remote = yield* failureOf(timed(stack.plan(stackOf({ serverId: "srv-1" }))));
        expect(remote).toMatchObject({ reason: "server" });
        expect(
          dokploy.sent().filter((call) => /^(application|postgres)\./.test(call.procedure)),
        ).toEqual([]);
      }),
  );

  test.provider(
    "refuses a password that is neither Redacted nor a secret Config, without evaluating it",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const canary = "outputcanary0123456789";
        const declaration = Effect.gen(function* () {
          // A sibling the plan does not know yet keeps the database's props unresolved.
          const other = yield* Postgres("Other", dbProps({ databaseName: "other" }));
          yield* Postgres(
            "Db",
            dbProps({
              environmentId: other.environmentId as never,
              password: Output.literal(canary) as never,
            }),
          );
          return yield* boundApi();
        });
        const error = yield* failureOf(timed(stack.plan(declaration)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          alias: "Orders",
          reason: "password",
        });
        expect(error.message).toContain("password");
        yield* serializeState(stack);
        const state = yield* yield* State.State;
        const rows = yield* Effect.forEach(
          yield* state.list({ stack: stack.name, stage: stack.stage }),
          (fqn) => recorded(stack, fqn),
        );
        const trail = [JSON.stringify(error), error.message, JSON.stringify(rows)];
        for (const call of dokploy.sent()) trail.push(JSON.stringify(call.body ?? null));
        expect(trail.join("\n")).not.toContain(canary);
      }),
  );

  test.provider("binds a database whose password is a Config.Redacted read in the stack", (stack) =>
    Effect.gen(function* () {
      fresh();
      const name = "ALCHEMY_TEST_BOUND_PASSWORD";
      process.env[name] = ROTATED;
      const declaration = Effect.gen(function* () {
        const db = yield* Postgres("Db", dbProps({ password: Config.Redacted(name) as never }));
        const api = yield* boundApi();
        return { db, api };
      });
      const out = yield* timed(stack.deploy(declaration)).pipe(
        Effect.ensuring(Effect.sync(() => delete process.env[name])),
      );
      expect(rowEnv()).toContain(`${KEY}='${url(ROTATED, out.db.appName)}'`);
      // Read outside the Service, the config is not captured into its env.
      expect(rowEnv()).not.toContain(name);
      const row = yield* recorded(stack, "Api");
      expect(Redacted.isRedacted(row.bindings[0].data.password)).toBe(true);
    }),
  );

  test.provider("binds a database whose password is an Alchemy.Random's text", (stack) =>
    Effect.gen(function* () {
      fresh();
      const declaration = (password: (text: Output.Output) => unknown) =>
        Effect.gen(function* () {
          const random = yield* Alchemy.Random("DbPassword");
          const db = yield* Postgres("Db", dbProps({ password: password(random.text) as never }));
          const api = yield* boundApi();
          return { db, api };
        });

      // Derived from the Random, the value could be anything, so it is refused.
      const derived = yield* failureOf(
        timed(stack.plan(declaration((text) => Output.map(text, (value) => value)))),
      );
      expect(derived).toMatchObject({ _tag: "Dokploy.ConnectionRefused", reason: "password" });

      const out = yield* timed(stack.deploy(declaration((text) => text)));
      const random = yield* recorded(stack, "DbPassword");
      const password = Redacted.value(random.attr.text as Redacted.Redacted<string>);
      expect(password).toMatch(/^[0-9a-f]{64}$/);
      expect(rowEnv()).toContain(`${KEY}='${url(password, out.db.appName)}'`);
      const row = yield* recorded(stack, "Api");
      expect(Redacted.isRedacted(row.bindings[0].data.password)).toBe(true);
    }),
  );

  test.provider(
    "binds the password the declaration checked, whatever provider the plan reads with",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const canary = "providercanary0123456789";
        process.env.ALCHEMY_TEST_PLAN_PASSWORD = canary;
        // Redacted under the declaration's provider, a plain string under the plan's.
        const password = Config.Redacted("ALCHEMY_TEST_DECLARED_PASSWORD").pipe(
          Config.orElse(() => Config.String("ALCHEMY_TEST_PLAN_PASSWORD")),
        );
        const declaration = Effect.gen(function* () {
          // A sibling the plan does not know yet keeps the database's props unresolved.
          const other = yield* Postgres("Other", dbProps({ databaseName: "other" }));
          const db = yield* Postgres(
            "Db",
            dbProps({ environmentId: other.environmentId as never, password: password as never }),
          ).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ ALCHEMY_TEST_DECLARED_PASSWORD: PASSWORD }),
              ),
            ),
          );
          const api = yield* boundApi();
          return { db, api };
        });
        const [plan, out] = yield* Effect.all([
          timed(stack.plan(declaration)),
          timed(stack.deploy(declaration)),
        ]).pipe(Effect.ensuring(Effect.sync(() => delete process.env.ALCHEMY_TEST_PLAN_PASSWORD)));
        expect(rowEnv()).toContain(`${KEY}='${url(PASSWORD, out.db.appName)}'`);
        const api = yield* recorded(stack, "Api");
        expect(Redacted.isRedacted(api.bindings[0].data.password)).toBe(true);
        yield* serializeState(stack);
        const state = yield* yield* State.State;
        const rows = yield* Effect.forEach(
          yield* state.list({ stack: stack.name, stage: stack.stage }),
          (fqn) => recorded(stack, fqn),
        );
        const trail = [JSON.stringify(plan), JSON.stringify(rows)];
        for (const call of dokploy.sent()) trail.push(JSON.stringify(call.body ?? null));
        expect(trail.join("\n")).not.toContain(canary);
      }),
  );

  // A database whose description names the Service it is bound to.
  const cyclic = Effect.gen(function* () {
    const db = yield* Postgres("Db", dbProps({ description: (ref("Api") as any).appName }));
    const api = yield* boundApi();
    return { db, api };
  });

  test.provider("refuses a database that refers back to a new Service, before any write", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(Postgres("Db", dbProps())));
      const writes = postgres.writes().length;
      const error = yield* failureOf(timed(stack.plan(cyclic)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ConnectionRefused",
        alias: "Orders",
        reason: "cycle",
      });
      expect(service.writes()).toEqual([]);
      expect(postgres.writes().length).toBe(writes);
    }),
  );

  test.provider(
    "refuses an update that makes a bound database refer back to its Service",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* timed(stack.deploy(stackOf()));
        const count = service.writes().length;
        const writes = postgres.writes().length;
        const error = yield* failureOf(timed(stack.plan(cyclic)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          alias: "Orders",
          reason: "cycle",
        });
        // Through a resource between them too.
        const through = Effect.gen(function* () {
          const db = yield* Postgres("Db", dbProps({ description: (ref("Other") as any).appName }));
          yield* Postgres("Other", dbProps({ description: (ref("Api") as any).appName }));
          const api = yield* boundApi();
          return { db, api };
        });
        expect(yield* failureOf(timed(stack.plan(through)))).toMatchObject({ reason: "cycle" });
        // Through an Action between them, by its input or by what it captures.
        const echo = Action("Test.Echo", (input: { readonly name: string }) =>
          Effect.succeed(input.name),
        );
        const byInput = Effect.gen(function* () {
          const name = yield* echo("Echo", { name: (ref("Api") as any).appName });
          const db = yield* Postgres("Db", dbProps({ description: name as never }));
          const api = yield* boundApi();
          return { db, api };
        });
        expect(yield* failureOf(timed(stack.plan(byInput)))).toMatchObject({ reason: "cycle" });
        const captured = Action(
          "Test.Captured",
          Effect.gen(function* () {
            const name = yield* (ref("Api") as any).appName;
            return () => Effect.succeed(String(name));
          }),
        );
        const byCapture = Effect.gen(function* () {
          const name = yield* captured("Captured", {});
          const db = yield* Postgres("Db", dbProps({ description: name as never }));
          const api = yield* boundApi();
          return { db, api };
        });
        expect(yield* failureOf(timed(stack.plan(byCapture)))).toMatchObject({ reason: "cycle" });
        expect(writesSince(count)).toEqual([]);
        expect(postgres.writes().length).toBe(writes);
      }),
  );

  test.provider("creates no Service when its database fails", (stack) =>
    Effect.gen(function* () {
      fresh();
      postgres.intercepts["postgres.create"] = () =>
        refusal("postgres.create", 400, "Environment not found");
      yield* failureOf(timed(stack.deploy(stackOf())));
      expect(service.writes()).toEqual([]);
    }),
  );

  test.provider("refuses a database that publishes a port, before any application write", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* failureOf(timed(stack.deploy(stackOf({ externalPort: 15432 }))));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceBindingRefused",
        key: KEY,
        reason: "published",
      });
      expect(service.writes()).toEqual([]);
      expect(error.message).not.toContain(PASSWORD);
    }),
  );

  // Changed in Dokploy after the database's last deploy, which the database's
  // own plan does not see while its declaration is unchanged.
  const changedSince: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
    ["relabeled", { labelsSwarm: { "alchemy.owner": "someone-else" } }, "owner"],
    ["detached from the default network", { detachDokployNetwork: true }, "placement"],
    ["moved to another environment", { environmentId: "e2" }, "moved"],
    ["given another password", { databasePassword: "dashboardpassword0123" }, "password"],
    [
      "moved to another organization",
      {
        environment: {
          environmentId: "e1",
          projectId: "p1",
          project: { projectId: "p1", organizationId: "org-2" },
        },
      },
      "moved",
    ],
  ];
  for (const [since, change, reason] of changedSince) {
    test.provider(`refuses a database ${since} since, before any application write`, (stack) =>
      Effect.gen(function* () {
        fresh();
        yield* timed(stack.deploy(stackOf({}, [])));
        Object.assign([...postgres.rows.values()][0]!, change);
        const count = service.writes().length;
        const error = yield* failureOf(timed(stack.deploy(stackOf())));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", key: KEY, reason });
        expect(writesSince(count)).toEqual([]);
        expect(JSON.stringify(error) + error.message).not.toMatch(
          /dashboardpassword|canarypassword/,
        );
      }),
    );
  }

  // The database's own plan reads the row afresh and sees a port its service
  // does not publish, so its deploy refuses before the binding is checked.
  test.provider("refuses a database published a port since, before any write", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf({}, [])));
      [...postgres.rows.values()][0]!.externalPort = 15432;
      const count = service.writes().length;
      const writes = postgres.writes().length;
      const error = yield* failureOf(timed(stack.deploy(stackOf())));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabasePortUnpublished", port: 15432 });
      expect(writesSince(count)).toEqual([]);
      expect(postgres.writes().length).toBe(writes);
    }),
  );

  // A transfer to a server keeps the row's id, and the database's own plan
  // refuses it first.
  test.provider("refuses a database moved to another server since, before any write", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf({}, [])));
      [...postgres.rows.values()][0]!.serverId = "s1";
      const count = service.writes().length;
      const error = yield* failureOf(timed(stack.deploy(stackOf())));
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseNotOnServer", live: "s1" });
      expect(writesSince(count)).toEqual([]);
    }),
  );

  // Changed in what runs while the row reads as before, as after a deploy
  // that failed once Dokploy had written the row.
  const runningSince: ReadonlyArray<readonly [string, (inspect: any) => void, string]> = [
    [
      "publishes a port",
      (inspect) => {
        inspect.Spec.EndpointSpec.Ports = [
          { Protocol: "tcp", TargetPort: 5432, PublishedPort: 15432, PublishMode: "host" },
        ];
      },
      "published",
    ],
    [
      "joins another network too",
      (inspect) => inspect.Spec.TaskTemplate.Networks.push({ Target: "othernetwork" }),
      "placement",
    ],
    [
      "left the default network",
      (inspect) => {
        inspect.Spec.TaskTemplate.Networks = [{ Target: "othernetwork" }];
      },
      "placement",
    ],
  ];
  for (const [since, change, reason] of runningSince) {
    test.provider(
      `refuses a database whose service ${since}, before any application write`,
      (stack) =>
        Effect.gen(function* () {
          fresh();
          yield* timed(stack.deploy(stackOf({}, [])));
          change([...postgres.services.values()][0]!.inspect);
          const count = service.writes().length;
          const error = yield* failureOf(timed(stack.deploy(stackOf())));
          expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", key: KEY, reason });
          expect(writesSince(count)).toEqual([]);
        }),
    );
  }

  // The database's own update deploys its row again before the binding reads it.
  test.provider("binds a database whose service was gone once its deploy made it again", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf({}, [])));
      postgres.services.clear();
      const deploys = postgres.count("postgres.deploy");
      yield* timed(stack.deploy(stackOf()));
      expect(postgres.count("postgres.deploy")).toBe(deploys + 1);
      expect(postgres.services.size).toBe(1);
    }),
  );

  /** Delete the database as nuke does, with what its state row holds. */
  const nukeDatabase = (stack: ScratchStack) =>
    Effect.gen(function* () {
      const row = yield* recorded(stack, "Db");
      const provider = yield* providerOf<Postgres>("Dokploy.Postgres");
      return yield* provider.delete({
        id: "Db",
        fqn: "Db",
        instanceId: row.instanceId,
        output: row.attr,
        session: noteTaker().session,
        force: true,
        bindings: [],
      } as never);
    });

  const removes = () => dokploy.sent().filter((call) => call.procedure === "postgres.remove");

  test.provider("nukes no database while a Service remains on the target", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      const error = yield* failureOf(nukeDatabase(stack));
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseServicesRemain",
        applicationIds: [[...service.rows.keys()][0]],
      });
      expect(removes()).toEqual([]);
      expect(postgres.rows.size).toBe(1);
    }),
  );

  test.provider("nukes no database while the Services cannot be read", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      service.intercepts["application.one"] = () => refusal("application.one", 400, "down");
      const error = yield* failureOf(nukeDatabase(stack));
      expect(error._tag).toBe("Dokploy.RequestFailed");
      expect(removes()).toEqual([]);
      expect(postgres.rows.size).toBe(1);
    }),
  );

  test.provider("nukes no database when the API key may see only some Services", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      // A member's key: Dokploy answers, but leaves out what it was not given.
      service.intercepts["user.get"] = () => ok({ organizationId: "org-1", role: "member" });
      service.intercepts["project.one"] = () =>
        ok({ environments: [{ environmentId: "e1", applications: [] }] });
      const error = yield* failureOf(nukeDatabase(stack));
      expect(error).toMatchObject({ _tag: "Dokploy.ReferenceInventoryIncomplete", reason: "role" });
      expect(removes()).toEqual([]);
      expect(postgres.rows.size).toBe(1);
    }),
  );

  test.provider("nukes a database once no Service remains", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      yield* timed(stack.deploy(Postgres("Db", dbProps())));
      expect(service.rows.size).toBe(0);
      yield* nukeDatabase(stack);
      expect(removes()).toHaveLength(1);
      expect(postgres.rows.size).toBe(0);
    }),
  );

  test.provider("destroys the Service before its database", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      const before = dokploy.sent().length;
      yield* timed(stack.destroy());
      const sent = dokploy
        .sent()
        .slice(before)
        .map((call) => call.procedure);
      expect(sent.indexOf("application.delete")).toBeGreaterThanOrEqual(0);
      expect(sent.indexOf("application.delete")).toBeLessThan(sent.indexOf("postgres.remove"));
    }),
  );

  test.provider("keeps the password Redacted through a serialized state store", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(stackOf()));
      yield* serializeState(stack);
      const row = yield* recorded(stack, "Api");
      expect(Redacted.isRedacted(row.bindings[0].data.password)).toBe(true);
      expect(((yield* timed(stack.plan(stackOf()))) as any).resources.Api.action).toBe("noop");
      yield* timed(stack.deploy(stackOf({ password: Redacted.make(ROTATED) })));
      expect(rowEnv()).toContain(ROTATED);
    }),
  );

  test.provider(
    "recovers from a failed rollout of a rotation when the password is set back",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const first = yield* timed(stack.deploy(stackOf()));
        service.state.next = "build-fails";
        const error = yield* failureOf(
          timed(stack.deploy(stackOf({ password: Redacted.make(ROTATED) }))),
        );
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBuildFailed" });
        expect(JSON.stringify(error) + error.message).not.toContain(ROTATED);
        const count = service.writes().length;
        yield* timed(stack.deploy(stackOf()));
        expect(writesSince(count)).toEqual(["application.update", "upload"]);
        expect(rowEnv()).toContain(`${KEY}='${url(PASSWORD, first.db.appName)}'`);
        expect(rowEnv()).not.toContain(ROTATED);
      }),
  );

  test.provider("leaves the password only in the requests that carry it", (stack) =>
    Effect.gen(function* () {
      fresh();
      const { logger, logged } = recordingLogger();
      const traced = recordingTracer();
      const debug = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.withTracer(traced.tracer),
          Effect.provide(
            Layer.mergeAll(
              Logger.layer([logger]),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
      const plan = yield* debug(timed(stack.plan(stackOf())));
      yield* debug(timed(stack.deploy(stackOf())));
      const rotated = stackOf({ password: Redacted.make(ROTATED) });
      const rotation = yield* debug(timed(stack.plan(rotated)));
      yield* debug(timed(stack.deploy(rotated)));
      const api = yield* recorded(stack, "Api");
      const trail = [
        JSON.stringify(plan),
        JSON.stringify(rotation),
        JSON.stringify(api.attr),
        ...logged,
        ...traced.spans.map(exportedWithValue),
      ].join("\n");
      for (const secret of [PASSWORD, ROTATED]) {
        expect(trail).not.toContain(secret);
        // Only the application env and the database's own password requests carry it.
        const carriers = dokploy
          .sent()
          .filter((call) => JSON.stringify(call.body ?? null).includes(secret))
          .map((call) => call.procedure);
        expect(new Set(carriers)).toEqual(
          new Set(
            secret === PASSWORD
              ? ["postgres.create", "application.update"]
              : ["postgres.changePassword", "application.update"],
          ),
        );
      }
    }),
  );
});
