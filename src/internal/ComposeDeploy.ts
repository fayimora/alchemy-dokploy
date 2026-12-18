import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Data, Duration, Effect, Result } from "effect";
import * as ComposeApi from "../api/compose.ts";
import type { ComposeNotFound } from "../api/compose.ts";
import * as DeploymentApi from "../api/deployment.ts";
import type { DeploymentRow, DeploymentStatus, QueueJob } from "../api/deployment.ts";
import * as DockerApi from "../api/docker.ts";
import {
  isDokployContainer,
  OWNER_LABEL,
  type Container,
  type ProjectContainer,
  type RolloutUnverifiable,
} from "../api/docker.ts";
import type { ApiError } from "../api/errors.ts";
import { REVISION_LABEL } from "./ComposeFile.ts";
import { CRASH_LOOP_FAILURES } from "./Deploy.ts";
import {
  attribute,
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  drain,
  elapsed,
  initialQueueMemory,
  outcomeUnknown,
  overdue,
  progress,
  runRollout,
  withDeployLock,
  type DeploySubject,
  type QueueMemory,
  type QueuePolicy,
  type QueueReads,
  type QueueVerdict,
  type Step,
} from "./DeployQueue.ts";
import { MARKER_LABEL } from "./WorkloadMarker.ts";

// A Compose deploy runs `docker compose up -d` without `--wait`, so its row
// ends `done` while a container restarts or fails its health check. The
// waiter follows the job and row by their nonce title (`DeployQueue.ts`),
// then reads every container of the project until each service runs
// exactly its containers of this deploy, with the routes this deploy wrote,
// and stays so for the settle interval.
//
// A container is this Compose's when it carries the project label with the
// app name, Dokploy's owner label with the Compose id, and the provider's
// marker: the three together. Anything else in the project is foreign, and
// `--remove-orphans` would act on it. Dokploy answers an empty container
// list on any Docker error, so an empty list alone never shows the project
// is empty. A container belongs to the project by its project label, not by
// its name: Docker Compose acts on every container with that label
// (`P/utils/builders/compose.ts:128-146`, Dokploy v0.31.4), whatever it is
// called.

export const PROJECT_LABEL = "com.docker.compose.project";
export const SERVICE_LABEL = "com.docker.compose.service";
export const ONEOFF_LABEL = "com.docker.compose.oneoff";

const short = (containerId: string) => containerId.slice(0, 12);

/**
 * How many containers one read inspects at once. Each inspection is its own
 * SSH command on a remote server, and every read of a proof must end within
 * the node bracket's budget, so they run side by side, a few at a time.
 */
export const INSPECT_CONCURRENCY = 8;

export type ComposeFailureReason =
  | "deployment-error"
  | "deployment-cancelled"
  | "exited"
  | "crash-loop"
  | "unhealthy"
  | "wrong-count"
  | "config-changed"
  | "route-mismatch";

/**
 * The deploy ran and the project does not run what it should. `reason` is
 * chosen by the provider; no Dokploy, log or Docker text is carried, and no
 * value of the file or the env.
 */
export class ComposeDeploymentFailed extends Data.TaggedError("Dokploy.ComposeDeploymentFailed")<{
  readonly composeId: string;
  readonly deploymentId: string;
  /** The deployment row's final status. */
  readonly status: DeploymentStatus;
  readonly reason: ComposeFailureReason;
  readonly service?: string;
  /** The short id of the container that failed the check. */
  readonly containerId?: string;
  readonly exitCode?: number;
  /** Restarts since the deploy was sent, for `crash-loop`. */
  readonly restarts?: number;
  /** The service's container count the file asks for, and how many run this deploy, for `wrong-count`. */
  readonly expected?: number;
  readonly found?: number;
  /** Short ids of this Compose's containers that still run, when the row failed and they could be read. */
  readonly running?: ReadonlyArray<string>;
  /** Those of `running` that ran before the deploy was sent, so came from an earlier deploy. */
  readonly earlier?: ReadonlyArray<string>;
}> {
  override get message() {
    const where = [
      this.service === undefined ? undefined : `service ${this.service}`,
      this.containerId === undefined ? undefined : `container ${this.containerId}`,
    ].filter((part) => part !== undefined);
    const at = where.length === 0 ? "" : ` (${where.join(", ")})`;
    const tail = {
      "deployment-error": `Dokploy marked the deployment as failed; its log in the dashboard says why. A missing image tag fails this way.${
        this.running === undefined || this.running.length === 0
          ? ""
          : ` These containers are still running: ${this.running.join(", ")}.`
      }${
        this.earlier === undefined || this.earlier.length === 0
          ? ""
          : ` Of these, ${this.earlier.join(", ")} came from an earlier deploy.`
      }`,
      "deployment-cancelled": "The deployment was cancelled.",
      exited: `The container exited${this.exitCode === undefined ? "" : ` with code ${this.exitCode}`}.`,
      "crash-loop": `The container restarted ${this.restarts ?? 0} times${this.exitCode === undefined ? "" : `; the last exit code was ${this.exitCode}`}.`,
      unhealthy: "Docker reports the container unhealthy.",
      "wrong-count": `The file asks for ${this.expected ?? 0} container(s) and ${this.found ?? 0} run this deploy.`,
      "config-changed":
        "A container runs another revision, or a service the file does not declare, so the file that ran is not the one this deploy wrote.",
      "route-mismatch":
        "Its Traefik labels are not the ones Dokploy writes for the declared domains, so a route is missing, changed or left over.",
    }[this.reason];
    return `Deployment ${this.deploymentId} of Dokploy Compose ${this.composeId} failed${at}. ${tail}`;
  }
}

