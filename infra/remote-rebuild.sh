#!/usr/bin/env bash
# Reinstall the remote test server in place, back to a bare Ubuntu VM.
# Hetzner's rebuild keeps the server, its address, firewall and slot. Docker,
# Swarm, Traefik and every workload on its disk are lost, while Dokploy's row
# for the server stays and has to be set up again.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

[ -s "$REMOTE_RECORD" ] || die "no remote test server recorded. Run infra/remote-up.sh first."
server_id="$(jq -er '.hetznerServerId' "$REMOTE_RECORD")"
name="$(hetzner_get "servers/$server_id" | jq -r '.server.name')"
[ "$name" = "$REMOTE_NAME" ] || die "server $server_id is named $name, not $REMOTE_NAME. Not rebuilding it."

if [ "${1:-}" != "--yes" ]; then
  die "this wipes $REMOTE_NAME ($server_id). Run again with --yes."
fi

"$ROOT/infra/remote-tunnel.sh" stop || true

echo "==> Rebuilding $REMOTE_NAME ($server_id) from ubuntu-24.04"
hetzner_rebuild "$server_id"

# The rebuilt server has a new host key and no Swarm. Forget the key, so
# remote-up.sh trusts the one seen on first contact, and the Swarm node id, so
# the guard refuses the server until it is set up again.
rm -f "$REMOTE_KNOWN_HOSTS" "$REMOTE_TUNNEL_SOCKET"
jq 'del(.nodeId)' "$REMOTE_RECORD" >"$REMOTE_RECORD.new"
chmod 600 "$REMOTE_RECORD.new"
mv "$REMOTE_RECORD.new" "$REMOTE_RECORD"
"$ROOT/infra/remote-up.sh"
