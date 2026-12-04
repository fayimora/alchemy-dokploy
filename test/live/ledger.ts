import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Schedule, Schema } from "effect";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DockerApi from "../../src/api/docker.ts";
import { mutation, query } from "../../src/api/operation.ts";
import * as ProjectApi from "../../src/api/project.ts";
import { SERVICE_BUNDLE_LABEL } from "../../src/internal/ServiceBundle.ts";
import { markerLabel } from "../../src/internal/WorkloadMarker.ts";
import { isTestName } from "./testRows.ts";

// What a live fixture builds, kept in a file outside the repository so a
// later run can remove it when the one that built it died, and how it is
// removed: never anything the file names but no longer is the fixture's.

/** Where live tests list what their fixtures build. */
export const LEDGER_DIR = join(homedir(), ".local/state/alchemy-dokploy/fixtures");

/** The instance a ledger was written for, as the target record names it. */
export interface LedgerTarget {
  readonly origin: string;
  readonly organizationId: string;
  readonly marker: string;
}

/** An application a fixture deployed, and where it was when its upload was recorded. */
export interface LedgerApplication {
  readonly applicationId: string;
  readonly appName: string;
  readonly projectId: string;
  readonly environmentId: string;
  /** The Service marker label the application carried then. */
  readonly marker: string;
}

/** What a live fixture builds on one target. It holds no secret. */
interface Ledger {
  readonly target: LedgerTarget;
  readonly applications: ReadonlyArray<LedgerApplication>;
  /** The bundle label of each upload, recorded before it was sent. */
  readonly bundles: ReadonlyArray<string>;
}

/** A ledger file a live test keeps up to date while its fixture builds. */
export interface FixtureLedger {
  readonly path: string;
  /** Add applications and bundle labels; the file is replaced at once when that changes it. */
  readonly add: (entries: {
    readonly applications?: ReadonlyArray<LedgerApplication>;
    readonly bundles?: ReadonlyArray<string>;
  }) => void;
}

/** Replace the file at `path` with `text`, mode 0600, so a kill leaves the old file or the new one. */
const replaceFile = (path: string, text: string) => {
  const sibling = `${path}.${process.pid}.tmp`;
  writeFileSync(sibling, text, { mode: 0o600 });
  chmodSync(sibling, 0o600);
  renameSync(sibling, path);
};

/**
 * Write the ledger `name` in `dir` for `target`, empty, before the
 * fixture builds anything.
 */
