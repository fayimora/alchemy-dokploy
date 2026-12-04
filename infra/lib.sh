# Shared settings for the test-server scripts. Source this file, do not run it.
# shellcheck shell=bash

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# Everything here is local to this machine and gitignored.
TEST_INSTANCE="${DOKPLOY_TEST_INSTANCE:-test}"
case "$TEST_INSTANCE" in
  # The usual test server.
  test) SERVER_DIR="$ROOT/.alchemy/test-server" PANEL_PORT=13000 TRAEFIK_PORT=13080 ;;
  # A second server for tests that can break an instance: panel, Traefik,
  # monitoring, server security.
  spare) SERVER_DIR="$ROOT/.alchemy/test-server-spare" PANEL_PORT=23000 TRAEFIK_PORT=23080 ;;
  *)
    printf 'error: DOKPLOY_TEST_INSTANCE must be test or spare, not %s\n' "$TEST_INSTANCE" >&2
    exit 1
    ;;
esac
SSH_KEY="$SERVER_DIR/id_ed25519"
KNOWN_HOSTS="$SERVER_DIR/known_hosts"
HOST_FILE="$SERVER_DIR/host"
SERVER_ID_FILE="$SERVER_DIR/server-id"
TUNNEL_SOCKET="$SERVER_DIR/tunnel.sock"

SERVER_NAME="dokploy-$TEST_INSTANCE"
STAGE="$TEST_INSTANCE"

# Hetzner location and server type. Set DOKPLOY_SERVER_LOCATION (fsn1, hel1)
# or DOKPLOY_SERVER_TYPE (cx43) when nbg1 has no capacity for cx33.
SERVER_LOCATION="${DOKPLOY_SERVER_LOCATION:-nbg1}"
SERVER_TYPE="${DOKPLOY_SERVER_TYPE:-cx33}"

# Port 3000 on this machine may be taken, so the tunnel uses another one.
TUNNEL_PORT="${DOKPLOY_TUNNEL_PORT:-$PANEL_PORT}"

# Traefik serves deployed apps on the server's port 80, which the firewall
# keeps closed, so the tunnel forwards it too.
TRAEFIK_TUNNEL_PORT="${DOKPLOY_TRAEFIK_TUNNEL_PORT:-$TRAEFIK_PORT}"

# Ports the live tests publish on the server. Each is forwarded under the
# same number, so a test reaches a published port at 127.0.0.1:<port>.
# The spare server forwards none, so both tunnels can be open at once.
if [ "$TEST_INSTANCE" = test ]; then
  TEST_PORTS=(30080 30081 30082 30083)
else
  TEST_PORTS=()
fi

# The Dokploy version to install, and the SHA-256 of the installer script that
# was read before it was first run. If dokploy.com serves a different script,
# the install stops until someone reads the new one and updates this value.
DOKPLOY_VERSION="v0.31.4"
INSTALLER_URL="https://dokploy.com/install.sh"
INSTALLER_SHA256="9793e1c3b1d7586064e4e513a092f7c4a6362cf16a6e00503286704fd5672bf1"

# ssh ignores the user's own config, agent and known hosts. It trusts only the
# host key recorded when the server was created.
SSH_OPTS=(
  -F /dev/null
  -i "$SSH_KEY"
  -o IdentitiesOnly=yes
  -o IdentityAgent=none
  -o UserKnownHostsFile="$KNOWN_HOSTS"
  -o GlobalKnownHostsFile=/dev/null
  -o StrictHostKeyChecking=yes
  -o BatchMode=yes
  -o ConnectTimeout=10
  -o ServerAliveInterval=30
)

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

server_host() {
  [ -s "$HOST_FILE" ] || die "no test server recorded. Run infra/up.sh first."
  cat "$HOST_FILE"
}

remote() {
  ssh "${SSH_OPTS[@]}" "root@$(server_host)" "$@"
}

# The Hetzner token is a 1Password reference in mise.local.toml. Run the whole
# script again under `op run`, which swaps the reference for the real value in
# that process only.
with_hetzner_token() {
  case "${HCLOUD_TOKEN:-}" in
    "") die "HCLOUD_TOKEN is not set. Run this through mise: mise exec -- $0" ;;
    op://*) exec op run -- "$0" "$@" ;;
  esac
}

# GET a Hetzner API path. The token goes to curl on stdin, never in arguments.
hetzner_get() {
  printf 'Authorization: Bearer %s' "$HCLOUD_TOKEN" |
    curl -fsS --max-time 20 -H @- "https://api.hetzner.cloud/v1/$1"
}
