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
- `username` must not start with `alchemy-guard-`, `alchemy-attempt-`, or `alchemy-ack-`. The provider names its guard users, create markers, and acknowledgement names so.
- `password` must be a non-empty `Redacted` string, as `Config.Redacted`, `Redacted.make`, or the `text` of an `Alchemy.Random` gives it.
- `password` must be at most 72 bytes in UTF-8, so at most 72 ASCII characters, 36 two-byte ones such as `é`, or 18 four-byte ones such as emoji. Dokploy hashes it with bcrypt, which ignores every byte after the 72nd, so a rotation that changed only those would leave the old password working.
- A `password` given as a plain string makes the declaration die with `InvalidBasicAuthProps`, before the plan can print it or state can record it. This holds while other props, such as `applicationId`, still wait on another resource. The plan's diff of a new entry checks it again.
- Other bad props fail with `InvalidBasicAuthProps` before any request. The error never holds the password.
- Changing `password` rotates the credentials in place. Changing `username` renames the user in place. The old credentials stop working when the change is saved. A change whose answer is lost may still be saved later, so it blocks every later write until it is ruled out: see [An open rename](#an-open-rename) and [An open change](#an-open-change).
- Changing `applicationId` replaces the entry. The deploy makes the new entry on the other application first, then deletes the old one.

## State and the password

- The password is a prop, not an attribute. Alchemy keeps the props in state, password included, as it stores any `Redacted` value: marked, in plain text. Treat state as secret.
- The attributes hold `securityId`, `applicationId`, `username`, and the Dokploy target, never the password.
- A create in flight also records its create intent: the Dokploy target, the application, the ids of its entries before the create, the attempt's marker username, and, once seen, the id of the entry the attempt made. It never records a password.
- The attempt's first entry has a random password made for it. It is sent once, never stored, logged or put in an error, and replaced by the declared password before the create returns.
- A guard user (see [Traefik checks](#traefik-checks)) has a random password made for it in the same way, never stored. While a guard exists, the attributes hold it as `guard`: its name, the ids of the application's entries before it was sent, its id once seen, and `refused: true` when Dokploy refused its create.
- Before a rename, the attributes record the new username as `renaming`, and `renameSettled: true` once Dokploy answers or refuses the rename. A deploy that confirms the rename drops both. No password or hash is recorded.
- Before a change that keeps the username, as a password rotation or the write-back of a user Traefik lost, the attributes record a recovery name as `renaming`: `alchemy-attempt-update-` and 32 random hex digits. It is never sent. `renameSettled: true` follows as soon as Dokploy answers or refuses the change, with no extra request, and a deploy that confirms the change drops both. If state cannot record the recovery name, as in drift repair, the hook fails with `MiddlewareRepairNeedsDeploy` and `step: "update"`, and nothing is sent.
- With `renaming`, the attributes also record `acknowledgement`: `alchemy-ack-` and 32 random hex digits, made for that change and never sent. It names the user that ends the change once its entry is gone: see [An open change of a deleted entry](#an-open-change-of-a-deleted-entry).
- When Dokploy refuses a change that keeps the username with anything but its own 401 or 403 denial, it may have written the new line before it rolled the row back. The attributes then record `rewrite: true`. The next deploy writes the declared credentials again, behind a guard when needed, even when the row and Traefik's user names match them. `rewrite` stays through guard checkpoints, a refresh, and a repair that fails, including one Dokploy denies, and goes once a write is confirmed.
- While `renaming` is recorded, a refresh keeps the username the change started from, so the next run checks Traefik for its line.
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
- If the create's answer is lost, the provider looks for the marked entry at once. If it is not there yet, the deploy fails with `MiddlewareCreateUnconfirmed` and state keeps the attempt. The next plan, deploy, or destroy looks for it again and claims it once it shows. Two entries with one marker fail with `MiddlewareCreateAmbiguous`.
- While Dokploy has not refused the attempt and its entry has not shown, the plan, the deploy, and a destroy fail with `MiddlewareAttemptOpen`, on any application, and send nothing. The engine never admits the create again, so state keeps the attempt across runs and processes, and no second create can land beside a late one. See [An open create](#an-open-create).
- Every attempt records the Dokploy instance and organization it was sent to. A later deploy or destroy binds to that target before it reads anything for the attempt, so an attempt's id or marker is never looked for on another target: the hook fails with `TargetMismatch`. An attempt that state records without its target, application, or marker fails with `MiddlewareAttemptUnreadable`, and nothing is read or sent.
- The provider sends a create only after state records the attempt, and changes the new entry only after state records its id. If state cannot record either, as in drift repair, the hook fails with `MiddlewareRepairNeedsDeploy` and sends nothing more. Run a deploy.
- An attempt Dokploy refused does not block: its transaction was rolled back, and the next deploy sends a create with a new marker. An entry with the refused attempt's marker is never claimed.
- A 401 or 403 counts as Dokploy's refusal of `security.create` or `security.update` only when its body is Dokploy's JSON error for that procedure. A proxy or gateway page with either status leaves the create, guard, rename, or change open, as a lost answer does, since the forwarded request may still run.
- If the declared username is taken between the marked create and the rename, the deploy fails with `BasicAuthUsernameTaken`. State keeps the id of the marked entry, and the next deploy renames it, or a destroy deletes it.
- Before a create or a rename, the provider fails with `BasicAuthUsernameTaken` when another entry of the application has the username. The error has `managedBy` when another resource in the stack records that entry. Without it, the entry is not claimed: it may be someone else's.
- Dokploy removes a user from the middleware by name. Before an update or delete, the provider fails with `BasicAuthUsernameShared` when another entry of the application has the same username, since the write would remove that entry's user too.
- `security.update` answers with an empty body, so the provider reads the entry after it. If the read does not show the declared credentials, the deploy fails with `BasicAuthUpdateUnconfirmed`, and the next deploy sends the change again.
- If the plan finds the marked entry of an earlier attempt, the deploy records its id in state before it renames the entry. A rename whose answer is lost is then found again by the id.
- BasicAuth, Redirect, and Domain writes on one Dokploy instance take turns in one process, on any application. Dokploy rewrites the application's route file and one shared middlewares file for each of them.

## Traefik checks

Dokploy v0.31.4 changes a user by removing its line from `auth-<appName>` first. When no line is left, it also removes the middleware from every router of the application. Only then does it save the row and add the new line. A failure in between rolls the row back and keeps the removal, which would leave the application open while the row still looks right. So the provider checks Traefik's files, not only the row.

- The application must run on the Dokploy host. On a remote server, every create, change, and delete fails with `MiddlewareRemoteUnsupported` before anything is sent. No API read shows a remote server's middlewares file.
- The API key must have the admin role. The provider reads the host's middlewares file through `settings.readMiddlewareTraefikConfig`, an admin-only procedure, and the application's route file through `application.readTraefikConfig`. If Dokploy refuses either read, or answers something that is not a file as Dokploy Cloud does, the hook fails with `BasicAuthUnverifiable`. Before a write, `written` is `false` and nothing was sent.
- Only user names and middleware names are read from those files, inside the request's span. No hash is kept or logged.
- Before a change that would remove the application's last user line, the provider adds a guard user, `alchemy-guard-` and 32 random hex digits, with a random password. State records the guard before it is sent, and its id once the one new entry with its name shows. If state cannot record it, as in drift repair, the hook fails with `MiddlewareRepairNeedsDeploy` and `step: "guard"` before the write that needs it. It sends the change only once Traefik's files show the guard user and `auth-<appName>` on every router. Otherwise the deploy fails with `BasicAuthProtectionUnconfirmed` and `step: "guard"`, and the entry is not changed.
- A router counts as protected when it has `auth-<appName>`, or when it is exactly the HTTP router that Dokploy writes for a domain with `https: true`: entry point `web` alone, no `tls`, and `redirect-to-https` as its only middleware. A request never reaches the application there. A router on `websecure`, with TLS, with more than one entry point or middleware, or with missing or malformed fields does not count, since a redirect to HTTPS does nothing on an HTTPS request. A route file with no router, as for an application with no domain, leaves nothing to protect.
- After each change, the declared user must be in the middleware and the middleware on every router. Otherwise the deploy fails with `BasicAuthProtectionUnconfirmed` and `step: "update"`.
- The guard goes only after that check. If anything fails before then, the guard stays, so the application keeps asking for credentials. The next plan sees the recorded guard and plans an update, even when the declared credentials match the row. The update writes the user back if Traefik lost it, and removes the guard.
- The guard is removed only by its recorded id, and only while no other entry of the application has its name: Dokploy removes a user from Traefik by name, so removing it would remove the other's user too. Otherwise the deploy, or a destroy, fails with `BasicAuthGuardConflict` before any write, and nothing is removed. Rename or delete the other entries with that name in the dashboard, then run again.
- A guard is found by its recorded id. If that entry has another username, as after a rename in the dashboard, the plan, the deploy, and a destroy fail with `BasicAuthGuardRenamed` before any write. Rename it back in the dashboard, which the next run removes, or delete it if no one needs its login.
- A guard's create is sent once. If Dokploy refuses it, state records `refused: true`, and the next change sends a new guard. An entry with a refused guard's name is never taken for it: until it is renamed or deleted in the dashboard, the deploy and a destroy fail with `BasicAuthGuardConflict`. If the answer is lost and no entry with its name shows, the plan, the deploy, and a destroy fail with `BasicAuthGuardOpen`, and nothing is sent, changed, or removed. See [An open guard](#an-open-guard).
- When a guard is removed, its line must be gone from the middleware. Otherwise the deploy fails with `BasicAuthRevocationUnconfirmed`.
- Dokploy renames a user by writing the line under the new name before it saves the row, and keeps that line if the save fails. So state records the new name before the rename is sent, including the rename of a new entry from its marker to the declared username.
- A rename whose answer is lost may still be running in Dokploy, so a missing line proves nothing. Until the entry, read by its id, has the new name, the plan, every deploy, and a destroy fail with `BasicAuthRenameOpen` and write nothing, whether the declaration reverts the name, rotates the password, renames again, or moves the entry. See [An open rename](#an-open-rename).
- A change that keeps the username, whose answer is lost, may still be running in Dokploy too. Dokploy then removes the user's line and adds it back with the password it was sent, possibly after a revert that set the old password. The row, the line, and the password a read shows cannot tell that change from one still on its way. So until Dokploy answers, or the entry has the recovery name state records, the plan, every deploy, and a destroy fail with `BasicAuthUpdateOpen` and write nothing, whether the declaration reverts the password, sends it again, or moves the entry. Any guard user stays. See [An open change](#an-open-change).
- A change whose answer is lost may also outlive its entry. Dokploy reads the entry before it removes the user's line by name, so if the entry is deleted in the dashboard, the request can still remove every line with the entry's old username, even one a replacement adds, and leave the application without BasicAuth. So while the change is not answered, the entry is gone, and its application stays, the plan, every deploy, a refresh, and a destroy fail with `BasicAuthChangeOpen`. Nothing is replaced, moved, or deleted, and any guard user stays. See [An open change of a deleted entry](#an-open-change-of-a-deleted-entry).
- When a run sees the entry with the name a change recorded, the change committed, and state records it as ended before anything else, so a later run does not wait for it once the entry is gone. A plan that would move the entry first updates it to record that, as for a guard.
- A rename that Dokploy answered or refused has ended. The next deploy checks the middlewares file once for its name: a line with it that no entry has fails with `BasicAuthStrayUser` before any write. A rename that committed is checked for a line with the old name, right after the write or on the next run. A rename to a name that already has such a line fails the same way. Remove the line in the dashboard: add a user with that name to the application and delete it, which removes every line with the name.
- Each plan also reads Traefik's files. When the row matches the declaration but the declared user is not in the middleware, or the middleware is not on every router, it plans an update, which writes the user back behind a guard. A failed write-back keeps the guard, and the next plan plans it again. If the files cannot be read, the plan fails with `BasicAuthUnverifiable`; on a remote server, with `MiddlewareRemoteUnsupported`.

### Limits

- Until it is renamed, the marked entry is a real user in the application's middleware. If it is the application's first user, Traefik asks every request for credentials no one knows until the rename, or until the entry is deleted.
- The checks see user names, not hashes, so they cannot prove that Traefik holds the hash of the declared password. Dokploy writes the hash of the password it saves.
- A guard line left without its entry, which Dokploy can leave after a failed delete, fails every deploy and destroy with `BasicAuthRevocationUnconfirmed` until it is removed. No one knows its password.
- Deploys in other processes are not locked out. The duplicate checks are made just before each write, not as one step with it.

### An open guard

`BasicAuthGuardOpen` names the application and the guard username.

1. If an entry with that name shows on the application, run again. The guard is claimed and removed once the declared user guards the application.
2. If none shows, first rule out that the create is still in flight, for example in Dokploy's logs. Only then add a BasicAuth user with that name to the application in the dashboard, with a strong random password used nowhere else. The next run takes it for the guard and removes it.

### An open rename

`BasicAuthRenameOpen` names the application, the entry, and the username the rename sent.

1. If the entry has that username in the dashboard, run again. The rename counts as done, and the run checks for a line with the old name.
2. If not, first rule out that the rename is still in flight, for example in Dokploy's logs. Only then rename the entry to that username in the dashboard, with a strong random password used nowhere else. The next run counts the rename as done and sets the declared credentials.

### An open change

`BasicAuthUpdateOpen` names the application, the entry, its username, and the recovery name state records for the change. Running again does not end it, even once the entry shows the password the change sent or the one declared now.

1. Rule out that the change is still in flight, for example in Dokploy's logs. Until then, change nothing.
2. If the entry is the application's only BasicAuth user, add a temporary user to the application in the dashboard first, with a strong random password used nowhere else. The rename below removes the entry's line, and without another line Dokploy removes the middleware from the routers.
3. Rename the entry to exactly the recovery name in the dashboard, with a strong random password used nowhere else.
4. Deploy. The run counts the change as ended, fails with `BasicAuthStrayUser` while a line with the old username is left, and otherwise renames the entry back and sets the declared credentials.
5. Delete the temporary user, if you added one, once the deploy has finished.

Never edit state to clear the record: it is the only trace of the change.

### An open change of a deleted entry

`BasicAuthChangeOpen` names the application, the entry, the username the request may still remove, whether the change was a `rename` or an `update`, and `acknowledgementUsername`, the name state records for the change.

1. Rule out that the change is still in flight, for example in Dokploy's logs. Until then, change nothing: any guard user keeps the application asking for credentials.
2. Add a BasicAuth user named exactly `acknowledgementUsername` to that application in the dashboard, with a strong random password used nowhere else. It is neither the entry nor a guard, and not the username the change sent. The provider never claims, changes, or removes it, and takes it only as proof that the request ended.
3. Deploy, or destroy. The plan replaces the entry, and the old entry's cleanup removes its guard user.
4. Keep the user until that run has succeeded, then delete it in the dashboard.

Never edit state, or adopt or delete an entry by its username, to end it.

### An open create

`MiddlewareAttemptOpen` names the application, the marker username, and the state record of the attempt. Never delete that record from state: during a replacement it also holds the older entry, which would stay in Dokploy with no record.

1. Look for an entry with the marker username on that application in the dashboard.
2. If it is there, run the deploy or destroy again. It claims the entry, then renames or deletes it.
3. If it is not there, first rule out that the create is still in flight, for example in Dokploy's logs. Only then add a BasicAuth user to that application in the dashboard, named exactly the marker username, with a strong random password used nowhere else.
4. Deploy. It claims that entry and sets the declared username and password. During a replacement, it then deletes the older entry. Run a destroy afterwards if the resource should go.

## Drift

- A username or password changed in the dashboard is set back on the next deploy.
- Before it replaces an entry, as after `applicationId` changed or the entry was deleted outside the stack, the plan checks a guard or rename an earlier change left, and fails with the same errors as a deploy. A guard whose entry landed before its id was recorded is recorded first: the plan updates the entry, which records the id and fails with `BasicAuthApplicationChanged` or `BasicAuthGone` without a write. The next deploy replaces the entry, and the old entry's cleanup removes the guard by its id. The guard keeps the application asking for credentials until then.
- An entry deleted outside the stack is replaced on the next deploy. The plan first checks that the middleware has no line with its username, or with a rename's name it recorded; otherwise it fails with `BasicAuthRevocationUnconfirmed`, and nothing is made. On the same application, the old entry's cleanup then counts one line as the new entry's own, and only for the username that entry, found by the id state records for it, has now. Any other line with the old names fails the cleanup with `BasicAuthRevocationUnconfirmed`. If the entry goes between the plan and the write, the deploy fails with `BasicAuthGone`; deploy again.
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

- Dokploy deletes the row before it rewrites the middlewares file, and can fail in between. So a missing row is not proof: destroy, and every retry, reads the middlewares file and fails with `BasicAuthRevocationUnconfirmed` while it still holds any line with the entry's username. The number of entries with that name is not proof either, since a line cannot be told apart from another entry's. To clear it, add a user with that name to the application in the dashboard and delete it again, which removes every line with the name; add back any entry with that name that should stay.
- If the entry was renamed in the dashboard, destroy records the new name in state before it deletes the entry, so a retry checks the name Traefik has. If state cannot record it, as for the old generation of a replacement, destroy fails with `BasicAuthUsernameUnrecorded` and deletes nothing. Rename the entry back in the dashboard, or run a destroy.
- A guard recorded in state is deleted with the entry, by its id. Destroy fails before anything is deleted with `BasicAuthGuardConflict` when another entry has its name, with `BasicAuthGuardRenamed` when the guard has another name, and with `BasicAuthGuardOpen` while its create may still land.
- A rename state records is checked too: destroy fails with `BasicAuthRenameOpen` and deletes nothing while the rename may still land, and with `BasicAuthRevocationUnconfirmed` while a line has its name. A change that keeps the username fails it with `BasicAuthUpdateOpen` while it may still land. Either fails it with `BasicAuthChangeOpen` while its entry is gone and its application stays, until the acknowledgement user shows.
- While a replacement's create, as after `applicationId` changed, has no recorded outcome, deleting the old entry would make Alchemy drop the only record of that create. So the destroy fails with `MiddlewareReplacementOpen` and keeps the old entry, even when the new one has shown. Deploy again with the declaration that made the replacement, then destroy. If that deploy fails with `MiddlewareAttemptOpen`, see [An open create](#an-open-create).
- A create whose outcome is open fails the destroy with `MiddlewareAttemptOpen`, and state keeps it. See [An open create](#an-open-create).
- An entry whose application was deleted first counts as deleted: the application's route file went with it.
- On a remote server, destroy fails with `MiddlewareRemoteUnsupported`, even when the entry is gone, since nothing can be checked there.

## Nuke

Nuke never lists BasicAuth entries, because nothing marks who owns one.
