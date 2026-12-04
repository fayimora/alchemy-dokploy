import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultStage } from "@alchemy.run/test/Core";
import * as Test from "@alchemy.run/test/Vitest";
import * as Dokploy from "@distilled.cloud/dokploy";
import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { DestroyError } from "alchemy/Apply";
import * as State from "alchemy/State";
import { Cause, Data, Effect, Exit, Redacted, Schedule, Schema } from "effect";
import * as AiApi from "../../src/api/ai.ts";
import * as ApplicationApi from "../../src/api/application.ts";
import * as CertificateApi from "../../src/api/certificate.ts";
import * as ComposeApi from "../../src/api/compose.ts";
import * as DatabaseApi from "../../src/api/database.ts";
import * as DeploymentApi from "../../src/api/deployment.ts";
import * as DestinationApi from "../../src/api/destination.ts";
import * as DnsApi from "../../src/api/dnsProvider.ts";
import * as DockerApi from "../../src/api/docker.ts";
import * as EnvironmentApi from "../../src/api/environment.ts";
import * as GitProviderApi from "../../src/api/gitProvider.ts";
import * as NetworkApi from "../../src/api/network.ts";
import * as NotificationApi from "../../src/api/notification.ts";
import { mutation, query, whenNotFound } from "../../src/api/operation.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as ProjectApi from "../../src/api/project.ts";
import * as RegistryApi from "../../src/api/registry.ts";
import * as SshKeyApi from "../../src/api/sshKey.ts";
import * as TagApi from "../../src/api/tag.ts";
import * as TelemetryApi from "../../src/api/telemetryProvider.ts";
import * as UserApi from "../../src/api/user.ts";
import * as VaultApi from "../../src/api/vaultProvider.ts";
import { served } from "../../src/internal/CertificateChain.ts";
import { servedHosts } from "../../src/internal/CertificateCoverage.ts";
import { decodeMarker } from "../../src/internal/ProjectMarker.ts";
import { readInventory } from "../../src/internal/References.ts";
import { everywhere, vaultUsers } from "../../src/internal/VaultReferences.ts";
import { apiClients, providers } from "../../src/Providers.ts";
import { assertTestTarget, readTargetRecord, TestTargetRefused } from "../guard.ts";
import { refuseOutstandingJournal } from "./maintenanceSettings.ts";
import { deleteOrganization, fixturesInUse } from "./organizations.ts";
import {
  isTestAi,
  isTestApiKey,
  isTestCertificate,
  isTestConnection,
  isTestDns,
  isTestKey,
  isTestName,
  isTestNotification,
  isTestOrganization,
  isTestRegistry,
  isTestTelemetry,
  isTestVault,
  suiteKeyIds,
} from "./testRows.ts";

export { TEST_PREFIX } from "./testRows.ts";

/**
 * Check the credentials the provider resolved, through its own
 * `Credentials` service, against the recorded test instance.
 */
export const guardResolvedCredentials = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  yield* Effect.tryPromise({
    try: () => assertTestTarget({ url: config.url, apiKey: Redacted.value(config.apiKey) }),
    catch: (cause) =>
      cause instanceof TestTargetRefused
        ? cause
        : new TestTargetRefused({ message: "The target check could not run." }),
  });
});

/**
 * Remove a test database and then its data volume, which Dokploy keeps.
 * Docker refuses to remove the volume until the service's last container
 * is gone, so that is retried for a minute.
 */
export const removeDatabase = (engine: DatabaseApi.Engine, databaseId: string, appName: string) =>
  DatabaseApi.remove(engine, databaseId).pipe(
    Effect.catchTag("Dokploy.DatabaseNotFound", () => Effect.void),
    Effect.andThen(
      Dokploy.dockerVolume
        .removeDockerVolume({ volumeName: `${appName}-data` })
        .pipe(Effect.retry({ schedule: Schedule.spaced("1 second"), times: 60 })),
    ),
  );

const removeTag = (tagId: string) =>
  TagApi.remove(tagId).pipe(Effect.catchTag("Dokploy.NotFoundOrNotPermitted", () => Effect.void));

/** Remove a registry row; Dokploy then logs the server out of its host. */
const removeRegistry = (registryId: string) =>
  Dokploy.registry.deleteRegistry({ registryId }).pipe(
    mutation(
      "registry.remove",
      Schema.Struct({ registryId: Schema.String }),
      whenNotFound(/^Registry not found$/, () => new RegistryApi.RegistryNotFound({ registryId })),
    ),
    Effect.catchTag("Dokploy.RegistryNotFound", () => Effect.void),
  );

