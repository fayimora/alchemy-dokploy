import { Data, Effect, Redacted } from "effect";
import * as DockerApi from "./api/docker.ts";
import * as RuntimeLogsApi from "./api/runtimeLogs.ts";
import {
  ApplicationNotInEnvironment,
  ApplicationNotInOrganization,
  ApplicationNotOnServer,
  ApplicationOwnershipChanged,
  type ApplicationAttributes,
} from "./Application.ts";
import { ComposeNotOnServer, ComposeOwnershipChanged, type ComposeAttributes } from "./Compose.ts";
import { isOwnContainer, type ComposeIdentity } from "./internal/ComposeDeploy.ts";
import { serverPlacement } from "./internal/ServerPlacement.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import { MARKER_LABEL, markerLabel } from "./internal/WorkloadMarker.ts";

// Read the recent logs of a workload a stack deployed, for a script or a
// test. Deploy never reads them, and nothing here writes them to state, to
// a span or to an error: the text comes back `Redacted`, and only the
// caller unwraps it. A log holds whatever the workload printed, so treat
// it as a secret.
//
// Each action binds the workload's target and checks the live row against
// its attributes, then checks the container Dokploy will read, and checks
// the row again, and on a server its Swarm node, right before it asks.

/** The most lines one read may ask for. Dokploy allows up to 10000. */
export const MAX_TAIL = 1000;

/**
 * The most characters one read returns. A longer answer keeps its last
 * whole lines within the bound and is marked `truncated`.
 */
export const MAX_CHARACTERS = 1_000_000;

/** What a log read asks for. */
export interface LogOptions {
  /** How many of the last lines to read: a whole number from 1 to {@link MAX_TAIL}. */
  readonly tail: number;
}

/** What a log read of a Compose asks for. */
export interface ComposeLogOptions extends LogOptions {
  /** The service to read. May be left out only when the Compose has one service. */
  readonly service?: string;
  /**
   * The container to read, by id or an id prefix of at least 12 hex
   * digits, when the service has several.
   */
  readonly containerId?: string;
}

/** The logs of a workload. */
export interface RuntimeLogs {
  /**
   * The lines, oldest first, each with Docker's timestamp, and Docker's own
   * error output merged in as Dokploy reads it. It holds whatever the
   * workload printed, secrets included: unwrap it only where it may be shown.
   */
  readonly text: Redacted.Redacted<string>;
  /** How many lines `text` holds. */
  readonly lines: number;
  /** Whether lines were dropped to keep within `tail` or {@link MAX_CHARACTERS}. */
  readonly truncated: boolean;
}

/** The logs of one container of a Compose. */
export interface ComposeLogs extends RuntimeLogs {
  readonly service: string;
  /** The full id of the container read. */
  readonly containerId: string;
}

/** An option of a log read is not one this provider accepts. Nothing was read. */
export class RuntimeLogsInvalidOptions extends Data.TaggedError(
  "Dokploy.RuntimeLogsInvalidOptions",
)<{
  readonly field: "tail" | "service" | "containerId";
}> {
  override get message() {
    const what = {
      tail: `tail must be a whole number from 1 to ${MAX_TAIL}`,
      service: "service must name one of the services the last deploy recorded",
      containerId: "containerId must be at least 12 lowercase hex digits",
    }[this.field];
    return `The log read was refused: ${what}. Nothing was read.`;
  }
}

/** Why the logs of a workload cannot be read safely. */
export type RuntimeLogsReason =
  | "unclaimed"
  | "app-name"
  | "compose-type"
  | "node-unrecorded"
  | "service-required"
  | "no-container"
  | "several-containers"
  | "listing-unwitnessed"
  | "name-collision"
  | "service-unshown"
  | "service-foreign"
  | "container-unverifiable"
  | "container-foreign"
  | "node-unshown";

