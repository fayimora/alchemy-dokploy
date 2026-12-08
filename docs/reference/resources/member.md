# `Dokploy.Member`

A person's account and membership in the API key's organization. The resource does one of two things:

- It makes a new account with an email and a first password.
- It takes over a member who already exists, such as one who accepted a [`Dokploy.OrganizationInvitation`](organization-invitation.md).

```ts
yield* Dokploy.Member("Ops", {
  email: "ops@example.com",
  initialPassword: yield* Config.Redacted("OPS_FIRST_PASSWORD"),
  role: "member", // or "admin"
  permissions: { canCreateProjects: true, accessedProjects: [project.projectId] },
});

yield* Dokploy.Member("Lead", { userId: "user-id-from-the-dashboard", role: "admin" }).pipe(
  adopt(true),
);
```

## Props

- `email` must be in lower case, as Dokploy stores it.
- `initialPassword` must be a `Redacted` string of at least 8 characters, with an upper case letter, a lower case letter, a digit, and a symbol.
- A plain string as `initialPassword` makes the declaration die with `MemberInvalidProps`. It does so also when the props are given as an Effect, or the constructor is taken with `yield* Dokploy.Member`. The error never includes the value.
- `role` is `member` or `admin`. Dokploy refuses `owner`, and custom roles need a license.
- `permissions` takes Dokploy's sixteen fields: the `can...` switches, and the `accessedProjects`, `accessedEnvironments`, and `accessedServices` lists.
- Without a license, Dokploy keeps `accessedGitProviders` and `accessedServers` empty. Anything else in them fails with `MemberPermissionsNotAllowed` (reason `licensed`).
- An admin holds every permission. `permissions` on an admin therefore fails with `MemberPermissionsNotAllowed` (reason `admin`).
- A wrong field fails with `MemberInvalidProps`, which names the field.

## The password

- Dokploy uses `initialPassword` once, when it makes the account.
- The person changes the password in the dashboard afterwards. A changed `initialPassword` writes nothing.
- `initialPassword` sits in state as the `Redacted` prop that it is. It is plain text unless the state store encrypts it, so use a state store approved for secrets.
- Attributes, errors, and plans never hold the password.

## Writes

Before the create, the provider reads the organization's members and pending invitations.

- An email that is already a member's fails with `MemberAccountExists` (`where: "organization"`).
- An email with a pending invitation fails with `MemberInvitationPending`, because Dokploy would cancel that invitation. The error names the invitation by a short digest, never by its id.

The provider then records the email in state and sends the create.

- An account that Dokploy already holds in another organization fails with `MemberAccountExists` (`where: "instance"`). Invite that person with `Dokploy.OrganizationInvitation`, and adopt the member once the person accepts.
- When you declare `permissions`, the provider writes all sixteen fields on each change. It writes the fields that you leave out as off or empty.
- A role change uses `organization.updateMemberRole`.
- A read follows each write. A field that the member does not hold fails with `MemberWriteNotApplied`.

### A lost create answer

Dokploy answers the create with the new account's id. When that answer is lost, the deploy fails with `MemberCreateUnconfirmed`. So does every later deploy while an account with that email is in the organization.

The provider never takes the account over by its email, because anyone may have made it. Check the account in the dashboard. Then do one of the following:

- If the account is the one that you wanted, adopt it by `userId`.
- Otherwise remove the account and deploy again.

When the lost create made nothing, the next deploy makes the account.

## Adoption

- A declaration with `userId` takes over that member only with `adopt(true)`. That also applies when it replaces a member that the logical id already had.
- Without `adopt(true)`, the deploy fails before any write.
- A reconcile that reaches a member that the engine did not admit, as in drift repair, fails with `MemberNotAdmitted`.
- The provider writes only `role`, and `permissions` when you declare them. When you leave `permissions` out, the member's permissions are kept.

## What is refused

- The API key's own user fails with `MemberIsCredentialUser`, before any write.
- An owner fails with `MemberIsOwner`, before any write. A deploy can therefore never demote itself or the organization's owner.
- Dokploy Cloud fails with `MemberUnsupported` (reason `cloud`).
- An API key whose role is not owner or admin fails with `MemberUnsupported` (reason `role`).
- A member row whose user or email is no longer the one that state records fails with `MemberOwnershipChanged`, and the provider does not change it.

When a member is removed in the dashboard:

- The next deploy makes a created member again.
- An adopted member fails with `MemberNotFound`.
- Drift repair does not make an account again. It fails with `MemberRepairNeedsDeploy`, and a deploy makes the account.

## Replacement

Another `email`, or a switch between a created and an adopted member, replaces the member. The provider makes a new account, and the old account stays in Dokploy with its membership.

A deploy after a destroy that stopped cannot replace. Another email then fails with `MemberReplacementRefused` and writes nothing. Deploy the recorded email, then change it in a later deploy.

## Attributes

| Attribute | Value |
|---|---|
| `userId` | The account's user id. |
| `memberId` | The membership's id. |
| `email` | The email. |
| `role` | The role. |
| `permissions` | All sixteen fields. |
| `origin` | `created` or `adopted`. |
| `target` | The Dokploy instance and organization. |

No attribute holds a password.

## Destroy

Destroy keeps the account and its membership, and says so in the deploy's output.

- Dokploy's API can only delete the whole account. That delete also removes every organization that the account owns, with its projects.
- Dokploy's API removes a membership only from a dashboard session.

Remove the member, or delete the account, in the dashboard.

## Nuke

`list` returns nothing, so `alchemy unsafe nuke` never touches members.
