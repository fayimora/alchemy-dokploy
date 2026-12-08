# `Dokploy.Environment`

An additional environment in a project.

The default `production` environment belongs to [`Dokploy.Project`](project.md) and its `defaultEnvironment` prop. This resource refuses the name `production`, and any default environment, with `DefaultEnvironmentRefused`.

```ts
const staging = yield* Dokploy.Environment("Staging", {
  projectId: project.projectId,
  name: "staging", // defaults to a generated name
  description: "Staging",
  env: { LOG_LEVEL: "debug", DATABASE_URL: "${{project.DATABASE_URL}}" },
});
```

## Props

- Changing `name`, `description`, or `env` updates the environment in place.
- Changing `projectId` replaces the environment, unless the environment was adopted or is declared by `environmentId`.
- The provider never replaces an adopted environment or one declared by `environmentId`. The plan fails with `EnvironmentReplacementRefused` and nothing changes. Move the environment by hand in the dashboard instead.
- `env` follows the [env rules of `Dokploy.Project`](project.md#env). When you set `env`, the resource owns the whole string. When you omit it, the provider leaves the live env unchanged.

## Attributes

The attributes are `environmentId`, `projectId`, `name`, `description`, `envRevision`, `target`, `adopted`, and `claimed`. `envRevision` is present only when `env` is managed.

## Ownership

- An environment has no place for an ownership marker, so ownership is the id in state.
- After a crash between the create and the state write, the provider finds the environment again by its generated name.
- Dokploy allows several environments with one name in a project, so the provider never claims a name that you chose. It creates a new environment next to the existing one. To manage the existing environment, adopt it by id.

## Adoption

To adopt an existing environment, declare it by id: `Dokploy.Environment("Preview", { projectId, environmentId: "..." }).pipe(adopt(true))`.

The environment must belong to the target's organization. Adoption fails with one of these errors:

- `EnvironmentNotInProject`. The environment does not belong to `projectId`.
- `EnvironmentManagedElsewhere`. Another resource in the same stack and stage records the environment, even a resource that the same deploy would delete. The error names the other logical id.
- `EnvironmentAdoptionWouldDropEnvKeys`. `env` lacks keys that the live env has. The error names the keys and not the values, and the provider writes nothing.
- `EnvironmentNotFound`. `environmentId` names no environment. As on `Dokploy.Project`, the failure comes before the provider applies anything in the stack.

Adoption proceeds in these stages:

- The first deploy changes nothing, even when it is retried. Later deploys apply the props.
- The provider claims a candidate only while the declaration still sets `environmentId` to it. Otherwise the deploy fails with `EnvironmentAdoptionWithdrawn` and changes nothing.
- Destroy never deletes an adopted environment. Destroy also leaves a candidate unchanged when its first deploy never succeeded.

## Destroy

- Destroy reads the environment again and refuses with `EnvironmentNotEmpty` while the environment holds any service.
- An environment or project that is already gone counts as deleted.

## Replacement

- When an environment is removed outside the stack, the next deploy replaces it with a new environment.
- The provider never replaces an environment that was adopted or is declared by `environmentId`. The plan fails with `EnvironmentReplacementRefused`.
- A replacement never takes over an existing environment.

## Lookup

`Dokploy.Environment.lookup({ environmentId })` reads an environment without managing it.

## Nuke

Nuke never lists environments, because nothing marks who owns one. Nuke deletes environments before projects.
