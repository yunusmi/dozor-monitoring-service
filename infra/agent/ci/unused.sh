#!/usr/bin/env bash
# Refuse to replace an already signed image or a partially published release.
set -euo pipefail
version=${1:?version}
tags=$(gh release list --limit 1000 --json tagName --jq '.[].tagName')
if grep -Fxq "agent-v$version" <<< "$tags"; then
  echo 'Agent release already exists' >&2
  exit 1
fi
for image in ghcr.io/yunusmi/dozor-agent ghcr.io/yunusmi/charts/dozor-agent; do
  if result=$(docker buildx imagetools inspect "$image:$version" 2>&1); then
    echo "$image:$version already exists" >&2
    exit 1
  fi
  case "$result" in
    *"$image:$version: not found"*|*"404 Not Found"*|*"MANIFEST_UNKNOWN"*|*"manifest unknown"*) ;;
    *) echo "Cannot confirm availability of $image:$version" >&2; exit 1 ;;
  esac
done
