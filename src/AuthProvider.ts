import type { Config } from "@distilled.cloud/dokploy/Credentials";
import { AuthError } from "alchemy/Auth/AuthProvider";
import { getEnvRedactedRequired, getEnvRequired } from "alchemy/Auth/Env";
import {
  makeStoredAuthProvider,
  storedSecret,
  storedValueText,
} from "alchemy/Auth/StoredAuthProvider";
import { Effect, Redacted } from "effect";
import { parseInstanceUrl, validateCredentials } from "./internal/InstanceUrl.ts";

/** Name of the Dokploy auth provider in Alchemy's registry and in profiles. */
export const DOKPLOY_AUTH = "Dokploy";
export const DOKPLOY_URL_ENV = "DOKPLOY_URL";
export const DOKPLOY_API_KEY_ENV = "DOKPLOY_API_KEY";

const auth = makeStoredAuthProvider<Config>({
  provider: DOKPLOY_AUTH,
  fields: [
    {
      name: "url",
      label: "Dokploy instance URL, without /api",
      placeholder: "https://dokploy.example.com",
      validate: (value) => {
        const url = parseInstanceUrl(value);
        return url.ok ? undefined : `The URL ${url.reason}.`;
      },
    },
    { name: "apiKey", label: "Dokploy API key", secret: true },
  ],
  // Stored values are checked again by `fromAuthProvider` before any request.
  toResolved: (values) => ({
    url: storedValueText(values.url) ?? "",
    apiKey: storedSecret(values.apiKey) ?? Redacted.make(""),
  }),
  readEnvironment: Effect.all({
    url: getEnvRequired(DOKPLOY_URL_ENV),
    apiKey: getEnvRedactedRequired(DOKPLOY_API_KEY_ENV),
  }).pipe(
    Effect.flatMap((values) =>
      validateCredentials(values).pipe(
        Effect.mapError((cause) => AuthError.make({ message: cause.message, cause })),
      ),
    ),
  ),
  environment: [
    {
      name: DOKPLOY_URL_ENV,
      required: true,
      description: "Origin of the Dokploy instance, without /api",
    },
    { name: DOKPLOY_API_KEY_ENV, required: true, secret: true, description: "Dokploy API key" },
  ],
});

/**
 * Registers the Dokploy auth provider, so `alchemy profile` can store a
 * Dokploy URL and API key. `DOKPLOY_URL` and `DOKPLOY_API_KEY` in the
 * environment take precedence over a profile.
 */
export const DokployAuth = auth.layer;

/** Schema of the values a profile stores for Dokploy. */
export const DokployStoredCredentials = auth.storedSchema;
