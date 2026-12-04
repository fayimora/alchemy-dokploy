#!/usr/bin/env bash
# Create the test server behind its firewall and install Dokploy on it.
# Safe to run again: every step checks what is already there.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

mkdir -p "$SERVER_DIR"
chmod 700 "$SERVER_DIR"
if [ ! -f "$SSH_KEY" ]; then
  ssh-keygen -q -t ed25519 -N "" -C "alchemy-dokploy test server" -f "$SSH_KEY"
fi

# Only this machine's address may reach the server.
my_ip="$(curl -4fsS --max-time 10 https://api.ipify.org)"
[[ "$my_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not find this machine's public IPv4 address"

echo "==> Deploying the server and its firewall (allowing $my_ip only)"
TEST_SERVER_SSH_PUBLIC_KEY="$(cat "$SSH_KEY.pub")" \
  TEST_SERVER_NAME="$SERVER_NAME" \
  TEST_SERVER_LOCATION="$SERVER_LOCATION" \
  TEST_SERVER_TYPE="$SERVER_TYPE" \
  TEST_SERVER_ALLOWED_CIDRS="$my_ip/32" \
  pnpm exec alchemy deploy infra/alchemy.run.ts --stage "$STAGE" --yes --no-input

server="$(hetzner_get "servers?name=$SERVER_NAME" | jq -c '.servers[0] // empty')"
[ -n "$server" ] || die "the server $SERVER_NAME was not found after the deploy"
server_id="$(jq -r '.id' <<<"$server")"
host="$(jq -r '.public_net.ipv4.ip' <<<"$server")"

# Refuse to go on unless a firewall is applied to the server.
applied="$(jq -r '[.public_net.firewalls[] | select(.status == "applied")] | length' <<<"$server")"
[ "$applied" -ge 1 ] || die "no firewall is applied to the server. Not installing anything."

# A new server gets a new host key. Trust the key seen on first contact, and
# only that key afterwards.
if [ "$(cat "$SERVER_ID_FILE" 2>/dev/null || true)" != "$server_id" ]; then
  rm -f "$KNOWN_HOSTS"
  echo "==> Waiting for SSH on $host"
  for _ in $(seq 1 60); do
    if ssh-keyscan -T 5 -t ed25519 "$host" 2>/dev/null >"$KNOWN_HOSTS.new" && [ -s "$KNOWN_HOSTS.new" ]; then
      break
    fi
    sleep 5
  done
  [ -s "$KNOWN_HOSTS.new" ] || die "the server did not answer on SSH"
  mv "$KNOWN_HOSTS.new" "$KNOWN_HOSTS"
  printf '%s\n' "$server_id" >"$SERVER_ID_FILE"
fi
printf '%s\n' "$host" >"$HOST_FILE"

echo "==> Waiting for the first boot to finish"
for _ in $(seq 1 30); do
  remote true 2>/dev/null && break
  sleep 5
done
remote 'cloud-init status --wait >/dev/null 2>&1 || true; cloud-init status'

echo "==> Installing Dokploy $DOKPLOY_VERSION"
remote 'bash -s' -- "$DOKPLOY_VERSION" "$INSTALLER_URL" "$INSTALLER_SHA256" <"$ROOT/infra/remote-install.sh"

echo "==> Checking that the panel is not reachable from outside"
if curl -sS -o /dev/null --max-time 8 "http://$host:3000/" 2>/dev/null; then
  die "port 3000 on $host answers from this machine. The firewall is not doing its job."
fi

echo "==> Waiting for Dokploy to answer on the server itself"
remote 'for i in $(seq 1 80); do curl -fsS -o /dev/null --max-time 5 http://127.0.0.1:3000/api/trpc/settings.health && exit 0; sleep 3; done; exit 1' ||
  die "Dokploy did not become healthy"

echo "Done. Server $server_id at $host. Open the tunnel with infra/tunnel.sh start."