const REASONS: Record<RuntimeLogsReason, string> = {
  unclaimed: "its attributes record no ownership marker, so it is not shown to be this stack's",
  "app-name":
    "its app name is not the one its attributes record, or holds characters other than lowercase letters, digits and dashes, which Dokploy's container filter would read as a pattern",
  "compose-type": "it is not a docker-compose project, the only type this provider deploys",
  "node-unrecorded":
    "it runs on a server, but its attributes record no Swarm node of that server, so the machine at the server's address is not shown to be the one it runs on",
  "service-required": "it has several services, so the options must name one",
  "no-container": "no container of the service was found on its Docker",
  "several-containers":
    "the service has several containers, so the options must name one by containerId",
  "listing-unwitnessed":
    "the container listing is not shown to come from its Docker, so another container whose name starts with its app name, which Dokploy could read instead, is not ruled out",
  "name-collision":
    "a running container whose name starts with its app name is not shown to be a task container of its Swarm service, and Dokploy reads the first running container whose name does, so it could read that one instead",
  "service-unshown":
    "its Swarm service was neither found by the recorded service id or its app name nor shown absent, so what Dokploy would read is not shown",
  "service-foreign":
    "the Swarm service of its app name does not carry its owner id and ownership marker, so it is not shown to be its own",
  "container-unverifiable":
    "a container Dokploy could read instead could not be inspected, so it is not shown to be its own",
  "container-foreign":
    "a container labelled with its project and the service does not carry its owner id and ownership marker, so it is not shown to be its own",
  "node-unshown":
    "its server did not show the recorded Swarm node right before the read, so the machine at the server's address is not shown to be the one it runs on",
};

/**
 * The logs of the workload are not read: it is not shown to be the
 * recorded one, or the container Dokploy would read is not shown to be
 * its own. Nothing was read.
 */
export class RuntimeLogsUnavailable extends Data.TaggedError("Dokploy.RuntimeLogsUnavailable")<{
  readonly workload: "application" | "compose";
  readonly id: string;
  readonly reason: RuntimeLogsReason;
}> {
  override get message() {
    const what = this.workload === "application" ? "application" : "Compose";
    return `The logs of Dokploy ${what} ${this.id} were not read: ${REASONS[this.reason]}.`;
  }
}

/** Dokploy's app names: lowercase letters, digits and dashes, which no regular expression reads as a pattern. */
const PLAIN_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** A container id or an id prefix that names one container. */
const CONTAINER_ID = /^[0-9a-f]{12,64}$/;

const checkTail = (tail: number) =>
  Number.isInteger(tail) && tail >= 1 && tail <= MAX_TAIL
    ? Effect.succeed(tail)
    : Effect.fail(new RuntimeLogsInvalidOptions({ field: "tail" }));

/**
 * The last `tail` lines of `text`, and at most {@link MAX_CHARACTERS}
 * of them, cut only between lines. A single last line longer than the
 * bound keeps only its end.
 */
export const boundLogs = (text: Redacted.Redacted<string>, tail: number): RuntimeLogs => {
  const all = Redacted.value(text).split("\n");
  if (all.at(-1) === "") all.pop();
  let kept = all.slice(-tail);
  let size = kept.reduce((sum, line) => sum + line.length + 1, -1);
  let first = 0;
  while (size > MAX_CHARACTERS && first < kept.length - 1) {
    size -= kept[first]!.length + 1;
    first += 1;
  }
  kept = kept.slice(first);
  const last = kept.at(-1);
  if (last !== undefined && last.length > MAX_CHARACTERS) kept = [last.slice(-MAX_CHARACTERS)];
  return {
    text: Redacted.make(kept.join("\n")),
    lines: kept.length,
    truncated: kept.length < all.length || (last?.length ?? 0) > MAX_CHARACTERS,
  };
};

/**
 * Where the workload's Docker reads go: the Dokploy host, or the recorded
 * server after `serverPlacement` showed it still runs the recorded node.
 */
const placementOf = Effect.fn(function* (
  serverId: string | null,
  nodeId: string | undefined,
  unavailable: (reason: RuntimeLogsReason) => RuntimeLogsUnavailable,
) {
  if (serverId === null) return DockerApi.LOCAL;
  if (nodeId === undefined) return yield* unavailable("node-unrecorded");
  return yield* serverPlacement(serverId, nodeId);
});

