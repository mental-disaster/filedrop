#!/usr/bin/python3 -I
import fcntl
import ipaddress
import os
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path


CONFIG = Path('/etc/filedrop')
SOURCE = Path('/etc/letsencrypt/live/filedrop-admin')
HOOK = Path('/etc/letsencrypt/renewal-hooks/deploy/filedrop-admin')
FILES = ('fullchain.pem', 'privkey.pem')
GROUP = 12001


def command(*args):
    return subprocess.check_output(args, stderr=subprocess.PIPE, timeout=60)


def validate(pair):
    cert, key = (pair / name for name in FILES)
    ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password=b'')
    san = command('openssl', 'x509', '-in', cert, '-noout', '-ext', 'subjectAltName')
    match = re.fullmatch(rb'[^\n]+\n\s*DNS:([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)\s*', san)
    if not match:
        raise ValueError('Expected a single DNS name')
    host = match[1].decode('ascii').lower()
    command('openssl', 'verify', '-purpose', 'sslserver', '-verify_hostname', host,
            '-untrusted', cert, cert)
    return host, command('openssl', 'x509', '-in', cert, '-outform', 'DER')


def running_app():
    ids = command('docker', 'ps', '--quiet', '--no-trunc', '--filter', 'status=running',
                  '--filter', 'label=com.docker.compose.project=filedrop',
                  '--filter', 'label=com.docker.compose.service=app').split()
    if not ids:
        return None
    if len(ids) != 1 or not re.fullmatch(rb'[0-9a-f]{64}', ids[0]):
        raise ValueError('Expected a single app container')
    return ids[0].decode('ascii')


def restart(container, vpn, host, leaf):
    command('docker', 'restart', '--timeout', '30', container)
    context = ssl.create_default_context()
    for _ in range(20):
        try:
            with socket.create_connection((vpn, 8081), timeout=2) as sock:
                with context.wrap_socket(sock, server_hostname=host) as tls:
                    if tls.getpeercert(binary_form=True) == leaf:
                        return
        except OSError:
            pass
        time.sleep(1)
    raise RuntimeError('App did not serve the new certificate')


def switch(tls, work, name):
    link = work / 'next'
    link.symlink_to(name)
    link.replace(tls / 'current')


def remove_pair(pair):
    for name in FILES:
        (pair / name).unlink()
    pair.rmdir()


def previous(tls, install):
    current = tls / 'current'
    if tls.is_symlink():
        raise ValueError('Unexpected configuration link')
    if not current.is_symlink():
        if not install or (tls.exists() and any(tls.iterdir())):
            raise ValueError('Expected an empty TLS directory for installation')
        return None
    old = os.readlink(current)
    if (not re.fullmatch(r'pair-[a-z0-9_]+', old) or (tls / old).is_symlink() or
            any((tls / old / name).is_symlink() for name in FILES) or
            any(os.readlink(tls / name) != 'current/' + name for name in FILES)):
        raise ValueError('Unexpected TLS layout')
    return tls / old


def activate(tls, old, stage, vpn, host, leaf):
    work = stage.parent
    if old and all((old / n).read_bytes() == (stage / n).read_bytes() for n in FILES):
        return 'unchanged'
    container = running_app()
    os.chown(stage, 0, GROUP)
    stage.chmod(0o750)
    if old is None:
        if container:
            raise ValueError('Stop app before first installation')
        tree = work / 'tls'
        tree.mkdir()
        os.chown(tree, 0, GROUP)
        tree.chmod(0o750)
        stage.rename(tree / stage.name)
        (tree / 'current').symlink_to(stage.name)
        for name in FILES:
            (tree / name).symlink_to('current/' + name)
        tree.replace(tls)
        return 'staged'

    pair = tls / stage.name
    stage.rename(pair)
    try:
        switch(tls, work, pair.name)
    except OSError:
        remove_pair(pair)
        raise
    if container:
        try:
            restart(container, vpn, host, leaf)
        except Exception:
            switch(tls, work, old.name)
            remove_pair(pair)
            command('docker', 'restart', '--timeout', '30', container)
            raise
    remove_pair(old)
    return 'restarted' if container else 'staged'


def apply(install):
    env = CONFIG / 'project.env'
    tls = CONFIG / 'tls'
    old = previous(tls, install)
    if env.is_symlink():
        raise ValueError('Unexpected configuration link')
    settings = env.read_text()
    origin, = re.findall(r'^ADMIN_ORIGIN=(.*)$', settings, re.M)
    vpn, = re.findall(r'^VPN_ADDR=(.*)$', settings, re.M)
    if ipaddress.IPv6Address(vpn) not in ipaddress.ip_network('fc00::/7'):
        raise ValueError('Expected VPN address')

    with tempfile.TemporaryDirectory(dir=CONFIG) as tmp:
        work = Path(tmp)
        stage = work / ('pair-' + work.name)
        stage.mkdir()
        for name in FILES:
            target = stage / name
            target.write_bytes((SOURCE / name).read_bytes())
            os.chown(target, 0, GROUP)
            target.chmod(0o640)
        host, leaf = validate(stage)
        expected = 'https://' + host + ':8081'
        if origin != expected and not (install and not origin):
            raise ValueError('Certificate does not match ADMIN_ORIGIN')
        if not origin:
            updated = re.sub(r'^ADMIN_ORIGIN=$', 'ADMIN_ORIGIN=' + expected, settings, flags=re.M)
            (work / 'env').write_text(updated)
            (work / 'env').chmod(0o600)
        result = activate(tls, old, stage, vpn, host, leaf)
        if not origin:
            (work / 'env').replace(env)
        return result


def main():
    install = sys.argv[1:] == ['--install']
    if not install and os.environ.get('RENEWED_LINEAGE') != str(SOURCE):
        return
    if os.geteuid() != 0:
        sys.exit('Run as root')
    os.umask(0o077)
    os.environ['PATH'] = '/usr/sbin:/usr/bin:/sbin:/bin'
    with (CONFIG / '.tls.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if install and (HOOK.is_symlink() or (HOOK.exists() and HOOK.read_bytes() != Path(__file__).read_bytes())):
            sys.exit('Existing deploy hook differs')
        result = apply(install)
        if install:
            HOOK.parent.mkdir(parents=True, exist_ok=True)
            command('install', '-o', 'root', '-g', 'root', '-m', '0700', __file__, HOOK)
        print('tls=' + result)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as err:
        sys.exit('TLS deployment failed: ' + type(err).__name__)
