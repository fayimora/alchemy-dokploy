import * as Dokploy from "@distilled.cloud/dokploy";
import { Data, Effect, Redacted, Schema } from "effect";
import { mutation, query, whenNotFound, type ErrorRule } from "./operation.ts";

// AI providers of the caller's organization (`probes/fixtures/org-b/ai/`).
// No read returns the API key: `ai.one` masks it and `ai.getAll` leaves it
// out, and neither is decoded here. Create and update answer `[]`, not
// the row, so a created row is found in `getAll` by its name. Another
// organization's row answers 404 like a missing one. Nothing here calls
// the model (`getModels`, `testConnection`, `suggest`, `analyzeLogs`).

/** An AI provider row, without its key (`ai.one.json`). */
export const AiRow = Schema.Struct({
  aiId: Schema.String,
  name: Schema.String,
  apiUrl: Schema.String,
  model: Schema.String,
  isEnabled: Schema.Boolean,
});
export type AiRow = typeof AiRow.Type;

/** An entry of the organization's allowlist of AI provider URLs. */
export const AllowedProvider = Schema.Struct({ name: Schema.String, apiUrl: Schema.String });
export type AllowedProvider = typeof AllowedProvider.Type;

/** No AI provider with this id exists in the caller's organization. */
export class AiProviderNotFound extends Data.TaggedError("Dokploy.AiProviderNotFound")<{
  readonly aiId: string;
}> {
  override get message() {
    return `Dokploy has no AI provider ${this.aiId} in this organization.`;
  }
}

/** The organization's allowlist is not empty and does not hold the URL. */
export class AiProviderUrlNotAllowed extends Data.TaggedError("Dokploy.AiProviderUrlNotAllowed")<{
  readonly apiUrl: string;
}> {
  override get message() {
    return `The organization's list of allowed AI providers does not hold ${this.apiUrl}; add it to the list first.`;
  }
}

const missing = (aiId: string) =>
  whenNotFound(/^AI settings not found$/, () => new AiProviderNotFound({ aiId }));

const notAllowed =
  (apiUrl: string): ErrorRule<AiProviderUrlNotAllowed> =>
  (failure) =>
    failure._tag === "Forbidden" &&
    /^This API URL is not in your organization's allowed AI providers$/.test(failure.message)
      ? new AiProviderUrlNotAllowed({ apiUrl })
      : undefined;

/** The fields every AI write sends; the key is unwrapped only into the request. */
export interface AiFields {
  readonly name: string;
  readonly apiUrl: string;
  /** Empty is allowed. */
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
  readonly isEnabled: boolean;
}

const body = (fields: AiFields) => ({
  name: fields.name,
  apiUrl: fields.apiUrl,
  apiKey: Redacted.value(fields.apiKey),
  model: fields.model,
  isEnabled: fields.isEnabled,
});

/** Create an AI provider. Dokploy answers no id; names repeat. Sent once. */
export const create = (fields: AiFields) =>
  Dokploy.ai
    .createAi(body(fields))
    .pipe(mutation("ai.create", Schema.Unknown, notAllowed(fields.apiUrl)), Effect.asVoid);

/** Every AI provider of the caller's organization. */
export const getAll = () => Dokploy.ai.listAis({}).pipe(query("ai.getAll", Schema.Array(AiRow)));

/** Read one AI provider, without its key. */
export const one = (aiId: string) =>
  Dokploy.ai.getAi({ aiId }).pipe(query("ai.one", AiRow, missing(aiId)));

/**
 * Write every field of an AI provider. Dokploy runs the update as an insert
 * with `on conflict do update`, so a missing field fails with a 500 that
 * quotes the row; the key is always sent, never the mask. Sent once.
 */
export const update = (aiId: string, fields: AiFields) =>
  Dokploy.ai
    .updateAi({ aiId, ...body(fields) })
    .pipe(
      mutation("ai.update", Schema.Unknown, missing(aiId), notAllowed(fields.apiUrl)),
      Effect.asVoid,
    );

/** Delete an AI provider; nothing references one. Sent once. */
export const remove = (aiId: string) =>
  Dokploy.ai
    .deleteAi({ aiId })
    .pipe(mutation("ai.delete", Schema.Boolean, missing(aiId)), Effect.asVoid);

/** The organization's allowlist of AI provider URLs; empty allows every URL. */
export const getCustomProviders = () =>
  Dokploy.ai
    .getAiCustomProviders({})
    .pipe(query("ai.getCustomProviders", Schema.Array(AllowedProvider)));

/**
 * Replace the organization's allowlist whole; owner or admin only. `[]`
 * allows every URL. Answers the list as stored. Sent once.
 */
export const saveCustomProviders = (providers: ReadonlyArray<AllowedProvider>) =>
  Dokploy.ai
    .saveAiCustomProviders({
      providers: providers.map((entry) => ({ name: entry.name, apiUrl: entry.apiUrl })),
    })
    .pipe(mutation("ai.saveCustomProviders", Schema.Array(AllowedProvider)));
