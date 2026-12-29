# Contributing

This page covers the tools, the test instance, and the test suites. The user documentation is in [`docs/`](docs/README.md).

## Set up the tools

`mise.toml` sets the tool versions: Node 24, Bun 1.3.13, and pnpm 12.30.1.

```sh
mise install
pnpm install
pnpm format        # rewrite files with oxfmt
pnpm format:check  # fail if any file is not formatted
pnpm lint          # oxlint with type-aware and Effect rules
pnpm build
```

`pnpm install` runs the `prepare` script, which calls `effect-tsgo patch --oxlint` from `@effect/tsgo`. The script swaps the installed oxlint and tsgolint binaries for builds that include the Effect rules (`effecttsgo/*`).

If `pnpm lint` reports an unknown `effecttsgo` plugin, run `pnpm install` again.

## Store the credentials

The test suite deletes what it creates. Run it only against a disposable Dokploy instance.

Put the credentials for the test instance in `mise.local.toml`, which is gitignored. Never put a Dokploy key in `mise.toml` or in your global mise config.

```toml
# mise.local.toml
[env]
HETZNER_API_TOKEN = "..."
DOKPLOY_URL = "http://127.0.0.1:3000"
DOKPLOY_API_KEY = "..."
```

`HETZNER_API_TOKEN` is a Hetzner Cloud API token for the project that holds the test server. Alchemy's Hetzner provider reads `HCLOUD_TOKEN`, so `mise.toml` passes the value on under that name.

## Create the test instance

The suite runs against one disposable Dokploy instance on a Hetzner server. The scripts need `op` (the 1Password CLI), `jq`, `ssh`, and `curl`.

Run the scripts in a shell where mise is active, or put `mise exec --` in front.

```sh
pnpm infra:up            # create the server and its firewall, install Dokploy
pnpm infra:tunnel start  # the panel at http://127.0.0.1:13000, deployed apps through Traefik at http://127.0.0.1:13080, test ports 30080 to 30083 under their own numbers
pnpm bootstrap           # create the owner and an API key, fill in mise.local.toml
pnpm infra:down          # delete the server, which stops the billing
```

The scripts work as follows:

- **Firewall.** `infra:up` attaches the firewall when it creates the server. The firewall allows ports 22, 80, and 443 from the address of the machine that ran `infra:up`, and nothing else. If your address changes, run `infra:up` again.
- **Panel.** The Dokploy panel listens on port 3000 over plain HTTP, and the first signup becomes the owner. The firewall never opens that port. You reach the panel only through the SSH tunnel.
- **Installer.** `infra/up.sh` installs Dokploy with the official installer. It installs the one release that the provider supports, `DOKPLOY_VERSION` in `infra/lib.sh`. The installer refuses to replace a different version. The live guard checks the version against the bootstrap record and against the supported release. If the script changes upstream, the install stops until you update `INSTALLER_SHA256` in `infra/lib.sh`.
- **Target record.** `pnpm bootstrap` writes `.alchemy/dokploy-test-target.json`. `test/guard.ts` refuses any URL and key that do not match that record, so the suite cannot run against another instance by accident.

Everything under `.alchemy/` is local and gitignored. The folder holds the Alchemy state for the server, an SSH key for the server, and the made-up owner login. The state is not encrypted, so treat the folder as secret.

## Remote test server

Tests for workloads that run outside the Dokploy server use a second Hetzner VM. By default it is a cx23 in nbg1 with bare Ubuntu 24.04. The test instance registers it and sets it up over SSH.

### Set up the remote test server

