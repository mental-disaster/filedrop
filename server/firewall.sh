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
  download-on|download-off)
    systemctl is-active --quiet filedrop-firewall
    file=/etc/filedrop/firewall.nft
    [[ -f $file && ! -L $file ]]
    edge=$(id -u filedrop-edge)
    [[ $edge != 0 && $(sed -n '3p' "$file") == "define edge = $edge" ]]
    rule='insert rule inet filedrop restrict_edge ip daddr 127.0.0.1 tcp dport 8084 accept comment "filedrop-download"'
    next=$(mktemp /etc/filedrop/firewall.XXXXXXXX)
    trap 'rm -f -- "$next"' EXIT
    {
      head -n 3 "$file"
      cat server/firewall.nft
    } >"$next"
    if ! cmp -s "$next" "$file" && ! { cat "$next"; echo "$rule"; } | cmp -s - "$file"; then
      echo 'Existing firewall configuration differs. Check it before continuing.' >&2
      exit 1
    fi
    if [[ $1 == download-on ]]; then
      grep -Fxq 'DOWNLOAD_PROXY=cloudflare' /etc/filedrop/project.env
      grep -q '^DOWNLOAD_ORIGIN=https://' /etc/filedrop/project.env
      [[ -n $(/usr/local/sbin/filedrop-compose ps --status running -q download) ]]
      curl --noproxy '*' --max-time 5 -fsS -o /dev/null http://127.0.0.1:8084/d/
      echo "$rule" >>"$next"
    fi
    nft -c -f "$next"
    nft -f "$next"
    if ! mv -T -- "$next" "$file"; then
      nft -f "$file"
      exit 1
    fi
    echo "$1"
    ;;
  *) echo 'Use trial, confirm, download-on or download-off' >&2; exit 2;;
esac