export type ComposeAmbiguousCause =
  | "competing-deploy"
  | "duplicate-title"
  | "unattributed"
  | "foreign-container";

const AMBIGUOUS_TAILS: Record<ComposeAmbiguousCause, string> = {
  "competing-deploy":
    "Another deploy of the Compose ran or was queued while this one ran, so what runs may be another writer's file.",
  "duplicate-title":
    "Two deployments carry this deploy's title, so neither can be told to be ours.",
  unattributed:
    "The deploy left the queue, and no deployment was ever seen with its title, so none can be told to be ours.",
  "foreign-container":
    "A container in the project does not carry this Compose's labels, so what runs may be another writer's.",
};

/** The deploy finished, but what runs cannot be told to be this deploy's result. */
export class ComposeDeploymentAmbiguous extends Data.TaggedError(
  "Dokploy.ComposeDeploymentAmbiguous",
)<{
  readonly composeId: string;
  readonly deploymentId: string | undefined;
  /** Our row's final status, when it has one. */
  readonly ownStatus: DeploymentStatus | undefined;
  readonly cause: ComposeAmbiguousCause;
  readonly competitorDeploymentIds: ReadonlyArray<string>;
  readonly competitorJobCount: number;
  /** The short id of the foreign container. */
  readonly containerId?: string;
}> {
  override get message() {
    const row = this.deploymentId === undefined ? "" : ` (deployment ${this.deploymentId})`;
    const container = this.containerId === undefined ? "" : ` Container: ${this.containerId}.`;
    return `The deploy of Dokploy Compose ${this.composeId}${row} has no clear result. ${AMBIGUOUS_TAILS[this.cause]}${container} Check the Compose and deploy again.`;
  }
}

/** The deploy job left the queue without making a deployment row, for example when Dokploy restarted. */
export class ComposeDeploymentLost extends Data.TaggedError("Dokploy.ComposeDeploymentLost")<{
  readonly composeId: string;
  readonly title: string;
}> {
  override get message() {
    return `The deploy ${this.title} of Dokploy Compose ${this.composeId} is neither queued nor listed, so Dokploy dropped it. Deploy again.`;
  }
}

export type ComposeDeployPhase = "draining" | "queued" | "running" | "verifying";

const PHASE_TAILS: Record<ComposeDeployPhase, string> = {
  draining: "Earlier deploys of the Compose were still queued or running.",
  queued: "The deploy was still queued.",
  running: "The deployment was still running.",
  verifying: "The project's containers were not yet running this deploy, healthy and stable.",
};

/** A deadline passed. Nothing was deployed again; the next run deploys once more. */
export class ComposeDeploymentTimedOut extends Data.TaggedError(
  "Dokploy.ComposeDeploymentTimedOut",
)<{
  readonly composeId: string;
  readonly deploymentId: string | undefined;
  readonly phase: ComposeDeployPhase;
  readonly waited: Duration.Duration;
}> {
  override get message() {
    return `The deploy of Dokploy Compose ${this.composeId} timed out after ${Duration.format(this.waited)}. ${PHASE_TAILS[this.phase]} Nothing was deployed again; the next run deploys once more.`;
  }
}

export type ContainersUnverifiableReason =
  | "foreign"
  | "absence-unproven"
  | "unreadable"
  | "server-unproven";

const UNVERIFIABLE_TAILS: Record<ContainersUnverifiableReason, string> = {
  foreign:
    "Containers in the project do not carry this Compose's project, owner and marker labels together, and Docker Compose would stop or remove them.",
  "absence-unproven":
    "Dokploy answers an empty or partial list of the project on a Docker error, so it is checked against Dokploy's listing of every container, and that listing lacked the container that shows Docker was read: Dokploy's own, or dokploy-traefik on a remote server. So the project's containers are not all shown.",
  unreadable: "Dokploy listed containers it could then not inspect.",
  "server-unproven":
    "The reads are not shown to come from the Docker of the Compose's server: its Swarm node was not listed as the recorded one, a ready and active manager, both before and after them within 10 seconds, as when Dokploy cannot reach the server over SSH. Dokploy answers every Docker read of an unreachable server as empty.",
};

/** The project's containers could not all be shown to be this Compose's, so nothing that acts on them was done. */
export class ComposeContainersUnverifiable extends Data.TaggedError(
  "Dokploy.ComposeContainersUnverifiable",
)<{
  readonly composeId: string;
  readonly appName: string;
  readonly reason: ContainersUnverifiableReason;
  /** What was held back. */
  readonly withheld: "deploy" | "delete";
  /** Short ids of the containers at issue. */
  readonly containerIds: ReadonlyArray<string>;
}> {
  override get message() {
    const ids =
      this.containerIds.length === 0 ? "" : ` Containers: ${this.containerIds.join(", ")}.`;
    const withheld =
      this.withheld === "deploy" ? "The deploy was not sent." : "Nothing was deleted.";
    return `The containers of Dokploy Compose ${this.composeId} (project ${this.appName}) cannot be verified. ${UNVERIFIABLE_TAILS[this.reason]}${ids} ${withheld} Check the project's containers and run again.`;
  }
}

