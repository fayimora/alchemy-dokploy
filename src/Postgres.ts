import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Effect, Redacted } from "effect";
import { databaseProvider, type AttributesOf } from "./internal/Database.ts";
import {
  checkDeclaredImage,
  type DatabaseEngine,
  type DatabaseProps,
} from "./internal/DatabaseChecks.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import type { Providers } from "./Providers.ts";

export interface PostgresProps extends DatabaseProps {
  /**
   * The image to run, one of:
   *
   * - `postgres:<major>.<minor>[-<variant>]`, such as `postgres:17.5-alpine`.
   * - `pgvector/pgvector`, such as `pgvector/pgvector:0.8.7-pg18-trixie` or `:pg18`.
   * - `postgis/postgis`, such as `postgis/postgis:18-3.6-alpine`.
   * - `timescale/timescaledb`, such as `timescale/timescaledb:2.32.3-pg18` or `:latest-pg18-oss`.
   *
   * The last three take a `@sha256:` digest after the tag, which is
   * recommended: a publisher can rebuild a tag on another Postgres minor
   * version or operating system release. It must be the digest of that
   * tag: a build of another Postgres major version could keep its data
   * outside the volume. The tag must name the Postgres
   * major version, from which Dokploy chooses the data directory. On
   * Postgres 18 or later, creating one needs Dokploy v0.31.13 or later.
   *
   * After create the image keeps its repository, Postgres major version
   * and variant, and a version its tag states never goes down.
   */
  image: string;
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
 * A Dokploy Postgres database, running the official `postgres` image, or a
 * pgvector, PostGIS or TimescaleDB image, as a Swarm service with its data
 * in a Docker volume. Run `CREATE EXTENSION` yourself: the provider sends
 * the database no SQL of its own.
 *
 * A deploy writes the config, then deploys once and waits until Swarm runs
 * the new version with the data volume mounted and it stays up. A password
 * change runs in the database after the deploy. The image may only move up
 * within its repository, major version and variant; the database name, user
 * and environment never change.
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
 * import { Effect, Redacted } from "effect";
 *
 * const db = yield* Dokploy.Postgres("Db", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "postgres:17.5-alpine",
 *   databaseName: "app",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 * });
 * ```
 *
 * @example
 * ```typescript
 * // The digest pins the build the tag names.
 * const vectors = yield* Dokploy.Postgres("Vectors", {
 *   environmentId: project.defaultEnvironmentId,
 *   image:
 *     "pgvector/pgvector:0.8.7-pg18@sha256:2358fcba361ed2233a5ed81b5fe4ca779ccb304120ce531a3bf51c0ed7e2bc11",
 *   databaseName: "app",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 * });
 * ```
 */
export const Postgres = guardDeclaration(
  Resource<Postgres>("Dokploy.Postgres"),
  (props) => Effect.asVoid(checkDeclaredImage(POSTGRES, props)),
  { resolved: true, secrets: ["password"], strings: ["image"] },
);

export const POSTGRES: DatabaseEngine<"postgres", "postgresId", PostgresProps> = {
  engine: "postgres",
  type: "Dokploy.Postgres",
  idField: "postgresId",
  repository: "postgres",
  versionParts: 2,
  // From 10 on, the first number is the major version, and a major
  // upgrade needs pg_upgrade. Before 10 it took two numbers.
  series: ([major]) => (major! >= 10 ? String(major) : undefined),
  // Each tag must give the major version that Dokploy reads from it when it
  // mounts the data volume (`utils/databases/mount-path.ts`, v0.31.13).
  families: [
    {
      repository: "pgvector/pgvector",
      tag: /^(?:(?<version>\d+\.\d+\.\d+)-)?pg(?<major>[1-9]\d*)(?:-(?<variant>[a-z]+))?$/,
      tagForms:
        "pg<major> or <version>-pg<major>, optionally with a -<variant> suffix, such as pgvector/pgvector:0.8.7-pg18",
    },
    {
      repository: "postgis/postgis",
      tag: /^(?<major>[1-9]\d*)-(?<version>\d+\.\d+)(?:-(?<variant>[a-z]+))?$/,
      tagForms:
        "<major>-<version>, optionally with a -<variant> suffix, such as postgis/postgis:18-3.6",
    },
    {
      // Its `bitnami` variants keep their data in `/bitnami/postgresql`.
      repository: "timescale/timescaledb",
      tag: /^(?:latest|(?<version>\d+\.\d+\.\d+))-pg(?<major>[1-9]\d*)(?:-(?<variant>oss))?$/,
      tagForms:
        "latest-pg<major> or <version>-pg<major>, optionally with an -oss suffix, such as timescale/timescaledb:2.32.3-pg18",
    },
  ],
  createNeeds: ({ repository, series }) =>
    repository !== "postgres" && Number(series) >= 18
      ? "Creating pgvector, PostGIS or TimescaleDB on Postgres 18 or later"
      : undefined,
  port: 5432,
  // Every image keeps its data in PGDATA: from Postgres 18 on, a directory
  // named for the major version.
  dataTarget: ({ series }) =>
    Number(series) >= 18 ? `/var/lib/postgresql/${series}/docker` : "/var/lib/postgresql/data",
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
