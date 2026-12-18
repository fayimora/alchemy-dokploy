import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as Data from "effect/Data";
import { testInstance } from "./instance.ts";

/**
 * The record the bootstrap writes for the one disposable Dokploy instance the
 * test suite may touch. It holds no secret.
 */
export interface TargetRecord {
  /** Origin of the instance as this machine reaches it, for example `http://127.0.0.1:13000`. */
  readonly origin: string;
  /** The organization the test API key belongs to. */
  readonly organizationId: string;
  /** Random value the bootstrap wrote into that organization's name. */
  readonly marker: string;
  /** Dokploy version reported when the record was written. */
  readonly dokployVersion: string;
  /** SHA-256 fingerprint of the server's SSH host key, when it was reached over SSH. */
  readonly sshHostKeyFingerprint?: string;
  readonly createdAt: string;
}

export const TARGET_RECORD_PATH = testInstance().targetRecordPath;

/** Raised when the credentials in use do not point at the recorded test instance. */
export class TestTargetRefused extends Data.TaggedError("TestTargetRefused")<{
  readonly message: string;
}> {}

const refuse = (reason: string): never => {
  throw new TestTargetRefused({
    message:
      `Refusing to run against this Dokploy instance: ${reason} ` +
      "The suite only runs against the instance recorded by test/bootstrap.ts.",
  });
};

export const readTargetRecord = (path: string = TARGET_RECORD_PATH): TargetRecord => {
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch {
    return refuse(`there is no target record at ${path}.`);
  }
  const record = JSON.parse(text) as Partial<TargetRecord>;
  if (
    typeof record.origin !== "string" ||
    typeof record.organizationId !== "string" ||
    typeof record.dokployVersion !== "string" ||
    typeof record.marker !== "string" ||
    record.marker === ""
  ) {
    return refuse(`the target record at ${path} is incomplete.`);
  }
  return record as TargetRecord;
};

