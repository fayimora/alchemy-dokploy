#!/usr/bin/env bash
# Create the remote test server behind its firewall: a bare Ubuntu VM with no
# Dokploy on it, which the test instance registers and sets up over SSH.
# Safe to run again: an existing server is kept, and its firewall is set back
# to SSH from this machine and the panel host.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
with_hetzner_token "$@"
cd "$ROOT"

panel_host="$(server_host)"
[[ "$panel_host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "the panel host's address $panel_host is not an IPv4 address"
[ -s "$TARGET_RECORD" ] || die "no target record at $TARGET_RECORD. Run pnpm bootstrap first."
origin="$(jq -er '.origin' "$TARGET_RECORD")"
organization="$(jq -er '.organizationId' "$TARGET_RECORD")"

existing="$(hetzner_get "servers?name=$REMOTE_NAME" | jq -r '.servers[0].created // empty')"
if [ -n "$existing" ]; then
  hours=$((($(date +%s) - $(date -d "$existing" +%s)) / 3600))
  echo "==> $REMOTE_NAME already exists. It was created $hours hours ago and is billed until infra/remote-down.sh deletes it."
fi

mkdir -p "$REMOTE_DIR"
chmod 700 "$REMOTE_DIR"
for key in "$REMOTE_SSH_KEY" "$REMOTE_DOKPLOY_KEY"; do
  if [ ! -f "$key" ]; then
    ssh-keygen -q -t ed25519 -N "" -C "alchemy-dokploy remote test server" -f "$key"
  fi
  chmod 600 "$key"
done

my_ip="$(my_ipv4)"
echo "==> Deploying $REMOTE_NAME and its firewall (SSH from $my_ip and the panel host $panel_host only)"
remote_stack deploy "$my_ip/32" "$panel_host/32"

# Refuse to go on unless the firewall lets in SSH from these two addresses and
# nothing else.
server="$(firewalled_server "$REMOTE_NAME")"
expected="$(printf 'tcp 22 %s/32\n' "$my_ip" "$panel_host" | sort -u)"
[ "$(inbound_rules "$server" | sort -u)" = "$expected" ] ||
  die "the firewall on $REMOTE_NAME does not let in exactly SSH from $my_ip and $panel_host. Not going on."
server_id="$(jq -r '.id' <<<"$server")"
host="$(jq -r '.public_net.ipv4.ip' <<<"$server")"
created="$(jq -r '.created' <<<"$server")"
[[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "$REMOTE_NAME has no public IPv4 address"
[ "$host" != "$panel_host" ] || die "$REMOTE_NAME has the panel host's address $host. Not recording it."

# A new server, or a rebuilt one, gets a new host key. Trust the key seen on
# first contact, and only that key afterwards.
recorded_id="$(jq -r '.hetznerServerId // empty' "$REMOTE_RECORD" 2>/dev/null || true)"
if [ "$recorded_id" != "$server_id" ] || [ ! -s "$REMOTE_KNOWN_HOSTS" ]; then
  pin_host_key "$host" "$REMOTE_KNOWN_HOSTS"
fi

remote_vm() {
  ssh "${REMOTE_SSH_OPTS[@]}" "root@$host" "$@"
}

echo "==> Waiting for the first boot to finish"
for _ in $(seq 1 30); do
  remote_vm true 2>/dev/null && break
  sleep 5
done
remote_vm 'cloud-init status --wait >/dev/null 2>&1 || true; cloud-init status'

echo "==> Checking that the Dokploy key can log in"
ssh "${SSH_BASE_OPTS[@]}" -i "$REMOTE_DOKPLOY_KEY" -o UserKnownHostsFile="$REMOTE_KNOWN_HOSTS" "root@$host" true ||
  die "the Dokploy key cannot log in to $host"

# The Dokploy server id and Swarm node id are kept while they still describe
# this server and this panel.
fingerprint="$(ssh-keygen -l -E sha256 -f "$REMOTE_KNOWN_HOSTS" | awk '{ print $2 }')"
previous="$(cat "$REMOTE_RECORD" 2>/dev/null || echo '{}')"
umask 077
jq -n \
  --argjson previous "$previous" \
  --arg origin "$origin" \
  --arg organization "$organization" \
  --argjson server_id "$server_id" \
  --arg host "$host" \
  --arg fingerprint "$fingerprint" \
  --arg created "$created" \
  '{
    origin: $origin,
    organizationId: $organization,
    hetznerServerId: $server_id,
    address: $host,
    sshHostKeyFingerprint: $fingerprint,
    createdAt: $created
  }
  + (if [$previous.origin, $previous.organizationId, $previous.hetznerServerId, $previous.address]
        == [$origin, $organization, $server_id, $host]
     then $previous | {serverId, nodeId} | with_entries(select(.value != null))
     else {} end)' >"$REMOTE_RECORD.new"
mv "$REMOTE_RECORD.new" "$REMOTE_RECORD"

if remote_vm 'command -v docker' >/dev/null 2>&1; then
  echo "==> Keeping the witness volume the live tests read"
  bash "$(dirname "$0")/remote-witness.sh"
fi

echo "Done. $REMOTE_NAME ($server_id) at $host, recorded in $REMOTE_RECORD."
echo "Open its tunnel with infra/remote-tunnel.sh start. Delete it with infra/remote-down.sh when the session ends."
