import * as DokployApplication from "@distilled.cloud/dokploy/application";
import * as DokployCompose from "@distilled.cloud/dokploy/compose";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import { Schema, SchemaGetter } from "effect";
import { missingApplication } from "./application.ts";
import { missingCompose } from "./compose.ts";
import { query, whenKnown } from "./operation.ts";

// The reads behind `readApplicationLogs` and `readComposeLogs`
// (`RuntimeLogs.ts`). The rows are narrowed to what shows whose they are
// and where they run, so no env, file or token is decoded. A log holds
// whatever the workload printed, secrets included, so its text is decoded
// straight into `Redacted`: the span of the call never ends with it, and
// Dokploy's error text, which can quote the output, is dropped as for any
// other call (`operation.ts`).

/**
 * An application as `application.one` returns it, narrowed to what shows
 * that it is the recorded one and where it runs. Fixture:
 * `application.one.json`.
 */
export const ApplicationLogTarget = Schema.Struct({
  applicationId: Schema.String,
  appName: Schema.String,
  environmentId: Schema.String,
  environment: Schema.Struct({ project: Schema.Struct({ organizationId: Schema.String }) }),
  serverId: Schema.NullOr(Schema.String),
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
});
export type ApplicationLogTarget = typeof ApplicationLogTarget.Type;

/**
 * A Compose service as `compose.one` returns it, narrowed the same way;
 * its marker is its `description`. Fixture:
 * `compose/deploy/compose.one.after-create.json`.
 */
export const ComposeLogTarget = Schema.Struct({
  composeId: Schema.String,
  appName: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
  environment: Schema.Struct({ project: Schema.Struct({ organizationId: Schema.String }) }),
  serverId: Schema.NullOr(Schema.String),
  composeType: Schema.String,
});
export type ComposeLogTarget = typeof ComposeLogTarget.Type;

/** The application narrowed to {@link ApplicationLogTarget}. */
export const applicationTarget = (applicationId: string) =>
  DokployApplication.getApplication({ applicationId }).pipe(
    query("application.one", ApplicationLogTarget, missingApplication(applicationId)),
  );

/** The Compose service narrowed to {@link ComposeLogTarget}. */
export const composeTarget = (composeId: string) =>
  DokployCompose.getCompose({ composeId }).pipe(
    query("compose.one", ComposeLogTarget, missingCompose(composeId)),
  );

// An empty body, which the SDK reads as `{}`, is no output.
const NoText = Schema.Record(Schema.String, Schema.Never).pipe(
  Schema.decodeTo(Schema.Literal(""), {
    decode: SchemaGetter.transform(() => "" as const),
    encode: SchemaGetter.transform(() => ({})),
  }),
);

/** The output of `docker logs`, a JSON string, kept `Redacted` from the moment it is decoded. */
export const LogText = Schema.RedactedFromValue(Schema.Union([Schema.String, NoText]));

/**
 * The last `tail` lines the application's container printed, with Docker's
 * timestamps. Dokploy v0.31.4 (`routers/application.ts:1265-1298`,
 * `getContainerLogs` in `services/docker.ts:433-511`) runs, on the
 * application's server or the Dokploy host, `docker ps -q --filter
 * "name=^<appName>" | head -1` and reads that container's logs with its
 * stderr merged in; with no running container it reads `docker service
 * logs --raw <appName>` instead, and with neither it fails with "No
 * container or service found". Sent once: each request runs Docker over SSH
 * on a remote server, and calling the action again repeats its checks.
 */
export const applicationLogs = (applicationId: string, tail: number) =>
  DokployApplication.readApplicationLogs({ applicationId, tail }).pipe(
    Retry.none,
    query(
      "application.readLogs",
      LogText,
      missingApplication(applicationId),
      whenKnown(
        "InternalServerError",
        /^No container or service found for: /,
        "the application has no container and no Swarm service on its Docker",
      ),
    ),
  );

/**
 * The last `tail` lines the container `containerId` of the Compose
 * printed, with Docker's timestamps. Dokploy v0.31.4
 * (`routers/compose.ts:1235-1285`) refuses a container whose labels do not
 * name the Compose's project (`containerBelongsToService` in
 * `server/wss/container-ownership.ts`), then reads `docker container logs`
 * of it with its stderr merged in. Sent once, as {@link applicationLogs}.
 */
export const composeLogs = (composeId: string, containerId: string, tail: number) =>
  DokployCompose.readComposeLogs({ composeId, containerId, tail }).pipe(
    Retry.none,
    query(
      "compose.readLogs",
      LogText,
      missingCompose(composeId),
      whenKnown(
        "Unauthorized",
        /^Container does not belong to this compose$/,
        "Dokploy did not show the container to be one of the Compose's",
      ),
    ),
  );
