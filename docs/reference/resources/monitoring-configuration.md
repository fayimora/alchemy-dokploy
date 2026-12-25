# `Dokploy.MonitoringConfiguration`

Local monitoring on the self-hosted Dokploy server. The provider only reads the configuration and Docker status.

```ts
const monitoring = Dokploy.MonitoringConfiguration.lookup({});
```

## Lookup

`Dokploy.MonitoringConfiguration.lookup({})` takes no props. The provider calls `settings.getWebServerSettings` and checks that the row matches the one it used to resolve the target. From Dokploy v0.31.13 on, that row holds no monitoring values, so the provider also calls `admin.getAgentSettings`. The provider then reads the Swarm service with `docker.getConfig` and `docker.getServiceContainersByAppName`.

Through v0.31.12, the service is `dokploy-monitoring`. Dokploy v0.31.13 replaced it with an agent, whose service is `dokploy-agent`. An older service that still runs after an upgrade does not count: Dokploy removes it when someone sets up monitoring again.

From v0.31.13 on, the lookup needs an owner's or an admin's API key. On earlier releases, the API key needs Dokploy's `read` permission on `docker`. Owner and admin keys have it. Member keys have it if the member has Docker access, `canAccessToDocker`. Custom role keys have it if the role grants it. Without that permission, the lookup fails with `RequestFailed`.

| Attribute | Value |
|---|---|
| `installed` | `true` if the inspection finds a Swarm service or the provider can determine whether that service runs from its tasks. Otherwise `"unknown"`, never `false`. |
| `running` | Whether a task of the service runs on any node in the Swarm. |
| `port` | The configured port that the monitoring service publishes. Absent from v0.31.13 on, because the agent publishes no port. |
| `refreshRate` | The configured interval for collecting the Dokploy server's metrics, in seconds. |
| `containerRefreshRate` | The configured interval for collecting container metrics, in seconds. Absent from v0.31.13 on, because the agent collects them at `refreshRate`. |
| `retentionDays` | The configured number of days to keep metrics. |
| `thresholds` | The CPU and memory usage percentages above which Dokploy notifies. A value of 0 turns off that threshold. |
| `target` | The Dokploy instance. |

The numbers come from the settings that Dokploy stores. The service picks up stored changes only at its next setup. The token and callback URL never reach attributes, errors, logs, or spans. The callback URL can carry credentials.

Docker provides no proof that the monitoring service is absent. Dokploy's Swarm service list omits all names starting with `dokploy-`. Dokploy returns nothing for both an inspection and a task listing if Docker fails or the service is missing. On a fresh instance, `installed` is `"unknown"`.

If any task of the service runs, `running` is `true`. For `running` to be `false`, the list must contain tasks. They must all belong to the service and be in known nonrunning states. Examples of these states are `shutdown` and `failed`. Otherwise, `running` is `"unknown"`. An empty list, a task from another service, or an empty or unfamiliar task state cannot prove that the service has stopped.

On Dokploy Cloud, the lookup fails with `InstanceLookupUnsupported` and reason `cloud`. Dokploy Cloud has no local monitoring to read. The same restriction applies to [panel settings](instance-panel-settings.md) and [Traefik](traefik-configuration.md).

The three lookups expect an initialized instance with a settings row. Every resource reads that row to resolve its target. If the row does not exist yet, Dokploy creates it on the first lookup.

## Why monitoring is read only

A managed declaration fails with `InstanceLookupUnsupported` before the provider writes anything. Set up monitoring in the dashboard.

Dokploy's setter stores the configuration and installs or updates the service. The service mounts the Docker socket and the Dokploy server's `/proc` and `/sys`. The API cannot undo a write, because no call removes the service.

Through v0.31.12, the setter also refuses the initial defaults, and cleaning the monitoring data deletes the service's database file. The service cannot start again until someone sets up monitoring again.
