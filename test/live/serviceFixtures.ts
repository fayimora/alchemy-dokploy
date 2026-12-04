import { unzipFiles } from "alchemy/Util/zip";
import { Cause, Effect, Exit, Layer } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ApplicationApi from "../../src/api/application.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import { SERVICE_BUNDLE_LABEL } from "../../src/internal/ServiceBundle.ts";
import { serviceReads } from "../../src/internal/ServiceDeploy.ts";
import { markerLabel } from "../../src/internal/WorkloadMarker.ts";
import { providers } from "../../src/Providers.ts";
import { ServiceRolloutReads } from "../../src/ServiceProvider.ts";
import { cleanLedger, type FixtureLedger, liveTest } from "./helpers.ts";

// What the live Service tests record of their fixtures, before each is
// built: every upload's application and bundle, and every database as its
// create answers, before its deploy. And the requests each apply sends
// that upload code or start a deploy.

/** The ledger of the running test, if it keeps one. */
export const recording: { ledger: FixtureLedger | undefined } = { ledger: undefined };

/** The bundle label the Dockerfile in an upload's archive sets. */
const bundleOf = (zip: Uint8Array) =>
  Effect.map(unzipFiles(zip), (files) => {
    const dockerfile = new TextDecoder().decode(files.Dockerfile!);
    return new RegExp(`${SERVICE_BUNDLE_LABEL}="([0-9a-f]{64})"`).exec(dockerfile)![1]!;
  });

/** Record the application an upload goes to, where it is and what it is marked with, and its bundle. */
const recordUpload = (open: FixtureLedger, applicationId: string, zip: Uint8Array) =>
  Effect.gen(function* () {
    const live = yield* ApplicationApi.serviceDetail(applicationId);
    open.add({
      applications: [
        {
          applicationId,
          appName: live.appName,
          projectId: live.environment.projectId,
          environmentId: live.environmentId,
          marker: markerLabel(live.labelsSwarm) ?? "",
        },
      ],
      bundles: [yield* bundleOf(zip)],
    });
  }).pipe(Effect.orDie);

/** `liveTest` with each upload recorded in {@link recording}'s ledger before it is sent. */
export const recordingLiveTest = () =>
  liveTest({
    providers: providers().pipe(
      Layer.provideMerge(
        Layer.succeed(ServiceRolloutReads, {
          ...serviceReads,
          upload: (input) =>
            Effect.suspend(() =>
              recording.ledger === undefined
                ? serviceReads.upload(input)
                : Effect.andThen(
                    recordUpload(recording.ledger, input.applicationId, input.zip),
                    serviceReads.upload(input),
                  ),
            ),
        }),
      ),
    ),
  });

const CREATES = new Map<string, DatabaseApi.Engine>(
  DatabaseApi.ENGINES.map((engine) => [`${engine}.create`, engine] as const),
);

/** Record the database a create answered with, in {@link recording}'s ledger. */
const recordCreate = async (engine: DatabaseApi.Engine, response: Response) => {
  if (recording.ledger === undefined || !response.ok) return;
  const row = (await response.clone().json()) as Record<string, unknown>;
  const databaseId = row[`${engine}Id`];
  const { appName, environmentId } = row;
  if (typeof databaseId !== "string" || typeof appName !== "string") return;
  recording.ledger.add({
    databases: [
      {
        engine,
        databaseId,
        appName,
        environmentId: String(environmentId),
        volume: `${appName}-data`,
      },
    ],
  });
};

/**
 * Run `effect`, recording each database it creates before the create's
 * answer reaches the provider, and count the requests it sends that
 * upload code or start a plain deploy.
 */
export const tracked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sent = { uploads: 0, deploys: 0 };
    const result = yield* effect.pipe(
      Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
        if (procedure === "application.dropDeployment") sent.uploads += 1;
        if (procedure === "application.deploy" || procedure === "application.redeploy") {
          sent.deploys += 1;
        }
        const response = await globalThis.fetch(input, init);
        const engine = CREATES.get(procedure);
        if (engine !== undefined) await recordCreate(engine, response);
        return response;
      }),
    );
    return { result, sent };
  });

/**
 * Run `destroy`, which bounds itself, then clean up the ledger at `path`
 * and what it lists, on its own budget; a failure of either fails the
 * test, and the ledger stays until everything it lists is gone.
 */
export const cleanUp = <R>(destroy: Effect.Effect<unknown, never, R>, path: string) =>
  Effect.gen(function* () {
    const destroyed = yield* Effect.exit(destroy);
    const cleaned = yield* Effect.exit(cleanLedger(path));
    if (Exit.isSuccess(cleaned)) {
      yield* Effect.logInfo(`removed ${cleaned.value} built images`);
    }
    const causes = [
      ...(Exit.isFailure(destroyed) ? [destroyed.cause] : []),
      ...(Exit.isFailure(cleaned) ? [cleaned.cause] : []),
    ] as Array<Cause.Cause<unknown>>;
    if (causes.length > 0) {
      return yield* Effect.die(Cause.squash(causes.reduce((a, b) => Cause.combine(a, b))));
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        recording.ledger = undefined;
      }),
    ),
  );
