import * as DokployLibsql from "@distilled.cloud/dokploy/libsql";
import * as DokployMariadb from "@distilled.cloud/dokploy/mariadb";
import * as DokployMongo from "@distilled.cloud/dokploy/mongo";
import * as DokployMysql from "@distilled.cloud/dokploy/mysql";
import * as DokployPostgres from "@distilled.cloud/dokploy/postgres";
import type { DokployOpContext } from "@distilled.cloud/dokploy/Protocol";
import * as DokployRedis from "@distilled.cloud/dokploy/redis";
import { Data, Effect, Redacted, Schema } from "effect";
import { Present, SwarmColumn, SwarmMode } from "./application.ts";
import { EnvironmentNotFound, listed, NestedEnvironment } from "./environment.ts";
import type { ApiError } from "./errors.ts";
import {
  Ignored,
  mutation,
  onlyDokployDenials,
  query,
  whenNotFound,
  type ErrorRule,
  type SdkFailure,
} from "./operation.ts";

// Dokploy returns a database's password, MySQL's and MariaDB's root
// password and the database's `env` in plain text from `create`, `one`,
// `deploy`, `remove` and `saveExternalPort`, and `one` nests the project and
// environment `env` too. Only `one` names them, and decodes the database's
// own straight into `Redacted`; every other answer drops them while
// decoding, inside the call's span, so no span ends with them. No Dokploy message is ever kept: `changePassword` quotes the
// failing command's output, and a deploy's quotes Docker's.

/** The database engines this provider manages. */
export const ENGINES = ["postgres", "mysql", "mariadb", "mongo", "redis"] as const;
export type Engine = (typeof ENGINES)[number];

/**
 * Every database kind this provider reads or manages: the engines, and
 * LibSQL, whose create, update and row are in `libsql.ts`. Service
 * bindings, backups and published ports still take {@link Engine} only.
 */
export type DatabaseKind = Engine | "libsql";

/** The engines whose password Dokploy changes in the running database. */
export type PasswordEngine = Exclude<Engine, "redis">;

/** Each engine's id field, which every procedure of the engine takes. */
export const ID_FIELDS = {
  postgres: "postgresId",
  mysql: "mysqlId",
  mariadb: "mariadbId",
  mongo: "mongoId",
  redis: "redisId",
} as const satisfies Record<Engine, string>;

/** Each database kind's id field, the engines' in order and then LibSQL's. */
export const DATABASE_IDS = {
  ...ID_FIELDS,
  libsql: "libsqlId",
} as const satisfies Record<DatabaseKind, string>;

/** No database of this engine with this id exists in the caller's organization. */
export class DatabaseNotFound extends Data.TaggedError("Dokploy.DatabaseNotFound")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
}> {
  override get message() {
    return `Dokploy has no ${this.engine} database ${this.databaseId}.`;
  }
}

/**
 * Something else publishes the host port on the machine the database runs
 * on, the Dokploy server or its remote server, so Dokploy refused to
 * publish it for the database. It refuses before it writes or
 * deploys anything.
 */
export class DatabaseExternalPortInUse extends Data.TaggedError(
  "Dokploy.DatabaseExternalPortInUse",
)<{
  readonly engine: Engine;
  readonly databaseId: string;
  readonly port: number;
}> {
  override get message() {
    return `Host port ${this.port} is already in use on the machine ${this.engine} database ${this.databaseId} runs on, the Dokploy server or its remote server, so the database cannot publish it. Nothing was written or deployed. Free the port or choose another.`;
  }
}

/** The database has no running container, so Dokploy could not change its password. */
export class DatabaseNotRunning extends Data.TaggedError("Dokploy.DatabaseNotRunning")<{
  readonly engine: PasswordEngine;
  readonly databaseId: string;
}> {
  override get message() {
    return `The ${this.engine} database ${this.databaseId} has no running container, so its password was not changed. Deploy it, then run again.`;
  }
}

