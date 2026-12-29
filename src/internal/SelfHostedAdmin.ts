import { Effect } from "effect";
import * as UserApi from "../api/user.ts";
import type { TargetStamp } from "./Target.ts";

/**
 * Fail with `unsupported` unless the target is self-hosted and the API key
 * is an owner's or an admin's.
 */
export const requireSelfHostedAdmin = Effect.fn(function* <E>(
  stamp: TargetStamp,
  unsupported: (reason: "cloud" | "role") => E,
) {
  if (stamp.instanceId === undefined) return yield* Effect.fail(unsupported("cloud"));
  const { role } = yield* UserApi.get();
  if (role !== "owner" && role !== "admin") return yield* Effect.fail(unsupported("role"));
});
