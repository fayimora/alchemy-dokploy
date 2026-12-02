### `Dokploy.Member`

A person's account and membership in the API key's organization. The resource either makes a new account with an email and a first password, or takes over a member who already exists, such as one who accepted an `OrganizationInvitation`.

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

- **Props.** `email` must be in lower case, as Dokploy stores it. `initialPassword` must be a `Redacted` string of at least 8 characters with an upper and a lower case letter, a digit and a symbol. A plain string makes the declaration die with `MemberInvalidProps`, also when the props are given as an Effect or the constructor is taken with `yield* Dokploy.Member`, and the error never includes the value. `role` is `member` or `admin`. Dokploy refuses `owner`, and custom roles need a license. `permissions` takes Dokploy's sixteen fields: the `can...` switches and the `accessedProjects`, `accessedEnvironments` and `accessedServices` lists. Without a license Dokploy keeps `accessedGitProviders` and `accessedServers` empty, so anything else in them fails with `MemberPermissionsNotAllowed` (reason `licensed`). An admin holds every permission, so `permissions` on an admin fails the same way (reason `admin`). A wrong field fails with `MemberInvalidProps` naming it.
- **The password.** Dokploy uses `initialPassword` once, when it makes the account. The person changes the password in the dashboard afterwards, and a changed `initialPassword` writes nothing. It sits in state as the `Redacted` prop it is, in plain text unless the state store encrypts it, so use a state store approved for secrets. Attributes, errors and plans never hold it.
- **Writes.** Before the create, the provider reads the organization's members and pending invitations. An email that is already a member's fails with `MemberAccountExists` (`where: "organization"`). An email with a pending invitation fails with `MemberInvitationPending`, because Dokploy would cancel that invitation; the error names the invitation by a short digest, never by its id. The provider puts the email in state, then sends the create. An account Dokploy already holds in another organization fails with `MemberAccountExists` (`where: "instance"`): invite that person with `OrganizationInvitation` and adopt the member once they accept. When the permissions are declared, all sixteen fields are written on each change, the ones left out as off or empty. A role change uses `organization.updateMemberRole`. A read follows each write, and a field the member does not hold fails with `MemberWriteNotApplied`.
- **A lost create answer.** Dokploy answers the create with the new account's id. When that answer is lost, the deploy fails with `MemberCreateUnconfirmed`, and so does every later deploy while an account with that email is in the organization. The provider never takes the account over by its email, since anyone may have made it. Check the account in the dashboard. Adopt it by `userId` if it is the one you wanted, or remove it and deploy again. When the lost create made nothing, the next deploy makes the account.
- **Adoption.** A declaration with `userId` takes over that member only with `adopt(true)`. Only `role`, and `permissions` when declared, are written. The member's permissions are kept when `permissions` is left out.
- **What is refused.** The API key's own user fails with `MemberIsCredentialUser` and an owner with `MemberIsOwner`, both before any write, so a deploy can never demote itself or the organization's owner. Dokploy Cloud fails with `MemberUnsupported` (reason `cloud`), and an API key whose role is not owner or admin with reason `role`. A member row whose user or email is no longer the one state records fails with `MemberOwnershipChanged` and is not changed. A created member that was removed in the dashboard is made again by the next deploy; an adopted one fails with `MemberNotFound`. Drift repair does not make an account again: it fails with `MemberRepairNeedsDeploy`, and a deploy makes it.
- **Replacement.** Another `email`, or a switch between a created and an adopted member, replaces the member. A new account is made and the old one stays in Dokploy, with its membership. A deploy after a destroy that stopped cannot replace, so another email fails with `MemberReplacementRefused` and writes nothing: deploy the recorded email, then change it in a later deploy.
- **Attributes.** `userId`, `memberId`, `email`, `role`, `permissions` (all sixteen fields), `origin` (`created` or `adopted`) and `target` (the Dokploy instance and organization). No password.
- **Destroy.** Destroy keeps the account and its membership and says so in the deploy's output. Dokploy's API can only delete the whole account, which also deletes every organization the account owns with its projects, and it removes a membership only from a dashboard session. Remove the member in the dashboard if it should go.
- `list` returns nothing, so `alchemy unsafe nuke` never touches members.
