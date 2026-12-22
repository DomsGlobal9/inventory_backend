# ScaleEzy server setup (Dell R720)

> This folder is `deploy/dell/` inside the `inventory_backend` repository. The WhatsApp application code is
> in the same repository, in `whatsapp-service/` (two levels up from here).

How the ScaleEzy production services run on the Dell server. Everything here is Docker and shell
scripts. **No secrets, no data and no application code are in this repository.**

Started on 21 Dec 2026, when the WhatsApp service moved from Render to this server.

## What runs here

```
Internet -> Cloudflare -> tunnel (cloudflared) -> edge (nginx, 127.0.0.1:8010)
                                                    |
                                                    +-> whatsapp-service -> whatsapp-engine -> WhatsApp
                                                              |                  |
                                                              +---- postgres-prod (own Postgres container)
```

| Folder | What it is |
|---|---|
| `databases/postgres-prod/` | The production PostgreSQL container, its private network `prod-db`, and the nightly backup |
| `deployments/whatsapp/` | WhatsApp engine (patched Evolution API) and service |
| `deployments/edge/` | The shared front door: one nginx that serves every `*.domsglobal.co` name of ours |
| `deployments/PORTS.md` | Ports and Cloudflare route order. Shared with the other developer on this server. |

On the server these sit in `~/databases` and `~/deployments`. Data and backups live outside the home
folder: `/srv/databases/postgres-prod` and `/srv/backups/postgres-prod`.

## What is NOT in this repository

| Not here | Where it is |
|---|---|
| Application code (service and engine patches) | `whatsapp-service/` in this same repository. `deployments/whatsapp/sync-code.sh` copies it into place on the server. |
| Secrets (`.env` files) | On the server only (mode 600), and in the password manager. Values come from the old Render settings. |
| The database itself | `/srv/databases/postgres-prod` on the server |
| Backups | `/srv/backups/postgres-prod` (root only). **Also copy them off the server.** |
| Cloudflare settings | In the Cloudflare dashboard (tunnel `doms-dell-server`) |

## Build it from scratch (new server or after a disaster)

Needs Docker with the compose plugin, `rsync`, `python3`, `openssl` and `screen`.

1. **Database container**
   ```bash
   cd ~/databases/postgres-prod && ./start.sh        # creates the prod-db network and a random password in .env
   ./install-backup.sh                                # nightly backup at 02:30, keeps 14 days
   ```
2. **WhatsApp database and login**
   ```bash
   cd ~/deployments/whatsapp && ./setup-db.sh         # creates database "whatsapp", login "whatsapp_svc", fills WHATSAPP_DB_PASSWORD
   nano .env                                          # fill AUTHENTICATION_API_KEY, ENGINE_WEBHOOK_SECRET, ADMIN_KEY, ENCRYPTION_KEY, MEDIA_URL_PREFIXES
   ```
   Use the SAME values as before. A new `ENCRYPTION_KEY` makes stored module secrets unreadable.
3. **Restore the data** from the newest backup (see "Restore" below) into `postgres-prod`.
4. **Front door first, then the app** (the app joins the `edge-net` network that edge creates):
   ```bash
   cd ~/deployments/edge && ./start.sh
   cd ~/deployments/whatsapp && ./sync-code.sh /path/to/inventory_backend && ./up.sh up -d --build   # path = a checkout of this repo
   ```
5. **Cloudflare**: tunnel route `*.domsglobal.co` -> `http://localhost:8010`, **last in the list**.
6. **Check**: `https://whatsapp.domsglobal.co/ready` must say `db:true, engine:true`.

## Everyday commands

| Task | Command |
|---|---|
| Status | `cd ~/deployments/whatsapp && ./up.sh ps` |
| Logs | `./up.sh logs --tail 50 whatsapp-service` (or `whatsapp-engine`) |
| Deploy new WhatsApp code | `./sync-code.sh /path/to/inventory_backend && ./up.sh up -d --build` |
| Add an app behind edge | see `deployments/edge/README.md` |
| Reload edge after a config change | `cd ~/deployments/edge && ./reload.sh` |
| Backup now | `sudo /usr/local/sbin/postgres-prod-backup` |
| Prove the backup restores | `cd ~/databases/postgres-prod && ./test-restore.sh` |

## Restore a backup

Backups are `pg_dumpall` files (all databases and logins), gzipped. Restore into a FRESH `postgres-prod`;
restoring over a live database mixes old and new data.

```bash
sudo ls -lh /srv/backups/postgres-prod/
gunzip -c /srv/backups/postgres-prod/all-YYYY-MM-DD_HHMM.sql.gz | sudo docker exec -i postgres-prod psql -U prodadmin -d postgres
```

Prove it works without touching the real database: `cd ~/databases/postgres-prod && ./test-restore.sh`
loads the newest backup into a throwaway container, counts the tables, and deletes it. Run it after the first
nightly backup and then now and then. A backup that was never restored is only a guess.

## Rules learned the hard way

1. **Never run two WhatsApp engines on the same database.** Two engines on the same linked numbers get the numbers logged out.
2. **The engine only loads accounts whose stored client name equals `DATABASE_CONNECTION_CLIENT_NAME`.** It is
   `scaleezy_render` in `deployments/whatsapp/docker-compose.yml` because that is what is stored with the accounts.
   Changing it makes the engine ignore every account, and the service marks them `LOGGED_OUT`.
3. **Never change `ENCRYPTION_KEY`** once modules exist.
4. **Cloudflare route order matters.** Routes are matched top to bottom. `*.domsglobal.co` must stay last; a new specific
   name (for example `boutique.domsglobal.co`) goes ABOVE it. Wrong order can even break SSH access.
5. **A Render setting only applies after a restart.** When an address is changed, redeploy or restart that app at the same time.
6. **The WhatsApp code is not deployed by `git push`.** Deploying means `sync-code.sh` and `up.sh` on the server.
7. **Ports:** ours is the `8010-8019` range (only `8010` is used, by edge). Other projects have their own ranges; see `deployments/PORTS.md`.
8. **Every `.env` stays private** (`chmod 600`) and is never committed. `.env.derived` is generated by `up.sh` and is ignored too.
9. **The old Render WhatsApp services are suspended, not deleted.** Never resume them while the server runs them.

## Migration notes (21 Dec 2026)

The data was copied once from Supabase (schemas `whatsapp` and `evolution_api`) into `postgres-prod`. The Supabase copy is now stale.
The one-time copy script was deleted afterwards on purpose: running it again would overwrite live data with the old copy.
