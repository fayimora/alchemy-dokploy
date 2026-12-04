import * as Core from "@alchemy.run/test/Core";
import * as Test from "@alchemy.run/test/Vitest";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { expect } from "@effect/vitest";
import { adopt } from "alchemy/AdoptPolicy";
import * as Drift from "alchemy/Drift";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import { Effect } from "effect";
import * as SettingsApi from "../../src/api/settings.ts";
import * as UserApi from "../../src/api/user.ts";
import {
  InstanceMaintenancePolicy,
  writerAddress,
  type InstanceMaintenancePolicyProps,
} from "../../src/InstanceMaintenancePolicy.ts";
import { apiClients, providers } from "../../src/Providers.ts";
import { inPlan } from "../providerHarness.ts";
import {
  guardResolvedCredentials,
  removeLeftovers,
  SWEEP_HOOK_TIMEOUT,
  TEST_PREFIX,
} from "./helpers.ts";
import {
  MARGIN_MINUTES,
  quietCron,
  readBaseline,
  readJournal,
  recoverJournal,
  serverTime,
  timingProblem,
  withRestore,
  type Baseline,
} from "./maintenanceSettings.ts";

// The instance's one settings row, which the whole suite shares: the SSH
// Application tests need a build limit of 1. The test reads the values
// first, keeps a recovery journal outside the checkout while it writes,
// and restores and verifies every value however it ends. It writes only
// with the suite's own organization's key, and never sends Docker cleanup
// the value it already has. Run it under the live lock, alone or in the
// full suite, never beside another run against the instance.

const { test, beforeAll, afterAll } = Test.make({ providers: providers(), stage: "instance" });

/** The origin and organization the suite's key reaches. */
const currentTarget = Effect.gen(function* () {
  const { url } = yield* yield* Credentials;
  const scope = yield* UserApi.scope();
  return { origin: new URL(url).origin, organizationId: scope.organizationId };
});

// A journal left by a run that died is restored first; the sweep refuses
// every live file until then.
const recovered = beforeAll(
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const found = yield* recoverJournal(yield* currentTarget);
    yield* removeLeftovers;
    return found;
  }).pipe(Effect.provide(apiClients())),
  { timeout: SWEEP_HOOK_TIMEOUT },
);
afterAll(removeLeftovers.pipe(Effect.provide(apiClients())), { timeout: SWEEP_HOOK_TIMEOUT });

/** The row and the log cleanup status must hold `expected`. */
const expectRow = (expected: Baseline) =>
  Effect.gen(function* () {
    expect(yield* SettingsApi.readMaintenance()).toEqual(expected);
    expect(yield* SettingsApi.logCleanupStatus()).toEqual({
      enabled: expected.logCleanupCron !== null,
      cronExpression: expected.logCleanupCron,
    });
  });

