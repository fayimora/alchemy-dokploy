import * as API from "@distilled.cloud/core/api";
import * as S from "@distilled.cloud/core/schema-lite";
import { DokployServiceErrors } from "@distilled.cloud/dokploy/Errors";
import {
  DokployProtocol,
  type DokployOpContext,
  type DokployOpError,
} from "@distilled.cloud/dokploy/Protocol";
import * as Retry from "@distilled.cloud/dokploy/Retry";
import * as T from "@distilled.cloud/dokploy/Traits";

// What Dokploy v0.32.3 takes and `@distilled.cloud/dokploy` 1.0.0-rc.25 does
// not list. Everything here still goes through the SDK's own request path,
// so its credentials, transport guards, error mapping and redaction hold.
// Remove an entry, and this file with the last one, once the SDK lists it:
//
// - `projectIds` of `notification.update*`.
// - `access` of `user.createApiKey`.
// - The workload id of `schedule.create` and `schedule.update`. The SDK lists
//   `applicationId` and `composeId`, and no database's id.
// - The operation `previewDeployment.create`. With it goes the dependency on
//   `@distilled.cloud/core`, which must stay at the SDK's own version.

/**
 * `input` with fields the SDK's request type does not list yet. The SDK
 * sends every key of a mutation's input in its JSON body, listed or not, and
 * the tests of each caller check the body sent.
 */
export const withUnlisted = <T extends object>(input: T, unlisted: object): T => ({
  ...input,
  ...unlisted,
});

interface CreatePreviewDeploymentRequest {
  readonly applicationId: string;
  readonly branch?: string;
  readonly tag?: string;
}

/** `previewDeployment.create`, made as the SDK makes its own operations. */
export const createPreviewDeployment: API.OperationMethod<
  CreatePreviewDeploymentRequest,
  unknown,
  DokployOpError,
  DokployOpContext
> = /*@__PURE__*/ API.make(() => ({
  input: S.Struct({
    applicationId: S.String,
    branch: S.optional(S.String),
    tag: S.optional(S.String),
  }).pipe(
    T.Http({ method: "POST", uri: "/previewDeployment.create", code: 200 }),
  ) as S.Schema<CreatePreviewDeploymentRequest>,
  output: S.Unknown.pipe(T.RawResponseRoot()) as S.Schema<unknown>,
  errors: [],
  serviceErrors: DokployServiceErrors,
  protocol: DokployProtocol,
  retry: Retry.Retry,
  span: "CreatePreviewDeployment",
}));
