import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployMounts from "@distilled.cloud/dokploy/mounts";
import { expect } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { missingApplication } from "../../src/api/application.ts";
import * as MountApi from "../../src/api/mount.ts";
import { mutation } from "../../src/api/operation.ts";
import * as PreviewApi from "../../src/api/previewDeployment.ts";
import { withUnlisted } from "../../src/api/sdkGaps.ts";
import {
  Application,
  deployPreview,
  Project,
  type ApplicationAttributes,
} from "../../src/index.ts";
import { failure, liveTest, since032, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;

/** A whoami application, whose previews run other tags of its image. */
const web = () =>
  Effect.gen(function* () {
    const project = yield* Project("PreviewProject", { name: `${TEST_PREFIX}preview-project` });
    return yield* Application("Web", {
      name: `${TEST_PREFIX}preview-web`,
      environmentId: project.defaultEnvironmentId,
      source: { type: "docker", image: "traefik/whoami:v1.11" },
      rollout,
    });
  });

/** Turn the application's isolated volumes on or off, as the dashboard's switch does. */
const isolate = (applicationId: string, previewIsolatedVolumes: boolean) =>
  DokployApplication.updateApplication(
    withUnlisted({ applicationId }, { previewIsolatedVolumes }),
  ).pipe(mutation("application.update", Schema.Unknown, missingApplication(applicationId)));

test.provider(
  "deploys and updates a preview of a tag, protects shared data, and loses it with the application",
  (stack) =>
    Effect.gen(function* () {
      const app = (yield* stack.deploy(web())) as ApplicationAttributes;
      if (!(yield* since032)) {
        expect(yield* failure(deployPreview(app, { tag: "v1.10" }))).toMatchObject({
          _tag: "Dokploy.DokployReleaseRequired",
          feature: "deployPreview",
        });
        yield* stack.destroy();
        return;
      }
      const first = yield* deployPreview(app, { tag: "v1.10" });
      expect(first.url).toMatch(/^https?:\/\/preview-/);
      expect(first.deployment.finishedAt).not.toBeNull();
      const again = yield* deployPreview(app, { tag: "v1.10" });
      expect(again.previewDeploymentId).toBe(first.previewDeploymentId);
      expect(again.deployment.deploymentId).not.toBe(first.deployment.deploymentId);
      expect(yield* PreviewApi.all(app.applicationId)).toEqual([
        {
          previewDeploymentId: first.previewDeploymentId,
          branch: null,
          imageTag: "v1.10",
          pullRequestId: null,
        },
      ]);

      // An image that does not exist fails the preview, and says so.
      expect(yield* failure(deployPreview(app, { tag: "alchemy-test-none" }))).toMatchObject({
        _tag: "Dokploy.PreviewFailed",
        status: "error",
      });
      expect(yield* failure(deployPreview(app, { branch: "main" }))).toMatchObject({
        _tag: "Dokploy.PreviewSourceMismatch",
        needs: "tag",
      });

      // With a host directory and isolation off, as on an application made
      // before v0.32.0, nothing is sent. The application is not deployed
      // again, so nothing ever mounts the directory.
      const { mountId } = yield* DokployMounts.createMount({
        serviceId: app.applicationId,
        serviceType: "application",
        type: "bind",
        hostPath: `/tmp/${TEST_PREFIX}preview-never-mounted`,
        mountPath: "/data",
      }).pipe(mutation("mounts.create", Schema.Struct({ mountId: Schema.String })));
      yield* isolate(app.applicationId, false);
      const before = yield* PreviewApi.deployments(first.previewDeploymentId);
      expect(yield* failure(deployPreview(app, { tag: "v1.10" }))).toMatchObject({
        _tag: "Dokploy.PreviewDataAtRisk",
        mountPaths: ["/data"],
      });
      expect(yield* PreviewApi.deployments(first.previewDeploymentId)).toEqual(before);
      yield* MountApi.remove(mountId);
      yield* isolate(app.applicationId, true);
      yield* deployPreview(app, { tag: "v1.10" });

      // Dokploy removes the previews with the application.
      yield* stack.destroy();
      expect(yield* failure(PreviewApi.deployments(first.previewDeploymentId))).toMatchObject({
        _tag: "Dokploy.PreviewNotFound",
      });
    }),
  { timeout: 900_000 },
);
