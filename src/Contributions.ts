import * as Contributions from "alchemy/Contributions";

/**
 * What this package gives the alchemy CLI outside a stack. The CLI finds it
 * through `alchemy.contributes` in package.json.
 *
 * `name` is the subcommand in `alchemy provider dokploy`. `auth` registers
 * the Dokploy auth provider, so `alchemy profile` can store a Dokploy URL
 * and API key; it loads only when used.
 */
export default Contributions.make({
  name: "dokploy",
  auth: Contributions.lazy(
    () => import("./AuthProvider.ts"),
    (module) => module.DokployAuth,
  ),
});
