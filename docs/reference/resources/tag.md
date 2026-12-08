# `Dokploy.Tag`

A tag. A tag name is unique in the organization.

## Adoption

- To deploy over an existing tag, declare the tag with `adopt(true)`.
- Until its first deploy succeeds, an adopted tag is a candidate, with `claimed: false`.
- The provider claims and changes a candidate only while the declaration still names it.
- If the declared name changes first, the deploy fails with `TagAdoptionWithdrawn` and leaves the tag unchanged.
- If someone renames the tag in Dokploy first, the deploy fails with `TagChangedDuringAdoption` and leaves the tag unchanged.
- Destroy never deletes an adopted tag.

## Replacement

- When a tag is removed outside the stack, the next deploy replaces it with a new tag. Alchemy replans every resource that uses the old tag id.
- The provider never replaces an adopted tag. The plan fails with `TagReplacementRefused`. Make the change by hand in the dashboard.
- A replacement never takes over an existing tag by its name.
