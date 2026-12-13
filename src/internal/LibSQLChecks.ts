import { Data, Duration, Effect, Redacted } from "effect";
import type { DatabaseNotFound } from "../api/database.ts";
import type * as DockerApi from "../api/docker.ts";
import {
  LIBSQL_COMMAND,
  LIBSQL_DATA_PATH,
  LIBSQL_IMAGE,
  libsqlArgs,
  type LibSQLDetail,
} from "../api/libsql.ts";
import {
  DatabaseDataOutsideVolume,
  DatabaseIdentityMismatch,
  DatabaseImageChangeRefused,
  DatabaseIncomplete,
  DatabaseInvalidProps,
  DatabaseNotOnServer,
  DatabaseUnsupported,
  isStopFirst,
  plain,
  sameSecret,
} from "./DatabaseChecks.ts";
import { DatabaseServiceUnsupported, unsupportedService } from "./DatabaseDeploy.ts";
import { isOwnImage } from "./Deploy.ts";
import { checkDuration, DEFAULT_SETTLE, DEFAULT_TIMEOUT } from "./DeployQueue.ts";
import { SWARM } from "./Swarm.ts";

// What `Dokploy.LibSQL` takes, the errors of its own, and the checks it
// runs on props, rows and services without sending any request. The
// lifecycle is in `LibSQL.ts`.

/** The props of `Dokploy.LibSQL`. */
export interface LibSQLProps {
  /** The environment the database belongs to. It cannot change. */
  environmentId: string;
  /** Display name. Defaults to the generated `appName` base. */
  name?: string;
  /** Left as it is in Dokploy when omitted. */
  description?: string;
  /**
   * The user clients log in as over HTTP, with `password`: a lowercase
   * letter or `_`, then up to 62 lowercase letters, digits or `_`. It
   * cannot change afterwards.
   */
  databaseUser: string;
  /**
   * The password clients log in with: 16 to 128 letters, digits, `_` or
   * `-`, starting with a letter or digit. A plain string is refused, since
   * the plan would print it. It sits in state as a prop, and cannot change
   * afterwards.
   */
  password: Redacted.Redacted<string>;
  /**
   * Whether `sqld` serves several namespaces. Default `false`. It is
   * fixed when the database is created.
   */
  enableNamespaces?: boolean;
  /** How long a deploy may take, from just before it is sent. Default 10 minutes, at most 1 hour. */
  timeout?: Duration.Input;
  /** How long the new task must keep running unchanged. Default 10 seconds, at most 5 minutes. */
  settle?: Duration.Input;
}

/**
 * Options other database resources take that this first release of
 * `Dokploy.LibSQL` refuses, with the reason the refusal gives.
 */
const UNSUPPORTED: Readonly<Record<string, string>> = {
  image: `is not supported: Dokploy runs ${LIBSQL_IMAGE} for every LibSQL database, whatever image the row names`,
  dockerImage: `is not supported: Dokploy runs ${LIBSQL_IMAGE} for every LibSQL database, whatever image the row names`,
  serverId: "is not supported yet: a LibSQL database runs on the Dokploy server only",
  externalPort: "is not supported yet: a LibSQL database publishes no port",
  externalGRPCPort: "is not supported yet: a LibSQL database publishes no port",
  externalAdminPort: "is not supported yet: a LibSQL database publishes no port",
  env: "is not supported yet: only the env Dokploy builds for a primary is verified",
  libsqlId: "is not supported yet: a LibSQL database cannot be adopted",
  sqldNode: "is not supported yet: a LibSQL database runs as a primary only",
  sqldPrimaryUrl: "is not supported yet: a LibSQL database runs as a primary only",
};

const KNOWN = new Set([
  "environmentId",
  "name",
  "description",
  "databaseUser",
  "password",
  "enableNamespaces",
  "timeout",
  "settle",
]);

/** The props, checked, in the form the lifecycle uses. */
export interface DesiredLibSQL {
  readonly databaseUser: string;
  readonly password: Redacted.Redacted<string>;
  readonly enableNamespaces: boolean;
  readonly timeout: Duration.Duration;
  readonly settle: Duration.Duration;
}

/** A column fixed at create that this release never changes. */
export type FixedField = "databaseUser" | "password" | "enableNamespaces";

/**
 * A column fixed at create would change, or Dokploy holds another
 * password than the one declared. This release changes neither. Nothing
 * was changed.
 */
