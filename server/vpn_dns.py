#!/usr/bin/python3 -I
import fcntl
import ipaddress
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path


ENV = Path('/etc/filedrop/project.env')
HOSTS = Path('/etc/hosts')
DROP_IN = Path('/etc/systemd/resolved.conf.d/80-filedrop.conf')
MARK = b'# filedrop-vpn'


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=30)


def settings():
    config = ENV.read_text()
    vpn, = re.findall(r'^VPN_ADDR=(.*)$', config, re.M)
    origin, = re.findall(r'^ADMIN_ORIGIN=(.*)$', config, re.M)
    address = ipaddress.IPv6Address(vpn)
    if address.scope_id or address not in ipaddress.ip_network('fc00::/7'):
        raise ValueError('Expected VPN IPv6 address')
    match = re.fullmatch(r'https://([a-z0-9-]+(?:\.[a-z0-9-]+)+):8081', origin)
    if not match:
        raise ValueError('Invalid management origin')
    return str(address), match[1]


def check_network(vpn):
    command('systemctl', 'is-active', '--quiet', 'filedrop-firewall')
    command('systemctl', 'is-active', '--quiet', 'systemd-resolved')
    interface, = json.loads(command('ip', '-j', '-6', 'addr', 'show', 'dev', 'wg0', 'scope', 'global'))
    if not any(info.get('local') == vpn for info in interface.get('addr_info', [])):
        raise ValueError('WireGuard address mismatch')
    rules = command('nft', '-n', 'list', 'chain', 'inet', 'filedrop', 'input')
    if not any(f'iifname "wg0" ip6 daddr {vpn} ' in line and
               'th dport 53 accept comment "filedrop-vpn-dns"' in line for line in rules.splitlines()):
        raise ValueError('Confirm the VPN DNS firewall rule first')


def check_listener(vpn, host):
    pid = command('systemctl', 'show', '-p', 'MainPID', '--value', 'systemd-resolved').strip()
    sockets = command('ss', '-Hlnutp', 'sport = :53')
    protocols = {line.split()[0] for line in sockets.splitlines()
                 if line.split()[4] == f'[{vpn}]:53' and f'pid={pid},' in line}
    if protocols != {'tcp', 'udp'}:
        raise RuntimeError('VPN DNS sockets missing')
    answer = command('resolvectl', 'query', '--network=no', '--cache=no', '--legend=no', '--search=no', '-6', host)
    if vpn not in answer.split():
        raise RuntimeError('Missing local DNS answer')


def write_hosts(data):
    stat = HOSTS.stat()
    with tempfile.TemporaryDirectory(dir=HOSTS.parent) as work:
        path = Path(work) / 'hosts'
        path.write_bytes(data)
        os.chown(path, stat.st_uid, stat.st_gid)
        path.chmod(stat.st_mode & 0o777)
        path.replace(HOSTS)


def apply(install):
    vpn, host = settings()
    if HOSTS.is_symlink() or DROP_IN.is_symlink():
        raise ValueError('Unexpected configuration link')
    record = f'{vpn} {host} '.encode() + MARK + b'\n'
    config = f'[Resolve]\nDNSStubListenerExtra={vpn}\n'.encode()
    original = HOSTS.read_bytes()
    lines = original.splitlines(keepends=True)
    for line in lines:
        names = line.split(b'#', 1)[0].lower().split()[1:]
        if line != record and (MARK in line or any(s.rstrip(b'.') == host.encode() for s in names)):
            raise ValueError('Existing hosts entry conflicts')
    existing = DROP_IN.exists()
    if existing and DROP_IN.read_bytes() != config:
        raise ValueError('Existing resolver configuration differs')
    if install:
        check_network(vpn)
    if existing == install and (record in lines) == install:
        if install:
            check_listener(vpn, host)
        return 'unchanged'

    if install:
        updated = original if record in lines else record + original
    else:
        updated = b''.join(line for line in lines if line != record)
    if updated != original:
        write_hosts(updated)
    try:
        if install and not existing:
            DROP_IN.parent.mkdir(mode=0o755, exist_ok=True)
            with DROP_IN.open('xb') as stream:
                stream.write(config)
        elif not install and existing:
            DROP_IN.unlink()
        command('systemctl', 'restart', 'systemd-resolved')
        if install:
            check_listener(vpn, host)
    except Exception:
        if updated != original and HOSTS.read_bytes() == updated:
            write_hosts(original)
        if existing and not DROP_IN.exists():
            DROP_IN.write_bytes(config)
        if not existing and DROP_IN.exists() and DROP_IN.read_bytes() == config:
            DROP_IN.unlink()
        command('systemctl', 'restart', 'systemd-resolved')
        raise
    return 'installed' if install else 'removed'


if __name__ == '__main__':
    if os.geteuid() or sys.argv[1:] not in (['install'], ['remove']):
        sys.exit('Run as root: python3 -I server/vpn_dns.py install|remove')
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin'
    os.umask(0o022)
    try:
        with ENV.open('rb') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            print('dns=' + apply(sys.argv[1] == 'install'))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as err:
        sys.exit('VPN DNS setup failed: ' + type(err).__name__)
