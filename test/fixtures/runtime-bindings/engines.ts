import { connect } from "node:net";
// A Service bound to the stack's MySQL `My`, Mongo `Mo` and Redis `Rd`.
// Each request logs into each with its driver, using only the bound URL,
// and answers three booleans, never a URL or a driver error. Mongo's
// answer also proves the login: `ping` alone needs no credentials.
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { MongoClient } from "mongodb";
import * as mysql from "mysql2";

type Login = (url: string, signal: AbortSignal) => Promise<boolean>;

/**
 * Whether `login` succeeds with the bound URL, false on any failure. The
 * route answers within a proxy's timeout: the login is aborted after four
 * seconds, which closes its client.
 */
const check = (connection: Dokploy.DatabaseConnection, login: Login) =>
  connection.connectionString.pipe(
    Effect.flatMap((url) => Effect.tryPromise((signal) => login(Redacted.value(url), signal))),
    Effect.timeout("4 seconds"),
    Effect.orElseSucceed(() => false),
  );

/**
 * The client exists before its handshake, so a cancellation during the
 * handshake closes it too, and no query starts after one.
 */
const mysqlLogin: Login = async (url, signal) => {
  signal.throwIfAborted();
  const connection = mysql.createConnection({
    uri: url,
    connectTimeout: 3_000,
    // MySQL 8.4 needs TLS for a fresh login. This test container signs its own certificate.
    ssl: { rejectUnauthorized: false },
  });
  const close = () => connection.destroy();
  signal.addEventListener("abort", close);
  try {
    await new Promise<void>((resolve, reject) => {
      connection.once("connect", () => resolve());
      connection.once("error", reject);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    signal.throwIfAborted();
    const [rows] = await connection.promise().query({ sql: "SELECT 1 AS ok", timeout: 3_000 });
    return (rows as Array<{ ok: number }>)[0]?.ok === 1;
  } finally {
    signal.removeEventListener("abort", close);
    connection.destroy();
  }
};

/** The users a Mongo connection authenticated as, by user and auth database. */
const mongoUsers = async (url: string, signal: AbortSignal) => {
  const client = new MongoClient(url, {
    serverSelectionTimeoutMS: 3_000,
    connectTimeoutMS: 3_000,
    socketTimeoutMS: 3_000,
  });
  const close = () => void client.close(true);
  signal.addEventListener("abort", close);
  try {
    await client.connect();
    const status = await client.db("admin").command({ connectionStatus: 1 });
    const users = (status.authInfo?.authenticatedUsers ?? []) as Array<{
      user: string;
      db: string;
    }>;
    return status.ok === 1 ? users : undefined;
  } finally {
    signal.removeEventListener("abort", close);
    await client.close(true);
  }
};

/**
 * Whether the bound URL authenticates as its own user against `admin`,
 * and the same server without the URL's credentials authenticates no one.
 * `ping` alone needs no login.
 */
const mongoLogin: Login = async (url, signal) => {
  const parsed = new URL(url);
  const users = await mongoUsers(url, signal);
  const signedIn =
    users?.length === 1 &&
    users[0]!.user === decodeURIComponent(parsed.username) &&
    users[0]!.db === "admin";
  const anonymous = await mongoUsers(
    `mongodb://${parsed.host}/?directConnection=true`,
    signal,
  ).catch(() => undefined);
  return signedIn && anonymous?.length === 0;
};

/**
 * `AUTH default <password>` and `PING` over RESP. The `redis` driver does
 * not bundle: its client imports the optional native `@node-rs/xxhash`.
 */
const redisLogin: Login = (url, signal) =>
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
