import * as Dokploy from "@distilled.cloud/dokploy";
import { Effect, Schema } from "effect";
import { query } from "../api/operation.ts";

// Whether the API key can see every domain the Traefik of the Dokploy
// server may serve a certificate for. Only ids are decoded.

const Organizations = Schema.Array(Schema.Struct({ id: Schema.String }));

/**
 * How many organizations the API key's user belongs to (`organization.all`).
 * Every other read shows only the active one, while all of them share the
 * Traefik of the Dokploy server.
 */
export const organizationCount = () =>
  Dokploy.organization.listOrganizations({}).pipe(
    query("organization.all", Organizations),
    Effect.map((rows) => rows.length),
  );
