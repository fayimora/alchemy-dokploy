import { readFileSync } from "node:fs";
import { refusal, type Reply } from "./fakeDokploy.ts";
import { fakeServices, lost, type Intercept } from "./fakeReferences.ts";
import { intercepted, ok, recordingDokploy, type Route } from "./recordingDokploy.ts";

export { lost, type Intercept };

// A Dokploy instance that keeps registries in memory for reading, and
// answers as Dokploy v0.31.4 does (`probes/fixtures/deps-a/registry/`,
// `routers/registry.ts`): `registry.all` carries each row's password,
// {@link REGISTRY_CANARY}; `registry.one` leaves it out. Every request is
// recorded.

export const REGISTRY_CANARY = "alchemy-test-registry-canary-58e0";

const ROW = JSON.parse(
  readFileSync(
    new URL("../probes/fixtures/deps-a/registry/registry.all.json", import.meta.url),
    "utf8",
  ),
).sample[0];

/** A registry as Dokploy stores it, password included. */
export type RegistryRecord = Record<string, any> & { registryId: string; password: string };

export const fakeRegistry = (routes: Record<string, Route> = {}) => {
  const services = fakeServices();
  const registries = new Map<string, RegistryRecord>();
  const intercepts: Record<string, Intercept> = {};

  const add = (registryId: string, change: Partial<RegistryRecord> = {}) => {
    registries.set(registryId, {
      ...ROW,
      registryId,
      registryName: `alchemy-test-${registryId}`,
      password: REGISTRY_CANARY,
      organizationId: "org-1",
      ...change,
    });
  };

  const real: Record<string, (body: any, url: URL) => Reply> = {
    ...services.routes,
    "registry.one": (_body, url) => {
      const row = registries.get(url.searchParams.get("registryId") ?? "");
      if (row === undefined) return refusal("registry.one", 404, "Registry not found");
      const { password: _, ...rest } = row;
      return ok(rest);
    },
    "registry.all": () => ok([...registries.values()]),
  };

  const fake = recordingDokploy({ ...intercepted(real, () => intercepts), ...routes });
  const reset = () => {
    services.reset();
    registries.clear();
    fake.sent.length = 0;
    for (const key of Object.keys(intercepts)) delete intercepts[key];
  };
  return { ...fake, ...services, registries, intercepts, addRegistry: add, reset };
};

export type FakeRegistry = ReturnType<typeof fakeRegistry>;
