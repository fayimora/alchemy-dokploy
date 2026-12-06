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

export interface MariaDBProps extends DatabaseProps {
  /**
   * The database the image creates on its first start. It cannot change
   * afterwards: the running database would keep the old one.
   */
  databaseName: string;
  /**
   * The user the image creates on its first start, with `password`; not
   * `root`. It cannot change afterwards.
   */
  databaseUser: string;
  /**
   * The root password the image sets on its first start, with the same
   * rules as `password`. It cannot change afterwards: Dokploy logs in as
   * root with it to change the user's password.
   */
  rootPassword: Redacted.Redacted<string>;
  /**
   * Adopt an existing MariaDB database by id. Destroy then keeps it and
   * removes only its ownership label.
   */
  mariadbId?: string;
}

export type MariaDBAttributes = AttributesOf<"mariadbId">;

/** Find a MariaDB database this stack does not manage, by id. */
export type MariaDBLookup = { readonly mariadbId: string };

export type MariaDB = Resource<
  "Dokploy.MariaDB",
  MariaDBProps,
  MariaDBAttributes,
  never,
  Providers,
  MariaDBLookup
>;

/**
 * A Dokploy MariaDB database, running the official `mariadb` image as a
 * Swarm service with its data in a Docker volume.
 *
 * It follows the lifecycle of `Dokploy.Postgres`. The image may only move
 * up within its release series, such as 11.4, and variant; the database
 * name, user, root password and environment never change. A password
 * change runs in the database, as root.
 *
 * The passwords are props, so they sit in state as ones: in plain text
 * unless the stack encrypts its state.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const db = yield* Dokploy.MariaDB("Db", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "mariadb:11.4.5",
 *   databaseName: "app",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 *   rootPassword: Redacted.make(process.env.DB_ROOT_PASSWORD!),
 * });
 * ```
 */
export const MariaDB = guardDeclaration(
  Resource<MariaDB>("Dokploy.MariaDB"),
  (props) => checkDeclared(MARIADB, props),
  { resolved: true, secrets: ["password", "rootPassword"] },
);

export const MARIADB: DatabaseEngine<"mariadb", "mariadbId", MariaDBProps> = {
  engine: "mariadb",
  type: "Dokploy.MariaDB",
  idField: "mariadbId",
  // On a server Dokploy builds the same service through that server's
  // Docker (`getRemoteDocker`, `utils/databases/mariadb.ts:73`), pulls the
  // image there first (`services/mariadb.ts:149-159`) and changes the
  // user's password with `docker exec` over SSH, inside the transaction
  // that writes the row (`routers/mariadb.ts:412-449`, v0.31.4).
  remote: true,
  repository: "mariadb",
  versionParts: 3,
  // A release series is its first two numbers, such as 10.11 or 11.4. A
  // later series upgrades the data directory, which MariaDB cannot undo.
  // Dokploy gives the container only `MARIADB_` keys and changes passwords
  // with the `mariadb` client, which the images read and ship from 10.6 on.
  series: ([major, minor]) =>
    major! > 10 || (major === 10 && minor! >= 6) ? `${major}.${minor}` : undefined,
  port: 3306,
  dataTarget: () => "/var/lib/mysql",
  // The image's init and auth settings, under either prefix it reads.
  // `MARIADB_HOME` and `MYSQL_HOME` also name a directory whose `my.cnf`
  // the server reads, which can choose another data directory.
  reservedEnv: /^(MARIADB_|MYSQL_)/,
  dataEnvOutside: /^(MARIADB|MYSQL)_HOME=/,
  // The image refuses to create `root` as the user.
  reservedUsers: ["root"],
  identity: (props) => ({
    databaseName: props.databaseName,
    databaseUser: props.databaseUser,
    rootPassword: props.rootPassword,
  }),
  credentials: (props) => ({
    databaseName: props.databaseName,
    databaseUser: props.databaseUser,
    rootPassword: props.rootPassword,
  }),
  rotation: "changePassword",
  // `buildMariadb` in Dokploy v0.31.4 (`docker.getConfig.mariadb.json`).
  containerEnv: (row) =>
    `MARIADB_DATABASE="${row.databaseName}"\nMARIADB_USER="${row.databaseUser}"\nMARIADB_PASSWORD="${Redacted.value(row.databasePassword)}"\nMARIADB_ROOT_PASSWORD="${row.databaseRootPassword ? Redacted.value(row.databaseRootPassword) : null}"`,
  command: null,
  args: () => [],
};

export const MariaDBProvider = () => Provider.succeed(MariaDB, databaseProvider(MARIADB));