/**
 * Dokploy answered `changePassword` with a server error, most often because
 * the command it runs in the database failed. Its output is not kept: it
 * can quote the database's own error text.
 */
export class DatabasePasswordChangeFailed extends Data.TaggedError(
  "Dokploy.DatabasePasswordChangeFailed",
)<{
  readonly engine: PasswordEngine;
  readonly databaseId: string;
}> {
  override get message() {
    const message = `Dokploy could not change the password of ${this.engine} database ${this.databaseId}. The failure does not prove which password the database accepts now.`;
    // Mongo's change logs in with the password Dokploy holds, so it fails
    // whenever an earlier change left the database on the new one.
    return this.engine === "mongo"
      ? `${message} Mongo's change logs in with the password Dokploy holds, so it also fails when an earlier change whose answer was lost left the database on the new password, and running again fails the same way. If the database accepts the declared password, store it in Dokploy with mongo.update and databasePassword, then run again.`
      : message;
  }
}

/** Which step of a database deploy Dokploy reported as failed. */
export type DeployStep = "pull" | "convergence";

const STEP_TAILS: Record<DeployStep, string> = {
  pull: "Docker could not pull the image, so Dokploy did not update the Swarm service. The database row may now name an image that never ran.",
  convergence:
    "Dokploy updated the Swarm service, then stopped waiting for its task to run. The update may still finish.",
};

/**
 * Dokploy answered a deploy with a failure whose step this provider
 * recognizes. Dokploy's own text, which quotes Docker's, is not kept.
 */
export class DatabaseDeployStepFailed extends Data.TaggedError("Dokploy.DatabaseDeployStepFailed")<{
  readonly engine: DatabaseKind;
  readonly databaseId: string;
  readonly step: DeployStep;
}> {
  override get message() {
    return `The deploy of ${this.engine} database ${this.databaseId} failed. ${STEP_TAILS[this.step]}`;
  }
}

/** A database row as `create` answers it, without its password. Fixtures: `<engine>.create.<engine>.json`. */
export interface DatabaseRow {
  readonly databaseId: string;
  readonly name: string;
  readonly appName: string;
  readonly description: string | null;
  readonly environmentId: string;
}

/** A mount row of a database. A file mount's content and a bind mount's host path are dropped. */
export const Mount = Schema.Struct({
  mountId: Schema.String,
  type: Schema.String,
  volumeName: Schema.NullOr(Schema.String),
  mountPath: Schema.String,
});

/** A database as `one` answers it, with only the fields the provider reads. */
export interface DatabaseDetail extends DatabaseRow {
  readonly environment: {
    readonly projectId: string;
    readonly project: { readonly organizationId: string };
  };
  readonly dockerImage: string;
  /** Postgres, MySQL and MariaDB. */
  readonly databaseName?: string;
  /** Every engine but Redis. */
  readonly databaseUser?: string;
  readonly databasePassword: Redacted.Redacted<string>;
  /** MySQL and MariaDB. */
  readonly databaseRootPassword?: Redacted.Redacted<string> | null;
  /** Mongo. */
  readonly replicaSets?: boolean | null;
  readonly env: Redacted.Redacted<string> | null;
  readonly externalPort: number | null;
  readonly command: string | null;
  /** The arguments. Mongo's replica set script holds the password here. */
  readonly args: Redacted.Redacted<ReadonlyArray<string>> | null;
  readonly replicas: number;
  readonly labelsSwarm: Readonly<Record<string, string>> | null;
  /** The kind of `modeSwarm`, or `null` when the row derives the mode from `replicas`. */
  readonly modeSwarm: typeof SwarmMode.Type;
  /** Whether `endpointSpecSwarm` is set; Dokploy then ignores `externalPort`. */
  readonly hasEndpointSpec: boolean;
  /** Whether `networkSwarm` is set; Dokploy then ignores `networkIds`. */
  readonly hasNetworkSwarm: boolean;
  readonly networkIds: ReadonlyArray<string> | null;
  readonly detachDokployNetwork: boolean;
  readonly serverId: string | null;
  /**
   * `running` from the start of a deploy until it ends: `idle`, `done` or
   * `error` otherwise (`deployPostgres` in `services/postgres.ts`, and each
   * engine's own, v0.31.4).
   */
  readonly applicationStatus: string;
  readonly updateConfigSwarm: typeof SwarmColumn.Type;
  readonly rollbackConfigSwarm: typeof SwarmColumn.Type;
  readonly placementSwarm: typeof SwarmColumn.Type;
  /** Nanoseconds, or `null` for Docker's default. */
  readonly stopGracePeriodSwarm: number | null;
  /** Bytes for the generated /dev/shm tmpfs. */
  readonly shmSize: string | null;
  readonly mounts: ReadonlyArray<typeof Mount.Type>;
}

