import { describe, expect, it } from "@effect/vitest";
import * as Output from "alchemy/Output";
import { ResourceContext } from "alchemy/ResourceContext";
import * as State from "alchemy/State";
import { Cause, Effect, Exit, Redacted } from "effect";
import { databaseProvider } from "../src/internal/Database.ts";
import type { DatabaseEngine, DatabaseProps } from "../src/internal/DatabaseChecks.ts";
import { MariaDB, MARIADB, MariaDBProvider } from "../src/MariaDB.ts";
import { Mongo, MONGO, MongoProvider } from "../src/Mongo.ts";
import { MySQL, MYSQL, MySQLProvider } from "../src/MySQL.ts";
import { Postgres, POSTGRES, PostgresProvider } from "../src/Postgres.ts";
import { Redis, REDIS, RedisProvider } from "../src/Redis.ts";
import { databaseTest } from "./databaseProvider.ts";
import { instance, provide } from "./providerHarness.ts";

// A database password given as a plain string would show in the plan and
// sit in state as it is, so every engine refuses one before anything reads
// it: at declaration, and in the fresh read and the diff the plan runs.

const CANARY = "plaincanary0123456789abc";
const secret = Redacted.make("redactedpassword0123456789");

const engines = [
  {
    engine: POSTGRES,
    resource: Postgres,
    provider: PostgresProvider(),
    props: { image: "postgres:17.5-alpine", databaseName: "app", databaseUser: "app" },
    fields: ["password"],
  },
  {
    engine: MYSQL,
    resource: MySQL,
    provider: MySQLProvider(),
    props: { image: "mysql:8.4.3", databaseName: "app", databaseUser: "app", rootPassword: secret },
    fields: ["password", "rootPassword"],
  },
  {
    engine: MARIADB,
    resource: MariaDB,
    provider: MariaDBProvider(),
    props: {
      image: "mariadb:11.4.5",
      databaseName: "app",
      databaseUser: "app",
      rootPassword: secret,
    },
    fields: ["password", "rootPassword"],
  },
  {
    engine: MONGO,
    resource: Mongo,
    provider: MongoProvider(),
    props: { image: "mongo:8.0.4", databaseUser: "app" },
    fields: ["password"],
  },
  {
    engine: REDIS,
    resource: Redis,
    provider: RedisProvider(),
    props: { image: "redis:7.4.2-alpine" },
    fields: ["password"],
  },
] as const;

for (const { engine, resource, provider, props, fields } of engines) {
  const { fake, test } = databaseTest(engine.engine, resource as never, provider as never);
  const declare = resource as unknown as (id: string, props: unknown) => Effect.Effect<any>;
  const valid = { environmentId: "e1", password: secret, settle: "10 millis", ...props };

  describe(`${engine.type} plain passwords`, () => {
    for (const field of fields) {
      const plainProps = { ...valid, [field]: CANARY };
      /** `plainProps`, with an environment the plan knows only after `Up` exists. */
      const partly = Effect.map(declare("Up", valid), (up) => ({
        ...plainProps,
        environmentId: Output.map(up.environmentId, (id: string) => id),
      }));
      const declarations = {
        resolved: declare("Db", plainProps),
        "partly resolved": Effect.flatMap(partly, (props) => declare("Db", props)),
        "given as an Effect": declare("Db", partly),
        "given to the yielded constructor": Effect.flatMap(
          resource as unknown as Effect.Effect<typeof declare>,
          (constructor) => constructor("Db", plainProps),
        ),
      };
      for (const [form, declaration] of Object.entries(declarations)) {
        test.provider(
          `refuses a plain ${field} ${form}, keeping it out of the plan and state`,
          (stack) =>
            Effect.gen(function* () {
              fake.reset();
              for (const run of [stack.plan(declaration), stack.deploy(declaration)]) {
                const exit = yield* Effect.exit(run as Effect.Effect<unknown, unknown>);
                expect(Exit.isFailure(exit)).toBe(true);
                const error = Cause.squash((exit as Exit.Failure<unknown, unknown>).cause) as Error;
                expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
                expect(error.message).toContain("must be Redacted");
                expect(JSON.stringify(error) + error.message).not.toContain(CANARY);
              }
              const state = yield* yield* State.State;
              for (const fqn of ["Up", "Db"]) {
                const row = yield* state.get({ stack: stack.name, stage: stack.stage, fqn });
                expect(row).toBeUndefined();
              }
              expect(fake.writes()).toEqual([]);
            }),
        );
      }

      it.effect(`refuses a plain ${field} in the fresh read and in the diff`, () =>
        Effect.gen(function* () {
          const hooks = databaseProvider(
            engine as unknown as DatabaseEngine<any, any, DatabaseProps>,
          );
          const read = yield* Effect.flip(
            hooks.read({
              id: "Db",
              fqn: "Db",
              instanceId: "i",
              olds: plainProps as never,
              output: undefined,
            }),
          );
          const diff = yield* Effect.flip(
            hooks.diff({ fqn: "Db", olds: undefined, news: plainProps, output: undefined }),
          );
          for (const error of [read, diff]) {
            expect(error).toMatchObject({ _tag: "Dokploy.DatabaseInvalidProps", field });
          }
        }).pipe(
          Effect.provideService(ResourceContext, {
            logicalId: "Db",
            fqn: "Db",
            instanceId: "i",
            type: engine.type,
          }),
          provide(instance({})),
        ),
      );
    }
  });
}
