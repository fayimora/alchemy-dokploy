import * as DokployOrganization from "@distilled.cloud/dokploy/organization";
import { Effect, Schema } from "effect";
import { mutation, whenNotFound } from "../../src/api/operation.ts";
import * as OrganizationApi from "../../src/api/organization.ts";
import * as UserApi from "../../src/api/user.ts";

// `organization.delete` has no function in the API layer, and no resource
// deletes an organization; tests remove the ones they made, which hold
// nothing.

/**
 * The ids of the organizations and API keys a fixture made and still
 * uses, such as a second organization kept for a whole file: the leftover
 * sweep leaves them, and the fixture removes them when it is done.
 */
export const fixturesInUse = new Set<string>();

/**
 * Delete an organization a test made, unless it is the one the suite's key
 * acts in, read before the request: that fails with
 * `OrganizationIsCredentialScope` and sends nothing. One already gone is
 * not an error.
 */
export const deleteOrganization = (organizationId: string) =>
  Effect.gen(function* () {
    yield* OrganizationApi.refuseScopeOrganization(organizationId, yield* UserApi.scope());
    yield* DokployOrganization.deleteOrganization({ organizationId }).pipe(
      mutation(
        "organization.delete",
        Schema.Unknown,
        whenNotFound(
          /^Organization not found$/,
          () => new OrganizationApi.OrganizationNotFound({ organizationId }),
        ),
      ),
      Effect.catchTag("Dokploy.OrganizationNotFound", () => Effect.void),
    );
  });
