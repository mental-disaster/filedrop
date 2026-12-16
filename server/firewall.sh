#!/usr/bin/env bash
set -euo pipefail
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
cd /opt/filedrop
case "$1" in
  trial)
    if systemctl is-active --quiet filedrop-firewall || nft list table inet filedrop &>/dev/null; then
      echo 'A firewall policy already exists. Inspect it before making changes.' >&2
      exit 1
    fi
    if ! id -u filedrop-edge &>/dev/null; then
      useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin filedrop-edge
    fi
    wan=$(ip -4 route show default | awk 'NR==1 {print $5}')
    vpn=$(ip -6 -o addr show dev wg0 scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')
    edge=$(id -u filedrop-edge)
    [[ $wan =~ ^[a-zA-Z0-9_.-]+$ && $vpn =~ ^f[cd][0-9a-f:]+$ && $edge != 0 ]] || exit 1
    install -d -m 0700 /etc/filedrop
    {
      printf 'define wan = "%s"\ndefine vpn = %s\ndefine edge = %s\n' "$wan" "$vpn" "$edge"
      cat server/firewall.nft
    } > /etc/filedrop/firewall.nft
    nft -c -f /etc/filedrop/firewall.nft
    systemd-run --quiet --unit=filedrop-fw-rollback --on-active=5m /usr/sbin/nft delete table inet filedrop
    nft -f /etc/filedrop/firewall.nft
    echo 'Trial active for five minutes. Open a NEW Lightsail SSH session before confirming.'
    ;;
  confirm)
    systemctl is-active --quiet filedrop-fw-rollback.timer
    nft list table inet filedrop >/dev/null
    install -m 0644 server/systemd/filedrop-firewall.service /etc/systemd/system/
    install -d -m 0755 /etc/systemd/system/docker.service.d
    install -m 0644 server/systemd/docker-storage.conf /etc/systemd/system/docker.service.d/filedrop.conf
    systemctl daemon-reload
    systemctl enable --now filedrop-firewall.service
    systemctl stop filedrop-fw-rollback.timer
    nft list table inet filedrop >/dev/null
    echo 'Firewall confirmed'
    ;;
  *) echo 'Use trial or confirm' >&2; exit 2;;
esac
