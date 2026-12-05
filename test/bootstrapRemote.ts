/**
 * Register the remote test server with the test instance through the
 * provider's own code, and record its ids for the remote guard.
 *
 *   mise exec -- pnpm bootstrap:remote
 *
 * It reads the remote record `infra/remote-up.sh` wrote and checks it
 * against the panel. When the record already holds a server id and a node
 * id that pass {@link assertRemoteTarget}, it does nothing. Otherwise it
 * deploys a `Dokploy.SshKey` holding the remote's Dokploy key pair and a
 * `Dokploy.Server` for the record's address, then writes the server id and
 * the Swarm node id into the record and runs the remote guard.
 *
 * Alchemy state for the registration is kept under `.alchemy/state/`, one
 * stage per panel, organization and machine, so a second run sends no
 * write, and a rebuilt or new machine is registered as a new server. That
 * state holds the private key in plain text, as the key file beside it
 * does. The key is never printed.
 *
 * `Dokploy.Server` only verifies a host and never runs Dokploy's install
 * script, so the machine must already be set up for Dokploy. On a bare one,
 * as `infra/remote-rebuild.sh` leaves it, the deploy fails naming what is
 * missing, keeps the registration and writes nothing to the record.
 */
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as Core from "@alchemy.run/test/Core";
import * as Alchemy from "alchemy";
import * as AlchemyDeploy from "alchemy/Deploy";
import type * as State from "alchemy/State";
import { Effect, type Layer, Redacted } from "effect";
import { providers } from "../src/Providers.ts";
import { Server } from "../src/Server.ts";
import { SshKey } from "../src/SshKey.ts";
import {
  assertRemoteRecord,
  assertRemoteTarget,
  readRemoteRecord,
  REMOTE_RECORD_PATH,
  TestTargetRefused,
  type RegisteredRemote,
  type RemoteRecord,
} from "./guard.ts";
import { testInstance } from "./instance.ts";

/** The registration's stack. Its stage names the panel, organization and machine. */
const STACK = "DokployTestRemoteRegistration";

/**
 * What a create requires of the host. `verify` is the only value
 * `Dokploy.Server` takes: the host must already be set up for Dokploy.
 */
const SETUP = "verify";

/** What the registration of one machine with one panel is called. */
export interface Registration {
  /** The Alchemy stage its state is kept under. */
  readonly stage: string;
  /** The name of both the server row and the SSH key row. */
  readonly name: string;
  readonly address: string;
}

/** The remote's Dokploy key pair, as `Dokploy.SshKey` takes a given pair. */
export interface DokployKey {
  readonly privateKey: Redacted.Redacted<string>;
  readonly publicKey: string;
}

/** The ids the remote guard checks. */
export interface RegisteredIds {
  readonly serverId: string;
  readonly nodeId: string;
}

/** A short digest of the panel, organization and machine `record` describes. */
const machineOf = (record: RemoteRecord) =>
  createHash("sha256")
    .update(
      [
        record.origin,
        record.organizationId,
        String(record.hetznerServerId),
        record.address,
        record.sshHostKeyFingerprint,
      ].join("\n"),
    )
    .digest("hex")
    .slice(0, 12);

/**
 * The stage and names for the machine `record` describes. They change
 * with the panel, the organization, the Hetzner server, its address and
 * its host key, which a rebuild replaces. The names do not start with the
 * test prefix, so the live sweep never takes the rows for a test's, and
 * they differ per machine, since Dokploy names a server's setup log
 * directory after its name.
 */
export const registrationOf = (record: RemoteRecord, instance: string): Registration => {
  const machine = machineOf(record);
  return {
    stage: `${instance}-${machine}`,
    name: `dokploy-${instance}-remote-${machine}`,
    address: record.address,
  };
};

/** The SSH key and the server, and the ids the guard checks. */
export const declareRegistration = (registration: Registration, key: DokployKey) =>
  Effect.gen(function* () {
    const sshKey = yield* SshKey("Key", { name: registration.name, key });
    const server = yield* Server("Server", {
      name: registration.name,
      ipAddress: registration.address,
      sshKeyId: sshKey.sshKeyId,
      setup: SETUP,
    });
    return { serverId: server.serverId, nodeId: server.nodeId };
  });

/**
 * Deploy the registration as `alchemy deploy` would, without telemetry,
 * with its state in Alchemy's local store under `.alchemy/state/` unless
 * `options.state` gives another.
 */
export const deployRegistration = (
  registration: Registration,
  key: DokployKey,
  options: {
    readonly providers?: ReturnType<typeof providers>;
    readonly state?: Layer.Layer<State.State>;
  } = {},
): Promise<RegisteredIds> => {
  const layer = options.providers ?? providers();
  const stack = Alchemy.Stack(
    STACK,
    { providers: layer, state: options.state ?? Alchemy.localState() },
    declareRegistration(registration, key),
  );
  return Core.run(AlchemyDeploy.deploy({ stack, stage: registration.stage }), {
    providers: layer,
  });
};

