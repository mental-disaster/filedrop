#!/usr/bin/env bash
set -euo pipefail
umask 077
export MSYS2_ARG_CONV_EXCL='*'
[[ $# == 2 ]] || { echo 'Usage: bash ca/init.sh OUTSIDE_REPO VPN_IPV6' >&2; exit 2; }
dir=$1
address=$2
[[ $address =~ ^[fF][cCdD][0-9a-fA-F:]+$ && $address == *:* ]] || { echo 'Expected a VPN ULA without prefix' >&2; exit 2; }
mkdir -p -- "$dir"
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$dir"
[[ "$(pwd -P)/" != "$root/"* ]] || { echo 'Select a folder outside the repository' >&2; exit 2; }
for name in ca.key ca.crt address ca.cnf; do
  [[ ! -e $name && ! -L $name ]] || { echo "Already exists: $name" >&2; exit 1; }
done
printf '%s\n' "$address" >address
cat >ca.cnf <<EOF
[req]
prompt=no
distinguished_name=subject
x509_extensions=ca
[subject]
CN=Filedrop Personal CA
[ca]
basicConstraints=critical,CA:true,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
nameConstraints=critical,permitted;IP:$address/ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff,excluded;IP:0.0.0.0/0.0.0.0,permitted;DNS:blocked.invalid,excluded;DNS:blocked.invalid
EOF
openssl req -new -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -days 3650 \
  -config ca.cnf -keyout ca.key -out ca.crt
grep -q 'BEGIN ENCRYPTED PRIVATE KEY' ca.key
openssl x509 -in ca.crt -noout -fingerprint -sha256
