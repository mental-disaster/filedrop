#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
base=/srv/filedrop
image=/var/lib/filedrop/data.ext4
data=$base/data
for id in 12001 12002 12003 12004 12005; do
  if getent passwd "$id" >/dev/null || getent group "$id" >/dev/null; then
    echo "Host already uses reserved ID $id" >&2
    exit 1
  fi
done
install -d -m 0700 /var/lib/filedrop "$base"
install -d -m 0700 -o 12001 -g 12001 "$base/state"
install -d -m 0750 -o root -g 12001 "$base/status"
if ! mountpoint -q "$data"; then
  [[ ! -L "$data" ]] || exit 1
  install -d -m 0700 "$data"
  [[ -z "$(find "$data" -mindepth 1 -maxdepth 1 -print -quit)" ]] || { echo 'Data directory not empty' >&2; exit 1; }
  if [[ ! -e "$image" && ! -L "$image" ]]; then
    free=$(df --output=avail -B1 /var/lib/filedrop | tail -1)
    (( free >= 28*1024*1024*1024 )) || { echo 'Need 28 GiB free before allocation' >&2; exit 1; }
    tmp=$(mktemp /var/lib/filedrop/data.XXXXXXXX)
    trap 'rm -f -- "$tmp"' EXIT
    fallocate -l 24G "$tmp"
    mkfs.ext4 -q -F -m 0 -E nodiscard -L filedrop-data "$tmp"
    ln "$tmp" "$image"
    rm -- "$tmp"
    trap - EXIT
  fi
  [[ -f $image && ! -L $image && $(blkid -o value -s LABEL "$image") == filedrop-data ]] || exit 1
  row="$image $data ext4 loop,nosuid,nodev,noexec,nofail 0 0"
  if ! grep -Fxq "$row" /etc/fstab; then
    if awk -v src="$image" -v dir="$data" '$1==src || $2==dir {found=1} END{exit !found}' /etc/fstab; then
      echo 'Existing mount configuration differs' >&2
      exit 1
    fi
    printf '\n%s\n' "$row" >> /etc/fstab
    systemctl daemon-reload
  fi
  mount "$data"
fi
src=$(findmnt -n -o SOURCE --mountpoint "$data")
losetup -j "$image" | grep -Fq "$src:" || { echo 'Unexpected loop mount' >&2; exit 1; }
for flag in nosuid nodev noexec; do
  findmnt --mountpoint "$data" -O "$flag" >/dev/null || { echo "Missing $flag" >&2; exit 1; }
done
chown root:12001 "$data"
chmod 0750 "$data"
install -d -m 2770 -o 12001 -g 12004 "$data/incoming"
install -d -m 0700 -o 12001 -g 12001 "$data/completed"
df -h --output=size,avail,target / "$data"
echo 'Storage ready'
