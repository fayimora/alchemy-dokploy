// A Service bound to the stack's Postgres `Db`. Each request opens a new
// connection with only the bound URL, runs `SELECT 1` and answers whether
// it worked and the program version, never the URL or a driver error. The
// version comes from the git-ignored `version.ts` beside it, which a test
// writes before each deploy.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import postgres from "postgres";
import { version } from "./version.ts";

const selectOne = (url: Redacted.Redacted<string>) =>
  Effect.tryPromise(async () => {
    const sql = postgres(Redacted.value(url), { max: 1, connect_timeout: 5, onnotice: () => {} });
    try {
      const rows = await sql`SELECT 1 AS ok`;
      return rows[0]?.ok === 1;
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url },
  Effect.gen(function* () {
    const orders = yield* Dokploy.ConnectPostgres("Orders", () => ref<Dokploy.Postgres>("Db"));
    return {
      fetch: Effect.gen(function* () {
        const ok = yield* orders.connectionString.pipe(
          Effect.flatMap(selectOne),
          Effect.orElseSucceed(() => false),
        );
        return HttpServerResponse.text(`postgres:${ok} version:${version}`);
      }),
    };
  }).pipe(Effect.provide(Dokploy.ConnectPostgresLive)),
) {}
