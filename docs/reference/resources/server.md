# `Dokploy.Server`

A remote server that Dokploy deploys to over SSH. The provider registers and verifies the server, can run Dokploy's install script, and can look up an existing registration.

```ts
const key = yield* Dokploy.SshKey("EdgeKey", {});
// Add key.publicKey to the host user's authorized_keys, then:
const edge = yield* Dokploy.Server("Edge", {
  ipAddress: "203.0.113.10",
  sshKeyId: key.sshKeyId,
  name: "edge",
});

const existing = Dokploy.Server.lookup({ serverId: "..." });
```

The provider's rules follow the Dokploy v0.31.4 source and observations on a remote test server. The unit tests use a fake Dokploy server.

## Props

| Prop | Default | Value |
|---|---|---|
| `ipAddress` | Required | The address or host name that Dokploy connects to. No whitespace. |
| `sshKeyId` | Required | The [SSH key](ssh-key.md) that Dokploy connects with. The id has 1 to 64 letters, digits, `_`, or `-`. |
| `port` | 22 | The SSH port. |
| `username` | `root` | The SSH user. Another user needs passwordless sudo. If Docker is present, only `root` can use `setup: "install"`. |
| `name` | A generated name | The display name. It changes in place while Docker cleanup is off. |
| `setup` | `"verify"` | Either `"verify"` or `"install"`. See [Setup](#setup). |

An invalid prop fails with `ServerInvalidProps`, which names the field, before the provider sends a request.

The declaration checks an `sshKeyId` that is already known. An invalid id makes the declaration die with `ServerInvalidProps` before the plan can record the value. The declaration checks the id even if other props wait on another resource or a state row already exists. It also checks when the id is a `Config` or the props are an Effect. The declaration records a `Config` as the string it checked so the plan cannot resolve it to a different value. If the id itself is only known during deploy, the provider checks it then, after the plan records it.

Before creating a registration, the provider checks that the key exists in the organization. A missing key fails with `ServerSshKeyNotFound`. Neither error includes the id, because a declaration can pass key material by mistake.

## Attributes

| Attribute | Value |
|---|---|
| `serverId` | The server's id in Dokploy. |
| `name` | The display name. |
| `ipAddress` | The address or host name for SSH. |
| `port` | The SSH port. |
| `username` | The SSH user. |
| `sshKeyId` | The id of the registered SSH key. |
| `nodeId` | The Swarm node id at the last successful check. |
| `dockerCleanup` | The cleanup flag at the last deploy that checked the host, or at lookup. |
| `target` | The Dokploy instance and organization. |
| `markerValue` | The ownership marker, absent from a lookup. |
| `attempt` | The create token, absent from a lookup. |

Dokploy's responses include the server's metrics token and setup command. The provider never exposes either value in state, errors, or lookups.

## Ownership

The provider uses the create token to find a row after an unconfirmed create. It never claims a row by the declared name. Two matches fail with `ServerOwnershipAmbiguous`. A matching row besides the registered one also fails with that error. In either case the provider writes nothing.

The provider checks for another row with the same token before the plan accepts a registration as unchanged or plans a replacement. It also searches before registering again.

The provider owns a verified server through the marker in its `description`. If that marker no longer matches, the provider fails with `ServerOwnershipChanged` and changes nothing. Before the marker is recorded, the provider can use the create token or the expected marker from a write whose response was lost.

Dokploy v0.32.0 removed the `description` of servers. On that release, the `serverId` in state is the proof of ownership, together with the target and the registration checks. A registration from an earlier release stays as it is after an upgrade. On a release that has the field, an empty `description` still fails with `ServerOwnershipChanged`.

## Adoption

The provider cannot adopt an existing registration. A `serverId` prop fails with `ServerInvalidProps`. To read an existing registration without managing it, use `Dokploy.Server.lookup`.

## Writes

A create and every deploy of a registered server need an owner's or admin's API key. This applies even if the plan calls for no change or a replacement. Dokploy only lists the servers it assigns to a member. This limit also applies to a licensed custom role with server permissions. The provider cannot prove that list is complete. With another role the provider fails with `ReferenceInventoryIncomplete` before any write.

The provider creates and marks a server in this order:

1. It records a random token in state and sends the create with the token in both `name` and `description`.
2. It records the id that Dokploy returns.
3. It writes the real name and the marker. It sends every registration field, because Dokploy rewrites all fields on update and enables nightly Docker cleanup if the update leaves out the flag. The provider sends the flag that the row holds.
4. It reads the row again. A mismatch in any field it sent, even if it sent the old value, fails with `ServerWriteNotApplied`. A row that reads back inactive fails with `ServerUnusable`.
5. It checks the host, then reads the row once more and checks the marker, the registration, and the status.

A later change of name checks the host first, then writes. If a deploy stops before the third step, the dashboard shows the token as the server's name until the next deploy.

### Unconfirmed creates

If no row holds the token after the create's response is lost, the provider fails with `ServerCreateUnconfirmed`. The provider does not retry the create while the first request may still insert its row. A later deploy claims the row once it appears. If none appears, remove the declaration and deploy to forget the attempt. Then declare the server again.

Provider versions through v0.1.1 sent the token only in `description`. If such a create was never confirmed and the panel has since been upgraded to Dokploy v0.32.0, nothing shows which server is that registration. The deploy fails with `ServerAttemptUnidentifiable` and sends nothing. Look in the dashboard for a server at the address in the error and remove it if you find it. Then remove the declaration, deploy, and declare the server again.

The provider retries only a create that Dokploy refused before inserting the row:

| Error | Reason | Refusal |
|---|---|---|
| `ServerCreateRefused` | `limit` | The owner reached the server limit. |
| `ServerCreateRefused` | `sshKey` | Dokploy could not find the SSH key. |
| `ServerInputRefused` | | Dokploy did not accept the fields. |

The provider records the refusal before searching for the token. The next deploy searches every server again before retrying. For any other failure, the provider treats the create as one that may have inserted a row.

### Docker cleanup

The provider creates servers with Docker cleanup off. Without other cleanup, the host's disk fills. The dashboard has a Docker cleanup switch for each server. When it is on, Dokploy prunes unused images, stopped containers, and build cache every night.

Dokploy v0.31.4 schedules another cleanup job on every save with cleanup on. It does not cancel the previous jobs. Turning cleanup off cancels only the last job, so earlier jobs still prune the host.

The provider never changes the flag and sends no update while it is on. A change to the display name fails with `ServerRenameBlocked` and leaves the row unchanged. To rename the server in the dashboard, turn cleanup off before the rename and back on afterwards.

If cleanup is on when a deploy would write the ownership marker, the deploy fails with `ServerMarkerBlocked` and does not update the row. Turn cleanup off, deploy, and then turn it back on.

### Verification

After the create, the provider asks Dokploy to check the host over SSH. The host needs Docker, an active Docker Swarm, the `dokploy-network` network, and Dokploy's directory. The Swarm must have exactly one node, a ready and active manager. The container list must show a running `dokploy-traefik` container. Dokploy's own check accepts a stopped one.

The provider records the Swarm node's id as `nodeId` before it writes the marker. If the host fails verification outside the setup cases below, the deploy fails with `ServerNotVerified`. The error names the reason, `connection`, `authentication`, or `requirements`, and what the host lacks.

The provider always keeps the registration if verification fails. The next deploy checks the same registration again. Every deploy that writes the server checks the host again. If a later check finds another node id, the provider fails with `ServerNodeChanged` and changes nothing. The address may now reach another machine.

### Setup

With `setup: "verify"`, the provider never runs Dokploy's install script. The host must already be set up for Dokploy, for example through **Setup Server** in the dashboard.

With `setup: "install"`, the provider can send the setup for a registration that has never passed verification. Dokploy's check must report that Docker, the Swarm, `dokploy-network`, Dokploy's directory, or Traefik is missing. If verification fails for another reason, the provider sends no setup and fails with `ServerNotVerified`. For example, a Swarm with two nodes and no missing components does not qualify.

#### Existing setup rows

In either mode, the provider lists setup rows before it reads the host for the first verification. A row from any writer, running or ended, prevents the provider from sending a setup for that create token.

1. The provider records in state that it saw a setup row.
2. It waits until no setup row reads `running`. If one still runs after 10 minutes, the deploy fails with `ServerSetupRunning`, regardless of the host's condition. The next deploy waits again, even in `"verify"` mode.
3. The provider checks the host. If it fails the check, the deploy fails with `ServerSetupFailed` and names the newest setup row's deployment id and status, if listed.

#### Checks before an install

With `"install"` and no setup row, the provider waits up to 3 minutes for the host to answer SSH. This lets a new machine boot. If the host qualifies for setup, the provider checks these conditions:

| Condition | `ServerSetupRefused` reason if the check fails |
|---|---|
| If Docker is present, the registered user is `root`. A host without Docker can use any registered user. | `docker-non-root` |
| If Docker is present, the Swarm has exactly one node, a ready and active manager. | `swarm` |
| If Docker is present, the provider can read its Swarm nodes. A worker or a host without an active Swarm can fail this read. | `swarm-unknown` |
| The current server list contains the registration. | `unlisted` |
| No other registration in the organization has the same address. The comparison ignores case and port, but does not resolve host names or compare aliases. | `shared` |
| The row has no custom setup command. Dokploy runs a custom command in place of its script. The provider reads only whether a command is set, not its text. | `command` |

The provider requires `root` when Docker is present because it reads Swarm nodes as the registered user without sudo. The script uses sudo for other users. The two reads could reach different Docker daemons, for example if the user's Docker context points to another daemon.

The provider reads the Swarm nodes as root regardless of what Dokploy's check says about the Swarm. Dokploy's check counts an `inactive` Swarm as active. On a Swarm with several machines, the install script would replace its Traefik service with a container on this host.

If Docker is present and the user is not root, run **Setup Server** in the dashboard, then deploy with `setup: "verify"`. If the Swarm read fails, run **Setup Server** in the dashboard or initialize the Swarm, then deploy with `setup: "verify"`.

The provider checks Docker and the Swarm first. It then checks that the API key still belongs to an owner or admin. Otherwise it fails with `ReferenceInventoryIncomplete`. It reads the server list at that point. A setup sent for one registration does not see a setup sent for another registration at the same address.

The listed row must hold the resource's marker or create token, and it must be active. Its address, port, user, key, and type must match the registration. A mismatch fails with `ServerOwnershipChanged`, `ServerRegistrationChanged`, or `ServerUnusable`. The provider checks for a custom command after those checks.

If any check fails, the provider sends no setup. After the checks, it lists the setup rows again. If another writer started a setup while the provider checked the host, the provider waits for that setup and checks the host instead. The provider does not see a dashboard edit or setup that happens after those reads.

#### What happens after the provider sends a setup

1. The provider records the send in state, then sends the setup once. Dokploy holds the request open while the script runs, about a minute on a fresh cx23. The provider waits up to 10 minutes for the request.
2. The script needs root or passwordless sudo. It installs Docker, starts a Swarm, creates the network and directory, and starts Traefik. From v0.31.13 on, Dokploy then also runs its monitoring agent on the server, as the Swarm service `dokploy-agent`.
3. The provider ignores the response. Dokploy responds the same way if the script finishes or stops halfway. The provider waits for the setup rows to finish.
4. On the first listing with ended rows, the provider records the oldest listed row as the setup it sent. The last list before the send contained no rows. State keeps the deployment id, status, and creation time.

If that setup ended `error` or `cancelled`, the deploy fails with `ServerSetupFailed` without checking the host. The error names the deployment and status and says that this resource sent the setup. Dokploy can mark a setup `error` if a later step, such as Cloud monitoring, fails after the installation.

Later deploys fail until the newest setup row is newer than that failed setup and ends `done`. Deleting the failed row does not clear the failure. The host still has to pass verification.

After the provider sends a setup, it also refuses a newest row that reads `error` or `cancelled`, even if someone sent it from the dashboard. The error names the deployment and status. It does not name the writer unless that is the row the provider recorded as its own.

A `done` row does not prove the host is ready. For example, setup without passwordless sudo can end `done` even though the host still fails verification. If the host fails the check after setup, the deploy fails with `ServerSetupFailed`.

The provider never sends setup again for that create token, even if Dokploy refuses the request or the response gets lost. This also applies to a new registration under that token after the old registration was deleted.

If setup fails, read the setup log on the server's page in the dashboard. Fix the host, then run **Setup Server** in the dashboard or set up the host yourself. If a failed setup row blocks verification, run **Setup Server** and wait for its row to read `done` before deploying again.

The provider's full install on a bare host has not been tested on a remote server. The refusal for a host with Docker whose Swarm cannot be read has not been tested on a remote server either.

## Drift

The provider checks ownership, registration, and status during drift detection and during a deploy with unchanged props. The plan checks the row it reads. Drift detection reports a name that changed in the dashboard, but not a change to the Docker cleanup flag.

Drift repair does not register a missing server or send a setup. If either action is necessary, it fails with `ServerRepairNeedsDeploy`.

## What is refused

- Once the server has a registration, `ipAddress`, `port`, `username`, and `sshKeyId` cannot change. A declared change fails with `ServerChangeRefused` and writes nothing. Dokploy would otherwise point every workload at the new host without moving it.
- If the dashboard changes the registered address, port, user, or key, the deploy fails with `ServerRegistrationChanged`. A change to a build server fails the same way.
- An inactive managed row fails with `ServerUnusable` if the registration fields and marker still match. At lookup, an inactive server, a build server, or a server without a key fails with `ServerUnusable`.
- If the server is missing from `server.all`, the provider checks `server.one`. A server the API key cannot see fails with `ServerAccessDenied` instead of counting as gone.

## Destroy

Destroy forgets the registration without sending a write to Dokploy. The row stays, nothing on the host changes, and destroy logs the server id.

If the provider never learned the id after a lost create response, destroy logs the logical id, the address, and the token that the create sent. If the row appears later, find it in the dashboard by `alchemy-create-attempt/v1/<token>`.

Dokploy's removal deletes the host's Vector and cAdvisor monitoring services, which another registration of the same host may run. It also deletes linked records such as certificates, schedules, and setup records. The provider therefore never removes a server. If the registration is no longer needed, remove it in the dashboard. A kept registration blocks later `setup: "install"` at the same address with `ServerSetupRefused` and reason `shared` until someone removes it.

## Replacement

If Dokploy no longer has the registration of a verified server, the provider replaces it with a new registration on deploy. If the missing registration never passed verification, the provider registers the server again under the same create token.

## Lookup

`Dokploy.Server.lookup({ serverId })` reads a server in the target's organization without changing it. The server must be an active deploy server with an SSH key, or lookup fails with `ServerUnusable`. Its Swarm must have exactly one node, a ready and active manager, or lookup fails with `ServerNotVerified`.

An unknown id reads as not found. A server in another organization or one the API key cannot see fails with `ServerAccessDenied`.

## Nuke

Nuke lists no servers and removes none.
