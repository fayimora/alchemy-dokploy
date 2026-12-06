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

export interface MongoProps extends DatabaseProps {
  /**
   * The root user the image creates in the `admin` database on its first
   * start, with `password`. It cannot change afterwards.
   */
  databaseUser: string;
  /**
   * Adopt an existing Mongo database by id. Destroy then keeps it and
   * removes only its ownership label.
   */
  mongoId?: string;
}

/** As for Postgres, without `databaseName`: Mongo's row has none. */
export type MongoAttributes = Omit<AttributesOf<"mongoId">, "databaseName">;

/** Find a Mongo database this stack does not manage, by id. */
export type MongoLookup = { readonly mongoId: string };

export type Mongo = Resource<
  "Dokploy.Mongo",
  MongoProps,
  MongoAttributes,
  never,
  Providers,
  MongoLookup
>;

/**
 * A Dokploy Mongo database, running the official `mongo` image as a
 * single Swarm service, not a replica set, with its data in a Docker
 * volume.
 *
 * It follows the lifecycle of `Dokploy.Postgres`. The image may only move
 * up within its release series, such as 8.0, and variant; the user and
 * environment never change. A password change runs in the database,
 * logged in with the password Dokploy holds.
 *
 * The password is a prop, so it sits in state as one: in plain text unless
 * the stack encrypts its state.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const db = yield* Dokploy.Mongo("Db", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "mongo:8.0.12",
 *   databaseUser: "app",
 *   password: Redacted.make(process.env.DB_PASSWORD!),
 * });
 * ```
 */
export const Mongo = guardDeclaration(
  Resource<Mongo>("Dokploy.Mongo"),
  (props) => checkDeclared(MONGO, props),
  { resolved: true, secrets: ["password"] },
);

export const MONGO: DatabaseEngine<"mongo", "mongoId", MongoProps> = {
  engine: "mongo",
  type: "Dokploy.Mongo",
  idField: "mongoId",
  // On a server Dokploy builds the same service through that server's
  // Docker (`getRemoteDocker`, `utils/databases/mongo.ts:121`), pulls the
  // image there first (`services/mongo.ts:164-174`) and changes the
  // password with `mongosh` over SSH, logged in as the user against the
  // `admin` database, inside the transaction that writes the row
  // (`routers/mongo.ts:433-467`, v0.31.4).
  remote: true,
  repository: "mongo",
  versionParts: 3,
  // A release series is its first two numbers, such as 7.0 or 8.0. A later
  // series needs its feature compatibility version raised step by step.
  // Dokploy changes passwords with `mongosh`, which the images ship from
  // 6.0 on.
  series: ([major, minor]) => (major! >= 6 ? `${major}.${minor}` : undefined),
  port: 27017,
  dataTarget: () => "/data/db",
  // The image's init and auth settings, and WiredTiger's own settings,
  // which it reads after Mongo's and which can move the journal off the
  // volume.
  reservedEnv: /^(MONGO_INITDB_|WIREDTIGER_CONFIG$)/,
  dataEnvOutside: /^WIREDTIGER_CONFIG=/,
  identity: (props) => ({ databaseUser: props.databaseUser }),
  credentials: (props) => ({ databaseUser: props.databaseUser }),
  rotation: "changePassword",
  // `buildMongo` in Dokploy v0.31.4 without replica sets
  // (`docker.getConfig.mongo.json`).
  containerEnv: (row) =>
    `MONGO_INITDB_ROOT_USERNAME="${row.databaseUser}"\nMONGO_INITDB_ROOT_PASSWORD="${Redacted.value(row.databasePassword)}"`,
  command: null,
  args: () => [],
  // A replica set's startup script creates the user from the row on its
  // first start, and Dokploy gives it another entrypoint and arguments.
  unsupported: (row) => (row.replicaSets === true ? "replicaSets" : undefined),
};

export const MongoProvider = () => Provider.succeed(Mongo, databaseProvider(MONGO));