/** The columns that identify a row of any database kind. */
export const rowFields = {
  databaseId: Schema.String,
  name: Schema.String,
  appName: Schema.String,
  description: Schema.NullOr(Schema.String),
  environmentId: Schema.String,
};

/** The columns of any database kind that say where and how its service runs. */
export const swarmFields = {
  replicas: Schema.Number,
  labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  modeSwarm: SwarmMode,
  hasEndpointSpec: Present,
  hasNetworkSwarm: Present,
  networkIds: Schema.NullOr(Schema.Array(Schema.String)),
  detachDokployNetwork: Schema.Boolean,
  serverId: Schema.NullOr(Schema.String),
  applicationStatus: Schema.String,
  updateConfigSwarm: SwarmColumn,
  rollbackConfigSwarm: SwarmColumn,
  placementSwarm: SwarmColumn,
  stopGracePeriodSwarm: Schema.NullOr(Schema.Number),
};

const Row = (engine: Engine) =>
  Schema.Struct(rowFields).pipe(Schema.encodeKeys({ databaseId: ID_FIELDS[engine] }));

const Secret = Schema.RedactedFromValue(Schema.String);

/**
 * `one` of one engine. `extra` names the engine's own columns. Fixtures:
 * `postgres.one.before-deploy.json`, `postgres.one.after-labels.json`, and
 * `<engine>.create.<engine>.json` for the other engines' columns.
 */
const Detail = <const F extends Schema.Struct.Fields>(engine: Engine, extra: F) =>
  Schema.Struct({
    ...rowFields,
    environment: NestedEnvironment,
    dockerImage: Schema.String,
    databasePassword: Secret,
    env: Schema.NullOr(Secret),
    externalPort: Schema.NullOr(Schema.Number),
    command: Schema.NullOr(Schema.String),
    args: Schema.NullOr(Schema.RedactedFromValue(Schema.Array(Schema.String))),
    ...swarmFields,
    shmSize: Schema.NullOr(Schema.String),
    mounts: Schema.Array(Mount),
    ...extra,
  }).pipe(
    Schema.encodeKeys({
      databaseId: ID_FIELDS[engine],
      hasEndpointSpec: "endpointSpecSwarm",
      hasNetworkSwarm: "networkSwarm",
    }),
  );

const NAMED = { databaseName: Schema.String, databaseUser: Schema.String };
const ROOT = { ...NAMED, databaseRootPassword: Schema.NullOr(Secret) };

// `remove` answers the row as it was; only its id and app name are kept
// (`postgres.remove.remove.json`).
const Removed = (engine: DatabaseKind) =>
  Schema.Struct({ databaseId: Schema.String, appName: Schema.String }).pipe(
    Schema.encodeKeys({ databaseId: DATABASE_IDS[engine] }),
  );

