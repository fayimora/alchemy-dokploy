import { randomBytes } from "node:crypto";
import type { Input } from "alchemy/Input";
import { Data, Effect, Redacted, Schedule } from "effect";
import { Compose } from "../../src/Compose.ts";
import { TEST_PREFIX } from "./helpers.ts";

// A self-hosted Gitea for live tests, deployed by the provider's own Compose
// on the Dokploy server, with SQLite and its built-in SSH server on. Dokploy
// reaches it over `dokploy-network` by a random alias, by HTTP on port 3000
// and by SSH on port 22; the test reaches its API through the published
// port. A second service makes the admin user once the server is up, then
// idles.

const GITEA_IMAGE =
  "gitea/gitea:28.4.0@sha256:aa90e8f00b755b0d665214ab9c14447ea44d3190dbe6b6d0cb46cd9c4f55d309";

/** Gitea's HTTP port, published on the server and reached through the tunnel. */
export const GITEA_PORT = 30081;

/** The admin user, who owns every repository and token a test makes. */
export const GITEA_USER = `${TEST_PREFIX}gitea`;

/**
 * A made-up admin password for one run, and the alias Dokploy reaches Gitea
 * by. The alias is new each run, so a `known_hosts` entry is never stale.
 */
export const giteaKeys = () => ({
  password: Redacted.make(randomBytes(18).toString("hex")),
  alias: `${TEST_PREFIX}gitea-${randomBytes(4).toString("hex")}`,
});

export type GiteaKeys = ReturnType<typeof giteaKeys>;

const file = (alias: string) =>
  [
    "services:",
    "  gitea:",
    `    image: ${GITEA_IMAGE}`,
    "    environment:",
    '      GITEA__security__INSTALL_LOCK: "true"',
    "      GITEA__database__DB_TYPE: sqlite3",
    `      GITEA__server__ROOT_URL: http://${alias}:3000/`,
    `      GITEA__server__SSH_DOMAIN: ${alias}`,
    '      GITEA__server__SSH_PORT: "22"',
    '      GITEA__service__DISABLE_REGISTRATION: "true"',
    "      GITEA__repository__DEFAULT_BRANCH: main",
    "    volumes:",
    "      - data:/data",
    "    ports:",
    `      - "${GITEA_PORT}:3000"`,
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "  admin:",
    `    image: ${GITEA_IMAGE}`,
    "    user: git",
    '    entrypoint: ["/bin/sh", "-c"]',
    "    command:",
    "      - >-",
    `        until wget -q -O /dev/null http://${alias}:3000/api/healthz; do sleep 1; done;`,
    `        gitea admin user create --admin --username ${GITEA_USER} --password "$$ADMIN_PASSWORD"`,
    "        --email alchemy-test@example.invalid --must-change-password=false;",
    // The provider's Compose counts a service that exits as a failed deploy.
    "        trap 'exit 0' TERM; sleep 86400 & wait",
    "    environment:",
    "      ADMIN_PASSWORD: ${ADMIN_PASSWORD}",
    "    volumes:",
    "      - data:/data",
    "    networks:",
    "      - dokploy-network",
    "volumes:",
    "  data: {}",
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "",
  ].join("\n");

/** The Gitea Compose `Gitea` in `environmentId`. */
export const Gitea = (environmentId: Input<string>, keys: GiteaKeys) =>
  Compose("Gitea", {
    name: `${TEST_PREFIX}gitea`,
    environmentId,
    composeFile: file(keys.alias),
    env: { ADMIN_PASSWORD: keys.password },
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/** The URL Dokploy reaches Gitea's HTTP side at. */
export const internalUrlOf = (keys: GiteaKeys) => `http://${keys.alias}:3000`;

/** The SSH clone URL of a repository, as Dokploy reaches it. */
export const sshUrlOf = (keys: GiteaKeys, repository: string) =>
  `git@${keys.alias}:${GITEA_USER}/${repository}.git`;

/** The volume Gitea's data outlives the Compose in, for a test's cleanup to remove. */
export const dataVolumeOf = (appName: string) => `${appName}_data`;

/** A Gitea API request answered with an unexpected status. Names the request, never a secret. */
export class GiteaRequestFailed extends Data.TaggedError("Test.GiteaRequestFailed")<{
  readonly request: string;
  readonly status: number;
}> {}

const request = async (keys: GiteaKeys, method: string, path: string, body?: unknown) => {
  const credential = Buffer.from(`${GITEA_USER}:${Redacted.value(keys.password)}`);
  const response = await fetch(`http://127.0.0.1:${GITEA_PORT}/api/v1${path}`, {
    method,
    headers: {
      authorization: `Basic ${credential.toString("base64")}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) };
};

/**
 * Call Gitea's API through the published port as the admin user. Answers
 * the status and the parsed body; the password goes only in the header.
 */
export const giteaApi = (keys: GiteaKeys, method: string, path: string, body?: unknown) =>
  Effect.tryPromise(() => request(keys, method, path, body));

/** Like {@link giteaApi}, failing on any answer but a success. */
const giteaOk = (keys: GiteaKeys, method: string, path: string, body?: unknown) =>
  Effect.flatMap(giteaApi(keys, method, path, body), (answer) =>
    answer.status < 300
      ? Effect.succeed(answer.body)
      : Effect.fail(
          new GiteaRequestFailed({ request: `${method} ${path}`, status: answer.status }),
        ),
  );

/** Wait for Gitea to answer as the admin user, which the `admin` service makes. */
export const startGitea = (keys: GiteaKeys) =>
  giteaApi(keys, "GET", "/user").pipe(
    Effect.flatMap((answer) =>
      answer.status === 200
        ? Effect.void
        : Effect.fail(new GiteaRequestFailed({ request: "GET /user", status: answer.status })),
    ),
    Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 90 }),
  );

/**
 * A private repository of the admin user holding `files`, by path, on its
 * `main` branch.
 */
export const createRepository = (
  keys: GiteaKeys,
  name: string,
  files: Readonly<Record<string, string>> = {},
) =>
  Effect.gen(function* () {
    yield* giteaOk(keys, "POST", "/user/repos", {
      name,
      private: true,
      auto_init: true,
      default_branch: "main",
      readme: "Default",
    });
    for (const [path, content] of Object.entries(files)) {
      yield* giteaOk(keys, "POST", `/repos/${GITEA_USER}/${name}/contents/${path}`, {
        branch: "main",
        message: `${TEST_PREFIX}${path}`,
        content: Buffer.from(content).toString("base64"),
      });
    }
  });

/** A new access token of the admin user that reads and writes its repositories. */
export const createToken = (keys: GiteaKeys, name: string) =>
  Effect.map(
    giteaOk(keys, "POST", `/users/${GITEA_USER}/tokens`, {
      name,
      scopes: ["write:repository", "read:user", "read:organization"],
    }),
    (body) => Redacted.make(String(body.sha1)),
  );
