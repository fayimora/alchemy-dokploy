/**
 * Prepare a fresh Dokploy instance for the test suite, without a browser.
 *
 * It creates the first user (the owner), puts a random marker in the
 * organization's name, creates an API key, and writes:
 *
 * - `.alchemy/dokploy-<instance>-admin.json`: the owner's made-up login
 * - `.alchemy/dokploy-<instance>-target.json`: the record test/guard.ts checks
 * - `DOKPLOY_URL` and `DOKPLOY_API_KEY` in `mise.local.toml` (or `mise.<instance>.local.toml`
 *   for an instance other than `test`), or in the file named by
 *   `DOKPLOY_BOOTSTRAP_ENV_FILE`
 *
 * The instance is `test` unless `DOKPLOY_TEST_INSTANCE` names another, see
 * test/instance.ts.
 *
 * Run it again at any time. It does nothing if the instance is already set
 * up, and it stops if the instance has an owner it did not create.
 *
 * Never point it at an instance you care about.
 */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  assertTestTarget,
  TARGET_RECORD_PATH,
  TestTargetRefused,
  type TargetRecord,
} from "./guard.ts";
import { testInstance } from "./instance.ts";

const instance = testInstance();
const ADMIN_PATH = instance.adminPath;
const MISE_LOCAL = instance.miseLocal;
const KNOWN_HOSTS = `${instance.serverDir}/known_hosts`;

const base = new URL(process.env.DOKPLOY_BOOTSTRAP_URL ?? `http://127.0.0.1:${instance.panelPort}`)
  .origin;
const envFile = process.env.DOKPLOY_BOOTSTRAP_ENV_FILE;

const say = (message: string) => console.log(`bootstrap: ${message}`);
const fail = (message: string): never => {
  console.error(`bootstrap: ${message}`);
  process.exit(1);
};

const writePrivate = (path: string, content: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o600 });
};

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;

const requireString = (value: unknown, what: string): string =>
  typeof value === "string" && value !== "" ? value : fail(`${what} was missing from the answer.`);

interface Auth {
  readonly cookie?: string;
  readonly apiKey?: string;
}

const headersFor = (auth: Auth): Record<string, string> => {
  const headers: Record<string, string> = { accept: "application/json", origin: base };
  if (auth.cookie !== undefined) headers.cookie = auth.cookie;
  if (auth.apiKey !== undefined) headers["x-api-key"] = auth.apiKey;
  return headers;
};

// Bodies are never printed, because some hold the key.
const get = (path: string, auth: Auth = {}): Promise<Response> =>
  fetch(`${base}${path}`, { headers: headersFor(auth), signal: AbortSignal.timeout(30_000) });

