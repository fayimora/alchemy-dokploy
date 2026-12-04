import { connect } from "node:net";
// A Service bound to the stack's MySQL `My`, Mongo `Mo` and Redis `Rd`.
// Each request logs into each with its driver, using only the bound URL,
// and answers three booleans, never a URL or a driver error.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { MongoClient } from "mongodb";
import * as mysql from "mysql2/promise";

/** Whether `login` succeeds with the bound URL, false on any failure. */
const check = (connection: Dokploy.DatabaseConnection, login: (url: string) => Promise<boolean>) =>
  connection.connectionString.pipe(
    Effect.flatMap((url) => Effect.tryPromise(() => login(Redacted.value(url)))),
    // Bounded, so the route answers within a proxy's timeout.
    Effect.timeout("4 seconds"),
    Effect.orElseSucceed(() => false),
  );

const mysqlLogin = async (url: string) => {
  const connection = await mysql.createConnection({ uri: url, connectTimeout: 5_000 });
  try {
    const [rows] = await connection.query("SELECT 1 AS ok");
    return (rows as Array<{ ok: number }>)[0]?.ok === 1;
  } finally {
    await connection.end();
  }
};

const mongoLogin = async (url: string) => {
  const client = new MongoClient(url, { serverSelectionTimeoutMS: 5_000 });
  try {
    await client.connect();
    const answer = await client.db("admin").command({ ping: 1 });
    return answer.ok === 1;
  } finally {
    await client.close();
  }
};

/**
 * `AUTH default <password>` and `PING` over RESP. The `redis` driver does
 * not bundle: its client imports the optional native `@node-rs/xxhash`.
 */
const redisLogin = (url: string) =>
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
    socket.setTimeout(5_000, () => done(false));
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

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url },
  Effect.gen(function* () {
    const shop = yield* Dokploy.ConnectMySQL("Shop", () => ref<Dokploy.MySQL>("My"));
    const docs = yield* Dokploy.ConnectMongo("Docs", () => ref<Dokploy.Mongo>("Mo"));
    const cache = yield* Dokploy.ConnectRedis("Cache", () => ref<Dokploy.Redis>("Rd"));
    return {
      fetch: Effect.gen(function* () {
        const [my, mo, rd] = yield* Effect.all(
          [check(shop, mysqlLogin), check(docs, mongoLogin), check(cache, redisLogin)],
          { concurrency: "unbounded" },
        );
        return HttpServerResponse.text(`mysql:${my} mongo:${mo} redis:${rd}`);
      }),
    };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Dokploy.ConnectMySQLLive, Dokploy.ConnectMongoLive, Dokploy.ConnectRedisLive),
    ),
  ),
) {}
