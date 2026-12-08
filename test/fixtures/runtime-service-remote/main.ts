// The remote live test's Service program, apart from the other fixtures so
// no two tests write one version file. Its code changes only through the
// git-ignored `version.ts` beside it, which the test writes before each
// deploy. The test declares the Service on the remote test server with
// this module as its `main`; this declaration is the one the bundle runs.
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
