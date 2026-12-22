#!/usr/bin/env bash
# After adding or changing a file in sites/: test it, and only if it is valid, switch to it.
# A broken file is refused and the running edge keeps working.
set -euo pipefail
cd "$(dirname "$0")"
sudo -v
sudo docker exec edge nginx -t
sudo docker exec edge nginx -s reload
echo "edge reloaded."