1. Set up and bootstrap the [test instance](#create-the-test-instance) first.
2. If nbg1 has no cx23 available, set `DOKPLOY_REMOTE_LOCATION` or `DOKPLOY_REMOTE_SERVER_TYPE` before the first run. An existing VM keeps its location and type because changing either would replace it. Create the VM at the start of your work session:

   ```sh
   mise exec -- infra/remote-up.sh              # create the VM and its firewall, write the remote record
   ```

   The firewall allows only TCP port 22. It accepts connections from the Dokploy server's IPv4 address and the address of the machine that ran `remote-up.sh`. If your address changes, run `remote-up.sh` again. The script keeps the existing VM and restores both firewall rules.

   The script creates two SSH key pairs in `.alchemy/test-server/remote/`. The scripts use `id_ed25519`. The Dokploy panel uses `dokploy_ed25519`. The VM authorizes both keys for root at creation, and the scripts never print them.

   The file `.alchemy/dokploy-test-remote.json` holds the test instance's origin and organization. It also holds the Hetzner server id, the VM's address, its SSH host key fingerprint, and its creation time. The record holds no key.

3. Set the VM up for Dokploy, for example with **Setup Server** in the dashboard. `pnpm bootstrap:remote` only verifies the host and never runs Dokploy's install script. After the VM is ready, run [remote bootstrap](#register-the-remote-test-server) to add the Dokploy server id and Swarm node id to the record.
4. Start the tunnel:

   ```sh
   mise exec -- infra/remote-tunnel.sh start    # the VM's Traefik at http://127.0.0.1:33080, test ports 33081 and 33082 under their own numbers
   ```

5. On a new or rebuilt VM, run `remote-witness.sh` after the VM has Docker and `pnpm bootstrap:remote` has finished:

   ```sh
   mise exec -- infra/remote-witness.sh         # keep the witness volume the remote tests read
   ```

   Dokploy returns an empty volume list if it cannot reach the VM over SSH. The tests accept a list only if it shows the volume `alchemy-test-volume-witness` with the label `alchemy-dokploy.test-witness=true`. No test removes this volume. If Docker is already installed, `remote-up.sh` runs the witness script too.

### Cut or restore SSH

If a check needs Dokploy to lose SSH access, run `remote-block.sh block`. The script removes only the test instance's firewall rule. It leaves the VM untouched and your SSH session open. Restore the rule before you resume work that needs Dokploy to reach the VM.

```sh
mise exec -- infra/remote-block.sh block     # cut SSH from the panel host to the VM
mise exec -- infra/remote-block.sh restore   # let it in again
```

### Rebuild the remote test server

If you need a bare VM at the same address, rebuild it:

```sh
mise exec -- infra/remote-rebuild.sh --yes   # wipe the VM back to bare Ubuntu, keeping its address
```

`remote-rebuild.sh` keeps the Dokploy registration and drops the Swarm node id from the remote record. The remote tests refuse to run until you set up the VM again.

### Delete the remote test server

Hetzner bills the VM and its IPv4 address by the hour until you delete them. `remote-up.sh` and `pnpm test:live:remote` print the VM's age. Delete the VM at the end of the work session:

```sh
mise exec -- infra/remote-down.sh            # delete the VM, which stops the billing
```

`remote-down.sh` first removes every Dokploy server row at the VM's address. It then removes each SSH key row that those registrations used if the row holds the VM's Dokploy key.

If a registration still has an application, Compose project, or database row, the script lists those rows and deletes nothing. Those rows would point to a missing VM, and `server.remove` refuses to remove a registration with such rows. The `--force` flag deletes the VM anyway and leaves those rows in Dokploy.

### Run the remote API probes

With the tunnel open, run `mise exec -- pnpm probes:remote [main | identity]` under the same lock as `test:live`. The script passes the arguments to `probes/remote.ts` and formats the fixtures on success. The probes record Dokploy's behavior on the VM in the "Remote server probes" part of `probes/RESULTS.md`. They write fixtures under `probes/fixtures/remote/`.

- Before any write, the probe script checks that the recorded address is a public IPv4 address. It must differ from both the address that the panel reports and the Dokploy server's address. The script also checks that the VM offers the recorded SSH host key. It refuses setup if Dokploy has a server row at that address that the script did not create.
- The script gives each row it creates a name unique to the run. It writes the intent to `.alchemy/test-server/remote/probe-journal-<hash>.json` before the request and the id after the request. It records the Docker services, volumes, paths, and user that each row leaves on the VM. Cleanup removes only resources that the journal names. It removes a project, destination, server, or key only if no resource outside the run depends on it.
- The script requires `ALCHEMY_PROBE_ALLOW_REMOTE_DISRUPT=1` to cut SSH with `remote-block.sh`, stop Traefik on the VM, or run an install that is expected to fail. It records each cut or stop before making it. It clears the journal entry only after it verifies that SSH or Traefik is back, even after Ctrl-C.
- If a cut, a stopped Traefik, a row, or a host resource remains, the script exits nonzero and keeps the journal. It prints the command that restores SSH or starts Traefik. The next run tries cleanup first and refuses to start while anything remains.
- Fixtures keep selected fields, statuses, and error categories. They never keep a whole response or error message. The script replaces both addresses, keys, fingerprints, and tokens with placeholders.
- The `main` part stores the Hetzner server id, host key fingerprint, boot id, and Swarm node id in `.alchemy/test-server/remote/probe-identity.json`. To check if the node id survives a reboot, reboot the VM from the Hetzner console. Then run the `identity` part. The probe reports an unchanged boot id or a changed host key without counting either as a reboot.

## Run the tests

```sh
mise exec -- pnpm test       # both suites
mise exec -- pnpm test:unit  # no instance needed
mise exec -- pnpm test:live  # against the test instance
mise exec -- pnpm test:live:remote  # against the test instance and the remote test server
```

The tests run on Node 24 with Vitest, in three projects. `pnpm test` runs the `unit` and `live` projects.

### The `unit` project

`unit` is every file under `test/` outside `test/live/`.

- The files send no request to a Dokploy instance and need no credentials, so they run in parallel. CI runs them.
- The files that call the SDK get answers from `probes/fixtures/` through a fake HTTP client, `test/fakeDokploy.ts`.
- `test/Env.test.ts` checks the env format against `dotenv` 16.4.5, the parser that Dokploy uses.

### The `live` project

`live` is every test file in `test/live/` outside `test/live/remote/`. It needs all of these:

- The test instance and its tunnel.
- `DOKPLOY_URL` and `DOKPLOY_API_KEY` in `mise.local.toml`.
- The record that `pnpm bootstrap` wrote.

`live` runs after the `unit` project. Its files run one at a time, because they share the one instance.

Vitest runs live files one at a time only within one command. Live commands share the instance settings and the cleanup of test rows. Do not run two live commands against one instance at the same time. Run each command under one lock:

```sh
flock /tmp/dokploy-live.lock mise exec -- pnpm test:live
```

### The `live-remote` project

`live-remote` runs the tests in `test/live/remote/` one file at a time. It needs everything that `live` needs and a [remote test server](#remote-test-server) registered in Dokploy. Run `pnpm test:live:remote` under the same lock as `test:live`.

Tests that cut the Dokploy panel's SSH access or could run Dokploy's install script on the remote test server require `DOKPLOY_TEST_REMOTE_DISRUPTIVE=1`.

The command runs `test/live/remote/setup.ts` with Node before it starts the Vitest project. This step checks that `.alchemy/dokploy-test-remote.json` exists and has the required VM fields. The Vitest guard also requires the server id and node id. A missing or incomplete record fails the command with a message instead of skipping the tests.

### Register the remote test server

After `remote-up.sh`, set up the VM for Dokploy before you bootstrap its registration. Run `mise exec -- pnpm bootstrap:remote` under the same lock as `test:live`. The command runs `test/bootstrapRemote.ts`.

The script registers the remote test server with the provider's `Dokploy.SshKey` and `Dokploy.Server`. It declares `setup: "verify"`, so it checks the host without running Dokploy's install script. It adds the server id and Swarm node id to the remote record and runs `assertRemoteTarget`.

The key row holds the pair from `.alchemy/test-server/remote/dokploy_ed25519`. Both rows use the name `dokploy-<instance>-remote-<digest>`. This name keeps the live sweep from treating the rows as test data. The script `remote-down.sh` removes them.

The Alchemy state lives in `.alchemy/state/DokployTestRemoteRegistration/`, with one stage per panel, organization, and VM. The state holds the private key in plain text.

If the record already passes the guard, bootstrap changes nothing. After `remote-rebuild.sh` or on a new VM, the next run registers a new server row. Remote bootstrap has not yet been run against a remote server.

### The target guard

Before any live file runs, `test/live/setup.ts` calls `assertTestTarget` from `test/guard.ts` with `DOKPLOY_URL` and `DOKPLOY_API_KEY`. If the guard refuses, no live test runs and the command fails.

Each live file gets its test API from `liveTest()` in `test/live/helpers.ts`, except the server tests described below. `liveTest()` checks the credentials that the provider resolved once more.

Before any remote file runs, `test/live/remote/setup.ts` calls `assertRemoteWitness` from `test/guard.ts`. That guard runs `assertRemoteTarget` first. After checking the test instance, it checks these conditions:

- The record belongs to that Dokploy panel and organization.
- The VM's address differs from the address that the panel reports through `settings.getIp`.
- `server.one` reports the recorded server in the recorded organization at the recorded address.
- `cluster.getNodes` lists the recorded Swarm node for the server.

Then `dockerVolume.getVolumes` must list `alchemy-test-volume-witness` with the label `alchemy-dokploy.test-witness=true` on that server. If the witness is missing, the guard fails and says to run `infra/remote-witness.sh`. Dokploy supplies labels as Docker text, `key=value,key=value`. Ledger cleanup checks for that same volume and label in every remote volume list it reads.

### What each test may create

- Each test gets a scratch stack with fresh in-memory state. The test runner destroys that stack when the test ends.
- Tests create only made-up data, and every name starts with `alchemy-test-`.
- After a run, the instance holds no tags, projects, or backup destinations that a test made.

Use an instance dedicated to these tests. The target guards check the instance. Do not edit test rows during a run. Cleanup refuses rows that it cannot prove belong to the tests. It does not protect against manual changes to fixtures during a run. Examples include renaming, moving, or adopting a database, or attaching another database's backup job or destination to it.

### The cleanup around each live file

`liveTest()` cleans the instance before the first test of a file, and again after the last test. The cleanup removes these rows, in this order:

1. Every tag, project, and backup destination whose name starts with `alchemy-test-`, and every ownership marker whose project is gone.
2. The registries, SSH keys, certificates, notifications, and Git connections that a field shows as a test's and that nothing uses. See `test/live/testRows.ts`.
3. The AI, DNS, vault, and telemetry providers marked by the `alchemy-test-` name prefix or a create token. The cleanup also selects AI and telemetry providers whose marker names a test stack's stage and the row's own id. It leaves vault providers that env still references or that the reference scan cannot verify. It leaves telemetry providers with an agent binding.
4. The suite user's keys named `alchemy-test-` or `alchemy-k-`.
5. The organizations that the suite user owns and that are named `alchemy-test-` or with a create token.

The cleanup never removes these:

- The suite's own organization.
- The key that the suite acts with. No read says which key sent a request. The cleanup therefore keeps, by id, every key that `user.get` lists as made before `pnpm bootstrap` wrote the target record.
- An organization or key that a fixture still uses.
- Any account, because removing an account removes every organization that it owns.

Time limits:

- The cleanup stops after 14 minutes by the wall clock. `liveTest()` runs it in hooks with a 15-minute timeout, not the test runner's 2 minutes.
- The wait for an application's deploy jobs stops after 4 minutes.
- The wait for an application's Swarm service stops after 2 minutes.
- A Swarm service of the application's name that another workload owns fails the cleanup at once.

### Cleanup for server tests

The local and remote `Dokploy.Server` live files use `scratchTest()` from `test/live/scratch.ts`. It performs no sweep.

The local test removes only the `.invalid` server row it recorded. The remote tests remove no server rows because removal would also delete the VM's monitoring services. The script `infra/remote-down.sh` removes every server row at the VM's address.

If a remote test creates an SSH key for a refusal case, the key stays with the server row that names it. The live sweep removes the key after that row is gone.

### Service fixture ledgers

Before each upload, the Service live tests write a ledger to `~/.local/state/alchemy-dokploy/fixtures/<name>.json`, with mode 0600.

- The ledger lists the application, with its project, environment, and Service marker, and the upload's bundle label.
- The ledger also lists a database that the tests create, with its environment and data volume, as soon as Dokploy answers the create. If the database runs on a remote server, the ledger also records that server's Swarm node.
- Each change replaces the file through a renamed sibling.

The test's cleanup and the cleanup around each live file both read the ledgers. They keep and name a file that cannot be read as a ledger, and still clean the other ledgers.

#### Applications and images

The test's cleanup and the sweep remove a listed application only if all three conditions hold:

- The application is still in the recorded test project and environment.
- It still carries the recorded Service marker.
- No Swarm service of its name belongs to another workload.

Otherwise they keep the file, and fail with the name of the file and the application.

After each verified rollout, the ledger records the exact image id the containers ran and its tag, `<appName>:latest`. It records where the containers ran and, on a remote server, the server's Swarm node.

Cleanup removes those tags and images in this order:

1. It removes a recorded tag only while the tag still names a recorded image id.
2. It removes a recorded image id only when no tag names it.

Before each remove, cleanup lists images again. On a remote server, it also checks the node again. An empty image list keeps the file, because Dokploy also answers an empty list on a Docker error.

Cleanup keeps and logs the reason for each of these:

- A tag that now names an image that no rollout recorded.
- An image that a tag outside the ledger still names.
- An upload image whose rollout the test never verified.

Cleanup does not use the bundle label alone to remove an image. Another build or a derived image can carry the same label.

#### Databases and their volumes

Before the stack or a test removes a database, the fixture's fetch checks the recorded node and the database's Swarm service. It records that service when the service mounts the data volume. If the check fails, fetch returns a 403 with the reason and sends no remove.

Cleanup removes a database only while it remains in a test project and carries no marker but its own. No deploy of the database can still be running. Between two reads of the recorded node, cleanup must confirm that the Swarm service is absent or belongs to the database. It checks service ownership by name, owner label, and full id if the ledger has one. If another workload owns the service, cleanup keeps the file and sends no remove.

Cleanup removes the database and its data volume in this order:

1. It removes the listed backups, volume backups, and schedules before removing the database. Cleanup refuses the database removal if it cannot list them or finds an unlisted one. Dokploy would delete it with the database.
2. After removing the database, cleanup waits for the service to go. It removes the data volume only on the recorded node and only if the ledger shows that the database's own service used it. Otherwise cleanup keeps the volume and file for a manual check.
3. Before sending the volume remove, cleanup waits up to a minute for a witnessed container list to show no containers of the service. Docker refuses to remove an in-use volume.
4. Cleanup consumes the recorded permission before sending the volume remove. Neither cleanup nor the client retries the remove. If the response was lost, the name may already belong to another volume.
5. Cleanup reads the volume list again. If the volume still appears, cleanup keeps the file. A later cleanup that still finds the volume leaves it for a manual check because it no longer has permission to remove it.

If two entries authorize removal of the same volume, cleanup keeps every file and removes nothing. This applies whether the entries match or differ and whether they are in one file or two. No cleanup removes the volume `alchemy-test-volume-witness`.

The sweep records and checks databases the same way. If a file already lists a database, the sweep uses that entry's node, service, and recorded permission. Before any write, the sweep refuses a database in any of these cases:

- The ledger records a remote server without a node.
- The ledger records a different name or engine than the database has now.
- Two files record the database differently.

The database test finalizers use the same checked removal. If the database row is already gone, they remove its volume only with the service id that the stack recorded. For remote volume checks, database cleanup uses the same [witness and retry rules](#remote-volume-listings) as Compose cleanup.

#### Remote certificates

When Dokploy answers a certificate create, the remote certificate test records its id, folder under Traefik's `dynamic/certificates/`, and server. It also records the Swarm node if the certificate is on the remote test server.

Cleanup removes a certificate only while its row names the recorded folder and server. On a remote server, cleanup sends the remove between two reads of the recorded node. A confirmed remove between those reads proves Dokploy removed the folder. A fixture can record such a confirmation too.

If the row is gone without a confirmed remove, cleanup must list the Traefik directory between two reads of the recorded node. The listing must show other entries where the certificate folder would be, but not that folder. If cleanup cannot prove the folder is gone, it keeps the ledger and reports why.

### Remote Compose fixture ledgers

The remote Compose tests record each Compose as soon as Dokploy answers its create. The ledger lists the server, its Swarm node, and the named volumes. The Compose file labels each volume with the run under `alchemy.test.run`. The tests also record each domain as soon as Dokploy answers its create.

The test's cleanup runs only after the stack successfully destroys the Compose. If destroy fails, the test keeps the ledger.

#### Volume backups and destinations

The provider creates volume backups disabled. As soon as Dokploy answers a volume backup create, the test records it against the Compose before the backup can be enabled.

Before any other Compose cleanup, cleanup disables and deletes each recorded volume backup in this order:

1. It writes the backup disabled and reads it back as disabled.
2. It deletes the backup and reads again to confirm it is gone. The response alone does not prove the row is gone.

Cleanup leaves a backup alone if it now names another Compose or the ledger does not list it. In either case cleanup keeps the Compose.

The remote volume backup test also deletes the destinations it created through the API. It does this before the rest of cleanup, after it verifies that its volume backups are gone. No other volume backup can remain on a listed Compose. Dokploy deletes a destination's volume backups with the destination and leaves their jobs running. If a destination delete fails or a read still finds the destination, the test keeps the ledger and fails with the destination's name.

#### Compose projects and their volumes

The sweep deletes a Compose on a remote server only if every create ledger that lists it agrees with its current app name, environment, server, and node. If it has no create ledger or a record differs, the sweep stops before any removal and keeps every file.

The sweep's `sweep-<time>-<pid>.json` records removals and never counts as a create ledger. This includes older sweep ledgers without the flag that now identifies them. Cleanup of an older sweep ledger removes a remote Compose only if a create ledger records it the same way. Otherwise cleanup keeps the file for a manual check.

Both the test cleanup and sweep delete a Compose only on the recorded node. Cleanup waits for deployments to finish and runs the same checks as the provider's destroy:

1. The row must hold its own marker or no marker. Its environment, server, and app name must match the record.
2. The row must describe a `docker-compose` project. On a remote server, it must have a `raw` source.
3. The Compose must have no schedule, backup, volume backup, patch, or domain except for domains the ledger lists for it.
4. Between two reads of the recorded node, cleanup checks that every container with the project label has the project's ownership labels. Cleanup also checks that there are no file mounts or bind mounts into the project directory.
5. Just before deletion, cleanup reads the row again. It checks that the row still matches the one it checked earlier. It also rechecks that no other dependent row exists.

Cleanup must show that the project is gone on that node before removing its listed volumes. It removes a listed volume only while the volume carries the run's label. Cleanup keeps the file until a listing on the recorded node no longer shows the volume. Any other result keeps the file and fails with the reason.

#### Remote volume listings

Dokploy returns an empty list if it cannot reach the remote test server. Cleanup reads the list between two reads of the recorded node. It accepts the list only if it shows `alchemy-test-volume-witness` with the label `alchemy-dokploy.test-witness=true`. The script `infra/remote-witness.sh` keeps that volume on the VM.

Cleanup retries the entire listing, including the two node reads, for up to 10 seconds. If no listing qualifies, cleanup fails and keeps the file. It names the witness volume if the list lacks it, or the node if the node checks could not confirm the listing.

### The maintenance test

`test/live/InstanceMaintenancePolicy.test.ts` is the one test that changes shared settings. It changes the instance's build limit, Docker cleanup, and log cleanup schedule for a few minutes. It then restores the values that it read first, and checks them.

Before its first write, the test writes a recovery file, `~/.local/state/alchemy-dokploy/maintenance-journal.json`, with mode 0600.

- The file holds the origin, the organization, the process that wrote it, the settings row id, and the three values from before the test. It holds no key.
- The test deletes the file once it has verified the restore.
- While the file exists, every live file refuses to run.

The next run of the maintenance test restores the values that the file lists, and deletes the file. It does so only when the process that wrote the file has stopped, and every value in the file is one that the setters accept. Otherwise the test refuses, and names the file and the field. In that case, restore the values by hand in the dashboard and delete the file.

### The database schedule test

`test/live/DatabaseSchedule.test.ts` runs a schedule in a Postgres that it publishes on 30081. It then checks that destroy refuses the database while an undeclared schedule is in it.

### The backup test

`test/live/Backup.test.ts` deploys a MinIO with the provider's own `Compose`, and publishes its S3 port on 30080. It reads the bucket through `test/live/s3.ts`. It creates and removes its destination through the API.

## Run the live API probes

`mise exec -- pnpm probes` runs `probes/run.ts` against the test instance. The probe run does the following:

- It checks the assumptions that the provider makes about Dokploy's API.
- It writes one response fixture per call to `probes/fixtures/`, and a summary to `probes/RESULTS.md`.
- It removes everything that it created.

Fixtures keep only allowlisted response values. The probes record every other field by name and type.

## Check operation coverage

`coverage/operations.tsv` lists every Dokploy API operation and how far this provider covers it.

- `mise exec -- pnpm coverage` prints the counts per router and per category.
- `node coverage/report.ts --check` validates the file.

See [`coverage/README.md`](coverage/README.md).

## Upgrade the pinned versions

| Package | Version |
|---|---|
| `alchemy` | 2.0.0-beta.88 |
| `@distilled.cloud/dokploy` | 1.0.0-rc.25 |
| `@distilled.cloud/core` | 1.0.0-rc.25 |
| `effect` | 4.2.1 |
| `@effect/platform-node` | 4.2.1 |

`alchemy` is a beta. Check these packages together with `pnpm peers check` and run the build after each upgrade. With beta.88 the check reports one mismatch: `@alchemy.run/hetzner`, which only the test servers in `infra/` use, pins SDK packages that ask for `effect` 4.1. The Dokploy SDK requires `effect` `~4.2.0`. Keep the provider’s peer range within the SDK’s supported range.

`@distilled.cloud/core` must have the version that `@distilled.cloud/dokploy` pins. Only `src/api/sdkGaps.ts` imports it. That file sends the inputs and the operation that Dokploy v0.32.1 has and the SDK does not list yet. When you upgrade the SDK, check whether it lists them, and remove what it does.

The provider reads cron expressions with the version of `cron-parser` that the supported Dokploy release uses. It is 5.11.0 for v0.32.1. Before you change it, check that it still caps the length of an expression and the number of values in a field. The provider has no cap of its own.

Import each SDK router from its own subpath, for example `import * as DokployApplication from "@distilled.cloud/dokploy/application"`.

The two Hetzner stacks in `infra/*.run.ts` run separately from the provider and use an older version of `@distilled.cloud/core`. `infra/tsconfig.json` keeps those stacks in their own TypeScript project so lint checks for duplicate packages within each runtime.

## Support a new Dokploy release

Each provider version supports one Dokploy release. `.github/workflows/dokploy-release.yml` checks once a day and opens an issue when Dokploy has a newer one. To skip a release, close its issue. To move to a newer release:

1. Read the diff between the two Dokploy tags. Check every procedure and builder that `src/api/` and the source comments name.
2. Change `SUPPORTED_DOKPLOY_VERSION` in `src/internal/Target.ts` and `DOKPLOY_VERSION` in `infra/lib.sh`. Set `cron-parser` to the version that the release uses.
3. Update the code, and make the fakes in `test/` answer as the new release does. Search `test/` for the old version number, which each fake reports.
4. Delete the code, fields, comments, and tests that serve only the old release. Keep what reads data that outlives a panel upgrade, such as recorded state, running services, and files in a bucket.
5. Run the unit suite, then the live suites against a new test instance.
6. Update the docs, the upgrade notes in `docs/README.md` with the links to their heading, and the version table in `README.md`. Search both for the old version number.
7. Bump the provider's minor version in the release.
