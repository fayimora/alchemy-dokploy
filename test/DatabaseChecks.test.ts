import { describe, expect, it } from "@effect/vitest";
import { ResourceContext } from "alchemy/ResourceContext";
import { Effect, Redacted } from "effect";
import { databaseProvider, type AttributesOf } from "../src/internal/Database.ts";
import type { DatabaseEngine } from "../src/internal/DatabaseChecks.ts";
import { POSTGRES, type PostgresProps } from "../src/Postgres.ts";
import { fakePostgres, pgRow } from "./fakePostgres.ts";
import { noteTaker, provide, stamp } from "./providerHarness.ts";

// The shared lifecycle driven through descriptors of engines other than
// Postgres. Each runs against the Postgres fake, so only what the
// descriptor changes differs.

const fake = fakePostgres();

const PASSWORD = "canarypassword0123456789";

type RootedProps = PostgresProps & { readonly rootPassword: Redacted.Redacted<string> };

/** An engine with a root password, as MySQL and MariaDB have. */
const ROOTED: DatabaseEngine<"postgres", "postgresId", RootedProps> = {
  ...POSTGRES,
  identity: (props) => ({
    databaseName: props.databaseName,
    databaseUser: props.databaseUser,
    rootPassword: props.rootPassword,
  }),
};

const props = (change: Partial<RootedProps> = {}): RootedProps => ({
  environmentId: "e1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: Redacted.make(PASSWORD),
  rootPassword: Redacted.make("rootpassword0123456789"),
  ...change,
});

const attributes = (
  change: Partial<AttributesOf<"postgresId">> = {},
): AttributesOf<"postgresId"> => ({
  postgresId: "pg1",
  appName: "db-x1y2z3",
  name: "db",
  description: null,
  environmentId: "e1",
  projectId: "p1",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  externalPort: null,
  host: "db-x1y2z3",
  port: 5432,
  dataVolume: "db-x1y2z3-data",
  target: stamp,
  adopted: false,
  claimed: true,
  ...change,
});

const reconcile = <P extends PostgresProps>(
  engine: DatabaseEngine<"postgres", "postgresId", P>,
  input: { news: P; olds: P | undefined; output: AttributesOf<"postgresId"> },
) =>
  databaseProvider(engine)
    .reconcile({
      id: "Res",
      fqn: "Res",
      instanceId: "instance",
      session: noteTaker().session,
      ...input,
    })
    .pipe(
      Effect.provideService(ResourceContext, {
        logicalId: "Res",
        fqn: "Res",
        instanceId: "instance",
        type: "Dokploy.Postgres",
      }),
      provide(fake),
    );

describe("the database lifecycle for other engines", () => {
  it.effect("refuses a root password change against the last props applied", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set("pg1", pgRow({ postgresId: "pg1", appName: "db-x1y2z3" }));
      const error = yield* Effect.flip(
        reconcile(ROOTED, {
          news: props({ rootPassword: Redacted.make("otherrootpassword012345") }),
          olds: props(),
          output: attributes(),
        }),
      );
      expect(error).toMatchObject({
        _tag: "Dokploy.DatabaseReplacementRefused",
        reason: "rootPassword",
      });
      expect(fake.writes()).toEqual([]);
    }),
  );
});
