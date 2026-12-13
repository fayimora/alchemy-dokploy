# `Dokploy.Redirect`

Redirects requests to an application with a regular expression. Dokploy writes the redirect as a Traefik `redirectRegex` middleware and applies it as soon as the redirect is saved, with no deploy.

```ts
yield* Dokploy.Redirect("WWW", {
  applicationId: app.applicationId,
  regex: "^https?://www\\.example\\.com/(.*)",
  replacement: "https://example.com/$1",
  permanent: true, // 301; defaults to false, a 302
});
```

## Props

- `regex` is matched against the full request URL, scheme included. Traefik uses Go's regexp syntax.
- `replacement` is the target URL. `$1` and so on name the groups of `regex`.
- `regex` and `replacement` must not be empty. Bad props fail with `InvalidRedirectProps` before any request.
- Changing `regex`, `replacement`, or `permanent` updates the redirect in place.
- Changing `applicationId` replaces the redirect. The deploy makes the new redirect on the other application first, then deletes the old one.

## State

The attributes hold `redirectId`, `applicationId`, `regex`, `replacement`, `permanent`, and the Dokploy target. A create in flight also records its create intent: the Dokploy target, the application, the ids of its redirects before the create, the attempt's marker regex, and, once seen, the id of the redirect the attempt made.

## Ownership

A redirect has no place for an ownership marker, so ownership is the id in state.

- Every read, change, and delete first reads the redirect by its id. If Dokploy answers a redirect of another application, or another id, the hook fails with `MiddlewareRowMismatch` and changes nothing. A read never takes over what Dokploy answered.
- `redirects.create` answers `true` with no id, so a create runs in steps:
  1. The provider lists the application's redirects through `application.one` and records an intent with their ids and a new marker regex, `^alchemy-attempt-` and 32 random hex digits, then `$`.
  2. It creates a redirect with the marker as its regex. Traefik matches the regex against a URL that starts with its scheme, so the marker matches nothing.
  3. It lists the redirects again, records the id of the one new redirect with the marker, and only then sets the declared props.
