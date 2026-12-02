import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Data, Effect } from "effect";
import { shownUrl } from "./AiProvider.ts";
import * as AiApi from "./api/ai.ts";
import { Target, type TargetStamp } from "./internal/Target.ts";
import type { Providers } from "./Providers.ts";

/** An entry of the organization's list of allowed AI provider URLs. */
export interface AllowedAiProvider {
  readonly name: string;
  /** The URL; one with user info, a query or a fragment is hidden. */
  readonly apiUrl: string;
}

/** The organization's list of allowed AI provider URLs, as a lookup reads it. */
export interface AiProviderAllowlistAttributes {
  /**
   * The entries, in Dokploy's order. Empty allows every URL; otherwise an
   * AI provider's URL must be one of them, a trailing slash aside.
   */
  providers: ReadonlyArray<AllowedAiProvider>;
  /** The Dokploy instance and organization the list belongs to. */
  target: TargetStamp;
}

/** The list of the API key's organization; it takes no props. */
export type AiProviderAllowlistLookup = Record<never, never>;

export type AiProviderAllowlist = Resource<
  "Dokploy.AiProviderAllowlist",
  never,
  AiProviderAllowlistAttributes,
  never,
  Providers,
  AiProviderAllowlistLookup
>;

/**
 * The organization's list of allowed AI provider URLs, read without being
 * managed. Only `Dokploy.AiProviderAllowlist.lookup({})` is offered:
 * Dokploy replaces the list whole with no check of what it held, so a
 * write could drop an entry added in the dashboard a moment before. Edit
 * the list in the dashboard. It limits which URLs AI providers can be
 * saved with; it does not limit where Dokploy sends requests.
 *
 * @example
 * ```typescript
 * import * as Dokploy from "alchemy-dokploy";
 *
 * const allowlist = Dokploy.AiProviderAllowlist.lookup({});
 * ```
 */
export const AiProviderAllowlist = Resource<AiProviderAllowlist>("Dokploy.AiProviderAllowlist");

/** The list was declared as a managed resource, which this provider does not offer. Nothing was written. */
export class AiProviderAllowlistUnsupported extends Data.TaggedError(
  "Dokploy.AiProviderAllowlistUnsupported",
)<{
  readonly fqn: string;
}> {
  override get message() {
    return `${this.fqn} declares the Dokploy list of allowed AI providers, which this provider only reads, so nothing was written. Edit it in the dashboard and use Dokploy.AiProviderAllowlist.lookup({}).`;
  }
}

export const AiProviderAllowlistProvider = () =>
  Provider.succeed(AiProviderAllowlist, {
    lookup: Effect.fn(function* () {
      const stamp = yield* (yield* Target).bind();
      const entries = yield* AiApi.getCustomProviders();
      return {
        providers: entries.map((entry) => ({ name: entry.name, apiUrl: shownUrl(entry.apiUrl) })),
        target: stamp,
      } satisfies AiProviderAllowlistAttributes;
    }),

    reconcile: ({ fqn }) => Effect.fail(new AiProviderAllowlistUnsupported({ fqn })),

    // Nothing is ever written, so there is nothing to delete.
    delete: () => Effect.void,
  });
