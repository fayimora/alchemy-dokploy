import * as Contributions from "alchemy/Contributions";

/**
 * What this package gives the alchemy CLI outside a stack. The CLI finds it
 * through `alchemy.contributes` in package.json.
 *
 * `name` is the subcommand in `alchemy provider dokploy`. There is no auth
 * provider yet.
 */
export default Contributions.make({
  name: "dokploy",
});
