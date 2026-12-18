import { readFileSync } from "node:fs";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { EMPTY, fakeServices, intercepted, lost, type Intercept } from "./fakeReferences.ts";
import { ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps SSH keys, and the services and servers that
// use them, in memory, and answers as Dokploy v0.31.4 does
// (`probes/fixtures/deps-a/ssh-key/`, `routers/ssh-key.ts`). `sshKey.update`
// and `sshKey.remove` answer the row with its private key, and
// `sshKey.generate` a new pair; every private key is {@link SSH_CANARY}.
// A removal sets every reference to the key to null, as Dokploy's foreign
// keys do. `version` sets the release `settings.getDokployVersion`
// answers; on v0.31.9 and v0.31.10 `sshKey.generate` fails as theirs
// does. Every request is recorded.

export const SSH_CANARY = "alchemy-test-ssh-canary-93be";

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL(`../probes/fixtures/deps-a/ssh-key/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).sample;

/** An SSH key as Dokploy stores it, private key included. */
export type SshKeyRecord = Record<string, any> & {
  sshKeyId: string;
  name: string;
  description: string | null;
  publicKey: string;
};

const ROW = fixture("sshKey.update.name-only");

/** The public key every test pair has; the fixtures leave keys out. */
export const PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAlchemyTestPublicKey alchemy-test";

// `sshKeyCreate` in `db/validations/index.ts`.
const PUBLIC = /^(ssh-rsa|ssh-ed25519)\s+[A-Za-z0-9+/=]+\s*(.*)?\s*$/;

/** The releases whose `sshKey.generate` fails: their build broke the import of ssh2. */
export const BROKEN_GENERATE_VERSIONS = ["v0.31.9", "v0.31.10"] as const;

export const fakeSshKey = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const keys = new Map<string, SshKeyRecord>();
  const intercepts: Record<string, Intercept> = {};
  const state = { ids: 0, version: "v0.31.4" };

  const missing = (procedure: string) => refusal(procedure, 404, "SSH Key not found");
  const updateFailed = refusal("sshKey.update", 400, "Error updating this SSH key");

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "sshKey.create": (body) => {
      const invalid =
        ["name", "privateKey", "publicKey", "organizationId"].some(
          (field) => typeof body[field] !== "string",
        ) ||
        body.name === "" ||
        !PUBLIC.test(body.publicKey);
      if (invalid) return refusal("sshKey.create", 400, "Input validation failed");
      // Dokploy stores the caller's organization, whatever was sent.
      add(`key${++state.ids}`, {
        name: body.name,
        description: body.description ?? null,
        privateKey: body.privateKey,
        publicKey: body.publicKey,
      });
      return EMPTY;
    },
    "sshKey.all": () => ok([...keys.values()].reverse().map(({ privateKey: _, ...row }) => row)),
    "sshKey.update": (body) => {
      const row = keys.get(body.sshKeyId);
      if (row === undefined || "privateKey" in body || "publicKey" in body) return updateFailed;
      const { sshKeyId: _, ...fields } = body;
      Object.assign(row, fields);
      return ok({ ...row });
    },
    "sshKey.remove": (body) => {
      const row = keys.get(body.sshKeyId);
      if (row === undefined) return missing("sshKey.remove");
      keys.delete(body.sshKeyId);
      services.release("customGitSSHKeyId", body.sshKeyId);
      services.release("sshKeyId", body.sshKeyId);
      return ok(row);
    },
    "settings.getDokployVersion": () => ok(state.version),
    "sshKey.generate": (body) =>
      (BROKEN_GENERATE_VERSIONS as ReadonlyArray<string>).includes(state.version)
        ? {
            status: 500,
            body: {
              message: "Cannot read properties of undefined (reading 'generateKeyPairSync')",
              code: "INTERNAL_SERVER_ERROR",
              data: { code: "INTERNAL_SERVER_ERROR", httpStatus: 500, path: "sshKey.generate" },
            },
          }
        : ok({
            privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${SSH_CANARY}\n-----END OPENSSH PRIVATE KEY-----\n`,
            publicKey: PUBLIC_KEY.replace("ed25519", body?.type === "rsa" ? "rsa" : "ed25519"),
          }),
  };

  /** A key made in the dashboard, or by `sshKey.create`. */
  const add = (sshKeyId: string, change: Partial<SshKeyRecord> = {}) => {
    keys.set(sshKeyId, {
      ...ROW,
      sshKeyId,
      name: `alchemy-test-${sshKeyId}`,
      description: null,
      privateKey: SSH_CANARY,
      publicKey: PUBLIC_KEY,
      lastUsedAt: null,
      organizationId: "org-1",
      ...change,
    });
  };

  const fake = recordingDokploy({ ...intercepted(real, intercepts), ...routes });
  /** Every request that changes a key, by procedure. */
  const writes = () =>
    fake.sent
      .filter((call) => /^sshKey\.(create|update|remove)$/.test(call.procedure))
      .map((call) => call.procedure);
  const reset = () => {
    services.reset();
    keys.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
    state.ids = 0;
    state.version = "v0.31.4";
  };
  /** Answer `version` as the release from now on. */
  const setVersion = (version: string) => {
    state.version = version;
  };
  return { ...fake, ...services, keys, intercepts, writes, addKey: add, setVersion, reset };
};

export type FakeSshKey = ReturnType<typeof fakeSshKey>;
