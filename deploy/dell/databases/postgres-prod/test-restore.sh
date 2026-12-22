#!/usr/bin/env bash
# Proves the newest backup can really be restored. It loads the backup into a THROWAWAY Postgres
# container (no ports, no link to the real database), counts what came back, and deletes the container.
# The real postgres-prod is never touched. Safe to run any time (it takes about a minute).
set -euo pipefail

BACKUPS=/srv/backups/postgres-prod
NAME=pg-restore-test

sudo -v
# The folder is readable by root only, so root must expand the *: a plain `sudo ls dir/*.gz` would let
# the calling user's shell try (and fail) to expand it first.
LATEST=$(sudo sh -c "ls -1t '$BACKUPS'/all-*.sql.gz 2>/dev/null | head -1" || true)
[ -n "$LATEST" ] || { echo "No backup found in $BACKUPS"; exit 1; }
echo "Testing: $LATEST ($(sudo du -h "$LATEST" | cut -f1))"

cleanup() { sudo docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

# Same image and same main user as postgres-prod, on its own, with a throwaway password.
sudo docker run -d --name "$NAME" -e POSTGRES_USER=prodadmin -e POSTGRES_PASSWORD=throwaway postgres:18 >/dev/null
for _ in $(seq 1 40); do
  sudo docker exec "$NAME" pg_isready -U prodadmin -d postgres -q 2>/dev/null && break
  sleep 2
done

# Load it. "role already exists" for prodadmin is expected (the dump recreates it), so errors do not stop the load.
ERRORS=$(sudo gunzip -c "$LATEST" | sudo docker exec -i "$NAME" psql -U prodadmin -d postgres -q 2>&1 >/dev/null | grep -c "ERROR" || true)
echo "Load finished. Messages containing ERROR: $ERRORS (1 or 2 about an existing role is normal)."

echo
echo "Databases that came back:"
sudo docker exec "$NAME" psql -U prodadmin -d postgres -Atc "SELECT datname FROM pg_database WHERE datname NOT IN ('template0','template1') ORDER BY 1" | sed 's/^/  - /'

echo
echo "Tables in each non-system schema (database: schema = tables):"
for db in $(sudo docker exec "$NAME" psql -U prodadmin -d postgres -Atc "SELECT datname FROM pg_database WHERE datname NOT IN ('template0','template1','postgres') ORDER BY 1"); do
  sudo docker exec "$NAME" psql -U prodadmin -d "$db" -Atc \
    "SELECT '$db: ' || table_schema || ' = ' || count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema') GROUP BY table_schema ORDER BY 1" | sed 's/^/  /'
done

echo
echo "Done. The test container is removed. If you see your databases and table counts above, the backup works."
