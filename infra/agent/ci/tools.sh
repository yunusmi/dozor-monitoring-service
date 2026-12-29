#!/usr/bin/env bash
# Linux amd64, ephemeral GitHub runner. Verify downloads before extraction.
set -euo pipefail
bin="${RUNNER_TEMP:?}/agent-tools"
mkdir -p "$bin"
cd "$bin"
download() {
  curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum --check
}
download https://get.helm.sh/helm-v3.19.4-linux-amd64.tar.gz helm.tgz 759c656fbd9c11e6a47784ecbeac6ad1eb16a9e76d202e51163ab78504848862
tar -xzf helm.tgz --strip-components=1 linux-amd64/helm
download https://github.com/yannh/kubeconform/releases/download/v0.8.0/kubeconform-linux-amd64.tar.gz schemas.tgz 9bc2bffbf71f261128533edaf912153948b7ff238f9a531ae6d34466ec287883
tar -xzf schemas.tgz kubeconform
if [[ ${1:-} == release ]]; then
  download https://github.com/sigstore/cosign/releases/download/v3.1.7/cosign-linux-amd64 cosign 51c91de4d1a42872db0067b48518175e8cb08f6c1d53c21bdc8cb1c552f53afe
  chmod +x cosign
fi
echo "$bin" >> "$GITHUB_PATH"
