#!/usr/bin/env python3
import ipaddress
import json
import os
import re
import subprocess
import sys
from pathlib import Path

CONFIG = Path('/etc/filedrop')
IMAGE = re.compile(r'[a-z0-9_-]+/[a-z0-9._-]+@sha256:[a-f0-9]{64}')


def config_values(image, devices, vpn):
    if not IMAGE.fullmatch(image):
        raise ValueError('Expected a Docker Hub repository and sha256 digest')
    if not isinstance(vpn, ipaddress.IPv6Address) or vpn not in ipaddress.ip_network('fc00::/7'):
        raise ValueError('Use the VPN IPv6 address')
    return [
        'APP_IMAGE=' + image,
        'VPN_ADDR=' + str(vpn),
        "DEVICES='" + json.dumps(devices, separators=(',', ':')) + "'",
        'ADMIN_ORIGIN=',
        'DOWNLOAD_ORIGIN=',
    ]


def prepare():
    if os.getuid() != 0 or len(sys.argv) != 2:
        sys.exit('Usage: sudo python3 server/configure.py DOCKER_USER/IMAGE@sha256:DIGEST')
    os.umask(0o077)
    CONFIG.mkdir(mode=0o700, exist_ok=True)
    if (CONFIG / 'project.env').exists():
        sys.exit('Configuration already present. Keep it and use the update procedure.')
    interfaces = json.loads(subprocess.check_output(['ip', '-j', '-6', 'addr', 'show', 'wg0']))
    vpn, = [ipaddress.ip_address(a['local']) for a in interfaces[0]['addr_info'] if a['scope'] == 'global']
    networks = subprocess.check_output(['wg', 'show', 'wg0', 'allowed-ips'], text=True).splitlines()
    peers = sorted(ipaddress.ip_interface(row.split()[1]).ip for row in networks)
    if len(peers) != 2 or any(p not in ipaddress.ip_network((vpn, 64), strict=False) for p in peers):
        sys.exit('Check the two WireGuard peers')
    devices = {str(peers[0]): 'Desktop', str(peers[1]): 'Mobile'}
    lines = config_values(sys.argv[1], devices, vpn)
    with (CONFIG / 'project.env').open('x') as target:
        target.write('\n'.join(lines) + '\n')
    print('Configuration created. HTTPS configuration is required before startup.')


if __name__ == '__main__':
    prepare()
