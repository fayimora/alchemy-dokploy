# alchemy-dokploy

A [Dokploy](https://dokploy.com) provider for [Alchemy](https://alchemy.run), built on the `@distilled.cloud/dokploy` SDK.

**Status: early.** The resources are `Dokploy.Tag`, `Dokploy.Project`, `Dokploy.Environment` and `Dokploy.ProjectTag`. Nothing is published to npm.

## Resources

### `Dokploy.Tag`

A tag, unique by name in the organization. Deploying over an existing tag needs `adopt(true)`. An adopted tag is kept on destroy unless `deleteAdopted` is set.

### `Dokploy.Project`

A project and the default `production` environment Dokploy creates with it.

```ts
const project = yield* Dokploy.Project("App", {
  name: "app", // defaults to a generated name
  description: "The app",
  env: { DATABASE_URL: yield* Config.Redacted("DATABASE_URL") },
  defaultEnvironment: { description: "Production", env: { LOG_LEVEL: "info" } },
});
```

- `env` and `defaultEnvironment.env` each own the whole env string when given, so keys left out are removed. When omitted, the live env is left alone. Keys must be variable names (`[A-Za-z_][A-Za-z0-9_]*`). Values are written so that Dokploy's parser reads them back unchanged, `${{project.NAME}}` references included; a value that no quoting can carry is refused with `UnrepresentableEnvValue`.
- The attributes are `projectId`, `name`, `description`, `defaultEnvironmentId`, `defaultEnvironmentDescription`, `envRevision`, `defaultEnvironmentEnvRevision`, `markerTagId`, `target` and `adopted`. Env values never appear in them. `envRevision` is the SHA-256 of the env string, present only when the env is managed, so a workload can tell that it changed. A digest of a secret with little entropy can be guessed, so treat state as secret. The props themselves, env values included, are kept in state as the engine stores them.
- Dokploy project names are not unique, so ownership is recorded in a tag the provider attaches to the project. Its name is `alchemy-owner/v1/<created|adopted>/<stack>/<stage>/<logical id>/<project id>`, each part percent-encoded. A marker counts only on the project whose id it names, so a copy made with `project.duplicate`, or the same tag attached to another project, does not read as owned. After lost state the project is found by its marker; after a crash between the create and the marker, by its generated name. A name you chose is never taken as proof.
- Adopt an existing project by id: `Dokploy.Project("Legacy", { projectId: "..." }).pipe(adopt(true))`. Adoption fails with `ProjectOwnedElsewhere` when the project already carries a marker for another stack, stage or logical id, so a project never has two owners. The first deploy only attaches the marker, and fails with `AdoptionWouldDropEnvKeys` (naming the keys, not the values) if a managed env lacks keys the live env has. Later deploys apply the props. An adopted project is kept on destroy, without its marker, unless `deleteAdopted` is set.
- Destroy fails closed: it deletes only a project that has nothing but its default environment, with no services in it, and only with an `owner` or `admin` key. Otherwise it fails with `ProjectNotEmpty` or `ProjectDeleteNotPermitted`.
- `Dokploy.Project.lookup({ projectId })` reads a project without managing it.
- For `alchemy unsafe nuke`, `list` returns every project an Alchemy stack created on the target, from any stack and stage, because nuke scans with a placeholder stage. It runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`. Adopted projects are never listed.

### `Dokploy.Environment`

An additional environment in a project. The default `production` environment belongs to `Dokploy.Project` and its `defaultEnvironment` prop; this resource refuses the name `production` and any default environment with `DefaultEnvironmentRefused`.

```ts
const staging = yield* Dokploy.Environment("Staging", {
  projectId: project.projectId,
  name: "staging", // defaults to a generated name
  description: "Staging",
  env: { LOG_LEVEL: "debug", DATABASE_URL: "${{project.DATABASE_URL}}" },
});
```

- Changing `projectId` replaces the environment. Changing `name`, `description` or `env` updates it in place. `env` follows the same rules as on `Project`: given, it owns the whole string; omitted, the live env is left alone.
- The attributes are `environmentId`, `projectId`, `name`, `description`, `envRevision` (present only when `env` is managed), `target` and `adopted`.
- Environments have no place for an ownership marker, so ownership is the id in state. After a crash between the create and the state write, the environment is found again by its generated name. Dokploy allows several environments with one name in a project, so a name you chose is never claimed: a new environment is created next to it. Adopt the existing one by id instead.
- Adopt an existing environment by id: `Dokploy.Environment("Preview", { projectId, environmentId: "..." }).pipe(adopt(true))`. It must belong to `projectId` (`EnvironmentNotInProject` otherwise) and to the target's organization. The first deploy changes nothing, and fails with `EnvironmentAdoptionWouldDropEnvKeys` (naming the keys, not the values) if `env` lacks keys the live env has. Later deploys apply the props. An adopted environment is kept on destroy unless `deleteAdopted` is set.
- Destroy fails closed: it re-reads the environment and refuses with `EnvironmentNotEmpty` while it holds any service. An environment or project that is already gone counts as deleted.
- `Dokploy.Environment.lookup({ environmentId })` reads an environment without managing it.
- Nuke never lists environments, because nothing marks who owns one. Nuke deletes environments before projects.

### `Dokploy.ProjectTag`

Attaches a tag to a project: `Dokploy.ProjectTag("AppTeam", { projectId, tagId })`. Changing either id replaces the link. Removing it detaches only that tag. A link that already exists when no state records it needs `adopt(true)`. It refuses to attach a project ownership marker. Nuke never lists links.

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
- Each live file checks the credentials the provider resolved once more, then removes every tag and project whose name starts with `alchemy-test-`, and every ownership marker whose project is gone. It does the same after its last test (`test/helpers.ts`).
- Test files run one at a time, because they share the one instance.
- Tests only create made-up data, and every name starts with `alchemy-test-`. After a run the instance has no tags and no projects.
- `test/InstanceUrl.test.ts`, `test/api.test.ts`, `test/Target.test.ts`, `test/Env.test.ts`, `test/EnvironmentChecks.test.ts` and `test/Ownership.test.ts` need no instance, but the guard still runs first. Those that call the SDK get answers from `probes/fixtures/` through a fake HTTP client (`test/fakeDokploy.ts`). `test/Env.test.ts` checks the env format against `dotenv` 16.4.5, the parser Dokploy uses.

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
