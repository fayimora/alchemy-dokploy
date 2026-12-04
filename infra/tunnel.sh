#!/usr/bin/env bash
# Open, close or check the SSH tunnel to the Dokploy panel.
# The panel is then at http://127.0.0.1:13000 on this machine, and Traefik,
# which serves deployed apps, at http://127.0.0.1:13080 (23000 and 23080 for
# the spare server, DOKPLOY_TEST_INSTANCE=spare). The ports the live
# tests publish (TEST_PORTS in lib.sh) are forwarded under the same numbers.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

host="$(server_host)"
running() { ssh "${SSH_OPTS[@]}" -S "$TUNNEL_SOCKET" -O check "root@$host" 2>/dev/null; }

case "${1:-status}" in
  start)
    if running; then
      echo "The tunnel is already open on 127.0.0.1:$TUNNEL_PORT."
    else
      rm -f "$TUNNEL_SOCKET"
      test_forwards=()
      for port in "${TEST_PORTS[@]}"; do test_forwards+=(-L "127.0.0.1:$port:127.0.0.1:$port"); done
      ssh "${SSH_OPTS[@]}" -fN -M -S "$TUNNEL_SOCKET" -o ExitOnForwardFailure=yes \
        -L "127.0.0.1:$TUNNEL_PORT:127.0.0.1:3000" \
        -L "127.0.0.1:$TRAEFIK_TUNNEL_PORT:127.0.0.1:80" "${test_forwards[@]}" "root@$host"
      echo "The tunnel is open on 127.0.0.1:$TUNNEL_PORT, and Traefik on 127.0.0.1:$TRAEFIK_TUNNEL_PORT."
    fi
    ;;
  stop)
    if running; then
      ssh "${SSH_OPTS[@]}" -S "$TUNNEL_SOCKET" -O exit "root@$host" 2>/dev/null
      echo "The tunnel is closed."
    else
      echo "The tunnel is not open."
    fi
    ;;
  status)
    if running; then
      echo "The tunnel is open on 127.0.0.1:$TUNNEL_PORT."
    else
      echo "The tunnel is not open."
      exit 1
    fi
    ;;
  *) die "usage: infra/tunnel.sh start|stop|status" ;;
esac
