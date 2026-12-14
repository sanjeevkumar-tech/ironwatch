#!/bin/sh
# PostgreSQL backups for Webyne IronWatch, run by the "db-backup" compose service.
# Writes custom-format dumps (restore with pg_restore) and prunes old ones.
#   One-off backup:  docker compose run --rm -e BACKUP_ONCE=1 db-backup
#
# The dumps hold every BMC password (encrypted with ENCRYPTION_KEY, which sits in .env next to them),
# so (IW-AUD-028):
#  - files and the folder are private to the owner of the backup folder (on the VPS the deploy user,
#    who copies and restores them; it has no sudo), mode 0600/0700, nobody else on the host reads them;
#  - with BACKUP_AGE_RECIPIENT set (an age public key, "age1..."), each dump is encrypted with it and
#    written as .dump.age. The private key never comes to the server: keep it off-site, decrypt with
#    "age -d -i key.txt file.dump.age > file.dump" before a restore. If encryption is asked for and
#    fails, the backup fails: it is never written unencrypted instead.
set -eu
umask 077

INTERVAL_HOURS="${BACKUP_INTERVAL_HOURS:-24}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
DIR="${BACKUP_DIR:-/backups}"
HOST="${PGHOST:-postgres}"
RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
export PGPASSWORD="$POSTGRES_PASSWORD"

# The dumps belong to whoever owns the backup folder (the deploy user on the VPS), readable by nobody
# else. Dumps written before this change were world-readable and owned by root.
OWNER=$(stat -c '%u:%g' "$DIR")
chmod 700 "$DIR" 2>/dev/null || true
find "$DIR" -maxdepth 1 -type f -name 'nexusbmc-*' -exec chown "$OWNER" {} + -exec chmod 600 {} + 2>/dev/null || true

if [ -n "$RECIPIENT" ]; then
  case "$RECIPIENT" in
    age1*) ;;
    *) echo "[backup] BACKUP_AGE_RECIPIENT is not an age public key (age1...)" >&2; exit 1 ;;
  esac
  if ! command -v age >/dev/null 2>&1; then
    apk add --no-cache -q age >/dev/null 2>&1 || { echo "[backup] cannot install age; refusing to write unencrypted backups" >&2; exit 1; }
  fi
  echo "[backup] dumps are encrypted for $(echo "$RECIPIENT" | cut -c1-16)..."
fi

backup() {
  stamp=$(date +%Y%m%d-%H%M%S)
  if [ -n "$RECIPIENT" ]; then ext=dump.age; else ext=dump; fi
  tmp="$DIR/.nexusbmc-$stamp.$ext.partial"
  out="$DIR/nexusbmc-$stamp.$ext"
  ok=1
  if [ -n "$RECIPIENT" ]; then
    # pipefail is not in POSIX sh: the dump's own exit status is kept in a file
    status_file="$DIR/.nexusbmc-$stamp.status"
    if { if pg_dump -h "$HOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z 6; then echo 0 > "$status_file"; else echo 1 > "$status_file"; fi; } \
      | age -r "$RECIPIENT" -o "$tmp"; then
      if [ "$(cat "$status_file" 2>/dev/null)" = "0" ]; then ok=0; fi
    fi
    rm -f "$status_file"
  elif pg_dump -h "$HOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -Z 6 -f "$tmp"; then
    ok=0
  fi
  if [ "$ok" -eq 0 ]; then
    chmod 600 "$tmp"
    chown "$OWNER" "$tmp" 2>/dev/null || true
    mv "$tmp" "$out"
    echo "[backup] $(date '+%Y-%m-%dT%H:%M:%S') wrote $out ($(du -h "$out" | cut -f1))"
  else
    rm -f "$tmp"
    echo "[backup] $(date '+%Y-%m-%dT%H:%M:%S') FAILED" >&2
    return 1
  fi
  find "$DIR" -maxdepth 1 -type f \( -name 'nexusbmc-*.dump' -o -name 'nexusbmc-*.dump.age' \) -mtime +"$KEEP_DAYS" -print -delete | sed 's/^/[backup] pruned /'
}

if [ "${BACKUP_ONCE:-0}" = "1" ]; then
  backup
  exit $?
fi

echo "[backup] every ${INTERVAL_HOURS}h, keeping ${KEEP_DAYS} days in $DIR"
while true; do
  backup || true
  sleep $((INTERVAL_HOURS * 3600))
done
