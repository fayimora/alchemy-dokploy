### `Dokploy.OrganizationInvitation`

An invitation to join the API key's organization, optionally sent by email through one of the organization's email or Resend notifications.

```ts
const mail = yield* Dokploy.Notification("Mail", {
  events: { appBuildError: true },
  channel: { type: "resend", apiKey: yield* Config.Redacted("RESEND_KEY"), fromAddress, toAddresses },
});

const invite = yield* Dokploy.OrganizationInvitation("Lead", {
  email: "lead@example.com",
  role: "admin", // or "member"
  sendWith: mail.notificationId, // optional
  deliveryRevision: 0, // raise it to send again
  reissue: 0, // raise it for a new invitation with a new link
});
// invite.link is a Redacted URL that lets whoever holds it join.
```

- **Props.** `email` must be in lower case, as Dokploy stores it. `role` is `member` or `admin`. `sendWith` names an email or Resend notification of the organization; another channel fails with `InvitationChannelNotEmail` and a missing one with `InvitationChannelNotFound`, both before the invitation is made. `deliveryRevision` and `reissue` are whole numbers, 0 by default, that only go up: a lower one, or one left out after a raise, fails with `InvitationRevisionLowered` before any write, since going back would send or invite again. `deliveryRevision` counts against the last delivery of the current invitation. A wrong field fails with `InvitationInvalidProps` naming it.
- **The link is a secret.** The invitation's id is the token of its link, and whoever holds the link can join the organization. `invitationId` and `link` are `Redacted` attributes. State holds them in plain text unless the state store encrypts it. Errors and plans name an invitation by a short digest of its id, never by the id. Every owner and admin of the organization can read the links in the dashboard. On a licensed instance Dokploy writes invitation ids to its own audit log.
- **Writes.** Before inviting, the provider reads the organization's members and invitations. An email that is already a member's fails with `AlreadyMember`, and one with a pending invitation made outside the stack fails with `InvitationAlreadyPending`; that invitation is never taken over. The provider puts the email and role in state, then invites. Dokploy answers with the invitation, and its id goes into state at once.
- **Delivery.** With `sendWith`, the provider asks Dokploy to send the invitation through that notification and records the invitation, the notification and the revision it sent. It sends again only for a new invitation, another `sendWith` or a raised `deliveryRevision`. It sends only while the invitation is pending and has not expired. A failed send fails with `InvitationNotDelivered` (reason `failed`) without the mail server's message, which can hold credentials, and the invitation stays pending; the next deploy sends again. A deploy interrupted during a send may send twice.
- **Status.** `status` is `pending`, `accepted`, `rejected` or `canceled` as Dokploy reports it, or `revoked` when the invitation was removed outside the stack. An accepted invitation is done: adopt the new member with `Dokploy.Member` and `userId`. A rejected, canceled or revoked invitation is never made again by itself, and a delivery that is due fails with `InvitationNotDelivered` naming the status. Dokploy cancels a pending invitation when `Dokploy.Member` makes an account for the same email.
- **Expiry and reissue.** An invitation lasts 48 hours, and `expiresAt` says when it ends. Dokploy keeps listing an expired invitation as pending. It is not renewed by itself, and a delivery that is due fails with `InvitationNotDelivered` (reason `expired`). Raise `reissue` to remove the invitation and make a new one with a new link, which is delivered when `sendWith` is set. The same works for a revoked, rejected or canceled invitation.
- **A lost invite answer.** When the answer to the invite is lost, the deploy fails with `InvitationCreateUnconfirmed`, and so do later deploys, and destroy while a pending invitation for the email exists. The provider never takes over, sends or removes an invitation found by its email, since anyone may have made it. A missing invitation does not show that none was made: it may have been made and then revoked or rejected. Remove any pending invitation for the email in the dashboard, then raise `reissue` to invite again. When Dokploy's answer refused the invite, it made nothing, and the next deploy invites.
- **Replacement.** Another `email` or `role` replaces the invitation. For the same email the old invitation is removed first, since Dokploy allows one pending invitation per email; `sendWith` is checked before that, so a channel that cannot deliver leaves the old invitation in place. An email or role that comes from a resource the same deploy changes is not known when the deploy is planned, and may be the same one, so it fails with `InvitationIdentityUnresolved` before anything is removed or invited: deploy that resource first, or declare the value literally. A deploy after a destroy that stopped cannot replace, so another email or role fails with `InvitationReplacementRefused` and writes nothing. Drift repair does not invite again: it fails with `InvitationRepairNeedsDeploy`.
- **What is refused.** Dokploy Cloud fails with `InvitationUnsupported` (reason `cloud`), and an API key whose role is not owner or admin with reason `role`. An existing invitation cannot be adopted.
- **Attributes.** `invitationId` and `link` (both `Redacted`), `digest` (of the id), `email`, `role`, `status`, `expiresAt`, `reissue`, `delivered` (the invitation's digest, the notification and the revision of the last send) and `target` (the Dokploy instance and organization).
- **Destroy.** Destroy removes the invitation, whatever its status, and reads the invitations again: one still listed fails with `InvitationDeleteUnconfirmed`. An invitation already gone counts as removed. Removing an accepted invitation leaves the member in the organization. Manage that member with `Dokploy.Member` and `userId`, or remove it in the dashboard.
- `list` returns nothing, so `alchemy unsafe nuke` never touches invitations.