/**
 * Remove the registries, SSH keys, certificates, notifications and Git
 * connections a test made, once the services in test projects are gone,
 * as `testRows.ts` selects them: only rows a field names as a test's,
 * and none that something still uses.
 */
const removeTestRows = Effect.gen(function* () {
  const inventory = yield* readInventory();
  const registries = (yield* RegistryApi.all()).filter((row) => isTestRegistry(row, inventory));
  yield* Effect.forEach(registries, (row) => removeRegistry(row.registryId));
  const sshKeys = (yield* SshKeyApi.all()).filter((key) => isTestKey(key, inventory));
  yield* Effect.forEach(sshKeys, (key) =>
    SshKeyApi.remove(key.sshKeyId).pipe(
      Effect.catchTag("Dokploy.SshKeyNotFound", () => Effect.void),
    ),
  );
  const hosts = yield* servedHosts();
  const certificates = (yield* served()).filter((row) => isTestCertificate(row, hosts));
  yield* Effect.forEach(certificates, (row) =>
    CertificateApi.remove(row.certificateId).pipe(
      Effect.catchTag("Dokploy.CertificateNotFound", () => Effect.void),
    ),
  );
  const notifications = yield* Effect.filter(yield* NotificationApi.all(), (row) =>
    NotificationApi.one(row.notificationId).pipe(
      Effect.map(isTestNotification),
      Effect.catchTag("Dokploy.NotificationNotFound", () => Effect.succeed(false)),
    ),
  );
  yield* Effect.forEach(notifications, (row) => NotificationApi.remove(row.notificationId));
  const connections = yield* Effect.filter(yield* GitProviderApi.all(), (row) => {
    const username =
      row.bitbucket === null
        ? Effect.succeed(null)
        : GitProviderApi.oneBitbucket(row.bitbucket.bitbucketId).pipe(
            Effect.map((live) => live.bitbucketUsername),
            Effect.catchTag("Dokploy.GitConnectionNotFound", () => Effect.succeed(null)),
          );
    return Effect.map(username, (name) => isTestConnection(row, inventory, name));
  });
  yield* Effect.forEach(connections, (row) => GitProviderApi.remove(row.gitProviderId));
  return {
    registries: registries.length,
    sshKeys: sshKeys.length,
    certificates: certificates.length,
    notifications: notifications.length,
    connections: connections.length,
  };
});

/**
 * Remove the AI, DNS, vault and telemetry providers, the keys of the
 * suite's user and the organizations it owns that a test made, as
 * `testRows.ts` selects them, once the test projects are gone. A vault
 * provider stays while env refers to it, or when the reference scan cannot
 * tell, and so do an organization and a key a fixture still uses. Accounts
 * are never removed: removing one removes every organization it owns.
 */
const removeOrganizationRows = Effect.gen(function* () {
  const stage = defaultStage();
  const ais = (yield* AiApi.getAll()).filter((row) => isTestAi(row, stage));
  yield* Effect.forEach(ais, (row) =>
    AiApi.remove(row.aiId).pipe(Effect.catchTag("Dokploy.AiProviderNotFound", () => Effect.void)),
  );
  const dns = (yield* DnsApi.all()).filter(isTestDns);
  yield* Effect.forEach(dns, (row) =>
    DnsApi.remove(row.dnsProviderId).pipe(
      Effect.catchTag("Dokploy.DnsProviderNotFound", () => Effect.void),
    ),
  );
  const vaults = yield* Effect.filter((yield* VaultApi.all()).filter(isTestVault), (row) =>
    vaultUsers(row.name, everywhere).pipe(
      Effect.map((users) => users.length === 0),
      Effect.catchTag("Dokploy.VaultInventoryIncomplete", () => Effect.succeed(false)),
    ),
  );
  yield* Effect.forEach(vaults, (row) =>
    VaultApi.remove(row.vaultProviderId).pipe(
      Effect.catchTag("Dokploy.VaultProviderNotFound", () => Effect.void),
    ),
  );
  const targets = yield* TelemetryApi.serverStatus();
  const telemetry = (yield* TelemetryApi.all()).filter((row) =>
    isTestTelemetry(row, targets, stage),
  );
  yield* Effect.forEach(telemetry, (row) =>
    TelemetryApi.remove(row.telemetryProviderId).pipe(
      Effect.catchTag("Dokploy.TelemetryProviderNotFound", () => Effect.void),
    ),
  );
  const keys = yield* UserApi.apiKeys();
  const suiteKeys = suiteKeyIds(keys, readTargetRecord().createdAt);
  const apiKeys = keys.filter((key) => isTestApiKey(key, suiteKeys) && !fixturesInUse.has(key.id));
  yield* Effect.forEach(apiKeys, (key) =>
    UserApi.deleteApiKey(key.id).pipe(Effect.catchTag("Dokploy.ApiKeyNotFound", () => Effect.void)),
  );
  const suite = yield* UserApi.scope();
  const organizations = (yield* OrganizationApi.all()).filter(
    (row) => isTestOrganization(row, suite) && !fixturesInUse.has(row.id),
  );
  yield* Effect.forEach(organizations, (row) => deleteOrganization(row.id));
  return {
    aiProviders: ais.length,
    dnsProviders: dns.length,
    vaultProviders: vaults.length,
    telemetryProviders: telemetry.length,
    apiKeys: apiKeys.length,
    organizations: organizations.length,
  };
});

