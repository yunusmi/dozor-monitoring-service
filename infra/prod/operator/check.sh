#!/bin/sh
# Non-mutating: do not use a valid operator credential here. The malformed probe never touches the registry.
set -eu
cd "$(dirname "$0")/.."
binding=$(./dozor.sh compose port admin 8080)
case "$binding" in
  127.0.0.1:*) port=${binding#127.0.0.1:} ;;
  *) echo 'admin must be published only on 127.0.0.1' >&2; exit 1 ;;
esac
case "$port" in ''|*[!0-9]*) echo 'expected one loopback port' >&2; exit 1 ;; esac
./dozor.sh compose exec -T api node -e "require('node:fs').accessSync('/app/dist/operator.cjs')"
for service in web admin; do
  ./dozor.sh compose exec -T "$service" node --input-type=module - "$service" <<'JS'
import assert from 'node:assert/strict';
const admin = process.argv[2] === 'admin';
const probe = async (path, headers = {}) => {
  const res = await fetch('http://127.0.0.1:8080' + path, { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  await res.body?.cancel();
  return res.status;
};
if (admin) assert.equal(await probe('/'), 200, 'admin SPA');
const path = '/api/admin/v1/health';
assert.equal(await probe(path), 404, 'anonymous operator request');
assert.equal(await probe(path, { authorization: 'Bearer dz_op_invalid' }), admin ? 401 : 404, 'private operator proxy');
JS
done
echo "Operator panel on 127.0.0.1:$port. Private and public ingress checks passed."
