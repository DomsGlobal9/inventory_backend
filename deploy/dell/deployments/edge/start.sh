#!/usr/bin/env bash
# Starts (or updates) the edge nginx. Safe to repeat. Checks the config first.
set -euo pipefail
cd "$(dirname "$0")"
sudo -v

sudo docker network inspect prod-db >/dev/null 2>&1 || { echo "Network prod-db is missing. Run ~/databases/postgres-prod/start.sh first."; exit 1; }

# Test the config in a throwaway container before touching the running one.
sudo docker run --rm --network prod-db -v "$PWD/sites:/etc/nginx/conf.d:ro" nginx:1.28-alpine nginx -t

sudo docker compose up -d
sleep 2
echo "edge is up. Quick checks (should print 404 for an unknown name):"
curl -s -o /dev/null -w "  unknown name -> HTTP %{http_code}\n" http://127.0.0.1:8010/