/**
 * Remove every tag, project, network and backup destination whose name
 * starts with {@link TEST_PREFIX}, with the applications, databases and
 * Compose services in those projects, after checking the target, and the
 * ownership markers of those projects. A
 * marker whose project no longer exists marks nothing, so it goes too.
 * Then the registries, SSH keys, certificates, notifications and Git
 * connections a test made (see {@link removeTestRows}), and the
 * organization rows, keys and organizations (see
 * {@link removeOrganizationRows}).
 * {@link liveTest} runs it before and after each live file's tests. It
 * refuses to run, and so does every live file, while the journal of an
 * unverified restore of the instance settings is outstanding
 * (`maintenanceSettings.ts`).
 */
export const removeLeftovers = Effect.gen(function* () {
  yield* guardResolvedCredentials;
  yield* refuseOutstandingJournal();
  const projects = (yield* ProjectApi.all()).filter((project) => isTestName(project.name));
  // Removing a project drops its applications' rows but leaves their Swarm
  // services running, so the applications go first.
  const applications = yield* Effect.forEach(
    projects.flatMap((project) => project.environments),
    (environment) =>
      EnvironmentApi.applications(environment.environmentId).pipe(
        Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
      ),
  ).pipe(Effect.map((lists) => lists.flat()));
  yield* Effect.forEach(applications, ({ applicationId, appName }) =>
    removeApplication({ applicationId, appName }),
  );
  // So do the databases' services, and their data volumes outlive them.
  const databases = yield* Effect.forEach(
    projects.flatMap((project) =>
      project.environments.flatMap((environment) =>
        DatabaseApi.ENGINES.map((engine) => ({ engine, environment })),
      ),
    ),
    ({ engine, environment }) =>
      DatabaseApi.inEnvironment(environment.environmentId, engine).pipe(
        Effect.map((entries) => entries.map((entry) => ({ engine, ...entry }))),
        Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
      ),
  ).pipe(Effect.map((lists) => lists.flat()));
  yield* Effect.forEach(databases, (database) =>
    removeDatabase(database.engine, database.databaseId, database.appName),
  );
  // A project's removal drops its Compose rows without taking their
  // containers down, so each Compose goes first, its volumes kept.
  const composes = yield* Effect.forEach(
    projects.flatMap((project) => project.environments),
    (environment) =>
      EnvironmentApi.composes(environment.environmentId).pipe(
        Effect.catchTag("Dokploy.EnvironmentNotFound", () => Effect.succeed([])),
      ),
  ).pipe(Effect.map((lists) => lists.flat()));
  yield* Effect.forEach(composes, (compose) =>
    ComposeApi.remove(compose.composeId).pipe(
      Effect.catchTag("Dokploy.ComposeNotFound", () => Effect.void),
    ),
  );
  // A network goes once no container uses it, which a Compose's removal
  // leaves to Dokploy to bring about after it answers.
  const networks = (yield* NetworkApi.all()).filter((network) => isTestName(network.name));
  yield* Effect.forEach(networks, (network) =>
    NetworkApi.remove(network.networkId).pipe(
      Effect.catchTag("Dokploy.NetworkNotFound", () => Effect.void),
      Effect.retry({
        schedule: Schedule.spaced("1 second"),
        times: 60,
        while: (error) => error._tag === "Dokploy.NetworkInUse",
      }),
    ),
  );
  yield* Effect.forEach(projects, (project) =>
    ProjectApi.remove(project.projectId).pipe(
      Effect.catchTag("Dokploy.ProjectNotFound", () => Effect.void),
    ),
  );
  const rows = yield* removeTestRows;
  const organizationRows = yield* removeOrganizationRows;
  // Dokploy deletes the backups that write to a destination with it.
  const destinations = (yield* DestinationApi.all()).filter((destination) =>
    isTestName(destination.name),
  );
  yield* Effect.forEach(destinations, (destination) =>
    DestinationApi.remove(destination.destinationId).pipe(
      Effect.catchTag("Dokploy.DestinationNotFound", () => Effect.void),
    ),
  );
  const remaining = new Set((yield* ProjectApi.all()).map((project) => project.projectId));
  const tags = (yield* TagApi.all()).filter((tag) => {
    if (isTestName(tag.name)) return true;
    const marker = decodeMarker(tag.name);
    return marker !== undefined && !remaining.has(marker.projectId);
  });
  yield* Effect.forEach(tags, (tag) => removeTag(tag.tagId));
  const ledgers = yield* cleanLedgers;
  return {
    ledgers,
    tags: tags.length,
    projects: projects.length,
    applications: applications.length,
    databases: databases.length,
    composes: composes.length,
    networks: networks.length,
    destinations: destinations.length,
    ...rows,
    ...organizationRows,
  };
});

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error
    ? String(error._tag)
    : String(error);

