import * as Dokploy from "@distilled.cloud/dokploy";
import { expect } from "@effect/vitest";
import { Effect, Redacted, Schedule } from "effect";
import * as DockerApi from "../../src/api/docker.ts";
import * as MountApi from "../../src/api/mount.ts";
import { Application, Project, type ApplicationProps } from "../../src/index.ts";
import { failureTag, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const LIVE_TIMEOUT = { timeout: 600_000 };
const PORT = 30086;
const VOLUME = `${TEST_PREFIX}mount-data`;

/** The body `GET http://127.0.0.1:<port><path>` answers with once it holds `text`, within a minute. */
const answers = (path: string, text: string) =>
  Effect.tryPromise(async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.text();
  }).pipe(
    Effect.flatMap((body) => (body.includes(text) ? Effect.succeed(body) : Effect.fail(body))),
    Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 }),
  );

/** nginx serving a managed file and a named volume under its web root. */
const site = (mounts: ApplicationProps["mounts"]) =>
  Effect.gen(function* () {
    const project = yield* Project("MountProject", { name: `${TEST_PREFIX}mount-project` });
    return yield* Application("Site", {
      environmentId: project.defaultEnvironmentId,
      name: `${TEST_PREFIX}app-mounts`,
      source: { type: "docker", image: "nginx:1.27-alpine" },
      ports: [{ published: PORT, target: 80 }],
      mounts,
      rollout,
    });
  });

const mounts = (content: string, mountPath = "/usr/share/nginx/html/data") =>
  ({
    data: { type: "volume", mountPath, volumeName: VOLUME },
    page: {
      type: "file",
      mountPath: "/usr/share/nginx/html/page.txt",
      content: Redacted.make(content),
    },
  }) satisfies ApplicationProps["mounts"];

test.provider(
  "mounts a volume and a file, changes the file in place, moves the volume, and keeps it on destroy",
  (stack) =>
    Effect.gen(function* () {
      const first = yield* stack.deploy(site(mounts(`${TEST_PREFIX}page-v1`)));
      expect(first.mounts?.map((mount) => mount.key).toSorted()).toEqual(["data", "page"]);
      expect(JSON.stringify(first)).not.toContain(`${TEST_PREFIX}page-v1`);
      yield* answers("/page.txt", `${TEST_PREFIX}page-v1`);
      expect(
        (yield* stack.plan(site(mounts(`${TEST_PREFIX}page-v1`)))).resources.Site?.action,
      ).toBe("noop");

      // New content reaches the running container with no deploy.
      const second = yield* stack.deploy(site(mounts(`${TEST_PREFIX}page-v2`)));
      expect(second.deploymentId).toBe(first.deploymentId);
      yield* answers("/page.txt", `${TEST_PREFIX}page-v2`);
      const page = second.mounts!.find((mount) => mount.key === "page")!;
      expect(Redacted.value(yield* MountApi.readFileContent(page.mountId))).toBe(
        `${TEST_PREFIX}page-v2`,
      );

      // A moved volume deploys, on the same volume.
      const moved = yield* stack.deploy(
        site(mounts(`${TEST_PREFIX}page-v2`, "/usr/share/nginx/html/moved")),
      );
      expect(moved.deploymentId).not.toBe(second.deploymentId);
      expect(moved.mounts?.find((mount) => mount.key === "data")).toMatchObject({
        volumeName: VOLUME,
        mountPath: "/usr/share/nginx/html/moved",
      });

      // Another volume for the key is refused before anything is written.
      const renamed = {
        ...mounts(`${TEST_PREFIX}page-v2`),
        data: {
          type: "volume",
          mountPath: "/usr/share/nginx/html/data",
          volumeName: `${VOLUME}-2`,
        },
      } satisfies ApplicationProps["mounts"];
      expect(yield* failureTag(stack.deploy(site(renamed)))).toBe(
        "Dokploy.ApplicationMountChanged",
      );

      yield* stack.destroy();
      expect(yield* DockerApi.volumeListed(VOLUME, DockerApi.LOCAL)).toBe(true);
      yield* Dokploy.dockerVolume
        .removeDockerVolume({ volumeName: VOLUME })
        .pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 30 }), Effect.ignore);
    }),
  LIVE_TIMEOUT,
);
