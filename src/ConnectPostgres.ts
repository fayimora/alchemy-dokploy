import * as Binding from "alchemy/Binding";
import type { Ref } from "alchemy/Ref";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { connect, type ConnectSpec, type DatabaseConnection } from "./internal/Connect.ts";
import type { Postgres } from "./Postgres.ts";

/**
 * Connect a Dokploy.Service to a Postgres database this stack created, over
 * Dokploy's internal network. Call it in the Service implementation with an
 * alias and a function that returns the database, declared earlier in the
 * stack, or a `ref` to it by its logical id. The function runs only while
 * the stack is planned, never in the deployed process.
 *
 * The Service's process gets the URL in `DOKPLOY_POSTGRES_<ALIAS>_URL`:
 * `postgresql://<user>:<password>@<host>:5432/<database>`, with the declaration's user, password and database. Read it with `connectionString` inside a request; no driver is
 * included. Provide {@link ConnectPostgresLive} on the implementation.
 *
 * @example
 * ```ts
 * const db = yield* Dokploy.ConnectPostgres("Orders", () => ref<Dokploy.Postgres>("Db"));
 * // Inside a request:
 * const url = yield* db.connectionString;
 * ```
 */
export interface ConnectPostgres extends Binding.Service<
  ConnectPostgres,
  "Dokploy.ConnectPostgres",
  (alias: string, database: () => Postgres | Ref<Postgres>) => Effect.Effect<DatabaseConnection>
> {}

export const ConnectPostgres = Binding.Service<ConnectPostgres>("Dokploy.ConnectPostgres");

const SPEC: ConnectSpec = {
  binding: "ConnectPostgres",
  engine: "postgres",
  type: "Dokploy.Postgres",
  idField: "postgresId",
  fields: ["databaseName", "databaseUser"],
};

/** The implementation of {@link ConnectPostgres}, for the Service implementation. */
export const ConnectPostgresLive = Layer.succeed(ConnectPostgres, (alias, database) =>
  connect(SPEC, alias, database),
);
