#!/bin/sh
# Linux, Docker Compose v2. Read infra/install/README.md before running.
set -eu
umask 077
# The public script and archive do not grant access to the private image registry.
printf '%s\n' 'Dozor rc4 requires GHCR read access to ghcr.io/yunusmi/dozor-* images. Sign in with docker login ghcr.io before installation.' >&2
version=v0.1.0-rc4
digest=a5fb72d412d029f991dac37c558cd46a5d76f8bfd3a57735290faa7780bd862e
root=${DOZOR_INSTALL_DIR:-"$HOME/dozor"}
die() { printf '%s\n' "$1" >&2; exit 1; }
case "$root" in /*) ;; *) die 'Use an absolute DOZOR_INSTALL_DIR.' ;; esac
for tool in curl sha256sum tar openssl docker mktemp; do
  command -v "$tool" >/dev/null || die "Missing $tool"
done
docker compose version >/dev/null 2>&1 || die 'Docker Compose v2 required.'
[ ! -L "$root" ] || die 'Refusing a symbolic link.'
mkdir -p "$root"
cd "$root"
mkdir .install-lock 2>/dev/null || die 'Installation locked. Check for another installer.'
tmp=
cleanup() {
  if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
  rmdir .install-lock
}
trap cleanup 0
trap 'exit 1' HUP INT TERM
tmp=$(mktemp -d ./.install.XXXXXXXX)
[ ! -L infra ] && [ ! -L infra/prod ] || die 'Refusing linked installation.'
if [ ! -d infra/prod ]; then
  [ ! -e infra ] || die 'Choose a new directory.'
  curl --proto '=https' --proto-redir '=https' -fsSL "https://get.dozor.run/releases/$version.tar" -o "$tmp/release.tar"
  printf '%s  %s\n' "$digest" "$tmp/release.tar" | sha256sum -c - >/dev/null || die 'Release checksum mismatch.'
  # The archive has verified, public bind mounts read by non-root containers. Keep secrets at 0600 below.
  (umask 022; tar -xf "$tmp/release.tar" -C "$tmp")
  dir=$tmp/infra/prod
  chmod 700 "$dir/dozor.sh"
  printf '%s\n' "$version" > "$dir/.installed-version"
  # Write directly inside the private staging directory. Never source user configuration.
  (
    set -eu
    printf 'DOZOR_VERSION=%s\nDOZOR_IMAGE_PREFIX=ghcr.io/yunusmi/dozor-\n' "$version"
    for role in PG_SUPERUSER PG_OWNER PG_APP PG_SYSTEM PG_OPERATOR REDIS RABBITMQ_ADMIN RABBITMQ_API RABBITMQ_WORKER; do
      value=$(openssl rand -hex 32)
      [ "${#value}" -eq 64 ] || exit 1
      printf 'DOZOR_%s_PASSWORD=%s\n' "$role" "$value"
    done
    key=$(openssl rand -base64 32)
    [ "${#key}" -eq 44 ] || exit 1
    printf 'ENCRYPTION_KEY=k1:active:%s\n' "$key"
    cat <<'CONFIG'
DOZOR_BIND=127.0.0.1
WORKER_LOCATIONS=fra
WORKER_NOTIFIER=on
NOTIFIER_EMAIL=off
NOTIFIER_WEBHOOK=on
NOTIFIER_TELEGRAM=off
CLOUD_PROBE_DENY_CIDRS=
PUBLIC_URL=
MAIL_FROM=
SMTP_URL=
CONFIG
  ) > "$dir/environment"
  chmod 600 "$dir/environment"
  mv "$tmp/infra" infra
fi
prod=infra/prod
[ -f "$prod/.installed-version" ] && [ "$(cat "$prod/.installed-version")" = "$version" ] || die 'Existing installation differs. Follow the upgrade guide.'
file=$prod/environment
[ -f "$file" ] && [ ! -L "$file" ] || die 'Missing or linked environment. Restore the original.'
chmod 600 "$file"
grep -Fxq "DOZOR_VERSION=$version" "$file" || die 'Version changed. Follow the upgrade guide.'
for field in CLOUD_PROBE_DENY_CIDRS PUBLIC_URL MAIL_FROM SMTP_URL; do
  grep -Eq "^$field=.+$" "$file" || die "Fill $field in $root/$file, prepare the backup directory and run again."
done
[ -d "$prod/backups" ] && [ ! -L "$prod/backups" ] || die 'Prepare infra/prod/backups (owner 70:70, mode 0700) first.'
unset DOZOR_ENV_FILE DOZOR_PROJECT
for step in check pull up smoke; do
  "$prod/dozor.sh" "$step" </dev/null >/dev/null 2>&1 || die "Failed at dozor.sh $step. Inspect locally; never share configuration."
done
printf 'Dozor %s is running. Keep a secure backup of %s/%s.\n' "$version" "$root" "$file"
