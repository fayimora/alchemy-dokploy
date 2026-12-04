#!/usr/bin/env bash
# Reinstall the test server in place and set Dokploy up again from scratch.
# Hetzner's rebuild keeps the server, its address, firewall and slot, so this
# works even when the location has no room for a new server. Everything on the
# disk is lost. Run test/bootstrap.ts afterwards (pnpm bootstrap).
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

[ -s "$SERVER_ID_FILE" ] || die "no test server recorded. Run infra/up.sh first."
server_id="$(cat "$SERVER_ID_FILE")"
name="$(hetzner_get "servers/$server_id" | jq -r '.server.name')"
[ "$name" = "$SERVER_NAME" ] || die "server $server_id is named $name, not $SERVER_NAME. Not rebuilding it."

if [ "${1:-}" != "--yes" ]; then
  die "this wipes $SERVER_NAME ($server_id). Run again with --yes."
fi

"$ROOT/infra/tunnel.sh" stop || true

echo "==> Rebuilding $SERVER_NAME ($server_id) from ubuntu-24.04"
action_id="$(printf 'Authorization: Bearer %s' "$HCLOUD_TOKEN" |
  curl -fsS --max-time 30 -H @- -H 'Content-Type: application/json' \
    -d '{"image":"ubuntu-24.04"}' "https://api.hetzner.cloud/v1/servers/$server_id/actions/rebuild" |
  jq -r '.action.id')"
[[ "$action_id" =~ ^[0-9]+$ ]] || die "Hetzner did not start the rebuild"

for _ in $(seq 1 120); do
  status="$(hetzner_get "actions/$action_id" | jq -r '.action.status')"
  case "$status" in
    success) break ;;
    error) die "the rebuild failed" ;;
  esac
  sleep 5
done
[ "$status" = success ] || die "the rebuild did not finish in ten minutes"

# The rebuilt server has a new host key. up.sh trusts the key seen on first
# contact when the recorded server id differs, so forget the old id and key.
rm -f "$SERVER_ID_FILE" "$KNOWN_HOSTS" "$TUNNEL_SOCKET"
"$ROOT/infra/up.sh"
