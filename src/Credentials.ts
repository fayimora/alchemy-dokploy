import { Credentials, type Config } from "@distilled.cloud/dokploy/Credentials";
import { ConfigError } from "@distilled.cloud/dokploy/Errors";
import { lazyCredentials } from "alchemy/Auth/Resolve";
import { Effect, Layer } from "effect";
import { DOKPLOY_AUTH } from "./AuthProvider.ts";
import { validateCredentials } from "./internal/InstanceUrl.ts";

export {
  Credentials,
  CredentialsFromEnv,
  credentials,
  type Config as CredentialsConfig,
} from "@distilled.cloud/dokploy/Credentials";
export {
  InvalidCredentials,
  parseInstanceUrl,
  validateCredentials,
  type CredentialVariable,
  type InstanceUrl,
} from "./internal/InstanceUrl.ts";

/**
 * The SDK's `Credentials`, resolved through the Dokploy auth provider: the
 * environment when `DOKPLOY_URL` and `DOKPLOY_API_KEY` are both set,
 * otherwise the selected Alchemy profile. Resolution waits for the first
 * request. The URL is checked and reduced to its origin, and an empty value
 * fails with a `ConfigError` that names the variable.
 */
export const fromAuthProvider = () =>
  Layer.effect(
    Credentials,
    lazyCredentials<Config, ConfigError>()(DOKPLOY_AUTH, (config) => config).pipe(
      Effect.map((resolve) =>
        resolve.pipe(
          Effect.flatMap((config) =>
            validateCredentials(config).pipe(
              Effect.mapError((cause) => new ConfigError({ message: cause.message })),
            ),
          ),
        ),
      ),
    ),
  );
