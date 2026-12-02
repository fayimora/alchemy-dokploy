### `Dokploy.Notification`

Messages Dokploy sends to one channel when chosen events happen. A notification hears every service of its organization, with the exceptions under Events: Dokploy scopes it to no project.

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
});
```

- **Channels.** `channel.type` is one of twelve, each with its own fields; secrets are `Redacted`, and a webhook URL counts as one, since the URL is the credential:
  - `slack`: `webhookUrl` (secret), `channel?`
  - `telegram`: `botToken` (secret), `chatId`, `messageThreadId?`
  - `discord`: `webhookUrl` (secret), `decoration?` (default `true`)
  - `email`: `smtpServer`, `smtpPort`, `username`, `password` (secret), `fromAddress`, `toAddresses`
  - `resend`: `apiKey` (secret), `fromAddress`, `toAddresses`
  - `gotify`: `serverUrl`, `appToken` (secret), `priority?` (1 to 10, default 5), `decoration?` (default `true`)
  - `ntfy`: `serverUrl`, `topic`, `accessToken?` (secret), `priority?` (1 to 5, default 3)
  - `mattermost`: `webhookUrl` (secret), `channel?`, `username?`
  - `pushover`: `userKey` and `apiToken` (secrets), `priority?` (-2 to 2, default 0), `retry?` and `expire?` (both required at priority 2)
  - `custom`: `endpoint` (secret), `headers?` (one secret map, since header values are usually tokens)
  - `lark`, `teams`: `webhookUrl` (secret)
- **URLs.** Every webhook, endpoint and server URL must be `http` or `https` with no user name or password, or the plan fails with `NotificationInvalidProps` before it shows the props; a value known only once another resource is deployed is refused before any write. Node's `fetch` refuses such a URL and puts all of it in its error, which Dokploy logs. For a custom endpoint that needs credentials, put them in a `Redacted` `Authorization` header. Each custom header name and value must be one `fetch` accepts (a value has no line break), checked the same way, since `fetch` quotes a refused value in its error; the refusal names only `channel.headers`. The Gotify `appToken` and the ntfy `accessToken` are checked the same way, since Dokploy sends each as a header value.
- **Events.** `appDeploy`, `appBuildError`, `databaseBackup`, `volumeBackup`, `dokployRestart`, `dokployBackup` and `dockerCleanup`. Dokploy's `serverThreshold` is refused, since it never fires for Dokploy's own server. Most events reach only the notifications of the organization they happen in, with these exceptions: Dokploy sends `dokployRestart` and `dokployBackup` (the backup of the instance itself) to every notification with the switch on, in every organization; and the scheduled Docker cleanup of Dokploy's own server goes to the organization of the first owner Dokploy finds, while a remote server's cleanup goes to that server's organization.
- **Secrets.** Secrets are sent with every write and never read back. A change in the props writes the new value; a secret changed in the dashboard is not seen, and the next deploy that writes, for any reason, puts the declared one back. Every `Redacted` prop sits in state in plain text, because the engine stores the props as they are; use a state store approved for secrets. Attributes hold no secret.
- **Writes.** A create sends the notification with every event off and a random token as its `name`, after the token is in state, so a create that lands after its answer was lost sends nothing. Dokploy answers a create with no id, so the row is found by that token and its channel type, never by a name: two matches fail with `NotificationOwnershipAmbiguous`, and none after an answer with `NotificationCreateUnconfirmed`; the next deploy looks for the same token before it creates again. Then a full write sends the ownership marker as `name`, every event and every channel field, secrets included, with the dashboard's default or an explicit clear value for each optional field left out; an ntfy token left out is cleared, since Dokploy clears it on any ntfy write without one. A read follows: a switch or a field that is not a secret and that the row does not hold fails with `NotificationWriteNotApplied`. A late duplicate of an interrupted create, silent and holding its token, has its secrets overwritten and is removed by the next deploy. Drift repair does not make a notification gone from Dokploy again, since it cannot record the token first: it fails with `NotificationRepairNeedsDeploy`, and a deploy makes it again. Drift detection reads each switch and each channel field that is not a secret, so one changed in the dashboard shows as drift and repair writes the declared value back; a row whose name or channel is no longer this resource's fails with `NotificationOwnershipChanged` and is not changed. The dashboard shows the marker as the notification's name.
- **Channel type changes.** Another `channel.type` replaces the notification: the new one is made before the old one is removed, so both send for a moment. A notification under `RemovalPolicy.retain()` cannot change type: the plan refuses it before any write (`NotificationUnsupported`, reason `retained`), since the engine would keep the old one sending beside the new one. Remove `retain()` first, deploy the change, then add `retain()` back.
- **What is refused.** An existing notification cannot be adopted: a `notificationId` prop fails with `NotificationUnsupported` (reason `adoption`), as does Dokploy Cloud (`cloud`). A prop of the wrong shape fails with `NotificationInvalidProps`, which names the field and never a value. A row whose `name` is no longer this resource's marker, or whose channel is not the one state records, fails with `NotificationOwnershipChanged` and is not changed. A write Dokploy refuses because the row has another type fails with `NotificationTypeMismatch`.
- **Attributes.** `notificationId`, `type`, `channelId`, `events`, `settings` (the channel's fields that are not secrets), `target` (the Dokploy instance), `markerValue` and `attempt` (the create's token).
- **Retained notifications.** Under `RemovalPolicy.retain()`, a destroy, or dropping the resource from the stack, leaves the notification in Dokploy as it is: still sending, its secrets not overwritten. To have it scrubbed and removed, deploy without `retain()` first, then destroy.
- **Destroy.** The row must still hold the marker and the channel state records, or destroy fails with `NotificationOwnershipChanged` and removes nothing. Dokploy's removal deletes the notification but keeps its channel row, secrets included, with nothing pointing at it and no operation that reaches it. So destroy first turns every event off and overwrites each secret with a fixed placeholder (`https://alchemy-removed.invalid/` for a URL, `alchemy-removed` for a token or password, an empty header map, no ntfy token), and reads the events back off; a failed overwrite fails with `NotificationScrubFailed` and removes nothing. All twelve channel types accept the placeholders on Dokploy v0.31.4, so the channel row left in Dokploy's database holds none of your secrets, only the fields that are not secrets. A removal still answered by the notification fails with `NotificationDeleteUnconfirmed`. A notification removed outside the stack counts as removed.
- For `alchemy unsafe nuke`, `list` returns every notification an Alchemy stack created on the target, by its `created` marker, under the same `DOKPLOY_NUKE_ORIGIN` check as Compose.

Errors to add to the list: a notification has its own: `NotificationInvalidProps`, `NotificationUnsupported`, `NotificationOwnershipAmbiguous`, `NotificationOwnershipChanged`, `NotificationTypeMismatch`, `NotificationCreateUnconfirmed`, `NotificationWriteNotApplied`, `NotificationScrubFailed`, `NotificationDeleteUnconfirmed`, `NotificationRepairNeedsDeploy`, `NotificationGone`, `NotificationAbsenceNotConfirmed`, `NotificationRenameUnsupported` and `NotificationTypeChanged`.