/** What the waiter reads from and sends to Dokploy. */
export interface ComposeReads<E = never, R = never> {
  readonly rows: (composeId: string) => Effect.Effect<ReadonlyArray<DeploymentRow>, E, R>;
  readonly queue: () => Effect.Effect<ReadonlyArray<QueueJob>, E, R>;
  /** The containers labelled with the project; empty on any Docker error. */
  readonly containers: (appName: string) => Effect.Effect<ReadonlyArray<ProjectContainer>, E, R>;
  /** Every container on the server, Dokploy's own included; empty on any Docker error. */
  readonly serverContainers: () => Effect.Effect<ReadonlyArray<ProjectContainer>, E, R>;
  /** One container, or `undefined` when Docker has none by that id. */
  readonly inspect: (
    containerId: string,
    appName: string,
  ) => Effect.Effect<Container | undefined, E, R>;
  /**
   * Send the deploy once. `unknown` means the request may have reached
   * Dokploy; the waiter then looks for the job as if it had been sent.
   */
  readonly send: (input: {
    readonly composeId: string;
    readonly title: string;
    readonly description: string;
  }) => Effect.Effect<"sent" | "unknown", E, R>;
  /**
   * Run the Docker reads of one proof or poll so that they are shown to
   * come from the Compose's server, or answer `undefined`. Given only for
   * a remote server, where it is {@link DockerApi.bracketed}; on the
   * Dokploy host the reads run as they are.
   */
  readonly bracket?: <A, E2, R2>(
    reads: Effect.Effect<A, E2, R2>,
  ) => Effect.Effect<A | undefined, E | E2, R | R2>;
  /**
   * Whether a listing of every container shows that Docker was read, as
   * {@link DockerApi.listingWitnessed} asks. Left out, the Dokploy host's
   * rule: the listing holds Dokploy's own container.
   */
  readonly witnessed?: (listing: ReadonlyArray<ProjectContainer>) => boolean;
}

/** The Docker reads of `reads` run as {@link ComposeReads.bracket} says, on the host as they are. */
const bracketOf =
  <E, R>(reads: ComposeReads<E, R>) =>
  <A, E2, R2>(effect: Effect.Effect<A, E2, R2>): Effect.Effect<A | undefined, E | E2, R | R2> =>
    reads.bracket === undefined ? effect : reads.bracket(effect);

const witnessedBy =
  <E, R>(reads: ComposeReads<E, R>) =>
  (listing: ReadonlyArray<ProjectContainer>) =>
    reads.witnessed === undefined ? listing.some(isDokployContainer) : reads.witnessed(listing);

/** The errors {@link dokployComposeReads} fails with. */
export type ComposeReadError =
  | ApiError
  | ComposeNotFound
  | DockerApi.DockerReadMisplaced
  | RolloutUnverifiable;

/**
 * {@link ComposeReads} through the API layer, with the Docker reads sent to
 * `placement`: the Docker of the server the Compose runs on. Dokploy runs
 * a remote Compose's `docker compose` over SSH on that server
 * (`deployCompose`, `P/services/compose.ts:228-305`, Dokploy v0.31.4),
 * and its container reads take the same `serverId` (`R/docker.ts:218-261`).
 * On a server every proof and poll runs inside {@link DockerApi.bracketed},
 * and a listing of every container counts only when it holds the server's
 * Traefik container ({@link DockerApi.listingWitnessed}).
 */
export const placedComposeReads = (
  placement: DockerApi.Placement,
): ComposeReads<ComposeReadError, DokployOpContext> => ({
  rows: DeploymentApi.allByCompose,
  queue: DeploymentApi.queue,
  containers: (appName) => DockerApi.projectContainers(appName, placement),
  serverContainers: () => DockerApi.serverContainers(placement),
  inspect: (containerId, appName) => DockerApi.projectContainer(containerId, appName, placement),
  send: (input) =>
    ComposeApi.deploy(input).pipe(
      Effect.as("sent" as const),
      Effect.catchIf(outcomeUnknown, () => Effect.succeed("unknown" as const)),
    ),
  ...(placement._tag === "Server"
    ? {
        bracket: <A, E2, R2>(reads: Effect.Effect<A, E2, R2>) =>
          DockerApi.bracketed(placement, reads),
        witnessed: (listing: ReadonlyArray<ProjectContainer>) =>
          DockerApi.listingWitnessed(placement, listing),
      }
    : {}),
});

/** {@link ComposeReads} through the API layer, for a Compose on the Dokploy host. */
export const dokployComposeReads = placedComposeReads(DockerApi.LOCAL);

const subject = (composeId: string): DeploySubject => ({ field: "composeId", id: composeId });

const queueReads = <E, R>(
  reads: ComposeReads<E, R>,
  composeId: string,
): QueueReads<E, R, QueueJob> => ({
  rows: () => reads.rows(composeId),
  queue: () => reads.queue(),
  send: ({ title, description }) => reads.send({ composeId, title, description }),
});

/**
 * Run `self` holding the in-process lock of one Compose on one Dokploy
 * instance, from the drain through the writes, the deploy and
 * verification. Not reentrant.
 */
export const withComposeLock = (origin: string, composeId: string) =>
  withDeployLock(origin, subject(composeId));

/** What {@link drainCompose} returns once no earlier deploy is queued or running. */
export interface ComposeDrained {
  readonly composeId: string;
  /** When the drain began, by the monotonic clock; the queue deadline counts from here. */
  readonly startedAt: bigint;
  readonly queueTimeout: Duration.Duration;
}

/**
 * Wait until no deploy job of the Compose is queued or running and no row
 * of it is `running`. Run it inside {@link withComposeLock}, before the
 * first write.
 */
