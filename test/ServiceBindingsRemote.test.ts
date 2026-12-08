import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Test from "@alchemy.run/test/Vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { ref } from "alchemy/Ref";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as State from "alchemy/State";
import { Cause, Clock, Effect, Fiber, Layer, Redacted } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { LOCAL, onServer } from "../src/api/docker.ts";
import { ConnectMongo, ConnectMongoLive } from "../src/ConnectMongo.ts";
import { ConnectMySQL, ConnectMySQLLive } from "../src/ConnectMySQL.ts";
import { ConnectPostgres, ConnectPostgresLive } from "../src/ConnectPostgres.ts";
import { ConnectRedis, ConnectRedisLive } from "../src/ConnectRedis.ts";
import { serverSides, type DatabaseBinding } from "../src/internal/Connect.ts";
import { bindingEnv, checkBoundDatabases } from "../src/internal/ServiceBindings.ts";
import { Target } from "../src/internal/Target.ts";
import { MARKER_LABEL, workloadMarker } from "../src/internal/WorkloadMarker.ts";
import { Mongo, MongoProvider } from "../src/Mongo.ts";
import { MySQL, MySQLProvider } from "../src/MySQL.ts";
import { Postgres, PostgresProvider } from "../src/Postgres.ts";
import { Providers } from "../src/Providers.ts";
import { Redis, RedisProvider } from "../src/Redis.ts";
import { Service, ServiceResource } from "../src/Service.ts";
import {
  ServicePlanBuildLive,
  ServiceProvider,
  ServiceRolloutReads,
} from "../src/ServiceProvider.ts";
import { combinedDokploy } from "./fakeBindings.ts";
import { databaseRow, fakeDatabase } from "./fakeDatabase.ts";
import { refusal } from "./fakeDokploy.ts";
import { fakeService, NODE, SERVER } from "./fakeService.ts";
import { ok, stamp } from "./recordingDokploy.ts";

// The database bindings of a Service on a remote server, against a fake
// Dokploy whose Docker reads go to the server they name: a Service reaches
// a database by its host name only on its own server's Swarm, so a binding
// across two servers, or between a server and the Dokploy server, is
// refused before any write.

// Every plan and deploy bundles the fixture, which a busy machine makes slow.
vi.setConfig({ testTimeout: 60_000 });

const PASSWORD = "bindingcanary0123456789";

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

describe("serverSides", () => {
  it("names where each declaration runs when both are known and differ", () => {
    expect(serverSides(SERVER, undefined)).toBe("database-on-server");
    expect(serverSides(undefined, SERVER)).toBe("service-on-server");
    expect(serverSides(SERVER, "srv-2")).toBe("different-servers");
    expect(serverSides(Output.literal(SERVER), undefined)).toBe("database-on-server");
    expect(serverSides(undefined, Output.literal("srv-2"))).toBe("service-on-server");
  });

  it("leaves to the deploy what agrees or is not known yet", () => {
    expect(serverSides(undefined, undefined)).toBeUndefined();
    expect(serverSides(SERVER, SERVER)).toBeUndefined();
    expect(serverSides(SERVER, Output.literal(SERVER))).toBeUndefined();
    // Known only once the plan resolves it.
    const unknown = Output.map(Output.literal(SERVER), (id) => id);
    expect(serverSides(unknown, undefined)).toBeUndefined();
    expect(serverSides(undefined, unknown)).toBeUndefined();
    expect(serverSides(unknown, "srv-2")).toBeUndefined();
  });
});

/** A binding of the Postgres `pg1` on {@link SERVER}, as the plan resolves it. */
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
    serverId: SERVER,
    nodeId: NODE,
    databaseName: "app",
    databaseUser: "app",
    externalPort: null,
    passwordRevision: "r1",
    password: Redacted.make(PASSWORD),
    ...change,
  },
});

