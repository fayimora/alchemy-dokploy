import * as Binding from "alchemy/Binding";
import type { Ref } from "alchemy/Ref";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { connect, type ConnectSpec, type DatabaseConnection } from "./internal/Connect.ts";
import type { Redis } from "./Redis.ts";

/**
 * Connect a Dokploy.Service to a Redis database this stack created, over
 * Dokploy's internal network. Call it in the Service implementation with an
 * alias and a function that returns the database, declared earlier in the
 * stack, or a `ref` to it by its logical id. The function runs only while
 * the stack is planned, never in the deployed process.
 *
 * The Service's process gets the URL in `DOKPLOY_REDIS_<ALIAS>_URL`:
 * `redis://default:<password>@<host>:6379`, as Redis's `default` user. Read it with `connectionString` inside a request; no driver is
 * included. Provide {@link ConnectRedisLive} on the implementation.
 *
 * @example
 * ```ts
 * const db = yield* Dokploy.ConnectRedis("Orders", () => ref<Dokploy.Redis>("Db"));
 * // Inside a request:
 * const url = yield* db.connectionString;
 * ```
 */
export interface ConnectRedis extends Binding.Service<
  ConnectRedis,
  "Dokploy.ConnectRedis",
  (alias: string, database: () => Redis | Ref<Redis>) => Effect.Effect<DatabaseConnection>
> {}

export const ConnectRedis = Binding.Service<ConnectRedis>("Dokploy.ConnectRedis");

const SPEC: ConnectSpec = {
  binding: "ConnectRedis",
  engine: "redis",
  type: "Dokploy.Redis",
  idField: "redisId",
  fields: [],
};

/** The implementation of {@link ConnectRedis}, for the Service implementation. */
export const ConnectRedisLive = Layer.succeed(ConnectRedis, (alias, database) =>
  connect(SPEC, alias, database),
);
