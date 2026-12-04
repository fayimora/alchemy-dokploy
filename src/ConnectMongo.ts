import * as Binding from "alchemy/Binding";
import type { Ref } from "alchemy/Ref";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { connect, type ConnectSpec, type DatabaseConnection } from "./internal/Connect.ts";
import type { Mongo } from "./Mongo.ts";

/**
 * Connect a Dokploy.Service to a Mongo database this stack created, over
 * Dokploy's internal network. Call it in the Service implementation with an
 * alias and a function that returns the database, declared earlier in the
 * stack, or a `ref` to it by its logical id. The function runs only while
 * the stack is planned, never in the deployed process.
 *
 * The Service's process gets the URL in `DOKPLOY_MONGO_<ALIAS>_URL`:
 * `mongodb://<user>:<password>@<host>:27017/?authSource=admin&directConnection=true`, with the declaration's root user, which lives in the `admin` database. Read it with `connectionString` inside a request; no driver is
 * included. Provide {@link ConnectMongoLive} on the implementation.
 *
 * @example
 * ```ts
 * const db = yield* Dokploy.ConnectMongo("Orders", () => ref<Dokploy.Mongo>("Db"));
 * // Inside a request:
 * const url = yield* db.connectionString;
 * ```
 */
export interface ConnectMongo extends Binding.Service<
  ConnectMongo,
  "Dokploy.ConnectMongo",
  (alias: string, database: () => Mongo | Ref<Mongo>) => Effect.Effect<DatabaseConnection>
> {}

export const ConnectMongo = Binding.Service<ConnectMongo>("Dokploy.ConnectMongo");

const SPEC: ConnectSpec = {
  binding: "ConnectMongo",
  engine: "mongo",
  type: "Dokploy.Mongo",
  idField: "mongoId",
  fields: ["databaseUser"],
};

/** The implementation of {@link ConnectMongo}, for the Service implementation. */
export const ConnectMongoLive = Layer.succeed(ConnectMongo, (alias, database) =>
  connect(SPEC, alias, database),
);
