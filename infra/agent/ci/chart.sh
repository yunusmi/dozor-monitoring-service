#!/usr/bin/env bash
set -euo pipefail
chart=infra/agent/helm
base=(--set 'allowCidrs[0]=10.0.0.0/8' --set token.existingSecret=agent-test)
reject() {
  local error=$1 output
  shift
  if output=$(helm template test "$chart" "$@" 2>&1); then
    echo "expected rejection: $error" >&2
    exit 1
  fi
  [[ $output == *"$error"* ]] || { echo "$output" >&2; exit 1; }
}
render() {
  helm template test "$chart" "$@" | kubeconform -strict -summary -kubernetes-version 1.33.0
}
helm lint "$chart" --strict "${base[@]}" --set region=ru
reject 'allowCidrs is required' --set region=ru --set token.existingSecret=test
reject 'set region' "${base[@]}"
reject 'exactly one' "${base[@]}" --set region=ru --set url=https://app.dozor.run
reject 'set token' --set 'allowCidrs[0]=10.0.0.0/8' --set region=ru
reject 'only one of token' "${base[@]}" --set region=ru --set token.value=fixture
render "${base[@]}" --set region=eu
render "${base[@]}" --set url=https://app.dozor.run --set ca.existingSecret=ca-test --set networkPolicy.enabled=true
render --set 'allowCidrs[0]=10.0.0.0/8' --set region=ru --set token.value=fixture