export const createLedger = (dir: string, name: string, target: LedgerTarget): FixtureLedger => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${name}.json`);
  let ledger: Ledger = { target, applications: [], bundles: [] };
  let written = JSON.stringify(ledger, null, 2);
  replaceFile(path, written);
  return {
    path,
    add: (entries) => {
      const known = new Set(ledger.applications.map((entry) => entry.applicationId));
      ledger = {
        target,
        applications: [
          ...ledger.applications,
          ...(entries.applications ?? []).filter((entry) => !known.has(entry.applicationId)),
        ],
        bundles: [...new Set([...ledger.bundles, ...(entries.bundles ?? [])])],
      };
      const text = JSON.stringify(ledger, null, 2);
      if (text === written) return;
      replaceFile(path, text);
      written = text;
    },
  };
};

const LedgerFile = Schema.Struct({
  target: Schema.Struct({
    origin: Schema.String,
    organizationId: Schema.String,
    marker: Schema.String,
  }),
  applications: Schema.Array(
    Schema.Struct({
      applicationId: Schema.String,
      appName: Schema.String,
      projectId: Schema.String,
      environmentId: Schema.String,
      marker: Schema.String,
    }),
  ),
  bundles: Schema.Array(Schema.String),
});

/** A ledger file that is not a ledger, as a write cut short could leave one. It is kept. */
export class LedgerUnreadable extends Data.TaggedError("LedgerUnreadable")<{
  readonly path: string;
}> {
  override get message() {
    return `The fixture ledger ${this.path} cannot be read as a ledger, so nothing it may list was removed. Check what it lists, remove that by hand, then delete the file.`;
  }
}

/** The ledger at `path`, or {@link LedgerUnreadable}. */
const readLedger = (path: string) =>
  Effect.try({
    try: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
    catch: () => new LedgerUnreadable({ path }),
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(LedgerFile)),
    Effect.mapError(() => new LedgerUnreadable({ path })),
  );

const sameTarget = (a: LedgerTarget, b: LedgerTarget) =>
  a.origin === b.origin && a.organizationId === b.organizationId && a.marker === b.marker;

/** An application a ledger lists is no longer the fixture's to remove. Nothing was changed. */
export class LedgerCleanupRefused extends Data.TaggedError("LedgerCleanupRefused")<{
  readonly path: string;
  readonly applicationId: string;
  readonly reason: string;
}> {
  override get message() {
    return `The fixture ledger ${this.path} lists application ${this.applicationId}, which ${this.reason}, so it was not removed and the ledger is kept. Check it, remove it by hand if it is a leftover, then delete the file.`;
  }
}

/** A fixture's cleanup did not finish; its ledger stays for the next sweep. */
export class LedgerCleanupFailed extends Data.TaggedError("LedgerCleanupFailed")<{
  readonly path: string;
  readonly cause: string;
}> {
  override get message() {
    return `The cleanup of the fixtures listed in ${this.path} failed (${this.cause}). The ledger is kept; the next live run cleans it up.`;
  }
}

/** Ledgers the sweep could not clean up, each kept. The sweep's other steps ran. */
export class LedgersNotCleaned extends Data.TaggedError("LedgersNotCleaned")<{
  readonly failures: ReadonlyArray<string>;
}> {
  override get message() {
    return `Some fixture ledgers were kept: ${this.failures.join(" ")}`;
  }
}

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : String(error);

/** How long the drain waits for an application's deploy jobs, by the wall clock. */
export const DRAIN_TIMEOUT = "4 minutes";

/** How long the drain waits for an application's Swarm service to go, by the wall clock. */
const SERVICE_GONE_TIMEOUT = "2 minutes";

/** Wait until Dokploy's deploy queue holds no job of the application, interrupting a stalled read. */
const drainJobs = (applicationId: string) =>
  DeploymentApi.queue().pipe(
    Effect.flatMap((jobs) =>
      jobs.some((job) => job.data.applicationId === applicationId)
        ? Effect.fail("queued" as const)
        : Effect.void,
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "queued",
    }),
    Effect.timeout(DRAIN_TIMEOUT),
  );

/**
 * Wait until the application's Swarm service is shown gone, interrupting a
 * stalled read. A service of its name that another workload owns fails at
 * once: nothing is waited for on it.
 */
const serviceGone = (application: { readonly applicationId: string; readonly appName: string }) =>
  DockerApi.resolveService({ ...application, neverDeployed: false }).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Absent" ? Effect.void : Effect.fail("present" as const),
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      while: (error) => error === "present",
    }),
    Effect.timeout(SERVICE_GONE_TIMEOUT),
  );

/**
 * Take an application down for good: let its queued and running jobs
 * finish, since a running build can still create the Swarm service after
 * the row is gone, then delete the row and wait until the service is gone.
 * Each wait has its own wall-clock bound.
 */
export const removeApplication = (application: {
  readonly applicationId: string;
  readonly appName: string;
}) =>
  drainJobs(application.applicationId).pipe(
    Effect.andThen(
      ApplicationApi.remove(application.applicationId).pipe(
        Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
      ),
    ),
    Effect.andThen(serviceGone(application)),
  );

/**
 * Whether the application the ledger at `path` lists still exists, failing
 * with {@link LedgerCleanupRefused} unless it is still in the environment
 * and the test project it was recorded in, carries the marker recorded and
 * has no Swarm service of its name that another workload owns.
 */
const stillTheFixtures = (path: string, entry: LedgerApplication) =>
  Effect.gen(function* () {
    const refuse = (reason: string) =>
      Effect.fail(new LedgerCleanupRefused({ path, applicationId: entry.applicationId, reason }));
    const live = yield* ApplicationApi.serviceDetail(entry.applicationId).pipe(
      Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
    );
    if (live !== undefined) {
      if (
        live.appName !== entry.appName ||
        live.environmentId !== entry.environmentId ||
        live.environment.projectId !== entry.projectId
      ) {
        return yield* refuse("is no longer in the environment it was recorded in");
      }
      const project = (yield* ProjectApi.all()).find((row) => row.projectId === entry.projectId);
      if (project === undefined || !isTestName(project.name)) {
        return yield* refuse("is no longer in a test project");
      }
      if (markerLabel(live.labelsSwarm) !== entry.marker) {
        return yield* refuse("no longer carries the fixture's Service marker");
      }
    }
    const resolved = yield* DockerApi.resolveService({ ...entry, neverDeployed: false }).pipe(
      Effect.catchTag("Dokploy.ServiceOwnershipUnclear", () =>
        refuse("has a Swarm service of its name that another workload owns"),
      ),
    );
    if (resolved._tag === "Unverifiable") {
      return yield* refuse("has a Swarm service that could not be shown to be its own");
    }
    return live !== undefined;
  });

/**
 * Remove an application the ledger at `path` lists, checked as
 * {@link stillTheFixtures} checks it before the drain and again before the
 * delete.
 */
const removeListed = (path: string, entry: LedgerApplication) =>
  Effect.gen(function* () {
    yield* stillTheFixtures(path, entry);
    yield* drainJobs(entry.applicationId);
    if (yield* stillTheFixtures(path, entry)) {
      yield* ApplicationApi.remove(entry.applicationId).pipe(
        Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
      );
    }
    yield* serviceGone(entry);
  });

const ImageLine = Schema.Struct({
  Repository: Schema.String,
  Tag: Schema.String,
  ID: Schema.String,
});
type ImageLine = typeof ImageLine.Type;

/** The images on the server, as `docker images` lists them. */
const listImages = Dokploy.dockerImage
  .getDockerImages({})
  .pipe(query("dockerImage.getImages", Schema.Array(ImageLine)));

/** The bundle label of the image `id`, as `docker image inspect` shows it. */
const bundleOf = (id: string) =>
  Dokploy.dockerImage.getDockerImageConfig({ imageRef: id }).pipe(
    query(
      "dockerImage.getImageConfig",
      Schema.Struct({
        Config: Schema.Struct({
          Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
        }),
      }),
    ),
    Effect.map((image) => image.Config.Labels?.[SERVICE_BUNDLE_LABEL]),
  );

const DANGLING = "<none>";

/** Dokploy answers `[]` when Docker fails, so an empty list proves nothing. */
const inventory = listImages.pipe(
  Effect.flatMap((lines) =>
    lines.length === 0 ? Effect.fail("ImageListEmpty" as const) : Effect.succeed(lines),
  ),
);

/**
 * Remove the images a ledger's fixture built: the tags of each application's
 * own repository, `<appName>`, and each untagged image whose bundle label
 * the ledger recorded. A tag of another repository stays, even on the same
 * image. A list read again afterwards must show none of them.
 */
const removeImages = (ledger: Ledger) =>
  Effect.gen(function* () {
    if (ledger.bundles.length === 0) return 0;
    const names = new Set(ledger.applications.map((entry) => entry.appName));
    const isOurs = (line: ImageLine) =>
      names.has(line.Repository)
        ? Effect.succeed(true)
        : line.Repository === DANGLING
          ? Effect.map(bundleOf(line.ID), (bundle) =>
              bundle === undefined ? false : ledger.bundles.includes(bundle),
            )
          : Effect.succeed(false);
    const ours = yield* Effect.filter(yield* inventory, isOurs);
    yield* Effect.forEach(ours, (line) =>
      Dokploy.dockerImage
        .removeDockerImage({ repository: line.Repository, tag: line.Tag, id: line.ID })
        .pipe(
          mutation("dockerImage.removeImage", Schema.Unknown),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
        ),
    );
    const removed = new Set(ours.map((line) => line.ID));
    const left = (yield* inventory).filter(
      (line) =>
        names.has(line.Repository) || (line.Repository === DANGLING && removed.has(line.ID)),
    );
    if (left.length > 0) return yield* Effect.fail("ImagesLeft" as const);
    return ours.length;
  });

/**
 * Remove what the ledger at `path` lists, on its own five-minute budget:
 * each application as {@link removeListed} does, then its images as
 * {@link removeImages} does. The file goes only once every step
 * succeeded; otherwise it stays, and the cleanup fails naming it.
 */
export const cleanLedgerFor = (path: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const ledger = yield* readLedger(path);
    if (!sameTarget(ledger.target, target)) {
      return yield* Effect.fail("AnotherTarget" as const);
    }
    yield* Effect.forEach(ledger.applications, (entry) => removeListed(path, entry));
    const removed = yield* removeImages(ledger);
    rmSync(path);
    return removed;
  }).pipe(
    Effect.timeout("5 minutes"),
    Effect.mapError((error): LedgerCleanupRefused | LedgerUnreadable | LedgerCleanupFailed =>
      error instanceof LedgerCleanupRefused || error instanceof LedgerUnreadable
        ? error
        : new LedgerCleanupFailed({ path, cause: tagOf(error) }),
    ),
  );

/**
 * Clean up every ledger in `dir` written for `target` (see
 * {@link cleanLedgerFor}), each whatever became of the others, and fail
 * naming every one that was kept. A ledger of another target is left alone.
 */
export const cleanLedgersIn = (dir: string, target: LedgerTarget) =>
  Effect.gen(function* () {
    const paths = existsSync(dir)
      ? readdirSync(dir)
          .filter((file) => file.endsWith(".json"))
          .toSorted()
          .map((file) => join(dir, file))
      : [];
    const results = yield* Effect.forEach(paths, (path) =>
      readLedger(path).pipe(
        Effect.flatMap((ledger) =>
          sameTarget(ledger.target, target)
            ? Effect.as(cleanLedgerFor(path, target), true)
            : Effect.succeed(false),
        ),
        Effect.result,
      ),
    );
    const failures = results.flatMap((result) =>
      result._tag === "Failure" ? [result.failure.message] : [],
    );
    if (failures.length > 0) return yield* new LedgersNotCleaned({ failures });
    return results.filter((result) => result._tag === "Success" && result.success).length;
  });
