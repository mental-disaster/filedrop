#!/usr/bin/env python3
import datetime
import fcntl
import ipaddress
import json
import os
import re
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import urlopen

ROOT = Path('/opt/filedrop')
DATA = Path('/srv/filedrop')
STATUS = DATA / 'status'
PRIVATE = Path('/var/lib/filedrop')
CONFIG = Path('/etc/filedrop')
COMPOSE = '/usr/local/sbin/filedrop-compose'
DATABASE = DATA / 'state' / 'state.sqlite'
AGENT = PRIVATE / 'agent.json'
ADMIN_EVENTS = ('admin_visit', 'admin_denied', 'download', 'code_issued', 'code_revoked',
                'file_deleted', 'upload_cancelled', 'lockdown', 'push_subscribed',
                'push_unsubscribed', 'push_test')
ALERTS = {'anomaly': '이상 이벤트', 'first': '새 VPN 접속지', 'unknown': '미등록 관리 기기',
          'daily_failed': '일일 알림 실패', 'push_test': '시험 알림'}


def command(*args, timeout=15):
    return subprocess.check_output(args, text=True, timeout=timeout, stderr=subprocess.DEVNULL).strip()


def load(path, fallback):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return fallback


def save(path, data):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(data, out, ensure_ascii=False)
        if path.parent == STATUS:
            os.chown(tmp, 0, 12001)
            os.chmod(tmp, 0o640)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def peer_status(allowed, endpoints):
    addresses = {}
    for line in allowed.splitlines():
        peer, *routes = line.split()
        if not routes or routes[0] == '(none)':
            continue
        addresses[peer] = str(ipaddress.ip_interface(routes[0]).ip)
    result = {}
    for line in endpoints.splitlines():
        peer, endpoint = line.split()
        if endpoint == '(none)' or peer not in addresses:
            continue
        address = endpoint.rsplit(':', 1)[0].strip('[]')
        result[addresses[peer]] = str(ipaddress.ip_address(address))
    return result


def read_db():
    if not DATABASE.is_file() or DATABASE.is_symlink():
        raise ValueError('Database unavailable')
    db = sqlite3.connect(DATABASE.as_uri() + '?mode=ro', uri=True, timeout=5)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA trusted_schema=OFF')
    db.execute('PRAGMA query_only=ON')
    return db


def targets(subs):
    mapping = {}
    for item in subs:
        try:
            url = urlsplit(item['endpoint'])
            host = url.hostname or ''
            if (url.scheme != 'https' or url.username or url.password or url.port or
                    not re.fullmatch(r'(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|'
                                     r'(?:[a-z0-9-]+\.)+notify\.windows\.com|[a-z0-9-]+\.push\.apple\.com)', host)):
                continue
            if host in mapping:
                continue
            for entry in socket.getaddrinfo(host, 443, socket.AF_INET, socket.SOCK_STREAM):
                addr = ipaddress.ip_address(entry[4][0])
                if addr.is_global and not addr.is_multicast:
                    mapping[host] = str(addr)
                    break
        except (ValueError, OSError):
            continue
    return mapping


def send(subs, message):
    hosts = targets(subs)
    if not hosts:
        raise RuntimeError('No push service available')
    extra = {'services': {'push': {'extra_hosts': hosts}}}
    job = {'message': message, 'subscriptions': subs}
    with tempfile.NamedTemporaryFile('w', dir='/run', suffix='.json') as config:
        json.dump(extra, config)
        config.flush()
        result = subprocess.run([
            'docker', 'compose', '--env-file', str(CONFIG / 'project.env'), '-p', 'filedrop',
            '-f', str(ROOT / 'compose.yml'), '-f', config.name, '--profile', 'notify', 'run',
            '--rm', '-T', '--no-deps', '--pull', 'never', 'push'
        ], input=json.dumps(job), text=True, cwd=ROOT, timeout=90, capture_output=True, check=True)
    received = json.loads(result.stdout)
    allowed = {sub['id'] for sub in subs}
    results = [{key: int(row[key]) for key in ('id', 'at', 'status')}
               for row in received if row.get('id') in allowed]
    save(STATUS / 'push.json', results)
    if not any(200 <= row['status'] < 300 for row in results):
        raise RuntimeError('All push deliveries failed')


def add_signal(state, key, row=None):
    item = state.setdefault('pending', {}).setdefault(key, {'count': 0})
    item['count'] += 1
    if row is not None:
        item.update(device=(row['device'] or '')[:64], ip=(row['ip'] or '')[:48])


