# Inventory forwarder (Render)

Inventory runs on the Dell server (`https://inventory-api.domsglobal.co`). This small program keeps the old
address, `shop.scaleezy.com` and `go.scaleezy.com` working while they still point at Render.
It has no database and no background jobs. It keeps nothing.

- Uses one setting that Inventory on Render already has: `INTERNAL_SERVICE_KEY`. The door key is made from it.
- To check it: `https://<render address>/__forwarder` answers `{"forwarder":true}`.
- `no-prisma/` only answers Render's build command, which still says `npx prisma generate`.
