# Live API probes

Dokploy v0.31.4 (from `settings.getDokployVersion`), `settings.isCloud` false. Run on 2026-11-29.

Written by `probes/run.ts` (`mise exec -- pnpm probes`). Each fixture under `probes/fixtures/` holds the request, the status, an allowlisted sample of the response and the type of every response field. Canary values are replaced with `canary-<redacted>`.

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | A handler that returns nothing produces HTTP 200 with an empty body. | confirmed | `application.cleanQueues`, whose handler returns nothing, answered 200 with 0 bytes and content type `application/json` (`application.cleanQueues.json`). None of the 9 successful update and remove calls made before it had an empty body: they return the row, `true` or `{success: true}`. |
| 2 | A missing id on `project.one` gives 404 with `{code: "NOT_FOUND", message: "Project not found"}`, and `environment.update` wraps a missing id as 400. An invalid key gives 401. | confirmed | `project.one`: 404, code `NOT_FOUND`, message `Project not found` (`project.one.not-found.json`). `environment.one`: 404, code `NOT_FOUND`, message `Environment not found` (`environment.one.not-found.json`). `application.one`: 404, code `NOT_FOUND`, message `Service not found` (`application.one.not-found.json`). `environment.update`: 400, code `BAD_REQUEST`, message `Error updating the environment: Environment not found` (`environment.update.not-found.json`). `project.remove`: 404, code `NOT_FOUND`, message `Project not found` (`project.remove.not-found.json`). Invalid key on `project.all`: 401, message `Unauthorized` (`project.all.invalid-key.json`). |
| 3 | `project.create` returns `{project, environment}` and creates a default environment named `production`; `environment.create` refuses the name `production`. | confirmed | `project.create` answered with top-level keys `environment` and `project`; the environment is named `production` with `isDefault` true, and `project.one` lists 1 environment(s) (`project.create.json`, `project.one.json`). `environment.create` with `production`: 400, code `BAD_REQUEST`, message `You cannot create a environment with the name 'production'` (`environment.create.production.json`). |
| 7 | `application.update` accepts arbitrary non-Traefik `labelsSwarm` keys with a normal API key, and they survive a read. | confirmed | `application.update` with two made-up label keys answered 200 with body `true` (`application.update.json`); `application.one` then returned exactly those labels (`application.one.json`). The key is an owner key, so the Traefik label restriction for limited roles was not exercised. |
| 14 | The API exposes a value that identifies this instance, as opposed to an organization or a release. | confirmed | `settings.getWebServerSettings` returns `id`, the generated id of the instance's one settings row; the other candidates are listed below. Rests on `settings.getWebServerSettings.json`, `user.get.json` and `organization.one.json`. |
| 15 | An `application.update` that sends `labelsSwarm` replaces the whole column, and one that omits it leaves it alone. | confirmed | Sending one new label after two others left only the new label (`application.one.after-replace.json`). An update with only `description` left the labels unchanged (`application.one.after-omit.json`). |
| 17 | `project.duplicate` copies the project's tags and the application's `labelsSwarm`. | partly | The copy has 0 tag(s) where the source had one, so tags are not copied (`project.one.duplicate.json`). The copied application's `labelsSwarm` matches the source's (`application.one.duplicate.json`). `project.duplicate` answered with an environment row, not a project (`project.duplicate.json`). |
| 19 | With debug logging on, the published SDK writes a project's `env` into its log in plain text. | confirmed | With `TelemetryDebug.layer` from `@distilled.cloud/core@1.0.0-rc.20` and `MinimumLogLevel` `Debug`, `project.getProject` logged 4 entries (`call Dokploy.GetProject`, `-> GET 127.0.0.1:13000`, `<- 200`, `ok Dokploy.GetProject`); the canary appears in `ok Dokploy.GetProject`. Without the layer the same call logged 0 entries and the canary does not appear. The API key appears in neither log. The log was kept in memory only. |

## Probe 14: fields that could identify the instance

Values are not recorded. Every field below was present in this run.