def collect(db, state, now):
    cursor = state.get('cursor', 0)
    maximum = db.execute('SELECT coalesce(max(id),0) FROM events').fetchone()[0]
    if maximum < cursor:
        cursor = 0
    for row in db.execute('SELECT type,ip,device,detail FROM events WHERE id>? AND id<=? ORDER BY id', (cursor, maximum)):
        kind = row['type']
        if kind in ('anomaly', 'push_test'):
            add_signal(state, kind, row)
        elif kind in ADMIN_EVENTS and not row['device'] and row['ip']:
            add_signal(state, 'unknown', row)
        elif kind == 'vpn_change' and json.loads(row['detail'] or '{}').get('first'):
            add_signal(state, 'first', row)
    state['cursor'] = maximum
    state['tick'] = now


def ready_alerts(state, now):
    last = state.get('sent', {})
    keys = [key for key in state.get('pending', {})
            if key == 'push_test' or now - last.get(key, 0) >= 3600]
    lines = []
    for key in keys:
        entry = state['pending'][key]
        lines.append(' '.join(str(text) for text in [
            ALERTS[key], str(entry['count']) + '건', entry.get('device'), entry.get('ip')
        ] if text))
    return keys, {'title': 'Filedrop · 알림', 'body': '\n'.join(lines), 'tag': 'filedrop-alert'}


def summarize(db, now):
    start = now - 86400
    counts = dict(db.execute('SELECT type,count(*) FROM events WHERE at>=? GROUP BY type', (start,)))
    distinct = db.execute("SELECT count(DISTINCT ip) FROM events WHERE type='upload_denied' AND at>=?", (start,)).fetchone()[0]
    unknown = db.execute('SELECT count(*) FROM events WHERE ip IS NOT NULL AND device IS NULL AND at>=? '
                         'AND type IN (' + ','.join('?' for _ in ADMIN_EVENTS) + ')', (start, *ADMIN_EVENTS)).fetchone()[0]
    first = db.execute("SELECT count(*) FROM events WHERE type='vpn_change' AND at>=? "
                       "AND json_extract(detail,'$.first')=1", (start,)).fetchone()[0]
    return (f"업로드 {counts.get('upload_finished', 0)} · 다운로드 {counts.get('download', 0)} · "
            f"코드 발급 {counts.get('code_issued', 0)}\n"
            f"업로드 거부 {counts.get('upload_denied', 0)} (IP {distinct}) · 관리 거부 {counts.get('admin_denied', 0)}\n"
            f"관리 접속 {counts.get('admin_visit', 0)} · 미등록 {unknown} · 이상 {counts.get('anomaly', 0)}\n"
            f"VPN 변경 {counts.get('vpn_change', 0)} · 새 대역 {first}")


def journal_counts(log, kernel, vpn):
    logins, outside, oom = 0, 0, 0
    sources = set()
    for line in log.splitlines():
        found = re.search(r'(Accepted|Failed|Invalid user|Connection closed|Disconnected from).*?\b(?:from |by )?([0-9a-fA-F:.]+) port \d+', line)
        if not found:
            continue
        try:
            ip = ipaddress.ip_address(found[2])
        except ValueError:
            continue
        if found[1] == 'Accepted':
            logins += 1
            sources.add(ip)
        if ip not in vpn and (found[1] in ('Accepted', 'Failed', 'Invalid user') or '[preauth]' in line):
            outside += 1
    for line in kernel.splitlines():
        if 'Killed process' in line and 'out of memory' in line.lower():
            oom += 1
    return f'SSH 성공 {logins} (IP {len(sources)}) · VPN 밖 SSH 기록 {outside} · OOM {oom}'


def disk(path):
    space = shutil.disk_usage(path)
    return round(100 * space.used / space.total)


def deployment(state, now, image):
    repo, running = image.split('@')
    if not re.fullmatch('[a-z0-9_-]+/[a-z0-9._-]+', repo):
        raise ValueError('Unexpected repository')
    with urlopen('https://hub.docker.com/v2/repositories/' + repo + '/tags/main', timeout=10) as response:
        latest = json.load(response)['digest']
    if not re.fullmatch('sha256:[0-9a-f]{64}', latest):
        raise ValueError('Unexpected tag')
    if latest == running:
        state.pop('update', None)
        return '최신 이미지 적용됨'
    if state.get('update', {}).get('digest') != latest:
        state['update'] = {'digest': latest, 'since': now}
    return f"이미지 적용 대기 {(now - state['update']['since']) // 86400}일"


