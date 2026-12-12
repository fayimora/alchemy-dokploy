import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { ref } from "alchemy/Ref";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Cause, Clock, Effect, Fiber, Layer, Redacted } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { LOCAL } from "../src/api/docker.ts";
import { ConnectMongo, ConnectMongoLive } from "../src/ConnectMongo.ts";
import { ConnectMySQL, ConnectMySQLLive } from "../src/ConnectMySQL.ts";
import { ConnectRedis, ConnectRedisLive } from "../src/ConnectRedis.ts";
import type { DatabaseBinding } from "../src/internal/Connect.ts";
import { bindingEnv, checkBoundDatabases, connectionUrl } from "../src/internal/ServiceBindings.ts";
import { Target } from "../src/internal/Target.ts";
import { Mongo, MongoProvider } from "../src/Mongo.ts";
import { MySQL, MySQLProvider } from "../src/MySQL.ts";
import { Providers } from "../src/Providers.ts";
import { Redis, RedisProvider } from "../src/Redis.ts";
import { Service, ServiceResource } from "../src/Service.ts";
import {
  ServicePlanBuildLive,
  ServiceProvider,
  ServiceRolloutReads,
} from "../src/ServiceProvider.ts";
import { combinedDokploy } from "./fakeBindings.ts";
import { fakeDatabase } from "./fakeDatabase.ts";
import { fakeService } from "./fakeService.ts";
import { providerOf } from "./providerHarness.ts";
import { stamp } from "./recordingDokploy.ts";

// The URL each database binding gives a Service, the checks the Service
// provider runs on its bindings, and ConnectMySQL, ConnectMongo and
// ConnectRedis driven by the Alchemy engine against fake Dokploys.

vi.setConfig({ testTimeout: 60_000 });

const RESERVED = "a@b:c/d%e#f?g&h=i +j";

describe("connectionUrl", () => {
  it("encodes each part on its own", () => {
    const parts = { host: "db-host", user: RESERVED, password: RESERVED, database: RESERVED };
    const encoded = encodeURIComponent(RESERVED);
    const urls = {
      postgres: `postgresql://${encoded}:${encoded}@db-host:5432/${encoded}`,
      mysql: `mysql://${encoded}:${encoded}@db-host:3306/${encoded}`,
      mongo: `mongodb://${encoded}:${encoded}@db-host:27017/?authSource=admin&directConnection=true`,
      redis: `redis://default:${encoded}@db-host:6379`,
    };
    for (const [engine, expected] of Object.entries(urls)) {
      const url = connectionUrl(engine as keyof typeof urls, parts);
      expect(Redacted.isRedacted(url)).toBe(true);
      expect(Redacted.value(url)).toBe(expected);
      const parsed = new URL(Redacted.value(url));
      expect(decodeURIComponent(parsed.password)).toBe(RESERVED);
      expect(parsed.hostname).toBe("db-host");
      if (engine !== "redis") expect(decodeURIComponent(parsed.username)).toBe(RESERVED);
      if (engine === "postgres" || engine === "mysql") {
        expect(decodeURIComponent(parsed.pathname.slice(1))).toBe(RESERVED);
      }
    }
  });
});

const PASSWORD = "bindingcanary0123456789";

const binding = (change: Partial<Record<keyof DatabaseBinding, unknown>> = {}) => ({
  sid: "binding",
  data: {
    engine: "postgres",
    alias: "Orders",
    key: "DOKPLOY_POSTGRES_ORDERS_URL",
    fqn: "Db",
    databaseId: "pg1",
    target: stamp,
    environmentId: "e1",
    claimed: true,
    adopted: false,
    host: "db-abc123",
    port: 5432,
    databaseName: "app",
    databaseUser: "app",
    externalPort: null,
    passwordRevision: "r1",
    password: Redacted.make(PASSWORD),
    ...change,
  },
});

