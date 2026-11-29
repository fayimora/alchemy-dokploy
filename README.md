# alchemy-dokploy

A [Dokploy](https://dokploy.com) provider for [Alchemy](https://alchemy.run), built on the `@distilled.cloud/dokploy` SDK.

**Status: empty skeleton.** There are no resources yet and nothing is published to npm. The package builds, and that is all it does.

## Development

Tool versions come from `mise.toml`: Node 24, Bun 1.3.13 and pnpm 12.23.0.

```sh
mise install
pnpm install
pnpm format        # rewrite files with oxfmt
pnpm format:check  # fail if any file is not formatted
pnpm lint          # oxlint with type-aware and Effect rules
pnpm build
```

`pnpm install` runs the `prepare` script, which calls `effect-tsgo patch --oxlint` from `@effect/tsgo`. It swaps the installed oxlint and tsgolint binaries for builds that include the Effect rules (`effecttsgo/*`), so run `pnpm install` again if `pnpm lint` reports an unknown `effecttsgo` plugin.

## Credentials

Credentials for the test instance go in `mise.local.toml`, which is gitignored. Never put a Dokploy key in `mise.toml` or in your global mise config.

```toml
# mise.local.toml
[env]
HETZNER_API_TOKEN = "..."
DOKPLOY_URL = "http://127.0.0.1:3000"
DOKPLOY_API_KEY = "..."
```

`HETZNER_API_TOKEN` is a Hetzner Cloud API token for the project that holds the test server. Alchemy's Hetzner provider reads `HCLOUD_TOKEN`, so `mise.toml` passes the value on under that name.

The test suite deletes what it creates. It must only ever run against a disposable Dokploy instance.

## Pinned versions

| Package | Version |
|---|---|
| `alchemy` | 2.0.0-beta.87 |
| `@distilled.cloud/dokploy` | 1.0.0-rc.20 |
| `effect` | 4.1.7 |

`alchemy` is a beta. Upgrade these together and run the build after each upgrade.
