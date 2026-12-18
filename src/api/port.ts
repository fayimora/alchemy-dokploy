import * as DokployPort from "@distilled.cloud/dokploy/port";
import { Data, Schema } from "effect";
import { mutation, whenBadRequest, whenNotFound } from "./operation.ts";

/** No port with this id exists. */
export class PortNotFound extends Data.TaggedError("Dokploy.PortNotFound")<{
  readonly portId: string;
}> {
  override get message() {
    return `Dokploy has no port ${this.portId}.`;
  }
}

/**
 * Dokploy refused to insert a port row. It answers every failure of
 * `port.create` the same way, a missing application included
 * (`deploy/port.create.missing-application.json`), so this says nothing
 * about why.
 */
export class PortCreateFailed extends Data.TaggedError("Dokploy.PortCreateFailed")<{
  readonly applicationId: string;
  readonly publishedPort: number;
  readonly protocol: PortProtocol;
}> {
  override get message() {
    return `Dokploy refused to add port ${this.publishedPort}/${this.protocol} to application ${this.applicationId}. It gives the same answer when the application is missing or not permitted.`;
  }
}

export const PortProtocol = Schema.Literals(["tcp", "udp"]);
export type PortProtocol = typeof PortProtocol.Type;

export const PublishMode = Schema.Literals(["ingress", "host"]);
export type PublishMode = typeof PublishMode.Type;

/**
 * A published port row. Fixtures: `deploy/port.create.json`,
 * `deploy/port.update.json`, `deploy/port.delete.json`, and the `ports` of
 * `deploy/application.one.with-port.json`.
 */
export const PortRow = Schema.Struct({
  portId: Schema.String,
  publishedPort: Schema.Number,
  targetPort: Schema.Number,
  protocol: PortProtocol,
  publishMode: PublishMode,
});
export type PortRow = typeof PortRow.Type;

/** The full tuple a port row holds; `port.update` requires every part. */
export interface PortTuple {
  readonly publishedPort: number;
  readonly targetPort: number;
  readonly protocol: PortProtocol;
  readonly publishMode: PublishMode;
}

// `port.update` and `port.delete` look the row up outside their catch, so a
// missing id is a 404 "Port not found" (`deploy/port.update.not-found.json`,
// `deploy/port.delete.not-found.json`).
const missing = (portId: string) =>
  whenNotFound(/^Port not found$/, () => new PortNotFound({ portId }));

/**
 * Add a published port to an application. Takes effect at the next deploy.
 * Sent once, never retried: Dokploy has no unique constraint on the tuple.
 */
export const create = (input: PortTuple & { readonly applicationId: string }) =>
  DokployPort.createPort(input).pipe(
    mutation(
      "port.create",
      PortRow,
      whenBadRequest(
        /^Error input: Inserting port$/,
        () =>
          new PortCreateFailed({
            applicationId: input.applicationId,
            publishedPort: input.publishedPort,
            protocol: input.protocol,
          }),
      ),
    ),
  );

/** Replace a port's tuple. Takes effect at the next deploy. */
export const update = (input: PortTuple & { readonly portId: string }) =>
  DokployPort.updatePort(input).pipe(mutation("port.update", PortRow, missing(input.portId)));

/** Delete a port row. Takes effect at the next deploy. */
export const remove = (portId: string) =>
  DokployPort.deletePort({ portId }).pipe(mutation("port.delete", PortRow, missing(portId)));