export const drainCompose = <E, R>(
  reads: ComposeReads<E, R>,
  input: { readonly composeId: string; readonly queueTimeout?: Duration.Duration },
): Effect.Effect<ComposeDrained, E | ComposeDeploymentTimedOut, R> =>
  Effect.gen(function* () {
    const { composeId } = input;
    const queueTimeout = input.queueTimeout ?? DEFAULT_QUEUE_TIMEOUT;
    const drained = yield* drain(queueReads(reads, composeId), subject(composeId), queueTimeout);
    if (drained._tag === "TimedOut") {
      return yield* new ComposeDeploymentTimedOut({
        composeId,
        deploymentId: undefined,
        phase: "draining",
        waited: drained.waited,
      });
    }
    return { composeId, startedAt: drained.startedAt, queueTimeout };
  });

/** Who the project's containers must belong to. */
export interface ComposeIdentity {
  readonly composeId: string;
  readonly appName: string;
  /** The provider's marker, which every service of the rendered file carries. */
  readonly marker: string;
}

/** Whether the container carries the project, owner and marker labels of this Compose. */
export const isOwnContainer = (identity: ComposeIdentity, container: Container) =>
  container.labels[PROJECT_LABEL] === identity.appName &&
  container.labels[OWNER_LABEL] === identity.composeId &&
  container.labels[MARKER_LABEL] === identity.marker;

const isOneOff = (container: Container) => container.labels[ONEOFF_LABEL] === "True";

/** One read of the project: every container listed and inspected, or why not. */
type Inventory =
  | { readonly _tag: "Complete"; readonly containers: ReadonlyArray<Container> }
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Unreadable"; readonly containerIds: ReadonlyArray<string> };

/** Each listed container inspected, `undefined` when Docker no longer has it, a few at a time. */
const inspectEach = <E, R>(
  reads: ComposeReads<E, R>,
  lines: ReadonlyArray<ProjectContainer>,
  appName: string,
) =>
  Effect.forEach(
    lines,
    (line) =>
      Effect.map(reads.inspect(line.containerId, appName), (container) => ({ line, container })),
    { concurrency: INSPECT_CONCURRENCY },
  );

/**
 * The project's containers by the label filter. Dokploy lists them with
 * `docker ps -a --filter label=com.docker.compose.project=<appName>` and
 * answers `[]` when the command writes to stderr (`P/services/docker.ts:105-133`,
 * Dokploy v0.31.4). A listing that holds a container came from a filter
 * Docker answered, and Docker answers it whole, so it is the project.
 */
const readInventory = <E, R>(reads: ComposeReads<E, R>, appName: string) =>
  Effect.gen(function* () {
    const listed = yield* reads.containers(appName);
    if (listed.length === 0) return { _tag: "Empty" } satisfies Inventory;
    const inspected = yield* inspectEach(reads, listed, appName);
    const missing = inspected.filter((item) => item.container === undefined);
    if (missing.length > 0) {
      return {
        _tag: "Unreadable",
        containerIds: missing.map((item) => short(item.line.containerId)),
      } satisfies Inventory;
    }
    return {
      _tag: "Complete",
      containers: inspected.map((item) => item.container!),
    } satisfies Inventory;
  });

/**
 * The lines of `listed`, the project's listing by its label, then each line
 * of `everything`, the listing of the whole server, that `listed` does not
 * hold: every container that could be in the project, each once.
 */
const unaccounted = (
  listed: ReadonlyArray<ProjectContainer>,
  everything: ReadonlyArray<ProjectContainer>,
) => {
  const inProject = new Set(listed.map((line) => line.containerId));
  return [...listed, ...everything.filter((line) => !inProject.has(line.containerId))];
};

/**
 * The project's containers by their labels: each container the project's
 * listing holds, and each other container of a listing of the whole
 * server, inspected, and those of the latter whose project label is the
 * app name kept, whatever their name. A container listed and then not
 * found makes the read `Unreadable`, since it could have been the
 * project's.
 */
const membersByLabel = <E, R>(
  reads: ComposeReads<E, R>,
  listed: ReadonlyArray<ProjectContainer>,
  everything: ReadonlyArray<ProjectContainer>,
  appName: string,
) =>
  Effect.map(
    inspectEach(reads, unaccounted(listed, everything), appName),
    (inspected): Inventory => {
      const missing = inspected.filter((item) => item.container === undefined);
      if (missing.length > 0) {
        return {
          _tag: "Unreadable",
          containerIds: missing.map((item) => short(item.line.containerId)),
        };
      }
      const inProject = new Set(listed.map((line) => line.containerId));
      return {
        _tag: "Complete",
        containers: inspected
          .filter(
            (item) =>
              inProject.has(item.line.containerId) ||
              item.container!.labels[PROJECT_LABEL] === appName,
          )
          .map((item) => item.container!),
      };
    },
  );

/**
 * Every container of the project, each shown to be this Compose's, one-off
 * containers included. An empty listing by the project's label counts as
 * an empty project when `neverDeployed` says the provider created the
 * Compose and never sent it a deploy, on the Dokploy host only. Otherwise
 * the listing of every container on the server is read next, whatever the
 * project's listing held, since nothing shows that listing whole: it must
 * show that Docker was read ({@link ComposeReads.witnessed}), and each
 * container in it that the project's listing left out is inspected, so
 * that one with the project's label is found whatever its name. Then the
 * project is the containers its listing held and those with that label.
 * Otherwise it fails with
 * {@link ComposeContainersUnverifiable}, as it does for a foreign container
 * or one listed and then not found. On a remote server the reads run
 * inside {@link ComposeReads.bracket}, and reads not shown to come from the
 * server fail with reason `server-unproven`.
 */
