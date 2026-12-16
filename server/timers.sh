#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || exit 1
cd /opt/filedrop
[[ -s /srv/filedrop/state/state.sqlite && -s /etc/filedrop/signing/vapid.pem ]]
systemctl is-active --quiet filedrop-firewall
install -m 0644 server/systemd/filedrop-{tick,daily}.{service,timer} server/systemd/filedrop-daily-failed.service /etc/systemd/system/
systemctl daemon-reload
systemctl start filedrop-tick.service
systemctl enable --now filedrop-tick.timer filedrop-daily.timer
systemctl is-active filedrop-tick.timer filedrop-daily.timer