const ImageLine = Schema.Struct({
  Repository: Schema.String,
  Tag: Schema.String,
  ID: Schema.String,
});

/**
 * Remove the image `<appName>:latest` a build of the application tagged,
 * and only that. Docker refuses while the service's last container is
 * still stopping, so that is retried for a minute.
 */
export const removeBuiltImage = (appName: string) =>
  Effect.gen(function* () {
    const images = yield* Dokploy.dockerImage
      .getDockerImages({})
      .pipe(query("dockerImage.getImages", Schema.Array(ImageLine)));
    const built = images.filter((line) => line.Repository === appName && line.Tag === "latest");
    yield* Effect.forEach(built, (line) =>
      Dokploy.dockerImage
        .removeDockerImage({ repository: line.Repository, tag: line.Tag, id: line.ID })
        .pipe(
          mutation("dockerImage.removeImage", Schema.Unknown),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
        ),
    );
    return built.length;
  });

/** Where live tests list what their fixtures build, outside the repository. */
const LEDGER_DIR = join(homedir(), ".local/state/alchemy-dokploy/fixtures");

/** An application a fixture deployed, by id and Swarm name. */
export interface LedgerApplication {
  readonly applicationId: string;
  readonly appName: string;
}

/**
 * What a live fixture builds on one target: its applications and the ids
 * of the images their builds made. It holds no secret.
 */
interface Ledger {
  readonly origin: string;
  readonly applications: ReadonlyArray<LedgerApplication>;
  readonly images: ReadonlyArray<string>;
}

/** A ledger file a live test keeps up to date while its fixture builds. */
export interface FixtureLedger {
  readonly path: string;
  /** Add applications and image ids; the file is rewritten at once. */
  readonly add: (entries: {
    readonly applications?: ReadonlyArray<LedgerApplication>;
    readonly images?: ReadonlyArray<string>;
  }) => void;
}

const writeLedger = (path: string, ledger: Ledger) => {
  writeFileSync(path, JSON.stringify(ledger, null, 2), { mode: 0o600 });
  chmodSync(path, 0o600);
};

/** The origin of the instance the resolved credentials reach. */
const currentOrigin = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  return new URL(config.url).origin;
});

/**
 * Open the ledger `name` for the target, empty, before the fixture
 * builds anything. Cleanup removes what it lists, then the file.
 */
