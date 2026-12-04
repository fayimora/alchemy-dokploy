/**
 * Which disposable test instance this process targets. `test` is the default;
 * `spare` is a second server for tests that can break an instance (panel,
 * Traefik, monitoring, server security). `DOKPLOY_TEST_INSTANCE` chooses.
 */
const INSTANCES = {
  test: { panelPort: 13000, traefikPort: 13080 },
  spare: { panelPort: 23000, traefikPort: 23080 },
} as const;

export type TestInstanceName = keyof typeof INSTANCES;

const isInstance = (name: string): name is TestInstanceName => Object.hasOwn(INSTANCES, name);

/** The instance named by `name`, with the local paths and ports it uses. */
export const testInstance = (name: string = process.env.DOKPLOY_TEST_INSTANCE ?? "test") => {
  if (!isInstance(name)) {
    throw new Error(
      `DOKPLOY_TEST_INSTANCE is ${JSON.stringify(name)}; it must be one of ${Object.keys(INSTANCES).join(", ")}.`,
    );
  }
  return {
    name,
    ...INSTANCES[name],
    targetRecordPath: `.alchemy/dokploy-${name}-target.json`,
    remoteRecordPath: `.alchemy/dokploy-${name}-remote.json`,
    adminPath: `.alchemy/dokploy-${name}-admin.json`,
    serverDir: name === "test" ? ".alchemy/test-server" : `.alchemy/test-server-${name}`,
    miseLocal: name === "test" ? "mise.local.toml" : `mise.${name}.local.toml`,
  };
};