/** Right before the read: on a server, the recorded node is listed again. */
const checkNode = Effect.fn(function* (
  placement: DockerApi.Placement,
  unavailable: (reason: RuntimeLogsReason) => RuntimeLogsUnavailable,
) {
  if (placement._tag === "Server" && !(yield* DockerApi.nodeShown(placement))) {
    return yield* unavailable("node-unshown");
  }
});

/**
 * Fail unless the live application holds the recorded marker label and
 * app name, is in the target's organization and the recorded environment,
 * and runs where its attributes record.
 */
const checkApplication = Effect.fn(function* (
  app: ApplicationAttributes,
  stamp: TargetStamp,
  unavailable: (reason: RuntimeLogsReason) => RuntimeLogsUnavailable,
) {
  const { applicationId } = app;
  const live = yield* RuntimeLogsApi.applicationTarget(applicationId);
  if (live.applicationId !== applicationId || markerLabel(live.labelsSwarm) !== app.markerValue) {
    return yield* new ApplicationOwnershipChanged({ applicationId });
  }
  if (live.appName !== app.appName) return yield* unavailable("app-name");
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return yield* new ApplicationNotInOrganization({ applicationId });
  }
  if (live.environmentId !== app.environmentId) {
    return yield* new ApplicationNotInEnvironment({
      applicationId,
      environmentId: app.environmentId,
    });
  }
  const serverId = app.serverId ?? null;
  if (live.serverId !== serverId) {
    return yield* new ApplicationNotOnServer({ applicationId, serverId, live: live.serverId });
  }
});

/** The name Docker gives a task container of the Swarm service `appName`: `<service>.<slot or node>.<task id>`. */
const taskContainerName = (appName: string) =>
  new RegExp(`^${appName}\\.[a-z0-9]+\\.[a-z0-9]{25}$`);

/** The states `docker ps -a` gives a container that `docker ps`, which Dokploy reads, leaves out. */
const NOT_LISTED_BY_PS = new Set(["created", "exited", "dead"]);

/**
 * Whether an inspected container is a task container of `service`, the
 * application's own: Docker's service labels name it, and Dokploy's owner
 * label names the application.
 */
const isTaskOf = (
  container: DockerApi.ServiceContainer,
  service: DockerApi.Service,
  app: ApplicationAttributes,
) =>
  container.serviceId === service.id &&
  container.serviceName === app.appName &&
  container.applicationId === app.applicationId;

/**
 * The last `tail` lines an application a stack deployed printed, through
 * `application.readLogs`.
 *
 * Dokploy (v0.31.4) reads the first running container whose name starts
 * with the app name, and with none, the Swarm service of that name. So
 * before it asks, this finds the application's Swarm service by the
 * recorded service id or its app name (`DockerApi.resolveService`), which
 * must carry the application id in Dokploy's owner label and the recorded
 * ownership marker, and reads every container on the application's
 * Docker. It refuses with {@link RuntimeLogsUnavailable} when the service
 * is not found or not shown to be the application's, when a running
 * container whose name starts with the app name is not a task container
 * of that service by its name and by its inspection (service id, service
 * name and owner label), or cannot be inspected, or when the listing is
 * not shown to come from that Docker: the panel's own container on the
 * Dokploy host, the server's Traefik on a server. On a server the service,
 * the listing and the inspections are read between two reads of the
 * recorded node. With no running container, Dokploy reads the service
 * found. A container started after the listing is not ruled out.
 *
 * The application must hold the marker label, app name, organization,
 * environment and server its attributes record, read once before the
 * listing and once right before the read; on a server, the recorded node
 * is listed again then too. The read is sent once.
 *
 * The text comes back `Redacted` and bounded (see {@link boundLogs});
 * nothing of it is logged, traced or stored.
 *
 * @example
 * ```typescript
 * const logs = yield* Dokploy.readApplicationLogs(web, { tail: 100 });
 * console.log(Redacted.value(logs.text));
 * ```
 */
