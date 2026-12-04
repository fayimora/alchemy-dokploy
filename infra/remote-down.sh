#!/usr/bin/env bash
# Delete the remote test server, its firewall and its two SSH keys. Billing
# stops here. First it removes Dokploy's registrations of the server, and it
# refuses while Dokploy still holds an application, Compose project or
# database row on it, because those rows would point at nothing.
#
#   infra/remote-down.sh          # refuse while workload rows remain
#   infra/remote-down.sh --force  # delete the VM anyway and list the rows left behind
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

force=false
case "${1:-}" in
  "") ;;
  --force) force=true ;;
  *) die "usage: infra/remote-down.sh [--force]" ;;
esac

host="$(hetzner_get "servers?name=$REMOTE_NAME" | jq -r '.servers[0].public_net.ipv4.ip // empty')"
if [ -z "$host" ] && [ -s "$REMOTE_RECORD" ]; then
  host="$(jq -r '.address // empty' "$REMOTE_RECORD")"
fi

if [ -n "$host" ]; then
  echo "==> Removing Dokploy's registrations of $host"
  if ! node infra/remote-unregister.ts "$host" "$REMOTE_DOKPLOY_KEY.pub"; then
    $force || die "nothing was deleted. Remove the rows above first, or run again with --force to delete the VM anyway."
    echo "warning: deleting the VM anyway. The rows above stay in Dokploy and point at nothing." >&2
  fi
fi

if [ -s "$REMOTE_RECORD" ]; then
  "$ROOT/infra/remote-tunnel.sh" stop || true
fi

remote_stack destroy "127.0.0.1/32" ""

rm -f "$REMOTE_RECORD" "$REMOTE_KNOWN_HOSTS" "$REMOTE_TUNNEL_SOCKET"
echo "Done. The remote test server is gone."
