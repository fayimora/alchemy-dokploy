# `Dokploy.ProjectTag`

A link that attaches a tag to a project: `Dokploy.ProjectTag("AppTeam", { projectId, tagId })`.

The resource refuses to attach or detach a project ownership marker.

## Existing links

- A link that already exists when no state records it needs `adopt(true)`.
- A link that appears while the provider makes a new link fails the deploy with `ProjectTagLinkExists`.
- When Dokploy refuses the attach and a read finds no link, the deploy fails with `ProjectTagAssignFailed`.

## Replacement

Changing `projectId` or `tagId` replaces the link. The provider makes the new link before it detaches the old link, so a failure leaves the old link in place.

- A replacement never takes over a link that already exists, even with `adopt(true)`. The deploy fails with `ProjectTagLinkExists` and nothing changes.
- The provider never replaces an adopted link. A new pair fails the plan with `ProjectTagReplacementRefused`.
- A replacement can resolve only during the deploy and then name the same pair. That deploy fails with `ProjectTagCleanupPending` before the provider changes the link, whether or not the old link is still attached.

An earlier replacement can stay unfinished, for example because its tag was missing. Its cleanup still detaches the links that state records. Until the cleanup finishes, the deploy fails with `ProjectTagCleanupPending`, before anything changes, for either of these new pairs:

- A pair that is one of the recorded links.
- A pair that is not known until the deploy runs.

To recover, remove the link and deploy. Then declare the link again.

## Destroy

- Removing the resource detaches only its own tag, and only when this resource made the link. An adopted link stays attached.
- After a destroy that did not finish, the next deploy resumes the link that state records.
- If the declaration then names another pair, the deploy fails with `ProjectTagPairChanged` before anything changes. Attaching the new pair would leave the recorded link unmanaged.
- Finish the destroy, or restore the pair, before you change it.

## Nuke

Nuke never lists links.
