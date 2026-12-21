#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || exit 1
cd /opt/filedrop
systemctl is-active --quiet filedrop-firewall
id filedrop-edge >/dev/null
version=2026.12.2
case "$1" in
  install)
    apt-get update -qq
    apt-get install -y --no-install-recommends curl ca-certificates
    tmp=$(mktemp)
    trap 'rm -f "$tmp"' EXIT
    curl --proto '=https' -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg >"$tmp"
    echo "1bd95f4082b320d541bee351560fc2765aa9f9cd8efa4c9e32135e63f252721d  $tmp" | sha256sum -c -
    install -m 0644 "$tmp" /usr/share/keyrings/filedrop-cloudflare.gpg
    echo 'deb [signed-by=/usr/share/keyrings/filedrop-cloudflare.gpg] https://pkg.cloudflare.com/cloudflared any main' >/etc/apt/sources.list.d/filedrop-cloudflared.list
    apt-get update -qq
    apt-get install -y --no-install-recommends "cloudflared=$version"
    apt-mark hold cloudflared
    install -d -o root -g filedrop-edge -m 0750 /etc/filedrop-edge
    install -m 0644 server/systemd/cloudflared.service /etc/systemd/system/cloudflared.service
    systemctl daemon-reload
    cloudflared version
    ;;
  token)
    umask 077
    read -rsp 'Enter only the tunnel token: ' token </dev/tty
    echo
    [[ $token =~ ^[A-Za-z0-9_=+/-]{50,}$ ]] || { echo 'Invalid token format' >&2; exit 1; }
    printf '%s' "$token" >/etc/filedrop-edge/token
    unset token
    chown root:filedrop-edge /etc/filedrop-edge/token
    chmod 0640 /etc/filedrop-edge/token
    echo 'Token saved. Tunnel not started.'
    ;;
  start)
    [[ -s /etc/filedrop-edge/token ]]
    systemctl is-active --quiet filedrop-firewall
    curl --noproxy '*' --max-time 5 -fsS -o /dev/null http://127.0.0.1:8083/
    systemctl enable --now cloudflared
    systemctl is-active cloudflared
    ;;
  *) echo 'Use install, token or start' >&2; exit 2;;
esac
