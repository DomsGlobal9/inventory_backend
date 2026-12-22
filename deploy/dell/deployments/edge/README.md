# edge: the shared front door (nginx in Docker)

Cloudflare sends every name that has no route of its own (*.domsglobal.co) to edge (port 8010).
edge looks at the name and forwards to the right Docker container. No Cloudflare change, no new port.

## Who can use it

Any app that runs in DOCKER.

Apps that run directly on the server (PM2, gunicorn and so on) listen on 127.0.0.1, which containers
cannot reach. Those keep their own Cloudflare route to their own port, as CRM-B does.

## Add a Docker app (3 steps)

1. Put the container on the edge-net network (in the compose file of the app):

       services:
         myapp:
           networks: [edge-net]
       networks:
         edge-net:
           external: true

   The app must listen on 0.0.0.0 inside the container (not 127.0.0.1).
   Do NOT join prod-db unless it is a ScaleEzy production app that needs postgres-prod.

2. Make your file:

       cd ~/deployments/edge
       cp sites/_template.conf.example sites/myapp.conf
       nano sites/myapp.conf        (change the 3 marked lines)

   Check that the name is free:  grep -h server_name sites/*.conf

3. Switch it on. It tests first: a broken file is refused and nothing changes.

       ./reload.sh

Open https://myapp.domsglobal.co. A 502 means edge found your file but cannot reach the container
(check the container name, the port, and that the container is on edge-net).

## Rules

- Edit only your own sites/<yourapp>.conf. Never edit someone else's.
- If ./reload.sh says the test failed, fix or remove YOUR file first. One broken file blocks reloads for everyone.
- Never move or delete the "*" route in Cloudflare. New specific routes go ABOVE it (see ../PORTS.md).
- Names that nobody set up get a plain 404 (sites/00-default.conf).
