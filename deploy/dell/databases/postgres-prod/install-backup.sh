#!/usr/bin/env bash
# One-time (safe to repeat): installs the nightly backup of postgres-prod and runs it once now.
# The script is copied to a root-owned place, so only root can change what runs as root.
set -euo pipefail
cd "$(dirname "$0")"

sudo -v
sudo install -m 755 -o root -g root backup.sh /usr/local/sbin/postgres-prod-backup

# Every night at 02:30 server time; the result of each run is appended to a log file.
echo '30 2 * * * root /usr/local/sbin/postgres-prod-backup >> /var/log/postgres-prod-backup.log 2>&1' \
  | sudo tee /etc/cron.d/postgres-prod-backup >/dev/null
sudo chmod 644 /etc/cron.d/postgres-prod-backup

echo "Installed. Running one backup now to prove it works..."
sudo /usr/local/sbin/postgres-prod-backup
echo
sudo ls -lh /srv/backups/postgres-prod/
echo "Nightly job: $(sudo cat /etc/cron.d/postgres-prod-backup)"
