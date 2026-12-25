import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Redacted } from "effect";
import { databaseProvider, type AttributesOf } from "./internal/Database.ts";
import {
  checkDeclared,
  type DatabaseEngine,
  type DatabaseProps,
} from "./internal/DatabaseChecks.ts";
import { guardDeclaration } from "./internal/DeclarationGuard.ts";
import type { Providers } from "./Providers.ts";

export interface RedisProps extends DatabaseProps {
  /**
   * Adopt an existing Redis database by id. Destroy then keeps it and
   * removes only its ownership label.
   */
  redisId?: string;
}

/** As for Postgres, without `databaseName` or `databaseUser`: Redis's row has neither. */
export type RedisAttributes = Omit<AttributesOf<"redisId">, "databaseName" | "databaseUser">;

/** Find a Redis database this stack does not manage, by id. */
export type RedisLookup = { readonly redisId: string };

export type Redis = Resource<
  "Dokploy.Redis",
  RedisProps,
  RedisAttributes,
  never,
  Providers,
  RedisLookup
>;

/**
 * A Dokploy Redis database, running the official `redis` image as a Swarm
 * service with its data in a Docker volume.
 *
 * It follows the lifecycle of `Dokploy.Postgres`, except that Redis reads
 * its password from its command line: a password change writes it and
 * deploys, which restarts Redis. The image must be an `-alpine` one, on
 * which that restart keeps the latest writes, and may only move up within
 * its major version; the environment never changes.
 *
 * The password is a prop, so it sits in state as one: in plain text unless
 * the stack encrypts its state.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 * import { Redacted } from "effect";
 *
 * const cache = yield* Dokploy.Redis("Cache", {
 *   environmentId: project.defaultEnvironmentId,
 *   image: "redis:7.4.2-alpine",
 *   password: Redacted.make(process.env.REDIS_PASSWORD!),
 * });
 * ```
 */
export const Redis = guardDeclaration(
  Resource<Redis>("Dokploy.Redis"),
  (props) => checkDeclared(REDIS, props),
  { resolved: true, secrets: ["password"] },
);

export const REDIS: DatabaseEngine<"redis", "redisId", RedisProps> = {
  engine: "redis",
  type: "Dokploy.Redis",
  idField: "redisId",
  // On a server Dokploy builds the same service, command line included,
  // through that server's Docker (`getRemoteDocker`,
  // `utils/databases/redis.ts:70-94`) and pulls the image there first
  // (`services/redis.ts:114-124`, v0.31.4). The password changes by a
  // deploy there too.
  repository: "redis",
  versionParts: 3,
  // A later Redis reads the snapshot an earlier one wrote, but not the
  // other way round, so the version only moves up within a major version.
  series: ([major]) => String(major),
  // Dokploy starts Redis under `/bin/sh -c`, before v0.32.0 without `exec`,
  // and a service keeps that command until its next deploy. Debian's shell
  // stays the parent and takes the stop signal, so Redis is killed without
  // its shutdown snapshot and a redeploy loses the writes since the last
  // one. Alpine's shell runs Redis in its place, and the live test proves
  // a write survives a redeploy there.
  variants: ["alpine"],
  // Redis saves its snapshot when it is stopped; a shorter grace period
  // than Docker's default may kill it mid-save, losing the latest writes.
  minStopGrace: 10_000_000_000,
  port: 6379,
  dataTarget: () => "/data",
  // Redis writes its snapshot to the directory it starts in
  // (`redis.conf:496,519` in redis/redis 7.4.7), the image's `/data`
  // unless the service sets another.
  dataInWorkingDir: true,
  // The key Dokploy gives the container the password under.
  reservedEnv: /^REDIS_PASSWORD$/,
  identity: () => ({}),
  credentials: () => ({}),
  // Redis takes the password from its command line when it starts.
  // Dokploy's `changePassword` changes the running process and the row, but
  // not the task spec, so a restart brings the old password back.
  rotation: "deploy",
  // `buildRedis` in Dokploy v0.31.4 (`docker.getConfig.redis.json`).
  containerEnv: (row) => `REDIS_PASSWORD="${Redacted.value(row.databasePassword)}"`,
  command: "/bin/sh",
  args: (row) => ["-c", `redis-server --requirepass ${Redacted.value(row.databasePassword)}`],
  // From v0.32.0 on (`utils/databases/redis.ts:94-100`).
  otherArgs: (row) => [
    "-c",
    `exec redis-server --requirepass ${Redacted.value(row.databasePassword)}`,
  ],
  // A running Redis may still have an older password than the row, set in
  // the dashboard, so any one word the shell reads as it is passes: no
  // expansion, quote, glob, separator or redirection, and no `#` or `~`
  // first, which would start a comment or name a home directory, or `-`
  // first, which would read as an option. Any other argument, such as
  // `--dir`, could keep the data off the volume.
  runningArgs: (args) =>
    args.length === 2 &&
    args[0] === "-c" &&
    /^(?:exec )?redis-server --requirepass [A-Za-z0-9@%^_+=:,.][A-Za-z0-9@%^_+=:,.#~-]*$/.test(
      args[1]!,
    ),
};

export const RedisProvider = () => Provider.succeed(Redis, databaseProvider(REDIS));
