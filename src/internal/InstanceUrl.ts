import type { Config } from "@distilled.cloud/dokploy/Credentials";
import { Data, Effect, Redacted } from "effect";

/** The environment variable a credential value comes from. */
export type CredentialVariable = "DOKPLOY_URL" | "DOKPLOY_API_KEY";

/**
 * A Dokploy credential value is missing or unusable. It names the variable
 * and the rule it breaks, never the value.
 */
export class InvalidCredentials extends Data.TaggedError("Dokploy.InvalidCredentials")<{
  readonly variable: CredentialVariable;
  readonly reason: string;
}> {
  override get message() {
    return `${this.variable} ${this.reason}.`;
  }
}

export type InstanceUrl =
  | { readonly ok: true; readonly origin: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Check a `DOKPLOY_URL` value and return its canonical origin. The value
 * must be the instance origin, `http` or `https`, with no path (the SDK adds
 * `/api` itself), query, fragment or embedded credentials.
 */
export const parseInstanceUrl = (raw: string): InstanceUrl => {
  const value = raw.trim();
  if (value === "") return { ok: false, reason: "is empty" };
  if (!URL.canParse(value)) return { ok: false, reason: "is not a URL" };
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "must use http or https" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "must not contain a user name or password" };
  }
  if (url.search !== "" || url.hash !== "") {
    return { ok: false, reason: "must not have a query or fragment" };
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path === "/api") {
    return { ok: false, reason: "must not end in /api, the SDK adds it" };
  }
  if (path !== "") {
    return { ok: false, reason: "must be the instance origin, with no path" };
  }
  return { ok: true, origin: url.origin };
};

/**
 * Validate resolved credentials and return them with the URL reduced to its
 * canonical origin.
 */
export const validateCredentials = (input: {
  readonly url: string;
  readonly apiKey: Redacted.Redacted<string>;
}): Effect.Effect<Config, InvalidCredentials> => {
  const url = parseInstanceUrl(input.url);
  if (!url.ok) {
    return Effect.fail(new InvalidCredentials({ variable: "DOKPLOY_URL", reason: url.reason }));
  }
  if (Redacted.value(input.apiKey).trim() === "") {
    return Effect.fail(new InvalidCredentials({ variable: "DOKPLOY_API_KEY", reason: "is empty" }));
  }
  return Effect.succeed({ url: url.origin, apiKey: input.apiKey });
};
