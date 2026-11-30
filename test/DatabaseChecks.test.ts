import { describe, expect, it } from "@effect/vitest";
import { ResourceContext } from "alchemy/ResourceContext";
import { Effect, Redacted } from "effect";
import { databaseProvider, type AttributesOf } from "../src/internal/Database.ts";
import {
  DatabasePasswordUnconfirmed,
  type DatabaseEngine,
} from "../src/internal/DatabaseChecks.ts";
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

/** An engine that gives the container its own entrypoint and arguments, as Redis does. */
const OWN_ARGS: DatabaseEngine<"postgres", "postgresId", PostgresProps> = {
  ...POSTGRES,
  command: "/bin/sh",
  args: (row) => ["-c", `server --requirepass ${Redacted.value(row.databasePassword)}`],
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

  it.effect("refuses a stored empty argument list that would replace the engine's own", () =>
    Effect.gen(function* () {
      fake.reset();
      fake.rows.set(
        "pgx",
        pgRow({
          postgresId: "pgx",
          appName: "legacy-db-abc123",
          databasePassword: PASSWORD,
          args: [],
        }),
      );
      const error = yield* Effect.flip(
        reconcile(OWN_ARGS, {
          news: { ...props(), postgresId: "pgx" },
          olds: undefined,
          output: attributes({
            postgresId: "pgx",
            appName: "legacy-db-abc123",
            adopted: true,
            claimed: false,
          }),
        }),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.DatabaseUnsupported", field: "args" });
      expect(fake.writes()).toEqual([]);

      // The engine without arguments of its own runs the same row as Dokploy deploys it.
      yield* reconcile(POSTGRES, {
        news: { ...props(), postgresId: "pgx" },
        olds: undefined,
        output: attributes({
          postgresId: "pgx",
          appName: "legacy-db-abc123",
          adopted: true,
          claimed: false,
        }),
      });
      expect(fake.writes()).toEqual(["postgres.update"]);
    }),
  );
});

describe("password change messages", () => {
  it("never tells Mongo to run a password change again blindly", () => {
    const unconfirmed = (engine: "postgres" | "mongo") =>
      new DatabasePasswordUnconfirmed({ engine, databaseId: "db1", row: "unchanged" }).message;
    expect(unconfirmed("postgres")).toContain("Run again to change it.");
    expect(unconfirmed("mongo")).not.toContain("Run again to change it.");
    expect(unconfirmed("mongo")).toContain("check which password the database accepts");
  });
});

// Checked by the type checker, never run: a descriptor's rotation and
// create credentials must be those of its API engine.
export const mismatchedDescriptors = () => [
  databaseProvider({
    ...POSTGRES,
    // @ts-expect-error Postgres creates its database with a name and a user.
    credentials: (props: PostgresProps) => ({ databaseUser: props.databaseUser }),
  }),
  databaseProvider({
    ...POSTGRES,
    engine: "redis",
    idField: "redisId",
    credentials: () => ({}),
    // @ts-expect-error Redis has no lasting `changePassword`.
    rotation: "changePassword",
  }),
];

describe("Postgres's write-ahead log settings", () => {
  const outside = POSTGRES.dataEnvOutside!;
  it("refuses a directory chosen by env or by initdb arguments", () => {
    for (const entry of [
      "POSTGRES_INITDB_WALDIR=/srv/wal",
      "POSTGRES_INITDB_ARGS=--waldir=/srv/wal",
      "POSTGRES_INITDB_ARGS=--data-checksums -X /srv/wal",
      "POSTGRES_INITDB_ARGS=-X/srv/wal",
    ]) {
      expect(outside.test(entry)).toBe(true);
    }
  });
  it("accepts other initdb arguments", () => {
    for (const entry of [
      "POSTGRES_INITDB_ARGS=--data-checksums",
      "POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --locale-provider=icu",
      "POSTGRES_DB=app",
    ]) {
      expect(outside.test(entry)).toBe(false);
    }
  });
});