const getJson = async (url: string, apiKey: string): Promise<unknown> => {
  let response: Response;
  try {
    // `fetch` keeps `x-api-key` on a redirect to another origin, so none is followed.
    response = await fetch(url, {
      headers: { "x-api-key": apiKey, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return refuse(`${new URL(url).pathname} could not be read, or answered with a redirect.`);
  }
  if (!response.ok) {
    return refuse(`${new URL(url).pathname} answered ${response.status}.`);
  }
  return response.json();
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

/**
 * Check that `url` and `apiKey` point at the recorded test instance. It makes
 * no request at all unless the origin already matches the record, and it only
 * ever reads.
 *
 * The origin and release must match the record, the key must belong to
 * the recorded organization, and that organization's name must be the recorded
 * marker. The organization id and marker carry the check when the origin is a
 * loopback tunnel, which could point anywhere.
 */
export const assertTestTarget = async (input: {
  readonly url: string | undefined;
  readonly apiKey: string | undefined;
  readonly recordPath?: string;
  readonly expectedVersion?: string;
}): Promise<TargetRecord> => {
  const record = readTargetRecord(input.recordPath);
  if (input.url === undefined || input.url === "") return refuse("DOKPLOY_URL is not set.");
  if (input.apiKey === undefined || input.apiKey === "")
    return refuse("DOKPLOY_API_KEY is not set.");

  let origin: string;
  try {
    origin = new URL(input.url).origin;
  } catch {
    return refuse("DOKPLOY_URL is not a URL.");
  }
  if (origin !== record.origin) {
    return refuse(`DOKPLOY_URL points at ${origin}, and the record says ${record.origin}.`);
  }

  const member = await getJson(`${origin}/api/user.get`, input.apiKey);
  const organizationId = field(member, "organizationId");
  if (organizationId !== record.organizationId) {
    return refuse("the API key belongs to a different organization than the recorded one.");
  }

  const organization = await getJson(
    `${origin}/api/organization.one?organizationId=${encodeURIComponent(record.organizationId)}`,
    input.apiKey,
  );
  if (field(organization, "name") !== record.marker) {
    return refuse("the organization does not carry the recorded marker.");
  }
  const version = await getJson(`${origin}/api/settings.getDokployVersion`, input.apiKey);
  if (version !== record.dokployVersion) {
    return refuse("the panel version differs from the bootstrap record.");
  }
  if (input.expectedVersion && version !== input.expectedVersion) {
    return refuse(`expected Dokploy ${input.expectedVersion}, found ${version}.`);
  }
  return record;
};

/**
 * The record `infra/remote-up.sh` writes for the remote test server, a VM
 * the test instance deploys to over SSH. Registering the server in Dokploy
 * adds `serverId` and `nodeId`. It holds no key.
 */
export interface RemoteRecord {
  /** Origin of the panel the server belongs to, as in the target record. */
  readonly origin: string;
  /** The panel organization the server is registered in. */
  readonly organizationId: string;
  readonly hetznerServerId: number;
  /** The server's public IPv4 address. */
  readonly address: string;
  /** SHA-256 fingerprint of the server's SSH host key. */
  readonly sshHostKeyFingerprint: string;
  /** Dokploy's id for the server. */
  readonly serverId?: string;
  /** The id of the server's one Swarm node. */
  readonly nodeId?: string;
  /** When Hetzner created the server. */
  readonly createdAt: string;
}

/** A remote record the server has been registered for. */
export type RegisteredRemote = RemoteRecord & {
  readonly serverId: string;
  readonly nodeId: string;
};

export const REMOTE_RECORD_PATH = testInstance().remoteRecordPath;

const refuseRemote = (reason: string): never => {
  throw new TestTargetRefused({
    message:
      `Refusing to run against the remote test server: ${reason} ` +
      "The remote tests only run against the server recorded by infra/remote-up.sh.",
  });
};

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

export const readRemoteRecord = (path: string = REMOTE_RECORD_PATH): RemoteRecord => {
  let text: string;
  try {
    text = readFileSync(resolve(path), "utf8");
  } catch {
    return refuseRemote(`there is no remote record at ${path}. Run infra/remote-up.sh first.`);
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return refuseRemote(`the remote record at ${path} is not JSON.`);
  }
  const optional = (key: string) => field(record, key) === undefined || isText(field(record, key));
  if (
    !["origin", "organizationId", "address", "sshHostKeyFingerprint", "createdAt"].every((key) =>
      isText(field(record, key)),
    ) ||
    typeof field(record, "hetznerServerId") !== "number" ||
    !optional("serverId") ||
    !optional("nodeId")
  ) {
    return refuseRemote(`the remote record at ${path} is incomplete.`);
  }
  return record as RemoteRecord;
};

interface RemoteCheckInput {
  readonly url: string | undefined;
  readonly apiKey: string | undefined;
  readonly recordPath?: string;
  readonly expectedVersion?: string;
  readonly remoteRecordPath?: string;
}

/**
 * Check that the remote record may be registered with the panel, before
 * anything registers it. It reads the remote record before any request,
 * then checks the panel with {@link assertTestTarget}, and only ever reads.
 *
 * The record must belong to that panel and organization, and its address
 * must not be the panel's own. Server and node ids are not checked.
 */
export const assertRemoteRecord = async (input: RemoteCheckInput): Promise<RemoteRecord> => {
  const remote = readRemoteRecord(input.remoteRecordPath);
  const target = await assertTestTarget(input);
  if (remote.origin !== target.origin) {
    return refuseRemote(`the remote record belongs to the panel at ${remote.origin}.`);
  }
  if (remote.organizationId !== target.organizationId) {
    return refuseRemote("the remote record belongs to another organization.");
  }
  const panelAddress = await getJson(`${target.origin}/api/settings.getIp`, input.apiKey ?? "");
  if (!isText(panelAddress)) {
    return refuseRemote("the panel does not report its own address, so it cannot be told apart.");
  }
  if (panelAddress === remote.address) {
    return refuseRemote(`the recorded address ${remote.address} is the panel's own.`);
  }
  return remote;
};

/**
 * Check that the remote test server is the one recorded, before any remote
 * test or sweep writes. It runs {@link assertRemoteRecord} first, and only
 * ever reads.
 *
 * The record must also name a registered server. Dokploy must report the
 * server in the recorded organization at the recorded address, and the
 * server's Swarm must list the recorded node.
 */
/**
 * The Docker volume the remote test server always holds, made by
 * `infra/remote-witness.sh` and never removed. Dokploy answers a volume
 * listing it cannot get from the server with an empty list, so a listing
 * of that server counts as answered only when it shows this volume with
 * its label (see {@link isRemoteWitness}).
 */
export const REMOTE_VOLUME_WITNESS = "alchemy-test-volume-witness";

/** The label `infra/remote-witness.sh` gives {@link REMOTE_VOLUME_WITNESS}, with the value `true`. */
export const REMOTE_WITNESS_LABEL = "alchemy-dokploy.test-witness";

/**
 * Whether a line of Dokploy's volume listing is the witness: named
 * {@link REMOTE_VOLUME_WITNESS} and labelled {@link REMOTE_WITNESS_LABEL}
 * `=true`. Dokploy lists volumes with `docker volume ls --format '{{json .}}'`
 * (`packages/server/src/services/docker-volume.ts:23-39`, v0.31.4), which
 * gives the labels in Docker's text form, `key=value,key=value`.
 */
export const isRemoteWitness = (volume: unknown): boolean => {
  const labels = field(volume, "Labels");
  return (
    field(volume, "Name") === REMOTE_VOLUME_WITNESS &&
    typeof labels === "string" &&
    labels.split(",").includes(`${REMOTE_WITNESS_LABEL}=true`)
  );
};

/**
 * Check the remote test server as {@link assertRemoteTarget} does, then
 * that Dokploy's listing of its Docker volumes names
 * {@link REMOTE_VOLUME_WITNESS}: without it, no cleanup could show a
 * volume there gone.
 */
export const assertRemoteWitness = async (input: RemoteCheckInput): Promise<RegisteredRemote> => {
  const remote = await assertRemoteTarget(input);
  const query = `serverId=${encodeURIComponent(remote.serverId)}`;
  const volumes = await getJson(
    `${remote.origin}/api/dockerVolume.getVolumes?${query}`,
    input.apiKey ?? "",
  );
  if (!Array.isArray(volumes) || !volumes.some(isRemoteWitness)) {
    return refuseRemote(
      `Dokploy's listing of the server's Docker volumes does not show ${REMOTE_VOLUME_WITNESS} labelled ${REMOTE_WITNESS_LABEL}=true, which the cleanup needs to tell an answered listing from a failed one. Run infra/remote-witness.sh to create it.`,
    );
  }
  return remote;
};

export const assertRemoteTarget = async (input: RemoteCheckInput): Promise<RegisteredRemote> => {
  const remote = await assertRemoteRecord(input);
  const { origin } = remote;
  const apiKey = input.apiKey ?? "";
  const { serverId, nodeId } = remote;
  if (serverId === undefined || nodeId === undefined) {
    return refuseRemote(
      "the remote record has no Dokploy server id or Swarm node id, which pnpm bootstrap:remote writes when it registers the server.",
    );
  }

  const query = `serverId=${encodeURIComponent(serverId)}`;
  const server = await getJson(`${origin}/api/server.one?${query}`, apiKey);
  if (field(server, "organizationId") !== remote.organizationId) {
    return refuseRemote("Dokploy reports the server in another organization.");
  }
  if (field(server, "ipAddress") !== remote.address) {
    return refuseRemote(`Dokploy reports the server at another address than ${remote.address}.`);
  }

  const nodes = await getJson(`${origin}/api/cluster.getNodes?${query}`, apiKey);
  if (!Array.isArray(nodes) || !nodes.some((node) => field(node, "ID") === nodeId)) {
    return refuseRemote("the server's Swarm does not list the recorded node.");
  }
  return { ...remote, serverId, nodeId };
};