export const projectInventory = <E, R>(
  reads: ComposeReads<E, R>,
  input: ComposeIdentity & {
    readonly neverDeployed: boolean;
    readonly withheld: "deploy" | "delete";
  },
): Effect.Effect<ReadonlyArray<Container>, E | ComposeContainersUnverifiable, R> =>
  Effect.gen(function* () {
    const refuse = (reason: ContainersUnverifiableReason, containerIds: ReadonlyArray<string>) =>
      new ComposeContainersUnverifiable({
        composeId: input.composeId,
        appName: input.appName,
        reason,
        withheld: input.withheld,
        containerIds,
      });
    // Someone else may deploy a Compose on a server, so there an empty
    // listing always needs the server's own proof.
    const trustRecord = input.neverDeployed && reads.bracket === undefined;
    const read = yield* bracketOf(reads)(
      Effect.gen(function* () {
        const listed = yield* reads.containers(input.appName);
        if (listed.length === 0 && trustRecord) {
          return { found: { _tag: "Empty" } satisfies Inventory };
        }
        // An empty answer is also what a failed filter gives, and a partial
        // one cannot be told from a whole one, so the project is also found
        // by its label in the listing of every container.
        const everything = yield* reads.serverContainers();
        if (!witnessedBy(reads)(everything)) return { found: undefined };
        return { found: yield* membersByLabel(reads, listed, everything, input.appName) };
      }),
    );
    if (read === undefined) return yield* refuse("server-unproven", []);
    const { found } = read;
    if (found === undefined) return yield* refuse("absence-unproven", []);
    if (found._tag === "Empty") return [];
    if (found._tag === "Unreadable") return yield* refuse("unreadable", found.containerIds);
    const foreign = found.containers.filter((container) => !isOwnContainer(input, container));
    if (foreign.length > 0) {
      return yield* refuse(
        "foreign",
        foreign.map((container) => short(container.id)),
      );
    }
    return found.containers;
  });

/** Whether every container of a project is shown gone, and if not, what is left. */
export type ProjectAbsence =
  | { readonly _tag: "Gone" }
  /** The reads are not shown to come from the server's Docker, or Docker is not shown to be read. */
  | { readonly _tag: "Unproven" }
  | {
      readonly _tag: "Left";
      /**
       * Full ids of containers shown to be this Compose's: inspected, with
       * the project's label, Dokploy's owner label naming the Compose and
       * the provider's marker.
       */
      readonly survivors: ReadonlyArray<string>;
      /**
       * Short ids of containers that keep the project from being shown gone
       * but are not shown to be this Compose's: one in the project without
       * all three labels, one with an id `recorded` names that is no longer
       * in the project, or one listed and then not found.
       */
      readonly ambiguous: ReadonlyArray<string>;
    };

/**
 * One read of whether the project of the Compose is gone, all inside one
 * {@link ComposeReads.bracket} on a remote server: the project's listing,
 * then the listing of every container, which must show that Docker was
 * read. The containers the project lists are inspected, and so is every
 * other container of the full listing, a few at a time, for the project's
 * label, since a failed filter answers none and nothing shows a listing
 * that holds some whole. The project is gone when no container carries
 * that label and none has an id in `recorded`, the full ids state records.
 */
export const projectAbsence = <E, R>(
  reads: ComposeReads<E, R>,
  input: ComposeIdentity & { readonly recorded: ReadonlyArray<string> },
): Effect.Effect<ProjectAbsence, E, R> =>
  Effect.map(
    bracketOf(reads)(
      Effect.gen(function* () {
        const listed = yield* reads.containers(input.appName);
        const everything = yield* reads.serverContainers();
        if (!witnessedBy(reads)(everything)) return undefined;
        return yield* inspectEach(reads, unaccounted(listed, everything), input.appName);
      }),
    ),
    (inspected): ProjectAbsence => {
      if (inspected === undefined) return { _tag: "Unproven" };
      const survivors: Array<string> = [];
      const ambiguous: Array<string> = [];
      for (const { line, container } of inspected) {
        if (container === undefined) ambiguous.push(short(line.containerId));
        else if (isOwnContainer(input, container)) survivors.push(container.id);
        else if (
          container.labels[PROJECT_LABEL] === input.appName ||
          input.recorded.includes(container.id)
        ) {
          ambiguous.push(short(container.id));
        }
      }
      return survivors.length + ambiguous.length === 0
        ? { _tag: "Gone" }
        : { _tag: "Left", survivors, ambiguous };
    },
  );

/** A domain of the Compose as Dokploy writes it into the file at deploy. */
export interface ComposeRoute {
  readonly service: string;
  /** Dokploy names the routers `<appName>-<uniqueConfigKey>-<entrypoint>`. */
  readonly uniqueConfigKey: number;
  readonly host: string;
  readonly path: string;
  readonly port: number;
  readonly https: boolean;
  readonly certificateType: "none" | "letsencrypt";
}

/**
 * The Traefik labels Dokploy writes on a service for its routes, and none
 * for a service with no route. Each route gets a `web` router; with HTTPS
 * that router redirects, and a `websecure` router serves with TLS.
 * Probed for HTTP (`compose/deploy/docker.getConfig.web-with-domain.json`)
 * and HTTPS with no certificate (`compose/https/docker.getConfig.https.json`).
 */