/** The fields every engine's `create` takes. The password is sent and never read back. */
export interface CreateInput {
  readonly name: string;
  readonly appName: string;
  readonly environmentId: string;
  readonly dockerImage: string;
  readonly description?: string | null;
  readonly password: Redacted.Redacted<string>;
  /** The remote server to run on; left out, the Dokploy host. */
  readonly serverId?: string;
}

/** What each engine's `create` takes besides {@link CreateInput}. */
export interface Credentials {
  readonly postgres: { readonly databaseName: string; readonly databaseUser: string };
  readonly mysql: {
    readonly databaseName: string;
    readonly databaseUser: string;
    readonly rootPassword: Redacted.Redacted<string>;
  };
  readonly mariadb: Credentials["mysql"];
  readonly mongo: { readonly databaseUser: string };
  readonly redis: Record<never, never>;
}

/**
 * The columns `update` writes; an omitted one keeps its value. Sending
 * `labelsSwarm` replaces the whole map. `env` and the password are
 * unwrapped only for the request.
 */
export interface UpdateFields {
  readonly name?: string;
  readonly description?: string | null;
  readonly dockerImage?: string;
  readonly labelsSwarm?: Readonly<Record<string, string>> | null;
  readonly env?: Redacted.Redacted<string> | null;
  readonly password?: Redacted.Redacted<string>;
  /** `null` makes Dokploy write its own rollback config, whose order is start-first. */
  readonly rollbackConfigSwarm?: { readonly Parallelism: number; readonly Order: string } | null;
}

const toUpdate = ({ env, password, labelsSwarm, ...fields }: UpdateFields) => ({
  ...fields,
  ...(labelsSwarm === undefined ? {} : { labelsSwarm: labelsSwarm && { ...labelsSwarm } }),
  ...(env === undefined ? {} : { env: env === null ? null : Redacted.value(env) }),
  ...(password === undefined ? {} : { databasePassword: password }),
});

type SdkCall = Effect.Effect<unknown, SdkFailure, DokployOpContext>;

/** One engine's SDK procedures, each given its id field. */
interface Procedures<E extends Engine> {
  readonly one: (id: string) => SdkCall;
  readonly create: (input: CreateInput & Credentials[E]) => SdkCall;
  readonly update: (id: string, fields: UpdateFields) => SdkCall;
  readonly deploy: (id: string) => SdkCall;
  readonly remove: (id: string) => SdkCall;
  readonly saveExternalPort: (id: string, port: number | null) => SdkCall;
}

const common = (input: CreateInput) => ({
  name: input.name,
  appName: input.appName,
  environmentId: input.environmentId,
  dockerImage: input.dockerImage,
  databasePassword: input.password,
  ...(input.description === undefined ? {} : { description: input.description }),
  ...(input.serverId === undefined ? {} : { serverId: input.serverId }),
});

