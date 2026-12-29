# `Dokploy.Network`

A Docker network that Dokploy creates on the Dokploy server or on a remote server registered with [`Dokploy.Server`](server.md). Compose services in different projects on that server share it.

```ts
const shared = yield* Dokploy.Network("Shared", {}); // driver bridge, attachable
const api = yield* Dokploy.Compose("Api", {
  environmentId: project.defaultEnvironmentId,
  composeFile: Output.map(
    shared.name,
    (name) => `services:
  api:
    image: traefik/whoami:v1.11
    networks: [shared]
networks:
  shared:
    external: true
    name: ${name}
`,
  ),
});
```

Reference `network.name` in each Compose file, as in the example. Do not copy a generated name into the file.

- A replacement changes a generated name. Only a file that references `network.name` follows the name to the new network.
- A copied name keeps pointing at the old network. The check before a replacement cannot catch that case, because it sees which stack and stage a container belongs to, not which name the container's file uses.

## Props

| Prop | Values | Default |
|---|---|---|
| `name` | Letters, digits, `_`, `.`, and `-`, starting with a letter or digit. | Generated. |
| `driver` | `bridge` or `overlay`. | `bridge` |
| `internal` | Boolean. | `false` |
| `attachable` | Boolean. | `true` |
| `ipv6` | Boolean. | `false` |
| `serverId` | The remote server's id, such as `serverId: edge.serverId`. | The Dokploy server. |

- An empty `serverId` fails with `InvalidNetworkProps`.
- The provider refuses the names `dokploy-network`, `bridge`, `host`, `none`, `ingress`, and `docker_gwbridge`.
- The provider refuses a `networkId` prop. You cannot adopt an existing network.
- A bad prop fails with `InvalidNetworkProps` before any request.
- With no `name`, the provider generates one from the stack, logical id, and stage, with a random suffix that is new for every create.

## Attributes

| Attribute | Value |
|---|---|
| `networkId` | The Dokploy row's id. |
| `name` | The Docker network's name. |
| `dockerId` | The Docker network's id. |
| `driver`, `internal`, `attachable`, `ipv6` | The settings Docker reports. |
| `generatedName` | Whether the provider generated the name. |
| `serverId`, `nodeId` | The remote server and its Swarm node, when declared. |
| `target` | The Dokploy instance. |

## Ownership

A network has no field for a marker, and Docker networks that are created through Dokploy carry no labels. State is therefore the only proof of ownership.

- The provider writes a generated name to state before it sends `network.create`.
- If the create's answer is lost, the provider matches a generated name exactly. It looks only on the recorded server. Dokploy's `network.all` lists the rows of one server at a time.
- The provider records the row id from the create answer before it inspects Docker. A retry can recover that row by id even when you set the `name`.

### Stale rows

Docker may no longer have a network by that name, as after a cleanup that prunes unused networks. The row is then stale.

If an interrupted create left a stale row, the next deploy runs these steps:

1. It removes the stale row. Dokploy asks Docker to remove the network by name. Docker has none, so Dokploy deletes only the row.
2. It checks that `network.one` no longer finds the row.
3. It creates the network again under the same name.

Destroy removes the stale row without recreating it.

### Interrupted create with a name that you set

The provider never recovers a network by a `name` that you set. If the create answer was lost before state recorded a row id and Docker already has the name, the retry fails with `NetworkNameTaken`.