export const routeLabels = (
  appName: string,
  routes: ReadonlyArray<ComposeRoute>,
): Readonly<Record<string, string>> => {
  if (routes.length === 0) return {};
  const labels: Record<string, string> = {
    "traefik.enable": "true",
    "traefik.docker.network": "dokploy-network",
  };
  for (const route of routes) {
    const rule = `Host(\`${route.host}\`)${route.path === "/" ? "" : ` && PathPrefix(\`${route.path}\`)`}`;
    for (const entrypoint of route.https ? ["web", "websecure"] : ["web"]) {
      const router = `${appName}-${route.uniqueConfigKey}-${entrypoint}`;
      labels[`traefik.http.routers.${router}.rule`] = rule;
      labels[`traefik.http.routers.${router}.entrypoints`] = entrypoint;
      labels[`traefik.http.routers.${router}.service`] = router;
      labels[`traefik.http.services.${router}.loadbalancer.server.port`] = String(route.port);
      if (entrypoint === "web" && route.https) {
        labels[`traefik.http.routers.${router}.middlewares`] = "redirect-to-https@file";
      }
      if (entrypoint === "websecure") {
        if (route.certificateType === "letsencrypt") {
          labels[`traefik.http.routers.${router}.tls.certresolver`] = "letsencrypt";
        } else {
          labels[`traefik.http.routers.${router}.tls`] = "true";
        }
      }
    }
  }
  return labels;
};

const sameLabels = (
  labels: Readonly<Record<string, string>>,
  wanted: Readonly<Record<string, string>>,
) => {
  // The container's labels hold only the Traefik keys Dokploy writes for
  // this project (`DockerApi.isProjectLabel`).
  const keys = Object.keys(labels).filter((key) => key.startsWith("traefik."));
  return (
    keys.length === Object.keys(wanted).length && keys.every((key) => labels[key] === wanted[key])
  );
};

/** A service of the rendered file, by what the rollout checks. */
export interface ExpectedService {
  readonly name: string;
  /** Exactly this many containers of this deploy. */
  readonly replicas: number;
  /** The revision label the rendered file gives the service. */
  readonly revision: string;
}

/** The fixed inputs of {@link judgeCompose}. */
export interface ComposePolicy extends ComposeIdentity {
  readonly title: string;
  /** Rows listed before the deploy was sent, none of them `running`. */
  readonly rowIds: ReadonlyArray<string>;
  readonly services: ReadonlyArray<ExpectedService>;
  readonly routes: ReadonlyArray<ComposeRoute>;
  /** The restart count of each container listed before the send, by full id. */
  readonly restarts: ReadonlyMap<string, number>;
  /** When the drain began, by the monotonic clock. */
  readonly drainStartedAt: bigint;
  readonly queueTimeout: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

/** One poll's reads. `containers` is `undefined` unless every listed container was inspected. */
export interface ComposeObservation {
  readonly rows: ReadonlyArray<DeploymentRow>;
  readonly jobs: ReadonlyArray<QueueJob>;
  readonly containers: ReadonlyArray<Container> | undefined;
}

/** What {@link judgeCompose} carries from one poll to the next. Times are monotonic nanoseconds. */
export interface ComposeMemory extends QueueMemory {
  /** Since when the containers have been ready and unchanged, and what they were. */
  readonly settle: { readonly since: bigint; readonly fingerprint: string } | undefined;
}

export const initialComposeMemory = (
  competitorJobs: ReadonlyArray<string> = [],
): ComposeMemory => ({
  ...initialQueueMemory(competitorJobs),
  settle: undefined,
});

/** The deploy ran and every service runs its containers of this deploy, stable for the settle interval. */
export interface ComposeRolloutSucceeded {
  readonly deploymentId: string;
  readonly title: string;
  /** When the row ended, by Dokploy's clock, in milliseconds since the epoch. */
  readonly finishedAt: number | undefined;
  /** The full ids of each service's verified containers, sorted. */
  readonly containers: Readonly<Record<string, ReadonlyArray<string>>>;
}

export type ComposeRolloutFailure =
  | ComposeDeploymentFailed
  | ComposeDeploymentAmbiguous
  | ComposeDeploymentLost
  | ComposeDeploymentTimedOut;

export type ComposeVerdict = Step<ComposeMemory, ComposeRolloutSucceeded, ComposeRolloutFailure>;

const proceed = (memory: ComposeMemory): ComposeVerdict => ({ _tag: "Continue", memory });
const fail = (error: ComposeRolloutFailure): ComposeVerdict => ({ _tag: "Failed", error });

const queueFailure = (
  composeId: string,
  title: string,
  verdict: Exclude<QueueVerdict, { readonly _tag: "RowFailed" }>,
): ComposeRolloutFailure => {
  switch (verdict._tag) {
    case "Lost":
      return new ComposeDeploymentLost({ composeId, title });
    case "Ambiguous":
      return new ComposeDeploymentAmbiguous({
        composeId,
        deploymentId: verdict.row?.deploymentId,
        ownStatus: verdict.row?.status === "running" ? undefined : verdict.row?.status,
        cause: verdict.cause,
        competitorDeploymentIds: verdict.competitorRows,
        competitorJobCount: verdict.competitorJobs.length,
      });
    case "TimedOut":
      return new ComposeDeploymentTimedOut({
        composeId,
        deploymentId: verdict.deploymentId,
        phase: verdict.phase,
        waited: verdict.waited,
      });
  }
};

/**
 * One step of the waiter. Pure: `now` is the monotonic clock in nanoseconds.
 *
 * - Our job and row are told apart from competitors' and followed until
 *   our row is final by {@link attribute} and {@link progress}. A row that
 *   ends `error` or `cancelled` fails, even when the containers could not
 *   be read. When they were, it names those that still run, and those of
 *   them listed before the send as an earlier deploy's.
 * - Once our row is `done`, a poll counts only when Dokploy listed the
 *   project's containers and each was inspected; an empty list never
 *   counts.
 * - Every container, one-off ones too, must carry this Compose's project,
 *   owner and marker labels, or the result is ambiguous. One-off
 *   containers are then left out.
 * - A container of a service the file does not declare, or of another
 *   revision than this deploy's, means the file that ran is not ours.
 * - Each service runs exactly its count of containers. Each must not have
 *   exited, restarted three times since the send, or turned unhealthy, and
 *   must carry exactly the Traefik labels of its routes, none for a service
 *   without one.
 * - Every container `running`, healthy where it has a health check, with
 *   the same id, state, health and restart count for the settle interval,
 *   before the verifying deadline.
 */
export const judgeCompose = (
  observation: ComposeObservation,
  memory: ComposeMemory,
  policy: ComposePolicy,
  now: bigint,
): ComposeVerdict => {
  const { composeId, title } = policy;
  const queuePolicy: QueuePolicy = {
    subject: subject(composeId),
    title,
    rowIds: policy.rowIds,
    drainStartedAt: policy.drainStartedAt,
    queueTimeout: policy.queueTimeout,
    timeout: policy.timeout,
  };
  const attributed = attribute(observation, memory, queuePolicy);
  if (attributed._tag === "Ambiguous") return fail(queueFailure(composeId, title, attributed));
  const step = progress(attributed, memory, queuePolicy, now);
  if (step._tag === "Waiting") return proceed({ ...memory, ...step.memory });
  const { containers } = observation;
  if (step._tag === "RowFailed") {
    // The containers that still run are named when this poll read them all.
    const running = containers?.filter(
      (container) =>
        isOwnContainer(policy, container) && !isOneOff(container) && container.status === "running",
    );
    const ids = (list: ReadonlyArray<Container>) =>
      list.map((container) => short(container.id)).toSorted();
    return fail(
      new ComposeDeploymentFailed({
        composeId,
        deploymentId: step.row.deploymentId,
        status: step.status,
        reason: step.status === "error" ? "deployment-error" : "deployment-cancelled",
        ...(running === undefined
          ? {}
          : {
              running: ids(running),
              earlier: ids(running.filter((container) => policy.restarts.has(container.id))),
            }),
      }),
    );
  }
  if (step._tag !== "RowDone") return fail(queueFailure(composeId, title, step));

  const own = step.row;
  const next: ComposeMemory = { ...memory, ...step.memory };
  const late = overdue("verifying", own, next, queuePolicy, now);
  const unsettled =
    late === undefined
      ? proceed({ ...next, settle: undefined })
      : fail(queueFailure(composeId, title, late));
  if (containers === undefined) return unsettled;

  const failed = (
    reason: ComposeFailureReason,
    detail: Omit<
      ConstructorParameters<typeof ComposeDeploymentFailed>[0],
      "composeId" | "deploymentId" | "status" | "reason"
    >,
  ) =>
    fail(
      new ComposeDeploymentFailed({
        composeId,
        deploymentId: own.deploymentId,
        status: own.status,
        reason,
        ...detail,
      }),
    );

  const foreign = containers.find((container) => !isOwnContainer(policy, container));
  if (foreign !== undefined) {
    return fail(
      new ComposeDeploymentAmbiguous({
        composeId,
        deploymentId: own.deploymentId,
        ownStatus: own.status,
        cause: "foreign-container",
        competitorDeploymentIds: [],
        competitorJobCount: 0,
        containerId: short(foreign.id),
      }),
    );
  }
  const daemons = containers.filter((container) => !isOneOff(container));
  const serviceOf = (container: Container) => container.labels[SERVICE_LABEL];
  const orphan = daemons.find(
    (container) => !policy.services.some((service) => service.name === serviceOf(container)),
  );
  if (orphan !== undefined) {
    return failed("config-changed", {
      ...(serviceOf(orphan) === undefined ? {} : { service: serviceOf(orphan)! }),
      containerId: short(orphan.id),
    });
  }

  let ready = true;
  const verified: Record<string, ReadonlyArray<string>> = {};
  for (const service of policy.services) {
    const at = (container: Container) => ({
      service: service.name,
      containerId: short(container.id),
    });
    const mine = daemons.filter((container) => serviceOf(container) === service.name);
    const stale = mine.find((container) => container.labels[REVISION_LABEL] !== service.revision);
    if (stale !== undefined) return failed("config-changed", at(stale));
    if (mine.length !== service.replicas) {
      return failed("wrong-count", {
        service: service.name,
        expected: service.replicas,
        found: mine.length,
      });
    }
    const wanted = routeLabels(
      policy.appName,
      policy.routes.filter((route) => route.service === service.name),
    );
    for (const container of mine) {
      if (container.status === "exited" || container.status === "dead") {
        return failed("exited", { ...at(container), exitCode: container.exitCode });
      }
      const restarts = container.restartCount - (policy.restarts.get(container.id) ?? 0);
      if (restarts >= CRASH_LOOP_FAILURES) {
        // Docker resets the exit code to 0 while a restarted container runs.
        return failed("crash-loop", {
          ...at(container),
          restarts,
          ...(container.status === "running" ? {} : { exitCode: container.exitCode }),
        });
      }
      if (container.health === "unhealthy") return failed("unhealthy", at(container));
      if (!sameLabels(container.labels, wanted)) return failed("route-mismatch", at(container));
      if (
        container.status !== "running" ||
        (container.health !== undefined && container.health !== "healthy")
      ) {
        ready = false;
      }
    }
    verified[service.name] = mine.map((container) => container.id).toSorted();
  }
  if (!ready || late !== undefined) return unsettled;

  const fingerprint = daemons
    .map(
      (container) =>
        `${container.id}:${container.status}:${container.health ?? ""}:${container.restartCount}`,
    )
    .toSorted()
    .join(",");
  const settle =
    memory.settle?.fingerprint === fingerprint ? memory.settle : { since: now, fingerprint };
  if (Duration.isGreaterThanOrEqualTo(elapsed(settle.since, now), policy.settle)) {
    return {
      _tag: "Succeeded",
      result: {
        deploymentId: own.deploymentId,
        title,
        finishedAt: own.finishedAt ?? undefined,
        containers: verified,
      },
    };
  }
  return proceed({ ...next, settle });
};

/** What one Compose rollout must reach. */
export interface ComposeRolloutInput<E = never, R = never> extends ComposeIdentity {
  /** Names the deploy in its row's description, as `alchemy-dokploy <logicalId>`. */
  readonly logicalId: string;
  /** Every service of the rendered file. */
  readonly services: ReadonlyArray<ExpectedService>;
  /** Every enabled domain of the Compose. */
  readonly routes: ReadonlyArray<ComposeRoute>;
  /**
   * The provider's own record says it created the Compose and has not yet
   * sent it a deploy, so an empty container list shows an empty project
   * without the listing of every container.
   */
  readonly neverDeployed?: boolean;
  /** From our row's first listing until the verdict. */
  readonly timeout?: Duration.Duration;
  /** How long the containers must stay ready and unchanged. */
  readonly settle?: Duration.Duration;
  /** Runs between the baseline and the deploy; tests use it to act as another writer. */
  readonly afterBaseline?: Effect.Effect<void, E, R>;
}

/**
 * Deploy the Compose once and wait for the verdict. Call it inside
 * {@link withComposeLock}, after {@link drainCompose} and the writes.
 * Before the send it reads the project's containers with
 * {@link projectInventory}; when they cannot all be shown to be this
 * Compose's, it fails with {@link ComposeContainersUnverifiable} and sends
 * nothing. The deploy is never sent twice.
 *
 * It verifies services that keep running. A one-off service that runs to
 * completion, such as a migration, is not supported: it fails as `exited`
 * when it ends before a poll, and may pass before its exit code is known.
 */
export const rolloutCompose = <E, R, E2 = never, R2 = never>(
  reads: ComposeReads<E, R>,
  drained: ComposeDrained,
  input: ComposeRolloutInput<E2, R2>,
): Effect.Effect<
  ComposeRolloutSucceeded,
  E | E2 | ComposeRolloutFailure | ComposeContainersUnverifiable,
  R | R2
> =>
  runRollout<
    QueueJob,
    ReadonlyArray<Container>,
    Result.Result<ReadonlyArray<Container> | undefined, E>,
    ComposeMemory,
    ComposeRolloutSucceeded,
    ComposeRolloutFailure | E,
    E | E2 | ComposeContainersUnverifiable,
    R | R2
  >(queueReads(reads, input.composeId), {
    subject: subject(input.composeId),
    logicalId: input.logicalId,
    baseline: projectInventory(reads, {
      ...input,
      neverDeployed: input.neverDeployed === true,
      withheld: "deploy",
    }),
    ...(input.afterBaseline === undefined ? {} : { afterBaseline: input.afterBaseline }),
    start: (sent) => {
      const policy: ComposePolicy = {
        composeId: input.composeId,
        appName: input.appName,
        marker: input.marker,
        title: sent.title,
        rowIds: sent.rowIds,
        services: input.services,
        routes: input.routes,
        restarts: new Map(sent.baseline.map((container) => [container.id, container.restartCount])),
        drainStartedAt: drained.startedAt,
        queueTimeout: drained.queueTimeout,
        timeout: input.timeout ?? DEFAULT_TIMEOUT,
        settle: input.settle ?? DEFAULT_SETTLE,
      };
      return {
        memory: initialComposeMemory(sent.competitorJobs),
        // A poll on a server counts only inside the bracket.
        poll: () =>
          Effect.result(
            Effect.map(bracketOf(reads)(readInventory(reads, input.appName)), (inventory) =>
              inventory?._tag === "Complete" ? inventory.containers : undefined,
            ),
          ),
        judge: ({ rows, jobs }, read, memory, now) => {
          const containers = Result.isSuccess(read) ? read.success : undefined;
          const verdict = judgeCompose({ rows, jobs, containers }, memory, policy, now);
          // A verdict reached without the containers, such as our row's
          // failure, wins over a failed read of them; the containers that
          // still run are then left out.
          return Result.isFailure(read) && verdict._tag !== "Failed"
            ? { _tag: "Failed", error: read.failure }
            : verdict;
        },
      };
    },
  });
