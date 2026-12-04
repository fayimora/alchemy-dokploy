import * as Binding from "alchemy/Binding";
import type { Ref } from "alchemy/Ref";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { connect, type ConnectSpec, type DatabaseConnection } from "./internal/Connect.ts";
import type { MySQL } from "./MySQL.ts";

/**
 * Connect a Dokploy.Service to a MySQL database this stack created, over
 * Dokploy's internal network. Call it in the Service implementation with an
 * alias and a function that returns the database, declared earlier in the
 * stack, or a `ref` to it by its logical id. The function runs only while
 * the stack is planned, never in the deployed process.
 *
 * The Service's process gets the URL in `DOKPLOY_MYSQL_<ALIAS>_URL`:
 * `mysql://<user>:<password>@<host>:3306/<database>`, with the declaration's user and its password, never the root password. Read it with `connectionString` inside a request; no driver is
 * included. Provide {@link ConnectMySQLLive} on the implementation.
 *
 * @example
 * ```ts
 * const db = yield* Dokploy.ConnectMySQL("Orders", () => ref<Dokploy.MySQL>("Db"));
 * // Inside a request:
 * const url = yield* db.connectionString;
 * ```
 */
export interface ConnectMySQL extends Binding.Service<
  ConnectMySQL,
  "Dokploy.ConnectMySQL",
  (alias: string, database: () => MySQL | Ref<MySQL>) => Effect.Effect<DatabaseConnection>
> {}

export const ConnectMySQL = Binding.Service<ConnectMySQL>("Dokploy.ConnectMySQL");

const SPEC: ConnectSpec = {
  binding: "ConnectMySQL",
  engine: "mysql",
  type: "Dokploy.MySQL",
  idField: "mysqlId",
  fields: ["databaseName", "databaseUser"],
};

/** The implementation of {@link ConnectMySQL}, for the Service implementation. */
export const ConnectMySQLLive = Layer.succeed(ConnectMySQL, (alias, database) =>
  connect(SPEC, alias, database),
);
