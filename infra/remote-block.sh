#!/usr/bin/env bash
# Cut or restore SSH from the Dokploy panel host to the remote test server, by
# removing or restoring the panel's rule in the remote server's firewall. The
# server itself is not touched, and SSH from this machine stays open. Tests
# use it to see what Dokploy reports when it cannot reach the server.
#
#   infra/remote-block.sh block    # remove the panel's rule
#   infra/remote-block.sh restore  # put it back (infra/remote-up.sh does too)
#   infra/remote-block.sh status   # print whether the panel's rule is there
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

panel_host="$(server_host)"
action="${1:-status}"
case "$action" in
  block | restore)
    # Deploying the stack without a server would create one.
    [ -n "$(hetzner_get "servers?name=$REMOTE_NAME" | jq -r '.servers[0].id // empty')" ] ||
      die "$REMOTE_NAME does not exist. Run infra/remote-up.sh first."
    my_ip="$(my_ipv4)"
    if [ "$action" = block ]; then panel_cidr=""; else panel_cidr="$panel_host/32"; fi
    remote_stack deploy "$my_ip/32" "$panel_cidr"
    ;;
  status) ;;
  *) die "usage: infra/remote-block.sh block|restore|status" ;;
esac

server="$(firewalled_server "$REMOTE_NAME")"
if inbound_rules "$server" | grep -qxF "tcp 22 $panel_host/32"; then state=open; else state=blocked; fi
case "$action/$state" in
  block/open) die "the panel's rule is still in the firewall" ;;
  restore/blocked) die "the panel's rule is not back in the firewall" ;;
esac
echo "SSH from the panel host $panel_host to $REMOTE_NAME is $state."
