#!/bin/sh
# Redis of the production server: TLS only (no plain port), a password, noeviction (a full Redis refuses writes, it never drops keys),
# AOF. The password goes into a config file in the container's tmpfs, never onto the command line.
set -eu
if [ -z "${REDIS_PASSWORD:-}" ]; then
  echo "redis: REDIS_PASSWORD is not set" >&2
  exit 1
fi
umask 077
conf=/tmp/redis.conf
printf 'requirepass "%s"\n' "$REDIS_PASSWORD" >"$conf"
exec redis-server "$conf" \
  --port 0 --tls-port 6379 \
  --tls-cert-file /certs/server/server.crt --tls-key-file /certs/server/server.key --tls-ca-cert-file /certs/ca/ca.crt \
  --tls-auth-clients no --tls-protocols "TLSv1.2 TLSv1.3" \
  --maxmemory "${REDIS_MAXMEMORY:-256mb}" --maxmemory-policy noeviction \
  --appendonly yes --dir /data
