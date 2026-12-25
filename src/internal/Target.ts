import { Credentials } from "@distilled.cloud/dokploy/Credentials";
import { Config, Context, Data, Duration, Effect, Exit, Layer } from "effect";
import type { HttpClient } from "effect/http/HttpClient";
import type { ApiError } from "../api/errors.ts";
import { UnexpectedResponse } from "../api/errors.ts";
import * as SettingsApi from "../api/settings.ts";
import * as UserApi from "../api/user.ts";
import { InvalidCredentials, parseInstanceUrl } from "./InstanceUrl.ts";

/**
 * Which Dokploy instance and organization a resource lives in. Every
 * resource stores one in its attributes and is only ever changed through a
 * target that matches it.
 */
export interface TargetStamp {
  /** Canonical origin of the instance URL, for example `https://dokploy.example.com`. */
  readonly origin: string;
  /** The organization the API key belongs to (`user.get`). */
  readonly organizationId: string;
  /** Id of the instance's settings row (`settings.getWebServerSettings`); absent on Dokploy Cloud. */
  readonly instanceId?: string;
}

export type TargetPart = keyof TargetStamp;

/**
 * The credentials in use reach a different Dokploy instance or organization
 * than the one recorded in a resource's state. It names the part that
 * differs, never a value. Nothing rebinds a resource automatically.
 */
export class TargetMismatch extends Data.TaggedError("Dokploy.TargetMismatch")<{
  readonly part: TargetPart;
}> {
  override get message() {
    const what = {
      origin: "a different instance URL",
      organizationId: "a different organization",
      instanceId: "a different Dokploy instance",
    }[this.part];
    return `The state of this resource was written for another Dokploy target: the credentials reach ${what}. Use the credentials of the original target. Alchemy takes them from DOKPLOY_URL and DOKPLOY_API_KEY when both are set, and from the selected profile otherwise.`;
  }
}

/** Only reviewed release tags. Even a patch can change where Dokploy writes backups. */
export const TESTED_DOKPLOY_VERSIONS: ReadonlyArray<string> = [
  "v0.31.4",
  "v0.31.5",
  "v0.31.6",
  "v0.31.7",
  "v0.31.8",
  "v0.31.9",
  "v0.31.10",
  "v0.31.11",
  "v0.31.12",
  "v0.31.13",
  "v0.32.0",
];

export const ALLOW_UNTESTED_VERSION_ENV = "DOKPLOY_ALLOW_UNTESTED_VERSION";

/** A write was refused because the instance runs a release that was not tested. */
export class UntestedDokployVersion extends Data.TaggedError("Dokploy.UntestedDokployVersion")<{
  readonly version: string;
  readonly tested: ReadonlyArray<string>;
}> {
  override get message() {
    return `Dokploy ${this.version} is not a tested release (tested: ${this.tested.join(", ")}). Set ${ALLOW_UNTESTED_VERSION_ENV}=1 to write to it anyway.`;
  }
}

/** The first part of `current` that differs from `stored`, or `undefined` when they match. */
export const compareTargets = (
  current: TargetStamp,
  stored: TargetStamp,
): TargetPart | undefined => {
  if (current.origin !== stored.origin) return "origin";
  if (current.organizationId !== stored.organizationId) return "organizationId";
  if (current.instanceId !== stored.instanceId) return "instanceId";
  return undefined;
};

/** Whether `version` may be written to. */
export const isVersionAllowed = (version: string, allowUntested: boolean): boolean =>
  allowUntested || TESTED_DOKPLOY_VERSIONS.includes(version);

/** `DOKPLOY_ALLOW_UNTESTED_VERSION` is `1` or `true`. */
export const allowUntestedVersion: Effect.Effect<boolean> = Config.String(
  ALLOW_UNTESTED_VERSION_ENV,
).pipe(
  Config.withDefault(""),
  Effect.map((value) => ["1", "true"].includes(value.trim().toLowerCase())),
  Effect.orElseSucceed(() => false),
);

/** Fail unless `version` is tested or the override is set. */
export const checkVersion = (version: string) =>
  Effect.flatMap(allowUntestedVersion, (allowed) =>
    isVersionAllowed(version, allowed)
      ? Effect.void
      : Effect.fail(new UntestedDokployVersion({ version, tested: TESTED_DOKPLOY_VERSIONS })),
  );

export type TargetError = ApiError | InvalidCredentials | UserApi.ProviderKeyRestricted;

const resolveStamp = Effect.gen(function* () {
  const config = yield* yield* Credentials;
  const url = parseInstanceUrl(config.url);
  if (!url.ok) {
    return yield* new InvalidCredentials({ variable: "DOKPLOY_URL", reason: url.reason });
  }
  const membership = yield* UserApi.get();
  const cloud = yield* SettingsApi.isCloud();
  if (cloud) return { origin: url.origin, organizationId: membership.organizationId };
  const settings = yield* SettingsApi.getWebServerSettings();
  if (settings === null) {
    return yield* new UnexpectedResponse({ operation: "settings.getWebServerSettings", path: "$" });
  }
  return {
    origin: url.origin,
    organizationId: membership.organizationId,
    instanceId: settings.id,
  } satisfies TargetStamp;
});

const cacheSuccess = <A, E>(self: Effect.Effect<A, E>) =>
  Effect.cachedWithTTL(self, (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero));

/**
 * The Dokploy target the provider's credentials reach, and the checks a
 * resource runs against it. One instance per provider layer: the stamp and
 * version are resolved on first use and kept when that succeeds.
 */
export class Target extends Context.Service<
  Target,
  {
    /** The panel release, cached for this provider layer only. */
    readonly version: Effect.Effect<string, TargetError>;
    /** The current target. */
    readonly current: Effect.Effect<TargetStamp, TargetError>;
    /**
     * The current target, after failing with {@link TargetMismatch} unless
     * `stored`, when given, is that target. Every hook runs it first with
     * the stamp it was handed, before any read of the resource: a not-found
     * on another target must never read as a deletion.
     */
    readonly bind: (
      stored?: TargetStamp,
    ) => Effect.Effect<TargetStamp, TargetMismatch | TargetError>;
    /** Fail unless the instance runs a tested release. Run it before a create or update. */
    readonly assertWritable: Effect.Effect<void, UntestedDokployVersion | TargetError>;
    /** Like `assertWritable`, but reads the version again. Run it before a delete. */
    readonly assertDeletable: Effect.Effect<void, UntestedDokployVersion | TargetError>;
  }
>()("Dokploy/Target") {
  static readonly layer = Layer.effect(
    Target,
    Effect.gen(function* () {
      // Requests made later from a hook run with the services the layer was built with.
      const context = yield* Effect.context<Credentials | HttpClient>();
      const current = yield* cacheSuccess(resolveStamp.pipe(Effect.provideContext(context)));
      const readVersion = SettingsApi.getDokployVersion().pipe(Effect.provideContext(context));
      const version = yield* cacheSuccess(readVersion);
      return {
        current,
        version,
        bind: (stored) =>
          Effect.flatMap(current, (stamp) => {
            const part = stored === undefined ? undefined : compareTargets(stamp, stored);
            return part === undefined
              ? Effect.succeed(stamp)
              : Effect.fail(new TargetMismatch({ part }));
          }),
        assertWritable: Effect.flatMap(version, checkVersion),
        assertDeletable: Effect.flatMap(readVersion, checkVersion),
      };
    }),
  );
}
