# alchemy-dokploy

A [Dokploy](https://dokploy.com) provider for [Alchemy](https://alchemy.run), built on the `@distilled.cloud/dokploy` SDK.

**Status: early.** The only resource is `Dokploy.Tag`. Nothing is published to npm.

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

## Test instance

The suite runs against one disposable Dokploy instance on a Hetzner server. The scripts need `op` (the 1Password CLI), `jq`, `ssh` and `curl`.

```sh
pnpm infra:up            # create the server and its firewall, install Dokploy
pnpm infra:tunnel start  # reach the panel at http://127.0.0.1:13000
pnpm bootstrap           # create the owner and an API key, fill in mise.local.toml
pnpm infra:down          # delete the server, which stops the billing
```

Run them in a shell where mise is active, or put `mise exec --` in front.

- The firewall is attached when the server is created. It allows ports 22, 80 and 443 from the address of the machine that ran `infra:up`, and nothing else. Run `infra:up` again if your address changes.
- Dokploy's panel listens on port 3000 over plain HTTP, and the first signup becomes the owner. That port is never opened. The panel is only reachable through the SSH tunnel.
- `infra/up.sh` installs Dokploy with the official installer, pinned to one Dokploy version and to the checksum of the installer script that was read. If the script changes upstream, the install stops until `INSTALLER_SHA256` in `infra/lib.sh` is updated.
- `pnpm bootstrap` writes `.alchemy/dokploy-test-target.json`. `test/guard.ts` refuses any URL and key that do not match that record, so the suite cannot run against another instance by accident.

Everything under `.alchemy/` is local and gitignored. It holds the Alchemy state for the server, an SSH key for it, and the made-up owner login. The state is not encrypted, so treat the folder as secret.

## Running the tests

```sh
mise exec -- pnpm test
```

`pnpm test` runs Vitest on Node 24. It needs the test instance and its tunnel (see above), `DOKPLOY_URL` and `DOKPLOY_API_KEY` in `mise.local.toml`, and the record `pnpm bootstrap` wrote.

- Before any test file runs, `test/setup.ts` calls `assertTestTarget` from `test/guard.ts` with `DOKPLOY_URL` and `DOKPLOY_API_KEY`. If the guard refuses, nothing runs and the command fails.
- Each live file checks the credentials the provider resolved once more, then removes every tag and project whose name starts with `alchemy-test-`. It does the same after its last test (`test/helpers.ts`).
- Test files run one at a time, because they share the one instance.
- Tests only create made-up data, and every name starts with `alchemy-test-`. After a run the instance has no tags and no projects.
- `test/InstanceUrl.test.ts`, `test/api.test.ts` and `test/Target.test.ts` need no instance. They answer the SDK from `probes/fixtures/` through a fake HTTP client (`test/fakeDokploy.ts`), but the guard still runs first.

## Live API probes

`mise exec -- pnpm probes` runs `probes/run.ts` against the test instance. It checks what the research notes say about Dokploy's API, writes one response fixture per call to `probes/fixtures/` and a summary to `probes/RESULTS.md`, and removes everything it created. Fixtures keep only allowlisted response values; every other field is recorded by name and type.

## Operation coverage

`coverage/operations.tsv` lists every Dokploy API operation and how far this provider covers it. `mise exec -- pnpm coverage` prints the counts per router and per category; `node coverage/report.ts --check` validates the file. See `coverage/README.md`.

## Pinned versions

| Package | Version |
|---|---|
| `alchemy` | 2.0.0-beta.87 |
| `@distilled.cloud/dokploy` | 1.0.0-rc.20 |
| `effect` | 4.1.7 |

`alchemy` is a beta. Upgrade these together and run the build after each upgrade.
