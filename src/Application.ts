import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Data, Duration, Effect, Redacted } from "effect";
import * as ApplicationApi from "./api/application.ts";
import * as DockerApi from "./api/docker.ts";
import * as EnvironmentApi from "./api/environment.ts";
import * as PortApi from "./api/port.ts";
import * as ProjectApi from "./api/project.ts";
import { keptOnDestroy } from "./internal/Adoption.ts";
import { finalClaim, recordedElsewhere, releaseClaim } from "./internal/Claim.ts";
import {
  DEFAULT_QUEUE_TIMEOUT,
  DEFAULT_SETTLE,
  DEFAULT_TIMEOUT,
  dokployReads,
  drain,
  MAX_SETTLE,
  MAX_TIMEOUT,
  rollout,
  withApplicationLock,
  type RolloutSucceeded,
} from "./internal/Deploy.ts";
import {
  droppedEnvKeys,
  envChange,
  prepareEnv,
  sameEnv,
  swarmEnv,
  type EnvMap,
} from "./internal/Env.ts";
import { confirmedExists, ObjectGone } from "./internal/Gone.ts";
import { checkNukeOrigin } from "./internal/NukeOrigin.ts";
import {
  planPorts,
  PortConflict,
  portKey,
  portsComponent,
  toTuple,
  type DesiredPort,
  type ManagedPort,
} from "./internal/Ports.ts";
import { decodeMarker, type Owner } from "./internal/ProjectMarker.ts";
import { refuseRename, renameUnsupportedMessage } from "./internal/Rename.ts";
import {
  checkpointAttributes,
  duringReplacement,
  refuseTypeChange,
  stateRow,
  typeChangedMessage,
} from "./internal/StateRow.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import {
  markerLabel,
  readMarker,
  withMarker,
  withoutMarker,
  workloadMarker,
} from "./internal/WorkloadMarker.ts";
import type { Providers } from "./Providers.ts";

const TYPE = "Dokploy.Application";

/** A port Swarm publishes for the application. Its key is `published` with `protocol`. */
export interface ApplicationPortProps {
  /** The port on the server, 1 to 65535. One per protocol. */
  published: number;
  /** The port in the container, 1 to 65535. */
  target: number;
  /** Default `tcp`. */
  protocol?: "tcp" | "udp";
  /** Default `ingress`. */
  publishMode?: "ingress" | "host";
}

/** Swarm resource limits. Each one omitted means no limit. */
export interface ApplicationResources {
  /** A whole number of bytes. */
  memoryLimitBytes?: number;
  /** A whole number of bytes. */
  memoryReservationBytes?: number;
  /** Cores, for example 0.5. Sent as NanoCPUs, so cores times 1e9 must be whole. */
  cpuLimit?: number;
  /** Cores, like `cpuLimit`. */
  cpuReservation?: number;
}

/** How long a rollout may take. Each is positive; `settle` is at most 5 minutes, the others 1 hour. */
export interface ApplicationRolloutProps {
  /** From the start of the wait for earlier deploys until this deploy's row is listed. Default 5 minutes. */
  queueTimeout?: Duration.Input;
  /** From this deploy's row until the new version runs and is stable. Default 10 minutes. */
  timeout?: Duration.Input;
  /** How long the new tasks must keep running unchanged. Default 10 seconds. */
  settle?: Duration.Input;
}

export interface ApplicationProps {
  /**
   * The environment the application belongs to. It cannot change: an
   * application never moves to another environment, so a deploy that would
   * move it fails the plan with `ApplicationReplacementRefused`.
   */
  environmentId: string;
  /** Display name. Defaults to the generated `appName` base. Changing it does not restart the app. */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The id of an existing application to adopt. Needs `adopt(true)`. The
   * first deploy only writes the ownership label; later deploys apply the
   * other props. Cannot change once deployed.
   */
  applicationId?: string;
  /** A public Docker image. Private registries are not supported. */
  source: { type: "docker"; image: string };
  /**
   * The application's env variables. Omitted leaves the live env alone;
   * given, it replaces the whole env. `${{...}}` references are refused.
   */
  env?: EnvMap;
  /**
   * The entrypoint, one word per element. Dokploy splits the stored command
   * on spaces, so no word may be empty or hold whitespace. Omitted means the
   * image's own.
   */
  command?: ReadonlyArray<string>;
  /** The arguments. Omitted means the image's own. */
  args?: ReadonlyArray<string>;
  /** Default 1. At least 1: replicated mode only. */
  replicas?: number;
  resources?: ApplicationResources;
  /**
   * The published ports this resource manages. Omitted leaves the live
   * ports alone. Given, the listed ports are made or updated and the ports
   * this resource made that are no longer listed are deleted. A live port
   * this resource did not make is never changed, and one on a key the props
   * list fails with `PortConflict`, as does one on a key an interrupted
   * deploy was writing, listed or not.
   */
  ports?: ReadonlyArray<ApplicationPortProps>;
  /** Deadlines of the rollout. They are not part of what is deployed. */
  rollout?: ApplicationRolloutProps;
}

/** A port row this resource made and manages. */
export interface ApplicationPort {
  readonly portId: string;
  readonly published: number;
  readonly target: number;
  readonly protocol: "tcp" | "udp";
  readonly publishMode: "ingress" | "host";
}

/** Swarm limits as Dokploy stores them: decimal bytes and NanoCPUs, or `null`. */
export interface ApplicationLimits {
  readonly memoryLimit: string | null;
  readonly memoryReservation: string | null;
  readonly cpuLimit: string | null;
  readonly cpuReservation: string | null;
}

/**
 * What the last successful rollout deployed, one component per input. A
 * component changes only when what it stands for does, so leaving `env` or
 * `ports` out keeps its last value and restarts nothing.
 */
export interface RolloutFingerprint {
  readonly image: string;
  readonly command: string | null;
  readonly args: ReadonlyArray<string> | null;
  readonly replicas: number;
  readonly resources: ApplicationLimits;
  /** An opaque revision of the env, or `unmanaged`. */
  readonly env: string;
  /** The managed ports, as sorted `published:target/protocol/mode`. */
  readonly ports: ReadonlyArray<string>;
}

export interface ApplicationAttributes {
  applicationId: string;
  /** Dokploy's name for the Swarm service: the generated base plus six characters. */
  appName: string;
  name: string;
  description: string | null;
  environmentId: string;
  projectId: string;
  /** The image the application row holds. */
  image: string | null;
  command: string | null;
  args: ReadonlyArray<string> | null;
  replicas: number;
  resources: ApplicationLimits;
  /**
   * An opaque, random revision of the env, present while `env` is managed
   * and applied. It changes whenever the env value does. It is not derived
   * from the values.
   */
  envRevision?: string;
  /** The port rows this resource made and manages. */
  ports: ReadonlyArray<ApplicationPort>;
  /** What the last successful rollout deployed. */
  rollout?: RolloutFingerprint;
  /** The deployment row of the last successful rollout. */
  deploymentId?: string;
  /**
   * The full id of the Swarm service the last successful rollout ran on.
   * Only a hint for finding the service: it is checked every time.
   */
  serviceId?: string;
  /**
   * Set while a reconcile that deploys is part way through. The next
   * deploy then deploys and verifies again, even when nothing else changed.
   */
  rolloutPending?: boolean;
  /**
   * Set from the create until the first deploy is sent: this resource made
   * the application and has deployed nothing, so an application whose name
   * and tasks show no Swarm service has none.
   */
  neverDeployed?: true;
  /**
   * Set from a reconcile that moves published ports until both of its
   * deploys succeed. The next deploy then deploys twice, even when the
   * port rows already match.
   */
  portsPending?: boolean;
  /**
   * Keys, as `published/protocol`, that a reconcile that deploys is still
   * settling: a port it creates until state records its row, and a managed
   * port it removes until its rollout succeeds. While a key is here, a live
   * port state does not record on it fails the next deploy with
   * `PortConflict`, and the rollout checks that the service does not
   * publish it unless the props list it.
   */
  portsUnsettled?: ReadonlyArray<string>;
  /**
   * The exact ownership label value. Destroy and every write go ahead only
   * while the label still has it.
   */
  markerValue?: string;
  /** The Dokploy instance and organization the application lives in. */
  target: TargetStamp;
  /** Whether this stack adopted an existing application rather than creating it. */
  adopted: boolean;
  /**
   * Whether the claim is complete. An application found for adoption is
   * only a candidate until its first deploy writes the label. Destroy
   * keeps a candidate and removes only a label its interrupted claim wrote.
   */
  claimed: boolean;
}