const PROCEDURES: { readonly [E in Engine]: Procedures<E> } = {
  postgres: {
    one: (postgresId) => DokployPostgres.getPostgres({ postgresId }),
    create: (input) =>
      DokployPostgres.createPostgres({
        ...common(input),
        databaseName: input.databaseName,
        databaseUser: input.databaseUser,
      }),
    update: (postgresId, fields) =>
      DokployPostgres.updatePostgres({ postgresId, ...toUpdate(fields) }),
    deploy: (postgresId) => DokployPostgres.deployPostgres({ postgresId }),
    remove: (postgresId) => DokployPostgres.deletePostgres({ postgresId }),
    saveExternalPort: (postgresId, externalPort) =>
      DokployPostgres.savePostgresExternalPort({ postgresId, externalPort }),
  },
  mysql: {
    one: (mysqlId) => DokployMysql.getMysql({ mysqlId }),
    create: (input) =>
      DokployMysql.createMysql({
        ...common(input),
        databaseName: input.databaseName,
        databaseUser: input.databaseUser,
        databaseRootPassword: input.rootPassword,
      }),
    update: (mysqlId, fields) => DokployMysql.updateMysql({ mysqlId, ...toUpdate(fields) }),
    deploy: (mysqlId) => DokployMysql.deployMysql({ mysqlId }),
    remove: (mysqlId) => DokployMysql.deleteMysql({ mysqlId }),
    saveExternalPort: (mysqlId, externalPort) =>
      DokployMysql.saveMysqlExternalPort({ mysqlId, externalPort }),
  },
  mariadb: {
    one: (mariadbId) => DokployMariadb.getMariadb({ mariadbId }),
    create: (input) =>
      DokployMariadb.createMariadb({
        ...common(input),
        databaseName: input.databaseName,
        databaseUser: input.databaseUser,
        databaseRootPassword: input.rootPassword,
      }),
    update: (mariadbId, fields) => DokployMariadb.updateMariadb({ mariadbId, ...toUpdate(fields) }),
    deploy: (mariadbId) => DokployMariadb.deployMariadb({ mariadbId }),
    remove: (mariadbId) => DokployMariadb.deleteMariadb({ mariadbId }),
    saveExternalPort: (mariadbId, externalPort) =>
      DokployMariadb.saveMariadbExternalPort({ mariadbId, externalPort }),
  },
  mongo: {
    one: (mongoId) => DokployMongo.getMongo({ mongoId }),
    create: (input) =>
      DokployMongo.createMongo({ ...common(input), databaseUser: input.databaseUser }),
    update: (mongoId, fields) => DokployMongo.updateMongo({ mongoId, ...toUpdate(fields) }),
    deploy: (mongoId) => DokployMongo.deployMongo({ mongoId }),
    remove: (mongoId) => DokployMongo.deleteMongo({ mongoId }),
    saveExternalPort: (mongoId, externalPort) =>
      DokployMongo.saveMongoExternalPort({ mongoId, externalPort }),
  },
  redis: {
    one: (redisId) => DokployRedis.getRedis({ redisId }),
    create: (input) => DokployRedis.createRedis(common(input)),
    update: (redisId, fields) => DokployRedis.updateRedis({ redisId, ...toUpdate(fields) }),
    deploy: (redisId) => DokployRedis.deployRedis({ redisId }),
    remove: (redisId) => DokployRedis.deleteRedis({ redisId }),
    saveExternalPort: (redisId, externalPort) =>
      DokployRedis.saveRedisExternalPort({ redisId, externalPort }),
  },
};

/** The procedures every database kind takes only its id for. */
const BY_ID: Readonly<Record<DatabaseKind, Pick<Procedures<Engine>, "one" | "deploy" | "remove">>> =
  {
    ...PROCEDURES,
    libsql: {
      one: (libsqlId) => DokployLibsql.getLibsql({ libsqlId }),
      deploy: (libsqlId) => DokployLibsql.deployLibsql({ libsqlId }),
      remove: (libsqlId) => DokployLibsql.deleteLibsql({ libsqlId }),
    },
  };

// `changePassword` of MySQL and MariaDB takes which account to change; the
// provider only ever changes the database user's.
const PASSWORD_CHANGES: Record<
  PasswordEngine,
  (id: string, password: Redacted.Redacted<string>) => SdkCall
> = {
  postgres: (postgresId, password) =>
    DokployPostgres.changePostgresPassword({ postgresId, password }),
  mysql: (mysqlId, password) =>
    DokployMysql.changeMysqlPassword({ mysqlId, password, type: "user" }),
  mariadb: (mariadbId, password) =>
    DokployMariadb.changeMariadbPassword({ mariadbId, password, type: "user" }),
  mongo: (mongoId, password) => DokployMongo.changeMongoPassword({ mongoId, password }),
};

const DETAILS = {
  postgres: Detail("postgres", NAMED),
  mysql: Detail("mysql", ROOT),
  mariadb: Detail("mariadb", ROOT),
  mongo: Detail("mongo", {
    databaseUser: Schema.String,
    replicaSets: Schema.NullOr(Schema.Boolean),
  }),
  redis: Detail("redis", {}),
} as const;

