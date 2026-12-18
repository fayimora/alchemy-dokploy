import * as DokployPatch from "@distilled.cloud/dokploy/patch";
import { Effect, Schema } from "effect";
import { query } from "./operation.ts";

// A patch holds file content that is applied to the checkout before a
// build, and may quote anything. Only whether each one is enabled is read.
const PatchRow = Schema.Struct({ enabled: Schema.Boolean });

/**
 * How many of the application's patches are enabled. Fixtures:
 * `service/patch.byEntityId.none.json`, `enabled.json`, `disabled.json`.
 */
export const enabledCount = (applicationId: string) =>
  DokployPatch.listPatchesByEntityId({ id: applicationId, type: "application" }).pipe(
    query("patch.byEntityId", Schema.Array(PatchRow)),
    Effect.map((rows) => rows.filter((row) => row.enabled).length),
  );