/** Find an application this stack does not manage, by id. */
export type ApplicationLookup = { readonly applicationId: string };

export type Application = Resource<
  "Dokploy.Application",
  ApplicationProps,
  ApplicationAttributes,
  never,
  Providers,
  ApplicationLookup
>;

/**
 * A Dokploy application that runs a public Docker image as a Swarm service,
 * with the published ports it manages.
 *
 * A deploy writes the config, then the ports, then deploys and waits until
 * Swarm runs the new version and it stays up: a failure is a typed
 * `DeploymentFailed`, `DeploymentAmbiguous`, `DeploymentTimedOut` or
 * `DeploymentLost`, and the next deploy deploys again. It deploys only when
 * an input of the rollout changed since the last successful one, when it
 * had to rewrite one, or when the last deploy did not finish. A change to
 * the published ports deploys twice, because Swarm's ingress serves a moved
 * port only after a second update.
 *
 * Ownership is a Swarm label, `run.alchemy.owner`, that names the stack,
 * stage, logical id and the application's own id. After a create
 * interrupted before its state was saved, the application is found again
 * by its generated `appName`, which ends in this resource's instance id.
 *
 * Destroy deletes an application this stack created, with its ports,
 * domains and Swarm service, only while the label still has the value
 * state recorded. An adopted application is kept: destroy removes only the
 * label. An application never moves to another environment, and one that
 * was adopted or is declared by `applicationId` is never replaced.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const web = yield* Dokploy.Application("Web", {
 *   environmentId: project.defaultEnvironmentId,
 *   source: { type: "docker", image: "traefik/whoami:v1.10" },
 *   env: { WHOAMI_NAME: "web" },
 *   ports: [{ published: 8080, target: 80 }],
 * });
 * ```
 */
export const Application = Resource<Application>(TYPE);

/** A prop is invalid. Nothing was written. */
export class ApplicationInvalidProps extends Data.TaggedError("Dokploy.ApplicationInvalidProps")<{
  readonly field: string;
  readonly reason: string;
}> {
  override get message() {
    return `The ${this.field} prop of a Dokploy application ${this.reason}. Nothing was written.`;
  }
}

/** More than one application could be this resource, so none is claimed. */
export class ApplicationOwnershipAmbiguous extends Data.TaggedError(
  "Dokploy.ApplicationOwnershipAmbiguous",
)<{
  readonly applicationIds: ReadonlyArray<string>;
}> {
  override get message() {
    return `Several Dokploy applications could belong to this resource: ${this.applicationIds.join(", ")}. Remove the extra ones or adopt one by id.`;
  }
}

/** The application's label names another stack, stage or logical id. */
export class ApplicationOwnedElsewhere extends Data.TaggedError(
  "Dokploy.ApplicationOwnedElsewhere",
)<{
  readonly applicationId: string;
  /** The other owner, as `<stack>/<stage>/<logical id>`. */
  readonly owner: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} is managed by ${this.owner}, so nothing was changed. Remove it from that stack before declaring it here.`;
  }
}

/** The ownership label no longer has the value state recorded. Nothing was changed. */
export class ApplicationOwnershipChanged extends Data.TaggedError(
  "Dokploy.ApplicationOwnershipChanged",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `The run.alchemy.owner label of Dokploy application ${this.applicationId} no longer proves it is this resource's, so nothing was changed. Check its Swarm labels in the dashboard.`;
  }
}

/** The application belongs to another environment than the one declared. */
export class ApplicationNotInEnvironment extends Data.TaggedError(
  "Dokploy.ApplicationNotInEnvironment",
)<{
  readonly applicationId: string;
  readonly environmentId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} does not belong to environment ${this.environmentId}.`;
  }
}

/** The application belongs to another organization than the target's. */
export class ApplicationNotInOrganization extends Data.TaggedError(
  "Dokploy.ApplicationNotInOrganization",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} belongs to another organization.`;
  }
}

/** Adopting with the given env would drop keys the live env has. It names the keys, never the values. */
export class ApplicationAdoptionWouldDropEnvKeys extends Data.TaggedError(
  "Dokploy.ApplicationAdoptionWouldDropEnvKeys",
)<{
  readonly applicationId: string;
  readonly keys: ReadonlyArray<string>;
}> {
  override get message() {
    return `The env of Dokploy application ${this.applicationId} has keys the props lack: ${this.keys.join(", ")}. Add them to the props or remove them in Dokploy first.`;
  }
}

/** An adoption by id never completed, and the declaration no longer names the application. */
export class ApplicationAdoptionWithdrawn extends Data.TaggedError(
  "Dokploy.ApplicationAdoptionWithdrawn",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Adopting Dokploy application ${this.applicationId} never completed, and the declaration no longer names it by applicationId, so it was not claimed. To finish the adoption, set applicationId to ${this.applicationId} again with adopt(true). Otherwise remove the resource from the stack and deploy, which leaves the application alone.`;
  }
}

/** The `applicationId` prop changed after the application was deployed. */
export class ApplicationIdChanged extends Data.TaggedError("Dokploy.ApplicationIdChanged")<{
  readonly from: string;
  readonly to: string;
}> {
  override get message() {
    return `This resource manages Dokploy application ${this.from}; it cannot switch to ${this.to}. Declare the other application under a new logical id.`;
  }
}

/**
 * The deploy would replace the application, which this resource never
 * does here: its `environmentId` changed or is not known yet
 * (`environment`), which no application allows, or it was adopted or is
 * declared by `applicationId` and no longer exists (`gone`). Nothing was
 * changed.
 */
export class ApplicationReplacementRefused extends Data.TaggedError(
  "Dokploy.ApplicationReplacementRefused",
)<{
  readonly applicationId: string;
  readonly reason: "environment" | "gone";
}> {
  override get message() {
    return this.reason === "environment"
      ? `Dokploy application ${this.applicationId} would move to another environment, and an application never moves, so nothing was changed. Set environmentId back. To run it in the other environment, declare a new application there under another logical id, deploy, then remove this one.`
      : `Dokploy application ${this.applicationId} no longer exists. It was adopted or is declared by applicationId, so it is never replaced, and nothing was changed. Make the change by hand in Dokploy, or set the props back.`;
  }
}

/** A live setting makes Dokploy ignore a prop this resource manages. Nothing was written. */
export class ApplicationLiveSettingOverridesProps extends Data.TaggedError(
  "Dokploy.ApplicationLiveSettingOverridesProps",
)<{
  readonly applicationId: string;
  readonly field: "modeSwarm";
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} has ${this.field} set, so Dokploy would ignore the replicas prop. Clear ${this.field} in the dashboard first. Nothing was written.`;
  }
}

