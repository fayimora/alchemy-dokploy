import { MySQL, MYSQL, MySQLProvider } from "../src/MySQL.ts";
import { databaseTest } from "./databaseProvider.ts";
import { mysqlProviderTests } from "./mysqlProviderTests.ts";

mysqlProviderTests(MYSQL, databaseTest("mysql", MySQL, MySQLProvider()), {
  resource: MySQL,
  id: (value) => ({ mysqlId: value }),
  createdId: "my1",
  image: "mysql:8.4.3",
  upgrade: "mysql:8.4.7",
  rejectedUpgrades: [
    ["another release series", "mysql:9.1.0", "series"],
    ["an older release series", "mysql:8.0.40", "series"],
    ["another variant", "mysql:8.4.7-oracle", "variant"],
    ["a lower version", "mysql:8.4.2", "downgrade"],
  ],
  invalidProps: [
    ["a floating tag", { image: "mysql:8.4" }, "image"],
    ["a bare major version", { image: "mysql:8" }, "image"],
    ["a version before 8.0", { image: "mysql:5.7.44" }, "image"],
    ["a user of 33 characters", { databaseUser: "a".repeat(33) }, "databaseUser"],
    ["a root host in the env", { env: { MYSQL_ROOT_HOST: "localhost" } }, "env.MYSQL_ROOT_HOST"],
    ["an option file directory in the env", { env: { MYSQL_HOME: "/etc/alt" } }, "env.MYSQL_HOME"],
  ],
  optionKeys: ["MYSQL_HOME"],
});
