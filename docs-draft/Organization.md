### `Dokploy.Organization`

An organization that the API key's user creates and then owns. The stack manages its name, logo and default role. The stack's key acts in its own organization, so it cannot see the projects, members, keys or channels inside the new one.

```ts
const staging = yield* Dokploy.Organization("Staging", {
  name: "Staging",
  logo: "https://example.com/logo.png", // optional; left out, the logo is left as it is
  defaultRole: "member", // optional: "member", "admin" or null
});

// An organization the key's user belongs to, read without being managed.
const other = Dokploy.Organization.lookup({ organizationId: "Abc123" });
```

- **Props.** `name` is required and may repeat. `logo` is an `http` or `https` URL without user info, or a `data:image/` URL as the dashboard uploads it; `""` clears it, and a logo left out is left as it is. `defaultRole` is the role Dokploy gives an account that joins through SSO or SCIM; `null` resets it, which Dokploy reads as `member`, and a default role left out is left as it is. `owner` and custom roles fail with `OrganizationRoleNotAllowed`, since Dokploy refuses `owner` and a custom role needs a license.
- **URLs.** A logo URL with user info fails with `OrganizationInvalidProps` before the plan shows the props. While some props wait on another resource, the declaration checks the logo already known, a `Config`'s value included, and dies with `OrganizationInvalidProps` before the plan can print it.
- **Writes.** A create sends a random token as the name, after the token is in state. Dokploy answers the create with the organization's id, which goes into state before a full write sends the declared name, and the logo and default role when declared. A read follows, and a declared field the organization does not hold fails with `OrganizationWriteNotApplied`. If the create's answer is lost, the organization is found by that token in the organizations of the key's user, never by its name. Two matches fail with `OrganizationOwnershipAmbiguous`. No match fails with `OrganizationCreateUnconfirmed`, and the next deploy looks for the same token before it creates again. A create that lands after a retry made its own leaves a second organization named with the token; delete it in the dashboard. Attributes record `createdBy`, `answered` or `recovered`, to say which way the create was confirmed.
- **Ownership.** Each write first reads the organization. It must still be owned by the API key's user, and the key must act as the user that created it, or the deploy fails with `OrganizationOwnerChanged` and changes nothing. A key of another user, such as another admin's key for the same organization, cannot see the organization, and the provider never reads that as a deletion. A write never names the organization the API key acts in (`OrganizationIsCredentialScope`).
- **Drift.** Drift detection reads the name, logo and default role, so a change in the dashboard shows as drift, and repair or the next deploy writes the declared values back. An organization deleted outside the stack, or one the key's user no longer belongs to, is made again by the next deploy. Drift repair does not make it again, since it cannot record the token first. It fails with `OrganizationRepairNeedsDeploy`, and a deploy makes it.
- **What is refused.** Dokploy Cloud, and an API key that is not an owner's or an admin's, fail with `OrganizationUnsupported` (reasons `cloud` and `role`). An existing organization cannot be adopted: an `organizationId` prop fails with `OrganizationUnsupported` (reason `adoption`). Use `Dokploy.Organization.lookup({ organizationId })` to read one. It finds only an organization the key's user belongs to.
- **Attributes.** `organizationId`, `slug`, `name`, `logo`, `defaultRole`, `ownerId`, `target` (the Dokploy instance and the organization the key acts in, never the new one) and `createdBy` (absent for a lookup).
- **Destroy.** Destroy never deletes the organization. It only drops it from state. Dokploy's delete removes the rows of everything inside an organization but skips its own clean-up, so containers, Traefik files and schedules keep running, and the stack's key cannot see inside the organization to prove it empty. Delete it in the dashboard when it holds nothing. While it exists, the key's user owns at least two organizations, so Dokploy no longer refuses to delete the organization the key acts in as the user's last one.
- For `alchemy unsafe nuke`, `list` returns nothing: an organization holds no ownership marker, so leak scans cannot find organizations.

Errors to add to the list: an organization has its own: `OrganizationInvalidProps`, `OrganizationUnsupported`, `OrganizationRoleNotAllowed`, `OrganizationOwnershipAmbiguous`, `OrganizationOwnerChanged`, `OrganizationCreateUnconfirmed`, `OrganizationWriteNotApplied`, `OrganizationRepairNeedsDeploy`, `OrganizationRenameUnsupported` and `OrganizationTypeChanged`, with `OrganizationIsCredentialScope` and `OrganizationNotJoined` from the API layer.
