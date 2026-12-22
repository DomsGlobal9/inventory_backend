#!/usr/bin/env bash
# Backs up EVERY database in the production container `postgres-prod` into one compressed file.
# Install once (see install-backup.sh); cron then runs it every night. Keeps the last 14 days.
# Must run as root (cron does): it reads the container and writes to a root-only folder.
set -euo pipefail

DEST=/srv/backups/postgres-prod
KEEP_DAYS=14
STAMP=$(date +%Y-%m-%d_%H%M)

mkdir -p "$DEST"
chmod 700 "$DEST"

TMP="$DEST/all-$STAMP.sql.gz.partial"
trap 'rm -f "$TMP"' EXIT

# pg_dumpall = all databases + logins. Written to a .partial file first, so a half-finished
# backup is never mistaken for a good one.
docker exec postgres-prod pg_dumpall -U prodadmin | gzip -9 > "$TMP"

# The file must be a valid archive and hold real content, otherwise fail loudly.
gzip -t "$TMP"
SIZE=$(stat -c %s "$TMP")
if [ "$SIZE" -lt 1000 ]; then
  echo "$(date -Is) BACKUP FAILED: file is only $SIZE bytes" >&2
  exit 1
fi

mv "$TMP" "$DEST/all-$STAMP.sql.gz"
trap - EXIT

# Remove backups older than KEEP_DAYS.
find "$DEST" -maxdepth 1 -name 'all-*.sql.gz' -mtime +"$KEEP_DAYS" -delete

echo "$(date -Is) backup ok: all-$STAMP.sql.gz ($SIZE bytes), $(ls "$DEST"/all-*.sql.gz | wc -l) kept"