export class LibSQLChangeUnsupported extends Data.TaggedError("Dokploy.LibSQLChangeUnsupported")<{
  readonly databaseId: string;
  readonly field: FixedField;
}> {
  override get message() {
    if (this.field === "password") {
      return `The password of libsql database ${this.databaseId} would change, or Dokploy holds another one than declared. This provider cannot verify a password change of LibSQL, so it changes none, and nothing was changed. Declare the password the database has.`;
    }
    return `The ${this.field} of libsql database ${this.databaseId} would change, but it is fixed when the database is created, so nothing was changed. Set it back, or declare a new database under another logical id and move the data by hand.`;
  }
}

/**
 * Dokploy answered the create of a LibSQL database, which carries no id,
 * but its environment lists no database this resource made. Nothing more
 * was sent.
 */
export class LibSQLCreateUnconfirmed extends Data.TaggedError("Dokploy.LibSQLCreateUnconfirmed")<{
  readonly environmentId: string;
  readonly databaseName: string;
}> {
  override get message() {
    return `Dokploy answered the create of libsql database ${this.databaseName}, but environment ${this.environmentId} lists no database of this resource. Nothing more was sent. Check the environment in the dashboard, then run again: the next run looks for it before it creates another.`;
  }
}

/**
 * The row of a LibSQL database that was deployed is gone. Its data volume
 * may hold data, and a database made in its place would start on a new,
 * empty volume, so none is made. Nothing was changed.
 */
export class LibSQLRowLost extends Data.TaggedError("Dokploy.LibSQLRowLost")<{
  readonly databaseId: string;
  readonly appName: string;
  readonly dataVolume: string;
}> {
  override get message() {
    return `Dokploy no longer has libsql database ${this.databaseId}, which was deployed, so its data volume ${this.dataVolume} may hold its data. A database made in its place would start on a new, empty volume, so none was made, and nothing was changed. Check the volume and any Swarm service ${this.appName} by hand. Then remove the declaration, or declare a database under another logical id and move the data into it.`;
  }
}

/**
 * A read of the LibSQL database said it is gone, and its environment
 * still lists it. Nothing was planned on either answer.
 */
export class LibSQLAbsenceUnconfirmed extends Data.TaggedError("Dokploy.LibSQLAbsenceUnconfirmed")<{
  readonly databaseId: string;
}> {
  override get message() {
    return `Dokploy reported libsql database ${this.databaseId} as missing, but its environment still lists it, so nothing was planned for it. Run again.`;
  }
}

const PASSWORD = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const invalid = (field: string, reason: string) =>
  Effect.fail(new DatabaseInvalidProps({ engine: "libsql", field, reason }));

/**
 * The checks a declaration gets while some of its props wait on another
 * resource: a password given as a plain string, which the plan would
 * print, and every option this release does not support.
 */
export const checkDeclared = (props: unknown) => {
  if (typeof props !== "object" || props === null) return Effect.void;
  const declared = props as Readonly<Record<string, unknown>>;
  if (typeof declared.password === "string") {
    return invalid(
      "password",
      "must be Redacted, such as Redacted.make(process.env.DB_PASSWORD!), so it never shows in plans or logs",
    );
  }
  for (const field of Object.keys(declared)) {
    if (declared[field] === undefined || KNOWN.has(field)) continue;
    return invalid(field, UNSUPPORTED[field] ?? "is not a LibSQL prop");
  }
  return Effect.void;
};

/** Check the props without any request. Fails with {@link DatabaseInvalidProps} naming the field. */
export const checkProps = Effect.fn(function* (props: LibSQLProps) {
  yield* checkDeclared(props);
  if (typeof props.environmentId !== "string" || props.environmentId.trim() === "") {
    return yield* invalid("environmentId", "must be an environment id: a string that is not empty");
  }
  if (props.name !== undefined && (typeof props.name !== "string" || props.name.trim() === "")) {
    return yield* invalid("name", "must not be empty");
  }
  if (typeof props.databaseUser !== "string" || !NAME.test(props.databaseUser)) {
    return yield* invalid(
      "databaseUser",
      "must be a lowercase letter or _, then up to 62 lowercase letters, digits or _",
    );
  }
  const password = props.password as unknown;
  if (!Redacted.isRedacted(password) || !PASSWORD.test(String(Redacted.value(password)))) {
    return yield* invalid(
      "password",
      "must be 16 to 128 letters, digits, _ or -, starting with a letter or digit",
    );
  }
  if (props.enableNamespaces !== undefined && typeof props.enableNamespaces !== "boolean") {
    return yield* invalid("enableNamespaces", "must be true or false");
  }
  const timeout = checkDuration("timeout", props.timeout, DEFAULT_TIMEOUT);
  if (timeout === undefined) return yield* invalid("timeout", "must be positive and at most 1h");
  const settle = checkDuration("settle", props.settle, DEFAULT_SETTLE);
  if (settle === undefined) return yield* invalid("settle", "must be positive and at most 5m");
  return {
    databaseUser: props.databaseUser,
    password: password as Redacted.Redacted<string>,
    enableNamespaces: props.enableNamespaces ?? false,
    timeout,
    settle,
  } satisfies DesiredLibSQL;
});