// A missing id is a 404 "Service not found" from the permission check
// (`postgres.one.not-found.json`, `postgres.remove.not-found.json`,
// `mysql.one.mysql-after-remove.json`), or one naming the engine from its
// finder, such as "Postgres not found" or "MySql not found".
export const missingDatabase = (engine: DatabaseKind, databaseId: string) =>
  whenNotFound(
    new RegExp(`^(Service|${engine}) not found$`, "i"),
    () => new DatabaseNotFound({ engine, databaseId }),
  );

/**
 * Read a database of any kind with `<kind>.one`, decoded by `schema`. The
 * row holds its password and env in plain text: name neither, or decode
 * them into `Redacted`.
 */
export const readDatabase = <A>(
  kind: DatabaseKind,
  databaseId: string,
  schema: Schema.Decoder<A>,
) =>
  BY_ID[kind].one(databaseId).pipe(query(`${kind}.one`, schema, missingDatabase(kind, databaseId)));

/**
 * Read a database. Its password, root password, env and arguments decode
 * into `Redacted`; the nested project and environment env are dropped.
 */
export const one = (
  engine: Engine,
  databaseId: string,
): Effect.Effect<DatabaseDetail, DatabaseNotFound | ApiError, DokployOpContext> =>
  readDatabase<DatabaseDetail>(engine, databaseId, DETAILS[engine]);

/**
 * Create a database and its data mount row, `<appName>-data`. Dokploy
 * appends `-` and six characters to `appName` (`postgres.create.named.json`)
 * and creates no service until the first deploy. With `serverId` the
 * database runs on that remote server, which Dokploy checks the API key may
 * use (`routers/postgres.ts:87-95`, v0.31.4); without it, on Dokploy's own
 * server. Sent once.
 */
export const create = <E extends Engine>(
  engine: E,
  input: CreateInput & Credentials[E],
): Effect.Effect<DatabaseRow, EnvironmentNotFound | ApiError, DokployOpContext> =>
  (PROCEDURES[engine] as Procedures<E>).create(input).pipe(
    mutation(
      `${engine}.create`,
      Row(engine),
      whenNotFound(
        /^Environment not found$/,
        () => new EnvironmentNotFound({ environmentId: input.environmentId }),
      ),
    ),
  );

/** Update the given columns. Answers `true` (`postgres.update.labels.json`). */
export const update = (engine: Engine, databaseId: string, fields: UpdateFields) =>
  PROCEDURES[engine]
    .update(databaseId, fields)
    .pipe(mutation(`${engine}.update`, Schema.Literal(true), missingDatabase(engine, databaseId)));

// The router wraps the failure of any deploy step as "Error on deploy
// <engine>" and the step's error (`services/postgres.ts`, `deployPostgres`).
// On the Dokploy host the image pull runs the Docker CLI, whose failures
// start "Error response from daemon" (`postgres.deploy.bad-image.json`).
// On a remote server it runs `docker pull` over SSH, the only command the
// deploy runs there, and a non-zero exit fails as "ExecError: Remote
// command failed with exit code <n>" (`services/postgres.ts:160-169,185`,
// `mysql.ts:147-157`, `mariadb.ts:149-159`, `mongo.ts:164-174`,
// `redis.ts:114-124`, `utils/process/execAsync.ts:204-221`, v0.31.4). The
// service update and create go through the Docker API, whose failures
// start with neither. The convergence wait runs last, after the service
// was updated (`utils/docker/utils.ts`, `waitForSwarmServiceConvergence`).
export const deployStep =
  (engine: DatabaseKind, databaseId: string): ErrorRule<DatabaseDeployStepFailed> =>
  (failure) => {
    if (failure._tag !== "InternalServerError") return undefined;
    const prefix = `Error on deploy ${engine}`;
    if (!failure.message.startsWith(prefix)) return undefined;
    const thrown = failure.message.slice(prefix.length);
    if (/^ExecError: Remote command failed with exit code \d+$/.test(thrown)) {
      return new DatabaseDeployStepFailed({ engine, databaseId, step: "pull" });
    }
    if (!thrown.startsWith("Error: ")) return undefined;
    const cause = thrown.slice("Error: ".length);
    if (cause.startsWith("Error response from daemon: ")) {
      return new DatabaseDeployStepFailed({ engine, databaseId, step: "pull" });
    }
    return /^Service \S+ did not converge within \d+ms:/.test(cause)
      ? new DatabaseDeployStepFailed({ engine, databaseId, step: "convergence" })
      : undefined;
  };

