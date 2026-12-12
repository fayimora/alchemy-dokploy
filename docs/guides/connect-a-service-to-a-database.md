# Connect a Service to a database

Use this guide to give a [`Dokploy.Service`](../reference/resources/service.md) program the connection URL of a database that the same stack creates.

The example uses Postgres. `Dokploy.ConnectMySQL`, `Dokploy.ConnectMongo`, and `Dokploy.ConnectRedis` work the same way, each with its own layer.

## Before you start

- The database and the Service must be in the same stack and stage, on the same Dokploy target.
- The database must be one that the stack creates. A binding refuses a database that was adopted by id.
- The database must publish no port. Leave `externalPort` out.
- The database and the Service must run on the same server. Both run on the Dokploy server, or both run on one [`Dokploy.Server`](../reference/resources/server.md).

## Declare the database

Declare the environment and the database in the stack, before the Service. Read the password with `Config.Redacted`, or [generate it](#generate-the-password-instead).

```ts
// alchemy.run.ts
import * as Alchemy from "alchemy";
import * as Dokploy from "alchemy-dokploy";
import { Config, Effect } from "effect";
import Api from "./api.ts";

export default Alchemy.Stack(
  "Shop",
  { providers: Dokploy.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const project = yield* Dokploy.Project("Project", { name: "shop" });
    const environment = yield* Dokploy.Environment("Env", {
      projectId: project.projectId,
      name: "live",
    });
    yield* Dokploy.Postgres("Db", {
      environmentId: environment.environmentId,
      image: "postgres:17.5-alpine",
      databaseName: "shop",
      databaseUser: "shop",
      password: yield* Config.Redacted("DB_PASSWORD"),
    });
    const api = yield* Api;
    return { applicationId: api.applicationId };
  }),
);
```

The password takes 16 to 128 letters, digits, `_`, or `-`.

### Generate the password instead

To let the stack make the password, give the database the `text` of an `Alchemy.Random`. It is made once and kept in state, and you set no `DB_PASSWORD`.

```ts
const dbPassword = yield* Alchemy.Random("DbPassword");
yield* Dokploy.Postgres("Db", {
  // ...the props above
  password: dbPassword.text,
});
```

[A generated password](../reference/resources/postgres.md#a-generated-password) lists the rules.

## Bind the database in the Service

1. Add a driver to the project. The package includes none.

   ```sh
   pnpm add postgres
   ```

2. In the Service implementation, call the binding with an alias and a function that returns the database. Refer to the database by its logical id.
3. Provide the binding's layer.
4. Read `connectionString` inside a request, not while the program starts. Handle its `ConnectionUrlMissing` error, because a fetch handler cannot fail with it.

```ts
// api.ts
import * as Dokploy from "alchemy-dokploy";
import { ref } from "alchemy/Ref";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Redacted from "effect/Redacted";
import postgres from "postgres";

const selectOne = (url: Redacted.Redacted<string>) =>
  Effect.promise(async () => {
    const sql = postgres(Redacted.value(url), { max: 1 });
    try {
      const rows = await sql`SELECT 1 AS ok`;
      return rows[0]?.ok === 1;
    } finally {
      await sql.end();
    }
  });

export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: ref<Dokploy.Environment>("Env"), main: import.meta.url },
  Effect.gen(function* () {
    const orders = yield* Dokploy.ConnectPostgres("Orders", () => ref<Dokploy.Postgres>("Db"));
    return {
      fetch: orders.connectionString.pipe(
        Effect.flatMap(selectOne),
        Effect.map((ok) => HttpServerResponse.text(`postgres:${ok}`)),
        Effect.orElseSucceed(() => HttpServerResponse.text("no database URL", { status: 503 })),
      ),
    };
  }).pipe(Effect.provide(Dokploy.ConnectPostgresLive)),
) {}
```

## Deploy

```sh
export DB_PASSWORD="..."
pnpm exec alchemy deploy
```

The deploy creates the database, then builds and rolls out the Service. The URL reaches the process as `DOKPLOY_POSTGRES_ORDERS_URL`. The key comes from the engine and the alias.

To reach the Service from outside, add a [`Dokploy.Domain`](../reference/resources/domain.md) with `applicationId: api.applicationId` and `port: api.port`.

## Rotate the password

1. Change the value of `DB_PASSWORD`. With `Alchemy.Random`, rename its logical id instead.
2. Deploy.

The provider changes the password in the database first, and rolls out the Service after it. New connections from the old containers can fail until the new containers run.

## Fix a refused binding

- **`ConnectionRefused` at plan.** The function returned something that a binding does not accept. Reason `server` means that the database and the Service run on different servers. [Which databases a binding accepts](../reference/resources/service.md#which-databases-a-binding-accepts) lists the cases.
- **`ServiceBindingRefused` at deploy.** The live database is published, moved, or holds another password than the declared one. Reason `placement` means that the database is not on the Service's own server. [What private means](../reference/resources/service.md#what-private-means) lists the checks.
- **`ConnectionUrlMissing` at runtime.** The process has no value under the binding's key. Deploy the Service again.
