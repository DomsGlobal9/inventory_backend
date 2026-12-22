# The WhatsApp engine ScaleEzy runs: Evolution API 2.3.8 with the QR-linking fix applied.
# 2.3.8 (23 Nov 2026) acknowledges WhatsApp's <status> stanzas: numbers no longer stop receiving or get
# messages hours late, and no longer drop every ~50 minutes. It is still Baileys 7.0.0-rc.9: see Dockerfile.safe-baileys.
# Remove the patch once an Evolution release ships a Baileys that handles companion_reg_refresh.
# Pinned by digest: the tag alone could be re-pushed, and the patch must see exactly this code.
FROM evoapicloud/evolution-api:v2.3.8@sha256:b2712c06caf333c7a7ade3bbbdd25f70c32abb74537ec75f786c24c99675deb3

COPY patch-pairing.cjs /tmp/patch-pairing.cjs
RUN node /tmp/patch-pairing.cjs && rm /tmp/patch-pairing.cjs

# The encryption library logs whole session objects, keys included. Keep the logs, drop the keys.
COPY patch-quiet-keys.cjs /tmp/patch-quiet-keys.cjs
RUN node /tmp/patch-quiet-keys.cjs && rm /tmp/patch-quiet-keys.cjs

# Unlink must reach WhatsApp: wait for its answer before closing the socket.
COPY patch-logout.cjs /tmp/patch-logout.cjs
RUN node /tmp/patch-logout.cjs && rm /tmp/patch-logout.cjs
