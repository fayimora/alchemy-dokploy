#!/usr/bin/env bash
# Keep one labelled Docker volume on the remote test server. Dokploy lists a
# server's volumes over SSH and answers an empty list when that read fails,
# so the live tests count a remote volume listing as answered only when it
# shows this volume. A freshly set-up server has no volume of its own.
set -euo pipefail
source "$(dirname "$0")/lib.sh"

host="$(jq -r '.address // empty' "$REMOTE_RECORD" 2>/dev/null || true)"
[ -n "$host" ] || die "no remote record at $REMOTE_RECORD. Run infra/remote-up.sh first."

ssh "${REMOTE_SSH_OPTS[@]}" "root@$host" '
  command -v docker >/dev/null || { echo "Docker is not installed yet; set the server up for Dokploy, then run this again." >&2; exit 3; }
  docker volume inspect alchemy-test-volume-witness >/dev/null 2>&1 ||
    docker volume create --label alchemy-dokploy.test-witness=true alchemy-test-volume-witness >/dev/null
  docker volume inspect --format "{{index .Labels \"alchemy-dokploy.test-witness\"}}" alchemy-test-volume-witness
' | grep -qx true || die "the witness volume on $REMOTE_NAME is missing or lacks its label"
echo "The witness volume alchemy-test-volume-witness is on $REMOTE_NAME."
