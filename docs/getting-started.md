# Getting started

In this tutorial you deploy a small web server to a Dokploy instance from a TypeScript file. You then change the server, and remove it again.

The stack has two resources: a project, and an application that runs the `traefik/whoami` image.

## Before you start

You need the following:

- A self-hosted Dokploy instance running v0.32.0. For another release, see the [version table](../README.md#status). Use one that you can afford to break.
- An API key of the owner or an admin of the instance. To create one, open **Settings**, then **Profile**, then **API keys** in the dashboard. Give the key full access. The provider cannot work with a restricted key.
- A terminal that can reach port 8080 of the Dokploy server.
- Node.js 24 or later, and pnpm.

## 1. Install the package

Create a folder for the stack, and install the package with its peer dependencies. `alchemy` is a beta, and the provider needs exactly 2.0.0-beta.88. The Dokploy SDK it is built on needs `effect` 4.2.

```sh
mkdir hello && cd hello
pnpm init
pnpm add alchemy-dokploy alchemy@2.0.0-beta.88 effect@~4.2.0 @effect/platform-node@~4.2.0
```

Check that the Alchemy CLI runs:

```sh
pnpm exec alchemy --version
```

The command prints a version number.

## 2. Set the credentials

Save the URL of the instance and the API key in an Alchemy profile.

```sh
pnpm exec alchemy profile edit --add Dokploy
```

The CLI asks for two values:

- The URL of the instance. Give its origin, such as `https://dokploy.example.com`. It has no path, so leave out `/api`.
- The API key.

The CLI saves both in the `default` profile, in `~/.alchemy/profiles/default/dokploy.json`. The file holds the API key in plain text and only your user can read it. Every `alchemy` command uses the `default` profile unless you pass `--profile <name>` or set `ALCHEMY_PROFILE`.

Check that the profile has Dokploy:

```sh
pnpm exec alchemy profile list
```

The command prints `default: Dokploy (stored)`.

### Use environment variables instead

In CI, or anywhere without a profile, export the credentials.

```sh
export DOKPLOY_URL="https://dokploy.example.com"
export DOKPLOY_API_KEY="..."
```

When both variables are set, Alchemy uses them and ignores the profile. That includes variables from a `.env` file or a mise config. If a deploy reaches the wrong instance, check for a leftover `DOKPLOY_URL` first.

To fill a profile from a script, name the `stored` method and pass the fields. `env:` reads a value from an environment variable.

```sh
pnpm exec alchemy profile edit --no-input --add Dokploy --method stored \
  --set url=https://dokploy.example.com --set apiKey=env:DOKPLOY_API_KEY
```

## 3. Declare the stack

Create `alchemy.run.ts` in the `hello` folder.

```ts
import * as Alchemy from "alchemy";
import * as Dokploy from "alchemy-dokploy";
import { Effect } from "effect";

export default Alchemy.Stack(
  "Hello",
  { providers: Dokploy.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const project = yield* Dokploy.Project("App", { name: "hello" });
    const web = yield* Dokploy.Application("Web", {
      environmentId: project.defaultEnvironmentId,
      name: "web",
      source: { type: "docker", image: "traefik/whoami:v1.10" },
      ports: [{ published: 8080, target: 80 }],
    });
    return { projectId: project.projectId, applicationId: web.applicationId };
  }),
);
```

`"App"` and `"Web"` are logical ids. Alchemy uses them to match each declaration with its record in state.

## 4. Preview the changes

```sh
pnpm exec alchemy plan
```

The plan lists two resources to create, `App` and `Web`. Nothing in Dokploy has changed yet.

## 5. Deploy

```sh
pnpm exec alchemy deploy
```

Approve the plan when the CLI asks. The deploy creates the project, creates the application, and waits until the application's container runs.

Check the result in two places:

- The dashboard shows a project named `hello`. Its `production` environment holds an application named `web`.
- The application answers on port 8080 of the Dokploy server.

```sh
curl http://dokploy.example.com:8080
```

The answer starts with a `Hostname:` line.

The deploy also created a `.alchemy/` folder. `Alchemy.localState()` keeps the stack's state there. [Secrets in state](explanation/secrets-in-state.md) explains why you must treat that folder as secret.

## 6. Change the application

Add an `env` prop to the application.

```ts
const web = yield* Dokploy.Application("Web", {
  environmentId: project.defaultEnvironmentId,
  name: "web",
  source: { type: "docker", image: "traefik/whoami:v1.10" },
  env: { WHOAMI_NAME: "hello" },
  ports: [{ published: 8080, target: 80 }],
});
```

Deploy again.

```sh
pnpm exec alchemy deploy
```

The plan lists `Web` as an update and leaves `App` unchanged. After the deploy, the answer starts with a new line:

```sh
curl http://dokploy.example.com:8080
```

```text
Name: hello
```

## 7. Deploy with no change

Run the deploy a third time.

```sh
pnpm exec alchemy deploy
```

The plan lists no change, and the application does not restart.

## 8. Remove everything

```sh
pnpm exec alchemy destroy
```

Approve the plan. The destroy deletes the application, and then the project.

The dashboard no longer shows the project `hello`, and port 8080 no longer answers.

## Next steps

- To manage a project or application that already exists, see [Adopt existing resources](guides/adopt-existing-resources.md).
- To run a private image or build a Git repository, see [Deploy private images and Git sources](guides/deploy-private-images-and-git-sources.md).
- To add a database, see [`Dokploy.Postgres`](reference/resources/postgres.md).
- To see every resource, open the [resource index](reference/resources/README.md).
