// A Service bound to the stack's Postgres `Db`. Each request opens a new
// connection with only the bound URL, runs `SELECT 1` and answers whether
// it worked, whether the image holds a `.env` file, and the program
// version, never the URL, a file's contents or a driver error. The version
// comes from the git-ignored `version.ts` beside it, which a test writes
// before each deploy.
import { existsSync } from "node:fs";
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import postgres from "postgres";
import { version } from "./version.ts";

/**
 * Whether `SELECT 1` runs with the URL. The server cancels the query after
 * three seconds, and the route's own four-second deadline closes the client.
 */
const selectOne = (url: Redacted.Redacted<string>) =>
  Effect.tryPromise(async (signal) => {
    const sql = postgres(Redacted.value(url), {
      max: 1,
      connect_timeout: 3,
      connection: { statement_timeout: 3_000 },
      onnotice: () => {},
    });
    const close = () => void sql.end({ timeout: 0 });
    signal.addEventListener("abort", close);
    try {
      const rows = await sql`SELECT 1 AS ok`;
      return rows[0]?.ok === 1;
    } finally {
      signal.removeEventListener("abort", close);
      await sql.end({ timeout: 0 });
    }
  }).pipe(Effect.timeout("4 seconds"));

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
        // The image's working directory, where `COPY . .` would put one.
        const envFile = existsSync("/app/.env") || existsSync(".env");
        return HttpServerResponse.text(`postgres:${ok} envfile:${envFile} version:${version}`);
      }),
    };
  }).pipe(Effect.provide(Dokploy.ConnectPostgresLive)),
) {}
