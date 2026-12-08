# `Dokploy.TraefikConfiguration`

Traefik on the self-hosted Dokploy server. The provider only reads its configuration and Docker status.

```ts
const traefik = Dokploy.TraefikConfiguration.lookup({});
```

## Lookup

`Dokploy.TraefikConfiguration.lookup({})` takes no props. The provider inspects `dokploy-traefik` with `docker.getConfig`.

If Docker finds a container or service, the provider uses `docker.getServiceContainersByAppName` to list tasks of the service with that name. If the first inspection found a service, the provider calls `docker.getConfig` again after listing the tasks.

The provider then calls `settings.haveActivateRequests` and `settings.getWebServerSettings`. The settings row must match the one the provider used to resolve the target. This check prevents the lookup from returning another instance's Traefik configuration under that target.

The API key needs Dokploy's `read` permission on `docker`. Owner and admin keys have it. Member keys have it if the member has Docker access, `canAccessToDocker`. Custom role keys have it if the role grants it.

| Attribute | Value |
|---|---|
| `running` | Whether the container or a task of the service runs. A task can run on any node in the Swarm. |
| `runsAs` | `container` for a standalone container or `service` for a Swarm service. The installer creates a standalone container. |
| `image` | The container's image reference or the reference in the service spec. |
| `dashboardPublished` | Whether `extraPorts` has an entry with target port 8080, the Traefik dashboard port. This does not check that Traefik's dashboard answers. The value is `"unknown"` if `extraPorts` is unknown. |
| `accessLogFileConfigured` | Whether Dokploy reports that `traefik.yml` sets an access log file. The dashboard toggle reports the same setting. |
| `extraPorts` | Bindings Docker publishes for the container, or ports the service's endpoint spec requests. |
| `target` | The Dokploy instance. |

The provider reduces Docker inspection results to the fields it needs when it decodes the response. Traefik's environment and files never reach attributes, errors, logs, or spans.

On Dokploy Cloud, the lookup fails with `InstanceLookupUnsupported` and reason `cloud`. Dokploy Cloud has no instance Traefik to read. Every resource reads the settings row to resolve its target. If the row does not exist yet, Dokploy creates it on the first lookup.

### Unknown values

The provider reports a Docker value it cannot prove as `"unknown"`. Dokploy returns no object if Docker fails or the name is missing. An inspection that finds nothing leaves `image` unknown and does not prove that Traefik is absent.

Dokploy prefers a Swarm service named `dokploy-traefik` over a container with that name. The command `docker inspect` finds the container first. The provider reports the container only if it runs and the service task list is empty. The provider takes the image and ports from one inspection.

When Docker finds a container, a task in the list indicates that a service also exists. A stopped container may be left over from a move to a service. Dokploy also returns an empty task list when the read fails. If Docker finds a stopped container, or finds a running container and lists a task, `running`, `runsAs`, `image`, and `extraPorts` are `"unknown"`. If both objects exist and the task read fails, a running container can still read as `container`.

If the service changes between inspections or the name resolves to another object, the same four attributes are `"unknown"`. If the service is unchanged, the provider uses its task list to determine whether it runs. A running task of the service proves `running` is `true`. To prove `running` is `false`, the list must contain only the service's own tasks, each in a known nonrunning state. Examples are `shutdown` and `failed`. An empty list cannot prove that the service is stopped. An empty or unfamiliar state does not prove whether a task or container runs. The provider discards that state text.

### Extra ports

| Field | Value |
|---|---|
| `published` | The port on the Dokploy server. |
| `target` | The port inside Traefik's container. |
| `protocol` | The transport protocol. |
| `hostIp` | The bound address. The provider omits this field for service ports and for container ports bound to all IPv4 and IPv6 addresses. |

The provider omits bindings with target port 80 or 443, regardless of the published port. Two published ports with the same target count as two entries. A binding on both `0.0.0.0` and `::` counts as one entry without `hostIp`. If the binding uses only one of those addresses, the entry retains that address to distinguish IPv4 from IPv6.

### Access log

Traefik applies the file configuration at its next start. An access log without a file goes to standard output. A value of `false` for `accessLogFileConfigured` therefore does not prove that Traefik logs no requests.

## Why Traefik is read only

A managed declaration fails with `InstanceLookupUnsupported` before the provider writes anything. Change Traefik in the dashboard.

Dokploy's setters for Traefik's environment, extra ports, and dashboard return before they recreate the container. The recreation stops every route on the instance for several seconds. It starts the Traefik version Dokploy pins, regardless of the previous version. The API response does not show whether the new container started.

Changes to `traefik.yml`, including access log changes, take effect only after Traefik restarts. Traefik cannot start if it cannot parse the file.