/**
 * The fixed column the declaration would change against what state
 * records, or `undefined`. The password is compared with the last props
 * applied: state never records it.
 */
export const fixedChange = (
  desired: DesiredLibSQL,
  recorded: { readonly databaseUser: string; readonly enableNamespaces: boolean },
  olds: Pick<LibSQLProps, "password"> | undefined,
): FixedField | undefined => {
  if (desired.databaseUser !== recorded.databaseUser) return "databaseUser";
  if (desired.enableNamespaces !== recorded.enableNamespaces) return "enableNamespaces";
  const previous = olds?.password;
  return previous !== undefined &&
    Redacted.isRedacted(previous) &&
    plain(previous) !== plain(desired.password)
    ? "password"
    : undefined;
};

/**
 * Fail unless the live row holds the declared user and password, which
 * Dokploy builds the service's basic auth from. Nothing about either is
 * shown.
 */
export const checkCredentials = (
  live: Pick<LibSQLDetail, "databaseId" | "databaseUser" | "databasePassword">,
  desired: Pick<DesiredLibSQL, "databaseUser" | "password">,
): Effect.Effect<void, DatabaseIdentityMismatch | LibSQLChangeUnsupported> => {
  if (live.databaseUser !== desired.databaseUser) {
    return Effect.fail(
      new DatabaseIdentityMismatch({
        engine: "libsql",
        databaseId: live.databaseId,
        field: "databaseUser",
      }),
    );
  }
  if (!sameSecret(live.databasePassword, desired.password)) {
    return Effect.fail(
      new LibSQLChangeUnsupported({ databaseId: live.databaseId, field: "password" }),
    );
  }
  return Effect.void;
};

type RowError =
  | DatabaseUnsupported
  | DatabaseIncomplete
  | DatabaseNotOnServer
  | DatabaseIdentityMismatch
  | LibSQLChangeUnsupported
  | DatabaseNotFound;

/**
 * Fail unless the live row is one this provider deploys for `desired`: on
 * the Dokploy server, a primary with no published port, no env and none of
 * the Swarm overrides Dokploy would apply, one replica, stop-first orders
 * where set, the declared user and password, and one volume mount
 * `<appName>-data` on {@link LIBSQL_DATA_PATH}. The image and
 * `enableNamespaces` are not checked: a run writes them back.
 */
export const checkRow = (
  live: LibSQLDetail,
  desired: DesiredLibSQL,
): Effect.Effect<void, RowError> => {
  const databaseId = live.databaseId;
  if (live.serverId !== null) {
    return Effect.fail(
      new DatabaseNotOnServer({
        engine: "libsql",
        databaseId,
        serverId: null,
        live: live.serverId,
      }),
    );
  }
  const field =
    live.modeSwarm !== null
      ? "modeSwarm"
      : live.replicas !== 1
        ? "replicas"
        : live.hasEndpointSpec
          ? "endpointSpecSwarm"
          : live.hasNetworkSwarm
            ? "networkSwarm"
            : (live.networkIds?.length ?? 0) > 0
              ? "networkIds"
              : live.detachDokployNetwork
                ? "detachDokployNetwork"
                : (live.command ?? "") !== ""
                  ? "command"
                  : live.updateConfigSwarm !== null && !isStopFirst(live.updateConfigSwarm)
                    ? "updateConfigSwarm"
                    : live.rollbackConfigSwarm !== null && !isStopFirst(live.rollbackConfigSwarm)
                      ? "rollbackConfigSwarm"
                      : live.sqldNode !== "primary"
                        ? "sqldNode"
                        : live.sqldPrimaryUrl !== null
                          ? "sqldPrimaryUrl"
                          : live.externalPort !== null
                            ? "externalPort"
                            : live.externalGRPCPort !== null
                              ? "externalGRPCPort"
                              : live.externalAdminPort !== null
                                ? "externalAdminPort"
                                : live.env !== null && Redacted.value(live.env) !== ""
                                  ? "env"
                                  : undefined;
  if (field !== undefined) {
    return Effect.fail(new DatabaseUnsupported({ engine: "libsql", databaseId, field }));
  }
  return Effect.andThen(checkCredentials(live, desired), checkMounts(live));
};

