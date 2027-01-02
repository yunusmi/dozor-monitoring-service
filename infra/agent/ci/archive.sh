#!/usr/bin/env bash
# Linux archives for the install without Docker: the signed agent file plus the official Node.js build, so the server needs no
# Node. Run after package.sh; writes release/dozor-agent-<version>-linux-{x64,arm64}.tar.gz and adds them to release/SHA256SUMS.
# The Node downloads are verified against the SHA-256 of https://nodejs.org/dist/v<node>/SHASUMS256.txt, copied here on purpose
# (refresh together with .nvmrc; apps/agent/build/chart.test.ts keeps the two versions equal).
set -euo pipefail
version=${1:?version}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
node_version=26.15.1
declare -A node_sha256=(
  [x64]=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
  [arm64]=47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420
)
agent="release/dozor-agent-$version.cjs"
test -f "$agent"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# Reproducible tar: fixed order, owner and time (the commit time).
epoch=${SOURCE_DATE_EPOCH:-$(git log -1 --format=%ct)}
for arch in x64 arm64; do
  node="node-v$node_version-linux-$arch"
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "https://nodejs.org/dist/v$node_version/$node.tar.xz" -o "$tmp/$node.tar.xz"
  printf '%s  %s\n' "${node_sha256[$arch]}" "$tmp/$node.tar.xz" | sha256sum --check --quiet
  name="dozor-agent-$version-linux-$arch"
  dir="$tmp/$name"
  mkdir -p "$dir/node/bin"
  tar -xJf "$tmp/$node.tar.xz" -C "$tmp" "$node/bin/node" "$node/LICENSE"
  mv "$tmp/$node/bin/node" "$dir/node/bin/node"
  mv "$tmp/$node/LICENSE" "$dir/node/LICENSE"
  cp "$agent" "$dir/dozor-agent.cjs"
  cp LICENSE "$dir/LICENSE"
  # The entry point: the bundled Node runs the agent file next to it (written literally, hence the single quotes).
  # shellcheck disable=SC2016
  printf '%s\n' '#!/bin/sh' 'here=$(dirname "$(readlink -f "$0")")' 'exec "$here/node/bin/node" "$here/dozor-agent.cjs" "$@"' > "$dir/dozor-agent"
  chmod 755 "$dir/dozor-agent" "$dir/node/bin/node" "$dir/dozor-agent.cjs"
  chmod 644 "$dir/LICENSE" "$dir/node/LICENSE"
  tar --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$epoch" -C "$tmp" -cf - "$name" | gzip -n > "release/$name.tar.gz"
done
# The runner is amd64: the x64 archive must start and report the release version (arm64 is run in the arm64 job).
tar -xzf "release/dozor-agent-$version-linux-x64.tar.gz" -C "$tmp"
test "$("$tmp/dozor-agent-$version-linux-x64/dozor-agent" --version)" = "$version"
(cd release && sha256sum "dozor-agent-$version-linux-x64.tar.gz" "dozor-agent-$version-linux-arm64.tar.gz" >> SHA256SUMS)
