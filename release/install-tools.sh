#!/usr/bin/env bash
# Installs cosign at the exact version and SHA-256 pinned in release/toolchain.lock.json into
# the directory given (default: $RUNNER_TEMP/release-bin) and prints that directory.
set -Eeuo pipefail
lock="$(dirname "$0")/toolchain.lock.json"
dest="${1:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-bin}"
mkdir -p "$dest"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
for tool in $(jq -r '.tools | keys[]' "$lock"); do
  url="$(jq -r --arg t "$tool" '.tools[$t].url' "$lock")"
  sha="$(jq -r --arg t "$tool" '.tools[$t].sha256' "$lock")"
  curl --fail --silent --show-error --location --output "$work/$tool.download" "$url"
  actual="$(sha256sum "$work/$tool.download" | cut -d' ' -f1)"
  [ "$actual" = "$sha" ] || { echo "$tool: checksum mismatch (got $actual, expected $sha)" >&2; exit 1; }
  install -m 0755 "$work/$tool.download" "$dest/$tool"
done
echo "$dest"
