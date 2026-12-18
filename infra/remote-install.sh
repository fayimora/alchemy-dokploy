#!/usr/bin/env bash
# Runs on the test server, as root. Installs Dokploy with the official
# installer, but only if the script matches the checksum that was reviewed.
set -euo pipefail

version="$1"
url="$2"
expected="$3"

if image="$(docker service inspect dokploy --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null)"; then
  if [[ "${image%@*}" != *":$version" ]]; then
    echo "error: installed Dokploy image does not match $version. Leaving it unchanged." >&2
    exit 1
  fi
  echo "Dokploy $version is already installed."
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

curl -fsSL --max-time 60 -o "$work/install.sh" "$url"
actual="$(sha256sum "$work/install.sh" | cut -d' ' -f1)"
if [ "$actual" != "$expected" ]; then
  echo "error: the installer has changed since it was reviewed." >&2
  echo "  expected $expected" >&2
  echo "  got      $actual" >&2
  exit 1
fi

DOKPLOY_VERSION="$version" sh "$work/install.sh"
