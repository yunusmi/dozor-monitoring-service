#!/usr/bin/env bash
# Ephemeral Ed25519 key. The signed release manifest authenticates the public key.
set -euo pipefail
version=${1:?version}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]]
dir=$(mktemp -d)
trap 'rm -f "$dir/key"; rmdir "$dir"' EXIT
mkdir release
openssl genpkey -algorithm ed25519 -out "$dir/key"
openssl pkey -in "$dir/key" -pubout -out release/dozor-release.pub.pem
DOZOR_SIGNING_KEY_FILE="$dir/key" node --experimental-strip-types apps/agent/build/package.ts --version "$version" --out release
name="dozor-agent-$version.cjs"
node --experimental-strip-types apps/agent/build/verify.ts "release/$name" --pubkey release/dozor-release.pub.pem
(
  cd release
  sha256sum --check "$name.sha256"
  base64 -d "$name.sig" > signature.bin
  openssl pkeyutl -verify -pubin -inkey dozor-release.pub.pem -rawin -in "$name" -sigfile signature.bin
  rm signature.bin
  sha256sum "$name" "$name.sig" "$name.sha256" dozor-release.pub.pem > SHA256SUMS
)
helm package infra/agent/helm --version "$version" --app-version "$version" -d release
docker build --build-arg "VERSION=$version" -t "dozor-agent:$version" -f infra/agent/Dockerfile release
docker run --network none --read-only --cap-drop ALL --rm "dozor-agent:$version" --help >/dev/null