const refuse = (reason: string): never => {
  throw new TestTargetRefused({
    message: `Not writing the remote record: ${reason}`,
  });
};

/** What a Dokploy id or a Docker node id looks like. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Write `ids` into the remote record at `path`, keeping every other field.
 * The record must be complete and still describe the machine `registered`
 * describes. Only the two ids are taken from `ids`, and each must look
 * like an id. The file is written with mode 600 beside the record, then
 * renamed over it.
 */
export const writeRegistration = (
  path: string,
  registered: RemoteRecord,
  ids: RegisteredIds,
): RegisteredRemote => {
  const current = readRemoteRecord(path);
  if (machineOf(current) !== machineOf(registered)) {
    return refuse(`the record at ${path} now describes another machine or panel.`);
  }
  if (!ID.test(ids.serverId) || !ID.test(ids.nodeId)) {
    return refuse("the deploy did not return a server id and a node id.");
  }
  const next = { ...current, serverId: ids.serverId, nodeId: ids.nodeId };
  const temporary = `${path}.new`;
  rmSync(temporary, { force: true });
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
  return next;
};

/** Read the remote's Dokploy key pair from `path` and `path`.pub. */
const readDokployKey = (path: string): DokployKey => {
  try {
    return {
      privateKey: Redacted.make(readFileSync(path, "utf8")),
      publicKey: readFileSync(`${path}.pub`, "utf8").trim(),
    };
  } catch {
    return refuse(`the Dokploy key pair at ${path} cannot be read. Run infra/remote-up.sh first.`);
  }
};

export interface BootstrapRemoteInput {
  readonly url: string | undefined;
  readonly apiKey: string | undefined;
  readonly recordPath?: string;
  readonly remoteRecordPath?: string;
  /** The private key file; its public half is beside it with `.pub`. */
  readonly keyPath?: string;
  readonly instance?: string;
  readonly deploy?: (registration: Registration, key: DokployKey) => Promise<RegisteredIds>;
  readonly say?: (line: string) => void;
}

/** Register the remote test server unless the record's ids pass the remote guard. */
export const bootstrapRemote = async (input: BootstrapRemoteInput): Promise<RegisteredRemote> => {
  const instance = testInstance(input.instance);
  const remoteRecordPath = input.remoteRecordPath ?? REMOTE_RECORD_PATH;
  const say = input.say ?? console.log;
  const check = { ...input, remoteRecordPath };

  const record = await assertRemoteRecord(check);
  if (record.serverId !== undefined && record.nodeId !== undefined) {
    try {
      const registered = await assertRemoteTarget(check);
      say(
        `${record.address} is registered as Dokploy server ${registered.serverId}. Nothing to do.`,
      );
      return registered;
    } catch (error) {
      if (!(error instanceof TestTargetRefused)) throw error;
      say(
        `The recorded ids do not pass the remote check, so the server is registered again. ${error.message}`,
      );
    }
  }

  const key = readDokployKey(input.keyPath ?? `${instance.serverDir}/remote/dokploy_ed25519`);
  const registration = registrationOf(record, instance.name);
  say(`Registering ${record.address} as ${registration.name}.`);
  const ids = await (input.deploy ?? deployRegistration)(registration, key);
  writeRegistration(remoteRecordPath, record, ids);
  const registered = await assertRemoteTarget(check);
  say(
    `Done. ${record.address} is Dokploy server ${registered.serverId}, Swarm node ${registered.nodeId}, recorded in ${remoteRecordPath}.`,
  );
  return registered;
};

/** A message to print for `error`, which holds no secret. */
const describe = (error: unknown): string => {
  if (error instanceof TestTargetRefused) return error.message;
  const tag =
    typeof error === "object" && error !== null ? (error as { _tag?: unknown })._tag : undefined;
  // The provider's errors name rows and fields, never values.
  if (typeof tag === "string" && tag.startsWith("Dokploy.")) return (error as Error).message;
  const name = error instanceof Error ? ` (${typeof tag === "string" ? tag : error.name})` : "";
  return `the registration failed${name}. Its message is not printed, since it may hold a request.`;
};

if (import.meta.main) {
  await bootstrapRemote({
    url: process.env.DOKPLOY_URL,
    apiKey: process.env.DOKPLOY_API_KEY,
    say: (line) => console.log(`bootstrap:remote: ${line}`),
  }).catch((error: unknown) => {
    console.error(`bootstrap:remote: ${describe(error)}`);
    process.exitCode = 1;
  });
}