describe("bindingEnv", () => {
  it.effect("gives one URL per binding by its key", () =>
    Effect.gen(function* () {
      const env = yield* bindingEnv([binding()]);
      expect(Object.keys(env)).toEqual(["DOKPLOY_POSTGRES_ORDERS_URL"]);
      expect(Redacted.value(env.DOKPLOY_POSTGRES_ORDERS_URL as Redacted.Redacted<string>)).toBe(
        `postgresql://app:${PASSWORD}@db-abc123:5432/app`,
      );
      expect(yield* bindingEnv([])).toEqual({});
    }),
  );

  it.effect("refuses a binding it cannot use, by key and field only", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Parameters<typeof binding>[0], string, string?]> = [
        [{ passwordRevision: undefined }, "revision"],
        [{ passwordRevision: "" }, "revision"],
        [{ adopted: true }, "unmanaged"],
        [{ claimed: false }, "unmanaged"],
        [{ externalPort: 15432 }, "published"],
        [{ password: PASSWORD }, "field", "password"],
        [{ password: Redacted.make("") }, "field", "password"],
        [{ host: "Db_Host" }, "field", "host"],
        [{ host: "db-host:5432" }, "field", "host"],
        [{ port: 5433 }, "field", "port"],
        [{ databaseName: "" }, "field", "databaseName"],
        [{ databaseUser: undefined }, "field", "databaseUser"],
        [{ key: "DOKPLOY_POSTGRES_OTHER_URL" }, "field", "alias"],
        [{ engine: "mariadb" }, "field", "engine"],
        [{ databaseId: undefined }, "field", "databaseId"],
      ];
      for (const [change, reason, field] of cases) {
        const error = yield* Effect.flip(bindingEnv([binding(change)]));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason });
        if (field !== undefined) expect(error).toMatchObject({ field });
        expect(error.message + JSON.stringify(error)).not.toContain(PASSWORD);
      }
    }),
  );

  it.effect("refuses two bindings with one key", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        bindingEnv([binding(), { ...binding({ databaseId: "pg2" }), sid: "other" }]),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceEnvRefused",
        key: "DOKPLOY_POSTGRES_ORDERS_URL",
        reason: "duplicate",
      });
    }),
  );
});

describe("checkBoundDatabases", () => {
  const service = fakeService();
  const postgres = fakeDatabase("postgres");
  const dokploy = combinedDokploy(service, { postgres });
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(Target.layer),
      Effect.provide(dokploy.layer),
      Effect.provideService(Stack, { name: "s" } as never),
      Effect.provideService(Stage, "test"),
    ) as Effect.Effect<A, E>;

  it.effect("refuses a database on another target before reading it", () =>
    Effect.gen(function* () {
      dokploy.reset();
      for (const target of [
        { ...stamp, organizationId: "org-2" },
        { ...stamp, instanceId: "instance-2" },
        { ...stamp, origin: "https://other.test" },
      ]) {
        const error = yield* Effect.flip(run(checkBoundDatabases([binding({ target })], LOCAL)));
        expect(error).toMatchObject({ _tag: "Dokploy.TargetMismatch" });
      }
      expect(dokploy.sent().filter((call) => call.procedure.startsWith("postgres."))).toEqual([]);
    }),
  );

  it.effect("refuses a database that is gone", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(run(checkBoundDatabases([binding()], LOCAL)));
      expect(error).toMatchObject({
        _tag: "Dokploy.ServiceBindingRefused",
        reason: "placement",
      });
    }),
  );
});