- The provider never claims a redirect by its declared props. A redirect someone adds with the declared regex, even after a refused or lost create, is never claimed, changed, or deleted: the create fails with `RedirectConflict`.
- If the create's answer is lost, the provider looks for the marked redirect at once. If it is not there yet, the deploy fails with `MiddlewareCreateUnconfirmed` and state keeps the attempt. The next plan, deploy, or destroy looks for it again and claims it once it shows.
- While Dokploy has not refused the attempt and its redirect has not shown, the plan, the deploy, and a destroy fail with `MiddlewareAttemptOpen`, on any application, and send nothing. The engine never admits the create again, so state keeps the attempt across runs and processes, and no second create can land beside a late one. See [An open create](#an-open-create).
- Every attempt records the Dokploy instance and organization it was sent to. A later deploy or destroy binds to that target before it reads anything for the attempt, so an attempt's id or marker is never looked for on another target: the hook fails with `TargetMismatch`. An attempt that state records without its target, application, or marker fails with `MiddlewareAttemptUnreadable`, and nothing is read or sent.
- The provider sends a create only after state records the attempt, and changes the new redirect only after state records its id. If state cannot record either, as in drift repair, the hook fails with `MiddlewareRepairNeedsDeploy` and sends nothing more. Run a deploy.
- If more than one new redirect has the marker, the deploy fails with `MiddlewareCreateAmbiguous` and claims none. Delete all but one in the dashboard, then deploy again.
- An attempt Dokploy refused does not block: its transaction was rolled back, and the next deploy sends a create with a new marker.
- A 401 or 403 counts as Dokploy's refusal of `redirects.create` only when its body is Dokploy's JSON error for that procedure. A proxy or gateway page with either status leaves the attempt open, as a lost answer does, since the forwarded request may still run.
- If the declared regex is taken between the marked create and the change, the deploy fails with `RedirectConflict`. State keeps the id of the marked redirect, and the next deploy sets it, or a destroy deletes it.
- Before a create, and before a change of `regex`, the provider fails with `RedirectConflict` when another redirect of the application has the same regex. The error has `managedBy` when another resource in the stack records that redirect. Without it, the redirect is not claimed: it may be someone else's.
- If the plan finds the marked redirect of an earlier attempt, the deploy records its id in state before it sets the declared props. A change whose answer is lost is then found again by the id.
- Redirect, BasicAuth, and Domain writes on one Dokploy instance take turns in one process, on any application. Dokploy rewrites the application's route file and one shared middlewares file for each of them.

### Limits

- Deploys in other processes are not locked out. The duplicate checks are made just before each write, not as one step with it.
- On the Dokploy host, the provider checks the rows, not Traefik's middlewares file.

### An open create

`MiddlewareAttemptOpen` names the application, the marker regex, and the state record of the attempt. Never delete that record from state: during a replacement it also holds the older redirect, which would stay in Dokploy with no record.

1. Look for a redirect with the marker regex on that application in the dashboard.
2. If it is there, run the deploy or destroy again. It claims the redirect, then sets or deletes it.
3. If it is not there, first rule out that the create is still in flight, for example in Dokploy's logs. Only then add a redirect to that application in the dashboard whose regex is exactly the marker, with any replacement. The marker matches no URL.
4. Deploy. It claims that redirect and sets the declared props. During a replacement, it then deletes the older redirect. Run a destroy afterwards if the resource should go.

## Drift

- A redirect changed in the dashboard is set back on the next deploy.
- A redirect deleted outside the stack is replaced on the next deploy. If it goes between the plan and the write, the deploy fails with `RedirectGone`; deploy again.
- If `redirects.one` says the redirect is gone while the application still lists it, the plan fails with `MiddlewareAbsenceNotConfirmed`.
- An `applicationId` that resolves only during the deploy to another application fails with `RedirectApplicationChanged`. Deploy again: the plan then replaces the redirect.

## HTTPS and routing

The application extras probe checked redirects on Dokploy v0.31.4 with HTTPS off only (`probes/RESULTS.md`, claim 16). The rest of this section follows the Dokploy source.

- Dokploy adds the middleware to every router in the application's Traefik file when the redirect is written. A domain added later gets every redirect of the application on its routers.
- On a domain with `https: true`, requests land on the HTTPS router, so the URL the regex sees starts with `https://`. A regex that starts with `^http://` matches only plain HTTP requests. Use `^https?://` to match both.
- On such a domain, the HTTP router also gets the middleware when the redirect is written, next to its redirect to HTTPS. A domain written afterwards keeps only the redirect to HTTPS on its HTTP router.
- Preview domains never get redirects.
- On a remote server, Dokploy writes a new redirect's middleware over SSH after it answers the create, without waiting, so the change that sets the declared regex can land first and be overwritten with the marker. No API read shows a remote server's middlewares file to check it. So on an application on a remote server, every create and change fails with `MiddlewareRemoteUnsupported` before anything is sent, even when the redirect already holds the declared props. Destroy still deletes such a redirect: Dokploy waits for that write.

## Renames and type changes

- `renamedFrom` fails with `RedirectRenameUnsupported`.
- A logical id whose state records another resource type fails with `RedirectTypeChanged`.

Neither failure changes anything.

## Destroy

Destroy deletes the redirect and its middleware. A redirect already gone, as when its application was deleted first, counts as deleted. A create whose outcome is open fails the destroy with `MiddlewareAttemptOpen`, and state keeps it. See [An open create](#an-open-create).

While a replacement's create, as after `applicationId` changed, has no recorded outcome, deleting the old redirect would make Alchemy drop the only record of that create. So the destroy fails with `MiddlewareReplacementOpen` and keeps the old redirect, even when the new one has shown. Deploy again with the declaration that made the replacement, then destroy. If that deploy fails with `MiddlewareAttemptOpen`, see [An open create](#an-open-create).

## Nuke

Nuke never lists redirects, because nothing marks who owns one.
