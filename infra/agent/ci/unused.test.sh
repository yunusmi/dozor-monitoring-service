#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
gh() { echo "${tags:-}"; }
docker() {
  case "$mode" in
    existing) return 0 ;;
    chart) if [[ $4 == *charts/* ]]; then return 0; fi ;;
    denied) echo 'unauthorized'; return 1 ;;
  esac
  echo 'manifest unknown'
  return 1
}
export -f gh docker
export mode=missing
bash unused.sh 1.0.0
reject() {
  if bash unused.sh 1.0.0 2>/dev/null; then echo 'unexpected permission to publish' >&2; exit 1; fi
}
tags=agent-v1.0.0 reject
mode=existing reject
mode=chart reject
mode=denied reject
