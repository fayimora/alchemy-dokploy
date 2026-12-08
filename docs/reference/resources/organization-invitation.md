# `Dokploy.OrganizationInvitation`

An invitation to join the API key's organization. Dokploy can send it by email through one of the organization's email or Resend notifications.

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

## Props

- `email` must be in lower case, as Dokploy stores it.
- `role` is `member` or `admin`.
- `sendWith` names an email or Resend notification of the organization. Another channel fails with `InvitationChannelNotEmail`. A missing notification fails with `InvitationChannelNotFound`. Both failures come before the invitation is made.
- A wrong field fails with `InvitationInvalidProps`, which names the field.

`deliveryRevision` and `reissue` are whole numbers that default to 0 and only go up.

- A lower value fails with `InvitationRevisionLowered` before any write. So does a value that you leave out after a raise. Going back would send or invite again.
- The same failure applies when the deploy is planned, and when a replacement is admitted.
- Each value counts against the last value that a deploy accepted. A `deliveryRevision` that you raised without `sendWith` therefore cannot go back either.

## The link is a secret

The invitation's id is the token of its link. Whoever holds the link can join the organization.

- `invitationId` and `link` are `Redacted` attributes.
- State holds them in plain text unless the state store encrypts it.
- Errors and plans name an invitation by a short digest of its id, never by the id.
- Every owner and admin of the organization can read the links in the dashboard.
- On a licensed instance, Dokploy writes invitation ids to its own audit log.

## Writes

Before it invites, the provider reads the organization's members and invitations.

- An email that is already a member's fails with `AlreadyMember`.
- An email with a pending invitation that was made outside the stack fails with `InvitationAlreadyPending`. The provider never takes that invitation over.

The provider then records the email and role in state, and invites. Dokploy answers with the invitation, and the provider records its id in state at once.

## Delivery

With `sendWith`, the provider asks Dokploy to send the invitation through that notification. It records the invitation, the notification, and the revision that it sent.

- The provider sends again only for a new invitation, another `sendWith`, or a raised `deliveryRevision`.
- The provider sends only while the invitation is pending and has not expired.
- A failed send fails with `InvitationNotDelivered` (reason `failed`). The error leaves out the mail server's message, which can hold credentials. The invitation stays pending, and the next deploy sends again.
- A deploy that is interrupted during a send may send twice.

## Status

`status` is `pending`, `accepted`, `rejected`, or `canceled`, as Dokploy reports it. It is `revoked` when the invitation was removed outside the stack.

- An accepted invitation is done. Adopt the new member with [`Dokploy.Member`](member.md) and `userId`.
- The provider never makes a rejected, canceled, or revoked invitation again by itself. A delivery that is due fails with `InvitationNotDelivered`, which names the status.
- Dokploy cancels a pending invitation when `Dokploy.Member` makes an account for the same email.

## Expiry and reissue

- An invitation lasts 48 hours. `expiresAt` says when it ends.
- Dokploy keeps listing an expired invitation as pending.
- The provider does not renew an expired invitation by itself. A delivery that is due fails with `InvitationNotDelivered` (reason `expired`).
- Raise `reissue` to remove the invitation and make a new one with a new link. The provider delivers the new invitation when `sendWith` is set.
- Raising `reissue` also works for a revoked, rejected, or canceled invitation.

## A lost invite answer

When the answer to the invite is lost, the deploy fails with `InvitationCreateUnconfirmed`. So do later deploys. So does destroy while a pending invitation for the email exists.

- The provider never takes over, sends, or removes an invitation that it found by its email, because anyone may have made it.
- A missing invitation does not show that none was made. It may have been made and then revoked or rejected.

To recover:

1. Remove any pending invitation for the email in the dashboard.
2. Raise `reissue` to invite again.

When Dokploy's answer refused the invite, Dokploy made nothing. The next deploy invites, and destroy finishes without looking for an invitation by email.

## Replacement

Another `email` or `role` replaces the invitation.

- For the same email, the provider removes the old invitation first, because Dokploy allows one pending invitation per email.
- The provider checks `sendWith` when the deploy is planned, and again before that removal. A channel that cannot deliver therefore leaves the old invitation in place.
- Drift repair does not invite again. It fails with `InvitationRepairNeedsDeploy`.

These replacements fail:

- `InvitationReplacementWithdrawn`. A replacement did not finish, and the declaration goes back to the old invitation's email, role, and `reissue`. The deploy removes nothing. Declare the replacement again to finish it, or raise `reissue` for a new invitation.
- `InvitationIdentityUnresolved`. The email or role comes from a resource that the same deploy changes. The value is not known when the deploy is planned, and may be the same one. The deploy fails before anything is removed or invited. Deploy that resource first, or declare the value literally.
- `InvitationReplacementRefused`. A deploy after a destroy that stopped cannot replace, so another email or role writes nothing.

## What is refused

- Dokploy Cloud fails with `InvitationUnsupported` (reason `cloud`).
- An API key whose role is not owner or admin fails with `InvitationUnsupported` (reason `role`).
- You cannot adopt an existing invitation.

## Attributes

| Attribute | Value |
|---|---|
| `invitationId` | The invitation's id, as a `Redacted` value. |
| `link` | The link, as a `Redacted` value. |
| `digest` | A digest of the id. |
| `email` | The email. |
| `role` | The role. |
| `status` | The status. |
| `expiresAt` | When the invitation ends. |
| `reissue` | The `reissue` value. |
| `deliveryRevision` | The last value that a deploy accepted. |
| `delivered` | The invitation's digest, the notification, and the revision of the last send. |
| `target` | The Dokploy instance and organization. |

## Destroy

- Destroy removes the invitation, whatever its status, and reads the invitations again. An invitation that is still listed fails with `InvitationDeleteUnconfirmed`.
- An invitation that is already gone counts as removed.
- Removing an accepted invitation leaves the member in the organization. Manage that member with `Dokploy.Member` and `userId`, or remove the member in the dashboard.

## Nuke

`list` returns nothing, so `alchemy unsafe nuke` never touches invitations.