describe("bindingEnv with a server", () => {
  it.effect("refuses a server or node that is not an id", () =>
    Effect.gen(function* () {
      for (const [change, field] of [
        [{ serverId: "" }, "serverId"],
        [{ serverId: 7 }, "serverId"],
        [{ nodeId: "" }, "nodeId"],
        [{ nodeId: null }, "nodeId"],
      ] as const) {
        const error = yield* Effect.flip(bindingEnv([binding(change)]));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceBindingRefused",
          reason: "field",
          field,
        });
      }
      // A database on the Dokploy server records neither.
      yield* bindingEnv([binding({ serverId: undefined, nodeId: undefined })]);
      yield* bindingEnv([binding({ serverId: null, nodeId: undefined })]);
    }),
  );
});

describe("checkBoundDatabases on a server", () => {
  const service = fakeService();
  const postgres = fakeDatabase("postgres");
  const dokploy = combinedDokploy(service, { postgres });
  const placement = onServer(SERVER, NODE);
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    timed(
      effect.pipe(
        Effect.provide(Target.layer),
        Effect.provide(dokploy.layer),
        Effect.provideService(Stack, { name: "s" } as never),
        Effect.provideService(Stage, "test"),
      ),
    ) as Effect.Effect<A, E>;

  /** Script what the server's next node reads answer: node ids, or `undefined` for a failure. */
  const nodeReads = (...answers: Array<ReadonlyArray<string> | undefined>) =>
    Object.assign(service.remote, { cluster: answers });

  /** Whether anything of the database was read: its row or its Docker. */
  const readAny = () =>
    postgres.sent.length > 0 || service.asked.some((call) => !/getNodes$/.test(call.procedure));

  /** `pg1` as this stack created it, deployed on `serverId`. */
  const seed = (serverId: string | null, change: Record<string, unknown> = {}) => {
    service.reset();
    postgres.reset();
    dokploy.reset();
    nodeReads();
    postgres.addServer(SERVER);
    const row = databaseRow("postgres", {
      postgresId: "pg1",
      appName: "db-abc123",
      databaseName: "app",
      databaseUser: "app",
      databasePassword: PASSWORD,
      serverId,
      labelsSwarm: {
        [MARKER_LABEL]: workloadMarker(
          { stack: "s", stage: "test", logicalId: "Db" },
          "created",
          "pg1",
        ),
      },
      ...change,
    });
    postgres.rows.set("pg1", row);
    postgres.deploy(row);
    return row;
  };

  /** The Docker reads sent anywhere but {@link SERVER}. */
  const elsewhere = () => [
    ...postgres.asked.filter((call) => call.serverId !== SERVER),
    ...service.asked.filter((call) => call.serverId !== SERVER),
  ];

  const check = (change: Parameters<typeof binding>[0] = {}) =>
    run(checkBoundDatabases([binding(change)], placement));

  it.effect("passes a database on the Service's server and node, reading Docker only there", () =>
    Effect.gen(function* () {
      seed(SERVER);
      yield* check();
      const asked = postgres.asked.map((call) => call.serverId);
      expect(asked.length).toBeGreaterThan(0);
      expect(new Set(asked)).toEqual(new Set([SERVER]));
      expect(elsewhere()).toEqual([]);
      // The node is read before and after the Docker reads.
      const procedures = dokploy.sent().map((call) => call.procedure);
      const nodeReads = procedures.flatMap((procedure, index) =>
        procedure === "cluster.getNodes" ? [index] : [],
      );
      const dockerReads = procedures.flatMap((procedure, index) =>
        /^docker\./.test(procedure) ? [index] : [],
      );
      expect(nodeReads.length).toBeGreaterThanOrEqual(2);
      expect(nodeReads[0]!).toBeLessThan(dockerReads[0]!);
      expect(nodeReads.at(-1)!).toBeGreaterThan(dockerReads.at(-1)!);
    }),
  );

  it.effect("refuses a database recorded on the Dokploy server, before reading it", () =>
    Effect.gen(function* () {
      seed(SERVER);
      for (const change of [{ serverId: undefined, nodeId: undefined }, { serverId: null }]) {
        const error = yield* Effect.flip(check(change));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "placement" });
      }
      expect(readAny()).toBe(false);
    }),
  );

  it.effect("refuses a database whose row runs on the Dokploy server or another server", () =>
    Effect.gen(function* () {
      for (const live of [null, "srv-2"]) {
        seed(live);
        const error = yield* Effect.flip(check());
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "placement" });
        expect(postgres.asked).toEqual([]);
      }
    }),
  );

  it.effect("refuses a database on the server that recorded another node, before reading it", () =>
    Effect.gen(function* () {
      seed(SERVER);
      for (const nodeId of ["node-other", undefined]) {
        const error = yield* Effect.flip(check({ nodeId }));
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "placement" });
      }
      expect(readAny()).toBe(false);
    }),
  );

  it.effect("refuses, for a Service on the Dokploy server, a database on a server", () =>
    Effect.gen(function* () {
      seed(SERVER);
      const recorded = yield* Effect.flip(run(checkBoundDatabases([binding()], LOCAL)));
      expect(recorded).toMatchObject({ reason: "placement" });
      // Recorded on the Dokploy server, moved to the server since.
      const moved = yield* Effect.flip(
        run(checkBoundDatabases([binding({ serverId: undefined, nodeId: undefined })], LOCAL)),
      );
      expect(moved).toMatchObject({ reason: "placement" });
      expect(postgres.asked).toEqual([]);
      // Recorded on the server, moved to the Dokploy server since.
      seed(null);
      const back = yield* Effect.flip(run(checkBoundDatabases([binding()], LOCAL)));
      expect(back).toMatchObject({ reason: "placement" });
      expect(postgres.sent).toEqual([]);
    }),
  );

  it.effect("fails, never passes, while the server's node cannot be read", () =>
    Effect.gen(function* () {
      seed(SERVER);
      service.remote.up = false;
      postgres.servers.get(SERVER)!.up = false;
      const error = yield* Effect.flip(check());
      expect(error._tag).not.toBe("Dokploy.ServiceBindingRefused");
      expect(postgres.asked).toEqual([]);
      expect(service.asked.filter((call) => !/getNodes$/.test(call.procedure))).toEqual([]);
    }),
  );

  it.effect("fails when the node read after the Docker reads is another machine's", () =>
    Effect.gen(function* () {
      seed(SERVER);
      nodeReads([NODE], ["node-other"]);
      const error = yield* Effect.flip(check());
      expect(error).toMatchObject({
        _tag: "Dokploy.WorkloadServerUnusable",
        reason: "node-changed",
      });
      expect(postgres.asked.length).toBeGreaterThan(0);
    }),
  );

  it.effect("fails when the node read after the Docker reads fails", () =>
    Effect.gen(function* () {
      seed(SERVER);
      // Every read after the first fails, retries included.
      nodeReads([NODE], ...Array.from({ length: 20 }, () => undefined));
      const error = yield* Effect.flip(check());
      expect(error._tag).not.toBe("Dokploy.ServiceBindingRefused");
      expect(postgres.asked.length).toBeGreaterThan(0);
    }),
  );

  it.effect("refuses a database the server's Docker shows gone", () =>
    Effect.gen(function* () {
      seed(SERVER);
      postgres.services.clear();
      const error = yield* Effect.flip(check());
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "placement" });
    }),
  );

  it.effect("fails unverified, never placement, for a service Docker cannot show gone", () =>
    Effect.gen(function* () {
      seed(SERVER);
      postgres.services.clear();
      // The node read that opens the proof of absence fails.
      nodeReads([NODE], undefined);
      const error = yield* Effect.flip(check());
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "unverified" });
    }),
  );

  it.effect("fails unverified when the server's Docker does not show its default network", () =>
    Effect.gen(function* () {
      seed(SERVER);
      postgres.intercepts["docker.getConfig"] = (_body, url, answer) =>
        url.searchParams.get("containerId") === "dokploy-network" ? ok({}) : answer();
      const error = yield* Effect.flip(check());
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "unverified" });
    }),
  );

  it.effect("fails with the read's own error when a Docker read of the service fails", () =>
    Effect.gen(function* () {
      seed(SERVER);
      postgres.intercepts["docker.getConfig"] = (_body, url, answer) =>
        url.searchParams.get("containerId") === "dokploy-network"
          ? answer()
          : refusal("docker.getConfig", 400, "Bad request");
      const error = yield* Effect.flip(check());
      expect(error._tag).not.toBe("Dokploy.ServiceBindingRefused");
      // The node was read again before the failure was reported.
      expect(dokploy.sent().filter((call) => call.procedure === "cluster.getNodes")).toHaveLength(
        2,
      );
    }),
  );

  // What the Docker reads show counts only once the node read after them
  // agrees: a refusal could otherwise name another machine's service.
  // Each case scripts the node reads before the closing one: the proof of
  // absence reads the node twice of its own.
  const negatives: ReadonlyArray<
    readonly [string, () => void, ReadonlyArray<ReadonlyArray<string> | undefined>]
  > = [
    [
      "publishes a port",
      () => {
        postgres.services.get("db-abc123")!.inspect.Spec.EndpointSpec.Ports = [
          { Protocol: "tcp", TargetPort: 5432, PublishedPort: 15432, PublishMode: "host" },
        ];
      },
      [[NODE]],
    ],
    [
      "joins another network",
      () => {
        postgres.services
          .get("db-abc123")!
          .inspect.Spec.TaskTemplate.Networks.push({ Target: "othernetwork" });
      },
      [[NODE]],
    ],
    ["is shown gone", () => postgres.services.clear(), [[NODE], [NODE], [NODE]]],
    ["cannot be shown gone", () => postgres.services.clear(), [[NODE], undefined]],
    [
      "cannot be read",
      () => {
        postgres.intercepts["docker.getConfig"] = () =>
          refusal("docker.getConfig", 400, "Bad request");
      },
      [[NODE]],
    ],
  ];
  for (const [what, change, before] of negatives) {
    it.effect(
      `fails on the node change, not on a service that ${what}, when the node changed`,
      () =>
        Effect.gen(function* () {
          seed(SERVER);
          change();
          nodeReads(...before, ["node-other"]);
          const error = yield* Effect.flip(check());
          expect(error).toMatchObject({
            _tag: "Dokploy.WorkloadServerUnusable",
            reason: "node-changed",
          });
        }),
    );
  }

  it.effect("refuses a database whose service on the server publishes a port", () =>
    Effect.gen(function* () {
      seed(SERVER);
      postgres.services.get("db-abc123")!.inspect.Spec.EndpointSpec.Ports = [
        { Protocol: "tcp", TargetPort: 5432, PublishedPort: 15432, PublishMode: "host" },
      ];
      const error = yield* Effect.flip(check());
      expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "published" });
    }),
  );

  it.effect("refuses a database whose service on the server joins another network", () =>
    Effect.gen(function* () {
      for (const networks of [
        [{ Target: "othernetwork" }],
        [{ Target: "othernetwork" }, { Target: "dokploy-network-id" }],
      ]) {
        seed(SERVER);
        const inspect = postgres.services.get("db-abc123")!.inspect;
        inspect.Spec.TaskTemplate.Networks = [...inspect.Spec.TaskTemplate.Networks, ...networks];
        const error = yield* Effect.flip(check());
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason: "placement" });
      }
    }),
  );

  it.effect("refuses on a server what it refuses on the Dokploy server", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
        [{ labelsSwarm: { [MARKER_LABEL]: "someone-else" } }, "owner"],
        [{ databasePassword: "dashboardpassword0123" }, "password"],
        [{ externalPort: 15432 }, "published"],
        [{ appName: "db-other1" }, "field"],
        [{ environmentId: "e2" }, "moved"],
      ];
      for (const [change, reason] of cases) {
        seed(SERVER, change);
        const error = yield* Effect.flip(check());
        expect(error).toMatchObject({ _tag: "Dokploy.ServiceBindingRefused", reason });
        expect(error.message + JSON.stringify(error)).not.toMatch(/dashboardpassword|canary/);
      }
      seed(SERVER);
      const stale = yield* Effect.flip(check({ passwordRevision: undefined }));
      expect(stale).toMatchObject({ reason: "revision" });
    }),
  );
});

