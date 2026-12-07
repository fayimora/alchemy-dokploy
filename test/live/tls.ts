import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import type { Input } from "alchemy/Input";
import { Effect, Schedule } from "effect";
import { Compose } from "../../src/Compose.ts";
import { TEST_PREFIX } from "./helpers.ts";

// Self-signed certificates made for a test, and a checker that asks
// Traefik on the Dokploy server which certificate chain it serves for a
// name. Nothing here is a real certificate authority: Traefik serves what
// its files hold and checks no chain.

const derLength = (length: number): Buffer =>
  length < 0x80
    ? Buffer.from([length])
    : length < 0x100
      ? Buffer.from([0x81, length])
      : Buffer.from([0x82, length >> 8, length & 0xff]);
const der = (tag: number, ...parts: ReadonlyArray<Buffer>): Buffer => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts: ReadonlyArray<Buffer>): Buffer => der(0x30, ...parts);
const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * first + second];
  for (const value of rest) {
    const chunk = [value & 0x7f];
    for (let left = value >> 7; left > 0; left >>= 7) chunk.unshift((left & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utcTime = (date: Date): Buffer =>
  der(0x17, Buffer.from(`${date.toISOString().replaceAll(/[-:T]/g, "").slice(2, 14)}Z`));
const commonName = (name: string): Buffer =>
  seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(name)))));
const pem = (label: string, body: Buffer): string =>
  `-----BEGIN ${label}-----\n${
    body
      .toString("base64")
      .match(/.{1,64}/g)
      ?.join("\n") ?? ""
  }\n-----END ${label}-----\n`;

export interface SelfSigned {
  /** The certificate as PEM. */
  readonly certificate: string;
  /** Its PKCS#8 private key as PEM. */
  readonly privateKey: string;
  /** SHA-256 of the certificate's DER, in lowercase hex. */
  readonly fingerprint: string;
}

/**
 * A self-signed P-256 certificate whose subject alternative names are
 * `hosts`, valid from `notBefore` (an hour ago by default) until
 * `notAfter` (a day after now or `notBefore` by default). With no hosts
 * it has no subject alternative names at all.
 */
export const selfSigned = (
  hosts: ReadonlyArray<string>,
  options: { readonly notBefore?: Date; readonly notAfter?: Date } = {},
): SelfSigned => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = seq(oid("1.2.840.10045.4.3.2"));
  const now = Date.now();
  const notAfter =
    options.notAfter ?? new Date(Math.max(now, options.notBefore?.getTime() ?? now) + 86_400_000);
  const notBefore = options.notBefore ?? new Date(Math.min(now, notAfter.getTime()) - 3_600_000);
  const subject = commonName(hosts[0] ?? `${TEST_PREFIX}no-names`);
  const names =
    hosts.length === 0
      ? []
      : [
          der(
            0xa3,
            seq(
              seq(
                oid("2.5.29.17"),
                der(0x04, seq(...hosts.map((host) => der(0x82, Buffer.from(host))))),
              ),
            ),
          ),
        ];
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([1]), randomBytes(15)])),
    algorithm,
    subject,
    seq(utcTime(notBefore), utcTime(notAfter)),
    subject,
    publicKey.export({ type: "spki", format: "der" }),
    ...names,
  );
  const signature = sign("sha256", tbs, privateKey as KeyObject);
  const certificate = seq(tbs, algorithm, der(0x03, Buffer.from([0]), signature));
  const certificatePem = pem("CERTIFICATE", certificate);
  // Parse it once, so a malformed certificate fails here and not in Traefik.
  new X509Certificate(certificatePem);
  return {
    certificate: certificatePem,
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fingerprint: createHash("sha256").update(certificate).digest("hex"),
  };
};

// The checker, deployed with the provider's own Compose on the Dokploy
// server, on Traefik's network.

/** Python's own image, pinned by the digest of `python:3.13-alpine`'s index. */
export const PYTHON_IMAGE =
  "python:3.13-alpine@sha256:9ef1a599f863231c3d91e941389bfdc4a2d6070557243d54df1a4e57015b960e";