export const openLedger = (name: string) =>
  Effect.map(currentOrigin, (origin): FixtureLedger => {
    mkdirSync(LEDGER_DIR, { recursive: true, mode: 0o700 });
    const path = join(LEDGER_DIR, `${name}.json`);
    let ledger: Ledger = { origin, applications: [], images: [] };
    writeLedger(path, ledger);
    return {
      path,
      add: (entries) => {
        const known = new Set(ledger.applications.map((entry) => entry.applicationId));
        ledger = {
          origin,
          applications: [
            ...ledger.applications,
            ...(entries.applications ?? []).filter((entry) => !known.has(entry.applicationId)),
          ],
          images: [...new Set([...ledger.images, ...(entries.images ?? [])])],
        };
        writeLedger(path, ledger);
      },
    };
  });

/** Wait, up to five minutes, until Dokploy's deploy queue holds no job of the application. */
const drainJobs = (applicationId: string) =>
  DeploymentApi.queue().pipe(
    Effect.flatMap((jobs) =>
      jobs.some((job) => job.data.applicationId === applicationId)
        ? Effect.fail("queued" as const)
        : Effect.void,
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      times: 150,
      while: (error) => error === "queued",
    }),
  );

/** Wait, up to three minutes, until the application's Swarm service is shown gone. */
const serviceGone = (application: LedgerApplication) =>
  DockerApi.resolveService({ ...application, neverDeployed: false }).pipe(
    Effect.flatMap((resolved) =>
      resolved._tag === "Absent" ? Effect.void : Effect.fail("present" as const),
    ),
    Effect.retry({
      schedule: Schedule.spaced("2 seconds"),
      times: 90,
      while: (error) => error === "present" || error._tag === "Dokploy.ServiceOwnershipUnclear",
    }),
  );

/**
 * Take an application down for good: let its queued and running jobs
 * finish, since a running build can still create the Swarm service after
 * the row is gone, then delete the row and wait until the service is gone.
 */
const removeApplication = (application: LedgerApplication) =>
  drainJobs(application.applicationId).pipe(
    Effect.andThen(
      ApplicationApi.remove(application.applicationId).pipe(
        Effect.catchTag("Dokploy.ApplicationNotFound", () => Effect.void),
      ),
    ),
    Effect.andThen(serviceGone(application)),
  );

/** Whether `listed`, an image id as Docker lists it, is the image `id`. */
const sameImage = (listed: string, id: string) => {
  const [a, b] = [listed, id].map((value) => value.replace(/^sha256:/, ""));
  return a!.length > 0 && b!.length > 0 && (a!.startsWith(b!) || b!.startsWith(a!));
};

/**
 * Remove what the ledger at `path` lists, on its own five-minute budget:
 * each application as {@link removeApplication} does, then each image it
 * lists and each `<appName>:latest`. The file goes only once every step
 * succeeded; otherwise it stays and the cleanup fails, naming it.
 */
export const cleanLedger = (path: string) =>
  Effect.gen(function* () {
    const ledger = JSON.parse(readFileSync(path, "utf8")) as Ledger;
    yield* Effect.forEach(ledger.applications, removeApplication);
    const names = new Set(ledger.applications.map((entry) => entry.appName));
    const images = yield* Dokploy.dockerImage
      .getDockerImages({})
      .pipe(query("dockerImage.getImages", Schema.Array(ImageLine)));
    const built = images.filter(
      (line) =>
        (names.has(line.Repository) && line.Tag === "latest") ||
        ledger.images.some((id) => sameImage(line.ID, id)),
    );
    yield* Effect.forEach(built, (line) =>
      Dokploy.dockerImage
        .removeDockerImage({ repository: line.Repository, tag: line.Tag, id: line.ID })
        .pipe(
          mutation("dockerImage.removeImage", Schema.Unknown),
          Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 30 }),
        ),
    );
    rmSync(path);
    return built.length;
  }).pipe(
    Effect.timeout("5 minutes"),
    Effect.mapError((error) => new LedgerCleanupFailed({ path, cause: tagOf(error) })),
  );

/** A fixture's cleanup did not finish; its ledger stays for the next sweep. */
export class LedgerCleanupFailed extends Data.TaggedError("LedgerCleanupFailed")<{
  readonly path: string;
  readonly cause: string;
}> {
  override get message() {
    return `The cleanup of the fixtures listed in ${this.path} failed (${this.cause}). The ledger is kept; the next live run cleans it up.`;
  }
}

