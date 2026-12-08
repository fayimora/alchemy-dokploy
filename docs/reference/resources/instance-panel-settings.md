# `Dokploy.InstancePanelSettings`

The settings that Dokploy stores for access to the self-hosted Dokploy panel. The provider only reads them.

```ts
const panel = Dokploy.InstancePanelSettings.lookup({});
```

## Lookup

`Dokploy.InstancePanelSettings.lookup({})` takes no props. The provider reads `settings.getWebServerSettings` and checks that the row matches the one it used to resolve the target.

Any authenticated API key can read the row, regardless of role or permissions. The row belongs to the whole instance.

| Attribute | Value |
|---|---|
| `settingsId` | The instance's settings row id. |
| `host` | The stored domain, or `null` if none is set. Dokploy treats an empty string the same way. |
| `https` | The stored HTTPS flag. |
| `certificateType` | The stored certificate type, either `none`, `letsencrypt`, or `custom`. |
| `serverIp` | The address Dokploy uses in generated domains and links. It also sets the sign-in origin. |
| `target` | The Dokploy instance. |

These attributes do not show whether Dokploy publishes port 3000 or which certificate Traefik serves. No other settings reach attributes, including the Let's Encrypt email address.

On Dokploy Cloud, the lookup fails with `InstanceLookupUnsupported` and reason `cloud`. Dokploy Cloud has no instance settings to read. Every resource reads the settings row to resolve its target. If the row does not exist yet, Dokploy creates it on the first lookup.

## Why panel settings are read only

A declaration such as `Dokploy.InstancePanelSettings("Panel", ...)` fails with `InstanceLookupUnsupported` before the provider writes anything. Change these settings in the dashboard.

- Dokploy's domain setter also rewrites the panel's Traefik route. A domain change can make the previous address stop working within seconds.
- If the setter receives an email address, it also rewrites Traefik's main file.
- If HTTPS is on and the certificate type is `letsencrypt`, Traefik asks Let's Encrypt for a certificate.
- No API call clears the domain. The closest call deletes the panel's route file. Restoring that file takes a manual write.
