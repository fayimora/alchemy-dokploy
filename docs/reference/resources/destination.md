# `Dokploy.Destination`

An S3 destination for backups, created in the dashboard. The provider only reads it.

```ts
const bucket = Dokploy.Destination.lookup({ destinationId: "Abc123" });
```

## Lookup

`Dokploy.Destination.lookup({ destinationId })` reads a destination without managing it.

The attributes are `destinationId`, `name`, `provider`, `bucket`, `region`, `endpoint`, `hasUnsafeEndpoint`, `hasAdditionalFlags`, and `target`.

- `endpoint` is lowercased, without user info, query, fragment, or trailing slash.
- `hasUnsafeEndpoint` says whether the endpoint that Dokploy holds has user info, a query, or a fragment.
- The provider leaves the access key, secret key, and backup encryption key out of attributes. From v0.31.8, you can configure encryption in Dokploy.
- The extra rclone flags do not reach attributes either, because a flag can be as secret as the keys. `hasAdditionalFlags` only says whether there are any.

## Why destinations are read only

You cannot declare a destination as a managed resource. `Dokploy.Destination("Name", ...)` fails with `DestinationUnsupported` before anything is written.

- Deleting a destination makes Dokploy delete every backup and volume backup that writes to it. That includes backups that no API key of the organization can list.
- Changing a destination's endpoint or bucket sends all of those backups somewhere else.
