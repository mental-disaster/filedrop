#!/usr/bin/env bash
set -euo pipefail
umask 077
export MSYS2_ARG_CONV_EXCL='*'
[[ $# == 1 ]] || { echo 'Usage: bash ca/issue.sh CA_DIRECTORY' >&2; exit 2; }
cd "$1"
address=$(cat address)
[[ $address =~ ^[fF][cCdD][0-9a-fA-F:]+$ && $address == *:* ]] || exit 2
[[ -f server.csr && ! -e server.crt && ! -L server.crt ]] || { echo 'Check server.csr and archive any previous server.crt' >&2; exit 1; }
openssl req -verify -noout -in server.csr
[[ "$(openssl req -in server.csr -noout -subject -nameopt RFC2253)" == 'subject=CN=Filedrop VPN' ]] || exit 1
openssl req -in server.csr -outform DER | openssl dgst -sha256
echo 'Check the request hash against the server before entering the CA passphrase.' >&2
cat >server.cnf <<EOF
basicConstraints=critical,CA:false
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:$address
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
EOF
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -sha256 -days 730 \
  -set_serial "0x$(openssl rand -hex 16)" -extfile server.cnf -out server.crt
openssl verify -purpose sslserver -verify_ip "$address" -CAfile ca.crt server.crt
openssl x509 -in server.crt -noout -fingerprint -sha256
