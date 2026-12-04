#!/usr/bin/env bash
# Open, close or check the SSH tunnel to the remote test server. Its Traefik,
# which serves the apps deployed there, is then at http://127.0.0.1:33080 on
# this machine, and the ports the remote tests publish (REMOTE_TEST_PORTS in
# lib.sh) are forwarded under the same numbers.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[ -s "$REMOTE_RECORD" ] || die "no remote test server recorded. Run infra/remote-up.sh first."
host="$(jq -er '.address' "$REMOTE_RECORD")"
running() { ssh "${REMOTE_SSH_OPTS[@]}" -S "$REMOTE_TUNNEL_SOCKET" -O check "root@$host" 2>/dev/null; }

case "${1:-status}" in
  start)
    if running; then
      echo "The remote tunnel is already open on 127.0.0.1:$REMOTE_TRAEFIK_PORT."
    else
      rm -f "$REMOTE_TUNNEL_SOCKET"
      test_forwards=()
      for port in "${REMOTE_TEST_PORTS[@]}"; do test_forwards+=(-L "127.0.0.1:$port:127.0.0.1:$port"); done
      ssh "${REMOTE_SSH_OPTS[@]}" -fN -M -S "$REMOTE_TUNNEL_SOCKET" -o ExitOnForwardFailure=yes \
        -L "127.0.0.1:$REMOTE_TRAEFIK_PORT:127.0.0.1:80" "${test_forwards[@]}" "root@$host"
      echo "The remote tunnel is open: Traefik on 127.0.0.1:$REMOTE_TRAEFIK_PORT, test ports ${REMOTE_TEST_PORTS[*]}."
    fi
    ;;
  stop)
    if running; then
      ssh "${REMOTE_SSH_OPTS[@]}" -S "$REMOTE_TUNNEL_SOCKET" -O exit "root@$host" 2>/dev/null
      echo "The remote tunnel is closed."
    else
      echo "The remote tunnel is not open."
    fi
    ;;
  status)
    if running; then
      echo "The remote tunnel is open on 127.0.0.1:$REMOTE_TRAEFIK_PORT."
    else
      echo "The remote tunnel is not open."
      exit 1
    fi
    ;;
  *) die "usage: infra/remote-tunnel.sh start|stop|status" ;;
esac
