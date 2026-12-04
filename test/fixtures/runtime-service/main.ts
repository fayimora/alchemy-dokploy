// A Service whose code changes only through the git-ignored `version.ts`
// beside it, which a test writes before each deploy. Its environment is
// the stack's `Env`.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { version } from "./version.ts";

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url },
  Effect.succeed({ fetch: Effect.succeed(HttpServerResponse.text(`version:${version}`)) }),
) {}
