import { expect } from "@effect/vitest";
import { Effect } from "effect";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as UserApi from "../../src/api/user.ts";
import { apiClients } from "../../src/Providers.ts";
import { liveTest } from "./helpers.ts";
import { secondOrganization } from "./orgFixtures.ts";

const { test } = liveTest({ providers: apiClients() });

test.provider("makes a second organization with a key bound to it, and removes both", () =>
  Effect.gen(function* () {
    const suite = yield* UserApi.scope();
    const keysBefore = (yield* UserApi.apiKeys()).map((key) => key.id);

    const second = yield* Effect.scoped(
      Effect.gen(function* () {
        const second = yield* secondOrganization;
        expect(second.organizationId).not.toBe(suite.organizationId);
        const acting = yield* UserApi.scope().pipe(Effect.provide(second.clients));
        expect(acting).toMatchObject({
          organizationId: second.organizationId,
          userId: suite.userId,
          role: "owner",
        });
        const listed = yield* OrganizationApi.all();
        expect(listed.map((row) => row.id)).toContain(second.organizationId);
        return second;
      }),
    );

    const listed = yield* OrganizationApi.all();
    expect(listed.map((row) => row.id)).not.toContain(second.organizationId);
    const keysAfter = (yield* UserApi.apiKeys()).map((key) => key.id);
    expect(keysAfter).not.toContain(second.apiKeyId);
    expect(keysAfter).toEqual(keysBefore);
    expect(yield* UserApi.scope()).toEqual(suite);
    expect(yield* UserApi.get()).toEqual({
      organizationId: suite.organizationId,
      role: suite.role,
    });
  }),
);
