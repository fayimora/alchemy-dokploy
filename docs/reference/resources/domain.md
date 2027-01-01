# `Dokploy.Domain`

Routes a host and path of an application through Traefik. Dokploy applies a domain as soon as it is saved, with no deploy.

```ts
const web = yield* Dokploy.Domain("Web", {
  applicationId: app.applicationId,
  host: "app.example.com",
  path: "/", // the default
  port: 3000,
  https: true, // defaults to false
  certificateType: "letsencrypt", // defaults to "none"
});
```

## Props

- Dokploy stores `host` in lowercase without a trailing dot. `host` must consist of letters, digits, hyphens, and dots.
- A `path` without a leading `/` gets one.
- `https: true` needs `certificateType: "letsencrypt"` unless `certificateRevision` is set.
- The `letsencrypt` certificate type needs `https: true`.
- Bad props fail with `InvalidDomainProps` before any request.
- Changing `host`, `path`, `port`, `https`, or `certificateType` updates the domain in place.
- The provider leaves `stripPath`, `internalPath`, and `enabled` as Dokploy sets them.

For a host that a [`Dokploy.Certificate`](certificate.md) serves, set `https: true`, `certificateType: "none"`, and `certificateRevision: certificate.revision`. Traefik picks the certificate by SNI. If only `certificateRevision` changes, the provider writes the domain again with the same values. That write prompts Traefik to load the new chain.

## Ownership

A domain has no place for an ownership marker, so ownership is the id in state.

- The provider never claims a domain that state does not record, even one with the same props.
- After a crash between the create and the state write, the next deploy fails with `DomainConflict`, which names the domain's id. Delete the domain in the dashboard, or adopt it by id.
- If you drop the declaration instead, the deploy or destroy can fail the same way. An interrupted cutover that you revert is one example. The failure lasts while the application has a domain on the route that no other resource in the stack records. State keeps the attempt until you delete that domain in the dashboard.

## Adoption

To adopt an existing domain by id, use a declaration like this one:

`Dokploy.Domain("Web", { applicationId, domainId: "...", host, port }).pipe(adopt(true))`

- The domain must belong to `applicationId`. Otherwise adoption fails with `DomainNotInApplication`.
- The first deploy changes nothing. Later deploys apply the props.
- Adoption fails with `DomainManagedElsewhere` when another resource in the stack records the domain, or another declaration claimed it earlier in the same run.
- Adoption fails with `DomainAdoptionWithdrawn` when a candidate's declaration drops `domainId`.
- Destroy never deletes an adopted domain.

## Route placement

If an application runs on a remote server registered with [`Dokploy.Server`](server.md), that server's Traefik serves the route. State records the placement as `routeFile` on a remote server or `panelRoute` on the Dokploy server. The `routeFile` record holds the server, node, application name, and route key.

- Dokploy can transfer an application to another server without changing its id. Before each update and delete, the provider reads the application to check where it runs.
- If the application moves between remote servers or between a remote server and the Dokploy server, the operation fails with `DomainApplicationMoved`. The provider writes and deletes nothing and reads nothing on the new server.
- Earlier versions wrote a route wherever the application ran and did not record placement. If state has no placement, an update or delete records the current placement and uses it for that operation. The remote server checks still apply.
- The first deploy of an adoption records placement without a write to Dokploy. If the dashboard changes an adopted domain, the next deploy writes that change back to the declared values and checks the route.
- If a deploy leaves a domain unchanged, the provider does not read the application.

## Read permissions

Managing a domain needs these read permissions on Dokploy v0.31.4:

| Where | Permission | Reads |
|---|---|---|
| Any server | Domain read on the application | `domain.one` and `domain.byApplicationId`. |
| Any server | Service read | `application.one`, to find where the application runs. |
| Remote server | Server read | `server.one`. |
| Remote server | Docker read | `cluster.getNodes`, to list the server's Swarm node. |
| Remote server | Traefik files read | `application.readTraefikConfig`, or `settings.readTraefikFile` once the application is gone. |

The provider never treats a refused read as evidence that the application runs on the Dokploy server.

- If Dokploy refuses `application.one` or a Traefik file read, the operation fails with `DomainReadRefused`. The error names the read.
- If the refusal comes before a write, the provider writes nothing. After a write or delete, the error has `written: true`. The provider sent the change but could not verify the route, so state keeps the domain for another check.
- If Dokploy refuses `server.one` or `cluster.getNodes` during the initial placement check before a write, the provider returns Dokploy's refusal. It writes nothing.
- If Dokploy refuses either `cluster.getNodes` read around the file read after a write or delete, the provider treats the node as unresponsive. The route check is inconclusive. The deploy or destroy fails as for an unconfirmed write or removal, and state keeps the domain.

## Conflicts

Dokploy allows several domains on one route.

- Before each create and update, the provider reads the application's domains. When another domain already has the same host and path, the provider fails with `DomainConflict`, which names the other domain's id.
- The provider compares hosts as Dokploy writes them into Traefik's rule. It lowercases them and uses the form from `new URL`. For example, `127.1` and `127.0.0.1` count as the same host.
- Domain, redirect, and BasicAuth writes in one process take turns per Dokploy instance.
- The provider does not check the domains of other applications and Compose services.
- The provider sends an update again until state records its props, even when the row already has them. Dokploy saves the row before it writes the route.

## Writes

