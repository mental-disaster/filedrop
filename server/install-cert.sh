#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID == 0 && $# == 2 ]] || { echo 'Usage: sudo bash install-cert.sh ca.crt server.crt' >&2; exit 2; }
address=$(ip -6 -o addr show dev wg0 scope global | awk 'NR==1 {split($4,a,"/"); print a[1]}')
[[ -n $address && -s /etc/filedrop/tls/server.key ]] || exit 1
dir=$(mktemp -d)
trap 'rm -f "$dir/ca.crt" "$dir/server.crt"; rmdir "$dir"' EXIT
openssl x509 -in "$1" -out "$dir/ca.crt"
openssl x509 -in "$2" -out "$dir/server.crt"
openssl verify -x509_strict -purpose sslserver -verify_ip "$address" -CAfile "$dir/ca.crt" "$dir/server.crt"
cmp -s <(openssl pkey -in /etc/filedrop/tls/server.key -pubout) <(openssl x509 -in "$dir/server.crt" -noout -pubkey) ||
  { echo 'Server public key mismatch' >&2; exit 1; }
install -o root -g 12001 -m 0640 "$dir/ca.crt" "$dir/server.crt" /etc/filedrop/tls/
openssl x509 -in /etc/filedrop/tls/ca.crt -noout -fingerprint -sha256
