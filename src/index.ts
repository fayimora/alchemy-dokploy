// The Dokploy provider for Alchemy.
export * from "./AuthProvider.ts";
export * from "./Credentials.ts";
export * from "./Environment.ts";
export * from "./Project.ts";
export * from "./ProjectTag.ts";
export * from "./Providers.ts";
export * from "./Tag.ts";
export {
  NotFoundOrNotPermitted,
  RequestFailed,
  UnexpectedResponse,
  type ApiError,
} from "./api/errors.ts";
export {
  DefaultEnvironmentProtected,
  EnvironmentNameReserved,
  EnvironmentNotEmpty,
  EnvironmentNotFound,
} from "./api/environment.ts";
export { ProjectNotFound } from "./api/project.ts";
export { TagAlreadyAssigned, TagNameTaken, TagNotFound } from "./api/tag.ts";
export { InvalidEnvKey, UnrepresentableEnvValue, type EnvMap } from "./internal/Env.ts";
export { ObjectGone } from "./internal/Gone.ts";
export {
  TESTED_DOKPLOY_VERSIONS,
  TargetMismatch,
  UntestedDokployVersion,
  type TargetPart,
  type TargetStamp,
} from "./internal/Target.ts";
