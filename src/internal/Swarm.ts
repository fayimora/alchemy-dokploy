import { createHash } from "node:crypto";
import type { ServiceMount, ServiceSettings } from "../api/docker.ts";

// Dokploy stores each Swarm setting as one column in Docker's spelling and
// writes it to the service whole at the next deploy. The waiter checks a
// managed column against the service whole too, so a field the column no
// longer holds but the service still runs fails the check.

type Fields = Readonly<Record<string, unknown>>;

/** A managed Swarm setting that is an object Docker reports field by field. */
type SwarmColumn = Exclude<keyof ServiceSettings, "stopGracePeriod">;

/**
 * The Swarm settings a deploy must leave on the service, in Dokploy's
 * column form. A missing key is not checked; `null` is Dokploy's default.
 */
export interface SwarmSettings {
  readonly healthCheck?: Fields | null;
  readonly restartPolicy?: Fields | null;
  readonly updateConfig?: Fields | null;
  readonly rollbackConfig?: Fields | null;
  readonly placement?: Fields | null;
  /** Nanoseconds. */
  readonly stopGracePeriod?: number | null;
}

/** The labels a deploy must leave on the containers, checked per key. */
export interface LabelCheck {
  readonly present: Readonly<Record<string, string>>;
  /** Keys the deploy removed. */
  readonly absent: ReadonlyArray<string>;
}

const SECONDS = 1_000_000_000;

// What Docker reports for a field the spec leaves out
// (`extras/docker.getConfig.swarm-default.json`, `swarm-set.json`).
const UPDATE_DEFAULTS: Fields = {
  Delay: 0,
  FailureAction: "pause",
  Monitor: 5 * SECONDS,
  MaxFailureRatio: 0,
};
const DOCKER_DEFAULTS: Record<SwarmColumn, Fields> = {
  healthCheck: { Interval: 0, Timeout: 0, StartPeriod: 0, Retries: 0 },
  restartPolicy: { Condition: "any", Delay: 5 * SECONDS, MaxAttempts: 0, Window: 0 },
  updateConfig: UPDATE_DEFAULTS,
  rollbackConfig: UPDATE_DEFAULTS,
  placement: { Constraints: [], Preferences: [], MaxReplicas: 0, Platforms: [] },
};
export const DOCKER_STOP_GRACE = 10 * SECONDS;

/**
 * What Dokploy writes for a column that is `null`
 * (`generateConfigContainer`, v0.31.4). With mounts it pins the service to
 * a manager.
 */
const dokployDefault = (column: SwarmColumn, mountCount: number): Fields | undefined => {
  switch (column) {
    case "updateConfig":
      return { Parallelism: 1, Order: "start-first", FailureAction: "rollback" };
    case "rollbackConfig":
      return { Parallelism: 1, Order: "start-first" };
    case "placement":
      return { Constraints: mountCount > 0 ? ["node.role==manager"] : [] };
    default:
      return undefined;
  }
};

/** JSON with object keys sorted, so key order never counts. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).toSorted(([a], [b]) => a.localeCompare(b)))
      : item,
  );

/**
 * An opaque revision of a setting: the SHA-256 of its canonical JSON, so a
 * health check's command or a label's value never shows in it.
 */
export const revisionOf = (value: unknown): string =>
  createHash("sha256").update(canonical(value)).digest("hex");

/**
 * Whether every field of the two objects is equal, a missing one taken as
 * Docker's default. Docker leaves some zero fields out of what it reports,
 * so a wanted 0 also matches a field the service does not report.
 */
const sameFields = (defaults: Fields, wanted: Fields, running: Fields) =>
  [...new Set([...Object.keys(defaults), ...Object.keys(wanted), ...Object.keys(running)])].every(
    (key) =>
      (wanted[key] === 0 && running[key] === undefined) ||
      canonical(wanted[key] ?? defaults[key]) === canonical(running[key] ?? defaults[key]),
  );

/**
 * A placement with its constraints as a sorted set: a task needs every
 * one, so their order and repeats do not count. Preferences apply in
 * order and stay as they are.
 */
const constraintSet = (placement: Fields): Fields =>
  Array.isArray(placement.Constraints)
    ? {
        ...placement,
        Constraints: [...new Set<unknown>(placement.Constraints)].toSorted((a, b) =>
          canonical(a).localeCompare(canonical(b)),
        ),
      }
    : placement;

/** Whether the service runs one managed column, given as Dokploy stores it. */
export const runsColumn = (
  column: SwarmColumn,
  wanted: Fields | null,
  running: Fields | undefined,
  mountCount: number,
): boolean => {
  const effective = wanted ?? dokployDefault(column, mountCount);
  // A health check is either there or not; Docker fills in the others.
  if (column === "healthCheck" && (effective === undefined || running === undefined)) {
    return effective === undefined && running === undefined;
  }
  if (column === "placement") {
    return sameFields(
      DOCKER_DEFAULTS.placement,
      constraintSet(effective ?? {}),
      constraintSet(running ?? {}),
    );
  }
  return sameFields(DOCKER_DEFAULTS[column], effective ?? {}, running ?? {});
};