export const readApplicationLogs = Effect.fn("Dokploy.readApplicationLogs")(function* (
  app: ApplicationAttributes,
  options: LogOptions,
) {
  const tail = yield* checkTail(options.tail);
  const stamp = yield* (yield* Target).bind(app.target);
  const { applicationId, appName } = app;
  const unavailable = (reason: RuntimeLogsReason) =>
    new RuntimeLogsUnavailable({ workload: "application", id: applicationId, reason });
  if (app.markerValue === undefined || !app.claimed) return yield* unavailable("unclaimed");
  if (!PLAIN_NAME.test(appName)) return yield* unavailable("app-name");
  yield* checkApplication(app, stamp, unavailable);
  const placement = yield* placementOf(app.serverId ?? null, app.nodeId, unavailable);
  const reads = Effect.gen(function* () {
    const resolved = yield* DockerApi.resolveService(
      {
        applicationId,
        appName,
        ...(app.serviceId === undefined ? {} : { serviceId: app.serviceId }),
        neverDeployed: false,
      },
      placement,
    ).pipe(
      Effect.catchTag("Dokploy.ServiceOwnershipUnclear", () => Effect.succeed("foreign" as const)),
    );
    const listing = yield* DockerApi.serverContainers(placement);
    // Every container Dokploy's `docker ps --filter name=^<appName>` could pick.
    const candidates = listing.filter(
      ({ name, state }) => name.startsWith(appName) && !NOT_LISTED_BY_PS.has(state),
    );
    const inspected = yield* Effect.forEach(candidates, ({ containerId }) =>
      DockerApi.inspectServiceContainer(containerId, placement),
    );
    return { resolved, listing, candidates, inspected };
  });
  const read =
    placement._tag === "Server" ? yield* DockerApi.bracketed(placement, reads) : yield* reads;
  if (read === undefined || !DockerApi.listingWitnessed(placement, read.listing)) {
    return yield* unavailable("listing-unwitnessed");
  }
  const { resolved, candidates, inspected } = read;
  if (resolved === "foreign") return yield* unavailable("service-foreign");
  if (resolved._tag !== "Found") return yield* unavailable("service-unshown");
  const { service } = resolved;
  if (service.labels[MARKER_LABEL] !== app.markerValue) {
    return yield* unavailable("service-foreign");
  }
  const task = taskContainerName(appName);
  if (candidates.some(({ name }) => !task.test(name))) return yield* unavailable("name-collision");
  if (inspected.some((container) => container === undefined)) {
    return yield* unavailable("container-unverifiable");
  }
  if (
    !inspected.every((container) => container !== undefined && isTaskOf(container, service, app))
  ) {
    return yield* unavailable("name-collision");
  }
  yield* checkApplication(app, stamp, unavailable);
  yield* checkNode(placement, unavailable);
  const text = yield* RuntimeLogsApi.applicationLogs(applicationId, tail);
  return boundLogs(text, tail);
});

/**
 * Fail unless the live Compose holds the recorded marker and project
 * name, is a docker-compose project in the target's organization and the
 * recorded environment, and runs where its attributes record.
 */
const checkCompose = Effect.fn(function* (
  compose: ComposeAttributes,
  stamp: TargetStamp,
  unavailable: (reason: RuntimeLogsReason) => RuntimeLogsUnavailable,
) {
  const { composeId } = compose;
  const live = yield* RuntimeLogsApi.composeTarget(composeId);
  if (live.composeId !== composeId || live.description !== compose.markerValue) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "description" });
  }
  if (live.appName !== compose.appName) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "appName" });
  }
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "organization" });
  }
  if (live.environmentId !== compose.environmentId) {
    return yield* new ComposeOwnershipChanged({ composeId, reason: "environment" });
  }
  const serverId = compose.serverId ?? null;
  if (live.serverId !== serverId) {
    return yield* new ComposeNotOnServer({ composeId, serverId, live: live.serverId });
  }
  if (live.composeType !== "docker-compose") return yield* unavailable("compose-type");
});

