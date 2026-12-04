import { Data, Effect } from "effect";
import type { TaskState } from "../api/docker.ts";
import { Target, TargetMismatch } from "./Target.ts";

/** The instance-wide resources this provider only looks up. */
export type InstanceLookupResource =
  | "InstancePanelSettings"
  | "TraefikConfiguration"
  | "MonitoringConfiguration";

/**
 * One of the instance-wide lookups was declared as a managed resource, or
 * looked up on Dokploy Cloud, which has no instance settings, Traefik or
 * monitoring of its own to read. Nothing was written.
 */
export class InstanceLookupUnsupported extends Data.TaggedError(
  "Dokploy.InstanceLookupUnsupported",
)<{
  readonly resource: InstanceLookupResource;
  readonly reason: "declared" | "cloud";
  /** The logical id of the declaration, for `declared`. */
  readonly fqn?: string;
}> {
  override get message() {
    return this.reason === "cloud"
      ? `Dokploy Cloud has nothing Dokploy.${this.resource}.lookup({}) can read.`
      : `${this.fqn} declares Dokploy.${this.resource}, which this provider only reads, so nothing was written. Change it in the dashboard and use Dokploy.${this.resource}.lookup({}).`;
  }
}

/** The target, once it is a self-hosted instance, with the id of its settings row. */
export const selfHosted = Effect.fn(function* (resource: InstanceLookupResource) {
  const stamp = yield* (yield* Target).bind();
  if (stamp.instanceId === undefined) {
    return yield* new InstanceLookupUnsupported({ resource, reason: "cloud" });
  }
  return { stamp, instanceId: stamp.instanceId };
});

/** Fail unless a settings row read now is the one the target was resolved from. */
export const sameRow = (id: string | undefined, instanceId: string) =>
  id === instanceId ? Effect.void : Effect.fail(new TargetMismatch({ part: "instanceId" }));

/**
 * Whether the Swarm service `service` runs, from its task listing: `true`
 * when one of its tasks runs, `false` when every listed task is one of its
 * own and none runs, and `"unknown"` otherwise. An empty listing is
 * unknown, since Dokploy answers one for a failed read too.
 */
export const runningFrom = (
  service: string,
  tasks: ReadonlyArray<TaskState>,
): boolean | "unknown" => {
  const own = (task: TaskState) =>
    task.name.startsWith(`${service}.`) && /^[a-z0-9]+$/.test(task.name.slice(service.length + 1));
  if (tasks.some((task) => own(task) && task.state === "running")) return true;
  return tasks.length > 0 && tasks.every(own) ? false : "unknown";
};

/** The provider hooks of an instance-wide lookup: a declaration is refused, and nothing is ever deleted. */
export const lookupOnly = (resource: InstanceLookupResource) => ({
  reconcile: ({ fqn }: { readonly fqn: string }) =>
    Effect.fail(new InstanceLookupUnsupported({ resource, reason: "declared", fqn })),
  delete: () => Effect.void,
});
