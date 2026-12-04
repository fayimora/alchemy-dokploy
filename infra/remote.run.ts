import * as Hetzner from "@alchemy.run/hetzner";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

/**
 * The disposable Hetzner server that the remote tests deploy to: a bare
 * Ubuntu VM that the test Dokploy instance registers and sets up over SSH.
 *
 * Deploy it with `infra/remote-up.sh`, which supplies the variables below.
 * The firewall is attached in the same request that creates the server, and
 * it lets in SSH only: from this machine, and from the panel host unless
 * `REMOTE_PANEL_CIDR` is empty (`infra/remote-block.sh`).
 */
export default Alchemy.Stack(
  "DokployTestRemote",
  {
    providers: Hetzner.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const operatorPublicKey = yield* Config.String("REMOTE_OPERATOR_PUBLIC_KEY");
    const dokployPublicKey = yield* Config.String("REMOTE_DOKPLOY_PUBLIC_KEY");
    const name = yield* Config.String("REMOTE_SERVER_NAME");
    const location = yield* Config.String("REMOTE_SERVER_LOCATION").pipe(
      Config.withDefault("nbg1"),
    );
    const serverType = yield* Config.String("REMOTE_SERVER_TYPE").pipe(Config.withDefault("cx23"));
    const operatorCidr = yield* Config.String("REMOTE_OPERATOR_CIDR");
    const panelCidr = yield* Config.String("REMOTE_PANEL_CIDR").pipe(Config.withDefault(""));

    // Both keys are authorized for root at creation: the operator's for the
    // infra scripts, and the one Dokploy connects with.
    const operatorKey = yield* Hetzner.SshKey("OperatorKey", { publicKey: operatorPublicKey });
    const dokployKey = yield* Hetzner.SshKey("DokployKey", { publicKey: dokployPublicKey });

    const ssh = (description: string, cidr: string) => ({
      description,
      direction: "in" as const,
      protocol: "tcp" as const,
      port: "22",
      sourceIps: [cidr],
    });
    const firewall = yield* Hetzner.Firewall("Firewall", {
      rules: [
        ssh("ssh from the operator", operatorCidr),
        ...(panelCidr === "" ? [] : [ssh("ssh from the Dokploy panel host", panelCidr)]),
      ],
    });

    const server = yield* Hetzner.Server("Server", {
      name,
      serverType,
      image: "ubuntu-24.04",
      location,
      sshKeys: [operatorKey, dokployKey],
      firewalls: [firewall],
    });

    return {
      serverId: server.id,
      name: server.name,
      ipv4: server.ipv4,
    };
  }),
);
