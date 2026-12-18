import { randomUUID } from "node:crypto";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { expect } from "@effect/vitest";
import { Effect, Exit, Option, Redacted, Schedule, Schema } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as MountApi from "../../src/api/mount.ts";
import { query } from "../../src/api/operation.ts";
import { Application, Project, type ApplicationProps } from "../../src/index.ts";
import { failureTag, liveTest, TEST_PREFIX } from "./helpers.ts";

const { test } = liveTest();

const rollout = { queueTimeout: "2 minutes", timeout: "2 minutes", settle: "3 seconds" } as const;
const LIVE_TIMEOUT = { timeout: 600_000 };
// One of the test ports `pnpm infra:tunnel` forwards under its own number
// (`infra/lib.sh`), and one no other live file publishes.
const PORT = 30082;
// Unique to the run, so the cleanup below can only ever remove this run's volume.
const VOLUME = `${TEST_PREFIX}mount-data-${randomUUID().slice(0, 8)}`;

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

/** What the run saw of {@link VOLUME}: the only grounds for removing it. */
interface Ownership {
  /** A witnessed listing before the first deploy did not show it. */
  absentBefore: boolean;
  /** The application whose deploy recorded the volume as its `data` mount. */
  applicationId?: string;
  appName?: string;
}

/**
 * What Docker on the Dokploy host shows of {@link VOLUME}. Dokploy answers
 * `[]` when `docker volume ls` fails (`services/docker-volume.ts:23-39`,
 * v0.31.4), and the host keeps the panel's own volumes, so only a listing
 * that names some volume was read from Docker and can show {@link VOLUME}
 * `absent`. An empty one is `unwitnessed`; a failed read fails.
 */
const volumeInventory = DokployDockerVolume.getDockerVolumes({}).pipe(
  query("dockerVolume.getVolumes", Schema.Array(Schema.Struct({ Name: Schema.String }))),
  Effect.map((lines): "listed" | "absent" | "unwitnessed" => {
    if (lines.some((line) => line.Name === VOLUME)) return "listed";
    return lines.length > 0 ? "absent" : "unwitnessed";
  }),
);

/**
 * Remove {@link VOLUME} once, never retried, and only when every check
 * holds: a witnessed listing showed it absent before the first deploy; the stack's
 * destroy succeeded; Dokploy answers that the application that recorded it
 * is gone; and a witnessed container listing shows no container of that
 * application. Only a witnessed volume listing shows it gone, before the
 * remove or after it. Otherwise, or when the remove fails, it stays and
 * the test fails with what to check by hand.
 */
const removeOwnVolume = (owned: Ownership, destroyed: boolean) =>
  Effect.gen(function* () {
    const keep = (why: string) =>
      Effect.die(
        `Kept Docker volume ${VOLUME} on the Dokploy server: ${why}. Check by hand that \`docker ps -a --filter volume=${VOLUME}\` lists nothing and that no other workload needs it, then run \`docker volume rm ${VOLUME}\`.`,
      );
    // A volume listed before the run is not this run's.
    if (!owned.absentBefore) return;
    const seen = Option.getOrElse(yield* Effect.option(volumeInventory), () => "unwitnessed");
    if (seen === "unwitnessed") {
      return yield* keep("Docker's volume listing could not be read, or listed no volume at all");
    }
    if (seen === "absent") return;
    if (!destroyed) return yield* keep("the stack's destroy did not succeed");
    const { applicationId, appName } = owned;
    if (applicationId === undefined || appName === undefined) {
      return yield* keep("no deploy of this run recorded it as the application's mount");
    }
    const gone = yield* ApplicationApi.one(applicationId).pipe(
      Effect.as(false),
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed(true)),
      Effect.orElseSucceed(() => false),
    );
    if (!gone) return yield* keep(`application ${applicationId} may still exist`);
    const unused = yield* DockerApi.serverContainers(DockerApi.LOCAL).pipe(
      Effect.flatMap((listing) =>
        DockerApi.listingWitnessed(DockerApi.LOCAL, listing) &&
        !listing.some((container) => container.name.startsWith(`${appName}.`))
          ? Effect.succeed(true)
          : Effect.fail("in use or not witnessed"),
      ),
      Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
      Effect.orElseSucceed(() => false),
    );
    if (!unused) return yield* keep(`a container of ${appName} may still use it`);
    const removed = yield* DokployDockerVolume.removeDockerVolume({ volumeName: VOLUME }).pipe(
      Retry.none,
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const after = Option.getOrElse(yield* Effect.option(volumeInventory), () => "unwitnessed");
    if (!removed || after !== "absent") {
      return yield* keep("its remove failed, or no witnessed listing shows it gone");
    }
  });

test.provider(
  "mounts a volume and a file, deploys new file content, moves the volume, and keeps it on destroy",
  (stack) => {
    const owned: Ownership = { absentBefore: false };
    return Effect.gen(function* () {
      owned.absentBefore = (yield* volumeInventory) === "absent";
      expect(owned.absentBefore).toBe(true);
      const first = yield* stack.deploy(site(mounts(`${TEST_PREFIX}page-v1`)));
      expect(first.mounts?.map((mount) => mount.key).toSorted()).toEqual(["data", "page"]);
      if (
        first.mounts?.some(
          (mount) => mount.type === "volume" && mount.key === "data" && mount.volumeName === VOLUME,
        )
      ) {
        owned.applicationId = first.applicationId;
        owned.appName = first.appName;
      }
      expect(JSON.stringify(first)).not.toContain(`${TEST_PREFIX}page-v1`);
      expect(yield* DockerApi.volumeListed(VOLUME, DockerApi.LOCAL)).toBe(true);
      yield* answers("/page.txt", `${TEST_PREFIX}page-v1`);
      expect(
        (yield* stack.plan(site(mounts(`${TEST_PREFIX}page-v1`)))).resources.Site?.action,
      ).toBe("noop");

      // New content is written, read back, and deployed.
      const second = yield* stack.deploy(site(mounts(`${TEST_PREFIX}page-v2`)));
      expect(second.deploymentId).not.toBe(first.deploymentId);
      expect(second.rolloutPending).toBe(undefined);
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
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const destroyed = yield* Effect.exit(stack.destroy());
          yield* removeOwnVolume(owned, Exit.isSuccess(destroyed));
        }),
      ),
    );
  },
  LIVE_TIMEOUT,
);