test.provider(
  "claims the instance settings, changes each one, repairs drift and destroys, then restores them",
  () =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      if (yield* recovered) console.log("Restored the instance settings an earlier run left.");
      const target = yield* currentTarget;
      const baseline = yield* readBaseline;
      const clock = yield* serverTime();
      const now = new Date(clock.time);
      const problem = timingProblem(now, clock.timezone, baseline);
      if (problem !== undefined) {
        return yield* Effect.die(
          `Nothing was written: ${problem}. Run this file more than ${MARGIN_MINUTES} minutes away from it.`,
        );
      }
      const address = writerAddress(baseline.id);
      const options = { providers: providers(), stage: address.stage };
      const writer = Core.scratchStack(options, address.stack);
      if (writer.name !== address.stack) {
        return yield* Effect.die("The test harness cannot name a stack after this settings row.");
      }
      const reader = Core.scratchStack(
        { providers: providers(), stage: "test" },
        `${TEST_PREFIX}maintenance-reader`,
      );
      const declare = (props: InstanceMaintenancePolicyProps) =>
        InstanceMaintenancePolicy(address.fqn, props);
      const claim = { settingsId: baseline.id, target: expect.anything(), claimed: true };
      const cron = quietCron(now, clock.timezone);

      const drift = (run: typeof Drift.detect) =>
        run({ name: writer.name, stage: writer.stage }).pipe(
          Effect.provide(writer.state),
          Effect.provide(providers()),
          Effect.provideService(Stack, { name: writer.name, resources: {} } as never),
          Effect.provideService(Stage, writer.stage),
          inPlan,
        );

      const lifecycle = Effect.gen(function* () {
        // A lookup from another stack reads the values and claims nothing.
        const found = yield* reader.deploy(Effect.succeed(InstanceMaintenancePolicy.lookup({})));
        expect(found).toEqual({
          settingsId: baseline.id,
          target: { ...target, instanceId: baseline.id },
          buildsConcurrency: baseline.buildsConcurrency,
          enableDockerCleanup: baseline.enableDockerCleanup,
          logCleanupCron: baseline.logCleanupCron,
        });

        // The claim writes nothing.
        expect(yield* writer.deploy(declare({}).pipe(adopt(true)))).toEqual({
          settingsId: baseline.id,
          target: { ...target, instanceId: baseline.id },
          claimed: true,
        });
        yield* expectRow(baseline);

        // The build limit: briefly 2 on this idle host, which the lock keeps
        // to this file, then 1 again.
        let expected = { ...baseline };
        if (baseline.buildsConcurrency === 1) {
          yield* writer.deploy(declare({ buildsConcurrency: 2, acknowledgeNoSshBuilds: true }));
          yield* expectRow({ ...expected, buildsConcurrency: 2 });
        }
        expected = { ...expected, buildsConcurrency: 1 };
        yield* writer.deploy(declare({ buildsConcurrency: 1 }));
        yield* expectRow(expected);

        // Docker cleanup goes to the other value once; the restore puts it back.
        expected = { ...expected, enableDockerCleanup: !baseline.enableDockerCleanup };
        const settings = {
          buildsConcurrency: 1,
          enableDockerCleanup: expected.enableDockerCleanup,
        };
        yield* writer.deploy(declare(settings));
        yield* expectRow(expected);

        // A schedule that never fires during the test, then none.
        expected = { ...expected, logCleanupCron: cron };
        expect(yield* writer.deploy(declare({ ...settings, logCleanupCron: cron }))).toEqual({
          ...claim,
          ...settings,
          logCleanupCron: cron,
        });
        yield* expectRow(expected);
        expected = { ...expected, logCleanupCron: null };
        yield* writer.deploy(declare({ ...settings, logCleanupCron: null }));
        yield* expectRow(expected);

        // The same declaration again, then one that drops two settings: the
        // row keeps what the last deploy left.
        yield* writer.deploy(declare({ ...settings, logCleanupCron: null }));
        yield* expectRow(expected);
        expect(yield* writer.deploy(declare({ logCleanupCron: null }))).toEqual({
          ...claim,
          logCleanupCron: null,
        });
        yield* expectRow(expected);

        // A schedule set outside the stack is drift, and repair clears it.
        yield* SettingsApi.updateLogCleanup(cron);
        const detected = (yield* drift(Drift.detect)).resources[address.fqn];
        expect(detected?.action).toBe("drifted");
        expect(detected?.attr).toMatchObject({ logCleanupCron: cron });
        expect((yield* drift(Drift.repair)).resources[address.fqn]?.action).toBe("repaired");
        yield* expectRow(expected);

        // Destroy forgets the claim and leaves the last values.
        yield* writer.destroy();
        yield* expectRow(expected);
      }).pipe(Effect.ensuring(writer.destroy().pipe(Effect.ignore)));

      yield* withRestore(
        {
          origin: target.origin,
          organizationId: target.organizationId,
          baseline,
          fields: ["buildsConcurrency", "enableDockerCleanup", "logCleanupCron"],
        },
        lifecycle,
      );
      yield* expectRow(baseline);
      expect(yield* readJournal()).toBeUndefined();
    }),
  { timeout: 300_000 },
);