| Fixture | Field | What it is |
|---|---|---|
| `settings.getWebServerSettings.json` | `$.id` | Generated id (nanoid) of the instance's single web server settings row. Created once per instance, so it is the strongest instance-level id the API exposes. |
| `settings.getWebServerSettings.json` | `$.serverIp` | The server's IP address as Dokploy recorded it. Identifies the host, but changes if the instance moves. |
| `settings.getWebServerSettings.json` | `$.host` | The panel's domain, when one is assigned. Set by the user. |
| `settings.getWebServerSettings.json` | `$.createdAt` | Timestamp of the settings row, roughly the install time. |
| `settings.getIp.json` | `$` | The same server IP as `serverIp`, as a bare string. |
| `organization.one.json` | `$.id` | Generated id of the organization the key belongs to. Unique per organization, not per instance. |
| `organization.one.json` | `$.createdAt` | Timestamp of the organization, close to the first signup. |
| `organization.one.json` | `$.ownerId` | Generated id of the owner user. |
| `organization.one.json` | `$.name` | The organization's name. The bootstrap writes a random marker into it and test/guard.ts checks it, but any member with rights can rename it. |
| `user.get.json` | `$.id` | Generated id of the membership row for this key's user. |
| `user.get.json` | `$.userId` | Generated id of the user the key belongs to. |
| `settings.getDokployVersion.json` | `$` | The version string. Shared by every instance on that release. |
| `settings.getReleaseTag.json` | `$` | The image tag. Shared by every instance on that release. |

## Other observations

| Topic | Evidence |
|---|---|
| Project `env` on read | `project.one` returns the `env` sent through `project.update` in plain text, byte for byte, and `project.update` echoes it too (`project.one.after-update.json`, `project.update.json`; the canary is replaced with `canary-<redacted>`). |
| Environment `env` on read | `environment.one` returns the `env` sent through `environment.update` in plain text, byte for byte (`environment.one.after-update.json`). |
| Default environment guards | Renaming the default environment, even to its own name: 400, code `BAD_REQUEST`, message `Error updating the environment: You cannot rename the default environment` (`environment.update.rename-default.json`). Removing it: 400, code `BAD_REQUEST`, message `You cannot delete the default environment` (`environment.remove.default.json`). |
| Creating a tag with a name already in use | 400, code `BAD_REQUEST`, message `Error creating tag: Failed query: insert into "tag" ("tagId", "name", "color", "createdAt", "organizationId") values ($1, $2, $3, $4, $5) returning "tagId", "name", "color", "createdAt", "organizationId"`, then a `params:` line with the row's values (`tag.create.duplicate.json`). |
| Assigning the same tag twice | A second `tag.assignToProject` with the same pair: 400, code `BAD_REQUEST`, message `Error assigning tag to project: Failed query: insert into "project_tag" ("id", "projectId", "tagId") values ($1, $2, $3) returning "id", "projectId", "tagId"`, then a `params:` line with the row's values (`tag.assignToProject.duplicate.json`). |
| `project.duplicate` and the project `env` | The copy's `env` is "", not the source project's `env`: with `duplicateInSameProject: false` the handler never loads the source environment, so it creates the project without it (`project.one.duplicate.json`). |
| Ids left on the owner's membership | Creating projects, environments and applications adds their ids to the owner's access lists, and removing the rows does not take the ids out again. Over this run the lists in `user.get` grew by: `accessedProjects` 2, `accessedEnvironments` 2, `accessedServices` 1 (`user.get.json`, `user.get.after-cleanup.json`). So `user.get` grows a little with every run, even though no project or tag is left. |

## Differences from the research notes

| Topic | Evidence |
|---|---|
| Duplicate `tag.create` | The catalog says a tag name clash gives 409. The live answer is 400, code `BAD_REQUEST`, message `Error creating tag: Failed query: insert into "tag" ("tagId", "name", "color", "createdAt", "organizationId") values ($1, $2, $3, $4, $5) returning "tagId", "name", "color", "createdAt", "organizationId"`, then a `params:` line with the row's values (`tag.create.duplicate.json`). |
| Duplicate `tag.assignToProject` | The catalog says a duplicate pair gives 409. The live answer is 400, code `BAD_REQUEST`, message `Error assigning tag to project: Failed query: insert into "project_tag" ("id", "projectId", "tagId") values ($1, $2, $3) returning "id", "projectId", "tagId"`, then a `params:` line with the row's values (`tag.assignToProject.duplicate.json`). |
| `project.duplicate` | The operation table sums it up as "Clone project tree". The copy keeps the selected application and its labels, but not the project's tags and not the project's `env` (`project.one.duplicate.json`). |

## Clean-up

After the run, `project.all` returned 0 project(s) and `tag.all` returned 0 tag(s) (`project.all.after-cleanup.json`, `tag.all.after-cleanup.json`). The final sweep for `probe-` leftovers removed 0 project(s) and 0 tag(s).