describe("every binding of a Service on a server, with the engine", () => {
  const service = fakeService();
  const postgres = fakeDatabase("postgres");
  const mysql = fakeDatabase("mysql");
  const mongo = fakeDatabase("mongo");
  const redis = fakeDatabase("redis");
  const databases = { postgres, mysql, mongo, redis };
  const dokploy = combinedDokploy(service, databases);
  const providers = Layer.effect(
    Providers,
    Provider.collection([ServiceResource, Postgres, MySQL, Mongo, Redis]),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        ServiceProvider(),
        PostgresProvider(),
        MySQLProvider(),
        MongoProvider(),
        RedisProvider(),
      ),
    ),
    Layer.merge(ServicePlanBuildLive),
    Layer.provideMerge(Target.layer),
    Layer.provideMerge(dokploy.layer),
    Layer.provideMerge(Layer.succeed(ServiceRolloutReads, service.readsOn)),
    Layer.provide(NodeServices.layer),
  );
  const { test } = Test.make({ providers: providers as never });

  const failureOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.map(Effect.exit(effect), (exit) =>
      exit._tag === "Failure" ? (Cause.squash(exit.cause) as any) : undefined,
    );

  const fresh = () => {
    service.reset();
    dokploy.reset();
    for (const fake of Object.values(databases)) {
      fake.reset();
      fake.addServer(SERVER);
    }
  };

  const MAIN = join(dirname(fileURLToPath(import.meta.url)), "fixtures/runtime-bundle/service.ts");
  const secret = (name: string) => Redacted.make(`${name}canary0123456789`);

  type Engine = "postgres" | "mysql" | "mongo" | "redis";
  type Where = string | Output.Output<string> | undefined;

  /** The database `Db` of `engine`, on `serverId`. */
  const database = (engine: Engine, serverId: Where) => {
    const common = {
      environmentId: "e1",
      settle: "10 millis" as const,
      ...(serverId === undefined ? {} : { serverId: serverId as string }),
    };
    switch (engine) {
      case "postgres":
        return Postgres("Db", {
          ...common,
          image: "postgres:17.5-alpine",
          databaseName: "app",
          databaseUser: "app",
          password: secret("postgres"),
        });
      case "mysql":
        return MySQL("Db", {
          ...common,
          image: "mysql:8.4.3",
          databaseName: "shop",
          databaseUser: "shopper",
          password: secret("mysql"),
          rootPassword: secret("root"),
        });
      case "mongo":
        return Mongo("Db", {
          ...common,
          image: "mongo:8.0.12",
          databaseUser: "reader",
          password: secret("mongo"),
        });
      case "redis":
        return Redis("Db", { ...common, image: "redis:7.4.2-alpine", password: secret("redis") });
    }
  };

  /** A binding of `Db` through the engine's binding. */
  const connect = (engine: Engine): Effect.Effect<unknown> => {
    switch (engine) {
      case "postgres":
        return Effect.provide(
          ConnectPostgres("Data", () => ref<Postgres>("Db")),
          ConnectPostgresLive,
        );
      case "mysql":
        return Effect.provide(
          ConnectMySQL("Data", () => ref<MySQL>("Db")),
          ConnectMySQLLive,
        );
      case "mongo":
        return Effect.provide(
          ConnectMongo("Data", () => ref<Mongo>("Db")),
          ConnectMongoLive,
        );
      case "redis":
        return Effect.provide(
          ConnectRedis("Data", () => ref<Redis>("Db")),
          ConnectRedisLive,
        );
    }
  };

  /** `Db` of `engine` on `dbServer`, and `Api` on `apiServer`, bound to it when `bind`. */
  const declare = (
    engine: Engine,
    dbServer: Where,
    apiServer: Where,
    env: Record<string, string> = {},
    bind = true,
  ) =>
    Effect.gen(function* () {
      const db = yield* database(engine, dbServer);
      class Api extends Service<Api>()(
        "Api",
        {
          environmentId: "e1",
          main: MAIN,
          env,
          ...(apiServer === undefined ? {} : { serverId: apiServer as string }),
        },
        Effect.gen(function* () {
          if (bind) yield* connect(engine);
          return { fetch: Effect.succeed(HttpServerResponse.text("ok")) };
        }),
      ) {}
      const api = yield* Api;
      return { db, api };
    });

  /** `Anchor`, a Redis on {@link SERVER} whose server id the plan does not know yet. */
  const anchored = (shape: (server: Output.Output<string>) => Effect.Effect<any, any, any>) =>
    Effect.gen(function* () {
      const anchor = yield* Redis("Anchor", {
        environmentId: "e1",
        settle: "10 millis",
        serverId: SERVER,
        image: "redis:7.4.2-alpine",
        password: secret("anchor"),
      });
      return yield* shape(anchor.serverId as Output.Output<string>);
    });

  const URL_PREFIX: Record<Engine, string> = {
    postgres: "postgresql://app:",
    mysql: "mysql://shopper:",
    mongo: "mongodb://reader:",
    redis: "redis://default:",
  };
  const KEY = (engine: Engine) => `DOKPLOY_${engine.toUpperCase()}_DATA_URL`;

  for (const engine of ["postgres", "mysql", "mongo", "redis"] as const) {
    test.provider(`binds a ${engine} database on the Service's server, reading it there`, (stack) =>
      Effect.gen(function* () {
        fresh();
        const out = yield* timed(stack.deploy(declare(engine, SERVER, SERVER)));
        expect(out.api).toMatchObject({ serverId: SERVER, nodeId: NODE });
        expect(out.db).toMatchObject({ serverId: SERVER, nodeId: NODE });
        const env = String([...service.rows.values()][0]!.env);
        expect(env).toContain(
          `${KEY(engine)}='${URL_PREFIX[engine]}${engine}canary0123456789@${out.db.appName}:`,
        );
        // Every Docker read of the database went to the server.
        const fake = databases[engine];
        expect(fake.asked.length).toBeGreaterThan(0);
        expect(fake.asked.filter((call) => call.serverId !== SERVER)).toEqual([]);
        expect(service.uploads.length).toBe(1);
        // Unchanged: nothing planned.
        const plan: any = yield* timed(stack.plan(declare(engine, SERVER, SERVER)));
        expect(plan.resources.Api.action).toBe("noop");
        yield* timed(stack.destroy());
      }),
    );

    test.provider(
      `refuses a ${engine} database on the Dokploy server for a Service on a server, at plan`,
      (stack) =>
        Effect.gen(function* () {
          fresh();
          const error = yield* failureOf(timed(stack.plan(declare(engine, undefined, SERVER))));
          expect(error).toMatchObject({
            _tag: "Dokploy.ConnectionRefused",
            reason: "server",
            sides: "service-on-server",
          });
          expect(error.message).toContain("Dokploy server");
          expect(error.message).not.toContain(SERVER);
          expect(
            dokploy
              .sent()
              .filter((call) => /\.(create|update|deploy|remove)$/.test(call.procedure)),
          ).toEqual([]);
        }),
    );
  }

  test.provider(
    "refuses a database on a server for a Service on the Dokploy server, at plan",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const error = yield* failureOf(timed(stack.plan(declare("redis", SERVER, undefined))));
        expect(error).toMatchObject({
          _tag: "Dokploy.ConnectionRefused",
          binding: "ConnectRedis",
          reason: "server",
          sides: "database-on-server",
        });
        expect(error.message).not.toContain(SERVER);
      }),
  );

  test.provider("refuses a database on another server than the Service's, at plan", (stack) =>
    Effect.gen(function* () {
      fresh();
      const error = yield* failureOf(timed(stack.plan(declare("redis", "srv-2", SERVER))));
      expect(error).toMatchObject({ reason: "server", sides: "different-servers" });
      expect(error.message).not.toMatch(/srv-1|srv-2/);
    }),
  );

  test.provider(
    "refuses at deploy a Service on a server the plan did not know, bound to a database on the Dokploy server",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const declared = anchored((server) => declare("mysql", undefined, server));
        const error = yield* failureOf(timed(stack.deploy(declared)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceBindingRefused",
          key: "DOKPLOY_MYSQL_DATA_URL",
          reason: "placement",
        });
        expect(service.writes()).toEqual([]);
        yield* timed(stack.destroy());
      }),
  );

  test.provider(
    "refuses at deploy a database on a server the plan did not know, for a Service on the Dokploy server",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const declared = anchored((server) => declare("mongo", server, undefined));
        const error = yield* failureOf(timed(stack.deploy(declared)));
        expect(error).toMatchObject({
          _tag: "Dokploy.ServiceBindingRefused",
          key: "DOKPLOY_MONGO_DATA_URL",
          reason: "placement",
        });
        expect(service.writes()).toEqual([]);
        yield* timed(stack.destroy());
      }),
  );

  test.provider("binds a database whose server the plan did not know, on the Service's", (stack) =>
    Effect.gen(function* () {
      fresh();
      const declared = anchored((server) => declare("postgres", server, server));
      const out = yield* timed(stack.deploy(declared));
      expect(out.api).toMatchObject({ serverId: SERVER });
      expect(String([...service.rows.values()][0]!.env)).toContain(`@${out.db.appName}:5432/app`);
      yield* timed(stack.destroy());
    }),
  );

  test.provider(
    "refuses at plan a database a deployed Service adds once the plan knows its server, making no URL",
    (stack) =>
      Effect.gen(function* () {
        fresh();
        const shape = (bind: boolean) => anchored((s) => declare("redis", s, undefined, {}, bind));
        yield* timed(stack.deploy(shape(false)));
        const writes = service.writes().length;
        const spy = vi.spyOn(globalThis, "encodeURIComponent");
        try {
          for (const run of [stack.plan(shape(true)), stack.deploy(shape(true))]) {
            const error = yield* failureOf(timed(run));
            expect(error).toMatchObject({
              _tag: "Dokploy.ConnectionRefused",
              binding: "ConnectRedis",
              alias: "Data",
              reason: "server",
              sides: "database-on-server",
            });
            expect(error.message).not.toContain(SERVER);
          }
          expect(spy.mock.calls.some(([arg]) => arg === Redacted.value(secret("redis")))).toBe(
            false,
          );
        } finally {
          spy.mockRestore();
        }
        expect(service.writes().length).toBe(writes);
      }),
  );

  test.provider("plans a database a deployed Service on its server adds there", (stack) =>
    Effect.gen(function* () {
      fresh();
      const shape = (bind: boolean) => anchored((s) => declare("redis", s, SERVER, {}, bind));
      yield* timed(stack.deploy(shape(false)));
      const plan: any = yield* timed(stack.plan(shape(true)));
      expect(plan.resources.Api.action).toBe("update");
    }),
  );

  test.provider("does not check the server of a binding the plan removes", (stack) =>
    Effect.gen(function* () {
      fresh();
      yield* timed(stack.deploy(declare("redis", undefined, undefined)));
      // A binding recorded with a server, which the declaration drops.
      const state = yield* yield* State.State;
      const key = { stack: stack.name, stage: stack.stage, fqn: "Api" };
      const row: any = yield* state.get(key);
      const [recorded] = row.bindings;
      yield* state.set({
        ...key,
        value: {
          ...row,
          bindings: [{ ...recorded, data: { ...recorded.data, serverId: SERVER } }],
        },
      });
      const plan: any = yield* timed(stack.plan(declare("redis", undefined, undefined, {}, false)));
      expect(plan.resources.Api.action).toBe("update");
    }),
  );

  // Changed in what runs on the server while the row reads as before, which
  // the database's own plan does not see.
  const runningSince: ReadonlyArray<readonly [string, (inspect: any) => void, string]> = [
    [
      "publishes a port",
      (inspect) => {
        inspect.Spec.EndpointSpec.Ports = [
          { Protocol: "tcp", TargetPort: 6379, PublishedPort: 16379, PublishMode: "host" },
        ];
      },
      "published",
    ],
    [
      "joins another network too",
      (inspect) => inspect.Spec.TaskTemplate.Networks.push({ Target: "othernetwork" }),
      "placement",
    ],
  ];
  for (const [since, change, reason] of runningSince) {
    test.provider(
      `refuses a database whose service on the server ${since}, writing nothing`,
      (stack) =>
        Effect.gen(function* () {
          fresh();
          yield* timed(stack.deploy(declare("redis", SERVER, SERVER)));
          change([...redis.services.values()][0]!.inspect);
          const before = service.writes().length;
          const error = yield* failureOf(
            timed(stack.deploy(declare("redis", SERVER, SERVER, { CHANGED: "1" }))),
          );
          expect(error).toMatchObject({
            _tag: "Dokploy.ServiceBindingRefused",
            key: "DOKPLOY_REDIS_DATA_URL",
            reason,
          });
          expect(service.writes().slice(before)).toEqual([]);
        }),
    );
  }
});
