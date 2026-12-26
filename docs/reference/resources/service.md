# `Dokploy.Service`

An Effect HTTP program that Dokploy builds and runs as one application.

```ts
export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: environment, main: import.meta.url, port: 3000 },
  Effect.gen(function* () {
    const greeting = yield* Config.String("GREETING");
    return { fetch: Effect.succeed(HttpServerResponse.text(greeting)) };
  }),
) {}

// In the stack:
const api = yield* Api;
yield* Dokploy.Domain("Web", { applicationId: api.applicationId, host: "api.example.com", port: api.port });
```

## Declaration

- Declare a Service only as a class with a logical id, the props, and an inline implementation that returns `{ fetch }`.
- Any other form throws `ServiceDeclarationUnsupported`.
- An implementation that returns no fetch handler fails with `ServiceProgramRefused`. So does an implementation that returns RPC methods besides the fetch handler.
- A stack that declares a Service needs `Dokploy.providers()`, because the plan builds the code.

## Props

- `environmentId` names the environment. See [Accepted `environmentId` values](#accepted-environmentid-values).
- `main` is the program's module. Give it as `import.meta.url`, as a local path, or as `Output.literal` of one.
- `port` is the port that the program listens on and that a `Dokploy.Domain` routes to. The default is 3000, and the range is 1024 to 65535.
- `env` adds plain or `Redacted` values to the process env.
- `serverId` selects a remote server registered with [`Dokploy.Server`](server.md). If you omit it, the Service runs on the Dokploy server.
- `reuploadRevision` is opaque. Change it to upload the local code again after another writer changed what runs.

Any other output as `main`, such as another resource's attribute, is not known when the plan builds the code. It fails the plan with `ServiceInvalidProps`.

### Accepted `environmentId` values

`environmentId` accepts these values:

- An id.
- A `Dokploy.Environment` declared in the same stack.
- `Environment.ref(id)`.
- A `ref` to an `Environment` by its logical id in the same stack and stage.

A ref to another stack or stage fails the plan with `ServiceInvalidProps`. So does a ref to a logical id that is not an Environment declared earlier.

### Refused props

These props fail the plan with `ServiceInvalidProps` before the provider reads anything:

- An unknown prop.
- An empty `serverId`.
- An env key that is not a variable name.
- A reserved env key.

The reserved env keys are:

- `PORT` and the `ALCHEMY_` keys, which the Service sets itself.
- `HOST`, which the Service reserves and does not set. The program listens on every address.
- `DOKPLOY_` keys, which belong to the deployer.
- Loader settings such as `NODE_OPTIONS` and `LD_PRELOAD`.

## Attributes

| Attribute | Value |
|---|---|
| `applicationId` | The application id. |
| `appName` | The application name. |
| `environmentId` | The application's environment id. |
| `port` | The port the program listens on. |
| `bundleHash` | The bundle's hash. |
| `serverId` | The remote server id, when the Service runs on a remote server. |
| `nodeId` | The recorded Swarm node id, when the Service runs on a remote server. |

`imageId`, `serviceId`, and `observedDeploymentId` are evidence of the last rollout. Do not build on them.

## Ownership

- The provider never adopts an application as a Service.
- The provider marks the application that it creates with a label that names the stack, stage, logical id, and application id. It checks that label before every write.
- When the answer to a create is lost, the next deploy finds the application again by a one-time name. The provider never sends a second create.
- The deploy forgets the name only if Dokploy refuses the create before inserting the row or if a check stops the send. The provider recognizes Dokploy's refusal by its status and exact message. A failed node read just before the create is one check that can stop the send.
- After any other failure, such as a 401 or 403 whose body a proxy replaced, the deploy looks for the row. It fails with `ServiceCreateUnconfirmed` when no row holds the name.

## Requirements

A Service needs the following:

- An API key of an owner or admin that can read Docker containers.
- A Dokploy release that the provider was tested against.
- A Swarm of exactly one node that is ready and active.
- The pinned Node base image on the server, or access to pull it, because Dokploy builds the image on the server.

The provider checks these requirements at these points:

- Before it creates anything, the provider checks that the environment exists and that the key can list containers.
- Before the first write of every deploy, it checks the release. It fails with [`UnsupportedDokployVersion`](../errors.md#credential-and-target-errors) on another release. A deploy with nothing to write only reads.
- On the Dokploy server, the provider reads the Swarm nodes before the create and before every rollout. When there is not exactly one node, it fails with `ServiceSingleNodeRequired`. The error names how many nodes it found and how many were ready.

For the checks on a remote server, see [Remote servers](#remote-servers).

## Remote servers

`serverId` runs the Service on a remote server, for example `serverId: edge.serverId`. Dokploy v0.31.4 uses `unzipDrop` in `utils/builders/drop.ts` to copy each upload to that server over SFTP. Dokploy builds the image there and runs the Service on that server's Swarm. The provider checks the bundle label using that server's Docker.

The server must be active, be a deploy server, and have an SSH key. Its Swarm must have exactly one node, a ready and active manager. Otherwise the deploy fails with `WorkloadServerUnusable` and writes nothing. A server that the provider cannot reach fails the deploy like any failed read, subject to the drift checks below.

The provider records the Swarm node as `nodeId`. It checks the server and its node again before the create, the ownership label write, each other write, the upload, and the rollout proof. A later deploy or destroy on another node fails with `WorkloadServerUnusable` (reason `node-changed`).

The provider brackets each container listing with two reads of the node. Before the deploy writes the config or uploads the bundle, it needs a listing that passes both node checks. It retries the whole listing and its node checks for up to 30 seconds. If no listing passes, the deploy fails with `ServiceContainersUnverified` and sends neither the config nor the upload.

These checks follow the Dokploy v0.31.4 source. Their tests use a fake.

## Env

The process gets these variables:

- The `env` prop.
- Every value that a config read in the implementation captured during the plan.
- `PORT`, `ALCHEMY_STACK_NAME`, `ALCHEMY_STAGE`, and `ALCHEMY_PHASE=runtime`.
- `ALCHEMY_CAPABILITIES`, when the program builds named Alchemy terms such as AI tools. Alchemy records there which bindings each one may use.

A config read returns the string exactly as it was set. An empty string counts as set, and a value such as `"1.0"` or `'"quoted"'` is not parsed as JSON.

The provider refuses these values:

- A key that both the `env` prop and a config read set fails with `ServiceEnvRefused`, even with equal values.
- A key that two config reads set with different values fails with `ServiceEnvRefused`.
- A captured value that holds a `Redacted` value inside it, such as an object with a secret field, fails with `ServiceEnvRefused` (reason `nested-redacted`). The error names only the key. The process would otherwise get a placeholder. A whole `Redacted` value is fine.
- A value with Dokploy's `${{...}}` interpolation is refused.

The env is stored and delivered as follows:

- The env reaches the container through Swarm and never through a `.env` file in the build.
- Captured values and `Redacted` props sit in Alchemy state with the other props. They are plain text unless the state store encrypts them.
- A literal in the program's source ships in the bundle.

## The bundle

`main` and its imports must bundle into self-contained JavaScript, within these limits:

- At most 1,024 files.
- At most 16 MiB per file and in the archive.
- At most 32 MiB expanded.

The image runs the bundle on a pinned Node base image.

## Network

- The port is not published on the host. A [`Domain`](domain.md) routes to it through Traefik on the server where the Service runs.
- The container joins `dokploy-network`, which every project on the server shares. Any container on that network can reach the port.

## What a deploy sends

Each deploy that has something to roll out runs these steps:

1. It bundles `main` and its imports into one Node file.
2. It uploads the bundle once, with a generated Dockerfile.
3. It waits until the new containers run that bundle and pass their health check.

- Every plan builds the bundle of each Service whose `main` is known, creates included, and records the bundle's hash.
- A `main` that does not build fails the plan before any request.
- A code change plans an update. A new `main` that builds the same bytes restarts nothing.

A deploy rolls out in these cases. The plan shows each case as an update.

- The code, `port`, `env`, or `reuploadRevision` changed.
- The last deploy did not finish.
- The last proof was for another port.
- The Swarm service does not run the declared env. That happens after an env is saved in the dashboard without a deploy, or after a `PORT` change in the Swarm service.

A deploy that rolls out sends exactly one upload of the whole archive. A deploy with nothing to roll out sends nothing.

When the code changes between the plan and the deploy, the deploy fails with `ServicePlanStale` before any write. That includes a first create.

## Rollout proof

A rollout succeeds when all of these conditions hold:

- The deployment row is done.
- Every running container carries the new bundle label on one image id, and passes its health check for the settle window.
- No container with the previous label is left.
- After the first rollout, Swarm's update reads completed. The first rollout creates the service, so it has no update state to read.

The proof has these limits:

- The health check is a TCP connect to the port. It proves a listener, not that a route answers.
- The image id and the service id need not change between rollouts. The same bytes build the same image, and the service is updated in place.
- The proof is time-bound. It does not catch a program that fails after the deploy returns.

### A program that dies at start

A program that dies at start makes Swarm roll back to the previous container while the row reads `done`. The deploy then fails with `ServiceRolloutFailed`.

The service now names an image tag that points at the failing build. The next restart of the surviving container therefore runs the broken code. A health failure, a node reboot, or an eviction causes such a restart.

Deploy a working version to fix it. The provider never uploads anything again by itself.

## Other writers

- Each plan reads the application, also when nothing changed. It checks the ownership label, the environment and organization, and the settings that the provider refuses. When one of them changed, the plan fails before any write.
- The plan also compares the deployment rows, queue, Swarm service, and running containers with the last proof.
- A dashboard upload or deploy since the last proof fails the plan with `ServiceDrifted`, which names what changed and writes nothing.
- The provider compares the same observations with the last proof before retrying a rollout whose upload never went out. If the server drops after the config write but before the upload, the config write explains no new deployment row, bundle, or image.
- A reading with no running container to compare never counts as unchanged. The plan reads again for up to 30 seconds, then fails with `ServiceDriftUnverified`, which names the reason and writes nothing. A retry usually succeeds once the container runs again.
- In either case, change `reuploadRevision` to upload the local code again.

A failed read of a remote server does not count as an empty listing. If the plan cannot verify the running service, it fails with `ServiceDriftUnverified` (reason `service-unverifiable`) and uploads nothing. For a settled Service, if Dokploy cannot reach the server on the first node read, the plan fails with the same error and reason `server-unreachable`. In that case, `alchemy drift` reports `unverified`. A permission refusal, an unusable server, or a different node keeps its own error.

## Drift

- `alchemy drift` reads the same observations and writes nothing.
- It returns the recorded attributes and keeps the recorded proof. The `drift` field names what changed:
  - `ownership`
  - `moved`
  - `unverified`
  - The rollout categories of `ServiceDrifted`
- It reports an application that no longer answers as missing only once the environment's list shows the application gone too.
- Drift repair cannot record what it writes in state. A Service that needs any write therefore fails repair with `ServiceRepairNeedsDeploy`. Run a normal deploy instead.

## Moved applications

Every deploy and destroy fails with `ServiceMoved`, and writes nothing, in these cases:

- The application moved to another environment.
- The application's environment now belongs to another organization.

The error names which case applies. If the dashboard moves an application to another server, the provider also fails with `ServiceMoved` (part `server`). Destroy fails with `ServiceMoved` (part `appName`) if the application name no longer matches state. The application name identifies its Swarm service. Move the application back, or remove it from state.

## Database bindings

`Dokploy.ConnectPostgres`, `Dokploy.ConnectMySQL`, `Dokploy.ConnectMongo`, and `Dokploy.ConnectRedis` give the program the connection URL of a database that the same stack creates.

To use a binding, do the following in the implementation:

1. Call the binding with an alias and a function that returns the database.
2. Provide the binding's layer.
3. Read `connectionString` inside a request.

```ts
export default class Api extends Dokploy.Service<Api>()(
  "Api",
  { environmentId: environment, main: import.meta.url },
  Effect.gen(function* () {
    const orders = yield* Dokploy.ConnectPostgres("Orders", () => ref<Dokploy.Postgres>("Db"));
    return {
      fetch: Effect.gen(function* () {
        const url = yield* orders.connectionString; // Redacted
        // open a connection with your own driver
        return HttpServerResponse.text("ok");
      }).pipe(
        // A fetch handler cannot fail with ConnectionUrlMissing.
        Effect.orElseSucceed(() => HttpServerResponse.text("no database URL", { status: 503 })),
      ),
    };
  }).pipe(Effect.provide(Dokploy.ConnectPostgresLive)),
) {}
```

### Which databases a binding accepts

The function must return a database declared in the same stack, or a `ref` to one by its logical id in the same stack and stage. The database must be on the same Dokploy target as the Service. Declare the database in the stack before the Service.

The plan fails with `ConnectionRefused`, which names the alias and the reason, when the function returns any of these:

- An Effect, an id string, or an output.
- A database of another stack.
- A database of another engine.
- A database adopted by id.
- A database that is not declared in the stack.
- A database whose password is not a `Redacted` value, a `Config.Redacted` read outside the Service implementation, or the `text` of an `Alchemy.Random`.
- A database whose props refer back to the Service. The same applies when a resource or Action that those props name refers back to the Service. Destroy could then remove the database first.

The binding never evaluates what it refuses. It never shows an alias that it refuses as malformed.

### Alias and env key

- The alias is a letter followed by up to 47 letters, digits, or `_`.
- The URL reaches the process in `DOKPLOY_<ENGINE>_<ALIAS>_URL`, in upper case. An example is `DOKPLOY_POSTGRES_ORDERS_URL`.
- Calling a binding again with the same alias and the same database is the same binding.
- Two bindings of one Service with the same key and different databases fail with `ConnectionRefused`.
- The `env` prop cannot set a `DOKPLOY_` key, so a binding key never collides with it.

### Connection URLs

| Engine | URL | User |
|---|---|---|
| Postgres | `postgresql://<user>:<password>@<appName>:5432/<databaseName>` | The database user. |
| MySQL | `mysql://<user>:<password>@<appName>:3306/<databaseName>` | The application user, never root. |
| Mongo | `mongodb://<user>:<password>@<appName>:27017/?authSource=admin&directConnection=true` | Mongo's root user, which lives in `admin`. |
| Redis | `redis://default:<password>@<appName>:6379` | The default user. |

Each part of a URL is percent-encoded on its own. The binding configures no TLS.

### Bindings at runtime

- In the deployed process, a binding reads only its own key.
- A missing or empty key fails `connectionString` with `ConnectionUrlMissing`, which names the key. Nothing falls back to `DATABASE_URL` or another key, and the function that returns the database never runs.
- Reading `connectionString` during the plan is a defect, `ConnectionRuntimeOnly`.
- No driver is included. Bundle the driver that the program imports.
- The `redis` 6 package does not bundle, because its client imports the optional native `@node-rs/xxhash`.

### What private means

Private means that the database publishes no port. The database is reachable only on the `dokploy-network` of the server it runs on. Every service on that server can reach it. That is not a firewall.

Anyone who can read the application in Dokploy, or inspect its containers in Docker, can read the URLs in its env.

Before every rollout, the provider checks each bound database in Dokploy. It fails the deploy with `ServiceBindingRefused`, before any application write, in these cases:

- The database has `externalPort`, or Dokploy shows it published.
- The database is on another server than the Service, gone, relabeled, or moved out of the environment and organization that it was created in.
- The database's running Swarm service publishes a port, or joins any network but `dokploy-network`.
- The database's password is not applied yet.
- Dokploy holds another password than the declared one, as after a change in the dashboard.

Deploy the database first, then the Service. The provider compares the passwords in memory and never shows them.

The checks run when the Service is created or its code, env, or bindings change. A deploy that changes nothing writes nothing and checks no binding. If a dashboard change takes a database off `dokploy-network`, the provider does not check it again until a deploy runs those checks. A binding does not require a running database. A stopped database still binds, but the URL does not connect until the database runs again.

### Database placement

The Service reaches the database by host name only on its own server's Swarm. Both must run on the Dokploy server or on the same remote server.

- When the plan checks bindings and knows both `serverId` values, a mismatch fails with `ConnectionRefused` (reason `server`). Omitting one id and setting the other counts as a mismatch. The `sides` field identifies which resource runs on a remote server and does not show a server id.
- The plan checks resolved outputs too. For example, adding a binding from a deployed Service to a deployed database on another server fails before the provider makes a URL.
- The plan for a new Service does not check bindings. If the Service is new or the plan has not resolved either server id, the deploy checks placement. The provider does not check a binding that the declaration drops.
- The database's recorded server and the server its row shows must both be the Service's server. If the Service runs on the Dokploy server, both must indicate the Dokploy server. Otherwise the deploy fails with `ServiceBindingRefused` (reason `placement`) before any write or URL creation.

On a remote server, all other binding checks still apply. The database must also record the Swarm node that the Service runs on. The provider reads the database's Swarm service and the server's `dokploy-network` on that server, between two reads of the recorded node.

- If the provider cannot read the server or node, the deploy fails and writes nothing. A failed read does not prove that the database publishes no port.
- The second node read must agree before the provider uses any result from the intervening reads, including failures.
- If Docker cannot show that the Swarm service exists or is gone, the deploy fails with `ServiceBindingRefused` (reason `unverified`). A `dokploy-network` that Docker does not show fails the same way.
- A failed Docker read keeps its own error. For the Swarm service check, only a service that Docker shows is gone fails with reason `placement`.

These checks follow the Dokploy v0.31.4 source. Dokploy builds the database's Swarm service on its own server's Docker with the same networks. The unit tests use a fake. The live test in `test/live/remote/ServiceBindings.test.ts` binds a Service on the remote test server to Postgres and Redis on that same server. It also refuses a database on the Dokploy server without sending any change to Dokploy.

### Binding changes

- A binding change plans an update and rolls out once when it changes the env, or the database or password revision that a binding uses. The rollout sends one upload of the same bundle.
- A binding change that leaves all of them unchanged plans nothing.
- The provider puts no URL or password in the bundle or its hash. A literal in the program's source still ships in the bundle.
- Removing a binding writes the whole env again without the key.
- A password change runs in the database first, and the Service rolls out after it. New connections from the old containers can fail until the new containers run.

## Destroy

- Destroy needs no source files.
- Destroy waits for queued deploys, removes the application once, checks that the application is gone, and waits for its tasks to stop.
- Dokploy tries to delete the stored code with the application, but ignores a failure to remove it.
- Destroy fails with `ServiceHasDomains` while the application holds a domain that no resource of the stack manages. Dokploy would delete that domain with the application. The stack's own `Dokploy.Domain` resources go first.
- Dokploy keeps the built image `<appName>:latest`, earlier images, their layers, and the build cache. The provider does not prune them.
- Destroy removes the Service before the databases that it binds.

On a remote server, Dokploy answers a delete even when it could not reach the server. The provider checks that the Swarm service is gone on the recorded node, even if a read already found the application row gone. It runs the same check if the Service never deployed. If the provider cannot confirm removal within 30 seconds, destroy fails with `ApplicationServiceRemovalUnconfirmed` and keeps the Service in state.

The last row read before the delete must still show the recorded owner, environment, application name, and server. The row must also have no domain. If the application moved to another server, destroy fails with `ServiceMoved` (part `server`) and deletes nothing on either machine. Built images stay on the remote server.

## Replacement

A Service never moves. For an existing Service, changing, adding, or removing `serverId` fails the plan with `ServiceReplacementRefused` (reason `server`). The plan fails the same way if it cannot resolve the declared server id.

When the application row is gone, Dokploy may still be removing the Swarm service over SSH, or it may have failed to remove it. Before the plan replaces a remote Service, it waits up to 30 seconds for Docker on the recorded node to show the old Swarm service gone. Otherwise the plan fails with `ServiceReplacementUnproven` and creates nothing. A resumed replacement checks again before any create or upload.

## Nuke

- Nuke lists only applications whose Service label names their own id. It deletes such an application only while the application holds no domain.
- Nuke cannot find `Dokploy.Domain` resources. Remove the routes of a Service by hand before a nuke can delete it.
- Nuke removes the Service before the databases that it binds. Nuke deletes no database while any Service remains on the target.
- Nuke has no record of the node. For a Service on a remote server, it fails with `ServiceNukeRemoteRefused` and deletes nothing for that Service.
