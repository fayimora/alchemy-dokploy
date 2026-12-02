import { expect } from "@effect/vitest";
import * as Provider from "alchemy/Provider";
import { Effect, Layer, Redacted } from "effect";
import * as RegistryApi from "../../src/api/registry.ts";
import { Project } from "../../src/Project.ts";
import { providers } from "../../src/Providers.ts";
import { Registry, RegistryProvider } from "../../src/Registry.ts";
import { guardResolvedCredentials, liveTest, TEST_PREFIX } from "./helpers.ts";
import {
  awaitRegistry,
  createRegistryRow,
  REGISTRY_URL,
  REGISTRY_USER,
  registryPassword,
  registryRequest,
  RegistryService,
  removeRegistryRow,
  removeRegistryVolumes,
} from "./registry.ts";

const { test } = liveTest({ providers: Layer.provideMerge(RegistryProvider(), providers()) });

const IMAGE_PREFIX = `${TEST_PREFIX}images`;

test.provider(
  "looks up a registry row without its password, and an unknown id as undefined",
  (stack) =>
    Effect.gen(function* () {
      yield* guardResolvedCredentials;
      const password = registryPassword();
      const left: { registryId?: string; volumes: ReadonlyArray<string> } = { volumes: [] };
      const service = Effect.gen(function* () {
        const project = yield* Project("RegistryProject", {
          name: `${TEST_PREFIX}registry-project`,
        });
        return yield* RegistryService(project.defaultEnvironmentId, password);
      });
      yield* Effect.gen(function* () {
        const deployed = yield* stack.deploy(service);
        left.volumes = deployed.volumes;
        yield* awaitRegistry(password);
        expect((yield* registryRequest("")).status).toBe(401);

        const row = yield* createRegistryRow(password, IMAGE_PREFIX);
        left.registryId = row.registryId;
        const { registry } = yield* stack.deploy(
          Effect.gen(function* () {
            yield* service;
            return { registry: Registry.lookup({ registryId: row.registryId }) };
          }),
        );
        expect(registry).toEqual({
          registryId: row.registryId,
          name: row.registryName,
          type: "cloud",
          url: REGISTRY_URL,
          username: REGISTRY_USER,
          imagePrefix: IMAGE_PREFIX,
          target: expect.objectContaining({ organizationId: row.organizationId }),
        });
        expect(JSON.stringify(registry)).not.toContain(Redacted.value(password));

        const lookup = (registryId: string) =>
          Effect.flatMap(Provider.findProvider(Registry), (provider) =>
            provider.lookup!({ registryId }),
          );
        expect(yield* lookup(`${TEST_PREFIX}no-such-registry`)).toBeUndefined();

        yield* removeRegistryRow(row.registryId);
        expect(yield* lookup(row.registryId)).toBeUndefined();
        const gone = yield* Effect.flip(RegistryApi.one(row.registryId));
        expect(gone._tag).toBe("Dokploy.RegistryNotFound");
        yield* stack.destroy();
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            if (left.registryId !== undefined) {
              yield* removeRegistryRow(left.registryId).pipe(Effect.ignore);
            }
            yield* stack.destroy().pipe(Effect.ignore);
            yield* removeRegistryVolumes(left.volumes);
          }),
        ),
      );
    }),
  { timeout: 600_000 },
);
