#!/usr/bin/env bash
# One-time (safe to repeat): creates the `whatsapp` database and the `whatsapp_svc` login inside the
# production PostgreSQL container `postgres-prod`, with a random password saved in .env.
# Run ~/databases/postgres-prod/start.sh first. Prints no secrets.
set -euo pipefail
cd "$(dirname "$0")"
D="sudo docker"

$D inspect postgres-prod >/dev/null 2>&1 || { echo "The 'postgres-prod' container does not exist. Run ~/databases/postgres-prod/start.sh first."; exit 1; }
$D exec postgres-prod pg_isready -U prodadmin -d postgres -q || { echo "postgres-prod is not ready yet."; exit 1; }

[ -f .env ] || { cp .env.example .env; chmod 600 .env; }

set_var() { # set_var NAME VALUE : fills NAME only when it is empty
  if grep -qE "^$1=.+" .env; then return 0; fi
  if grep -qE "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
}
set_var WHATSAPP_DB_PASSWORD "$(openssl rand -hex 24)"
PW=$(grep -E '^WHATSAPP_DB_PASSWORD=' .env | cut -d= -f2-)

$D exec -i postgres-prod psql -U prodadmin -d postgres -v ON_ERROR_STOP=1 -q <<SQL
\set pw '$PW'
SELECT format('CREATE ROLE whatsapp_svc LOGIN PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'whatsapp_svc') \gexec
ALTER ROLE whatsapp_svc PASSWORD :'pw';
SELECT 'CREATE DATABASE whatsapp OWNER whatsapp_svc'
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'whatsapp') \gexec
REVOKE ALL ON DATABASE whatsapp FROM PUBLIC;
SQL

echo "Done: database 'whatsapp' and login 'whatsapp_svc' exist in postgres-prod."
echo "Next: edit .env and fill in AUTHENTICATION_API_KEY, ENGINE_WEBHOOK_SECRET, ADMIN_KEY, ENCRYPTION_KEY (and MEDIA_URL_PREFIXES)."
