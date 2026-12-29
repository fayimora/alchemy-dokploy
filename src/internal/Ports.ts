import { Data } from "effect";
import type { PortProtocol, PortRow, PortTuple, PublishMode } from "../api/port.ts";

/** A published port as the props declare it, with the defaults filled in. */
export interface DesiredPort {
  readonly published: number;
  readonly target: number;
  readonly protocol: PortProtocol;
  readonly publishMode: PublishMode;
}

/** A port row this resource made and manages, as its attributes record it. */
export interface ManagedPort extends DesiredPort {
  readonly portId: string;
}

/**
 * A live port row that state does not record holds a key the props
 * declare, or a key an interrupted deploy of this resource was writing.
 * Swarm publishes one port per number and protocol, and nothing proves who
 * made the row, so it is not taken over, even when it matches the props
 * exactly. Nothing was written.
 */
export class PortConflict extends Data.TaggedError("Dokploy.PortConflict")<{
  readonly applicationId: string;
  readonly portId: string;
  readonly published: number;
  readonly protocol: PortProtocol;
}> {
  override get message() {
    return `Dokploy application ${this.applicationId} already has port ${this.published}/${this.protocol} (row ${this.portId}), which this resource does not manage, so no port was changed. Remove that port in the dashboard and deploy again. If no deploy of this resource was interrupted while writing ${this.published}/${this.protocol}, leaving it out of the props also works.`;
  }
}

/** A port's identity: Swarm allows one published port per number and protocol. */
export const portKey = (port: { readonly published: number; readonly protocol: string }) =>
  `${port.published}/${port.protocol}`;

export const rowKey = (row: PortRow) =>
  portKey({ published: row.publishedPort, protocol: row.protocol });

export const toTuple = (port: DesiredPort): PortTuple => ({
  publishedPort: port.published,
  targetPort: port.target,
  protocol: port.protocol,
  publishMode: port.publishMode,
});

const sameTuple = (row: PortRow, port: DesiredPort) =>
  row.publishedPort === port.published &&
  row.targetPort === port.target &&
  row.protocol === port.protocol &&
  row.publishMode === port.publishMode;

/** The ports as one sorted list of `published:target/protocol/mode`, for comparing rollouts. */
export const portsComponent = (ports: ReadonlyArray<DesiredPort>): ReadonlyArray<string> =>
  ports
    .map((port) => `${port.published}:${port.target}/${port.protocol}/${port.publishMode}`)
    .toSorted();

/** The port writes that bring the live rows to the props, worked out before any is sent. */
export interface PortPlan {
  /** Recorded rows that already match; nothing is sent for them. */
  readonly keep: ReadonlyArray<ManagedPort>;
  readonly update: ReadonlyArray<ManagedPort>;
  readonly create: ReadonlyArray<DesiredPort>;
  /** Recorded rows the props no longer list and that are still live. */
  readonly remove: ReadonlyArray<string>;
  /** Live rows this resource does not manage, as `published/protocol`. */
  readonly siblings: ReadonlyArray<string>;
}

/**
 * Plan the port writes for `desired` against the rows `recorded` in state
 * and the `live` rows, or find the conflict that forbids them.
 *
 * - A recorded row that is live and matches is kept, with no write.
 * - A recorded row that is live and differs is updated with the full tuple.
 * - A recorded row that is gone is made again, and so is a declared port
 *   that has no recorded row.
 * - A recorded row whose key the props no longer list is deleted.
 * - A live row that state does not record is never changed. One on a key
 *   the props declare is a {@link PortConflict}, even when it matches, and
 *   so is one on an `unsettled` key, whatever the props declare.
 *
 * `desired` undefined means the props leave ports alone: nothing is
 * written, and the recorded rows stay recorded.
 */
export const planPorts = (
  applicationId: string,
  desired: ReadonlyArray<DesiredPort> | undefined,
  recorded: ReadonlyArray<ManagedPort>,
  live: ReadonlyArray<PortRow>,
  unsettled: ReadonlyArray<string> = [],
): PortPlan | PortConflict => {
  const recordedIds = new Set(recorded.map((port) => port.portId));
  const unrecorded = live.filter((row) => !recordedIds.has(row.portId));
  const siblings = unrecorded.map(rowKey).toSorted();
  const keys = new Set([...(desired ?? []).map(portKey), ...unsettled]);
  const held = unrecorded.find((row) => keys.has(rowKey(row)));
  if (held !== undefined) {
    return new PortConflict({
      applicationId,
      portId: held.portId,
      published: held.publishedPort,
      protocol: held.protocol,
    });
  }
  if (desired === undefined) return { keep: [], update: [], create: [], remove: [], siblings };

  const liveById = new Map(live.map((row) => [row.portId, row]));
  const keep: Array<ManagedPort> = [];
  const update: Array<ManagedPort> = [];
  const create: Array<DesiredPort> = [];
  for (const port of desired) {
    const own = recorded.find(
      (entry) => portKey(entry) === portKey(port) && liveById.has(entry.portId),
    );
    if (own === undefined) create.push(port);
    else if (sameTuple(liveById.get(own.portId)!, port)) keep.push({ ...port, portId: own.portId });
    else update.push({ ...port, portId: own.portId });
  }
  const used = new Set([...keep, ...update].map((port) => port.portId));
  const remove = recorded
    .filter((port) => !used.has(port.portId) && liveById.has(port.portId))
    .map((port) => port.portId);
  return { keep, update, create, remove, siblings };
};
