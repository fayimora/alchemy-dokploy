# `Dokploy.Notification`

Messages that Dokploy sends to one channel when chosen events happen.

A notification hears every service of its organization, with the exceptions under [Events](#events). On Dokploy v0.32.0 and later, `projectIds` limits it to [chosen projects](#projects).

```ts
yield* Dokploy.Notification("Deploys", {
  events: { appDeploy: true, appBuildError: true }, // each default false; at least one true
  channel: {
    type: "ntfy",
    serverUrl: "https://ntfy.example.com",
    topic: "deploys",
    accessToken: Redacted.make(token), // optional
    priority: 3, // default 3
  },
  projectIds: [project.projectId], // optional; left out, every project
});
```

## Channels

`channel.type` is one of twelve types, each with its own fields. Secrets are `Redacted`. A webhook URL counts as a secret, because the URL is the credential. A field with `?` is optional.

| `channel.type` | Secret fields | Other fields |
|---|---|---|
| `slack` | `webhookUrl` | `channel?` |
| `telegram` | `botToken` | `chatId`, `messageThreadId?` |
| `discord` | `webhookUrl` | `decoration?` (default `true`) |
| `email` | `password` | `smtpServer`, `smtpPort`, `username`, `fromAddress`, `toAddresses` |
| `resend` | `apiKey` | `fromAddress`, `toAddresses` |
| `gotify` | `appToken` | `serverUrl`, `priority?` (1 to 10, default 5), `decoration?` (default `true`) |
| `ntfy` | `accessToken?` | `serverUrl`, `topic`, `priority?` (1 to 5, default 3) |
| `mattermost` | `webhookUrl` | `channel?`, `username?` |
| `pushover` | `userKey`, `apiToken` | `priority?` (-2 to 2, default 0), `retry?` and `expire?` (both required at priority 2) |
| `custom` | `endpoint`, `headers?` | None. |
| `lark` | `webhookUrl` | None. |
| `teams` | `webhookUrl` | None. |

For `custom`, `headers` is one secret map, because header values are usually tokens.

## URLs

Every webhook, endpoint, and server URL must be `http` or `https`, with no user name or password. Node's `fetch` refuses a URL with a user name or password and puts the whole URL in its error, which Dokploy logs.

- A bad URL fails the plan with `NotificationInvalidProps` before the plan shows the props.
- The provider refuses a value that is known only once another resource is deployed before any write.
- For a custom endpoint that needs credentials, put the credentials in a `Redacted` `Authorization` header.

The declaration also checks early:

- While some props wait on another resource, the declaration checks the URL, webhook, token, and header fields that are already known. It dies with `NotificationInvalidProps` before the plan can print them.
- The declaration does so also when the props are given as an Effect, when a field is a `Config`, and when the constructor is taken with `yield* Dokploy.Notification`.
- A `Config` is checked as the value that it resolves to.

The provider checks header values in the same way:

- Each custom header name and value must be one that `fetch` accepts. A value has no line break. `fetch` quotes a refused value in its error, so the refusal names only `channel.headers`.
- The Gotify `appToken` and the ntfy `accessToken` get the same check, because Dokploy sends each as a header value.

## Events

The events are `appDeploy`, `appBuildError`, `databaseBackup`, `volumeBackup`, `dokployRestart`, `dokployBackup`, and `dockerCleanup`. Each event defaults to `false`, and at least one must be `true`.

The provider refuses Dokploy's `serverThreshold`, because that event never fires for Dokploy's own server. When someone turns it on in the dashboard, it shows as drift, with `events.serverThreshold` `true`. Repair or the next deploy turns it off.

Most events reach only the notifications of the organization that they happen in. The exceptions are:

- Dokploy sends `dokployRestart` and `dokployBackup` to every notification with the switch on, in every organization. `dokployBackup` is the backup of the instance itself.
- The scheduled Docker cleanup of Dokploy's own server goes to the organization of the first owner that Dokploy finds.
- A remote server's cleanup goes to that server's organization.

## Projects

`projectIds` is a list of at least one project id. It needs Dokploy v0.32.0 or later. The provider refuses it on an earlier release with `DokployReleaseRequired` before it sends anything, because that release would drop the list and notify about every project.

The list limits these events:

- `appDeploy` and `appBuildError`, for applications and Compose services.
- `databaseBackup`
- `volumeBackup`

The other events ignore it, because they belong to no project. A notification with `projectIds` and `dockerCleanup: true` still reports every cleanup.

- If you leave the prop out, the notification hears every project. If you remove the prop, the next deploy clears the list in Dokploy.
- The order of the ids does not matter, and neither does an id that you give twice.
- A list that someone changed in the dashboard shows as drift. Repair or the next deploy writes the declared list back.
- Dokploy silently drops an id that the organization does not have. The provider therefore checks the ids before it writes, and fails with `NotificationProjectsNotFound`, which names the missing ids. With a member's API key it cannot list every project, so it finds a dropped id only in the row it reads after the write. The notification then hears only the other projects.
- If Dokploy has none of the listed projects, it refuses the write. That also fails with `NotificationProjectsNotFound`, which then names every declared id and the notification. Dokploy hides this refusal for Telegram, Discord, email, and Resend channels, so there the deploy fails with `RequestFailed`. The provider can only meet this refusal with a member's API key, because it checks the ids first with an owner's or an admin's. On a first deploy, the notification then exists with every event off, and the next deploy finishes it.
- Dokploy keeps the id of a project that is deleted later. The notification never widens to every project.

## Secrets

- The provider sends secrets with every write and never reads them back.
- A change in the props writes the new value.
- The provider does not see a secret that was changed in the dashboard. The next deploy that writes, for any reason, puts the declared secret back.
- Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are. Use a state store approved for secrets.
- Attributes hold no secret.

## Writes

A create runs these steps:

1. The provider records a random token in state.
2. It sends the notification with every event off and the token as its `name`. A create that lands after its answer was lost therefore sends nothing.
3. It finds the row by that token and its channel type, never by a name, because Dokploy answers a create with no id.
4. It sends a full write with the ownership marker as `name`, every event, `projectIds`, and every channel field, secrets included.
5. It reads the row. A switch that the row does not hold fails with `NotificationWriteNotApplied`. So does a field that is not a secret and that the row does not hold.

The dashboard shows the marker as the notification's name.

Details of the full write:

- For each optional field that you leave out, the write sends the dashboard's default or an explicit clear value.
- The write clears an ntfy token that you leave out, because Dokploy clears it on any ntfy write without one.

When the create's answer is lost:

- Two rows that match the token fail with `NotificationOwnershipAmbiguous`.
- No matching row after an answer fails with `NotificationCreateUnconfirmed`. The next deploy looks for the same token before it creates again.
- A late duplicate of an interrupted create is silent and holds its token. The next deploy overwrites its secrets and removes it.

Drift repair does not make a notification that is gone from Dokploy again, because it cannot record the token first. It fails with `NotificationRepairNeedsDeploy`, and a deploy makes the notification again.

## Drift

- Drift detection reads each switch, and each channel field that is not a secret. A value that was changed in the dashboard shows as drift, and repair writes the declared value back.
- A Gotify or ntfy server URL that was saved in the dashboard may be one that a write would refuse, such as a URL with a user name and password. It shows as `(hidden: not an http or https URL without a user name or password)`, never as itself. Destroy overwrites it with the placeholder URL.
- A row whose name or channel is no longer this resource's fails with `NotificationOwnershipChanged`, and the provider does not change it.

## Channel type changes

Another `channel.type` replaces the notification. The provider makes the new notification before it removes the old one, so both send for a moment.

A notification under `RemovalPolicy.retain()` cannot change type, because the engine would keep the old notification sending beside the new one. The plan refuses the change before any write with `NotificationUnsupported` (reason `retained`). To change the type:

1. Remove `retain()`.
2. Deploy the change.
3. Add `retain()` back.

## What is refused

- A `notificationId` prop fails with `NotificationUnsupported` (reason `adoption`). You cannot adopt an existing notification.
- Dokploy Cloud fails with `NotificationUnsupported` (reason `cloud`).
- A prop of the wrong shape fails with `NotificationInvalidProps`, which names the field and never a value.
- A row whose `name` is no longer this resource's marker fails with `NotificationOwnershipChanged`. So does a row whose channel is not the channel that state records. The provider does not change such a row.
- A write that Dokploy refuses because the row has another type fails with `NotificationTypeMismatch`.

## Attributes

| Attribute | Value |
|---|---|
| `notificationId` | The notification's id. |
| `type` | The channel type. |
| `channelId` | The id of the channel row. |
| `events` | The event switches. |
| `projectIds` | The projects it is limited to, sorted. Absent when it hears every project. |
| `settings` | The channel's fields that are not secrets. |
| `target` | The Dokploy instance. |
| `markerValue` | The ownership marker. |
| `attempt` | The create's token. |

## Retained notifications

Under `RemovalPolicy.retain()`, a destroy leaves the notification in Dokploy as it is. So does dropping the resource from the stack. The notification still sends, and its secrets are not overwritten.

To have the notification scrubbed and removed, deploy without `retain()` first, then destroy.

## Destroy

The row must still hold the marker and the channel that state records. Otherwise destroy fails with `NotificationOwnershipChanged` and removes nothing.

Dokploy's removal deletes the notification but keeps its channel row, secrets included. Nothing points at that row, and no operation reaches it. Destroy therefore scrubs the row first:

1. It turns every event off.
2. It overwrites each secret with a fixed placeholder.
3. It reads the events back as off.
4. It removes the notification.

The placeholders are:

- `https://alchemy-removed.invalid/` for a URL.
- `alchemy-removed` for a token or password.
- An empty header map.
- No ntfy token.

These rules also apply:

- A failed overwrite fails with `NotificationScrubFailed` and removes nothing.
- All twelve channel types accept the placeholders on Dokploy v0.31.4. The channel row that stays in Dokploy's database therefore holds none of your secrets, only the fields that are not secrets.
- A notification that still answers after the removal fails with `NotificationDeleteUnconfirmed`.
- A notification that was removed outside the stack counts as removed.

## Gone notifications

- A notification that a read reports gone must also be missing from `notification.all`. Otherwise the deploy fails with `AbsenceNotConfirmed`.
- A notification that goes between the plan and its write fails with `ObjectGone`. Deploy again, and the plan makes the notification again.

## Nuke

For `alchemy unsafe nuke`, `list` returns every notification that an Alchemy stack created on the target. It finds them by their `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as [`Dokploy.Compose`](compose.md#nuke).