/** The published port the test reaches the checker on. */
export const CHECK_PORT = 30080;

/**
 * Serves `/tls?sni=<name>`: the SHA-256 of each certificate Traefik
 * presents for that name on its HTTPS entry point, leaf first. It verifies
 * nothing: the certificates are self-signed.
 */
export const CHECKER = [
  "import hashlib, json, socket, ssl",
  "from http.server import BaseHTTPRequestHandler, HTTPServer",
  "from urllib.parse import urlparse, parse_qs",
  "class H(BaseHTTPRequestHandler):",
  "    def do_GET(self):",
  "        url = urlparse(self.path)",
  "        if url.path != '/tls':",
  "            self.send_response(404)",
  "            self.end_headers()",
  "            return",
  "        sni = parse_qs(url.query)['sni'][0]",
  "        context = ssl.create_default_context()",
  "        context.check_hostname = False",
  "        context.verify_mode = ssl.CERT_NONE",
  "        try:",
  "            with socket.create_connection(('dokploy-traefik', 443), timeout=5) as raw:",
  "                with context.wrap_socket(raw, server_hostname=sni) as tls:",
  "                    chain = [c if isinstance(c, bytes) else c.public_bytes(ssl._ssl.ENCODING_DER) for c in tls.get_unverified_chain()]",
  "            body = {'chain': [hashlib.sha256(c).hexdigest() for c in chain]}",
  "        except Exception as error:",
  "            body = {'error': type(error).__name__}",
  "        data = json.dumps(body).encode()",
  "        self.send_response(200)",
  "        self.send_header('content-type', 'application/json')",
  "        self.end_headers()",
  "        self.wfile.write(data)",
  "HTTPServer(('', 8000), H).serve_forever()",
  "",
].join("\n");

const checkerFile = [
  "services:",
  "  check:",
  `    image: ${PYTHON_IMAGE}`,
  `    command: ["python", "-u", "-c", ${JSON.stringify(CHECKER)}]`,
  "    ports:",
  `      - "${CHECK_PORT}:8000"`,
  "    networks:",
  "      - dokploy-network",
  "networks:",
  "  dokploy-network:",
  "    external: true",
  "",
].join("\n");

/** The checker Compose `TlsChecker` in `environmentId`. */
export const TlsChecker = (environmentId: Input<string>) =>
  Compose("TlsChecker", {
    name: `${TEST_PREFIX}tls-checker`,
    environmentId,
    composeFile: checkerFile,
    rollout: { timeout: "3 minutes", settle: "3 seconds" },
  });

/** What Traefik presented for a name: the certificates' SHA-256, leaf first, or why not. */
export interface Presented {
  readonly chain?: ReadonlyArray<string>;
  readonly error?: string;
}

const ask = async (sni: string, port: number): Promise<Presented> => {
  const response = await fetch(`http://127.0.0.1:${port}/tls?sni=${encodeURIComponent(sni)}`, {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  return (await response.json()) as Presented;
};

/**
 * Ask the checker on `port` every second until what Traefik presents for
 * `sni` satisfies `done`, for up to `seconds`; die with the last answer
 * otherwise.
 */
export const waitForChain = (
  sni: string,
  done: (presented: Presented) => boolean,
  seconds = 60,
  port = CHECK_PORT,
) =>
  Effect.gen(function* () {
    let last: Presented | undefined;
    for (let attempt = 0; attempt < seconds; attempt++) {
      last = yield* Effect.tryPromise(() => ask(sni, port)).pipe(
        Effect.retry({ schedule: Schedule.spaced("1 second"), times: 5 }),
        Effect.orElseSucceed((): Presented => ({ error: "checker unreachable" })),
      );
      if (done(last)) return last;
      yield* Effect.sleep("1 second");
    }
    return yield* Effect.die(`Traefik never presented the expected chain: ${JSON.stringify(last)}`);
  });