/**
 * Deploy the database: pull its image, then update or create its Swarm
 * service, then wait up to 45 s for a running task. The request lasts the
 * whole deploy and leaves no deployment row (`postgres.deploy.cold.json`).
 * Its answer, the row read before the deploy with its passwords, is
 * dropped while decoding. A 401 or 403 counts as Dokploy's denial only
 * as its JSON error of this procedure ({@link onlyDokployDenials}). Sent
 * once.
 */
export const deploy = (engine: DatabaseKind, databaseId: string) =>
  BY_ID[engine]
    .deploy(databaseId)
    .pipe(
      onlyDokployDenials(`${engine}.deploy`),
      mutation(
        `${engine}.deploy`,
        Ignored,
        missingDatabase(engine, databaseId),
        deployStep(engine, databaseId),
      ),
      Effect.asVoid,
    );

/**
 * Write the external port, `null` to close it, then deploy as {@link deploy}
 * does, in the same request (`postgres.saveExternalPort.open.json`). A port
 * another container publishes is refused with 409 before any write
 * (`postgres.saveExternalPort.conflict.json`). Its answer, the row with its
 * passwords, is dropped while decoding. A 401 or 403 counts as Dokploy's
 * denial only as its JSON error of this procedure. Sent once.
 */
export const saveExternalPort = (engine: Engine, databaseId: string, port: number | null) =>
  PROCEDURES[engine].saveExternalPort(databaseId, port).pipe(
    onlyDokployDenials(`${engine}.saveExternalPort`),
    mutation(
      `${engine}.saveExternalPort`,
      Ignored,
      missingDatabase(engine, databaseId),
      deployStep(engine, databaseId),
      (failure) =>
        port !== null &&
        failure._tag === "Conflict" &&
        /^Port \d+ is already in use by /.test(failure.message)
          ? new DatabaseExternalPortInUse({ engine, databaseId, port })
          : undefined,
    ),
    Effect.asVoid,
  );

/**
 * Change the database user's password inside the running database, then
 * the row's. The service env keeps the old password until the next deploy
 * (`postgres.changePassword.running.json`). Redis is left out: its password
 * is on the service's command line, so only a deploy changes it for good.
 * A 401 or 403 counts as Dokploy's denial only as its JSON error of this
 * procedure. Sent once.
 */
export const changePassword = (
  engine: PasswordEngine,
  databaseId: string,
  password: Redacted.Redacted<string>,
) =>
  PASSWORD_CHANGES[engine](databaseId, password).pipe(
    onlyDokployDenials(`${engine}.changePassword`),
    mutation(
      `${engine}.changePassword`,
      Schema.Literal(true),
      missingDatabase(engine, databaseId),
      (failure) =>
        failure._tag === "BadRequest" &&
        failure.message.startsWith("No running container found for ")
          ? new DatabaseNotRunning({ engine, databaseId })
          : undefined,
      // The command runs inside the transaction that writes the row, so a
      // 500 leaves the row unchanged; the database may have taken the
      // password anyway (`postgres.changePassword.unknown-user.json`).
      (failure) =>
        failure._tag === "InternalServerError"
          ? new DatabasePasswordChangeFailed({ engine, databaseId })
          : undefined,
    ),
  );

