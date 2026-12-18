#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || exit 1
cd /opt/filedrop
systemctl is-active --quiet wg-quick@wg0
systemctl is-active --quiet filedrop-firewall
nft list table inet filedrop >/dev/null
mountpoint -q /srv/filedrop/data
for file in tls/fullchain.pem tls/privkey.pem project.env; do
  [[ -s /etc/filedrop/$file ]] || { echo "Missing $file" >&2; exit 1; }
done
image=$(sed -n 's/^APP_IMAGE=//p' /etc/filedrop/project.env)
[[ $image =~ ^[a-z0-9_-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] || exit 1
install -m 0755 server/filedrop-compose /usr/local/sbin/
install -m 0644 server/99filedrop-security /etc/apt/apt.conf.d/
systemctl enable --now apt-daily.timer apt-daily-upgrade.timer
/usr/local/sbin/filedrop-compose config --quiet
/usr/local/sbin/filedrop-compose pull app tusd
if ! grep -q '^DOWNLOAD_ORIGIN=https://' /etc/filedrop/project.env; then
  /usr/local/sbin/filedrop-compose --profile download stop download
fi
/usr/local/sbin/filedrop-compose up --no-build --pull never -d --wait --wait-timeout 90
/usr/local/sbin/filedrop-compose ps --format '{{.Service}} {{.State}} {{.Health}}'
curl --max-time 5 -fsS -o /dev/null -w 'Page %{http_code}\n' http://127.0.0.1:8083/
curl --max-time 5 -sS -o /dev/null -w 'Tus %{http_code}\n' -X OPTIONS http://127.0.0.1:8080/files/
free -m | awk '/^Mem:/{print "Available MiB", $7}'
