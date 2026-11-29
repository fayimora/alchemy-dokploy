import * as Dokploy from "@distilled.cloud/dokploy";
import { Schema } from "effect";
import { query } from "./operation.ts";

/** The caller's membership; only its organization is read (`user.get.json`). */
export const Membership = Schema.Struct({ organizationId: Schema.String });
export type Membership = typeof Membership.Type;

/** The membership the API key belongs to. Wire procedure `user.get`. */
export const get = () => Dokploy.user.getCurrentUser({}).pipe(query("user.get", Membership));
