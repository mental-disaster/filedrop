#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID == 0 ]] || { echo 'Run as root' >&2; exit 1; }
install -d -m 0700 /etc/filedrop
install -d -m 0750 -o root -g 12001 /etc/filedrop/tls
install -d -m 0750 -o root -g 12005 /etc/filedrop/signing
cd /etc/filedrop
if [[ ! -f signing/vapid.pem ]]; then
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out signing/vapid.pem
fi
chown root:12005 signing/vapid.pem
chmod 0640 signing/vapid.pem
if [[ ! -f tls/server.key ]]; then
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out tls/server.key
fi
chown root:12001 tls/server.key
chmod 0640 tls/server.key
openssl req -new -sha256 -key tls/server.key -subj '/CN=Filedrop VPN' -out server.csr
openssl req -in server.csr -outform DER | openssl dgst -sha256
cat server.csr
