# Deploy to a remote server

Use this guide to register a machine with Dokploy as a remote server, and to run an application on it.

Dokploy reaches a remote server over SSH. [`Dokploy.Server`](../reference/resources/server.md) registers the machine, and a workload names the server with `serverId`.

## Before you start

- Use an owner's or an admin's API key. Every deploy of a registered server needs one. Another role fails with `ReferenceInventoryIncomplete` before any write.
- Have a machine that the Dokploy server can reach over SSH. Dokploy connects as `root` on port 22 unless you set `username` and `port`. Another user needs passwordless sudo.
- Dedicate the machine to Dokploy, with no other local accounts. [Limitations](../reference/limitations.md#remote-servers) gives the reasons.

## Create the SSH key

1. Declare a [`Dokploy.SshKey`](../reference/resources/ssh-key.md) and return its public key.

   ```ts
   // alchemy.run.ts
   import * as Alchemy from "alchemy";
   import * as Dokploy from "alchemy-dokploy";
   import { Effect } from "effect";

   export default Alchemy.Stack(
     "Edge",
     { providers: Dokploy.providers(), state: Alchemy.localState() },
     Effect.gen(function* () {
       const key = yield* Dokploy.SshKey("EdgeKey", {});
       return { publicKey: key.publicKey };
     }),
   );
   ```

2. Deploy. The output shows `publicKey`.

   ```sh
   pnpm exec alchemy deploy
   ```

3. On the machine, add that line to the `authorized_keys` file of the user that Dokploy connects as.

## Register the server

The provider checks the host before it marks the server as its own. The host needs all of these:

- Docker, with an active Swarm of exactly one node. That node must be a ready and active manager.
- The `dokploy-network` network and Dokploy's directory.
- A running container named `dokploy-traefik`.

The `setup` prop decides who installs them.

| `setup` | Who sets up the host |
|---|---|
| `"verify"`, the default | You do. The provider never runs Dokploy's install script. |
| `"install"` | The provider sends Dokploy's install script once, when the check finds something missing. |

A full install of a bare host through the provider has not yet been tested on a remote server. The steps below therefore use `"verify"`.

1. Declare the server after the key.

   ```ts
   const key = yield* Dokploy.SshKey("EdgeKey", {});
   const edge = yield* Dokploy.Server("Edge", {
     ipAddress: "203.0.113.10",
     sshKeyId: key.sshKeyId,
     name: "edge",
   });
   return { publicKey: key.publicKey, serverId: edge.serverId };
   ```

2. Deploy.
3. If the deploy fails with `ServerNotVerified`, read what the host lacks in the message. The provider keeps the registration, and the next deploy checks the same registration again.
4. Set the host up. Open the server in the dashboard and run **Setup Server**. Wait until its setup row reads `done`.
5. Deploy again. The deploy passes once the host meets every requirement.

To let the provider send the install script instead, add `setup: "install"` to the declaration. [`Dokploy.Server`](../reference/resources/server.md) lists the cases that the provider refuses with `ServerSetupRefused`.

## Run an application on the server

1. Add `serverId` to the workload.

   ```ts
   const project = yield* Dokploy.Project("App", { name: "hello" });
   const web = yield* Dokploy.Application("Web", {
     environmentId: project.defaultEnvironmentId,
     name: "web",
     serverId: edge.serverId,
     source: { type: "docker", image: "traefik/whoami:v1.10" },
     ports: [{ published: 8080, target: 80 }],
   });
   ```

2. Deploy.
3. Request the published port on the remote server, not on the Dokploy server.

   ```sh
   curl http://203.0.113.10:8080
   ```

   The response lists the request headers and the container's host name.

A Service, a Compose, a database, a network, and a certificate take `serverId` too. A domain of the application is served by the Traefik of the remote server.

## Turn on Docker cleanup

`Dokploy.Server` creates a server with Docker cleanup off, so the disk of the machine fills unless something else cleans it.

1. Deploy the server first. A deploy that still has to write the ownership marker fails with `ServerMarkerBlocked` when cleanup is already on.
2. Turn on the server's Docker cleanup switch in the dashboard.

The provider never changes that switch. While cleanup is on, the provider sends no update to the server, so a change to `name` fails with `ServerRenameBlocked`. To rename the server, switch cleanup off, rename the server in the dashboard, and switch cleanup on again.

## What you cannot change later

- **The registration.** `ipAddress`, `port`, `username`, and `sshKeyId` are fixed once the server is registered. A change fails the plan with `ServerChangeRefused`.
- **The server of a workload.** A workload never moves between servers, or to and from the Dokploy server. A changed `serverId` fails the plan with the resource's `...ReplacementRefused` error (reason `server`).
- **The server of a bound database.** A Service binds a database only on its own server. See [Connect a Service to a database](connect-a-service-to-a-database.md).

## Remove the server

1. Remove the workloads on the server from the stack, and deploy.
2. Remove the server declaration, and deploy. Destroy forgets the registration and sends nothing to Dokploy. It logs the id of the kept server.
3. If you no longer need the server, remove it in the dashboard.

`alchemy unsafe nuke` refuses most workloads on a remote server. See [Run `alchemy unsafe nuke` safely](run-alchemy-nuke-safely.md#workloads-on-a-remote-server).

[Remote servers](../explanation/remote-servers.md) explains why the provider checks a remote server this way.
