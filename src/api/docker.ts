import * as DokployCluster from "@distilled.cloud/dokploy/cluster";
import * as DokployDocker from "@distilled.cloud/dokploy/docker";
import * as DokployDockerVolume from "@distilled.cloud/dokploy/docker_volume";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as DokploySwarm from "@distilled.cloud/dokploy/swarm";
import { Data, Effect, Option, Redacted, Schema, SchemaGetter } from "effect";
import { Timestamp } from "./deployment.ts";
import { UnexpectedResponse } from "./errors.ts";
import { decodeResponse, query, queryNarrowed, type ErrorRule } from "./operation.ts";

/**
 * The API key may not read Docker state, so a rollout cannot be checked.
 * Dokploy lets only owners, admins and members with Docker access do so.
 */
export class RolloutUnverifiable extends Data.TaggedError("Dokploy.RolloutUnverifiable")<{
  readonly operation: string;
}> {
  override get message() {
    return `Dokploy refused ${this.operation} for this API key, so the rollout cannot be verified. Use a key that may read Docker state.`;
  }
}

export type ServiceUnverifiableReason = "absence-unproven" | "id-mismatch";

const UNVERIFIABLE_TAILS: Record<ServiceUnverifiableReason, string> = {
  "absence-unproven":
    "No read found it, and nothing proves it does not exist: Dokploy answers empty on any Docker error.",
  "id-mismatch": "The service listing names it under an id that inspects as another object.",
};

/**
 * What owns a Swarm service: an application or a database engine. Dokploy
 * writes the owner's id to {@link OWNER_LABEL} for every kind.
 */
export type Workload = "application" | "postgres" | "mysql" | "mariadb" | "mongo" | "redis";

/**
 * The workload's Swarm service could neither be found nor shown to be
 * absent, so nothing that depends on it was done.
 */
export class ServiceUnverifiable extends Data.TaggedError("Dokploy.ServiceUnverifiable")<{
  /** The id of the workload, whatever its kind. */
  readonly applicationId: string;
  readonly appName: string;
  /** What owns the service; an application when left out. */
  readonly workload?: Workload;
  readonly reason: ServiceUnverifiableReason;
  /** What was held back: every write, only the deploy, or the delete. */
  readonly withheld: "writes" | "deploy" | "delete";
}> {
  override get message() {
    const withheld = {
      writes: "Nothing was written.",
      deploy: "The deploy was not sent.",
      delete: "Nothing was deleted.",
    }[this.withheld];
    return `The Swarm service ${this.appName} of Dokploy ${this.workload ?? "application"} ${this.applicationId} cannot be verified. ${UNVERIFIABLE_TAILS[this.reason]} ${withheld} Run again.`;
  }
}

/**
 * The Swarm service named for the workload does not carry the workload's
 * id in its `dokploy.application.id` label, so it may belong to something
 * else. Nothing was deployed to it or deleted.
 */
export class ServiceOwnershipUnclear extends Data.TaggedError("Dokploy.ServiceOwnershipUnclear")<{
  /** The id of the workload, whatever its kind. */
  readonly applicationId: string;
  readonly appName: string;
  readonly serviceId: string;
  /** What owns the service; an application when left out. */
  readonly workload?: Workload;
}> {
  override get message() {
    return `The Swarm service ${this.appName} (${this.serviceId}) does not carry the label ${OWNER_LABEL}=${this.applicationId}, so it may not belong to Dokploy ${this.workload ?? "application"} ${this.applicationId}. Nothing was changed; check the service and remove it by hand if it is left over.`;
  }
}

/** The container label Dokploy sets to the workload's id on every service it creates. */
export const OWNER_LABEL = "dokploy.application.id";

const refused: ErrorRule<RolloutUnverifiable> = (failure, operation) =>
  failure._tag === "Forbidden" || failure._tag === "Unauthorized"
    ? new RolloutUnverifiable({ operation })
    : undefined;

/**
 * The Docker a read asks: the Dokploy host's own, or a remote server's,
 * which Dokploy reaches over SSH with the server's key. A remote server is
 * a Swarm of its own, so the same name can be a different object on each.
 * A server carries the id of its one Swarm node as the provider recorded
 * it, which {@link resolveService} needs to prove a lone service absent.
 */
export type Placement =
  | { readonly _tag: "Local" }
  | { readonly _tag: "Server"; readonly serverId: string; readonly nodeId: string };

/** The Dokploy host. Its reads send no `serverId`, exactly as before servers were supported. */
export const LOCAL: Placement = { _tag: "Local" };

/**
 * A remote server by its Dokploy id, with the id of its Swarm node. Dokploy
 * reads an empty `serverId` as the Dokploy host, so neither may be empty.
 */
export const onServer = (serverId: string, nodeId: string): Placement => {
  if (serverId === "" || nodeId === "") {
    throw new Error("A server placement needs a server id and a node id.");
  }
  return { _tag: "Server", serverId, nodeId };
};

/** The request field that sends a read to `placement`: nothing for the Dokploy host. */
export const serverField = (placement: Placement): { readonly serverId?: string } =>
  placement._tag === "Local" ? {} : { serverId: placement.serverId };

/**
 * Dokploy answered a read of a remote server with a listing that holds the
 * Dokploy host's own Swarm service or task container, so it read another
 * Docker than the server's. Nothing was concluded from the read.
 */
export class DockerReadMisplaced extends Data.TaggedError("Dokploy.DockerReadMisplaced")<{
  readonly operation: string;
  readonly serverId: string;
}> {
  override get message() {
    return `Dokploy answered ${this.operation} for server ${this.serverId} with a listing that holds the Dokploy panel's own service, so it did not read that server's Docker. Nothing was concluded from it. Check the server's address in Dokploy.`;
  }
}

// `docker inspect` and `docker service ps` write to stderr when the name or
// id is no Docker object, and Dokploy then answers 200 with an empty body,
// which the SDK reads as `{}` (`deploy/docker.getConfig.service-missing.json`).
const NoObject = Schema.Record(Schema.String, Schema.Never).pipe(
  Schema.decodeTo(Schema.Undefined, {
    decode: SchemaGetter.transform(() => undefined),
    encode: SchemaGetter.transform(() => ({})),
  }),
);

// Docker leaves `ForceUpdate` out while it is 0
// (`deploy/docker.getConfig.service-fresh.json`).
const ForceUpdate = Schema.Number.pipe(Schema.withDecodingDefault(Effect.succeed(0)));

// Inspection holds the env, secrets included, under `ContainerSpec.Env`,
// and Redis's password on its command line under `ContainerSpec.Args`.
// The service's are decoded straight into `Redacted`; the task schema never
// names them, so they are dropped while decoding. Every inspection is
// narrowed inside the call's span (`queryNarrowed`), which ends with the
// narrowed value redacted, so no span ends with any part of the inspection:
// a health check command, labels and settings are free text too.

// Docker leaves out a limit that is not set.
const Resources = Schema.optional(
  Schema.Struct({
    NanoCPUs: Schema.optional(Schema.Number),
    MemoryBytes: Schema.optional(Schema.Number),
  }),
);

// A Swarm setting as Docker reports it. Its fields are compared whole, so
// they are kept as Docker sends them.
const Setting = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));

/**
 * `docker inspect` of a Swarm service. Docker spells the health check
 * `Healthcheck`; Dokploy's own spelling `HealthCheck` is refused, so a
 * health check never passes unread. Fixtures:
 * `deploy/docker.getConfig.service-fresh.json`, `service-update.json`,
 * `service-rollback-first.json`, `service-rollback.json`. The fixtures
 * record the shape of the env and limits but keep no values; Dokploy writes
 * `ContainerSpec.Command`, `Args` and `Env` and `TaskTemplate.Resources`
 * in `mechanizeDockerContainer` (v0.31.4).
 */
