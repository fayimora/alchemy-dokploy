import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Redacted } from "effect";
import { databaseProvider, type AttributesOf } from "./internal/Database.ts";
import {
  checkDeclared,
  type DatabaseEngine,
  type DatabaseProps,
} from "./internal/DatabaseChecks.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import type { Providers } from "./Providers.ts";

export interface PostgresProps extends DatabaseProps {
  /**
   * The database the image creates on its first start. It cannot change
   * afterwards: the running database would keep the old one.
   */
  databaseName: string;
  /** The user the image creates on its first start, with `password`. It cannot change afterwards. */
  databaseUser: string;
  /**
   * Adopt an existing Postgres database by id. Destroy then keeps it and
   * removes only its ownership label.
   */
  postgresId?: string;
}

export type PostgresAttributes = AttributesOf<"postgresId">;

/** Find a Postgres database this stack does not manage, by id. */
export type PostgresLookup = { readonly postgresId: string };

export type Postgres = Resource<
  "Dokploy.Postgres",
  PostgresProps,
  PostgresAttributes,
  never,
  Providers,
  PostgresLookup
>;

/**
 * A Dokploy Postgres database, running the official `postgres` image as a
 * Swarm service with its data in a Docker volume.
 *
 * A deploy writes the config, then deploys once and waits until Swarm runs
 * the new version with the data volume mounted and it stays up. A password
 * change runs in the database after the deploy. The image may only move up
 * within its major version and variant; the database name, user and
 * environment never change.
 *
 * Destroy deletes a database this stack created and its Swarm service, and
 * keeps the data volume, `<appName>-data`. An adopted database is kept:
 * destroy removes only its ownership label.
 *
 * The password is a prop, so it sits in state as one: in plain text unless
 * the stack encrypts its state.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const db = yield* Dokploy.Postgres("Db", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "postgres:17.5-alpine",
 *   databaseName: "app",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 * });
 * ```
 */
export const Postgres = guardDeclaration(
  Resource<Postgres>("Dokploy.Postgres"),
  (props) => checkDeclared(POSTGRES, props),
  { resolved: true, secrets: ["password"] },
);

export const POSTGRES: DatabaseEngine<"postgres", "postgresId", PostgresProps> = {
  engine: "postgres",
  type: "Dokploy.Postgres",
  idField: "postgresId",
  remote: true,
  repository: "postgres",
  versionParts: 2,
  // From 10 on, the first number is the major version, and a major
  // upgrade needs pg_upgrade. Before 10 it took two numbers.
  series: ([major]) => (major! >= 10 ? String(major) : undefined),
  port: 5432,
  // The official image keeps its data in PGDATA: from Postgres 18 on, a
  // directory named for the major version.
  dataTarget: ({ version: [major] }) =>
    major! >= 18 ? `/var/lib/postgresql/${major}/docker` : "/var/lib/postgresql/data",
  // The image's init, auth and data directory settings, and the client
  // settings Dokploy's password change would run under.
  reservedEnv: /^(POSTGRES_|PG)/,
  dataEnv: "PGDATA",
  // The image passes these to initdb, which then links `pg_wal` to a
  // directory that may be outside the data volume.
  dataEnvOutside: /^POSTGRES_INITDB_WALDIR=|^POSTGRES_INITDB_ARGS=(.*\s)?(-X|--waldir)/,
  identity: (props) => ({ databaseName: props.databaseName, databaseUser: props.databaseUser }),
  credentials: (props) => ({ databaseName: props.databaseName, databaseUser: props.databaseUser }),
  rotation: "changePassword",
  // `buildPostgres` in Dokploy v0.31.4 (`docker.getConfig.postgres.json`).
  containerEnv: (row) =>
    `POSTGRES_DB="${row.databaseName}"\nPOSTGRES_USER="${row.databaseUser}"\nPOSTGRES_PASSWORD="${Redacted.value(row.databasePassword)}"`,
  command: null,
  args: () => [],
};

export const PostgresProvider = () => Provider.succeed(Postgres, databaseProvider(POSTGRES));
