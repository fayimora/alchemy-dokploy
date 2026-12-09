import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";
import { checkNukeOrigin } from "../src/internal/NukeOrigin.ts";
import type { TargetStamp } from "../src/internal/Target.ts";

const stamp: TargetStamp = { origin: "https://dokploy.test", organizationId: "org-1" };

const withEnv = (env: Record<string, string>) =>
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env }));

describe("checkNukeOrigin", () => {
  it.effect("accepts the origin the credentials reach", () =>
    checkNukeOrigin(stamp).pipe(withEnv({ DOKPLOY_NUKE_ORIGIN: "https://dokploy.test/" })),
  );

  it.effect.each([
    ["unset", {}],
    ["different", { DOKPLOY_NUKE_ORIGIN: "https://other.test" }],
  ] as const)("names the reached origin when %s", ([reason, env]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(checkNukeOrigin(stamp).pipe(withEnv(env)));
      expect(error).toMatchObject({ reason, origin: "https://dokploy.test" });
      expect(error.message).toContain("https://dokploy.test");
      expect(error.message).not.toContain("origin of DOKPLOY_URL");
    }),
  );
});