On a remote server, Dokploy writes and deletes the application's route file over SSH. Dokploy can answer even when the file operation fails.

Before and after each create, update, and delete, the provider reads the file between two reads of the server's Swarm. Both reads must show the recorded node as the only node, a ready and active manager. If either node read around the file read before the write fails to confirm the node, the operation fails with `DomainServerUnreachable`. The provider sends nothing.

After a create or update of an enabled domain, the file must match the route that Dokploy writes. The provider checks these parts:

- The host, path, and port.
- The entrypoint.
- The HTTPS router and redirect, present only when `https` is on.
- The certificate resolver.

If the file does not confirm the route, the deploy fails with `DomainRouteNotWritten`. State keeps an unconfirmed create as `routePending`. The next deploy writes the domain again until the route file shows it.

After a write to a domain that someone disabled in the dashboard, neither of its routers may remain. The provider uses the same checks as for [Destroy](#destroy).

These checks follow the Dokploy v0.31.4 source, and most of their tests use a fake. The live test in `test/live/remote/Application.test.ts` passed on a real remote server with Dokploy v0.32.3: it routed a domain through the server's Traefik, and it failed a domain write while Dokploy could not reach the server.

### Other domains in the route file

If Dokploy cannot read the file over SSH, it writes the file back without the other domains' routes. If a delete then leaves no router in the file, Dokploy removes the whole file. The provider cannot prevent either outcome.

Before each create, update, and delete, the provider runs these checks:

1. The provider lists the application's other enabled domain rows. It uses the rows, not the file, to determine which routers Dokploy writes for each domain.
2. If the file is missing or lacks an expected router, the provider lists the domains again. It checks the same file against that listing. A domain deleted or disabled in the meantime no longer needs a router.
3. If an enabled domain in that listing still lacks a router, the provider fails with `DomainRoutesLost` and `written: false`. It sends nothing.
4. If the checks pass, the provider also records routers already in the file for other domains of the same application. A domain saved after the listing can have a router in the file.

State records the other domains with the attempt. For a create, state records them before the provider sends the create.

After the write or delete, the provider checks the recorded domains for missing routers. It reports a missing router only if a fresh listing still shows the domain as enabled. If the provider finds any lost routes, the deploy or destroy fails with `DomainRoutesLost` and `written: true`. The error names the affected hosts on each retry until their routes return or the domains are removed or disabled.

- Creates, updates, and deletes of domains, redirects, and BasicAuth entries on one Dokploy instance take turns in one process, on any application. Dokploy rewrites the application's whole route file for each of them, and builds a domain's routers from the redirects and users it read before. It also rewrites one shared middlewares file for each of them, a domain's path middlewares included. So two at once could drop each other's change. Deploys in other processes are not locked out.
- A disabled domain has no routers and is not required.
- To restore a lost route, save the affected domain in the dashboard or disable it and re-enable it. Then deploy.
- If two enabled domains both lack their routers, an update of either domain fails and names the other.
- If a remote create loses its reply and the declaration is then dropped, destroy does not check the other routes that the create could have changed. Check those routes in the dashboard.

## Drift

Drift repair cannot record the route file check, so it does not write a domain on a remote server. It fails with `DomainRepairNeedsDeploy`. The next deploy writes the domain.

## Renames and type changes

- `renamedFrom` fails with `DomainRenameUnsupported`.
- A logical id whose state records another resource type fails with `DomainTypeChanged`.

Neither failure changes anything.

## Destroy

After a delete on a remote server, neither of the domain's routers may remain in the file. A missing file counts only when the recorded node answers both reads around the file read. Otherwise the deploy or destroy fails with `DomainRouteRemovalUnconfirmed`. State keeps the domain, and the next destroy checks again, even if the domain row is gone.

Deleting an application in the dashboard also deletes its domain rows. If the application is gone, destroy calls `settings.readTraefikFile` with the recorded server and path, between the same two node reads. It releases the domain only if the file is missing or contains neither router. Otherwise it fails with `DomainRouteRemovalUnconfirmed`.

Dokploy's file read cannot distinguish a missing file from one that the server's SSH user cannot read. The provider cannot detect a server where Docker answers but the SSH user cannot read the dynamic Traefik directory. On such a server, the provider can report removal while Traefik still serves the route.

## Removal outside the stack

- When a domain is removed outside the stack, the next deploy makes it again on the application that the declaration names. The exception is a domain that was adopted or is declared by `domainId`.
- On destroy, a domain that is already gone counts as deleted. On a remote server, the provider still checks the route file.

## Moving a domain

A domain never moves to another application.

- Changing `applicationId` fails the plan with `DomainReplacementRefused` (reason `application`), and nothing changes.
- When the new id is known only during the deploy, the plan is an update. If the id differs, the deploy fails the same way before any write.
- The provider never replaces a domain that was adopted or is declared by `domainId`. The plan fails with `DomainReplacementRefused`.

To route the host to another application, declare the domain there under a new logical id and remove the old declaration.

- The deploy makes the new domain first and then deletes the old domain. For a moment, both applications have a router for the route.
- The deploy never deletes an adopted old domain. Its router stays in Dokploy, next to the new router, until you remove it in the dashboard.

## Lookup

`Dokploy.Domain.lookup({ domainId })` reads a domain without managing it.

## Nuke

Nuke never lists domains, because nothing marks who owns one.