def patch_status(now):
    path = Path('/var/log/unattended-upgrades/unattended-upgrades.log')
    installed, failures = 0, 0
    if path.exists():
        with path.open(errors='replace') as stream:
            for line in stream:
                try:
                    date = datetime.datetime.strptime(line[:19], '%Y-%m-%d %H:%M:%S').timestamp()
                except ValueError:
                    continue
                if date < now - 86400:
                    continue
                if 'All upgrades installed' in line:
                    installed += 1
                elif 'ERROR' in line or 'Exception' in line:
                    failures += 1
    reboot = Path('/run/reboot-required')
    pending = f'재부팅 대기 {max(0, now - int(reboot.stat().st_mtime)) // 86400}일' if reboot.exists() else '재부팅 불필요'
    return f'자동 패치 성공 {installed}회 · 오류 {failures} · {pending}'


def daily(db, state, now, subs):
    env = dict(line.split('=', 1) for line in (CONFIG / 'project.env').read_text().splitlines()
               if '=' in line and not line.startswith('#'))
    text = [summarize(db, now)]
    def include(label, action):
        try:
            text.append(action())
        except (ValueError, OSError, KeyError, subprocess.SubprocessError):
            text.append(label + ' 확인 실패')
    include('SSH·OOM', lambda: journal_counts(
        command('journalctl', '--since', '24 hours ago', '-u', 'ssh.service', '-o', 'cat', '--no-pager'),
        command('journalctl', '--since', '24 hours ago', '-k', '-o', 'cat', '--no-pager'),
        ipaddress.ip_network(env['VPN_ADDR'] + '/64', strict=False)))
    include('보안 패치', lambda: patch_status(now))
    include('이미지', lambda: deployment(state, now, env['APP_IMAGE']))
    tick = '정상' if now - state.get('tick', 0) < 180 else '지연'
    text.append(f"디스크 / {disk('/')}% · 데이터 {disk(DATA / 'data')}% · 1분 타이머 {tick}")
    def containers():
        running = set(command(COMPOSE, 'ps', '--services', '--status', 'running').splitlines())
        names = {'app', 'page', 'tusd'}
        started = command('docker', 'events', '--since', str(now-86400), '--until', str(now),
                          '--filter', 'label=com.docker.compose.project=filedrop', '--filter', 'event=start',
                          '--format', '{{index .Actor.Attributes "com.docker.compose.service"}}')
        return f"컨테이너 {len(names & running)}/3 · 기동 {sum(s in names for s in started.splitlines())}회"
    include('컨테이너', containers)
    for label, name in [('서버', 'server.crt'), ('CA', 'ca.crt')]:
        def certificate():
            value = command('openssl', 'x509', '-in', CONFIG / 'tls' / name, '-noout', '-enddate')
            days = int((ssl.cert_time_to_seconds(value.split('=', 1)[1]) - now + 86399) // 86400)
            level = '긴급' if days <= 14 else '경고' if days <= 60 else ''
            return f'{label} 인증서 {days}일 {level}'.strip()
        include(label, certificate)
    results = load(STATUS / 'push.json', [])
    failed = sum(not 200 <= r['status'] < 300 for r in results)
    text.append(f'구독 {len(subs)} · 지난 전송 실패 {failed}')
    return {'title': 'Filedrop · 지난 24시간', 'body': '\n'.join(text), 'tag': 'filedrop-daily'}


def run(mode):
    now = int(time.time())
    state = load(AGENT, {})
    if mode == 'tick':
        save(STATUS / 'peers.json', peer_status(command('wg', 'show', 'wg0', 'allowed-ips'),
                                              command('wg', 'show', 'wg0', 'endpoints')))
    elif mode == 'failure':
        add_signal(state, 'daily_failed')
        save(AGENT, state)
        return
    db = read_db()
    try:
        subs = [dict(row) for row in db.execute('SELECT id,endpoint,p256dh,auth FROM push_subscriptions')]
        if mode == 'tick':
            collect(db, state, now)
            keys, message = ready_alerts(state, now)
        elif mode == 'daily':
            keys = []
            message = daily(db, state, now, subs)
        else:
            raise ValueError('Unknown mode')
    finally:
        db.close()
    save(AGENT, state)
    if not subs or (mode == 'tick' and not keys):
        return
    send(subs, message)
    for key in keys:
        del state['pending'][key]
        state.setdefault('sent', {})[key] = now
    if mode == 'daily':
        state['daily'] = now
    save(AGENT, state)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        with (PRIVATE / 'monitor.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            run(sys.argv[1])
    except Exception as error:
        print('Monitor failed:', type(error).__name__, file=sys.stderr)
        sys.exit(1)