const ServiceInspect = Schema.Struct({
  ID: Schema.String,
  Spec: Schema.Struct({
    Name: Schema.String,
    Mode: Schema.Struct({
      Replicated: Schema.optional(Schema.Struct({ Replicas: Schema.Number })),
    }),
    TaskTemplate: Schema.Struct({
      ForceUpdate,
      ContainerSpec: Schema.Struct({
        Image: Schema.String,
        Command: Schema.optional(Schema.Array(Schema.String)),
        Args: Schema.optional(Schema.RedactedFromValue(Schema.Array(Schema.String))),
        Env: Schema.optional(Schema.RedactedFromValue(Schema.Array(Schema.String))),
        Labels: Schema.optional(Schema.Record(Schema.String, Schema.String)),
        Mounts: Schema.optional(
          Schema.Array(
            Schema.Struct({
              Type: Schema.String,
              Source: Schema.optional(Schema.String),
              Target: Schema.String,
              TmpfsOptions: Schema.optional(
                Schema.Struct({ SizeBytes: Schema.optional(Schema.Number) }),
              ),
              // Docker keeps a volume mount's subdirectory in the service
              // spec (`daemon/cluster/convert/container.go:129,418` in
              // moby/moby v28.5.1).
              VolumeOptions: Schema.optional(
                Schema.Struct({ Subpath: Schema.optional(Schema.String) }),
              ),
            }),
          ),
        ),
        Healthcheck: Setting,
        HealthCheck: Schema.optional(Schema.Never),
        StopGracePeriod: Schema.optional(Schema.Number),
        Dir: Schema.optional(Schema.String),
      }),
      Resources: Schema.optional(Schema.Struct({ Limits: Resources, Reservations: Resources })),
      RestartPolicy: Setting,
      Placement: Setting,
      Networks: Schema.optional(Schema.Array(Schema.Struct({ Target: Schema.String }))),
    }),
    UpdateConfig: Setting,
    RollbackConfig: Setting,
    EndpointSpec: Schema.optional(
      Schema.Struct({
        Ports: Schema.optional(
          Schema.Array(
            Schema.Struct({
              Protocol: Schema.optional(Schema.String),
              TargetPort: Schema.optional(Schema.Number),
              PublishedPort: Schema.optional(Schema.Number),
              PublishMode: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  }),
  UpdateStatus: Schema.optional(
    Schema.Struct({ State: Schema.String, StartedAt: Schema.optional(Timestamp) }),
  ),
});

/**
 * `docker inspect` of a Swarm task. Fixtures: `deploy/docker.getConfig.healthy.json`,
 * `deploy/docker.getConfig.rollback.json`.
 */
const TaskInspect = Schema.Struct({
  ServiceID: Schema.String,
  CreatedAt: Timestamp,
  Spec: Schema.Struct({
    ForceUpdate,
    ContainerSpec: Schema.Struct({ Image: Schema.String }),
  }),
});

/**
 * One line of `docker service ps`, as Dokploy parses it. Fixtures:
 * `deploy/docker.getServiceContainersByAppName.*.json`.
 */
const TaskLine = Schema.Struct({
  containerId: Schema.String,
  state: Schema.String,
  currentState: Schema.String,
  error: Schema.String,
});

/** Swarm limits as Dokploy stores them: decimal bytes and NanoCPUs, or `null` when unset. */
export interface Limits {
  readonly memoryLimit: string | null;
  readonly memoryReservation: string | null;
  readonly cpuLimit: string | null;
  readonly cpuReservation: string | null;
}

/** A port the service publishes. */
export interface PublishedPort {
  readonly published: number;
  readonly target: number;
  readonly protocol: string;
  readonly publishMode: string;
}

/** A mount of the service's containers. */
export interface ServiceMount {
  /** `volume`, `bind` or `tmpfs`. */
  readonly type: string;
  /** The volume name or host path; a tmpfs mount has none. */
  readonly source: string | undefined;
  readonly target: string;
  /**
   * The subdirectory of the volume mounted on the target, Docker's
   * `VolumeOptions.Subpath`. Left out, or empty, the whole volume is.
   */
  readonly subpath?: string;
  /** The size of a tmpfs, in bytes, when set. */
  readonly tmpfsBytes?: number;
}

/** Swarm settings as Docker reports them; a field Docker leaves out is absent. */
export interface ServiceSettings {
  readonly healthCheck: Readonly<Record<string, unknown>> | undefined;
  readonly restartPolicy: Readonly<Record<string, unknown>> | undefined;
  readonly updateConfig: Readonly<Record<string, unknown>> | undefined;
  readonly rollbackConfig: Readonly<Record<string, unknown>> | undefined;
  readonly placement: Readonly<Record<string, unknown>> | undefined;
  /** Nanoseconds. */
  readonly stopGracePeriod: number | undefined;
}

/** A Swarm service as the waiter reads it. */
export interface Service {
  /** The full service id. */
  readonly id: string;
  /**
   * `Spec.TaskTemplate.ForceUpdate`. Dokploy raises it by one on every
   * deploy, except LibSQL's, which sends none, so Docker sets it to 0.
   */
  readonly forceUpdate: number;
  readonly image: string;
  /** The replica count, or `undefined` when the service is not in replicated mode. */
  readonly replicas: number | undefined;
  /** `UpdateStatus.State`, or `undefined` before the service's first update. */
  readonly updateState: string | undefined;
  /** When this update started, in milliseconds since the epoch. */
  readonly updateStartedAt?: number;
  /** The entrypoint's words joined by spaces, as Dokploy stores them, or `null` for the image's. */
  readonly command: string | null;
  /** The arguments, or none for the image's. They may hold secrets: compare them, never show them. */
  readonly args: Redacted.Redacted<ReadonlyArray<string>>;
  readonly resources: Limits;
  /** The container env, one `KEY=value` each, sorted. It holds secrets: compare it, never show it. */
  readonly env: Redacted.Redacted<ReadonlyArray<string>>;
  readonly ports: ReadonlyArray<PublishedPort>;
  /** The ids of the networks its tasks join, as Docker reports them. */
  readonly networks: ReadonlyArray<string>;
  /** The container labels, Dokploy's own included. */
  readonly labels: Readonly<Record<string, string>>;
  readonly mounts: ReadonlyArray<ServiceMount>;
  /**
   * The working directory the containers start in, `ContainerSpec.Dir`.
   * Left out, or empty, the image's own.
   */
  readonly workingDir?: string;
  readonly settings: ServiceSettings;
}

/** A task's spec. It never changes for a task id. */
export interface TaskSpec {
  readonly taskId: string;
  /** The full id of the service the task belongs to. */
  readonly serviceId: string;
  /** When Swarm created the task, in milliseconds since the epoch, by the server's clock. */
  readonly createdAt: number;
  readonly forceUpdate: number;
  readonly image: string;
}

/** A task of a service as `docker service ps` lists it, without its free text. */
export interface Task {
  readonly taskId: string;
  /** The desired state, lowercased: `running`, `shutdown`, `ready`. */
  readonly desired: string;
  /** The first word of the current state, lowercased: `running`, `failed`, `preparing`. */
  readonly state: string;
  /** Whether Docker reported an error for the task. */
  readonly hasError: boolean;
  /** The exit code from an error `task: non-zero exit (N)`. */
  readonly exitCode: number | undefined;
}

const limit = (value: number | undefined) =>
  value === undefined || value === 0 ? null : String(value);

const toService = (inspect: typeof ServiceInspect.Type): Service => {
  const { TaskTemplate, Mode, EndpointSpec } = inspect.Spec;
  const { ContainerSpec, Resources } = TaskTemplate;
  return {
    id: inspect.ID,
    forceUpdate: TaskTemplate.ForceUpdate,
    image: ContainerSpec.Image,
    replicas: Mode.Replicated?.Replicas,
    updateState: inspect.UpdateStatus?.State,
    ...(inspect.UpdateStatus?.StartedAt === undefined
      ? {}
      : { updateStartedAt: inspect.UpdateStatus.StartedAt }),
    command:
      ContainerSpec.Command === undefined || ContainerSpec.Command.length === 0
        ? null
        : ContainerSpec.Command.join(" "),
    args: Redacted.make(ContainerSpec.Args === undefined ? [] : Redacted.value(ContainerSpec.Args)),
    resources: {
      memoryLimit: limit(Resources?.Limits?.MemoryBytes),
      memoryReservation: limit(Resources?.Reservations?.MemoryBytes),
      cpuLimit: limit(Resources?.Limits?.NanoCPUs),
      cpuReservation: limit(Resources?.Reservations?.NanoCPUs),
    },
    env: Redacted.make(
      ContainerSpec.Env === undefined ? [] : Redacted.value(ContainerSpec.Env).toSorted(),
    ),
    ports: (EndpointSpec?.Ports ?? []).map((port) => ({
      published: port.PublishedPort ?? 0,
      target: port.TargetPort ?? 0,
      protocol: port.Protocol ?? "tcp",
      publishMode: port.PublishMode ?? "ingress",
    })),
    networks: (TaskTemplate.Networks ?? []).map((network) => network.Target),
    labels: ContainerSpec.Labels ?? {},
    ...(ContainerSpec.Dir === undefined ? {} : { workingDir: ContainerSpec.Dir }),
    mounts: (ContainerSpec.Mounts ?? []).map((mount) => ({
      type: mount.Type,
      source: mount.Source,
      target: mount.Target,
      ...(mount.TmpfsOptions?.SizeBytes === undefined
        ? {}
        : { tmpfsBytes: mount.TmpfsOptions.SizeBytes }),
      ...(mount.VolumeOptions?.Subpath === undefined
        ? {}
        : { subpath: mount.VolumeOptions.Subpath }),
    })),
    settings: {
      healthCheck: ContainerSpec.Healthcheck,
      restartPolicy: TaskTemplate.RestartPolicy,
      updateConfig: inspect.Spec.UpdateConfig,
      rollbackConfig: inspect.Spec.RollbackConfig,
      placement: TaskTemplate.Placement,
      stopGracePeriod: ContainerSpec.StopGracePeriod,
    },
  };
};

// Dokploy trims each line before it strips `Error: `, so the last task's
// empty error arrives as `Error:`.
const toTask = (line: typeof TaskLine.Type): Task => {
  const error = line.error === "Error:" ? "" : line.error;
  const exit = /non-zero exit \((\d+)\)/.exec(error);
  return {
    taskId: line.containerId,
    desired: line.state.toLowerCase(),
    state: (line.currentState.split(" ")[0] ?? "").toLowerCase(),
    hasError: error !== "",
    exitCode: exit === null ? undefined : Number(exit[1]),
  };
};

type Inspected =
  | { readonly kind: "service"; readonly service: Service; readonly name: string }
  | { readonly kind: "task"; readonly spec: Omit<TaskSpec, "taskId"> }
  | { readonly kind: "nothing" }
  // An image tagged `<name>:latest`, as a build tags one with the app name.
  | { readonly kind: "image" }
  // A container or anything else `docker inspect` finds by that name.
  | { readonly kind: "other" };

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `docker inspect` of any id or name. Once a build has tagged
 * `<appName>:latest`, the app name inspects as that image
 * (`extras/docker.getConfig.git-app-name.json`), so only an id is sure to
 * read the service (`service/docker.getConfig.service-by-id.json`).
 */
const inspect = (containerId: string, placement: Placement) =>
  DokployDocker.getDockerConfig({ containerId, ...serverField(placement) }).pipe(
    queryNarrowed(
      "docker.getConfig",
      Schema.Unknown,
      (body): Effect.Effect<Inspected, UnexpectedResponse> => {
        if (!isObject(body) || Object.keys(body).length === 0)
          return Effect.succeed({ kind: "nothing" });
        if (isObject(body.Spec) && "TaskTemplate" in body.Spec) {
          return decodeResponse(
            "docker.getConfig",
            ServiceInspect,
          )(body).pipe(
            Effect.map((decoded) => ({
              kind: "service" as const,
              service: toService(decoded),
              name: decoded.Spec.Name,
            })),
          );
        }
        if ("ServiceID" in body) {
          return decodeResponse(
            "docker.getConfig",
            TaskInspect,
          )(body).pipe(
            Effect.map((decoded) => ({
              kind: "task" as const,
              spec: {
                serviceId: decoded.ServiceID,
                createdAt: decoded.CreatedAt,
                forceUpdate: decoded.Spec.ForceUpdate,
                image: decoded.Spec.ContainerSpec.Image,
              },
            })),
          );
        }
        return Effect.succeed(
          Array.isArray(body.RepoTags) && body.RepoTags.includes(`${containerId}:latest`)
            ? { kind: "image" }
            : { kind: "other" },
        );
      },
      refused,
    ),
  );

/** A port an inspected container or service publishes. */
export interface PublishedBinding {
  /** The port on the host. */
  readonly published: number;
  /** The port inside the container. */
  readonly target: number;
  /** `tcp`, `udp` or `sctp`. */
  readonly protocol: string;
  /**
   * The host address the port is bound to: one address, `0.0.0.0` for every
   * IPv4 address, or `::` for every IPv6 address. Left out when it is bound
   * to every address of both.
   */
  readonly hostIp?: string;
}

/**
 * What `docker inspect <name>` finds, reduced to what the instance lookups
 * read. A container named `name` keeps its state, image reference and
 * the bindings Docker published for it. A Swarm service
 * named `name` keeps its id, version, image reference and the ports its
 * endpoint spec asks for. Anything else is `other`.
 */
export type NamedObject =
  | {
      readonly kind: "container";
      /**
       * `true` when its state is `running`, `false` for another state Docker
       * gives a container, and `"unknown"` for anything else.
       */
      readonly running: boolean | "unknown";
      readonly image: string;
      readonly ports: ReadonlyArray<PublishedBinding>;
    }
  | {
      readonly kind: "service";
      readonly id: string;
      /** `Version.Index`, which every change to the service raises. */
      readonly version: number;
      readonly image: string;
      readonly ports: ReadonlyArray<PublishedBinding>;
    }
  | { readonly kind: "nothing" }
  | { readonly kind: "other" };

const NamedContainer = Schema.Struct({
  Name: Schema.String,
  State: Schema.Struct({ Status: Schema.String }),
  Config: Schema.Struct({ Image: Schema.String }),
  NetworkSettings: Schema.Struct({
    Ports: Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.NullOr(
          Schema.Array(Schema.Struct({ HostIp: Schema.String, HostPort: Schema.String })),
        ),
      ),
    ),
  }),
});

const NamedService = Schema.Struct({
  ID: Schema.String,
  Version: Schema.Struct({ Index: Schema.Number }),
  Spec: Schema.Struct({
    Name: Schema.String,
    TaskTemplate: Schema.Struct({ ContainerSpec: Schema.Struct({ Image: Schema.String }) }),
    EndpointSpec: Schema.optional(
      Schema.Struct({
        Ports: Schema.optional(
          Schema.Array(
            Schema.Struct({
              Protocol: Schema.String,
              TargetPort: Schema.Number,
              PublishedPort: Schema.Number,
            }),
          ),
        ),
      }),
    ),
  }),
});

/** The states Docker gives a container that does not run. */
const CONTAINER_STOPPED = new Set([
  "created",
  "paused",
  "restarting",
  "removing",
  "exited",
  "dead",
]);

/** The states `docker service ps` shows for a task that does not run. */
const TASK_STOPPED = new Set([
  "new",
  "allocated",
  "pending",
  "assigned",
  "accepted",
  "preparing",
  "ready",
  "starting",
  "complete",
  "shutdown",
  "failed",
  "rejected",
  "remove",
  "orphaned",
]);

/** Whether `state` is `running`, another of the `stopped` states, or anything else. */
const runningState = (state: string, stopped: ReadonlySet<string>): boolean | "unknown" =>
  state === "running" ? true : stopped.has(state) ? false : "unknown";

/** The addresses that bind a port on every interface of one address family. */
const WILDCARDS = new Set(["0.0.0.0", "::"]);

/**
 * One binding with no `hostIp` in place of the bindings of a port on both
 * `0.0.0.0` and `::`. A port bound on only one of them keeps its address,
 * so an IPv4-only or IPv6-only binding stays one.
 */
const pairWildcards = (
  bindings: ReadonlyArray<PublishedBinding>,
): ReadonlyArray<PublishedBinding> => {
  const port = (binding: PublishedBinding) =>
    JSON.stringify([binding.published, binding.target, binding.protocol]);
  const families = new Map<string, Set<string>>();
  for (const binding of bindings) {
    if (binding.hostIp === undefined || !WILDCARDS.has(binding.hostIp)) continue;
    const seen = families.get(port(binding)) ?? new Set();
    families.set(port(binding), seen.add(binding.hostIp));
  }
  return bindings.map(({ hostIp, ...binding }) =>
    hostIp !== undefined && !(WILDCARDS.has(hostIp) && families.get(port(binding))?.size === 2)
      ? { ...binding, hostIp }
      : binding,
  );
};

/** The bindings without repeats, in a fixed order. */
const distinct = (bindings: ReadonlyArray<PublishedBinding>): ReadonlyArray<PublishedBinding> => {
  const byKey = new Map<string, PublishedBinding>();
  for (const binding of bindings) {
    const key = [binding.target, binding.published, binding.protocol, binding.hostIp ?? ""];
    byKey.set(JSON.stringify(key), binding);
  }
  return [...byKey.values()].sort(
    (a, b) =>
      a.target - b.target ||
      a.published - b.published ||
      a.protocol.localeCompare(b.protocol) ||
      (a.hostIp ?? "").localeCompare(b.hostIp ?? ""),
  );
};

const PORT_NUMBER = /^\d+$/;

/**
 * The bindings Docker published for a container, from
 * `NetworkSettings.Ports`, keyed `<target>/<protocol>`: every host port
 * of each target while it runs, none once it stopped. `undefined` when a
 * key or a host port is not a port number.
 */
const containerBindings = (
  ports: typeof NamedContainer.Type.NetworkSettings.Ports,
): ReadonlyArray<PublishedBinding> | undefined => {
  const bindings: Array<PublishedBinding> = [];
  for (const [key, hosts] of Object.entries(ports ?? {})) {
    const [target = "", protocol = ""] = key.split("/");
    if (!PORT_NUMBER.test(target) || protocol === "") return undefined;
    for (const host of hosts ?? []) {
      if (!PORT_NUMBER.test(host.HostPort)) return undefined;
      bindings.push({
        published: Number(host.HostPort),
        target: Number(target),
        protocol,
        ...(host.HostIp === "" ? {} : { hostIp: host.HostIp }),
      });
    }
  }
  return distinct(pairWildcards(bindings));
};

/** The allowlisted fields of `docker inspect <name>`; every other field, the env included, is dropped. */
const projectNamed =
  (name: string) =>
  (body: unknown): NamedObject => {
    if (!isObject(body)) return { kind: "other" };
    if (Object.keys(body).length === 0) return { kind: "nothing" };
    if (Schema.is(NamedService)(body) && body.Spec.Name === name) {
      return {
        kind: "service",
        id: body.ID,
        version: body.Version.Index,
        image: body.Spec.TaskTemplate.ContainerSpec.Image,
        ports: distinct(
          (body.Spec.EndpointSpec?.Ports ?? []).map((port) => ({
            published: port.PublishedPort,
            target: port.TargetPort,
            protocol: port.Protocol,
          })),
        ),
      };
    }
    if (Schema.is(NamedContainer)(body) && body.Name === `/${name}`) {
      const ports = containerBindings(body.NetworkSettings.Ports);
      if (ports === undefined) return { kind: "other" };
      return {
        kind: "container",
        running: runningState(body.State.Status, CONTAINER_STOPPED),
        image: body.Config.Image,
        ports,
      };
    }
    return { kind: "other" };
  };

const isNamedObject = (value: unknown): value is NamedObject =>
  isObject(value) && typeof value.kind === "string";

/**
 * Decodes an inspection straight to its {@link NamedObject}. The schema
 * makes the projection, so the call's provider span ends with the
 * projection alone, never with the inspection and its env.
 */
const Named = (name: string) =>
  Schema.Unknown.pipe(
    Schema.decodeTo(Schema.declare(isNamedObject), {
      decode: SchemaGetter.transform(projectNamed(name)),
      encode: SchemaGetter.transform((named) => named),
    }),
  );

/**
 * What `docker inspect <name>` finds (see {@link NamedObject}). Docker
 * looks for a container of that name before a service. Dokploy answers an
 * empty body when Docker writes to stderr, for a missing name and for any
 * Docker error alike, so `nothing` never proves that the name is free
 * (`deploy/docker.getConfig.service-missing.json`,
 * `settings-risky/reads/docker.getConfig.traefik.json`,
 * `settings-risky/monitoring/docker.getConfig.first.json`).
 */
export const inspectNamed = (name: string, placement: Placement) =>
  DokployDocker.getDockerConfig({ containerId: name, ...serverField(placement) }).pipe(
    query("docker.getConfig", Named(name)),
  );

/** A line of `docker service ps <service>`, reduced to two bounded values. */
export interface TaskState {
  /**
   * Whether it names a task of the service: `<service>.<slot>`, or
   * `<service>.<node id>` for a global service.
   */
  readonly own: boolean;
  /**
   * `true` when its current state is `running`, `false` for another state
   * Docker gives a task, and `"unknown"` for anything else, such as the
   * empty state Dokploy reports when the field is missing.
   */
  readonly running: boolean | "unknown";
}

const TaskStateLine = Schema.Struct({ name: Schema.String, currentState: Schema.String });

const TaskStateSchema = Schema.Struct({
  own: Schema.Boolean,
  running: Schema.Union([Schema.Boolean, Schema.Literal("unknown")]),
});

/**
 * Decodes the listing straight to {@link TaskState}s, so the call's span
 * ends with them alone, never with a task's name or state text.
 */
const TaskStates = (service: string) =>
  Schema.Union([Schema.Array(TaskStateLine), NoObject]).pipe(
    Schema.decodeTo(Schema.Array(TaskStateSchema), {
      decode: SchemaGetter.transform((lines) =>
        (lines ?? []).map((line): TaskState => ({
          own:
            line.name.startsWith(`${service}.`) &&
            /^[a-z0-9]+$/.test(line.name.slice(service.length + 1)),
          // Docker writes the state, then when it began: `Running 5 minutes ago`.
          running: runningState(
            (line.currentState.split(" ")[0] ?? "").toLowerCase(),
            TASK_STOPPED,
          ),
        })),
      ),
      encode: SchemaGetter.transform((states) =>
        states.map((state) => ({
          name: state.own ? `${service}.1` : "",
          currentState: { true: "Running", false: "Shutdown", unknown: "" }[`${state.running}`],
        })),
      ),
    }),
  );

/**
 * The tasks of the Swarm service `name`, current and past, on every node
 * of the Swarm: `docker service ps` asks the Swarm, not the local Docker.
 * Dokploy answers `[]` whenever the command writes to stderr, for a
 * missing service and any Docker error alike, so only a listed task proves
 * anything (`settings-risky/monitoring/docker.getServiceContainersByAppName.after-clean.json`,
 * `deploy/docker.getServiceContainersByAppName.missing.json`).
 */
export const serviceTaskStates = (name: string, placement: Placement) =>
  DokployDocker.getDockerServiceContainersByAppName({
    appName: name,
    ...serverField(placement),
  }).pipe(query("docker.getServiceContainersByAppName", TaskStates(name)));

/** Dokploy's own Swarm network, which every service it deploys joins by default. */
export const DEFAULT_NETWORK = "dokploy-network";

const NetworkInspect = Schema.Struct({ Id: Schema.String, Name: Schema.String });

/**
 * The id of {@link DEFAULT_NETWORK}, as a service's task template names
 * it, or `undefined` when Docker shows no such network.
 * Fixture: `databases/docker.getConfig.postgres.json` joins it by id.
 */
export const defaultNetworkId = (placement: Placement) =>
  DokployDocker.getDockerConfig({ containerId: DEFAULT_NETWORK, ...serverField(placement) }).pipe(
    queryNarrowed(
      "docker.getConfig",
      Schema.Unknown,
      (body) =>
        Schema.is(NetworkInspect)(body) && body.Name === DEFAULT_NETWORK
          ? Effect.succeed<string | undefined>(body.Id)
          : Effect.succeed(undefined),
      refused,
    ),
  );

/** The spec of the task `taskId`, or `undefined` when Docker no longer has it. */
export const taskSpec = (taskId: string, placement: Placement) =>
  Effect.map(inspect(taskId, placement), (inspected): TaskSpec | undefined =>
    inspected.kind === "task" ? { taskId, ...inspected.spec } : undefined,
  );

/**
 * The tasks of the service `appName`, current and past. Dokploy answers
 * `[]` whenever `docker service ps` writes to stderr, so an empty list means
 * no tasks or no service, never that the service is healthy
 * (`deploy/docker.getServiceContainersByAppName.missing.json`).
 */
export const tasks = (appName: string, placement: Placement) =>
  DokployDocker.getDockerServiceContainersByAppName({ appName, ...serverField(placement) }).pipe(
    queryNarrowed(
      "docker.getServiceContainersByAppName",
      Schema.Union([Schema.Array(TaskLine), NoObject]),
      (lines) => Effect.succeed<ReadonlyArray<Task>>(lines === undefined ? [] : lines.map(toTask)),
      refused,
    ),
  );

/** A container of a Compose project as `docker ps -a` lists it, without its free text. */
export interface ProjectContainer {
  /** The short id. */
  readonly containerId: string;
  readonly name: string;
  /** `running`, `restarting`, `exited`, ... */
  readonly state: string;
}

/**
 * One line of `docker ps -a` as Dokploy parses it. Fixture:
 * `compose/deploy/docker.getContainersByAppNameMatch.docker-compose.json`.
 */
const ContainerLine = Schema.Struct({
  containerId: Schema.String,
  name: Schema.String,
  state: Schema.String,
});

/**
 * The containers labelled `com.docker.compose.project=<appName>`, whatever
 * their name. Dokploy answers `[]` whenever `docker ps` writes to stderr,
 * so an empty list never proves that the project has no container
 * (`compose/failures/docker.getContainersByAppNameMatch.fresh-missing-image.json`).
 */
export const projectContainers = (appName: string, placement: Placement) =>
  DokployDocker.getDockerContainersByAppNameMatch({
    appName,
    appType: "docker-compose",
    ...serverField(placement),
  }).pipe(
    query(
      "docker.getContainersByAppNameMatch",
      Schema.Union([Schema.Array(ContainerLine), NoObject]),
      refused,
    ),
    Effect.map((lines): ReadonlyArray<ProjectContainer> => lines ?? []),
  );

/**
 * Every container on the server, Dokploy's own included, as `docker ps -a`
 * lists it. `docker.getContainers` leaves out every name that holds
 * `dokploy`, so this asks `docker.getContainersByAppNameMatch` without an
 * app type: Dokploy pipes the listing through `grep '^.*Name: <appName>'`,
 * a regular expression, and the app name `.` matches every line. Dokploy
 * answers `[]` when `grep` matches nothing and on any error, so only a
 * listing that {@link listingWitnessed} shows that Docker was read
 * (`compose/absence/docker.getContainersByAppNameMatch.all-absence-failed.json`).
 * A remote server's listing that holds the panel's own task container came
 * from the Dokploy host and fails with {@link DockerReadMisplaced}.
 */
export const serverContainers = (placement: Placement) =>
  DokployDocker.getDockerContainersByAppNameMatch({ appName: ".", ...serverField(placement) }).pipe(
    query(
      "docker.getContainersByAppNameMatch",
      Schema.Union([Schema.Array(ContainerLine), NoObject]),
      refused,
    ),
    Effect.flatMap((lines) => {
      const listed: ReadonlyArray<ProjectContainer> = lines ?? [];
      return placement._tag === "Server" && listed.some(isDokployContainer)
        ? Effect.fail(
            new DockerReadMisplaced({
              operation: "docker.getContainersByAppNameMatch",
              serverId: placement.serverId,
            }),
          )
        : Effect.succeed(listed);
    }),
  );

/**
 * Whether a listed container is Dokploy's own: the task container of its
 * Swarm service `dokploy`, which Docker names `dokploy.<slot>.<task id>`.
 */
export const isDokployContainer = (container: ProjectContainer) =>
  /^dokploy\.\d+\.[a-z0-9]{25}$/.test(container.name);

/**
 * The container Dokploy's install starts Traefik in on a remote server
 * (`createTraefikInstance` in `setup/server-setup.ts`, v0.31.4).
 */
export const TRAEFIK_CONTAINER = "dokploy-traefik";

/**
 * Whether a listing from {@link serverContainers} shows that Docker was
 * read. On the Dokploy host it must hold the panel's own task container. A
 * remote server runs no panel, so there it must hold {@link TRAEFIK_CONTAINER},
 * which `docker ps -a` lists whether it runs or not.
 */
export const listingWitnessed = (placement: Placement, listing: ReadonlyArray<ProjectContainer>) =>
  listing.some(
    placement._tag === "Local"
      ? isDokployContainer
      : (container) => container.name === TRAEFIK_CONTAINER,
  );

/** A mount of a container. */
export interface ContainerMount {
  /** `volume`, `bind` or `tmpfs`. */
  readonly type: string;
  /** The host path; for a volume, the path of its data on the host. */
  readonly source: string | undefined;
  /** The volume name; a bind has none. */
  readonly name: string | undefined;
  readonly destination: string;
}

/** A container as `docker inspect` shows it, narrowed to what a Compose rollout checks. */
export interface Container {
  /** The full id. */
  readonly id: string;
  /** When Docker created it, in milliseconds since the epoch, by the server's clock. */
  readonly createdAt: number;
  /** `created`, `running`, `paused`, `restarting`, `removing`, `exited` or `dead`. */
  readonly status: string;
  readonly exitCode: number;
  /** `starting`, `healthy` or `unhealthy`, or `undefined` with no health check. */
  readonly health: string | undefined;
  readonly restartCount: number;
  readonly mounts: ReadonlyArray<ContainerMount>;
  /** Only the labels in {@link isProjectLabel}. */
  readonly labels: Readonly<Record<string, string>>;
}

const PROJECT_LABELS = new Set([
  "com.docker.compose.project",
  "com.docker.compose.service",
  "com.docker.compose.oneoff",
  "com.docker.compose.container-number",
  OWNER_LABEL,
  "traefik.enable",
  "traefik.docker.network",
]);

/**
 * Whether a container label is one a Compose rollout reads: Compose's
 * project, service and one-off labels, Dokploy's owner id, the provider's
 * own labels (`run.alchemy.`, a prefix the provider refuses in a file), and
 * the Traefik labels Dokploy writes for the project's domains, whose names
 * start with `<appName>-`. Any other label may carry a value from the file,
 * so none is kept.
 */
export const isProjectLabel = (appName: string, key: string) =>
  PROJECT_LABELS.has(key) ||
  key.startsWith("run.alchemy.") ||
  key.startsWith(`traefik.http.routers.${appName}-`) ||
  key.startsWith(`traefik.http.services.${appName}-`);

// The inspection holds the env after interpolation under `Config.Env`, and
// the command, health check output and image labels; none is named here,
// so they are dropped while decoding. Fixtures: `compose/deploy/docker.getConfig.box.json`,
// `web-with-domain.json`, `compose/failures/docker.getConfig.crash.json`,
// `unhealthy.json`. They keep `Created` by type only.
const ContainerInspect = Schema.Struct({
  Id: Schema.String,
  Created: Timestamp,
  State: Schema.Struct({
    Status: Schema.String,
    ExitCode: Schema.Number,
    Health: Schema.optional(Schema.Struct({ Status: Schema.String })),
  }),
  RestartCount: Schema.Number,
  Mounts: Schema.Array(
    Schema.Struct({
      Type: Schema.String,
      Source: Schema.optional(Schema.String),
      Name: Schema.optional(Schema.String),
      Destination: Schema.String,
    }),
  ),
  Config: Schema.Struct({ Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)) }),
});

/**
 * `docker inspect` of a container of the project `appName`, or `undefined`
 * when the id names no container: Docker then writes to stderr and Dokploy
 * answers an empty body, as for a missing service
 * (`deploy/docker.getConfig.service-missing.json`), or the id names another
 * kind of object.
 */
export const projectContainer = (containerId: string, appName: string, placement: Placement) =>
  DokployDocker.getDockerConfig({ containerId, ...serverField(placement) }).pipe(
    queryNarrowed(
      "docker.getConfig",
      Schema.Unknown,
      (body): Effect.Effect<Container | undefined, UnexpectedResponse> => {
        if (!isObject(body) || !isObject(body.State) || !isObject(body.Config)) {
          return Effect.undefined;
        }
        return Effect.map(
          decodeResponse("docker.getConfig", ContainerInspect)(body),
          (inspected): Container | undefined =>
            inspected.Id.startsWith(containerId)
              ? {
                  id: inspected.Id,
                  createdAt: inspected.Created,
                  status: inspected.State.Status,
                  exitCode: inspected.State.ExitCode,
                  health: inspected.State.Health?.Status,
                  restartCount: inspected.RestartCount,
                  mounts: inspected.Mounts.map((mount) => ({
                    type: mount.Type,
                    source: mount.Source,
                    name: mount.Name,
                    destination: mount.Destination,
                  })),
                  labels: Object.fromEntries(
                    Object.entries(inspected.Config.Labels ?? {}).filter(([key]) =>
                      isProjectLabel(appName, key),
                    ),
                  ),
                }
              : undefined,
        );
      },
      refused,
    ),
  );

/** The image label that carries a generated Service's bundle hash. */
export const BUNDLE_LABEL = "run.alchemy.service.bundle";

/** A running container of a Swarm service, as `docker ps` lists it. */
export interface SwarmContainer {
  /** The short id. */
  readonly containerId: string;
  /** `<service>.<slot>.<task id>`. */
  readonly name: string;
  readonly state: string;
}

// A short or full container id. Dokploy writes `No container id` for a
// line it cannot split, which this refuses.
const ContainerId = Schema.String.check(
  Schema.makeFilter((text) => /^[0-9a-f]{12,64}$/.test(text)),
);

const SwarmContainerLine = Schema.Struct({
  containerId: ContainerId,
  name: Schema.String,
  state: Schema.String,
});

/**
 * The running containers of the Swarm service `appName`: `docker ps`
 * filtered on the label `com.docker.swarm.service.name`, so stopped
 * containers are left out. Dokploy answers `[]` or nothing whenever
 * `docker ps` fails, so an empty list never proves that nothing runs.
 * Fixture: `runtime/identity/docker.getContainersByAppLabel.upload-2.json`.
 */
export const listRunningSwarmContainers = (appName: string, placement: Placement) =>
  DokployDocker.getDockerContainersByAppLabel({
    appName,
    type: "swarm",
    ...serverField(placement),
  }).pipe(
    query(
      "docker.getContainersByAppLabel",
      Schema.Union([Schema.Array(SwarmContainerLine), NoObject]),
      refused,
    ),
    Effect.map((lines): ReadonlyArray<SwarmContainer> => lines ?? []),
  );

/** A Swarm service's container as `docker inspect` shows it, narrowed to what proves the code it runs. */
export interface ServiceContainer {
  /** The full id. */
  readonly id: string;
  /** The immutable image id, `sha256:` and 64 hex digits. `Config.Image`, a tag, is not kept. */
  readonly image: string;
  /** `created`, `running`, `paused`, `restarting`, `removing`, `exited` or `dead`. */
  readonly status: string;
  /** `starting`, `healthy` or `unhealthy`, or `undefined` with no health check. */
  readonly health: string | undefined;
  /** When the process last started, in milliseconds since the epoch, by the server's clock. */
  readonly startedAt: number;
  readonly restartCount: number;
  /** The {@link BUNDLE_LABEL} the image carries. */
  readonly bundle: string | undefined;
  /** The {@link OWNER_LABEL} Dokploy sets to the application id. */
  readonly applicationId: string | undefined;
  /** The Swarm service and task the container runs, from Docker's own labels. */
  readonly serviceId: string | undefined;
  readonly serviceName: string | undefined;
  readonly taskId: string | undefined;
}

// The inspection holds the env under `Config.Env`, the health check's
// output, the command and every image label; none is named here, so they
// are dropped while decoding. Fixtures:
// `runtime/identity/docker.getConfig.upload-2-container.json`, which keeps
// the label, image and state, and records the other fields by type.
const ServiceContainerInspect = Schema.Struct({
  Id: Schema.String.check(Schema.makeFilter((text) => /^[0-9a-f]{64}$/.test(text))),
  Image: Schema.String.check(Schema.makeFilter((text) => /^sha256:[0-9a-f]{64}$/.test(text))),
  RestartCount: Schema.Number,
  State: Schema.Struct({
    Status: Schema.String,
    StartedAt: Timestamp,
    Health: Schema.optional(Schema.Struct({ Status: Schema.String })),
  }),
  Config: Schema.Struct({ Labels: Schema.NullOr(Schema.Record(Schema.String, Schema.String)) }),
});

/**
 * `docker inspect` of the running container `containerId`, a short id from
 * {@link listRunningSwarmContainers}, or `undefined` when the id names no
 * container any more (Docker then writes to stderr and Dokploy answers an
 * empty body), names another kind of object, such as a service, task or
 * image, or inspects as a container whose full id does not start with it.
 * A container whose id, image id or state does not have the expected shape
 * fails with `UnexpectedResponse`.
 */
export const inspectServiceContainer = (containerId: string, placement: Placement) =>
  DokployDocker.getDockerConfig({ containerId, ...serverField(placement) }).pipe(
    queryNarrowed(
      "docker.getConfig",
      Schema.Unknown,
      (body): Effect.Effect<ServiceContainer | undefined, UnexpectedResponse> => {
        if (!isObject(body) || !isObject(body.State) || !isObject(body.Config)) {
          return Effect.undefined;
        }
        return Effect.map(
          decodeResponse("docker.getConfig", ServiceContainerInspect)(body),
          (inspected): ServiceContainer | undefined => {
            if (containerId.length < 12 || !inspected.Id.startsWith(containerId)) return undefined;
            const labels = inspected.Config.Labels ?? {};
            return {
              id: inspected.Id,
              image: inspected.Image,
              status: inspected.State.Status,
              health: inspected.State.Health?.Status,
              startedAt: inspected.State.StartedAt,
              restartCount: inspected.RestartCount,
              bundle: labels[BUNDLE_LABEL],
              applicationId: labels[OWNER_LABEL],
              serviceId: labels["com.docker.swarm.service.id"],
              serviceName: labels["com.docker.swarm.service.name"],
              taskId: labels["com.docker.swarm.task.id"],
            };
          },
        );
      },
      refused,
    ),
  );

/**
 * One line of `docker service ls`. Its `ID` is the short id. Fixture:
 * `service/swarm.getNodeApps.after-deploy.json`.
 */
const ServiceLine = Schema.Struct({ ID: Schema.String, Name: Schema.String });

/**
 * The Swarm services on the server, by short id and name. Dokploy leaves
 * out every name that starts `dokploy-`, and answers `[]` or nothing on
 * any error, so a name missing from the list proves nothing. A remote
 * server's listing that holds the panel's own service `dokploy` came from
 * the Dokploy host and fails with {@link DockerReadMisplaced}.
 */
export const listServices = (placement: Placement) =>
  DokploySwarm.getSwarmNodeApps({ ...serverField(placement) }).pipe(
    query("swarm.getNodeApps", Schema.Union([Schema.Array(ServiceLine), NoObject]), refused),
    Effect.flatMap((lines) => {
      const listed = lines ?? [];
      return placement._tag === "Server" && listed.some((line) => line.Name === "dokploy")
        ? Effect.fail(
            new DockerReadMisplaced({
              operation: "swarm.getNodeApps",
              serverId: placement.serverId,
            }),
          )
        : Effect.succeed(listed);
    }),
  );

/** A Swarm node, without its host name or address. */
export interface SwarmNode {
  readonly id: string;
  readonly status: string;
  readonly availability: string;
}

const NodeLine = Schema.Struct({
  ID: Schema.String,
  Status: Schema.String,
  Availability: Schema.String,
});

/**
 * The nodes of the server's Swarm, or `undefined` when Dokploy could not
 * read them: it answers nothing on any error, never a partial list.
 * Fixture: `service/swarm.getNodes.json`.
 */
export const nodes = (placement: Placement) =>
  DokploySwarm.getSwarmNodes({ ...serverField(placement) }).pipe(
    query("swarm.getNodes", Schema.Union([Schema.Array(NodeLine), NoObject]), refused),
    Effect.map((lines): ReadonlyArray<SwarmNode> | undefined =>
      lines === undefined || lines.length === 0
        ? undefined
        : lines.map((line) => ({
            id: line.ID,
            status: line.Status,
            availability: line.Availability,
          })),
    ),
  );

/** A Swarm node as Docker's API lists it, without its host name, address or labels. */
export interface ClusterNode {
  readonly id: string;
  /** `manager` or `worker`. */
  readonly role: string;
  /** `active`, `pause` or `drain`. */
  readonly availability: string;
  /** `ready`, `down`, `disconnected` or `unknown`. */
  readonly state: string;
}

const ClusterNodeLine = Schema.Struct({
  ID: Schema.String,
  Spec: Schema.Struct({ Role: Schema.String, Availability: Schema.String }),
  Status: Schema.Struct({ State: Schema.String }),
});

/**
 * The nodes of the Swarm, through Docker's API rather than the CLI. For a
 * remote server Dokploy opens an SSH connection for it and catches no
 * error, so this fails when the server cannot be reached instead of
 * answering empty (`cluster.getNodes` in `routers/cluster.ts`, `DockerNode`
 * in `services/cluster.ts`, v0.31.4). Not yet seen on a remote server.
 */
export const clusterNodes = (placement: Placement) =>
  DokployCluster.getClusterNodes({ ...serverField(placement) }).pipe(
    query("cluster.getNodes", Schema.Array(ClusterNodeLine), refused),
    Effect.map((lines) =>
      lines.map((line): ClusterNode => ({
        id: line.ID,
        role: line.Spec.Role,
        availability: line.Spec.Availability,
        state: line.Status.State,
      })),
    ),
  );

/** What {@link resolveService} concluded. */
export type ServiceResolution =
  | { readonly _tag: "Found"; readonly service: Service }
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Unverifiable"; readonly reason: ServiceUnverifiableReason };

/** What {@link resolveService} looks for. */
export interface ServiceQuery {
  /** The id of the workload, whatever its kind. */
  readonly applicationId: string;
  readonly appName: string;
  /** What owns the service; an application when left out. */
  readonly workload?: Workload;
  /** A service id recorded earlier. Only a hint: it is checked like any other. */
  readonly serviceId?: string;
  /**
   * The provider's own record says it created the application and has not
   * sent it a deploy. Only then, and only on the Dokploy host, can empty
   * answers mean there is no service. On a server they need the server's
   * own proof, since someone else may have deployed a service of the name.
   */
  readonly neverDeployed: boolean;
}

type ServerPlacement = Extract<Placement, { readonly _tag: "Server" }>;

/**
 * Whether `cluster.getNodes` on the server lists exactly one node, the one
 * recorded for it, as a ready and active manager, read once with no retry.
 * Another machine at the server's address has another node id, so this
 * tells the recorded server from one that took its place. Dokploy answers
 * with the whole Swarm the server's Docker sees, not the node that
 * answered (`R/cluster.ts:17-36`, Dokploy v0.31.4), so a Swarm another
 * manager joined lists the recorded node from either machine and proves
 * nothing. Any failure reads as `false`.
 */
const nodeListed = (placement: ServerPlacement) =>
  clusterNodes(placement).pipe(
    Retry.none,
    Effect.map(
      ([node, ...others]) =>
        others.length === 0 &&
        node?.id === placement.nodeId &&
        node.role === "manager" &&
        node.availability === "active" &&
        node.state === "ready",
    ),
    Effect.orElseSucceed(() => false),
  );

/**
 * How long a bracketed proof may take, by the wall clock, from the first
 * read of the server's node to the last. It holds six reads, each of which
 * Dokploy makes over its own SSH connection. A proof that runs longer
 * proves nothing: the server could have dropped and come back between two
 * of its reads.
 */
export const BRACKET_BUDGET = "10 seconds";

/**
 * Run `reads` on a server between two reads of its node, with no retry and
 * within {@link BRACKET_BUDGET}. Dokploy reads `cluster.getNodes` through
 * Docker's API over SSH and fails when the server cannot be reached, while
 * its CLI reads answer empty (`routers/cluster.ts`, `services/docker.ts`,
 * v0.31.4). So the recorded node listed before and after, alone, shows
 * that the empty answers in between came from the server's Docker.
 * `undefined` unless the node is listed so both times and everything ends
 * in time. Not
 * yet seen on a remote server.
 */
export const bracketed = <A, E, R>(placement: ServerPlacement, reads: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (!(yield* nodeListed(placement))) return undefined;
    const result = yield* reads;
    return (yield* nodeListed(placement)) ? result : undefined;
  }).pipe(
    Retry.none,
    Effect.timeoutOption(BRACKET_BUDGET),
    Effect.map((result) => Option.getOrUndefined(result)),
  );

/**
 * Whether the server runs exactly the recorded node, read once as
 * {@link bracketed} reads it, with no retry and within
 * {@link BRACKET_BUDGET}: `false` for any failure or a read that takes
 * longer. For a caller that must send a request between two such reads
 * exactly once, whatever they show.
 */
export const nodeShown = (placement: ServerPlacement) =>
  nodeListed(placement).pipe(
    Effect.timeoutOption(BRACKET_BUDGET),
    Effect.map((shown) => Option.getOrElse(shown, () => false)),
  );

/**
 * The bracketed proof that the service `appName` is gone from a remote
 * server whose service listing came back empty, where no single answer
 * can show that Docker was read. Within {@link bracketed}, the reads are
 * made again: the name inspects as nothing or as its image, no task is
 * listed, the listing is still empty, and the full container listing,
 * witnessed as {@link listingWitnessed} asks, holds no task container of
 * the service.
 */
const loneServiceGone = (appName: string, placement: ServerPlacement) =>
  bracketed(
    placement,
    Effect.gen(function* () {
      const byName = yield* inspect(appName, placement);
      const listed = yield* tasks(appName, placement);
      const listing = yield* listServices(placement);
      const containers = yield* serverContainers(placement);
      return (
        (byName.kind === "nothing" || byName.kind === "image") &&
        listed.length === 0 &&
        listing.length === 0 &&
        listingWitnessed(placement, containers) &&
        !containers.some((container) => container.name.startsWith(`${appName}.`))
      );
    }),
  ).pipe(Effect.map((gone) => gone === true));

/**
 * The bracketed proof that the service `appName` is gone from a remote
 * server whose service listing holds another service, since another
 * machine at the server's address would have services of its own. Within
 * {@link bracketed}, the reads are made again: the name inspects as
 * nothing or as its image, no task is listed, the listing has no entry for
 * the name, and another service in it inspects as itself.
 */
const listedServiceGone = (appName: string, placement: ServerPlacement) =>
  bracketed(
    placement,
    Effect.gen(function* () {
      const byName = yield* inspect(appName, placement);
      const listed = yield* tasks(appName, placement);
      const listing = yield* listServices(placement);
      const other = listing.find((line) => line.Name !== appName);
      if (other === undefined || listing.some((line) => line.Name === appName)) return false;
      const inspected = yield* inspect(other.ID, placement);
      return (
        (byName.kind === "nothing" || byName.kind === "image") &&
        listed.length === 0 &&
        inspected.kind === "service" &&
        inspected.name === other.Name &&
        inspected.service.id.startsWith(other.ID)
      );
    }),
  ).pipe(Effect.map((gone) => gone === true));

/**
 * Whether a service listing with no entry for `appName` came from a Docker
 * that answered. On the Dokploy host the panel's own service `dokploy` is
 * in every such listing. A remote server runs no panel, so there the
 * absence is observed again between two reads of the recorded node:
 * {@link listedServiceGone} when the listing holds another service,
 * {@link loneServiceGone} when it is empty.
 */
const listingWorked = (
  listing: ReadonlyArray<typeof ServiceLine.Type>,
  appName: string,
  placement: Placement,
) =>
  Effect.gen(function* () {
    if (placement._tag === "Local") return listing.some((line) => line.Name === "dokploy");
    return listing.some((line) => line.Name !== appName)
      ? yield* listedServiceGone(appName, placement)
      : yield* loneServiceGone(appName, placement);
  });

/**
 * Whether every container of the Compose project `appName` is shown gone
 * from `placement`: the project lists no container, and the full container
 * listing, witnessed as {@link listingWitnessed} asks, holds none named
 * `<appName>-...`. On a server both reads are made within
 * {@link bracketed}, since the witness alone could come from another
 * machine at the server's address.
 */
export const projectGone = (appName: string, placement: Placement) => {
  const reads = Effect.gen(function* () {
    const listed = yield* projectContainers(appName, placement);
    const everything = yield* serverContainers(placement);
    return (
      listed.length === 0 &&
      listingWitnessed(placement, everything) &&
      !everything.some((container) => container.name.startsWith(`${appName}-`))
    );
  });
  return placement._tag === "Local"
    ? reads
    : Effect.map(bracketed(placement, reads), (gone) => gone === true);
};

const VolumeLine = Schema.Struct({ Name: Schema.String });

/**
 * Whether the Docker of `placement` lists the volume `name`. Dokploy
 * lists volumes with `docker volume ls` and answers `[]` when that fails
 * (`services/docker-volume.ts:23-39`, v0.31.4), so only a listing that
 * names the volume shows it: `false` never proves it absent. On a server
 * the listing counts only between two reads of its node
 * ({@link bracketed}). A listing that fails, or is not bracketed, is
 * `false`.
 */
export const volumeListed = (name: string, placement: Placement) => {
  const listed = DokployDockerVolume.getDockerVolumes({ ...serverField(placement) }).pipe(
    query("dockerVolume.getVolumes", Schema.Array(VolumeLine)),
    Effect.map((lines) => lines.some((line) => line.Name === name)),
  );
  return (
    placement._tag === "Local"
      ? listed
      : Effect.map(bracketed(placement, listed), (shown) => shown === true)
  ).pipe(Effect.orElseSucceed(() => false));
};

/**
 * Find the Swarm service of an application or a database by id, the
 * workload's id standing for the application's throughout, on the Docker
 * of `placement`. A database's service runs a registry image, so its name
 * always reads the service. Each step stops at the first conclusive answer:
 *
 * 1. The recorded id, when given.
 * 2. The app name, which reads the service until a build tags an image
 *    with the same name.
 * 3. The `ServiceID` of a task that `docker service ps <appName>` lists.
 * 4. The short id `docker service ls` lists for the name.
 *
 * Each step counts only an inspection of a service named `appName` whose
 * full `ID` is, or starts with, the id asked for. A service found must carry
 * the application id in its {@link OWNER_LABEL} label, or the resolution
 * fails with {@link ServiceOwnershipUnclear}. Absence is concluded only
 * when no task is listed, and either, on the Dokploy host, the provider
 * created the application and never deployed it and the name inspects as
 * nothing, or the listing
 * has no entry for the name, the name inspects as nothing or as the image
 * `<appName>:latest`, which a build tags before it pushes, and the listing
 * worked, as {@link listingWorked} shows. The listing drops every name that
 * starts `dokploy-`, so such a name is never absent. Every other miss is
 * `Unverifiable`.
 */
export const resolveService = (input: ServiceQuery, placement: Placement) =>
  Effect.gen(function* () {
    const { applicationId, appName, workload } = input;
    const verified = (asked: string, inspected: Inspected) =>
      inspected.kind === "service" &&
      inspected.name === appName &&
      inspected.service.id.startsWith(asked)
        ? inspected.service
        : undefined;
    const found = (service: Service) =>
      service.labels[OWNER_LABEL] === applicationId
        ? Effect.succeed<ServiceResolution>({ _tag: "Found", service })
        : Effect.fail(
            new ServiceOwnershipUnclear({
              applicationId,
              appName,
              serviceId: service.id,
              ...(workload === undefined ? {} : { workload }),
            }),
          );

    if (input.serviceId !== undefined && input.serviceId !== "") {
      const stored = verified(input.serviceId, yield* inspect(input.serviceId, placement));
      if (stored !== undefined) return yield* found(stored);
    }
    const byName = yield* inspect(appName, placement);
    if (byName.kind === "service" && byName.name === appName) return yield* found(byName.service);

    const listed = yield* tasks(appName, placement);
    for (const task of listed) {
      const spec = yield* inspect(task.taskId, placement);
      if (spec.kind !== "task") continue;
      const service = verified(spec.spec.serviceId, yield* inspect(spec.spec.serviceId, placement));
      if (service !== undefined && service.id === spec.spec.serviceId) return yield* found(service);
      break;
    }
    if (
      input.neverDeployed &&
      placement._tag === "Local" &&
      byName.kind === "nothing" &&
      listed.length === 0
    ) {
      return { _tag: "Absent" } satisfies ServiceResolution;
    }

    const listing = yield* listServices(placement);
    const named = listing.filter((line) => line.Name === appName);
    if (named.length === 1) {
      const short = named[0]!.ID;
      const service = verified(short, yield* inspect(short, placement));
      if (service !== undefined) return yield* found(service);
      return { _tag: "Unverifiable", reason: "id-mismatch" } satisfies ServiceResolution;
    }
    // A build tags the image before it pushes it and creates the service,
    // so a push that failed leaves the name inspecting as the image.
    if (
      named.length === 0 &&
      (byName.kind === "nothing" || byName.kind === "image") &&
      listed.length === 0 &&
      !appName.startsWith("dokploy-") &&
      (yield* listingWorked(listing, appName, placement))
    ) {
      return { _tag: "Absent" } satisfies ServiceResolution;
    }
    return { _tag: "Unverifiable", reason: "absence-unproven" } satisfies ServiceResolution;
  });
