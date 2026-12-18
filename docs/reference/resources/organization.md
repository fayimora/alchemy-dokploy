# `Dokploy.Organization`

An organization that the API key's user creates and then owns. The stack manages its name, logo, and default role.

The stack's key acts in its own organization. It cannot see the projects, members, keys, or channels inside the new organization.

```ts
const staging = yield* Dokploy.Organization("Staging", {
  name: "Staging",
  logo: "https://example.com/logo.png", // optional; left out, the logo is left as it is
  defaultRole: "member", // optional: "member", "admin" or null
});

// An organization the key's user belongs to, read without being managed.
const other = Dokploy.Organization.lookup({ organizationId: "Abc123" });
```

## Props

- `name` is required and may repeat.
- `logo` is an `http` or `https` URL without user info, or a `data:image/` URL as the dashboard uploads it. `""` clears the logo. When you leave `logo` out, the provider leaves the logo unchanged.
- `defaultRole` is the role that Dokploy gives an account that joins through SSO or SCIM. `null` resets it, which Dokploy reads as `member`. When you leave `defaultRole` out, the provider leaves it unchanged.
- `owner` and custom roles fail with `OrganizationRoleNotAllowed`. Dokploy refuses `owner`, and a custom role needs a license.

## URLs

- A logo URL with user info fails with `OrganizationInvalidProps` before the plan shows the props.
- While some props wait on another resource, the declaration checks a logo that is already known, a `Config`'s value included. It dies with `OrganizationInvalidProps` before the plan can print the logo.
- A logo that was saved in the dashboard may be one that a write would refuse, such as a URL with user info. It shows as hidden text in attributes, drift, and lookups, and stays unchanged in Dokploy.

## Writes

A create runs these steps:

1. The provider records a random token and the API key's user in state.
2. It sends the create with the token as the name.
3. Dokploy answers with the organization's id. The provider records the id in state.
4. It sends a full write with the declared name, and with the logo and default role when you declare them.
5. It reads the organization. A declared field that the organization does not hold fails with `OrganizationWriteNotApplied`.

`createdBy` in the attributes is `answered` or `recovered`. It says which way the create was confirmed.

### A lost create answer

If the create's answer is lost, the provider finds the organization by that token in the organizations of the key's user, never by its name.

- Only the user that sent the create looks for the organization or sends the create again. A key of another user fails with `OrganizationOwnerChanged` before any request names an organization, because that key cannot see what the first user made.
- Before the id of a found organization goes into state, the key's user must own the organization. The organization must not be the one that the key acts in.
- Two matches fail with `OrganizationOwnershipAmbiguous`.
- No match fails with `OrganizationCreateUnconfirmed`. The next deploy looks for the same token before it creates again.
- A create that lands after a retry made its own organization leaves a second organization that is named with the token. Delete it in the dashboard.

## Ownership

- Each write first reads the organization. The API key's user must still own it, and the key must act as the user that created it. Otherwise the deploy fails with `OrganizationOwnerChanged` and changes nothing.
- A key of another user, such as another admin's key for the same organization, cannot see the organization. The provider never reads that as a deletion.
- A write never names the organization that the API key acts in. Such a write fails with `OrganizationIsCredentialScope`.

## Drift

- Drift detection reads the name, logo, and default role. A change in the dashboard shows as drift, and repair or the next deploy writes the declared values back.
- The provider never makes an organization again in place of one that no longer answers.
- Dokploy answers the same way for an organization that was deleted outside the stack and for one that the key's user no longer belongs to. A deploy, drift detection, and repair therefore fail with `OrganizationNotReachable` and write nothing.

After `OrganizationNotReachable`, check the organization in the dashboard. If it was deleted, do the following:

1. Destroy the resource, which only forgets it.
2. Declare it again to make a new, empty organization.

The old organization's keys stay unusable.

## What is refused

These cases fail with `OrganizationUnsupported`:

- Dokploy Cloud (reason `cloud`).
- On v0.31.4, a key without the owner or admin role in its organization. The reason is `role`.
- Starting with v0.31.5, a new organization requires the instance owner's key. The reason is `instanceOwner`. This check does not block recovery of a lost create or updates to an organization the user still owns.
- An `organizationId` prop (reason `adoption`). You cannot adopt an existing organization.

To read an existing organization, use `Dokploy.Organization.lookup({ organizationId })`. It finds only an organization that the key's user belongs to.

## Attributes

| Attribute | Value |
|---|---|
| `organizationId` | The organization's id. |
| `slug` | The organization's slug. |
| `name` | The name. |
| `logo` | The logo. |
| `defaultRole` | The default role. |
| `ownerId` | The owner's user id. |
| `target` | The Dokploy instance and the organization that the key acts in, never the new organization. |
| `createdBy` | `answered` or `recovered`. Absent for a lookup. |

## Destroy

Destroy never deletes the organization. It only drops the organization from state.

- Dokploy's delete removes the rows of everything inside an organization but skips its own cleanup. Containers, Traefik files, and schedules keep running.
- The stack's key cannot see inside the organization to prove that it is empty.
- Delete the organization in the dashboard when it holds nothing.

Owning the new organization has a side effect:

- The key's user owns the new organization.
- Dokploy refuses to delete the last organization that a user owns. If that user already owned an organization, owning a second one lifts that refusal for the first. An example is the organization that an owner's key acts in.
- On v0.31.4, an admin's key may act in an organization that its user does not own. The new organization may then be the only one that the user owns.

## Nuke

For `alchemy unsafe nuke`, `list` returns nothing. An organization holds no ownership marker, so leak scans cannot find organizations.
