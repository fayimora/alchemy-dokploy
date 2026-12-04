// A Dokploy.Service program that imports the package root and binds one
// database of each engine. Its bundle must carry the Service declaration,
// the bindings and the bootstrap, and no provider, SDK, auth or bundler
// code. In the deployed process no supplier may run.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

const supplierRan = (): never => {
  throw new Error("A binding ran its supplier in the deployed process");
};

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const connections = [
      yield* Dokploy.ConnectPostgres("Orders", supplierRan),
      yield* Dokploy.ConnectMySQL("Orders", supplierRan),
      yield* Dokploy.ConnectMongo("Orders", supplierRan),
      yield* Dokploy.ConnectRedis("Cache", supplierRan),
    ];
    return {
      fetch: Effect.gen(function* () {
        const found = yield* Effect.forEach(connections, (connection) =>
          connection.connectionString.pipe(
            Effect.map((url) => `${connection.key}=${Redacted.value(url).startsWith("fixture:")}`),
            Effect.catchTag("Dokploy.ConnectionUrlMissing", (error) =>
              Effect.succeed(`${error.key}=missing`),
            ),
          ),
        );
        return HttpServerResponse.text(found.join(","));
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Dokploy.ConnectPostgresLive,
        Dokploy.ConnectMySQLLive,
        Dokploy.ConnectMongoLive,
        Dokploy.ConnectRedisLive,
      ),
    ),
  ),
) {}
