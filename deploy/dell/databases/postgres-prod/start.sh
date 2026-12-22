#!/usr/bin/env bash
# One-time (safe to repeat): starts the production PostgreSQL container `postgres-prod`.
# The first run creates a random password in .env (private, mode 600). Prints no secrets.
set -euo pipefail
cd "$(dirname "$0")"

sudo -v   # ask for the sudo password once

if [ ! -f .env ]; then
  ( umask 077; printf 'POSTGRES_PROD_PASSWORD=%s\n' "$(openssl rand -hex 24)" > .env )
  echo "Created .env with a new random password."
fi

sudo mkdir -p /srv/databases/postgres-prod
sudo docker compose up -d

echo "Waiting for PostgreSQL to be ready..."
for _ in $(seq 1 30); do
  if sudo docker exec postgres-prod pg_isready -U prodadmin -d postgres -q; then
    echo "postgres-prod is ready (network: prod-db, no port open to the outside)."
    exit 0
  fi
  sleep 2
done
echo "Not ready after 60 seconds. Look at: sudo docker logs --tail 30 postgres-prod"
exit 1
