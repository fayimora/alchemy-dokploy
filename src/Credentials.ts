import { Credentials, type Config } from "@distilled.cloud/dokploy/Credentials";
import { lazyCredentials, orDieCredentialsUnavailable } from "alchemy/Auth/Resolve";
import { Effect, Layer } from "effect";
import { DOKPLOY_AUTH } from "./AuthProvider.ts";
import { validateCredentials } from "./internal/InstanceUrl.ts";

/**
 * The SDK's `Credentials`, resolved through the Dokploy auth provider: the
 * environment when `DOKPLOY_URL` and `DOKPLOY_API_KEY` are both set,
 * otherwise the selected Alchemy profile. Resolution waits for the first
 * request. The URL is checked and reduced to its origin.
 *
 * `Credentials` has no error channel, so a failed resolution, or an empty
 * or unusable value, dies with Alchemy's `CredentialsUnavailable`. Its
 * message names the variable, never the value, and the engine reports it as
 * `CredentialsRequired`.
 */
export const fromAuthProvider = () =>
  Layer.effect(
    Credentials,
    lazyCredentials<Config>()(DOKPLOY_AUTH, (config) => config).pipe(
      Effect.map((resolve) =>
        resolve.pipe(
          // Already a `CredentialsUnavailable`: die with it as it is.
          Effect.orDie,
          Effect.flatMap(validateCredentials),
          orDieCredentialsUnavailable(DOKPLOY_AUTH),
        ),
      ),
    ),
  );
