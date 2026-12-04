// A Dokploy.Service program that imports the package root. Its bundle must
// carry the Service declaration and the bootstrap, and no provider, SDK,
// auth or bundler code.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const greeting = yield* Config.String("SERVICE_GREETING");
    return { fetch: Effect.succeed(HttpServerResponse.text(`service:${greeting}`)) };
  }),
) {}
