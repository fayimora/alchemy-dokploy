import * as Dokploy from "@distilled.cloud/dokploy";
import { Schema } from "effect";
import { missingApplication } from "./application.ts";
import { query } from "./operation.ts";
import { RedirectRow } from "./redirect.ts";
import { SecurityRow } from "./security.ts";

/**
 * The redirect and BasicAuth rows of an application, as `application.one`
 * lists them; nothing else of the application is kept, and each password
 * is decoded straight into `Redacted`. Fixtures:
 * `extras/application.one.with-redirect.json`,
 * `extras/application.one.with-security.json`.
 */
export const ApplicationMiddlewares = Schema.Struct({
  redirects: Schema.Array(RedirectRow),
  security: Schema.Array(SecurityRow),
});
export type ApplicationMiddlewares = typeof ApplicationMiddlewares.Type;

/** The redirect and BasicAuth rows of an application, or `ApplicationNotFound`. */
export const middlewaresOf = (applicationId: string) =>
  Dokploy.application
    .getApplication({ applicationId })
    .pipe(query("application.one", ApplicationMiddlewares, missingApplication(applicationId)));