Destroy leaves that network alone. On the Dokploy server, destroy forgets the interrupted create. On a remote server, destroy keeps the record until Docker on the recorded node shows no network by that name that the create could have made. Until then, destroy fails with `NetworkRemovalUnconfirmed`, with `lostCreate` set and one of the [reasons below](#confirming-removal-on-a-remote-server). It removes nothing.

Check in the dashboard that the network is the one that the interrupted deploy made before you delete it. Or choose another name.

## Create

- The provider calls `network.create`, then reads the Docker network with `network.inspect`.
- Docker must report the declared driver, internal, attachable, and IPv6 settings. Otherwise the deploy fails with `NetworkConfigMismatch`. State then records the network as Docker reports it, so the next deploy replaces it.
- The Docker id comes from the inspect, because Dokploy leaves the row's `dockerId` empty after a create.
- A name that Docker already has fails with `NetworkNameTaken`. The provider never takes that network over.

## Remote servers

### Names on different servers

Each server has its own Docker networks. The same name on two servers identifies two networks. Docker resolves the name on the Compose's server and joins the network there. The provider cannot tell which `Dokploy.Network` the name came from.

See [Networks on another server](compose.md#networks-on-another-server) for when `Dokploy.Compose` fails with `NetworkOnOtherServer` before the write.

### Create and retry

Before the create, the provider reads the server and its Swarm. The server must be active, be a deploy server, and have an SSH key. Its Swarm must consist of exactly one ready and active manager node. Otherwise the deploy fails with `WorkloadServerUnusable` and writes nothing.

State records the name, server, and node before every create, including a create with a name that you set. The provider reads the server's Swarm again right before the request.

After a lost create answer, a retry goes only to the recorded server and node. Declaring another `serverId` or omitting it fails with `NetworkReplacementRefused` (reason `server`). If Swarm reports another node, the retry fails with `WorkloadServerUnusable` (reason `node-changed`). Neither failure sends a create. When Docker refuses the first create with `NetworkNameTaken`, that create makes nothing and leaves no restriction on the retry.

### Docker reads

The provider reads the server's Swarm before each later read of the network, the container check before replacement, and removal. It reads the containers on the network's server. If Swarm no longer reports the recorded node, the operation fails with `WorkloadServerUnusable` (reason `node-changed`). The server's address may now reach another machine.

Dokploy opens a new connection to the server's address for each read. The provider accepts the following Docker reads only between two Swarm reads that report the recorded node within ten seconds:

- A read that records the network, including the first read after a create.
- A read that recovers the network.
- A read that allows replacement or removal.
- A read that shows the network is gone.

Otherwise the read fails with `NetworkReadUnframed`. State keeps the network or the create's record. An unreachable server fails deploy or destroy. Only a reply from Docker that the row's name has no network makes the Docker inspect read as gone.

These checks follow the Dokploy v0.31.4 source. The tests for the checks run against a fake. The live test in `test/live/remote/Network.test.ts` passed on a real remote server with Dokploy v0.32.1: a network with the same name on the Dokploy server stayed separate.

## Drift

- `read` finds a network gone on the same terms as a deploy. It checks the row and the Docker id as destroy does.
- Drift repair makes a gone network with a generated name again under a new name. It leaves the row of a pruned network behind. A deploy replaces the network and removes that row, so prefer a deploy.
- For a network with a `name` that you set, `read` fails with `NetworkReplacementRefused` (reason `gone`).

## Destroy

Dokploy removes the Docker network by the row's name. Destroy therefore requires all of these conditions:

- The row still has the recorded name.
- The row is on the server that state records, or on the Dokploy server if state records no server.
- Docker's network of that name has the recorded id.

Otherwise destroy fails with `NetworkOwnershipChanged` and removes nothing.

After `NetworkOwnershipChanged`:

- Do not delete the row in the dashboard. Dokploy would remove whatever Docker network has the row's name.
- Check which network is the resource's. If it is not this network, forget the resource with `alchemy state rm <stack>/<stage>/<resource>`. That command leaves Dokploy and Docker unchanged.
- Follow the same steps for `NetworkOwnershipAmbiguous`. The error means that several rows have the generated name that an interrupted create sent.

These rules also apply:

- When Docker answers that it has no network by the row's name, the removal goes ahead. Dokploy then deletes only the row.
- Docker refuses to remove a network that containers still use. That refusal fails with `NetworkInUse` and keeps the row. Destroy the Compose services first. A stack that declares both does so.
- A row that is still there after the removal fails with `NetworkDeleteUnconfirmed`.
- Destroy acts only on the recorded server. It leaves networks of the same name on other servers.

### Confirming removal on a remote server

When Dokploy removes a server, it drops the network rows and leaves the Docker networks. A missing row therefore shows only that the row is gone.

The provider checks Docker for the network in these cases:

- Destroy finds the row gone or Dokploy answers a removal with no such row.
- A plan or drift read finds the row gone.
- Recovery of a lost create finds no row for a generated name or a recorded row id.

The provider lists Docker networks with `network.networksToSync` between two reads of the recorded Swarm node. It proceeds only when Docker shows no network by that name that the provider could have made.

The provider can create only bridge and overlay networks. The listing omits unimported networks with other drivers, such as macvlan. A network of another driver is not the resource's, and the provider neither takes nor removes it.

When the check cannot show the network absent, it fails with `NetworkRemovalUnconfirmed` and keeps the state record:

| Reason | What the provider finds |
|---|---|
| `present` | An unimported bridge or overlay network has the name, or Dokploy does not list a row of that name as missing from Docker. The row is evidence of the name, not the driver. |
| `unproven` | The listing failed, or two reads of the recorded node did not confirm it. This also applies when Dokploy marks the server inactive, reports a different node, or cannot read the Swarm. |
| `server-gone` | Dokploy has no server with the recorded id. |

If the machine still exists, compare the Docker network id with the id in state before removing the network by hand. Never remove it by name alone. Once the matching network is gone, run the operation again.

If the server is gone for good, destroy still fails. As a last resort, confirm that the machine is gone and nothing still uses the network. Then `alchemy state rm <stack>/<stage>/<resource>` forgets just that network. Use the resource path that `alchemy state ls <stack>/<stage>` lists. The command changes only state and does not prove that anything was cleaned up.

## Changes

Docker cannot change a network, so changes to `name` or the Docker settings require replacement. A network that is found gone is replaced too.

A network counts as gone in these cases:

- Its row is gone. On a remote server, the provider must also [confirm that Docker has no matching network](#confirming-removal-on-a-remote-server).
- Docker has no network by the row's name. That happens when Dokploy's cleanup prunes an unused network and keeps its row.

Each deploy plan reads the row and inspects the Docker network to find these cases.

The replacement depends on how the name was set:

- **A generated name.** The new network exists before the old network goes. The Compose services that name it deploy in between.
- **A `name` that you set.** The new network would need the old network's name while the old network still exists. The plan fails with `NetworkReplacementRefused` (reason `fixed-name`) and nothing changes.
- **A gone network with a `name` that you set.** The plan fails the same way, with reason `gone`. Dokploy removes the old row's network by name, and that name would by then belong to the new network.

To change a network with a `name` that you set, leave `name` out. Or remove the declaration, deploy, and then declare the network again.

### Server changes

A network never moves. Changing `serverId` or declaring one the plan cannot resolve fails the plan with `NetworkReplacementRefused` (reason `server`). Nothing changes.

The engine resumes an interrupted replacement with the retry's props. Before it creates a replacement, the provider compares placement with every earlier generation that state still holds. A different server or an omitted `serverId` for a remote network fails with `NetworkReplacementRefused` (reason `server`). A different node fails with `WorkloadServerUnusable` (reason `node-changed`). Nothing is created, and the old network stays.

## Consumers in other stacks

A replacement moves only the Compose services that this stack deploys to the new network. A container that another stack or stage attached to the old network would lose it.

Before it plans a replacement, the provider therefore inspects the old network:

- Every attached container must be a Compose service whose marker label names this stack and stage, and the Compose that Dokploy labels the container with.
- Any other container fails the plan with `NetworkReplacementRefused` (reason `attached-elsewhere`), which names the containers by id. That includes a container without a marker.
- On an overlay network, Docker also lists its own load balancer. Its key is `lb-<network name>` and its name is `<network name>-endpoint`. That entry is not a container, and the provider leaves it out.

To change a network that other stacks use, migrate through a second network:

1. Declare a second `Dokploy.Network` with the new settings, under a new logical id, beside the old one. Deploy.
2. Point every consumer, in this stack and the others, at the second network's name. Deploy each consumer.
3. Remove the old declaration and deploy. Docker refuses to remove a network that containers still use, with `NetworkInUse`. A consumer that you missed therefore keeps the old network in place.

## Props that are not known yet

A prop that comes from another resource's output may not be known while the deploy is planned. An example is a name taken from a project that is being updated.

- When no known prop forces a replacement, the plan keeps the network and compares once the props resolve.
- If the props resolve to what state records, nothing changes.
- If the props resolve to a change, the deploy fails with `NetworkReplacementUnplanned` and leaves the network unchanged. The next deploy plans the change. That plan replaces a network with a generated name, and is refused for a network with a `name` that you set.
- While `name` is not known, the plan neither replaces nor refuses anything that depends on it. The name may turn out to be generated or set.

## Nuke

`alchemy unsafe nuke` lists no network. With no marker, nothing shows which stack made a network. Remove leftover networks in the dashboard.