/**
 * Remove the database's service and row; its data volume stays. Dokploy
 * swallows the error of every step and answers the old row
 * (`postgres.remove.remove.json`), so the answer proves nothing about the
 * service. Sent once.
 */
export const remove = (engine: DatabaseKind, databaseId: string) =>
  BY_ID[engine]
    .remove(databaseId)
    .pipe(mutation(`${engine}.remove`, Removed(engine), missingDatabase(engine, databaseId)));

/** A database as its environment lists it. */
export interface DatabaseEntry {
  readonly databaseId: string;
  readonly appName: string;
  readonly name: string;
}

/**
 * The databases of one kind in an environment, with their `appName`
 * (see {@link listed}).
 */
export const inEnvironment = (
  environmentId: string,
  engine: DatabaseKind,
): Effect.Effect<ReadonlyArray<DatabaseEntry>, EnvironmentNotFound | ApiError, DokployOpContext> =>
  listed(
    environmentId,
    engine,
    Schema.Struct({ databaseId: Schema.String, appName: Schema.String, name: Schema.String }).pipe(
      Schema.encodeKeys({ databaseId: DATABASE_IDS[engine] }),
    ),
  );

/**
 * The engines Dokploy makes database backups of, among those this provider
 * reads: every engine it manages but Redis, which has none, and LibSQL.
 */
export type EngineWithBackups = Exclude<Engine, "redis"> | "libsql";

/**
 * A backup as a database or a Compose lists it, without the destination it
 * nests. Fixture: `backups/backup/postgres.one.with-backup.json`.
 */
export const BackupEntry = Schema.Struct({
  backupId: Schema.String,
  customName: Schema.NullOr(Schema.String),
  prefix: Schema.String,
  enabled: Schema.NullOr(Schema.Boolean),
  keepLatestCount: Schema.NullOr(Schema.Number),
  destinationId: Schema.String,
  /** The Compose service a Compose database backup dumps; `null` for a database's own. */
  serviceName: Schema.NullOr(Schema.String),
});
export type BackupEntry = typeof BackupEntry.Type;

/**
 * A database with its backups, as `<engine>.one` answers it: only its
 * place, its marker, its organization and its database name are kept; the
 * password and env are dropped.
 */
export interface DatabaseBackups {
  readonly databaseId: string;
  readonly appName: string;
  readonly serverId: string | null;
  readonly labelsSwarm: Readonly<Record<string, string>> | null;
  /** Postgres, MySQL and MariaDB. */
  readonly databaseName?: string;
  readonly environment: { readonly project: { readonly organizationId: string } };
  readonly backups: ReadonlyArray<BackupEntry>;
}

const BackupsOf = (idField: string) =>
  Schema.Struct({
    databaseId: Schema.String,
    appName: Schema.String,
    serverId: Schema.NullOr(Schema.String),
    labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    databaseName: Schema.optional(Schema.String),
    environment: Schema.Struct({ project: Schema.Struct({ organizationId: Schema.String }) }),
    backups: Schema.Array(BackupEntry),
  }).pipe(Schema.encodeKeys({ databaseId: idField }));

/**
 * The server a database runs on, `null` for the Dokploy server, and the
 * Swarm labels that hold its ownership marker. The password and env are
 * dropped.
 */
export const markedPlaceOf = (kind: DatabaseKind, databaseId: string) =>
  readDatabase(
    kind,
    databaseId,
    Schema.Struct({
      serverId: Schema.NullOr(Schema.String),
      labelsSwarm: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    }),
  );

/** A database's backups, by reading the database (see {@link DatabaseBackups}). */
export const backupsOf = (
  engine: EngineWithBackups,
  databaseId: string,
): Effect.Effect<DatabaseBackups, DatabaseNotFound | ApiError, DokployOpContext> =>
  readDatabase(engine, databaseId, BackupsOf(DATABASE_IDS[engine]));
