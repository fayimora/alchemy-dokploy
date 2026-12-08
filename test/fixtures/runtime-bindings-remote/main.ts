// The remote bindings live test's Service program: a Service bound to the
// stack's Postgres `Db` and Redis `Rd`, all three on the remote test
// server. Each request logs into each database with only its bound URL and
// answers two booleans, never a URL or a driver error. The test declares
// the Service with this module as its `main` and the same bindings; this
// declaration is the one the bundle runs.
import { connect } from "node:net";
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import postgres from "postgres";

/**
 * Whether `SELECT 1` runs with the URL. The server cancels the query after
 * three seconds, and the route's own four-second deadline closes the client.
 */
const postgresLogin = (url: string, signal: AbortSignal) =>
  (async () => {
    const sql = postgres(url, {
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
  })();

/**
 * `AUTH default <password>` and `PING` over RESP. The `redis` driver does
 * not bundle: its client imports the optional native `@node-rs/xxhash`.
 */
const redisLogin = (url: string, signal: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    const parsed = new URL(url);
    const command = (...parts: ReadonlyArray<string>) =>
      `*${parts.length}\r\n${parts.map((part) => `$${Buffer.byteLength(part)}\r\n${part}\r\n`).join("")}`;
    const socket = connect({ host: parsed.hostname, port: Number(parsed.port) });
    let answer = "";
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(3_000, () => done(false));
    signal.addEventListener("abort", () => done(false));
    socket.on("error", () => done(false));
    socket.on("connect", () =>
      socket.write(
        command("AUTH", decodeURIComponent(parsed.username), decodeURIComponent(parsed.password)) +
          command("PING"),
      ),
    );
    socket.on("data", (chunk) => {
      answer += chunk.toString("utf8");
      if (answer.split("\r\n").length > 2) done(answer === "+OK\r\n+PONG\r\n");
    });
  });

/** Whether `login` succeeds with the bound URL within four seconds; false on any failure. */
const check = (
  connection: Dokploy.DatabaseConnection,
  login: (url: string, signal: AbortSignal) => Promise<boolean>,
) =>
  connection.connectionString.pipe(
    Effect.flatMap((url) => Effect.tryPromise((signal) => login(Redacted.value(url), signal))),
    Effect.timeout("4 seconds"),
    Effect.orElseSucceed(() => false),
  );

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url },
  Effect.gen(function* () {
    const orders = yield* Dokploy.ConnectPostgres("Orders", () => ref<Dokploy.Postgres>("Db"));
    const cache = yield* Dokploy.ConnectRedis("Cache", () => ref<Dokploy.Redis>("Rd"));
    return {
      fetch: Effect.gen(function* () {
        const [pg, rd] = yield* Effect.all(
          [check(orders, postgresLogin), check(cache, redisLogin)],
          { concurrency: "unbounded" },
        );
        return HttpServerResponse.text(`postgres:${pg} redis:${rd}`);
      }),
    };
  }).pipe(Effect.provide(Layer.mergeAll(Dokploy.ConnectPostgresLive, Dokploy.ConnectRedisLive))),
) {}
