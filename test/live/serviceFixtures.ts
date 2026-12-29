import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import { Cause, Effect, Exit, Layer } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as DatabaseApi from "../../src/api/database.ts";
import { serviceReadsOn } from "../../src/internal/ServiceDeploy.ts";
import { providers } from "../../src/Providers.ts";
import { ServiceRolloutReads } from "../../src/ServiceProvider.ts";
import { cleanLedger, type FixtureLedger, liveTest } from "./helpers.ts";
import {
  NO_REMOTE,
  recordCreate,
  recordRollout,
  recordScheduleCreate,
  recordUpload,
  type RemoteServer,
  withheldRemove,
} from "./ledger.ts";

// What the live Service tests record of their fixtures, before each is
// built: every upload's application and bundle, and every database as its
// create answers, before its deploy; and the image each verified rollout
// ran, before the next upload can move its tag. And the requests each
// apply sends that upload code or start a deploy.

/**
 * The ledger of the running test, if it keeps one, and the remote test
 * server it may build on, as its guard checked it: an upload to that
 * server is recorded with its node, and a remove there is checked on it.
 */
export const recording: { ledger: FixtureLedger | undefined; remote?: RemoteServer | undefined } = {
  ledger: undefined,
};

/** The nodes of the servers the running test may build on, by server id. */
const recordedNodes = () =>
  new Map(
    recording.remote === undefined ? [] : [[recording.remote.serverId, recording.remote.nodeId]],
  );

/**
 * `liveTest` with each upload recorded in {@link recording}'s ledger before
 * it is sent, and each verified rollout's image as it is verified.
 */
export const recordingLiveTest = () =>
  liveTest({
    providers: providers().pipe(
      Layer.provideMerge(
        Layer.succeed(ServiceRolloutReads, (placement) => {
          const reads = serviceReadsOn(placement);
          return {
            ...reads,
            upload: (input) =>
              Effect.suspend(() =>
                recording.ledger === undefined
                  ? reads.upload(input)
                  : Effect.andThen(
                      recordUpload(
                        recording.ledger,
                        input.applicationId,
                        input.zip,
                        recordedNodes(),
                      ),
                      reads.upload(input),
                    ),
              ),
            verified: (rollout) =>
              Effect.suspend(() =>
                recording.ledger === undefined
                  ? Effect.void
                  : recordRollout(recording.ledger, placement, rollout),
              ),
          };
        }),
      ),
    ),
  });

const CREATES = new Map<string, DatabaseApi.Engine>(
  DatabaseApi.ENGINES.map((engine) => [`${engine}.create`, engine] as const),
);

/**
 * Run `effect`, recording each database it creates, and each schedule in
 * one, before the create's answer reaches the provider, and its own
 * service using its data volume before its remove is sent, and count the
 * requests it sends that upload code or start a plain deploy. `mutations`
 * names each request sent that is not a read, by its procedure only, never
 * with its body. While a test keeps a ledger, its stack's destroy runs
 * inside this too: the ledger's cleanup removes a database's volume only
 * once that record shows its own service using it.
 */
export const tracked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sent = { uploads: 0, deploys: 0 };
    const mutations: Array<string> = [];
    // Reads made before a remove use the fetch outside this one.
    const context = yield* Effect.context<DokployOpContext>();
    const result = yield* effect.pipe(
      Effect.provideService(FetchHttpClient.Fetch, async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        const procedure = new URL(url).pathname.split("/").at(-1) ?? "";
        // A remove whose check fails is answered with a refusal, not sent.
        if (recording.ledger !== undefined) {
          const withheld = await Effect.runPromiseWith(context)(
            withheldRemove(
              recording.ledger,
              procedure,
              init,
              recording.remote === undefined ? NO_REMOTE : Effect.succeed(recording.remote),
            ),
          );
          if (withheld !== undefined) return withheld;
        }
        // Dokploy reads with GET and changes anything with POST.
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        if (method.toUpperCase() !== "GET") mutations.push(procedure);
        if (procedure === "application.dropDeployment") sent.uploads += 1;
        if (procedure === "application.deploy" || procedure === "application.redeploy") {
          sent.deploys += 1;
        }
        const response = await globalThis.fetch(input, init);
        const engine = CREATES.get(procedure);
        // A database on the remote test server is recorded with its node.
        if (engine !== undefined && recording.ledger !== undefined) {
          await recordCreate(recording.ledger, engine, response, recordedNodes());
        } else if (recording.ledger !== undefined) {
          await recordScheduleCreate(recording.ledger, procedure, response);
        }
        return response;
      }),
    );
    return { result, sent, mutations };
  });

/**
 * Run `destroy`, which bounds itself, recorded as {@link tracked} records,
 * then clean up the ledger at `path` and what it lists, on its own budget;
 * a failure of either fails the test, and the ledger stays until
 * everything it lists is gone.
 */
export const cleanUp = <R>(destroy: Effect.Effect<unknown, never, R>, path: string) =>
  Effect.gen(function* () {
    const destroyed = yield* Effect.exit(tracked(destroy));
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
        recording.remote = undefined;
      }),
    ),
  );
