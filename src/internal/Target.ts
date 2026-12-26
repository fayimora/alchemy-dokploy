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

/** The one Dokploy release this provider version supports. */
export const SUPPORTED_DOKPLOY_VERSION = "v0.32.0";

const ALLOW_UNTESTED_VERSION_ENV = "DOKPLOY_ALLOW_UNTESTED_VERSION";

const releaseParts = (version: string) => {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?(.*)$/s.exec(version);
  if (match === null) return undefined;
  const [, major, minor, patch = "0", suffix = ""] = match;
  return { numbers: [Number(major), Number(minor), Number(patch)], suffix };
};

/**
 * How `version` compares with the supported release, by its numbers. A
 * pre-release comes before its release, so `v0.32.0-rc.1` is older than
 * `v0.32.0`. `unrecognized` is a tag with no such order, as `canary` or
 * `latest`.
 */
const compareToSupported = (version: string): "older" | "supported" | "newer" | "unrecognized" => {
  if (version === SUPPORTED_DOKPLOY_VERSION) return "supported";
  const running = releaseParts(version);
  if (running === undefined) return "unrecognized";
  const supported = releaseParts(SUPPORTED_DOKPLOY_VERSION)!;
  const index = running.numbers.findIndex((part, at) => part !== supported.numbers[at]);
  if (index !== -1) return running.numbers[index]! < supported.numbers[index]! ? "older" : "newer";
  return running.suffix.startsWith("-") ? "older" : "unrecognized";
};

/** A write was refused because the instance does not run the supported release. */
export class UnsupportedDokployVersion extends Data.TaggedError(
  "Dokploy.UnsupportedDokployVersion",
)<{
  /** The release the instance runs. */
  readonly version: string;
  /** The one release this provider version supports. */
  readonly supported: string;
}> {
  override get message() {
    const order = compareToSupported(this.version);
    const override = `set ${ALLOW_UNTESTED_VERSION_ENV}=1 to write to it anyway`;
    if (order === "older") {
      return `This instance runs Dokploy ${this.version}, which is older than ${this.supported}, the one release this provider version supports. The write was not sent. Upgrade Dokploy to ${this.supported}.`;
    }
    if (order === "unrecognized") {
      return `This instance reports ${this.version} as its Dokploy version, which is not a release tag this provider recognizes. It supports only ${this.supported}. The write was not sent. Install that release, or ${override}.`;
    }
    return `This instance runs Dokploy ${this.version}, which is newer than ${this.supported}, the one release this provider version supports. The write was not sent. Upgrade the provider if a version of it supports ${this.version}, or ${override}.`;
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

/** `DOKPLOY_ALLOW_UNTESTED_VERSION` is `1` or `true`. */
const allowUntestedVersion: Effect.Effect<boolean> = Config.String(ALLOW_UNTESTED_VERSION_ENV).pipe(
  Config.withDefault(""),
  Effect.map((value) => ["1", "true"].includes(value.trim().toLowerCase())),
  Effect.orElseSucceed(() => false),
);

/**
 * Fail unless `version` is the supported release. The override also lets a
 * newer release and an unrecognized tag pass, and never an older release:
 * the code that served those is gone.
 */
export const checkVersion = Effect.fn(function* (version: string) {
  const order = compareToSupported(version);
  if (order === "supported" || (order !== "older" && (yield* allowUntestedVersion))) return;
  return yield* new UnsupportedDokployVersion({ version, supported: SUPPORTED_DOKPLOY_VERSION });
});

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
    /** Fail unless the instance runs the supported release. Run it before a create or update. */
    readonly assertWritable: Effect.Effect<void, UnsupportedDokployVersion | TargetError>;
    /** Like `assertWritable`, but reads the version again. Run it before a delete. */
    readonly assertDeletable: Effect.Effect<void, UnsupportedDokployVersion | TargetError>;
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
