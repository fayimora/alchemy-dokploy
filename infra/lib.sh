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

# The Dokploy version to install, the one release the provider supports, and
# the SHA-256 of the installer script that was read before it was first run. If dokploy.com serves a different script,
# the install stops until someone reads the new one and updates this value.
DOKPLOY_VERSION="v0.32.3"
INSTALLER_URL="https://dokploy.com/install.sh"
INSTALLER_SHA256="03f7cfb2e445f474b22add2df3564cb2f177d4f01fcec1a3a9575b679c803a3a"

# ssh ignores the user's own config, agent and known hosts. It trusts only the
# host key recorded when the server was created.
SSH_BASE_OPTS=(
  -F /dev/null
  -o IdentitiesOnly=yes
  -o IdentityAgent=none
  -o GlobalKnownHostsFile=/dev/null
  -o StrictHostKeyChecking=yes
  -o BatchMode=yes
  -o ConnectTimeout=10
  -o ServerAliveInterval=30
)
SSH_OPTS=("${SSH_BASE_OPTS[@]}" -i "$SSH_KEY" -o UserKnownHostsFile="$KNOWN_HOSTS")

# The remote test server: a bare VM that the test instance registers and sets
# up over SSH, so that tests can deploy to a server other than the panel host.
# It has its own operator key, and a second key pair that Dokploy connects with.
REMOTE_DIR="$SERVER_DIR/remote"
REMOTE_SSH_KEY="$REMOTE_DIR/id_ed25519"
REMOTE_DOKPLOY_KEY="$REMOTE_DIR/dokploy_ed25519"
REMOTE_KNOWN_HOSTS="$REMOTE_DIR/known_hosts"
REMOTE_TUNNEL_SOCKET="$REMOTE_DIR/tunnel.sock"
REMOTE_SSH_OPTS=("${SSH_BASE_OPTS[@]}" -i "$REMOTE_SSH_KEY" -o UserKnownHostsFile="$REMOTE_KNOWN_HOSTS")
# What test/guard.ts checks before a remote test. It holds no key.
REMOTE_RECORD="$ROOT/.alchemy/dokploy-$TEST_INSTANCE-remote.json"
# The panel's record, written by test/bootstrap.ts.
TARGET_RECORD="$ROOT/.alchemy/dokploy-$TEST_INSTANCE-target.json"
REMOTE_NAME="dokploy-$TEST_INSTANCE-remote"
# Set DOKPLOY_REMOTE_LOCATION or DOKPLOY_REMOTE_SERVER_TYPE when nbg1 has no
# capacity for cx23. An existing server keeps its own.
REMOTE_LOCATION="${DOKPLOY_REMOTE_LOCATION:-nbg1}"
REMOTE_TYPE="${DOKPLOY_REMOTE_SERVER_TYPE:-cx23}"
# The remote tunnel forwards the server's Traefik to this port, and the ports
# the remote tests publish under their own numbers.
REMOTE_TRAEFIK_PORT=33080
REMOTE_TEST_PORTS=(33081 33082)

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

# This machine's public IPv4 address.
my_ipv4() {
  local ip
  ip="$(curl -4fsS --max-time 10 https://api.ipify.org)"
  [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not find this machine's public IPv4 address"
  printf '%s\n' "$ip"
}

# The Hetzner server named $1, as one line of JSON. Stops unless a firewall is
# applied to it.
firewalled_server() {
  local server applied
  server="$(hetzner_get "servers?name=$1" | jq -c '.servers[0] // empty')"
  [ -n "$server" ] || die "the server $1 was not found"
  applied="$(jq -r '[.public_net.firewalls[] | select(.status == "applied")] | length' <<<"$server")"
  [ "$applied" -ge 1 ] || die "no firewall is applied to $1. Not going on."
  printf '%s\n' "$server"
}

# Trust the host key that $1 offers on first contact, and only that key
# afterwards: it is written to the known hosts file $2.
pin_host_key() {
  rm -f "$2"
  echo "==> Waiting for SSH on $1"
  for _ in $(seq 1 60); do
    if ssh-keyscan -T 5 -t ed25519 "$1" 2>/dev/null >"$2.new" && [ -s "$2.new" ]; then
      break
    fi
    sleep 5
  done
  [ -s "$2.new" ] || die "$1 did not answer on SSH"
  mv "$2.new" "$2"
}

# Reinstall the Hetzner server with id $1 from Ubuntu 24.04 and wait for it.
# Hetzner keeps the server, its address, firewall and slot.
hetzner_rebuild() {
  local action_id status
  action_id="$(printf 'Authorization: Bearer %s' "$HCLOUD_TOKEN" |
    curl -fsS --max-time 30 -H @- -H 'Content-Type: application/json' \
      -d '{"image":"ubuntu-24.04"}' "https://api.hetzner.cloud/v1/servers/$1/actions/rebuild" |
    jq -r '.action.id')"
  [[ "$action_id" =~ ^[0-9]+$ ]] || die "Hetzner did not start the rebuild"
  for _ in $(seq 1 120); do
    status="$(hetzner_get "actions/$action_id" | jq -r '.action.status')"
    case "$status" in
      success) return 0 ;;
      error) die "the rebuild failed" ;;
    esac
    sleep 5
  done
  die "the rebuild did not finish in ten minutes"
}

# Run `alchemy $1` (deploy or destroy) on the remote server's stack. The
# firewall lets SSH in from the CIDR $2, and from the CIDR $3 unless it is
# empty. An existing server keeps its location and type, because changing
# either would replace it.
remote_stack() {
  local location="$REMOTE_LOCATION" server_type="$REMOTE_TYPE" existing
  existing="$(hetzner_get "servers?name=$REMOTE_NAME" | jq -c '.servers[0] // empty')"
  if [ -n "$existing" ]; then
    location="$(jq -r '.location.name // .datacenter.location.name' <<<"$existing")"
    server_type="$(jq -r '.server_type.name' <<<"$existing")"
    if [ "$location/$server_type" != "$REMOTE_LOCATION/$REMOTE_TYPE" ]; then
      echo "$REMOTE_NAME keeps its location $location and type $server_type. Delete it to change them."
    fi
  fi
  # The stack reads every value while it loads, even to destroy.
  # It writes to a pipe of its own: a test runs these scripts with a socket as
  # their output, which alchemy shuts down for all of them when it exits.
  REMOTE_OPERATOR_PUBLIC_KEY="$(cat "$REMOTE_SSH_KEY.pub" 2>/dev/null || echo unused)" \
    REMOTE_DOKPLOY_PUBLIC_KEY="$(cat "$REMOTE_DOKPLOY_KEY.pub" 2>/dev/null || echo unused)" \
    REMOTE_SERVER_NAME="$REMOTE_NAME" \
    REMOTE_SERVER_LOCATION="$location" \
    REMOTE_SERVER_TYPE="$server_type" \
    REMOTE_OPERATOR_CIDR="$2" \
    REMOTE_PANEL_CIDR="$3" \
    pnpm exec alchemy "$1" infra/remote.run.ts --stage "$STAGE" --yes --no-input 2>&1 | cat
}

# The inbound rules of the firewalls applied to the server JSON $1, one line
# per source: protocol, port and CIDR.
inbound_rules() {
  local id
  for id in $(jq -r '.public_net.firewalls[] | select(.status == "applied") | .id' <<<"$1"); do
    hetzner_get "firewalls/$id" |
      jq -r '.firewall.rules[] | select(.direction == "in") | "\(.protocol) \(.port // "any") \(.source_ips[])"'
  done
}
