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
 * Three things must hold: the origin is the recorded one, the key belongs to
 * the recorded organization, and that organization's name is the recorded
 * marker. The organization id and marker carry the check when the origin is a
 * loopback tunnel, which could point anywhere.
 */
export const assertTestTarget = async (input: {
  readonly url: string | undefined;
  readonly apiKey: string | undefined;
  readonly recordPath?: string;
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
  return record;
};