describe("ConnectMySQL, ConnectMongo and ConnectRedis with the engine", () => {
  const service = fakeService();
  const mysql = fakeDatabase("mysql");
  const mongo = fakeDatabase("mongo");
  const redis = fakeDatabase("redis");
  const dokploy = combinedDokploy(service, { mysql, mongo, redis });
  const providers = Layer.effect(
    Providers,
    Provider.collection([ServiceResource, MySQL, Mongo, Redis]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(ServiceProvider(), MySQLProvider(), MongoProvider(), RedisProvider()),
    ),
    Layer.merge(ServicePlanBuildLive),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
    Layer.provideMerge(Layer.succeed(ServiceRolloutReads, service.readsOn)),
    Layer.provide(NodeServices.layer),
  );
  const { test } = Test.make({ providers: providers as never });

  it.effect("nukes a Service before any database it can bind", () =>
    Effect.gen(function* () {
      const provider = yield* providerOf("Dokploy.Service");
      expect(provider.nuke?.dependsOn).toEqual(
        expect.arrayContaining([
          "Dokploy.Postgres",
          "Dokploy.MySQL",
          "Dokploy.Mongo",
          "Dokploy.Redis",
        ]),
      );
    }).pipe(
      Effect.provide(providers),
      Effect.provideService(Stack, { name: "s" } as never),
      Effect.provideService(Stage, "test"),
    ),
  );

  let clockAt = 0;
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

  const MAIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures/runtime-bundle/service.ts");
  const ROOT = "rootcanary0123456789";
  const secret = (name: string) => Redacted.make(`${name}canary0123456789`);

  const declare = Effect.gen(function* () {
    const common = { environmentId: "e1", settle: "10 millis" as const };
    const my = yield* MySQL("My", {
      ...common,
      image: "mysql:8.4.3",
      databaseName: "shop",
      databaseUser: "shopper",
      password: secret("mysql"),
      rootPassword: Redacted.make(ROOT),
    });
    const mo = yield* Mongo("Mo", {
      ...common,
      image: "mongo:8.0.12",
      databaseUser: "reader",
      password: secret("mongo"),
    });
    const rd = yield* Redis("Rd", {
      ...common,
      image: "redis:7.4.2-alpine",
      password: secret("redis"),
    });
    class Api extends Service<Api>()(
      "Api",
      { environmentId: "e1", main: MAIN },
      Effect.gen(function* () {
        yield* ConnectMySQL("Shop", () => ref<MySQL>("My"));
        yield* ConnectMongo("Docs", () => ref<Mongo>("Mo"));
        yield* ConnectRedis("Cache", () => ref<Redis>("Rd"));
        return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
      }).pipe(Effect.provide(Layer.mergeAll(ConnectMySQLLive, ConnectMongoLive, ConnectRedisLive))),
    ) {}
    const api = yield* Api;
    return { my, mo, rd, api };
  });

  test.provider("puts each engine's URL in the env, with the application user", (stack) =>
    Effect.gen(function* () {
      const out = yield* timed(stack.deploy(declare));
      const env = String([...service.rows.values()][0]!.env);
      expect(env).toContain(
        `DOKPLOY_MYSQL_SHOP_URL='mysql://shopper:mysqlcanary0123456789@${out.my.appName}:3306/shop'`,
      );
      expect(env).toContain(
        `DOKPLOY_MONGO_DOCS_URL='mongodb://reader:mongocanary0123456789@${out.mo.appName}:27017/?authSource=admin&directConnection=true'`,
      );
      expect(env).toContain(
        `DOKPLOY_REDIS_CACHE_URL='redis://default:rediscanary0123456789@${out.rd.appName}:6379'`,
      );
      expect(env).not.toContain(ROOT);
      expect(service.uploads.length).toBe(1);

      const plan: any = yield* timed(stack.plan(declare));
      expect(plan.resources.Api.action).toBe("noop");

      const before = dokploy.sent().length;
      yield* timed(stack.destroy());
      const sent = dokploy
        .sent()
        .slice(before)
        .map((call) => call.procedure);
      expect(sent).toContain("application.delete");
      for (const engine of ["mysql", "mongo", "redis"]) {
        expect(sent).toContain(`${engine}.remove`);
        expect(sent.indexOf("application.delete")).toBeLessThan(sent.indexOf(`${engine}.remove`));
      }
    }),
  );

  // A Service on the Dokploy server cannot reach a database on a remote
  // server by its host name.
  const onServer = {
    ConnectMySQL: Effect.gen(function* () {
      yield* MySQL("Db", {
        environmentId: "e1",
        serverId: "srv-1",
        image: "mysql:8.4.3",
        databaseName: "shop",
        databaseUser: "shopper",
        password: secret("mysql"),
        rootPassword: Redacted.make(ROOT),
      });
      return Effect.provide(
        ConnectMySQL("Db", () => ref<MySQL>("Db")),
        ConnectMySQLLive,
      ) as Effect.Effect<unknown>;
    }),
    ConnectMongo: Effect.gen(function* () {
      yield* Mongo("Db", {
        environmentId: "e1",
        serverId: "srv-1",
        image: "mongo:8.0.12",
        databaseUser: "reader",
        password: secret("mongo"),
      });
      return Effect.provide(
        ConnectMongo("Db", () => ref<Mongo>("Db")),
        ConnectMongoLive,
      ) as Effect.Effect<unknown>;
    }),
    ConnectRedis: Effect.gen(function* () {
      yield* Redis("Db", {
        environmentId: "e1",
        serverId: "srv-1",
        image: "redis:7.4.2-alpine",
        password: secret("redis"),
      });
      return Effect.provide(
        ConnectRedis("Db", () => ref<Redis>("Db")),
        ConnectRedisLive,
      ) as Effect.Effect<unknown>;
    }),
  };
  for (const [name, declaration] of Object.entries(onServer)) {
    test.provider(`${name} refuses a database on a remote server, before any write`, (stack) =>
      Effect.gen(function* () {
        const before = dokploy.sent().length;
        const exit = yield* Effect.exit(
          timed(
            stack.plan(
              Effect.gen(function* () {
                const connect = yield* declaration;
                class Api extends Service<Api>()(
                  "Api",
                  { environmentId: "e1", main: MAIN },
                  Effect.gen(function* () {
                    yield* connect;
                    return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
                  }),
                ) {}
                return yield* Api;
              }),
            ),
          ),
        );
        const error = exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined;
        expect(error).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          binding: name,
          reason: "server",
          sides: "database-on-server",
        });
        expect((error as Error).message).not.toContain("srv-1");
        expect(
          dokploy
            .sent()
            .slice(before)
            .filter((call) => /\.(create|update|deploy|remove)$/.test(call.procedure)),
        ).toEqual([]);
      }),
    );
  }

  test.provider(
    "refuses a Service on a server bound to a database on the Dokploy server, before it writes",
    (stack) =>
      Effect.gen(function* () {
        const before = dokploy.sent().length;
        const exit = yield* Effect.exit(
          timed(
            stack.deploy(
              Effect.gen(function* () {
                yield* Redis("Rd", {
                  environmentId: "e1",
                  image: "redis:7.4.2-alpine",
                  password: secret("redis"),
                  settle: "10 millis",
                });
                class Api extends Service<Api>()(
                  "Api",
                  { environmentId: "e1", main: MAIN, serverId: "srv-1" },
                  Effect.gen(function* () {
                    yield* ConnectRedis("Cache", () => ref<Redis>("Rd"));
                    return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
                  }).pipe(Effect.provide(ConnectRedisLive)),
                ) {}
                return yield* Api;
              }),
            ),
          ),
        );
        expect(exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          binding: "ConnectRedis",
          alias: "Cache",
          reason: "server",
          sides: "service-on-server",
        });
        expect(
          dokploy
            .sent()
            .slice(before)
            .filter((call) => /^application\./.test(call.procedure)),
        ).toEqual([]);
        yield* timed(stack.destroy());
      }),
  );

  test.provider("refuses a ref to another engine's database", (stack) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        timed(
          stack.plan(
            Effect.gen(function* () {
              yield* Redis("Rd", {
                environmentId: "e1",
                image: "redis:7.4.2-alpine",
                password: secret("redis"),
              });
              class Api extends Service<Api>()(
                "Api",
                { environmentId: "e1", main: MAIN },
                Effect.gen(function* () {
                  yield* ConnectMySQL("Shop", () => ref<MySQL>("Rd"));
                  return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
                }).pipe(Effect.provide(ConnectMySQLLive)),
              ) {}
              return yield* Api;
            }),
          ),
        ),
      );
      expect(exit._tag === "Failure" ? Cause.squash(exit.cause) : undefined).toMatchObject({
        _tag: "Dokploy.ConnectionRefused",
        binding: "ConnectMySQL",
        reason: "type",
      });
    }),
  );
});
