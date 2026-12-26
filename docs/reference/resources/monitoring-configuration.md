# `Dokploy.MonitoringConfiguration`

Local monitoring on the self-hosted Dokploy server. The provider only reads the configuration and Docker status.

```ts
const monitoring = Dokploy.MonitoringConfiguration.lookup({});
```

## Lookup

`Dokploy.MonitoringConfiguration.lookup({})` takes no props. The provider calls `settings.getWebServerSettings` and checks that the row matches the one it used to resolve the target. It reads the monitoring values with `admin.getAgentSettings`. It then reads the Swarm service `dokploy-agent` with `docker.getConfig` and `docker.getServiceContainersByAppName`.

The service `dokploy-monitoring` of an earlier Dokploy release does not count, even if it still runs after an upgrade. Dokploy removes it when someone sets up monitoring again.

The lookup needs an owner's or an admin's API key. With another key, it fails with `RequestFailed`.

| Attribute | Value |
|---|---|
| `installed` | `true` if the inspection finds a Swarm service or the provider can determine whether that service runs from its tasks. Otherwise `"unknown"`, never `false`. |
| `running` | Whether a task of the service runs on any node in the Swarm. |
| `refreshRate` | The configured interval for collecting the metrics of the Dokploy server and its containers, in seconds. |
| `retentionDays` | The configured number of days to keep metrics. |
| `thresholds` | The CPU and memory usage percentages above which Dokploy notifies. A value of 0 turns off that threshold. |
| `target` | The Dokploy instance. |

The numbers come from the settings that Dokploy stores. The service picks up stored changes only at its next setup. The agent's token never reaches attributes, errors, logs, or spans.

Docker provides no proof that the monitoring service is absent. Dokploy's Swarm service list omits all names starting with `dokploy-`. Dokploy returns nothing for both an inspection and a task listing if Docker fails or the service is missing. On a fresh instance, `installed` is `"unknown"`.

If any task of the service runs, `running` is `true`. For `running` to be `false`, the list must contain tasks. They must all belong to the service and be in known nonrunning states. Examples of these states are `shutdown` and `failed`. Otherwise, `running` is `"unknown"`. An empty list, a task from another service, or an empty or unfamiliar task state cannot prove that the service has stopped.

On Dokploy Cloud, the lookup fails with `InstanceLookupUnsupported` and reason `cloud`. Dokploy Cloud has no local monitoring to read. The same restriction applies to [panel settings](instance-panel-settings.md) and [Traefik](traefik-configuration.md).

The three lookups expect an initialized instance with a settings row. Every resource reads that row to resolve its target. If the row does not exist yet, Dokploy creates it on the first lookup.

## Why monitoring is read only

A managed declaration fails with `InstanceLookupUnsupported` before the provider writes anything. Set up monitoring in the dashboard.

Dokploy's setter stores the configuration and installs or updates the service. The service mounts the Docker socket and the Dokploy server's `/proc` and `/sys`. The API cannot undo a write, because no call removes the service.
