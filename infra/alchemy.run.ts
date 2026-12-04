import * as Hetzner from "@alchemy.run/hetzner";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * The disposable Hetzner server that hosts the test Dokploy instance.
 *
 * Deploy it with `infra/up.sh`, which supplies the variables below. The
 * firewall is attached in the same request that creates the server, so the
 * server is never reachable without it.
 */
export default Alchemy.Stack(
  "DokployTestServer",
  {
    providers: Hetzner.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const publicKey = yield* Config.String("TEST_SERVER_SSH_PUBLIC_KEY");
    const name = yield* Config.String("TEST_SERVER_NAME").pipe(Config.withDefault("dokploy-test"));
    const location = yield* Config.String("TEST_SERVER_LOCATION").pipe(Config.withDefault("nbg1"));
    const serverType = yield* Config.String("TEST_SERVER_TYPE").pipe(Config.withDefault("cx33"));
    const allowedCidrs = (yield* Config.String("TEST_SERVER_ALLOWED_CIDRS"))
      .split(",")
      .map((cidr) => cidr.trim())
      .filter((cidr) => cidr !== "");

    const key = yield* Hetzner.SshKey("OperatorKey", { publicKey });

    // Dokploy's installer publishes its panel on port 3000 on every interface
    // over plain HTTP, and the first signup becomes the owner. Port 3000 is
    // never opened here. The panel is reached through an SSH tunnel.
    const firewall = yield* Hetzner.Firewall("Firewall", {
      rules: ["22", "80", "443"].map((port) => ({
        description: `tcp ${port} from the operator only`,
        direction: "in" as const,
        protocol: "tcp" as const,
        port,
        sourceIps: allowedCidrs,
      })),
    });

    const server = yield* Hetzner.Server("Server", {
      name,
      serverType,
      image: "ubuntu-24.04",
      location,
      sshKeys: [key],
      firewalls: [firewall],
    });

    return {
      serverId: server.id,
      name: server.name,
      ipv4: server.ipv4,
    };
  }),
);