/** Fail unless the row mounts only the data volume on {@link LIBSQL_DATA_PATH}. */
const checkMounts = (
  live: LibSQLDetail,
): Effect.Effect<void, DatabaseIncomplete | DatabaseUnsupported> => {
  const databaseId = live.databaseId;
  if (live.mounts.length === 0) {
    return Effect.fail(new DatabaseIncomplete({ engine: "libsql", databaseId }));
  }
  const [mount] = live.mounts;
  if (
    live.mounts.length !== 1 ||
    mount!.type !== "volume" ||
    mount!.volumeName !== `${live.appName}-data` ||
    mount!.mountPath !== LIBSQL_DATA_PATH
  ) {
    return Effect.fail(new DatabaseUnsupported({ engine: "libsql", databaseId, field: "mounts" }));
  }
  return Effect.void;
};

/**
 * Fail unless the existing service is one this provider deploys over: one
 * replica updating stop-first, running {@link LIBSQL_IMAGE} with Dokploy's
 * entrypoint and arguments, with or without `--enable-namespaces` (a
 * dashboard update resets the row's namespaces, and a deploy from the
 * dashboard then runs without them; the next run deploys the declared
 * ones), in the image's working directory or the data
 * directory, with only the whole data volume mounted on
 * {@link LIBSQL_DATA_PATH}, no published port, and the placement the row
 * will apply. `sqld` keeps its data under the directory it starts in
 * (`--db-path iku.db`), so another one would keep it off the volume.
 */
export const checkService = (
  live: LibSQLDetail,
  service: DockerApi.Service,
): Effect.Effect<
  void,
  | DatabaseServiceUnsupported
  | DatabaseImageChangeRefused
  | DatabaseUnsupported
  | DatabaseDataOutsideVolume
> => {
  const databaseId = live.databaseId;
  const reason = unsupportedService(service);
  if (reason !== undefined) {
    return Effect.fail(new DatabaseServiceUnsupported({ engine: "libsql", databaseId, reason }));
  }
  if (!isOwnImage(service.image, LIBSQL_IMAGE)) {
    return Effect.fail(
      new DatabaseImageChangeRefused({ engine: "libsql", databaseId, reason: "unparsed" }),
    );
  }
  const [mount] = service.mounts;
  if (
    service.mounts.length !== 1 ||
    mount!.type !== "volume" ||
    mount!.source !== `${live.appName}-data` ||
    mount!.target !== LIBSQL_DATA_PATH
  ) {
    return Effect.fail(new DatabaseUnsupported({ engine: "libsql", databaseId, field: "mounts" }));
  }
  const moved =
    mount!.subpath !== undefined && mount!.subpath !== ""
      ? "subpath"
      : service.command !== LIBSQL_COMMAND
        ? "command"
        : ![false, true].some(
              (namespaces) =>
                JSON.stringify(Redacted.value(service.args)) ===
                JSON.stringify(libsqlArgs(namespaces)),
            )
          ? "args"
          : service.workingDir !== undefined &&
              service.workingDir !== "" &&
              service.workingDir !== LIBSQL_DATA_PATH
            ? "workingDir"
            : undefined;
  if (moved !== undefined) {
    return Effect.fail(
      new DatabaseDataOutsideVolume({ engine: "libsql", databaseId, field: moved }),
    );
  }
  if (service.ports.length > 0) {
    return Effect.fail(new DatabaseUnsupported({ engine: "libsql", databaseId, field: "ports" }));
  }
  if (!SWARM.placement.runs(live.placementSwarm, service.settings.placement, 1)) {
    return Effect.fail(
      new DatabaseUnsupported({ engine: "libsql", databaseId, field: "placementSwarm" }),
    );
  }
  return Effect.void;
};
