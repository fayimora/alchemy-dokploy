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
- `password` must be at most 72 bytes in UTF-8, so at most 72 ASCII characters, 36 two-byte ones such as `é`, or 18 four-byte ones such as emoji. Dokploy hashes it with bcrypt, which ignores every byte after the 72nd, so a rotation that changed only those would leave the old password working.
- A `password` given as a plain string makes the declaration die with `InvalidBasicAuthProps`, before the plan can print it or state can record it. This holds while other props, such as `applicationId`, still wait on another resource. The plan's diff of a new entry checks it again.
- Other bad props fail with `InvalidBasicAuthProps` before any request. The error never holds the password.
- Changing `password` rotates the credentials in place. Changing `username` renames the user in place. The old credentials stop working when the change is saved.
- Changing `applicationId` replaces the entry. The deploy makes the new entry on the other application first, then deletes the old one.

## State and the password

- The password is a prop, not an attribute. Alchemy keeps the props in state, password included, as it stores any `Redacted` value: marked, in plain text. Treat state as secret.
- The attributes hold `securityId`, `applicationId`, `username`, and the Dokploy target, never the password.
- A create in flight also records its create intent: the Dokploy target, the application, the ids of its entries before the create, the attempt's marker username, and, once seen, the id of the entry the attempt made. It never records a password.
- The attempt's first entry has a random password made for it. It is sent once, never stored, logged or put in an error, and replaced by the declared password before the create returns.
- A guard user (see [Traefik checks](#traefik-checks)) has a random password made for it in the same way. State records neither the guard nor its password: its name is derived from the target, the logical id, and the resource's generation, so each run finds it again.
- Dokploy stores the password as sent and returns it in plain text from `security.one` and `application.one`. The provider reads it straight into `Redacted`, and no answer it keeps, logs, or puts in an error holds it. Only Traefik's middleware file holds a bcrypt hash.
- Since state holds no password, each plan compares the declared password with the one Dokploy returns.

## Ownership

An entry has no place for an ownership marker, so ownership is the id in state.

- Every read, change, and delete first reads the entry by its id. If Dokploy answers an entry of another application, or another id, the hook fails with `MiddlewareRowMismatch` and changes nothing. A read never takes over what Dokploy answered.
- `security.create` answers `true` with no id, so a create runs in steps:
  1. The provider lists the application's entries through `application.one` and records an intent with their ids and a new marker, `alchemy-attempt-` and 32 random hex digits.
  2. It creates an entry whose username is the marker, with a random password no one knows.
  3. It lists the entries again, records the id of the one new entry with the marker, and only then renames it to the declared username and password.
- The provider never claims an entry by the declared username, and does not rely on Dokploy keeping usernames unique. An entry someone adds with that username, even after a refused or lost create, is never claimed, changed, or deleted: the create fails with `BasicAuthUsernameTaken`.
- If the create's answer is lost, the provider looks for the marked entry at once. If it is not there yet, the deploy fails with `MiddlewareCreateUnconfirmed` and state keeps the attempt. The next deploy, or a destroy, looks for it again. A deploy that must create again sends the same marker, so a late entry and a new one cannot both be claimed: two entries with one marker fail with `MiddlewareCreateAmbiguous`.
- Every attempt records the Dokploy instance and organization it was sent to. A later deploy or destroy binds to that target before it reads anything for the attempt, so an attempt's id or marker is never looked for on another target: the hook fails with `TargetMismatch`. An attempt that state records without its target, application, or marker fails with `MiddlewareAttemptUnreadable`, and nothing is read or sent.
- The provider sends a create only after state records the attempt, and changes the new entry only after state records its id. If state cannot record either, as in drift repair, the hook fails with `MiddlewareRepairNeedsDeploy` and sends nothing more. Run a deploy.
- If that open attempt was on another application than the declared one, the deploy fails with `MiddlewareAttemptOpen` and sends nothing. Set `applicationId` back and deploy, or destroy the resource, which looks for the entry once more. An attempt Dokploy refused does not block.
- If the declared username is taken between the marked create and the rename, the deploy fails with `BasicAuthUsernameTaken`. State keeps the id of the marked entry, and the next deploy renames it, or a destroy deletes it.
- Before a create or a rename, the provider fails with `BasicAuthUsernameTaken` when another entry of the application has the username. The error has `managedBy` when another resource in the stack records that entry. Without it, the entry is not claimed: it may be someone else's.
- Dokploy removes a user from the middleware by name. Before an update or delete, the provider fails with `BasicAuthUsernameShared` when another entry of the application has the same username, since the write would remove that entry's user too.
- `security.update` answers with an empty body, so the provider reads the entry after it. If the read does not show the declared credentials, the deploy fails with `BasicAuthUpdateUnconfirmed`, and the next deploy sends the change again.
- If the plan finds the marked entry of an earlier attempt, the deploy records its id in state before it renames the entry. A rename whose answer is lost is then found again by the id.
- When an earlier create's answer was lost and its entry has not appeared, the engine rewrites the state row before the deploy's create runs, which drops the recorded attempt. The provider keeps the attempt it read during the plan in memory and writes it back before anything else, so the retry still sends the same marker and still refuses another application.
- Writes on one application, including its domains, take turns in one process, and BasicAuth and Redirect writes on one Dokploy instance take turns in one process. Dokploy rewrites the application's route file and one shared middlewares file for each of them.

## Traefik checks

Dokploy v0.31.4 changes a user by removing its line from `auth-<appName>` first. When no line is left, it also removes the middleware from every router of the application. Only then does it save the row and add the new line. A failure in between rolls the row back and keeps the removal, which would leave the application open while the row still looks right. So the provider checks Traefik's files, not only the row.

- The application must run on the Dokploy host. On a remote server, every create, change, and delete fails with `MiddlewareRemoteUnsupported` before anything is sent. No API read shows a remote server's middlewares file.
- The API key must have the admin role. The provider reads the host's middlewares file through `settings.readMiddlewareTraefikConfig`, an admin-only procedure, and the application's route file through `application.readTraefikConfig`. If Dokploy refuses either read, or answers something that is not a file as Dokploy Cloud does, the hook fails with `BasicAuthUnverifiable`. Before a write, `written` is `false` and nothing was sent.
- Only user names and middleware names are read from those files, inside the request's span. No hash is kept or logged.
- Before a change that would remove the application's last user line, the provider adds a guard user, `alchemy-guard-` and 32 hex digits, with a random password. It sends the change only once Traefik's files show the guard user and `auth-<appName>` on every router. Otherwise the deploy fails with `BasicAuthProtectionUnconfirmed` and `step: "guard"`, and the entry is not changed.
- After each change, the declared user must be in the middleware and the middleware on every router. Otherwise the deploy fails with `BasicAuthProtectionUnconfirmed` and `step: "update"`.
- The guard goes only after that check. If anything fails before then, the guard stays, so the application keeps asking for credentials. The next plan sees the guard and plans an update, even when the declared credentials match the row. The update writes the user back if Traefik lost it, and removes the guard.
- When a guard is removed, its line must be gone from the middleware. Otherwise the deploy fails with `BasicAuthRevocationUnconfirmed`.
- A deploy also writes the user back when the row matches but Traefik's middleware does not show it.

### Limits

- Until it is renamed, the marked entry is a real user in the application's middleware. If it is the application's first user, Traefik asks every request for credentials no one knows until the rename, or until the entry is deleted.
- The checks see user names, not hashes, so they cannot prove that Traefik holds the hash of the declared password. Dokploy writes the hash of the password it saves.
- The plan compares the row, not Traefik's files. A user that Traefik lost while the row still matches, with no guard left, is written back only when another change runs.
- The attempt kept in memory survives only within one process, from the plan to the create. If the process stops between the engine's rewrite and the provider's write-back, the attempt is lost, and a late entry with its marker is left. Delete it in the dashboard.
- A guard line left without its entry, which Dokploy can leave after a failed delete, fails every deploy and destroy with `BasicAuthRevocationUnconfirmed` until it is removed. No one knows its password.
- A lost create whose entry lands only after the resource was destroyed, or after a refused attempt was given up, is left with its marker username. Delete it in the dashboard.
- Deploys in other processes are not locked out. The duplicate checks are made just before each write, not as one step with it.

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
- On a remote server, Dokploy writes the middleware over SSH and does not report a failed write, so the provider refuses entries there (see [Traefik checks](#traefik-checks)).

## Renames and type changes

- `renamedFrom` fails with `BasicAuthRenameUnsupported`.
- A logical id whose state records another resource type fails with `BasicAuthTypeChanged`.

Neither failure changes anything.

## Destroy

Destroy deletes the entry, and any guard user of its generation, and removes their users from the middleware. When the last user goes, Dokploy removes the middleware from the application's routers.

- Dokploy deletes the row before it rewrites the middlewares file, and can fail in between. So a missing row is not proof: destroy, and every retry, reads the middlewares file and fails with `BasicAuthRevocationUnconfirmed` while it still holds a line with the entry's username and no entry has that name. To clear it, add a user with that name to the application in the dashboard and delete it again, which removes every line with the name.
- An entry whose application was deleted first counts as deleted: the application's route file went with it.
- On a remote server, destroy fails with `MiddlewareRemoteUnsupported`, even when the entry is gone, since nothing can be checked there.

## Nuke

Nuke never lists BasicAuth entries, because nothing marks who owns one.
