# Ports on the Dell server (one line per port: keep this list up to date)

Every app listens on 127.0.0.1 only. The Cloudflare Tunnel (or nginx) forwards to it.
Before starting a new app, pick a free number from your range and add it here.

| Range      | Owner / project           | Port | What                                        |
|------------|---------------------------|------|---------------------------------------------|
| 4001-4003  | CRM-B (other dev)         | 4001 | Django API (gunicorn)                       |
|            |                           | 4002 | WhatsApp service of CRM-B                   |
|            |                           | 4003 | nginx for boutique.domsglobal.co            |
| 8001-8009  | other devs (reserved)     |      | (fill in as they start)                     |
| 8010-8019  | ScaleEzy production stack | 8010 | edge nginx: every *.domsglobal.co name of ours |
|            |                           | 8011-8019 | free for our own use                       |

Not published at all (reached by edge or by each other, over the Docker network "prod-db"):
postgres-prod (5432), whatsapp-engine (8080), whatsapp-service (10000, served by edge as whatsapp.domsglobal.co).
New ScaleEzy apps need no port of their own: join prod-db and add a file in ~/deployments/edge/sites/.

System services on this server: PostgreSQL 5432 and CUPS 631 (loopback), SSH 22, nginx 80.

## Cloudflare tunnel routes (doms-dell-server): ORDER MATTERS

Cloudflare reads the routes from TOP to BOTTOM and uses the first one that matches.

| Order | Name                      | Goes to               | Owner             |
|-------|---------------------------|-----------------------|-------------------|
| 1     | server.domsglobal.co      | (server nginx page)   | server            |
| 2     | ssh.domsglobal.co         | SSH                   | server            |
| 3     | *.domsglobal.co           | http://localhost:8010 | ScaleEzy (edge)   |

RULE: the wildcard (*) must stay LAST. A new specific name (for example boutique.domsglobal.co ->
localhost:4003) must be placed ABOVE the wildcard, otherwise the wildcard catches it and visitors get a
404 from edge. After adding a route, drag it above the wildcard and test it in a browser.