/** The live application uses something this provider does not manage. Nothing was written. */
export class ApplicationUnsupported extends Data.TaggedError("Dokploy.ApplicationUnsupported")<{
  readonly applicationId: string;
  readonly field: "serverId" | "sourceType" | "modeSwarm" | "endpointSpecSwarm" | "registry";
}> {
  override get message() {
    const what = {
      serverId: "runs on a remote server",
      sourceType: "is not built from a Docker image",
      modeSwarm: "is not in replicated mode",
      endpointSpecSwarm: "sets endpointSpecSwarm, which overrides its ports",
      registry: "pulls with registry credentials",
    }[this.field];
    return `Dokploy application ${this.applicationId} ${what}, which this provider does not support, so nothing was written.`;
  }
}

/** Another resource in this stack records the application, so it was not adopted. Nothing was changed. */
export class ApplicationManagedElsewhere extends Data.TaggedError(
  "Dokploy.ApplicationManagedElsewhere",
)<{
  readonly applicationId: string;
  /** The fqn of the resource that records it. */
  readonly fqn: string;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} is already managed by ${this.fqn} in this stack, so it was not adopted and nothing was changed. Keep it declared as ${this.fqn}.`;
  }
}

/** Dokploy answered the delete, but the application is still there. */
export class ApplicationDeleteUnconfirmed extends Data.TaggedError(
  "Dokploy.ApplicationDeleteUnconfirmed",
)<{
  readonly applicationId: string;
}> {
  override get message() {
    return `Dokploy accepted the delete of application ${this.applicationId}, but still lists it. Run the destroy again.`;
  }
}

/** The state at this logical id records another resource type. Nothing was changed. */
export class ApplicationTypeChanged extends Data.TaggedError("Dokploy.ApplicationTypeChanged")<{
  readonly fqn: string;
  readonly recordedType: string;
}> {
  override get message() {
    return typeChangedMessage("application", this.fqn, this.recordedType);
  }
}

/** The declaration claims former logical ids with `renamedFrom`. Nothing was changed. */
export class ApplicationRenameUnsupported extends Data.TaggedError(
  "Dokploy.ApplicationRenameUnsupported",
)<{
  readonly fqn: string;
  readonly formerFqns: ReadonlyArray<string>;
}> {
  override get message() {
    return renameUnsupportedMessage("application", this.fqn, this.formerFqns);
  }
}

/** The props, checked and in the form Dokploy stores them. */
export interface DesiredApplication {
  readonly image: string;
  readonly command: string | null;
  readonly args: ReadonlyArray<string> | null;
  readonly replicas: number;
  readonly resources: ApplicationLimits;
  /** `undefined` when the props leave ports alone. */
  readonly ports: ReadonlyArray<DesiredPort> | undefined;
  readonly queueTimeout: Duration.Duration;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

const invalid = (field: string, reason: string) => new ApplicationInvalidProps({ field, reason });

const isPortNumber = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;

const checkDuration = (
  field: string,
  input: Duration.Input | undefined,
  fallback: Duration.Duration,
  max: Duration.Duration,
) => {
  if (input === undefined) return Effect.succeed(fallback);
  const duration = Duration.fromInput(input);
  return duration._tag === "Some" &&
    Duration.isPositive(duration.value) &&
    Duration.isLessThanOrEqualTo(duration.value, max)
    ? Effect.succeed(duration.value)
    : Effect.fail(invalid(field, `must be positive and at most ${Duration.format(max)}`));
};

const bytes = (field: string, value: number | undefined) => {
  if (value === undefined) return Effect.succeed(null);
  return Number.isSafeInteger(value) && value > 0
    ? Effect.succeed(String(value))
    : Effect.fail(invalid(field, "must be a whole, positive number of bytes"));
};

const nanoCpus = (field: string, cores: number | undefined) => {
  if (cores === undefined) return Effect.succeed(null);
  const nanos = cores * 1e9;
  return Number.isSafeInteger(nanos) && nanos > 0
    ? Effect.succeed(String(nanos))
    : Effect.fail(invalid(field, "must be a positive number of cores whose NanoCPUs are whole"));
};

const plain = (value: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/**
 * Check the props without any request, and put them in the form Dokploy
 * stores. Fails with {@link ApplicationInvalidProps} naming the field.
 */
export const checkProps = Effect.fn(function* (props: ApplicationProps) {
  const source = props.source as { readonly type?: unknown; readonly image?: unknown } | undefined;
  if (source?.type !== "docker") {
    return yield* invalid("source.type", "must be docker; other sources are not supported");
  }
  if (typeof source.image !== "string" || source.image === "" || /\s/.test(source.image)) {
    return yield* invalid("source.image", "must be an image name with no whitespace");
  }
  if (props.name !== undefined && props.name.trim() === "") {
    return yield* invalid("name", "must not be empty");
  }
  for (const word of props.command ?? []) {
    if (word === "" || /\s/.test(word)) {
      return yield* invalid("command", "must hold words that are not empty and have no whitespace");
    }
  }
  const replicas = props.replicas ?? 1;
  if (!Number.isInteger(replicas) || replicas < 1) {
    return yield* invalid("replicas", "must be a whole number of at least 1");
  }
  for (const [key, value] of Object.entries(props.env ?? {})) {
    if (plain(value).includes("${{")) {
      return yield* invalid(`env.${key}`, "must not hold a ${{...}} reference");
    }
  }
  const resources: ApplicationLimits = {
    memoryLimit: yield* bytes("resources.memoryLimitBytes", props.resources?.memoryLimitBytes),
    memoryReservation: yield* bytes(
      "resources.memoryReservationBytes",
      props.resources?.memoryReservationBytes,
    ),
    cpuLimit: yield* nanoCpus("resources.cpuLimit", props.resources?.cpuLimit),
    cpuReservation: yield* nanoCpus("resources.cpuReservation", props.resources?.cpuReservation),
  };
  let ports: Array<DesiredPort> | undefined;
  if (props.ports !== undefined) {
    ports = [];
    for (const port of props.ports) {
      if (!isPortNumber(port.published) || !isPortNumber(port.target)) {
        return yield* invalid("ports", "must hold whole port numbers from 1 to 65535");
      }
      const protocol = port.protocol ?? "tcp";
      const publishMode = port.publishMode ?? "ingress";
      if (protocol !== "tcp" && protocol !== "udp") {
        return yield* invalid("ports", "must have protocol tcp or udp");
      }
      if (publishMode !== "ingress" && publishMode !== "host") {
        return yield* invalid("ports", "must have publishMode ingress or host");
      }
      const desired = { published: port.published, target: port.target, protocol, publishMode };
      if (ports.some((other) => portKey(other) === portKey(desired))) {
        return yield* invalid("ports", `lists ${portKey(desired)} twice`);
      }
      ports.push(desired);
    }
  }
  return {
    image: source.image,
    command: props.command === undefined ? null : props.command.join(" "),
    args: props.args === undefined ? null : [...props.args],
    replicas,
    resources,
    ports,
    queueTimeout: yield* checkDuration(
      "rollout.queueTimeout",
      props.rollout?.queueTimeout,
      DEFAULT_QUEUE_TIMEOUT,
      MAX_TIMEOUT,
    ),
    timeout: yield* checkDuration(
      "rollout.timeout",
      props.rollout?.timeout,
      DEFAULT_TIMEOUT,
      MAX_TIMEOUT,
    ),
    settle: yield* checkDuration(
      "rollout.settle",
      props.rollout?.settle,
      DEFAULT_SETTLE,
      MAX_SETTLE,
    ),
  } satisfies DesiredApplication;
});

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The fingerprint of what a rollout of `desired` deploys, given its env and ports components. */
export const fingerprintOf = (
  desired: Pick<DesiredApplication, "image" | "command" | "args" | "replicas" | "resources">,
  env: string,
  ports: ReadonlyArray<string>,
): RolloutFingerprint => ({
  image: desired.image,
  command: desired.command,
  args: desired.args,
  replicas: desired.replicas,
  resources: desired.resources,
  env,
  ports,
});

/** Whether two fingerprints name the same rollout, component by component. */
export const sameFingerprint = (a: RolloutFingerprint, b: RolloutFingerprint) =>
  a.image === b.image &&
  a.command === b.command &&
  sameJson(a.args, b.args) &&
  a.replicas === b.replicas &&
  sameJson(a.resources, b.resources) &&
  a.env === b.env &&
  sameJson(a.ports, b.ports);

/**
 * How many deploys a reconcile sends: none when what it would deploy is
 * what the last successful rollout deployed, nothing it deploys was
 * rewritten and the last reconcile finished; otherwise one, or two on a
 * service that already exists when the published ports move: they differ
 * from the last successful rollout's, this reconcile writes port rows, or
 * an earlier port move has not finished both deploys.
 */
export const rolloutCount = (input: {
  readonly desired: RolloutFingerprint;
  readonly previous: RolloutFingerprint | undefined;
  /** Whether this reconcile wrote an input of the rollout, ports included. */
  readonly wroteInputs: boolean;
  readonly wrotePorts: boolean;
  /** Whether the last reconcile stopped part way. */
  readonly pending: boolean;
  /** Whether an earlier port move stopped before both deploys succeeded. */
  readonly portsPending?: boolean;
  /** Whether Swarm already runs a service for the application. */
  readonly serviceExists: boolean;
}): 0 | 1 | 2 => {
  const { desired, previous } = input;
  const deploy =
    previous === undefined ||
    !sameFingerprint(desired, previous) ||
    input.wroteInputs ||
    input.wrotePorts ||
    input.pending;
  if (!deploy) return 0;
  const portsMove =
    input.wrotePorts ||
    input.portsPending === true ||
    !sameJson(desired.ports, previous?.ports ?? []);
  return input.serviceExists && portsMove ? 2 : 1;
};

/** A fresh opaque revision, unrelated to any value. */
const randomRevision = Effect.sync(() =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""),
);

const currentOwner = Effect.fn(function* (logicalId: string) {
  const stack = yield* Stack;
  const stage = yield* Stage;
  return { stack: stack.name, stage, logicalId } satisfies Owner;
});

/**
 * The `appName` this resource sends to `application.create`. Dokploy adds
 * `-` and six characters, so the service name stays within Docker's 63.
 */
export const appNameBase = Effect.fn(function* (id: string, instanceId: string) {
  const name = yield* createPhysicalName({ id, instanceId, lowercase: true, maxLength: 48 });
  return name.replaceAll(/[^a-z0-9-]/g, "-");
});

/** Whether `appName` is `base` with the six characters Dokploy appends. */
export const matchesBase = (appName: string, base: string) =>
  appName.length === base.length + 7 &&
  appName.startsWith(`${base}-`) &&
  /^[a-z0-9]{6}$/.test(appName.slice(base.length + 1));

const findApplication = (applicationId: string) =>
  ApplicationApi.one(applicationId).pipe(
    Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.undefined),
  );

const environmentApplications = (environmentId: string) =>
  EnvironmentApi.applications(environmentId).pipe(
    Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
  );

/** Whether the application exists, with a reported absence confirmed by its environment's list. */
const applicationExists = (target: TargetStamp, applicationId: string, environmentId: string) =>
  confirmedExists(
    "application",
    target,
    applicationId,
    Effect.map(findApplication(applicationId), (live) => live !== undefined),
    Effect.map(environmentApplications(environmentId), (entries) =>
      entries.some((entry) => entry.applicationId === applicationId),
    ),
  );

const limitsOf = (live: ApplicationApi.ApplicationDetail): ApplicationLimits => ({
  memoryLimit: live.memoryLimit,
  memoryReservation: live.memoryReservation,
  cpuLimit: live.cpuLimit,
  cpuReservation: live.cpuReservation,
});

const LIMITS = ["memoryLimit", "memoryReservation", "cpuLimit", "cpuReservation"] as const;

/** The limits in `desired` that differ from `live`. */
const changedLimits = (live: ApplicationLimits, desired: ApplicationLimits) => {
  const change: { -readonly [K in keyof ApplicationLimits]?: ApplicationLimits[K] } = {};
  for (const key of LIMITS) if (live[key] !== desired[key]) change[key] = desired[key];
  return change;
};

/** What attributes keep besides what the live row says. */
type Bookkeeping = Pick<
  ApplicationAttributes,
  | "envRevision"
  | "ports"
  | "rollout"
  | "deploymentId"
  | "serviceId"
  | "rolloutPending"
  | "neverDeployed"
  | "portsPending"
  | "portsUnsettled"
  | "markerValue"
  | "target"
  | "adopted"
  | "claimed"
>;

const bookkeeping = (attributes: ApplicationAttributes): Bookkeeping => ({
  envRevision: attributes.envRevision,
  ports: attributes.ports,
  rollout: attributes.rollout,
  deploymentId: attributes.deploymentId,
  serviceId: attributes.serviceId,
  rolloutPending: attributes.rolloutPending,
  neverDeployed: attributes.neverDeployed,
  portsPending: attributes.portsPending,
  portsUnsettled: attributes.portsUnsettled,
  markerValue: attributes.markerValue,
  target: attributes.target,
  adopted: attributes.adopted,
  claimed: attributes.claimed,
});

const toAttributes = (
  live: ApplicationApi.ApplicationDetail,
  book: Bookkeeping,
): ApplicationAttributes => ({
  applicationId: live.applicationId,
  appName: live.appName,
  name: live.name,
  description: live.description,
  environmentId: live.environmentId,
  projectId: live.environment.projectId,
  image: live.dockerImage,
  command: live.command,
  args: live.args,
  replicas: live.replicas,
  resources: limitsOf(live),
  ...book,
});

/** A candidate, adopted or looked up: nothing is managed yet. */
const unmanaged = (target: TargetStamp, adopted: boolean): Bookkeeping => ({
  ports: [],
  target,
  adopted,
  claimed: false,
});

/** Fail unless the live application is in the target's organization and the declared environment. */
const checkPlacement = (
  live: ApplicationApi.ApplicationDetail,
  environmentId: string,
  stamp: TargetStamp,
) => {
  if (live.environment.project.organizationId !== stamp.organizationId) {
    return Effect.fail(new ApplicationNotInOrganization({ applicationId: live.applicationId }));
  }
  if (live.environmentId !== environmentId) {
    return Effect.fail(
      new ApplicationNotInEnvironment({ applicationId: live.applicationId, environmentId }),
    );
  }
  return Effect.void;
};

/**
 * Fail unless this provider can manage the live application: on the
 * Dokploy server itself, from a Docker image without registry credentials,
 * in replicated mode derived from `replicas`, and with the port rows in
 * effect. `unconfigured` allows the source Dokploy gives a new application,
 * for one this resource created before it set the image.
 */
export const checkSupported = (
  live: Pick<
    ApplicationApi.ApplicationDetail,
    | "applicationId"
    | "serverId"
    | "sourceType"
    | "dockerImage"
    | "modeSwarm"
    | "hasEndpointSpec"
    | "username"
    | "registryUrl"
    | "hasPassword"
  >,
  unconfigured: boolean,
): Effect.Effect<void, ApplicationUnsupported | ApplicationLiveSettingOverridesProps> => {
  const { applicationId } = live;
  const unsupported = (field: ApplicationUnsupported["field"]) =>
    Effect.fail(new ApplicationUnsupported({ applicationId, field }));
  if (live.serverId !== null) return unsupported("serverId");
  const fresh = unconfigured && live.sourceType === "github" && live.dockerImage === null;
  if (live.sourceType !== "docker" && !fresh) return unsupported("sourceType");
  if (live.modeSwarm !== null && live.modeSwarm !== "replicated") return unsupported("modeSwarm");
  if (live.hasEndpointSpec) return unsupported("endpointSpecSwarm");
  if ((live.username ?? "") !== "" || (live.registryUrl ?? "") !== "" || live.hasPassword) {
    return unsupported("registry");
  }
  if (live.modeSwarm === "replicated") {
    return Effect.fail(
      new ApplicationLiveSettingOverridesProps({ applicationId, field: "modeSwarm" }),
    );
  }
  return Effect.void;
};

/**
 * The application an interrupted create of this resource made: in the
 * environment, with the intended name, an `appName` that is this
 * resource's base plus Dokploy's six characters, and no label but this
 * resource's own `created` marker.
 */
const findInterrupted = Effect.fn(function* (input: {
  readonly id: string;
  readonly instanceId: string;
  readonly environmentId: unknown;
  readonly name: string | undefined;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
}) {
  if (typeof input.environmentId !== "string") return undefined;
  const base = yield* appNameBase(input.id, input.instanceId);
  const name = input.name ?? base;
  const entries = (yield* environmentApplications(input.environmentId)).filter(
    (entry) => entry.name === name && matchesBase(entry.appName, base),
  );
  const found = yield* Effect.forEach(entries, (entry) => findApplication(entry.applicationId));
  const owned = found.filter((live): live is ApplicationApi.ApplicationDetail => {
    if (live === undefined) return false;
    const value = markerLabel(live.labelsSwarm);
    return (
      value === undefined || value === workloadMarker(input.owner, "created", live.applicationId)
    );
  });
  if (owned.length > 1) {
    return yield* new ApplicationOwnershipAmbiguous({
      applicationIds: owned.map((live) => live.applicationId),
    });
  }
  const [live] = owned;
  if (live === undefined) return undefined;
  return toAttributes(live, {
    ports: [],
    markerValue: markerLabel(live.labelsSwarm),
    target: input.stamp,
    adopted: false,
    claimed: true,
  });
});

/**
 * The fqn of another resource in this stack and stage that records the
 * application on this target, in any generation it still replaces.
 */
const managedElsewhere = (fqn: string, applicationId: string, stamp: TargetStamp) =>
  recordedElsewhere<ApplicationAttributes>(
    TYPE,
    fqn,
    stamp,
    (attr) => attr.applicationId === applicationId,
  );

/** The env revision to record: the last one while the env value is the same as last time, else a new one. */
const nextEnvRevision = Effect.fn(function* (
  prepared: { readonly text: Redacted.Redacted<string> } | undefined,
  olds: ApplicationProps | undefined,
  current: ApplicationAttributes,
) {
  if (prepared === undefined) return undefined;
  const previous = olds?.env === undefined ? undefined : yield* prepareEnv(olds.env);
  const same =
    current.envRevision !== undefined &&
    previous !== undefined &&
    Redacted.value(previous.text) === Redacted.value(prepared.text);
  return same ? current.envRevision : yield* randomRevision;
});

interface Converge {
  readonly fqn: string;
  readonly instanceId: string;
  readonly news: ApplicationProps;
  readonly olds: ApplicationProps | undefined;
  readonly current: ApplicationAttributes;
  readonly desired: DesiredApplication;
  readonly owner: Owner;
  readonly stamp: TargetStamp;
  readonly session: { readonly note: (note: string) => Effect.Effect<void> };
}

/**
 * Read the application again and fail, before anything more is sent,
 * unless its label is exactly `witness`, or still absent when that is
 * `undefined`.
 */
const guardWitness = Effect.fn(function* (applicationId: string, witness: string | undefined) {
  const live = yield* ApplicationApi.one(applicationId);
  if (markerLabel(live.labelsSwarm) !== witness) {
    return yield* new ApplicationOwnershipChanged({ applicationId });
  }
  return live;
});

const readLive = (current: ApplicationAttributes, news: ApplicationProps) =>
  Effect.flatMap(findApplication(current.applicationId), (live) =>
    live === undefined
      ? Effect.fail(
          new ObjectGone({
            object: "application",
            id: current.applicationId,
            replaceable: !current.adopted && news.applicationId === undefined,
          }),
        )
      : Effect.succeed(live),
  );

/** The first reconcile of an adoption: checks, then the label and nothing else. */
const claim = Effect.fn(function* (input: Converge) {
  const { current, news, owner, stamp } = input;
  const live = yield* readLive(current, news);
  yield* checkPlacement(live, news.environmentId, stamp);
  yield* checkSupported(live, false);
  const reading = readMarker(markerLabel(live.labelsSwarm), live.applicationId, owner);
  if (reading.kind === "foreign") {
    return yield* new ApplicationOwnedElsewhere({
      applicationId: live.applicationId,
      owner: reading.owner,
    });
  }
  if (news.env !== undefined) {
    const keys = droppedEnvKeys(live.env ?? Redacted.make(""), news.env);
    if (keys.length > 0) {
      return yield* new ApplicationAdoptionWouldDropEnvKeys({
        applicationId: live.applicationId,
        keys,
      });
    }
  }
  // Adoption records no ports, so a live port on a declared key would
  // fail the next deploy. Refuse it now, before the label.
  const ports = planPorts(live.applicationId, input.desired.ports, [], live.ports);
  if (ports instanceof PortConflict) return yield* ports;
  // Another declaration may have claimed the same application in this
  // deploy since the plan offered it to both.
  const holder = yield* finalClaim<ApplicationAttributes>(
    TYPE,
    input.fqn,
    stamp,
    live.applicationId,
    (attr) => attr.applicationId,
  );
  if (holder !== undefined) {
    return yield* new ApplicationManagedElsewhere({
      applicationId: live.applicationId,
      fqn: holder,
    });
  }

  const value = workloadMarker(owner, "adopted", live.applicationId);
  const marker = markerLabel(live.labelsSwarm);
  if (marker !== value) {
    yield* (yield* Target).assertWritable;
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guardWitness(live.applicationId, marker);
    yield* ApplicationApi.update({
      applicationId: live.applicationId,
      labelsSwarm: withMarker(fresh.labelsSwarm, value),
    });
  }
  // What runs now is the baseline: the claim deploys nothing. The env
  // revision stands for the live env, so it is recorded only when that is
  // the declared env. Otherwise the next deploy writes the env and deploys.
  const envRevision =
    news.env !== undefined && sameEnv(live.env ?? Redacted.make(""), news.env)
      ? yield* randomRevision
      : undefined;
  const rollout = fingerprintOf(
    {
      image: live.dockerImage ?? "",
      command: live.command,
      args: live.args,
      replicas: live.replicas,
      resources: limitsOf(live),
    },
    envRevision ?? "unmanaged",
    [],
  );
  return toAttributes(live, {
    envRevision,
    ports: [],
    rollout,
    markerValue: value,
    target: stamp,
    adopted: current.adopted,
    claimed: true,
  });
});

/** Every later reconcile: config, then ports, then the rollout, under the application's lock. */
const converge = Effect.fn(function* (input: Converge) {
  const { current, desired, news, owner, stamp, session } = input;
  const applicationId = current.applicationId;
  const target = yield* Target;
  yield* readLive(current, news);
  // Earlier deploys finish before anything is written, so none of them
  // reads half-written config or passes for this deploy.
  const drained = yield* drain(dokployReads, { applicationId, queueTimeout: desired.queueTimeout });
  const live = yield* readLive(current, news);
  yield* checkPlacement(live, news.environmentId, stamp);
  yield* checkSupported(live, !current.adopted && current.rollout === undefined);

  // The label is the ownership witness, checked again on every write.
  const liveMarker = markerLabel(live.labelsSwarm);
  const reading = readMarker(liveMarker, applicationId, owner);
  if (reading.kind === "foreign") {
    return yield* new ApplicationOwnedElsewhere({ applicationId, owner: reading.owner });
  }
  // Only an application this resource just created or found after an
  // interrupted create has no recorded value; its label is then absent or
  // already this resource's.
  const expected = workloadMarker(owner, current.adopted ? "adopted" : "created", applicationId);
  const witnessed =
    current.markerValue === undefined
      ? liveMarker === undefined || liveMarker === expected
      : current.markerValue === expected && liveMarker === expected;
  if (!witnessed) return yield* new ApplicationOwnershipChanged({ applicationId });

  // Everything is planned before the first write.
  const unsettled = current.portsUnsettled ?? [];
  const portPlan = planPorts(applicationId, desired.ports, current.ports, live.ports, unsettled);
  if (portPlan instanceof PortConflict) return yield* portPlan;
  const env = yield* prepareEnv(news.env);
  const name = news.name ?? current.name;
  const inputs = {
    ...envChange(env, live.env ?? Redacted.make("")),
    ...(live.command === desired.command ? {} : { command: desired.command }),
    ...(sameJson(live.args, desired.args) ? {} : { args: desired.args }),
    ...(live.replicas === desired.replicas ? {} : { replicas: desired.replicas }),
    ...changedLimits(limitsOf(live), desired.resources),
  };
  const config = {
    ...(live.name === name ? {} : { name }),
    ...(news.description === undefined || news.description === live.description
      ? {}
      : { description: news.description }),
    ...inputs,
  };
  const imageChange = live.sourceType !== "docker" || live.dockerImage !== desired.image;
  const relabel = liveMarker !== expected;
  const wrotePorts = portPlan.update.length + portPlan.create.length + portPlan.remove.length > 0;
  // A managed port the props drop must be gone from the service too, unless
  // a port this resource does not manage holds its key now, and so must an
  // unsettled key the props do not list. Props that omit ports leave every
  // live row alone, recorded ones included.
  const left =
    desired.ports === undefined
      ? live.ports
          .filter((row) => current.ports.some((own) => own.portId === row.portId))
          .map((row) => portKey({ published: row.publishedPort, protocol: row.protocol }))
      : [];
  const kept = new Set([...(desired.ports ?? []).map(portKey), ...portPlan.siblings, ...left]);
  const dropped = desired.ports === undefined ? [] : current.ports.map(portKey);
  const removedPorts = [...new Set([...dropped, ...unsettled])].filter((key) => !kept.has(key));
  const envRevision = yield* nextEnvRevision(env, input.olds, current);
  const fingerprint = fingerprintOf(
    desired,
    envRevision ?? current.rollout?.env ?? "unmanaged",
    desired.ports === undefined ? (current.rollout?.ports ?? []) : portsComponent(desired.ports),
  );
  const wroteInputs = imageChange || Object.keys(inputs).length > 0;
  const writes = relabel || imageChange || Object.keys(config).length > 0 || wrotePorts;
  const rollouts = (serviceExists: boolean) =>
    rolloutCount({
      desired: fingerprint,
      previous: current.rollout,
      wroteInputs,
      wrotePorts,
      pending: current.rolloutPending === true,
      portsPending: current.portsPending === true,
      serviceExists,
    });
  // The service is found, or shown absent, before anything is written: it
  // must be the application's own, and it decides how many deploys a port
  // move takes.
  const service =
    writes || rollouts(false) > 0
      ? yield* findService({
          applicationId,
          appName: live.appName,
          serviceId: current.serviceId,
          neverDeployed: current.neverDeployed === true,
        })
      : undefined;
  const deploying = rollouts(service !== undefined);

  // State records the marker the row carries now; the new one only once
  // the row is seen to carry it.
  let book: Bookkeeping = { ...bookkeeping(current), markerValue: liveMarker };
  // Every write and deploy goes out only while the row still carries it.
  let witness = liveMarker;
  const guard = Effect.suspend(() => guardWitness(applicationId, witness));
  if (writes || deploying > 0) {
    yield* target.assertWritable;
    // Until this reconcile returns, the state row records the marker, and
    // when it deploys, that a rollout is due, so a run that stops part way
    // deploys again next time, twice when the ports move. A reconcile that
    // writes only the name, description or label deploys nothing, then or
    // next time. The port keys it creates or removes stay unsettled until
    // then too.
    if (deploying > 0) {
      const settling = [...new Set([...removedPorts, ...portPlan.create.map(portKey)])];
      book = {
        ...book,
        rolloutPending: true,
        portsPending: deploying === 2 || undefined,
        portsUnsettled: settling.length > 0 ? settling : undefined,
      };
    }
    yield* checkpointAttributes(input.fqn, TYPE, input.instanceId, toAttributes(live, book));
  }
  if (relabel) {
    // Dokploy replaces the whole map, so it is built from the latest read.
    const fresh = yield* guard;
    yield* ApplicationApi.update({
      applicationId,
      labelsSwarm: withMarker(fresh.labelsSwarm, expected),
    });
    witness = expected;
    const labeled = yield* guard;
    book = { ...book, markerValue: expected };
    yield* checkpointAttributes(input.fqn, TYPE, input.instanceId, toAttributes(labeled, book));
  }
  if (imageChange) {
    yield* guard;
    yield* ApplicationApi.saveDockerProvider({ applicationId, dockerImage: desired.image });
  }
  if (Object.keys(config).length > 0) {
    yield* guard;
    yield* ApplicationApi.update({ applicationId, ...config });
  }

  let ports: ReadonlyArray<ManagedPort> = current.ports;
  if (desired.ports !== undefined) {
    for (const portId of portPlan.remove) {
      yield* guard;
      yield* PortApi.remove(portId).pipe(
        Effect.catchTag("Dokploy.PortNotFound", () => Effect.void),
      );
    }
    for (const port of portPlan.update) {
      yield* guard;
      yield* PortApi.update({ portId: port.portId, ...toTuple(port) });
    }
    ports = [...portPlan.keep, ...portPlan.update];
    for (const port of portPlan.create) {
      yield* guard;
      const row = yield* PortApi.create({ applicationId, ...toTuple(port) });
      ports = [...ports, { ...port, portId: row.portId }];
      book = {
        ...book,
        ports,
        portsUnsettled: book.portsUnsettled?.filter((key) => key !== portKey(port)),
      };
      yield* checkpointAttributes(input.fqn, TYPE, input.instanceId, toAttributes(live, book));
    }
  }
  if (portPlan.siblings.length > 0) {
    yield* session.note(
      `Application ${live.name} also publishes ${portPlan.siblings.join(", ")}, which it does not manage.`,
    );
  }

  let deployed: RolloutSucceeded | undefined;
  if (deploying > 0) {
    // Swarm's ingress serves moved ports only after a second update of an
    // existing service, so a port change deploys twice.
    for (let round = 0; round < deploying; round++) {
      const ready =
        round === 0
          ? drained
          : yield* drain(dokployReads, { applicationId, queueTimeout: desired.queueTimeout });
      // Once the first deploy is sent, state no longer says there was none.
      const sending =
        book.neverDeployed === true
          ? Effect.suspend(() => {
              book = { ...book, neverDeployed: undefined };
              return checkpointAttributes(
                input.fqn,
                TYPE,
                input.instanceId,
                toAttributes(live, book),
              );
            })
          : Effect.void;
      deployed = yield* rollout(dokployReads, ready, {
        applicationId,
        appName: live.appName,
        // Each round starts from the service the one before it verified.
        serviceId: deployed?.serviceId ?? service?.id,
        neverDeployed: book.neverDeployed === true,
        logicalId: input.fqn,
        image: desired.image,
        replicas: desired.replicas,
        config: {
          command: desired.command,
          args: desired.args,
          resources: desired.resources,
          env: env === undefined ? undefined : swarmEnv(env.text),
          ports: desired.ports,
          removedPorts,
        },
        timeout: desired.timeout,
        settle: desired.settle,
        afterBaseline: Effect.andThen(guard, sending),
      });
    }
  }

  const after = writes ? yield* ApplicationApi.one(applicationId) : live;
  return toAttributes(after, {
    ...book,
    envRevision,
    ports,
    rollout: deployed === undefined ? current.rollout : fingerprint,
    deploymentId: deployed?.deploymentId ?? current.deploymentId,
    serviceId: deployed?.serviceId ?? current.serviceId,
    rolloutPending: undefined,
    portsPending: undefined,
    portsUnsettled: undefined,
  });
});

/**
 * The application's Swarm service, or `undefined` when it has none. One
 * that can be neither found nor shown absent fails before anything is
 * written.
 */
const findService = Effect.fn(function* (query: DockerApi.ServiceQuery) {
  const resolved = yield* DockerApi.resolveService(query);
  if (resolved._tag === "Unverifiable") {
    return yield* new DockerApi.ServiceUnverifiable({
      applicationId: query.applicationId,
      appName: query.appName,
      reason: resolved.reason,
      withheld: "writes",
    });
  }
  return resolved._tag === "Found" ? resolved.service : undefined;
});

/** Fail unless `labels` still carry exactly `value`. */
const checkWitness = (live: ApplicationApi.ApplicationDetail, value: string | undefined) =>
  value !== undefined && markerLabel(live.labelsSwarm) === value
    ? Effect.void
    : Effect.fail(new ApplicationOwnershipChanged({ applicationId: live.applicationId }));

/** How many seconds destroy waits for a deleted application's tasks to stop. */
const TASKS_GONE_WITHIN = 30;

/** Wait until the deleted application's service runs no task, or note what is left. */
const awaitTasksGone = Effect.fn(function* (
  appName: string,
  session: { readonly note: (note: string) => Effect.Effect<void> },
) {
  for (let second = 0; second < TASKS_GONE_WITHIN; second++) {
    const tasks = yield* DockerApi.tasks(appName).pipe(
      Effect.catchTag("Dokploy.RolloutUnverifiable", () => Effect.succeed(undefined)),
    );
    if (tasks === undefined) break;
    if (!tasks.some((task) => task.desired === "running")) return;
    yield* Effect.sleep(Duration.seconds(1));
  }
  yield* session.note(`Swarm service ${appName} may still have running tasks.`);
});

export const ApplicationProvider = () =>
  Provider.succeed(Application, {
    // Physical ids only: the engine finds a lookup of a managed resource by
    // comparing each one with ===, which an object read back from state fails.
    stables: ["applicationId", "appName"],

    diff: Effect.fn(function* ({ fqn, olds, news, output }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      if (output === undefined) return undefined;
      yield* (yield* Target).bind(output.target);
      const applicationId = (news as { readonly applicationId?: unknown }).applicationId;
      // A string is a resolved id; an unresolved one is checked in reconcile.
      if (typeof applicationId === "string" && applicationId !== output.applicationId) {
        return yield* new ApplicationIdChanged({ from: output.applicationId, to: applicationId });
      }
      const refuse = (reason: ApplicationReplacementRefused["reason"]) =>
        new ApplicationReplacementRefused({ applicationId: output.applicationId, reason });
      // An application never moves to another environment: a replacement
      // would delete the working one before its replacement could be
      // checked. One whose environment is not known yet is refused too.
      const environmentId = (news as { readonly environmentId?: unknown }).environmentId;
      if (!isResolved(environmentId) || environmentId !== output.environmentId) {
        if (output.claimed !== true && typeof environmentId === "string") {
          return yield* new ApplicationNotInEnvironment({
            applicationId: output.applicationId,
            environmentId,
          });
        }
        return yield* refuse("environment");
      }
      // The application id is stable, so one that is gone is replaced, not
      // made again by an update; there is nothing left to delete first.
      // Every diff in this deploy plan gets the same answer. An application
      // adopted or named by id is not this stack's to replace.
      if (!(yield* applicationExists(output.target, output.applicationId, output.environmentId))) {
        if (output.adopted || applicationId !== undefined) return yield* refuse("gone");
        return { action: "replace" as const };
      }
      if (output.rolloutPending === true) return { action: "update" as const };
      if (!isResolved(news)) return undefined;
      const desired = yield* checkProps(news);
      const env = yield* prepareEnv(news.env);
      const previousEnv = olds?.env === undefined ? undefined : yield* prepareEnv(olds.env);
      const envChanged =
        env !== undefined &&
        (output.envRevision === undefined ||
          previousEnv === undefined ||
          Redacted.value(previousEnv.text) !== Redacted.value(env.text));
      const portsChanged =
        desired.ports !== undefined &&
        !sameJson(
          portsComponent(desired.ports),
          portsComponent(output.ports.map(({ portId: _, ...port }) => port)),
        );
      const changed =
        (news.name !== undefined && news.name !== output.name) ||
        (news.description !== undefined && news.description !== output.description) ||
        desired.image !== output.image ||
        desired.command !== output.command ||
        !sameJson(desired.args, output.args) ||
        desired.replicas !== output.replicas ||
        !sameJson(desired.resources, output.resources) ||
        envChanged ||
        portsChanged;
      return changed ? { action: "update" as const } : undefined;
    }),

    read: Effect.fn(function* ({ id, fqn, instanceId, olds, output, previous }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      // A replacement reads its new identity with the generation it replaces.
      if (previous !== undefined) yield* target.bind(previous.target);
      const stamp = yield* target.bind(output?.target);
      if (output !== undefined) {
        const live = yield* findApplication(output.applicationId);
        return live === undefined ? undefined : toAttributes(live, bookkeeping(output));
      }
      if (olds === undefined) return undefined;
      const owner = yield* currentOwner(fqn);

      if (olds.applicationId !== undefined) {
        // A replacement never takes over an existing application, not even
        // one that names this resource; its reconcile then fails on the id.
        if (yield* duringReplacement(fqn, TYPE, previous)) return undefined;
        const elsewhere = yield* managedElsewhere(fqn, olds.applicationId, stamp);
        if (elsewhere !== undefined) {
          return yield* new ApplicationManagedElsewhere({
            applicationId: olds.applicationId,
            fqn: elsewhere,
          });
        }
        const live = yield* findApplication(olds.applicationId);
        // A fresh declaration cannot create an application it names by id,
        // so a missing one fails the plan before anything is applied. An
        // attempt the state records is just gone.
        if (live === undefined) {
          if ((yield* stateRow(fqn, TYPE)) !== undefined) return undefined;
          return yield* new ApplicationApi.ApplicationNotFound({
            applicationId: olds.applicationId,
          });
        }
        // The declaration names the application, so this resource's own
        // marker proves it is this resource's, as after lost state.
        const reading = readMarker(markerLabel(live.labelsSwarm), live.applicationId, owner);
        if (
          reading.kind === "own" &&
          live.environment.project.organizationId === stamp.organizationId &&
          live.environmentId === olds.environmentId
        ) {
          return toAttributes(live, {
            ports: [],
            markerValue: reading.value,
            target: stamp,
            adopted: reading.origin === "adopted",
            claimed: true,
          });
        }
        // Anything else is a candidate. Reconcile refuses another
        // organization, environment or owner before it writes anything.
        return Unowned(toAttributes(live, unmanaged(stamp, true)));
      }

      return yield* findInterrupted({
        id,
        instanceId,
        environmentId: olds.environmentId,
        name: olds.name,
        owner,
        stamp,
      });
    }),

    lookup: Effect.fn(function* ({ applicationId }) {
      const stamp = yield* (yield* Target).bind();
      const live = yield* findApplication(applicationId);
      if (live === undefined) return undefined;
      if (live.environment.project.organizationId !== stamp.organizationId) {
        return yield* new ApplicationNotInOrganization({ applicationId });
      }
      return toAttributes(live, unmanaged(stamp, false));
    }),

    /**
     * Every application an Alchemy stack created on the target, from any
     * stack and stage: those whose label is a `created` marker naming the
     * application's own id. Adopted ones are left out. Refuses unless
     * `DOKPLOY_NUKE_ORIGIN` is the origin of the target.
     */
    list: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      yield* checkNukeOrigin(stamp);
      const environments = (yield* ProjectApi.all()).flatMap((project) => project.environments);
      const entries = (yield* Effect.forEach(environments, (environment) =>
        environmentApplications(environment.environmentId),
      )).flat();
      const found = yield* Effect.forEach(entries, (entry) => findApplication(entry.applicationId));
      return found.flatMap((live) => {
        if (live === undefined) return [];
        const value = markerLabel(live.labelsSwarm);
        const marker = value === undefined ? undefined : decodeMarker(value);
        if (marker?.origin !== "created" || marker.projectId !== live.applicationId) return [];
        return [
          toAttributes(live, {
            ports: [],
            markerValue: value,
            target: stamp,
            adopted: false,
            claimed: true,
          }),
        ];
      });
    }),

    // Applications go before the environments and projects that hold them.
    nuke: { dependsOn: ["Dokploy.Project", "Dokploy.Environment"] },

    reconcile: Effect.fn(function* ({ id, fqn, instanceId, news, olds, output, session }) {
      yield* refuseRename(
        fqn,
        (formerFqns) => new ApplicationRenameUnsupported({ fqn, formerFqns }),
      );
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      const stamp = yield* target.bind(output?.target);
      const desired = yield* checkProps(news);
      yield* prepareEnv(news.env);
      // The ids cannot change in place. Checked against the resolved props
      // before anything is written.
      if (output !== undefined) {
        if (news.applicationId !== undefined && news.applicationId !== output.applicationId) {
          return yield* new ApplicationIdChanged({
            from: output.applicationId,
            to: news.applicationId,
          });
        }
        if (news.environmentId !== output.environmentId) {
          return yield* new ApplicationReplacementRefused({
            applicationId: output.applicationId,
            reason: "environment",
          });
        }
        // A candidate found by id is claimed only while the declaration
        // still names it. The engine does not pass the adoption policy to
        // reconcile, so naming the id is all that can be checked.
        if (output.claimed !== true && output.adopted && news.applicationId === undefined) {
          return yield* new ApplicationAdoptionWithdrawn({ applicationId: output.applicationId });
        }
      }
      const owner = yield* currentOwner(fqn);

      let current = output;
      if (current === undefined) {
        if (news.applicationId !== undefined) {
          return yield* new ApplicationApi.ApplicationNotFound({
            applicationId: news.applicationId,
          });
        }
        // Props that were unresolved during the plan skip `read`, so the
        // lookup for an interrupted create runs here too.
        current = yield* findInterrupted({
          id,
          instanceId,
          environmentId: news.environmentId,
          name: news.name,
          owner,
          stamp,
        });
      }
      if (current === undefined) {
        const base = yield* appNameBase(id, instanceId);
        yield* target.assertWritable;
        const created = yield* ApplicationApi.create({
          name: news.name ?? base,
          appName: base,
          environmentId: news.environmentId,
          description: news.description,
        });
        const live = yield* ApplicationApi.one(created.applicationId);
        current = toAttributes(live, {
          ports: [],
          target: stamp,
          adopted: false,
          claimed: true,
          neverDeployed: true,
        });
        yield* checkpointAttributes(fqn, TYPE, instanceId, { ...current, rolloutPending: true });
      }
      const input: Converge = {
        fqn,
        instanceId,
        news,
        olds,
        current,
        desired,
        owner,
        stamp,
        session,
      };
      const claimed = current.claimed === true;
      return yield* Effect.gen(function* () {
        return claimed ? yield* converge(input) : yield* claim(input);
      }).pipe(withApplicationLock(stamp.origin, current.applicationId));
    }),

    delete: Effect.fn(function* ({ id, fqn, instanceId, output, session, force }) {
      yield* refuseTypeChange(fqn, TYPE, ApplicationTypeChanged);
      const target = yield* Target;
      yield* target.bind(output.target);
      yield* releaseClaim(TYPE, fqn, output.target, output.applicationId);
      const kept = keptOnDestroy(output);
      yield* Effect.gen(function* () {
        const live = yield* findApplication(output.applicationId);
        if (live === undefined) return;
        if (kept === "unclaimed") {
          // An adoption interrupted after its label write leaves the label
          // with no state to prove it. Only that exact label goes, and the
          // application stays.
          const owner = yield* currentOwner(fqn);
          const left = workloadMarker(owner, "adopted", live.applicationId);
          if (markerLabel(live.labelsSwarm) === left) {
            yield* target.assertDeletable;
            yield* ApplicationApi.update({
              applicationId: live.applicationId,
              labelsSwarm: withoutMarker(live.labelsSwarm),
            });
          }
          yield* session.note(
            `Left application ${output.name} alone: its adoption never completed.`,
          );
          return;
        }
        if (kept === "adopted") {
          // Only the label goes, and only while it is the one this
          // resource wrote.
          if (markerLabel(live.labelsSwarm) === undefined) return;
          yield* checkWitness(live, output.markerValue);
          yield* target.assertDeletable;
          yield* ApplicationApi.update({
            applicationId: live.applicationId,
            labelsSwarm: withoutMarker(live.labelsSwarm),
          });
          yield* session.note(`Kept adopted application ${output.name} and removed its label.`);
          return;
        }
        // The label this resource must find on the row, or `undefined` for
        // a create interrupted before its label.
        let witness: string | undefined;
        if (force === true) {
          // Nuke passes what `list` saw: a created marker naming this id.
          const listed =
            output.markerValue === undefined ? undefined : decodeMarker(output.markerValue);
          if (listed?.origin !== "created" || listed.projectId !== live.applicationId) {
            return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
          }
          yield* checkWitness(live, output.markerValue);
          witness = output.markerValue;
        } else if (
          output.markerValue !== undefined ||
          markerLabel(live.labelsSwarm) !== undefined
        ) {
          const owner = yield* currentOwner(fqn);
          const expected = workloadMarker(owner, "created", live.applicationId);
          if (output.markerValue !== undefined && output.markerValue !== expected) {
            return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
          }
          yield* checkWitness(live, expected);
          witness = expected;
        } else if (!matchesBase(live.appName, yield* appNameBase(id, instanceId))) {
          // A create interrupted before its label leaves no witness but the
          // generated name.
          return yield* new ApplicationOwnershipChanged({ applicationId: live.applicationId });
        }
        yield* target.assertDeletable;
        // A deploy still queued or running would recreate the service after
        // the delete, so it finishes first. A drain that times out leaves
        // the application and its service. Dokploy removes the service by
        // name, so one named like it must carry the application's id.
        const present = yield* drain(dokployReads, { applicationId: live.applicationId }).pipe(
          Effect.andThen(guardWitness(live.applicationId, witness)),
          Effect.andThen(
            DockerApi.resolveService({
              applicationId: live.applicationId,
              appName: live.appName,
              serviceId: output.serviceId,
              neverDeployed: false,
            }),
          ),
          Effect.as(true),
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.succeed(false)),
        );
        if (!present) return;
        yield* ApplicationApi.remove(live.applicationId).pipe(
          Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
        );
        if ((yield* findApplication(live.applicationId)) !== undefined) {
          return yield* new ApplicationDeleteUnconfirmed({ applicationId: live.applicationId });
        }
        yield* awaitTasksGone(live.appName, session);
      }).pipe(withApplicationLock(output.target.origin, output.applicationId));
    }),
  });