/**
 * Whether two placement columns, as Dokploy stores them, put the tasks on
 * the same nodes once Dokploy fills in its default.
 */
export const samePlacement = (a: Fields | null, b: Fields | null, mountCount: number): boolean =>
  runsColumn("placement", a, b ?? dokployDefault("placement", mountCount), mountCount);

/** A managed Swarm setting, by its prop's name. */
export type SwarmKey = keyof SwarmSettings;

/** How one managed Swarm setting is stored, written and checked. */
export interface SwarmSetting<K extends SwarmKey & keyof ServiceSettings> {
  /** The application row's column, which Dokploy writes to the service whole. */
  readonly column: `${K}Swarm`;
  /** Whether the service runs `wanted`, as Dokploy stores it; `null` is Dokploy's default. */
  readonly runs: (
    wanted: NonNullable<SwarmSettings[K]> | null,
    running: ServiceSettings[K],
    mountCount: number,
  ) => boolean;
}

/**
 * Every managed Swarm setting. Planning, the config write and the
 * waiter's check all read this one table, so a setting is never written
 * without being checked on the service, and adding one needs its column,
 * its check and the field the service decoder reads.
 */
export const SWARM: { readonly [K in SwarmKey]: SwarmSetting<K> } = {
  healthCheck: {
    column: "healthCheckSwarm",
    runs: (wanted, running, mountCount) => runsColumn("healthCheck", wanted, running, mountCount),
  },
  restartPolicy: {
    column: "restartPolicySwarm",
    runs: (wanted, running, mountCount) => runsColumn("restartPolicy", wanted, running, mountCount),
  },
  updateConfig: {
    column: "updateConfigSwarm",
    runs: (wanted, running, mountCount) => runsColumn("updateConfig", wanted, running, mountCount),
  },
  rollbackConfig: {
    column: "rollbackConfigSwarm",
    runs: (wanted, running, mountCount) =>
      runsColumn("rollbackConfig", wanted, running, mountCount),
  },
  placement: {
    column: "placementSwarm",
    runs: (wanted, running, mountCount) => runsColumn("placement", wanted, running, mountCount),
  },
  stopGracePeriod: {
    column: "stopGracePeriodSwarm",
    // Docker leaves a period of 0 out of what it reports.
    runs: (wanted, running) =>
      (wanted === 0 && running === undefined) ||
      (wanted ?? DOCKER_STOP_GRACE) === (running ?? DOCKER_STOP_GRACE),
  },
};

/** The managed Swarm settings, in the order the table lists them. */
export const SWARM_KEYS = Object.keys(SWARM) as ReadonlyArray<SwarmKey>;

const runsSetting = <K extends SwarmKey>(
  key: K,
  wanted: SwarmSettings[K],
  running: ServiceSettings[K],
  mountCount: number,
) => {
  const setting: SwarmSetting<K> = SWARM[key];
  return wanted === undefined || setting.runs(wanted, running, mountCount);
};

/** Whether the service runs every managed Swarm setting. */
export const runsSettings = (
  settings: SwarmSettings,
  running: ServiceSettings,
  mountCount: number,
): boolean => SWARM_KEYS.every((key) => runsSetting(key, settings[key], running[key], mountCount));

/**
 * Since v0.31.5 Dokploy adds one /dev/shm tmpfs outside the mount rows
 * (`generateShmMount`). It neither stores data nor pins the task to a
 * manager. Only discount a mount that matches the row's byte count.
 */
export const explicitMounts = (
  mounts: ReadonlyArray<ServiceMount>,
  shmSize: string | null | undefined,
): ReadonlyArray<ServiceMount> => {
  if (!shmSize) return mounts;
  const generated = mounts.findIndex(
    (mount) =>
      mount.type === "tmpfs" &&
      mount.target === "/dev/shm" &&
      !mount.source &&
      mount.tmpfsBytes !== undefined &&
      Number.isSafeInteger(mount.tmpfsBytes) &&
      mount.tmpfsBytes > 0 &&
      String(mount.tmpfsBytes) === shmSize,
  );
  return generated === -1 ? mounts : mounts.toSpliced(generated, 1);
};

/** Whether the containers carry each present label and none of the absent ones. */
export const runsLabels = (check: LabelCheck, labels: Readonly<Record<string, string>>): boolean =>
  Object.entries(check.present).every(([key, value]) => labels[key] === value) &&
  check.absent.every((key) => !(key in labels));
