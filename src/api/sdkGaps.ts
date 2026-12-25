// What Dokploy v0.32.0 takes and `@distilled.cloud/dokploy` 1.0.0-rc.25 does
// not list. Everything here still goes through the SDK's own request path,
// so its credentials, transport guards, error mapping and redaction hold.
// Remove an entry, and this file with the last one, once the SDK lists it:
//
// - `projectIds` of `notification.update*`.
// - `access` of `user.createApiKey`.

/**
 * `input` with fields the SDK's request type does not list yet. The SDK
 * sends every key of a mutation's input in its JSON body, listed or not, and
 * the tests of each caller check the body sent.
 */
export const withUnlisted = <T extends object>(input: T, unlisted: object): T => ({
  ...input,
  ...unlisted,
});