const post = (path: string, body: unknown, auth: Auth = {}): Promise<Response> =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { ...headersFor(auth), "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });

const expectOk = async (response: Response, what: string): Promise<unknown> => {
  if (!response.ok) return fail(`${what} failed with status ${response.status}.`);
  const text = await response.text();
  return text === "" ? undefined : (JSON.parse(text) as unknown);
};

const sessionCookie = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");

const waitHealthy = async () => {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/trpc/settings.health`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((done) => setTimeout(done, 3_000));
  }
  fail(`${base} did not become healthy. Is the tunnel open? Run infra/tunnel.sh start.`);
};

const readMiseValue = (name: string): string | undefined => {
  if (!existsSync(MISE_LOCAL)) return undefined;
  const match = new RegExp(`^${name} = "(.*)"$`, "m").exec(readFileSync(MISE_LOCAL, "utf8"));
  return match?.[1];
};

const writeCredentials = (apiKey: string) => {
  if (envFile !== undefined && envFile !== "") {
    appendFileSync(envFile, `DOKPLOY_URL=${base}\nDOKPLOY_API_KEY=${apiKey}\n`);
    say(`wrote DOKPLOY_URL and DOKPLOY_API_KEY to ${envFile}.`);
    return;
  }
  if (!existsSync(MISE_LOCAL)) {
    fail(`${MISE_LOCAL} does not exist and DOKPLOY_BOOTSTRAP_ENV_FILE is not set.`);
  }
  let text = readFileSync(MISE_LOCAL, "utf8");
  for (const [name, value] of [
    ["DOKPLOY_URL", base],
    ["DOKPLOY_API_KEY", apiKey],
  ] as const) {
    const line = new RegExp(`^${name} = ".*"$`, "m");
    if (!line.test(text)) fail(`${MISE_LOCAL} has no ${name} line to fill in.`);
    text = text.replace(line, () => `${name} = ${JSON.stringify(value)}`);
  }
  writePrivate(MISE_LOCAL, text);
  say(`wrote DOKPLOY_URL and DOKPLOY_API_KEY to ${MISE_LOCAL}.`);
};

/** SHA-256 fingerprint of the test server's host key, as `ssh-keygen -l` prints it. */
const hostKeyFingerprint = (): string | undefined => {
  if (!existsSync(KNOWN_HOSTS)) return undefined;
  const blob = readFileSync(KNOWN_HOSTS, "utf8").trim().split(/\s+/)[2];
  if (blob === undefined) return undefined;
  const digest = createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
};

const alreadyBootstrapped = async (): Promise<boolean> => {
  if (envFile !== undefined && envFile !== "") return false;
  const apiKey = readMiseValue("DOKPLOY_API_KEY");
  if (apiKey === undefined || apiKey === "" || !existsSync(TARGET_RECORD_PATH)) return false;
  try {
    await assertTestTarget({ url: readMiseValue("DOKPLOY_URL"), apiKey });
    return true;
  } catch (error) {
    if (error instanceof TestTargetRefused) return false;
    throw error;
  }
};

const signIn = async (): Promise<string> => {
  if (existsSync(ADMIN_PATH)) {
    const admin = JSON.parse(readFileSync(ADMIN_PATH, "utf8")) as {
      email: string;
      password: string;
    };
    const response = await post("/api/auth/sign-in/email", {
      email: admin.email,
      password: admin.password,
    });
    if (response.ok) {
      say("signed in as the owner created earlier.");
      return sessionCookie(response);
    }
    say("the saved owner login did not work. Trying to create the owner.");
  }

  // Save the login before using it, so a crash after the signup loses nothing.
  const admin = {
    name: "Test Owner",
    email: "owner@alchemy-dokploy-test.example",
    // v0.31.5+ requires upper and lower case, a digit and a symbol.
    password: `Aa1!${randomBytes(24).toString("base64url")}`,
  };
  writePrivate(ADMIN_PATH, `${JSON.stringify(admin, null, 2)}\n`);
  const response = await post("/api/auth/sign-up/email", admin);
  if (!response.ok) {
    fail(
      `creating the owner failed with status ${response.status}. ` +
        "The instance probably has an owner this script did not create. Stopping.",
    );
  }
  say("created the owner.");
  return sessionCookie(response);
};

const main = async () => {
  say(`target ${base}`);
  await waitHealthy();

  if (await alreadyBootstrapped()) {
    say("this instance is already set up and the guard accepts it. Nothing to do.");
    return;
  }

  const cookie = await signIn();
  if (cookie === "") fail("the instance returned no session cookie.");

  const member = await expectOk(await get("/api/user.get", { cookie }), "user.get");
  const organizationId = requireString(field(member, "organizationId"), "organizationId");

  const marker = `alchemy-dokploy-test-${randomBytes(6).toString("hex")}`;
  await expectOk(
    await post("/api/organization.update", { organizationId, name: marker }, { cookie }),
    "organization.update",
  );

  const created = await expectOk(
    await post(
      "/api/user.createApiKey",
      { name: "alchemy-dokploy-test", metadata: { organizationId }, rateLimitEnabled: false },
      { cookie },
    ),
    "user.createApiKey",
  );
  const apiKey = requireString(field(created, "key"), "the API key");

  const version = await expectOk(
    await get("/api/settings.getDokployVersion", { apiKey }),
    "settings.getDokployVersion with the new key",
  );

  const fingerprint = hostKeyFingerprint();
  const record: TargetRecord = {
    origin: base,
    organizationId,
    marker,
    dokployVersion: requireString(version, "the Dokploy version"),
    ...(fingerprint !== undefined ? { sshHostKeyFingerprint: fingerprint } : {}),
    createdAt: new Date().toISOString(),
  };
  writePrivate(TARGET_RECORD_PATH, `${JSON.stringify(record, null, 2)}\n`);
  writeCredentials(apiKey);

  await assertTestTarget({ url: base, apiKey });
  say(`done. Dokploy ${record.dokployVersion}, organization ${organizationId}, marker ${marker}.`);
};

await main();
