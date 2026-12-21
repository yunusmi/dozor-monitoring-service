#!/bin/sh
# One-shot job `certs` (compose.yml): a private CA and the server certificates of postgres, redis and rabbitmq for TLS inside the
# compose network. The apps reach every backend that is not 127.0.0.1 with TLS and a verified certificate (apps/api/src/app/config.ts,
# apps/worker/src/config.ts), so the subject alternative name of each certificate is its compose service name.
#
#   /ca     (volume `ca`, this job only)   ca.key, ca.crt
#   /certs  (volume `certs`)               ca/ca.crt (read by everybody), <service>/server.{crt,key} (owned by the service's user)
#
# Idempotent: existing files are kept. A missing or broken server certificate, one that expires within RENEW_DAYS, or one not signed by
# the current CA is made again (then restart that service: README.md, "Сертификаты"). Keys never leave the volumes.
set -eu
umask 077
CA_DAYS=3650
SERVER_DAYS=3600
RENEW_DAYS=60
CA=/ca
OUT=/certs

mkdir -p "$CA" "$OUT/ca"
if [ ! -s "$CA/ca.key" ] || [ ! -s "$CA/ca.crt" ]; then
  echo "certs: new private CA"
  openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -sha256 -days "$CA_DAYS" \
    -subj "/CN=Dozor internal CA" -keyout "$CA/ca.key" -out "$CA/ca.crt" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
fi
cp "$CA/ca.crt" "$OUT/ca/ca.crt"
chmod 0755 "$OUT" "$OUT/ca"
chmod 0644 "$OUT/ca/ca.crt"

# <service> <uid> <gid>: the user the service runs as in its image (postgres 70:70 alpine, redis 999:1000 alpine, rabbitmq 999:999).
issue() {
  name=$1
  dir="$OUT/$name"
  mkdir -p "$dir"
  if [ -s "$dir/server.key" ] && [ -s "$dir/server.crt" ] \
    && openssl verify -CAfile "$CA/ca.crt" "$dir/server.crt" >/dev/null 2>&1 \
    && openssl x509 -in "$dir/server.crt" -noout -checkend $((RENEW_DAYS * 86400)) >/dev/null 2>&1; then
    echo "certs: $name kept"
  else
    echo "certs: $name issued"
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -sha256 -subj "/CN=$name" \
      -keyout "$dir/server.key" -out "$dir/server.csr" 2>/dev/null
    printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:%s\n' "$name" >"$dir/ext.cnf"
    openssl x509 -req -in "$dir/server.csr" -CA "$CA/ca.crt" -CAkey "$CA/ca.key" -CAcreateserial -days "$SERVER_DAYS" -sha256 \
      -extfile "$dir/ext.cnf" -out "$dir/server.crt" 2>/dev/null
    rm -f "$dir/server.csr" "$dir/ext.cnf"
  fi
  chown -R "$2:$3" "$dir"
  chmod 0700 "$dir"
  chmod 0600 "$dir/server.key"
  chmod 0644 "$dir/server.crt"
}

issue postgres 70 70
issue redis 999 1000
issue rabbitmq 999 999
echo "certs: CA valid until $(openssl x509 -in "$CA/ca.crt" -noout -enddate | cut -d= -f2)"
