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

export interface MySQLProps extends DatabaseProps {
  /**
   * The database the image creates on its first start. It cannot change
   * afterwards: the running database would keep the old one.
   */
  databaseName: string;
  /**
   * The user the image creates on its first start, with `password`: at most
   * 32 characters, and not `root`. It cannot change afterwards.
   */
  databaseUser: string;
  /**
   * The root password the image sets on its first start, with the same
   * rules as `password`. It cannot change afterwards: Dokploy logs in as
   * root with it to change the user's password.
   */
  rootPassword: Redacted.Redacted<string>;
  /**
   * Adopt an existing MySQL database by id. Destroy then keeps it and
   * removes only its ownership label.
   */
  mysqlId?: string;
}

export type MySQLAttributes = AttributesOf<"mysqlId">;

/** Find a MySQL database this stack does not manage, by id. */
export type MySQLLookup = { readonly mysqlId: string };

export type MySQL = Resource<
  "Dokploy.MySQL",
  MySQLProps,
  MySQLAttributes,
  never,
  Providers,
  MySQLLookup
>;

/**
 * A Dokploy MySQL database, running the official `mysql` image as a Swarm
 * service with its data in a Docker volume.
 *
 * It follows the lifecycle of `Dokploy.Postgres`. The image may only move
 * up within its release series, such as 8.4, and variant; the database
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
 * const db = yield* Dokploy.MySQL("Db", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "mysql:8.4.7",
 *   databaseName: "app",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 *   rootPassword: Redacted.make(process.env.DB_ROOT_PASSWORD!),
 * });
 * ```
 */
export const MySQL = guardDeclaration(
  Resource<MySQL>("Dokploy.MySQL"),
  (props) => checkDeclared(MYSQL, props),
  { resolved: true, secrets: ["password", "rootPassword"] },
);

export const MYSQL: DatabaseEngine<"mysql", "mysqlId", MySQLProps> = {
  engine: "mysql",
  type: "Dokploy.MySQL",
  idField: "mysqlId",
  // On a server Dokploy builds the same service through that server's
  // Docker (`getRemoteDocker`, `utils/databases/mysql.ts:79`), pulls the
  // image there first (`services/mysql.ts:147-157`) and changes the user's
  // password with `docker exec` over SSH, inside the transaction that
  // writes the row (`routers/mysql.ts:430-467`, v0.31.4).
  remote: true,
  repository: "mysql",
  versionParts: 3,
  // A release series is its first two numbers, such as 8.0, the 8.4 LTS or
  // an innovation release. Its data directory moves to a later series only
  // with an upgrade MySQL cannot undo.
  series: ([major, minor]) => (major! >= 8 ? `${major}.${minor}` : undefined),
  port: 3306,
  dataTarget: () => "/var/lib/mysql",
  // The image's init and auth settings. `MYSQL_HOME` also names a
  // directory whose `my.cnf` the server reads, which can choose another
  // data directory.
  reservedEnv: /^MYSQL_/,
  dataEnvOutside: /^MYSQL_HOME=/,
  // MySQL user names have at most 32 characters. As `root`, Dokploy creates
  // no user and gives the container another env.
  maxUserLength: 32,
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
  // `buildMysql` in Dokploy v0.31.4, for a user other than root
  // (`docker.getConfig.mysql.json`).
  containerEnv: (row) =>
    `MYSQL_USER="${row.databaseUser}"\nMYSQL_DATABASE="${row.databaseName}"\nMYSQL_PASSWORD="${Redacted.value(row.databasePassword)}"\nMYSQL_ROOT_PASSWORD="${row.databaseRootPassword ? Redacted.value(row.databaseRootPassword) : null}"`,
  command: null,
  args: () => [],
};

export const MySQLProvider = () => Provider.succeed(MySQL, databaseProvider(MYSQL));
