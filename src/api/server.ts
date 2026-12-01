import * as Dokploy from "@distilled.cloud/dokploy";
import { Schema } from "effect";
import { query } from "./operation.ts";

// `server.all` nests each server's metrics configuration, whose token is a
// secret (`deps-a/server/server.all.json`). Only the ids are decoded.

/** A server as `server.all` lists it: its id and the SSH key it connects with. */
export const ServerRef = Schema.Struct({
  serverId: Schema.String,
  sshKeyId: Schema.NullOr(Schema.String),
});
export type ServerRef = typeof ServerRef.Type;

/** Every server of the caller's organization. */
export const all = () =>
  Dokploy.server.listServers({}).pipe(query("server.all", Schema.Array(ServerRef)));
