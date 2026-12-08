# Adopt existing resources

Use this guide to manage a resource that already exists in Dokploy, such as a project that someone made in the dashboard.

## Check that the resource can be adopted

These resources can be adopted. Each one is named by the listed prop.

| Resource | Prop that names the existing resource |
|---|---|
| `Dokploy.Tag` | `name` |
| `Dokploy.Project` | `projectId` |
| `Dokploy.Environment` | `environmentId` |
| `Dokploy.Application` | `applicationId` |
| `Dokploy.Domain` | `domainId` |
| `Dokploy.Postgres`, `Dokploy.MySQL`, `Dokploy.MariaDB`, `Dokploy.Mongo`, `Dokploy.Redis` | `postgresId`, `mysqlId`, `mariadbId`, `mongoId`, `redisId` |
| `Dokploy.Member` | `userId` |

No other resource can be adopted. To read a destination, a registry, or a GitHub connection without managing it, use its `lookup`.

[`Dokploy.InstanceMaintenancePolicy`](../reference/resources/instance-maintenance-policy.md#claim) is claimed in a similar way, with its own rules.

## Adopt the resource

1. Declare the resource with its id, and add `adopt(true)`.

   ```ts
   import { adopt } from "alchemy/AdoptPolicy";

   const legacy = yield* Dokploy.Project("Legacy", { projectId: "Xyz123" }).pipe(adopt(true));
   ```

2. If the resource has an env, decide what to do with it before you deploy.

   - To keep the live env as it is, leave `env` out.
   - To manage the env, declare every key that the live env holds. A missing key fails the deploy with an `...AdoptionWouldDropEnvKeys` error, which names the keys.

3. Deploy.

   ```sh
   pnpm exec alchemy deploy
   ```

   The first deploy only records the adoption. It attaches the ownership marker where the resource has one, and applies no props.

4. Deploy again to apply the props.

To adopt everything that conflicts with the stack in one deploy, pass `--adopt` to `alchemy deploy` and leave `adopt(true)` out.

## Adopt an application

An application needs its environment and its source in the declaration.

```ts
const web = yield* Dokploy.Application("Web", {
  environmentId: "Env123",
  applicationId: "App456",
  source: { type: "docker", image: "registry.example.com/acme/web:2.1" },
}).pipe(adopt(true));
```

- The first deploy writes only the ownership label and deploys nothing.
- A later deploy applies the props, and deploys once if it has to rewrite anything.
- Adoption records no ports. A live port with the same key as a declared port fails with `PortConflict`.

[Adoption of an application](../reference/resources/application.md#adoption) lists every refusal.

## Adopt a database

A database needs its image, name, user, and password in the declaration. The name and the user must match the live database.

```ts
const db = yield* Dokploy.Postgres("Db", {
  environmentId: "Env123",
  postgresId: "Pg789",
  image: "postgres:17.5-alpine",
  databaseName: "app",
  databaseUser: "app",
  password: yield* Config.Redacted("DB_PASSWORD"),
}).pipe(adopt(true));
```

If the declared password differs from the one that Dokploy holds, a later deploy changes the password. [Adoption of a database](../reference/resources/postgres.md#adoption) lists the conditions.

## Know what an adopted resource cannot do

- Destroy never deletes an adopted resource. It removes the ownership marker, where the resource has one, and drops the state.
- The provider never replaces an adopted resource. If the resource is gone, the plan fails with a `...ReplacementRefused` error.
- The id cannot change once it is deployed.

## Back out of an adoption

Until its first deploy succeeds, an adopted resource is a candidate. A candidate shows `claimed: false` in its attributes.

- To leave a candidate behind, remove the declaration and deploy. The candidate stays unchanged.
- If you only remove the id from the declaration, the deploy fails with an `...AdoptionWithdrawn` error. A changed name does the same for a tag. Set the id again, or remove the whole declaration.

[Ownership and adoption](../explanation/ownership-and-adoption.md) explains why adoption takes two deploys.
