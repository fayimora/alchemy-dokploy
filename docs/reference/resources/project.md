# `Dokploy.Project`

A project, with the default `production` environment that Dokploy creates with it.

```ts
const project = yield* Dokploy.Project("App", {
  name: "app", // defaults to a generated name
  description: "The app",
  env: { DATABASE_URL: yield* Config.Redacted("DATABASE_URL") },
  defaultEnvironment: { description: "Production", env: { LOG_LEVEL: "info" } },
});
```

## Env

`env` and `defaultEnvironment.env` follow the same rules.

- When you set an env, the resource owns the whole env string. The provider removes the keys that you leave out.
- When you omit an env, the provider leaves the live env unchanged.
- An empty map clears the env.
- Keys must be variable names that match `[A-Za-z_][A-Za-z0-9_]*`.
- The provider writes values so that Dokploy's parser reads them back unchanged. That includes `${{project.NAME}}` references.
- Before the write, the provider parses the whole string again with Dokploy's parser.
- If a value does not read back unchanged, alone or next to the other keys, the provider refuses it with `UnrepresentableEnvValue`. The error names the key and never the value.

## Attributes

The attributes are `projectId`, `name`, `description`, `defaultEnvironmentId`, `defaultEnvironmentDescription`, `envRevision`, `defaultEnvironmentEnvRevision`, `markerTagId`, `markerName`, `target`, `adopted`, and `claimed`.

- Env values never appear in the attributes.
- `envRevision` is the SHA-256 of the env string. It is present only when the env is managed, so a workload can tell that the env changed.
- Someone can guess a low-entropy secret from its digest, so treat state as secret.
- The engine keeps the props in state as it stores them, env values included.

## Ownership

Dokploy project names are not unique. The provider therefore records ownership in a tag that it attaches to the project. That tag is the ownership marker.

- The marker name is `alchemy-owner/v1/<created|adopted>/<stack>/<stage>/<logical id>/<project id>`. Each part is percent-encoded.
- A marker counts only on the project whose id it names. A copy made with `project.duplicate` does not read as owned. Neither does another project that carries the same tag.
- Without state, the provider finds a project again only by the name generated for the resource, which ends in the resource's instance id. That case follows a crash between the create and the state write.
- A marker alone is not proof of ownership, because it reads the same on whichever instance the credentials reach.
- A name that you chose is never proof of ownership.

After lost state, set `projectId` to the project's id. If the project's marker names this stack, stage, and logical id, the provider takes the project back as the resource's own. You do not need `adopt(true)`.

## Adoption

To adopt an existing project, declare it by id: `Dokploy.Project("Legacy", { projectId: "..." }).pipe(adopt(true))`.

Adoption fails with one of these errors:

- `ProjectOwnedElsewhere`. The project already carries a marker for another stack, stage, or logical id, so a project never has two owners.
- `ProjectAdoptionWouldDropEnvKeys`. A managed env lacks keys that the live env has. The error names the keys and not the values, and the provider writes nothing.

`ProjectOwnedElsewhere` also protects projects that the stack already manages:

- A deploy that finds another owner's marker on a project it manages fails with this error. It does not add a second marker.
- The same check covers the marker tag that state recorded. If the tag's name now gives the project to another logical id, the deploy fails and does not take the project back.

Adoption proceeds in these stages:

- The first deploy only attaches the marker, even when it is retried. Later deploys apply the props.
- Until its first deploy succeeds, an adopted project is a candidate, with `claimed: false`. Attributes without `claimed: true` always count as a candidate.
- Destroy leaves a candidate unchanged. A refused adoption therefore leaves nothing for destroy to change, whether the plan or the deploy refused it.
- The provider claims a candidate only while the declaration still sets `projectId` to it. If the declaration drops `projectId`, the deploy fails with `ProjectAdoptionWithdrawn` and changes nothing. The provider cannot see the adoption policy at that point, so it checks the id alone.
- To leave the candidate behind, remove the resource and deploy. To finish the adoption, set `projectId` again with `adopt(true)`.
- Destroy never deletes an adopted project. It removes only the project's marker and drops the state.

## Destroy

Destroy deletes a project only when all of these conditions hold:

- The project has only its default environment.
- The default environment holds no services.
- The API key has the `owner` or `admin` role.

Otherwise destroy fails with `ProjectNotEmpty` or `ProjectDeleteNotPermitted`.

Right before the delete, the provider reads the markers again. The project must carry exactly one marker, and that marker must be one of these:

- The tag that state recorded, still named for this stack, stage, logical id, project, and recorded origin.
- Under nuke, the tag that `list` found, still with the name that `list` found.

Otherwise destroy fails with `ProjectOwnershipChanged` and the project stays.

There is one exception. Destroy also deletes a project that has no marker and carries this resource's generated name, which is what an interrupted create leaves.

## Replacement

- When a project is removed outside the stack, the next deploy replaces it with a new project. Alchemy replans every resource that uses the old project id.
- The provider never replaces a project that was adopted or is declared by `projectId`. The plan fails with `ProjectReplacementRefused`. Make the change by hand in the dashboard.
- A replacement never takes over an existing project.
- A new declaration whose `projectId` names no project fails with `ProjectNotFound` before the provider applies anything in the stack.
- When the id is known only during the deploy, the deploy fails at that point instead. Destroy then drops what that attempt left in state.

## Lookup

`Dokploy.Project.lookup({ projectId })` reads a project without managing it.

## Nuke

For `alchemy unsafe nuke`, `list` returns every project that an Alchemy stack created on the target.

- `list` covers every stack and stage, because nuke scans with a placeholder stage.
- `list` runs only when `DOKPLOY_NUKE_ORIGIN` is set to the origin of `DOKPLOY_URL`.
- `list` never returns adopted projects.
