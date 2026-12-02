import { expect } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import * as DnsApi from "../../src/api/dnsProvider.ts";
import { DnsProvider, DnsProviderProvider, type DnsProviderConfig } from "../../src/DnsProvider.ts";
import { providers } from "../../src/Providers.ts";
import { failureTag, guardResolvedCredentials, liveTest } from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

// Made-up credentials only: Dokploy stores them without contacting the DNS
// service, and no record, zone or connection test is called.

const { test } = liveTest({
  providers: DnsProviderProvider().pipe(Layer.provideMerge(providers())) as never,
});

const canary = (label: string) => Redacted.make("canary-" + label);

const CONFIGS: Record<string, DnsProviderConfig> = {
  Cloudflare: { providerType: "cloudflare", apiToken: canary("cf") },
  Route53: {
    providerType: "route53",
    accessKeyId: "canary-access-key-id",
    secretAccessKey: canary("aws"),
  },
  Porkbun: { providerType: "porkbun", apiKey: canary("pk"), secretApiKey: canary("pks") },
  Infomaniak: { providerType: "infomaniak", apiToken: canary("im") },
  Ovh: {
    providerType: "ovh",
    applicationKey: "canary-application-key",
    applicationSecret: canary("ovh"),
    consumerKey: canary("ck"),
  },
};

const declared = (configs: Record<string, DnsProviderConfig>) =>
  Effect.gen(function* () {
    const made: Record<string, DnsProvider> = {};
    for (const [id, config] of Object.entries(configs)) {
      made[id] = yield* DnsProvider(id, { config });
    }
    return made;
  });

test.provider("keeps one DNS provider of each type, follows changes and removes them", (stack) =>
  Effect.gen(function* () {
    yield* guardResolvedCredentials;
    const ids = new Set<string>();
    yield* Effect.gen(function* () {
      const first = yield* stack.deploy(declared(CONFIGS));
      for (const [id, dns] of Object.entries(first)) {
        ids.add(dns.dnsProviderId);
        const row = yield* DnsApi.one(dns.dnsProviderId);
        expect(row.name).toBe(dns.markerValue);
        expect(row.config.providerType).toBe(CONFIGS[id]!.providerType);
      }
      expect((yield* DnsApi.one(first.Route53!.dnsProviderId)).config).toEqual({
        providerType: "route53",
        accessKeyId: "canary-access-key-id",
      });
      expect((yield* DnsApi.one(first.Ovh!.dnsProviderId)).config).toEqual({
        providerType: "ovh",
        endpoint: "ovh-eu",
        applicationKey: "canary-application-key",
      });
      // Porkbun's API key, shown by Dokploy in plain text, is never read.
      expect((yield* DnsApi.one(first.Porkbun!.dnsProviderId)).config).toEqual({
        providerType: "porkbun",
      });

      // A new Cloudflare token, then Cloudflare switched to Route 53, in place.
      const rotated = {
        ...CONFIGS,
        Cloudflare: { providerType: "cloudflare", apiToken: canary("cf2") },
      };
      const second = yield* stack.deploy(declared(rotated as never));
      expect(second.Cloudflare!.dnsProviderId).toBe(first.Cloudflare!.dnsProviderId);
      const switched = yield* stack.deploy(
        declared({
          ...CONFIGS,
          Cloudflare: {
            providerType: "route53",
            accessKeyId: "canary-switched-key-id",
            secretAccessKey: canary("aws2"),
          },
        }),
      );
      expect(switched.Cloudflare).toMatchObject({
        dnsProviderId: first.Cloudflare!.dnsProviderId,
        providerType: "route53",
        settings: { accessKeyId: "canary-switched-key-id" },
      });
      expect((yield* DnsApi.one(first.Cloudflare!.dnsProviderId)).config).toEqual({
        providerType: "route53",
        accessKeyId: "canary-switched-key-id",
      });

      // Another organization's key is refused the row, which never reads as gone.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* secondOrganization;
          expect(
            yield* failureTag(
              DnsApi.one(first.Infomaniak!.dnsProviderId).pipe(Effect.provide(other.clients)),
            ),
          ).toBe("Dokploy.DnsProviderOfAnotherOrganization");
        }),
      );

      yield* stack.destroy();
      for (const dnsProviderId of ids) {
        expect(yield* failureTag(DnsApi.one(dnsProviderId))).toBe("Dokploy.DnsProviderNotFound");
      }
    }).pipe(
      // Whatever failed above, nothing this test made stays.
      Effect.ensuring(
        Effect.forEach(ids, (dnsProviderId) => Effect.ignore(DnsApi.remove(dnsProviderId)), {
          discard: true,
        }),
      ),
    );
  }),
);
