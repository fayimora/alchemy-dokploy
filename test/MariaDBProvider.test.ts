import { MariaDB, MARIADB, MariaDBProvider } from "../src/MariaDB.ts";
import { databaseTest } from "./databaseProvider.ts";
import { mysqlProviderTests } from "./mysqlProviderTests.ts";

mysqlProviderTests(MARIADB, databaseTest("mariadb", MariaDB, MariaDBProvider()), {
  resource: MariaDB,
  id: (value) => ({ mariadbId: value }),
  createdId: "ma1",
  image: "mariadb:11.4.5",
  upgrade: "mariadb:11.4.7",
  rejectedUpgrades: [
    ["another release series", "mariadb:11.8.2", "series"],
    ["an older release series", "mariadb:10.11.10", "series"],
    ["another variant", "mariadb:11.4.7-noble", "variant"],
    ["a lower version", "mariadb:11.4.4", "downgrade"],
  ],
  invalidProps: [
    ["a floating tag", { image: "mariadb:11.4" }, "image"],
    ["Dokploy's default image", { image: "mariadb:6" }, "image"],
    ["a bare major version", { image: "mariadb:11" }, "image"],
    ["a version before 10.6", { image: "mariadb:10.5.27" }, "image"],
    [
      "a root host in the env",
      { env: { MARIADB_ROOT_HOST: "localhost" } },
      "env.MARIADB_ROOT_HOST",
    ],
    ["a MySQL alias in the env", { env: { MYSQL_ROOT_HOST: "localhost" } }, "env.MYSQL_ROOT_HOST"],
    [
      "an option file directory in the env",
      { env: { MARIADB_HOME: "/etc/alt" } },
      "env.MARIADB_HOME",
    ],
    [
      "a MySQL option file directory in the env",
      { env: { MYSQL_HOME: "/etc/alt" } },
      "env.MYSQL_HOME",
    ],
  ],
  optionKeys: ["MARIADB_HOME", "MYSQL_HOME"],
});
