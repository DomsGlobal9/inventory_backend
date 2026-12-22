#!/usr/bin/env bash
# Puts the WhatsApp application code next to the compose file.
# The code is NOT in this repository: it lives in inventory_backend/whatsapp-service.
#
#   ./sync-code.sh /path/to/inventory_backend        then:  ./up.sh up -d --build
#   (without an argument it uses the git repository this folder lives in, if any)
#
# It copies whatsapp-service/service -> ./service and the engine's Dockerfile and patches -> ./engine.
# Secrets, tests, docs, node_modules and build output are left out.
set -euo pipefail
cd "$(dirname "$0")"

REPO="${1:-$(git rev-parse --show-toplevel 2>/dev/null || true)}"
[ -n "$REPO" ] || { echo "usage: ./sync-code.sh /path/to/inventory_backend"; exit 1; }
SRC="$REPO/whatsapp-service"
[ -d "$SRC/service" ] && [ -d "$SRC/engine" ] || { echo "Not found: $SRC/service and $SRC/engine"; exit 1; }

echo "Code version being copied:"
git -C "$REPO" log -1 --format='  %h  %ad  %s' --date=short -- whatsapp-service 2>/dev/null || echo "  (not a git checkout)"
if [ -n "$(git -C "$REPO" status --porcelain -- whatsapp-service 2>/dev/null)" ]; then
  echo "WARNING: whatsapp-service has uncommitted changes. The server would run code that is not in git."
  read -rp "Continue anyway? (yes/no) " a; [ "$a" = yes ] || exit 1
fi

mkdir -p service engine
rsync -a --delete \
  --exclude node_modules --exclude dist --exclude '.env*' --exclude test --exclude docs \
  "$SRC/service/" service/
for f in Dockerfile patch-pairing.cjs patch-quiet-keys.cjs patch-logout.cjs; do
  cp "$SRC/engine/$f" engine/
done
echo "Copied. Now run: ./up.sh up -d --build"
