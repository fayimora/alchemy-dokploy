import { randomBytes } from "node:crypto";
import type { Input } from "alchemy/Input";
import { Effect, Schedule } from "effect";
import { Compose } from "../../src/Compose.ts";
import { TEST_PREFIX } from "./helpers.ts";

// An ntfy server for live notification tests, deployed by the provider's
// own Compose on the Dokploy server. Dokploy reaches it over
// `dokploy-network` by an alias; the test reads its topics through the
// published port.

const NTFY_IMAGE =
  "binwiederhier/ntfy:v2.38.3@sha256:874299b207a9815e7a0cf551b3a094241db7604fa2d274bbd86f569154b6ea51";

const NTFY_PORT = 30080;

/** A fresh alias Dokploy reaches the server by, for one run. */
export const ntfyAlias = () => `${TEST_PREFIX}ntfy-${randomBytes(4).toString("hex")}`;

const file = (alias: string) =>
  [
    "services:",
    "  ntfy:",
    `    image: ${NTFY_IMAGE}`,
    '    command: ["serve"]',
    "    environment:",
    `      NTFY_BASE_URL: http://${alias}`,
    "      NTFY_ATTACHMENT_CACHE_DIR: /tmp/attachments",
    "    ports:",
    `      - "${NTFY_PORT}:80"`,
    "    networks:",
    "      dokploy-network:",
    "        aliases:",
    `          - ${alias}`,
    "networks:",
    "  dokploy-network:",
    "    external: true",
    "",
  ].join("\n");

/** The ntfy Compose `Ntfy` in `environmentId`. */
export const Ntfy = (environmentId: Input<string>, alias: string) =>
  Compose("Ntfy", {
    name: `${TEST_PREFIX}ntfy`,
    environmentId,
    composeFile: file(alias),
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/** The URL Dokploy reaches the server at. */
export const ntfyUrl = (alias: string) => `http://${alias}`;

const get = async (path: string) => {
  const response = await fetch(`http://127.0.0.1:${NTFY_PORT}${path}`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status !== 200) throw new Error(`ntfy answered ${response.status}`);
  return response.text();
};

const fetchText = (path: string) => Effect.tryPromise(() => get(path));

/** Wait up to 90 seconds for the server to answer on its published port. */
export const awaitNtfy = fetchText("/v1/health").pipe(
  Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 45 }),
  Effect.asVoid,
);

/** A message as ntfy keeps it: its title, and its text or the text of its attachment. */
export interface Message {
  readonly title: string;
  readonly body: string;
}

/** Every message on `topic` so far. */
export const readTopic = (topic: string) =>
  Effect.gen(function* () {
    const text = yield* fetchText(`/${topic}/json?poll=1&since=all`);
    const messages: Array<Message> = [];
    for (const line of text.split("\n").filter((entry) => entry.trim() !== "")) {
      const item = JSON.parse(line) as {
        readonly event?: string;
        readonly title?: string;
        readonly message?: string;
        readonly attachment?: { readonly url?: string };
      };
      if (item.event !== "message") continue;
      // A body too long for a message arrives as an attachment.
      const url = item.attachment?.url;
      const body =
        url === undefined ? (item.message ?? "") : yield* fetchText(new URL(url).pathname);
      messages.push({ title: item.title ?? "", body });
    }
    return messages;
  });

/** The messages on `topic` once it holds more than `count`, or what it holds after `seconds`. */
export const awaitMessages = (topic: string, count: number, seconds = 30) =>
  Effect.gen(function* () {
    for (let waited = 0; ; waited += 1) {
      const messages = yield* readTopic(topic);
      if (messages.length > count || waited >= seconds) return messages;
      yield* Effect.sleep("1 second");
    }
  });