/** Clean up every ledger left for the current target (see {@link cleanLedger}). */
const cleanLedgers = Effect.gen(function* () {
  const origin = yield* currentOrigin;
  const files = existsSync(LEDGER_DIR)
    ? readdirSync(LEDGER_DIR).filter((file) => file.endsWith(".json"))
    : [];
  const ours = files
    .map((file) => join(LEDGER_DIR, file))
    .filter((path) => (JSON.parse(readFileSync(path, "utf8")) as Ledger).origin === origin);
  yield* Effect.forEach(ours, cleanLedger);
  return ours.length;
});

/**
 * What an effect failed or died with, or `undefined` on success. A destroy
 * wraps each failed delete in `DestroyError`, so that unwraps to the
 * delete's own error.
 */
export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit): unknown => {
    if (Exit.isSuccess(exit)) return undefined;
    const error: unknown = Cause.squash(exit.cause);
    return error instanceof DestroyError && error.failures.length === 1
      ? Cause.squash(error.failures[0]!.cause)
      : error;
  });

/**
 * One string field of the client error an `Effect.tryPromise` failed with,
 * such as its `code`, or `undefined`. Only that field is read, so a failed
 * assertion prints nothing else of the error.
 */
export const clientErrorField = <A, E, R>(effect: Effect.Effect<A, E, R>, field: string) =>
  Effect.map(failure(effect), (error) => {
    const cause = error instanceof Cause.UnknownError ? error.cause : undefined;
    const value =
      typeof cause === "object" && cause !== null
        ? (cause as Record<string, unknown>)[field]
        : undefined;
    return typeof value === "string" ? value : undefined;
  });

/** The `_tag` of what an effect failed with (see {@link failure}), or `success`. */
export const failureTag = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(failure(effect), (error) => (error === undefined ? "success" : tagOf(error)));

/**
 * The test API for a live file, with the Dokploy providers unless
 * `providers` names another layer, such as `apiClients()` for a file that
 * calls only the API layer. Leftovers are removed, after the target check,
 * before the file's first test and after its last; `leftoversBefore` gives
 * what the first removal found. Each `test.provider` gets a scratch stack
 * with fresh in-memory state, which the harness destroys when the test ends.
 */
export const liveTest = (options: { readonly providers?: Test.MakeOptions["providers"] } = {}) => {
  const { test, beforeAll, afterAll } = Test.make({
    providers: options.providers ?? providers(),
  });
  const cleanup = removeLeftovers.pipe(Effect.provide(apiClients()));
  const leftoversBefore = beforeAll(cleanup);
  afterAll(cleanup);
  return { test, leftoversBefore };
};

/** The parts of a scratch stack that name its state rows. */
export interface StackName {
  readonly name: string;
  readonly stage: string;
}

export const stateKey = (stack: StackName, fqn: string) => ({
  stack: stack.name,
  stage: stack.stage,
  fqn,
});

/** Rewrite a state row as a crash between the create call and the state write leaves it. */
export const forgetAttributes = (stack: StackName, fqn: string) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get(stateKey(stack, fqn));
    if (row === undefined || !("attr" in row)) return yield* Effect.die("no state row");
    yield* state.set({
      ...stateKey(stack, fqn),
      value: { ...row, status: "creating", attr: undefined } as typeof row,
    });
  });

/**
 * Write every state row of the stack back as it reads from a store that
 * serializes them, such as local state: equal values, but no object shared
 * with the provider that wrote them.
 */
export const serializeState = (stack: StackName) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const fqns = yield* state.list({ stack: stack.name, stage: stack.stage });
    yield* Effect.forEach(fqns, (fqn) =>
      Effect.flatMap(state.get(stateKey(stack, fqn)), (row) =>
        row === undefined
          ? Effect.void
          : state.set({ ...stateKey(stack, fqn), value: JSON.parse(JSON.stringify(row)) }),
      ),
    );
  });

/** Rewrite the attributes in a state row, as a run that stopped part way leaves them. */
export const rewriteAttributes = (
  stack: StackName,
  fqn: string,
  change: (attr: Record<string, unknown>) => Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const state = yield* yield* State.State;
    const row = yield* state.get(stateKey(stack, fqn));
    if (row === undefined || !("attr" in row) || row.attr === undefined) {
      return yield* Effect.die("no state row");
    }
    yield* state.set({
      ...stateKey(stack, fqn),
      value: { ...row, attr: change(row.attr as Record<string, unknown>) } as typeof row,
    });
  });