/**
 * The last `tail` lines one container of a Compose a stack deployed
 * printed, through `compose.readLogs`.
 *
 * The service is `options.service`, or the only one the last deploy
 * recorded. Its container is found on the Compose's Docker: a container
 * labelled with the Compose's project and that service, not a one-off
 * run, whose inspection shows the full id it reads. That container must
 * also carry Dokploy's owner label with the Compose's id and the recorded
 * ownership marker (`isOwnContainer`). When the service has several,
 * `options.containerId` names one; otherwise this fails with
 * {@link RuntimeLogsUnavailable}. It fails too when a listed container
 * that could be the one cannot be inspected, or when a container labelled
 * with the project and the service is not shown to be the Compose's.
 * Dokploy reads that full id, after it checks the container's project
 * label itself.
 *
 * The Compose must hold the marker, project name, organization,
 * environment, server and type its attributes record, read once before
 * the container is found and once right before the read; on a server, the
 * recorded node is listed again then too. The read is sent once.
 *
 * The text comes back `Redacted` and bounded (see {@link boundLogs});
 * nothing of it is logged, traced or stored.
 *
 * @example
 * ```typescript
 * const logs = yield* Dokploy.readComposeLogs(stack, { tail: 100, service: "web" });
 * ```
 */
export const readComposeLogs = Effect.fn("Dokploy.readComposeLogs")(function* (
  compose: ComposeAttributes,
  options: ComposeLogOptions,
) {
  const tail = yield* checkTail(options.tail);
  const { containerId } = options;
  if (containerId !== undefined && !CONTAINER_ID.test(containerId)) {
    return yield* new RuntimeLogsInvalidOptions({ field: "containerId" });
  }
  const stamp = yield* (yield* Target).bind(compose.target);
  const { composeId, appName } = compose;
  const unavailable = (reason: RuntimeLogsReason) =>
    new RuntimeLogsUnavailable({ workload: "compose", id: composeId, reason });
  if (compose.markerValue === undefined) return yield* unavailable("unclaimed");
  const service =
    options.service ?? (compose.services.length === 1 ? compose.services[0] : undefined);
  if (service === undefined) return yield* unavailable("service-required");
  if (!compose.services.includes(service)) {
    return yield* new RuntimeLogsInvalidOptions({ field: "service" });
  }
  yield* checkCompose(compose, stamp, unavailable);
  const placement = yield* placementOf(compose.serverId ?? null, compose.nodeId, unavailable);
  const identity: ComposeIdentity = { composeId, appName, marker: compose.markerValue };
  const listed = yield* DockerApi.projectContainers(appName, placement);
  // A listed short id that the asked id does not extend, or the other way
  // round, cannot be the container asked for.
  const potential = listed.filter(
    (line) =>
      containerId === undefined ||
      containerId.startsWith(line.containerId) ||
      line.containerId.startsWith(containerId),
  );
  const inspected = yield* Effect.forEach(potential, (container) =>
    DockerApi.projectContainer(container.containerId, appName, placement),
  );
  if (inspected.some((container) => container === undefined)) {
    return yield* unavailable("container-unverifiable");
  }
  const matching = inspected.filter(
    (container): container is DockerApi.Container =>
      container !== undefined &&
      container.labels["com.docker.compose.project"] === appName &&
      container.labels["com.docker.compose.service"] === service &&
      container.labels["com.docker.compose.oneoff"] !== "True" &&
      (containerId === undefined || container.id.startsWith(containerId)),
  );
  if (matching.some((container) => !isOwnContainer(identity, container))) {
    return yield* unavailable("container-foreign");
  }
  const [chosen] = matching;
  if (chosen === undefined) return yield* unavailable("no-container");
  if (matching.length > 1) return yield* unavailable("several-containers");
  yield* checkCompose(compose, stamp, unavailable);
  yield* checkNode(placement, unavailable);
  const text = yield* RuntimeLogsApi.composeLogs(composeId, chosen.id, tail);
  return { ...boundLogs(text, tail), service, containerId: chosen.id } satisfies ComposeLogs;
});
