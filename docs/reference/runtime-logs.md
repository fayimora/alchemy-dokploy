# Runtime logs

`readApplicationLogs` and `readComposeLogs` read the recent logs of a [`Dokploy.Application`](resources/application.md) or a [`Dokploy.Compose`](resources/compose.md) that a stack deployed. Call them from a script or a test. Deploy never calls them.

> **Logs are sensitive.** They hold whatever the workload printed, which can include secrets, tokens, and personal data. The actions return the text as `Redacted`, so it does not appear in logs, spans, or error messages unless you unwrap it. Unwrap it only where it may be shown, and do not store it in stack state or outputs.

## Pass resolved attributes

Like the [backup actions](backup-actions.md#pass-resolved-attributes), both actions take the workload's resolved attributes, read from the stack's output, and run with the Dokploy provider layer under the same `DOKPLOY_URL` and `DOKPLOY_API_KEY`.

```ts
const { web, worker } = (yield* state.getOutput({ stack: "MyStack", stage: "prod" })) as {
  readonly web: Dokploy.ApplicationAttributes;
  readonly worker: Dokploy.ComposeAttributes;
};
const app = yield* Dokploy.readApplicationLogs(web, { tail: 100 });
const job = yield* Dokploy.readComposeLogs(worker, { tail: 100, service: "queue" });
console.log(Redacted.value(app.text));
```

## Options and result

| Option | Action | Meaning |
|---|---|---|
| `tail` | Both | How many of the last lines to read: a whole number from 1 to 1000. |
| `service` | `readComposeLogs` | The service to read. Required unless the last deploy recorded one service. |
| `containerId` | `readComposeLogs` | The container to read, by id or an id prefix of at least 12 hex digits. Required when the service has several containers. |

Both actions return `{ text, lines, truncated }`. `readComposeLogs` adds `service` and the full `containerId` it read.

- `text` is `Redacted<string>`: the lines, oldest first, each with Docker's timestamp. Dokploy merges Docker's own error output into it.
- The result keeps at most `tail` lines and at most 1,000,000 characters. Extra lines are dropped from the start, and `truncated` is `true`.

The actions do not expose Dokploy's `since` or `search` parameters.

## Checks before a read

Both actions run only on the instance and organization the attributes record. They read the workload's row and continue only while it holds the recorded ownership marker, app or project name, environment, and server. They read the row again right before they send the read. A workload on a remote server must have a recorded Swarm node. The server must still run that node when the action starts and again right before the read.

### Applications

Dokploy reads the first running container whose name starts with the application's app name. If none is running, it reads the Swarm service of that name.

Before the read, the action lists every container on the application's Docker. It refuses when a container whose name starts with the app name is not a task container of the application's service. Another application whose name starts with the same text could otherwise be read. The listing must hold the Dokploy panel's container on the Dokploy host, or the `dokploy-traefik` container on a server, and on a server it is read between two reads of the server's node. A container that starts after the listing is not ruled out.

### Compose

The action looks up the service's containers on the Compose's Docker. It keeps the containers that carry the Compose's project label and the service's label and are not one-off runs. It sends the full id of the one container left, and Dokploy checks its project label again.

## Errors

| Error | When |
|---|---|
| `RuntimeLogsInvalidOptions` | `tail`, `service`, or `containerId` is not accepted. Nothing was sent. |
| `RuntimeLogsUnavailable` | The workload or its container is not shown to be the recorded one. `reason` says why. Nothing was read. |
| `ApplicationOwnershipChanged`, `ApplicationNotInOrganization`, `ApplicationNotInEnvironment`, `ApplicationNotOnServer` | The application row no longer matches its attributes. |
| `ComposeOwnershipChanged`, `ComposeNotOnServer` | The Compose row no longer matches its attributes. |
| `WorkloadServerUnusable` | The recorded server cannot be used, or it runs another Swarm node. |
| `RequestFailed` | Dokploy refused or failed the read. An application with no container or service has a `description` that says so. |

`RuntimeLogsUnavailable` reasons:

| Reason | Meaning |
|---|---|
| `unclaimed` | The attributes record no ownership marker, or the application is only an adoption candidate. |
| `app-name` | The live app name differs from the recorded one, or it holds characters other than lowercase letters, digits, and dashes. |
| `compose-type` | The Compose is not a `docker-compose` project. |
| `node-unrecorded` | The workload runs on a server, but the attributes record no Swarm node. |
| `service-required` | The Compose has several services, and `service` is not set. |
| `no-container` | No container of the service was found. |
| `several-containers` | The service has several containers, and `containerId` does not pick one. |
| `listing-unwitnessed` | The container listing is not shown to come from the workload's Docker. |
| `name-collision` | Another container's name starts with the application's app name. |
| `node-unshown` | The server did not show the recorded node right before the read. |

Errors never carry Dokploy's text or any log content. The read is sent once and never retried. Calling the action again repeats every check.
