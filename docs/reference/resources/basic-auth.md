# `Dokploy.BasicAuth`

Asks for a username and password before Traefik forwards a request to an application. Dokploy adds each user of an application to one Traefik `basicAuth` middleware, `auth-<appName>`, and applies it as soon as the entry is saved, with no deploy.

```ts
yield* Dokploy.BasicAuth("Stage", {
  applicationId: app.applicationId,
  username: "preview",
  password: yield* Config.Redacted("STAGE_PASSWORD"),
});
```

## Props

- `username` must not be empty or contain `:`. Traefik stores each user as `name:hash`, and Dokploy finds a user to remove by the text before the first `:`.
- `password` must be a non-empty `Redacted` string, as `Config.Redacted`, `Redacted.make`, or the `text` of an `Alchemy.Random` gives it.
- Bad props fail with `InvalidBasicAuthProps` before any request. The error never holds the password.
- Changing `password` rotates the credentials in place. Changing `username` renames the user in place. The old credentials stop working when the change is saved.
- Changing `applicationId` replaces the entry. The deploy makes the new entry on the other application first, then deletes the old one.

## State and the password

- The attributes hold `securityId`, `applicationId`, `username`, and the Dokploy target, never the password.
- A create in flight also records the ids of the application's entries before the create, and the username. It never records the password.
- Alchemy keeps the props in state, password included, as it stores any `Redacted` value: marked, in plain text. Treat state as secret.
- Dokploy stores the password as sent and returns it in plain text from `security.one` and `application.one`. The provider reads it straight into `Redacted`, and no answer it keeps, logs, or puts in an error holds it. Only Traefik's middleware file holds a bcrypt hash.
- Since state holds no password, each plan compares the declared password with the one Dokploy returns.

## Ownership

An entry has no place for an ownership marker, so ownership is the id in state.

- `security.create` answers `true` with no id. The provider lists the application's entries through `application.one` before the create and records their ids with the attempt. After the create, it claims the one new entry with the declared username.
- If the create's answer is lost, the provider looks for that entry at once. If it is not there yet, the deploy fails with `MiddlewareCreateUnconfirmed` and state keeps the attempt. The next deploy, or a destroy, looks for it again before it sends another create.
- Before a create or a rename, the provider fails with `BasicAuthUsernameTaken` when another entry of the application has the username. The error has `managedBy` when another resource in the stack records that entry. Without it, the entry is not claimed: it may be someone else's.
- Dokploy removes a user from the middleware by name. Before an update or delete, the provider fails with `BasicAuthUsernameShared` when another entry of the application has the same username, since the write would remove that entry's user too.
- `security.update` answers with an empty body, so the provider reads the entry after it. If the read does not show the declared credentials, the deploy fails with `BasicAuthUpdateUnconfirmed`, and the next deploy sends the change again.
- Redirect and BasicAuth writes on one Dokploy instance take turns in one process. Dokploy rewrites one shared middlewares file for each of them.

## Drift

- A username or password changed in the dashboard is set back on the next deploy.
- An entry deleted outside the stack is replaced on the next deploy. If it goes between the plan and the write, the deploy fails with `BasicAuthGone`; deploy again.
- If `security.one` says the entry is gone while the application still lists it, the plan fails with `MiddlewareAbsenceNotConfirmed`.
- An `applicationId` that resolves only during the deploy to another application fails with `BasicAuthApplicationChanged`. Deploy again: the plan then replaces the entry.

## HTTPS and routing

The application extras probe checked BasicAuth on Dokploy v0.31.4 with HTTPS off only (`probes/RESULTS.md`, claim 16). The rest of this section follows the Dokploy source.

- Over plain HTTP the browser sends the credentials unencrypted. Put BasicAuth only on applications whose domains use `https: true`.
- Dokploy adds the middleware to every router in the application's Traefik file when the entry is written. A domain added later gets it on its routers.
- On a domain with `https: true`, the HTTP router also gets the middleware when the entry is written, next to its redirect to HTTPS, so a plain HTTP request can be asked for credentials before it is redirected. A domain written afterwards keeps only the redirect to HTTPS on its HTTP router.
- On a remote server, Dokploy writes the middleware over SSH and does not report a failed write. The provider does not check the Traefik files there.

## Renames and type changes

- `renamedFrom` fails with `BasicAuthRenameUnsupported`.
- A logical id whose state records another resource type fails with `BasicAuthTypeChanged`.

Neither failure changes anything.

## Destroy

Destroy deletes the entry and removes its user from the middleware. When the last user goes, Dokploy removes the middleware from the application's routers. An entry already gone, as when its application was deleted first, counts as deleted.

## Nuke

Nuke never lists BasicAuth entries, because nothing marks who owns one.
