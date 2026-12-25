import { createHash, createHmac } from "node:crypto";
import { Data, Effect, Redacted } from "effect";
import { isSince032 } from "../../src/internal/Release.ts";
import { readTargetRecord } from "../guard.ts";

/**
 * Expected object key on the release checked by the live guard: its folder,
 * and what stands before the marker and between the time and the extension.
 */
export const backupPath = (service: string, prefix: string, backupAppName?: string) => {
  const version = readTargetRecord().dokployVersion;
  const legacy = ["v0.31.4", "v0.31.5", "v0.31.6", "v0.31.7"].includes(version);
  // From v0.32.0 on, the last part of the backup's appName ends the name.
  const suffixed = isSince032(version);
  return {
    folder: legacy ? `${service}/${prefix}/` : `${prefix}/${service}/`,
    filePrefix: legacy || suffixed || !backupAppName ? "" : `${backupAppName}-`,
    fileSuffix: suffixed && backupAppName ? `-${backupAppName.split("-").at(-1)}` : "",
  };
};

// Signed S3 requests to the MinIO a live test deploys, through its port
// published on the Dokploy server and tunnelled to this host. Only the
// status and body of an answer are kept, never a header.

/** MinIO's S3 port, published on the server and reached through the tunnel. */
export const S3_PORT = 30080;
export const REGION = "us-east-1";

/** The keys a request is signed with. */
export interface S3Keys {
  readonly access: Redacted.Redacted<string>;
  readonly secret: Redacted.Redacted<string>;
  /** The tunnelled port the MinIO answers on, {@link S3_PORT} when left out. */
  readonly port?: number;
}

/** An S3 request answered with an unexpected status. Names the request, never a key. */
export class S3RequestFailed extends Data.TaggedError("Test.S3RequestFailed")<{
  readonly request: string;
  readonly status: number;
}> {}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();
const encodeSegment = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** One SigV4-signed path-style request, with an empty body. */
const signed = async (
  keys: S3Keys,
  method: "GET" | "PUT",
  path: string,
  query: Record<string, string>,
) => {
  const amzDate = new Date()
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payload = sha256("");
  const uri = `/${path.split("/").map(encodeSegment).join("/")}`;
  const canonicalQuery = Object.keys(query)
    .toSorted()
    .map((name) => `${encodeSegment(name)}=${encodeSegment(query[name] ?? "")}`)
    .join("&");
  const host = `127.0.0.1:${keys.port ?? S3_PORT}`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonical = [
    method,
    uri,
    canonicalQuery,
    `host:${host}`,
    `x-amz-content-sha256:${payload}`,
    `x-amz-date:${amzDate}`,
    "",
    signedHeaders,
    payload,
  ].join("\n");
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const secret = Redacted.value(keys.secret);
  const key = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), REGION), "s3"), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const access = Redacted.value(keys.access);
  const response = await fetch(
    `http://${host}${uri}${canonicalQuery === "" ? "" : `?${canonicalQuery}`}`,
    {
      method,
      headers: {
        "x-amz-content-sha256": payload,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${access}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    },
  );
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
};

const s3 = (
  keys: S3Keys,
  method: "GET" | "PUT",
  path: string,
  query: Record<string, string> = {},
) => Effect.tryPromise(() => signed(keys, method, path, query));

const expectOk =
  (request: string) => (answer: { readonly status: number; readonly body: Buffer }) =>
    answer.status === 200
      ? Effect.succeed(answer.body)
      : Effect.fail(new S3RequestFailed({ request, status: answer.status }));

/** Create a bucket. */
export const createBucket = (keys: S3Keys, bucket: string) =>
  Effect.flatMap(s3(keys, "PUT", bucket), expectOk(`create ${bucket}`));

/** An object in a bucket. */
export interface S3Object {
  readonly key: string;
  readonly size: number;
}

const xmlTag = (xml: string, name: string) =>
  new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1] ?? "";

/** Every object under `prefix`, in key order. */
export const listObjects = (keys: S3Keys, bucket: string, prefix: string) =>
  s3(keys, "GET", bucket, { "list-type": "2", prefix }).pipe(
    Effect.flatMap(expectOk(`list ${bucket}`)),
    Effect.map((body): ReadonlyArray<S3Object> =>
      [...body.toString("utf8").matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map((match) => ({
        key: xmlTag(match[1] ?? "", "Key"),
        size: Number(xmlTag(match[1] ?? "", "Size")),
      })),
    ),
  );

/** The bytes of one object. */
export const getObject = (keys: S3Keys, bucket: string, key: string) =>
  Effect.flatMap(s3(keys, "GET", `${bucket}/${key}`), expectOk(`get ${key}`));
