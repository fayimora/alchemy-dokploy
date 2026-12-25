# Preview action

`deployPreview` deploys a preview of a [`Dokploy.Application`](resources/application.md) that a stack deployed. A preview is a second copy of the application, built from another Git branch or run from another image tag, with an address of its own. Call the action from a script, such as a CI job. Deploy never calls it.

The action needs Dokploy v0.32.0 or later. On an earlier release, it fails with `DokployReleaseRequired` and sends nothing.

```ts
const preview = yield* Dokploy.deployPreview(web, { branch: "feature/login" });
yield* Effect.log(`${preview.url} (deployment ${preview.deployment.deploymentId})`);
```

`web` is the application's resolved attributes, not what `yield* Dokploy.Application(...)` gives inside the stack. [Pass resolved attributes](backup-actions.md#pass-resolved-attributes) shows how a script reads them from the state store.

## Options

Give exactly one of `branch` and `tag`.

| Option | Use |
|---|---|
| `branch` | The branch to build, for an application with a Git source. |
| `tag` | The tag to run, for an application with a Docker image. Leave out the image name. |
| `timeout` | How long the whole action can take. The default is 10 minutes, and the maximum is 1 hour. |

Dokploy keeps one preview for each branch or tag. When you run the action again with the same branch or tag, it updates that preview. A preview that a pull request made on the same branch is another preview, and the action does not change it.

## Result

| Field | Value |
|---|---|
| `previewDeploymentId` | The preview's id. |
| `url` | The preview's address, or `null` if it has no domain. |
| `deployment` | The `deploymentId` and `finishedAt` of the deployment that Dokploy reported as done. |

A done deployment means that Dokploy built the image and updated the preview's service. It does not mean that the program in the preview answers. Check the address if you need to know that.

A preview does not get the application's env or its published ports. Set the env, the domain, and the limit of previews in the application's preview settings in the dashboard.

## Your data

A preview can mount the same volumes and host directories as the application. A program under test could then change or delete production data. The setting **Isolated volumes** prevents that: each preview gets its own empty volumes and no host directory.

Dokploy v0.32.0 turns the setting on for new applications. It leaves the setting off for every application that existed before the upgrade. If the setting is off and the application has a volume or a bind mount, the action fails with `PreviewDataAtRisk` and sends nothing. To turn the setting on:

1. Open the application in the dashboard.
2. Open its preview settings.
3. Turn on **Isolated volumes** and save.

The action checks the setting and the mounts right before it sends the request. Dokploy reads both again when it runs the queued deploy. If someone turns the setting off or adds a mount in between, the preview can still mount the application's data.

The action does not check for other ways to reach production data. For example, a database URL in the preview env still points to the database that it names.

## Checks before the request

The action sends nothing unless all of these conditions hold:

- The credentials reach the instance and organization that the attributes record.
- The stack owns the application. The action refuses an application whose adoption is not finished (`claimed: false`) with `ApplicationOwnershipChanged`.
- The application still has the recorded marker and app name. Otherwise the action fails with `ApplicationOwnershipChanged`.
- The application is still in the recorded organization, project, and environment. Otherwise it fails with `ApplicationNotInOrganization` or `ApplicationNotInEnvironment`.
- The application still runs where recorded. Otherwise it fails with `ApplicationNotOnServer`, or with `WorkloadServerUnusable` if the remote server has another Swarm node.
- The source fits the option. A tag for a Git source, a branch for a Docker image, or an application from an uploaded archive fails with `PreviewSourceMismatch`.
- No deploy of the same preview is queued or running. The action waits for such a deploy to end.

## Errors after the request

The action sends the request once and never sends it again, because a second request would deploy again.

| Error | Cause |
|---|---|
| `PreviewLimitReached` | The application has as many previews as its limit allows. Remove a preview or raise the limit in the dashboard. |
| `PreviewBeingCreated` | Another request is still making the same preview. Run the action again later. |
| `PreviewFailed` | The deployment ended in `error` or `cancelled`. The error names the deployment and holds none of the build output. Read the log in the dashboard. |
| `PreviewTimedOut` | The time ran out while the deploy was queued or running. It may still finish. |
| `PreviewUnconfirmed` | No answer arrived, or not before the time ran out (reason `lost`), or another deploy of the same preview was queued or started at the same time (reason `competing`). In the first case, the action looks for the preview by its branch or tag, for at most 10 more seconds. The message says whether the preview exists, and what is still unknown. With reason `unattributed`, a deployment of the preview ended, but until the time ran out the action could not read Dokploy's queue, or the queue still held a deploy of that preview. The deployment can then be another caller's. |
| `PreviewNotFound` | Someone removed the preview while it was deploying. |

## Previews stay until you remove them

Dokploy does not remove these previews by itself, not even when the branch or the tag is deleted. Each one counts toward the preview limit. Remove a preview in the dashboard when you no longer need it. Dokploy then also removes its isolated volumes.

When Alchemy destroys an application that it created, Dokploy removes the application's previews first. Destroy keeps an adopted application, and its previews stay too.

## Previews during a deploy

Dokploy puts previews and deploys of an application in one queue, and a preview's job names the application. A deploy of the stack therefore waits for a preview that is already queued.

Within one process, a preview and a deploy of the same application wait for each other, and so do two previews of it. Another process or the dashboard does not wait. A preview started there while the stack deploys the application makes that deploy fail with `DeploymentAmbiguous`, so do not run both at the same time. If another deploy of the same preview is queued or runs beside the action's own, the action cannot tell the two apart, and it fails with `PreviewUnconfirmed` (reason `competing`).
