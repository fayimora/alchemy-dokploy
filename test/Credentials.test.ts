import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthProvidersLive } from "alchemy/Auth/AuthProvider";
import { failCredentialsRequired } from "alchemy/Auth/Demand";
import { ProfileStore } from "alchemy/Auth/Profile";
import { Cause, ConfigProvider, Effect, Exit, Layer, Redacted } from "effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as TagApi from "../src/api/tag.ts";
import { DokployAuth } from "../src/AuthProvider.ts";
import { fromAuthProvider } from "../src/Credentials.ts";

// The SDK's `Credentials` has no error channel, so credentials that cannot
// be used die with Alchemy's `CredentialsUnavailable`, which the engine
// reports as `CredentialsRequired`. Both variables are set here, so the
// environment is read and no profile is.

const KEY = "alchemy-test-credentials-key";

const withAuth =
  (env: Record<string, string>) =>
  <A, E>(self: Effect.Effect<A, E, Credentials>) =>
    self.pipe(
      Effect.provide(
        fromAuthProvider().pipe(
          Layer.provideMerge(DokployAuth),
          Layer.provide(Layer.mock(ProfileStore, {})),
          Layer.provide(
            Layer.mergeAll(NodeServices.layer, AuthProvidersLive, SecureRandom.layerWebCrypto),
          ),
        ),
      ),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
    );

const resolveFrom = (env: Record<string, string>) =>
  Effect.flatMap(Credentials, (resolve) => resolve).pipe(withAuth(env));

describe("fromAuthProvider", () => {
  it.effect("reports CredentialsRequired when the SDK is first to request credentials", () =>
    Effect.gen(function* () {
      const error = yield* TagApi.all().pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("unexpected request")),
        ),
        withAuth({ DOKPLOY_URL: "https://dokploy.example.com/api", DOKPLOY_API_KEY: KEY }),
        failCredentialsRequired("Dokploy.Tag/test"),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "CredentialsRequired",
        provider: "Dokploy",
        resources: ["Dokploy.Tag/test"],
      });
    }),
  );

  it.effect("resolves the environment's credentials, with the URL reduced to its origin", () =>
    Effect.gen(function* () {
      const config = yield* resolveFrom({
        DOKPLOY_URL: "https://dokploy.example.com/",
        DOKPLOY_API_KEY: KEY,
      });
      expect(config.url).toBe("https://dokploy.example.com");
      expect(Redacted.value(config.apiKey)).toBe(KEY);
    }),
  );

  it.effect("dies with CredentialsUnavailable for an unusable URL, naming it but not the key", () =>
    Effect.gen(function* () {
      const env = { DOKPLOY_URL: "https://dokploy.example.com/api", DOKPLOY_API_KEY: KEY };
      const exit = yield* Effect.exit(resolveFrom(env));
      if (!Exit.isFailure(exit)) return expect.unreachable("the credentials resolved");
      expect(Cause.hasDies(exit.cause)).toBe(true);
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "CredentialsUnavailable",
        provider: "Dokploy",
        message: expect.stringContaining("DOKPLOY_URL"),
      });
      expect(Cause.pretty(exit.cause)).not.toContain(KEY);

      // The engine reports it as `CredentialsRequired` for the resource.
      const error = yield* Effect.flip(
        resolveFrom(env).pipe(failCredentialsRequired("Dokploy.Project/app")),
      );
      expect(error).toMatchObject({
        _tag: "CredentialsRequired",
        provider: "Dokploy",
        resources: ["Dokploy.Project/app"],
      });
    }),
  );
});
