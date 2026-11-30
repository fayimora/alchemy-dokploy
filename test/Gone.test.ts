import { describe, expect, it } from "@effect/vitest";
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts";
import { Effect } from "effect";
import {
  AbsenceNotConfirmed,
  confirmedExists,
  existsNow,
  ObjectGone,
} from "../src/internal/Gone.ts";

describe("ObjectGone", () => {
  it.each(["application", "domain", "postgres"] as const)(
    "names a gone %s and how to recover",
    (object) => {
      const replaceable = new ObjectGone({ object, id: "x1", replaceable: true });
      const pinned = new ObjectGone({ object, id: "x1", replaceable: false });
      expect(replaceable.message).toBe(
        `Dokploy ${object} x1, which the state records, no longer exists. Deploy again: the plan then replaces it with a new ${object}.`,
      );
      expect(pinned.message).toContain(`declare another ${object} by id`);
      expect(new AbsenceNotConfirmed({ object, id: "x1" }).message).toContain(
        `reported ${object} x1 as missing`,
      );
    },
  );
});

describe("existence", () => {
  it.effect("reads again after a removal, where the planning answer stays fixed", () =>
    Effect.gen(function* () {
      let present = true;
      const found = Effect.sync(() => present);
      const listed = Effect.sync(() => present);
      const target = { origin: "https://dokploy.invalid", organizationId: "o" };
      const planned = confirmedExists("postgres", target, "p1", found, listed);
      const now = existsNow("postgres", "p1", found, listed);
      expect([yield* planned, yield* now]).toEqual([true, true]);
      present = false;
      expect([yield* planned, yield* now]).toEqual([true, false]);
    }).pipe(Effect.provideService(Artifacts, makeScopedArtifacts(createArtifactStore(), "Res"))),
  );

  it.effect("refuses absence that a listing contradicts, read now", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        existsNow("redis", "r1", Effect.succeed(false), Effect.succeed(true)),
      );
      expect(error).toMatchObject({ _tag: "Dokploy.AbsenceNotConfirmed", object: "redis" });
    }),
  );
});
