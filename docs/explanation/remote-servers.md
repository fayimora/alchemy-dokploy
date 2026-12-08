# Remote servers

A remote server is a machine that Dokploy deploys to over SSH. The provider checks a workload on a remote server more often than a workload on the Dokploy server, and refuses more. This page gives the reasons.

## An address can reach another machine

Dokploy knows a remote server by its address. The same address can reach another machine later, for example after the machine is rebuilt or the address is reassigned. A deploy or a delete would then act on a machine that never ran the workload.

The provider therefore records the id of the server's Swarm node, as `nodeId`. It records the id when it registers the server, and again when it creates a workload there. Before each write and each delete, it reads the node again.

- Another node under a workload fails with `WorkloadServerUnusable` (reason `node-changed`).
- Another node under the server itself fails with `ServerNodeChanged`.

Neither failure writes anything. The address may be right and the machine wrong, and only a person can tell.

## The Swarm has one node

The Swarm on a remote server must have exactly one node, a ready and active manager. With a second node, Swarm could place a task on a node that has neither the built image nor the volumes. The provider checks the node count before the create, before each deploy, and once more when the deploy succeeds.

## A workload stays on its server

A change to `serverId` fails the plan. The provider never moves a workload between servers, or to and from the Dokploy server.

The reason is clearest for a database. Its volume stays on the machine that the database ran on, and a database made elsewhere would start empty. A Compose's named volumes and a Service's built images stay on their server too.

Dokploy itself can move a workload to another server in the dashboard, under the same id. The provider therefore checks the server on every read that a write follows. A moved workload fails before anything is written, with the resource's `...NotOnServer` error or, for a Service, with `ServiceMoved`.

## An answer from Dokploy is not proof

Dokploy answers a delete even when it could not reach the server. The row goes, and the service keeps running on the machine.

Destroy therefore does not rely on the answer. After the delete, the provider waits until the server's Docker shows the service gone. The wait is up to 30 seconds, or up to a minute for a database. That read counts only between two reads of the recorded node. A server that cannot be reached is never taken to have no containers.

When the proof does not come, destroy fails and state keeps the resource. The next destroy checks again. A server that is gone for good therefore keeps destroy failing. [Limitations](../reference/limitations.md#databases) describes the last resort, `alchemy state rm`.

## State records a create before it is sent

Before the provider sends a create to a remote server, state records the server and the node that the provider checked. A create whose answer is lost is then found again only on that server, and recorded with that node.

Drift repair cannot record that intent first. On a remote server it creates nothing and fails with the resource's `...RepairNeedsDeploy` error. A deploy creates the resource.

## Nuke has no recorded node

`alchemy unsafe nuke` reads no state, so it has no recorded node. An empty listing from whatever machine the address reaches now would not show that a workload is gone. Nuke therefore deletes no database, Compose, Service, certificate, or schedule on a remote server. [Run `alchemy unsafe nuke` safely](../guides/run-alchemy-nuke-safely.md#workloads-on-a-remote-server) lists the errors.

## Destroy keeps the server itself

Destroy of a `Dokploy.Server` forgets the registration and sends nothing to Dokploy. Dokploy's own removal does more than remove a row:

- It removes the host's Vector and cAdvisor monitoring services, which another registration of the same host may run.
- It deletes what links to the server, such as its certificates, schedules, and setup records.

The provider cannot tell whether those are still needed, so it leaves the removal to you. Remove the server in the dashboard.

## What is tested

Not every check has run against a real remote server yet. Some follow Dokploy v0.31.4's source and run only against a fake. Each reference page says which of its checks have run against a real one. Read that note before you rely on a check.

See [`Dokploy.Server`](../reference/resources/server.md) for the full rules, and [Deploy to a remote server](../guides/deploy-to-a-remote-server.md) for the steps.
