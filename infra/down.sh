#!/usr/bin/env bash
# Delete the test server, its firewall and its SSH key. Billing stops here.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

if [ -s "$HOST_FILE" ]; then
  "$ROOT/infra/tunnel.sh" stop || true
fi

# The stack still reads these two values while it loads, even to destroy.
TEST_SERVER_SSH_PUBLIC_KEY="$(cat "$SSH_KEY.pub" 2>/dev/null || echo unused)" \
  TEST_SERVER_NAME="$SERVER_NAME" \
  TEST_SERVER_LOCATION="$SERVER_LOCATION" \
  TEST_SERVER_TYPE="$SERVER_TYPE" \
  TEST_SERVER_ALLOWED_CIDRS="127.0.0.1/32" \
  pnpm exec alchemy destroy infra/alchemy.run.ts --stage "$STAGE" --yes --no-input

rm -f "$HOST_FILE" "$SERVER_ID_FILE" "$KNOWN_HOSTS" "$TUNNEL_SOCKET"
echo "Done. The server is gone. The Dokploy values in mise.local.toml no longer point at anything."
