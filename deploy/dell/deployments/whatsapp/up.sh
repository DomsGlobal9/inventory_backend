#!/usr/bin/env bash
# Runs `docker compose` for this stack with the derived webhook URL added.
#   ./up.sh up -d --build     start or update both containers
#   ./up.sh ps                status
#   ./up.sh logs -f whatsapp-engine
#   ./up.sh down              stop both
set -euo pipefail
cd "$(dirname "$0")"
[ -f .env ] || { echo "No .env yet: run ./setup-db.sh first."; exit 1; }
set -a; . ./.env; set +a

for v in AUTHENTICATION_API_KEY ENGINE_WEBHOOK_SECRET ADMIN_KEY ENCRYPTION_KEY WHATSAPP_DB_PASSWORD; do
  [ -n "${!v:-}" ] || { echo "$v is empty in .env"; exit 1; }
done

# The engine calls the service on this URL; the secret in it must be URL-encoded (it can hold / + =).
ENC=$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$ENGINE_WEBHOOK_SECRET")
umask 077
printf 'WEBHOOK_GLOBAL_URL=%s\n' "http://whatsapp-service:10000/engine/events/$ENC" > .env.derived

exec sudo docker compose --env-file .env --env-file .env.derived "$@"
