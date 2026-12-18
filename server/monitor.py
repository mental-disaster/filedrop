#!/usr/bin/env python3
import datetime
import fcntl
import ipaddress
import json
import math
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.request import urlopen

DATA = Path('/srv/filedrop')
STATUS = DATA / 'status'
PRIVATE = Path('/var/lib/filedrop')
CONFIG = Path('/etc/filedrop')
COMPOSE = '/usr/local/sbin/filedrop-compose'
DATABASE = DATA / 'state' / 'state.sqlite'
AGENT = PRIVATE / 'agent.json'
ADMIN_EVENTS = ('admin_visit', 'admin_denied', 'download', 'code_issued', 'code_revoked',
                'file_deleted', 'upload_cancelled', 'lockdown', 'link_issued', 'link_revoked')
ALERTS = {'anomaly': '이상 이벤트', 'first': '새 VPN 접속지', 'unknown': '미등록 관리 기기',
          'daily_failed': '일일 요약 실패'}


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


def add_signal(state, key):
    item = state.setdefault('pending', {}).setdefault(key, {'count': 0})
    item['count'] += 1


def collect(db, state, now):
    cursor = state.get('cursor', 0)
    maximum = db.execute('SELECT coalesce(max(id),0) FROM events').fetchone()[0]
    if maximum < cursor:
        cursor = 0
    for row in db.execute('SELECT type,ip,device,detail FROM events WHERE id>? AND id<=? ORDER BY id', (cursor, maximum)):
        kind = row['type']
        if kind == 'anomaly':
            add_signal(state, kind)
        elif kind in ADMIN_EVENTS and not row['device'] and row['ip']:
            add_signal(state, 'unknown')
        elif kind == 'vpn_change' and json.loads(row['detail'] or '{}').get('first'):
            add_signal(state, 'first')
    state['cursor'] = maximum


def ready_alerts(state, now):
    last = state.get('sent', {})
    keys = [key for key in state.get('pending', {})
            if now - last.get(key, 0) >= 3600]
    lines = [f"{ALERTS[key]} {state['pending'][key]['count']}건" for key in keys]
    return keys, '\n'.join(lines)


def summarize(db, now):
    start = now - 86400
    counts = dict(db.execute('SELECT type,count(*) FROM events WHERE at>=? GROUP BY type', (start,)))
    distinct = db.execute("SELECT count(DISTINCT ip) FROM events WHERE type='upload_denied' AND at>=?", (start,)).fetchone()[0]
    unknown = db.execute('SELECT count(*) FROM events WHERE ip IS NOT NULL AND device IS NULL AND at>=? '
                         'AND type IN (' + ','.join('?' for _ in ADMIN_EVENTS) + ')', (start, *ADMIN_EVENTS)).fetchone()[0]
    first = db.execute("SELECT count(*) FROM events WHERE type='vpn_change' AND at>=? "
                       "AND json_extract(detail,'$.first')=1", (start,)).fetchone()[0]
    return (f"업로드 {counts.get('upload_finished', 0)} · 다운로드 {counts.get('download', 0)} · "
            f"공개 다운로드 {counts.get('public_download', 0)} · 코드 발급 {counts.get('code_issued', 0)}\n"
            f"업로드 거부 {counts.get('upload_denied', 0)} (IP {distinct}) · 관리 거부 {counts.get('admin_denied', 0)}\n"
            f"관리 접속 {counts.get('admin_visit', 0)} · 미등록 {unknown} · 이상 {counts.get('anomaly', 0)}\n"
            f"VPN 변경 {counts.get('vpn_change', 0)} · 새 대역 {first}")


def journal_counts(log):
    sources = set()
    logins = 0
    for line in log.splitlines():
        found = re.search(r'Accepted .*? from ([0-9a-fA-F:.]+) port \d+', line)
        if found:
            logins += 1
            sources.add(found[1])
    return f'SSH 성공 {logins} (IP {len(sources)})'


def measure(action):
    try:
        return action()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError, sqlite3.Error):
        return None


def disk(path):
    space = shutil.disk_usage(path)
    return round(100 * space.used / space.total)


def deployment(state, now):
    env = dict(line.split('=', 1) for line in (CONFIG / 'project.env').read_text().splitlines()
               if '=' in line and not line.startswith('#'))
    repo, running = env['APP_IMAGE'].split('@')
    if not re.fullmatch('[a-z0-9_-]+/[a-z0-9._-]+', repo) or not re.fullmatch('sha256:[0-9a-f]{64}', running):
        raise ValueError('Unexpected image')
    with urlopen('https://hub.docker.com/v2/repositories/' + repo + '/tags/main', timeout=10) as response:
        latest = json.load(response)['digest']
    if not re.fullmatch('sha256:[0-9a-f]{64}', latest):
        raise ValueError('Unexpected tag')
    if latest == running:
        state.pop('update', None)
        return {'pending': False, 'days': 0}
    if state.get('update', {}).get('digest') != latest:
        state['update'] = {'digest': latest, 'since': now}
    return {'pending': True, 'days': max(0, now - state['update']['since']) // 86400}


def patch_status(now):
    installed, failures = 0, 0
    with Path('/var/log/unattended-upgrades/unattended-upgrades.log').open(errors='replace') as stream:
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
    return {'installed': installed, 'failures': failures}


def reboot_status(now):
    try:
        at = Path('/run/reboot-required').stat().st_mtime
    except FileNotFoundError:
        return {'pending': False, 'days': 0}
    return {'pending': True, 'days': max(0, now - int(at)) // 86400}


def containers():
    names = set(command(COMPOSE, 'config', '--services').splitlines())
    if not names:
        raise ValueError('No services')
    ids = command(COMPOSE, 'ps', '-a', '-q').splitlines()
    running = set()
    restarts = 0
    if ids:
        template = ('{{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} '
                    '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}')
        for row in command('docker', 'inspect', '--type', 'container', '--format', template, *ids).splitlines():
            name, status, health, count = row.split()
            if name in names:
                if status == 'running' and health in ('healthy', 'none'):
                    running.add(name)
                restarts += int(count)
    return {'running': len(running), 'expected': len(names), 'restarts': restarts}


def memory_kills():
    lines = command('journalctl', '--since', '24 hours ago', '-k', '-o', 'cat', '--no-pager')
    return sum('killed process' in line.lower() and 'out of memory' in line.lower()
               for line in lines.splitlines())


def certificate(now):
    value = command('openssl', 'x509', '-in', CONFIG / 'tls/fullchain.pem', '-noout', '-dates')
    fields = dict(line.split('=', 1) for line in value.splitlines())
    start = ssl.cert_time_to_seconds(fields['notBefore'])
    expires = ssl.cert_time_to_seconds(fields['notAfter'])
    days = math.ceil((expires - now) / 86400)
    lifetime = (expires - start) / 86400
    urgent = min(30, math.ceil(lifetime / 10))
    warning = min(90, math.ceil(lifetime / 3))
    level = '긴급' if days <= urgent else '경고' if days <= warning else ''
    return f'서버 인증서 {days}일 {level}'.strip()


def read_events(action):
    db = read_db()
    try:
        return action(db)
    finally:
        db.close()


def tick(state, now):
    peers = measure(lambda: peer_status(command('wg', 'show', 'wg0', 'allowed-ips'),
                                        command('wg', 'show', 'wg0', 'endpoints')))
    if peers is not None:
        save(STATUS / 'peers.json', peers)
    def update(db):
        collect(db, state, now)
        return True
    database = measure(lambda: read_events(update)) is True
    state['tick'] = now
    save(STATUS / 'health.json', {
        'at': now, 'database': database, 'peers': peers is not None,
        'root': measure(lambda: disk('/')), 'data': measure(lambda: disk(DATA / 'data')),
        'reboot': measure(lambda: reboot_status(now)), 'containers': measure(containers),
        'dailyFailed': bool(state.get('daily_failed'))
    })
    keys, message = ready_alerts(state, now)
    if message:
        print(message)
    for key in keys:
        del state['pending'][key]
        state.setdefault('sent', {})[key] = now


def daily(state, now):
    summary = measure(lambda: read_events(lambda db: summarize(db, now)))
    ssh = measure(lambda: journal_counts(
        command('journalctl', '--since', '24 hours ago', '-u', 'ssh.service', '-o', 'cat', '--no-pager')))
    oom = measure(memory_kills)
    patches = measure(lambda: patch_status(now))
    image = measure(lambda: deployment(state, now))
    services = measure(containers)
    reboot = measure(lambda: reboot_status(now))
    save(STATUS / 'daily.json', {
        'at': now, 'database': summary is not None, 'oom': oom, 'patches': patches, 'image': image
    })
    lines = [summary or '앱 이력 확인 실패', ssh or 'SSH 확인 실패',
             f'OOM {oom}' if oom is not None else 'OOM 확인 실패']
    lines.append(f"자동 패치 성공 {patches['installed']}회 · 오류 {patches['failures']}회" if patches else '보안 패치 확인 실패')
    if reboot:
        lines.append(f"재부팅 대기 {reboot['days']}일" if reboot['pending'] else '재부팅 불필요')
    else:
        lines.append('재부팅 확인 실패')
    if image:
        lines.append(f"이미지 적용 대기 {image['days']}일" if image['pending'] else '최신 이미지 설정됨')
    else:
        lines.append('이미지 확인 실패')
    drives = measure(lambda: f"디스크 / {disk('/')}% · 데이터 {disk(DATA / 'data')}%")
    lines.append(drives or '디스크 확인 실패')
    lines.append('1분 타이머 ' + ('정상' if 0 <= now - state.get('tick', 0) < 180 else '지연'))
    if services:
        lines.append(f"컨테이너 {services['running']}/{services['expected']} · 자동 재시작 누적 {services['restarts']}회")
    else:
        lines.append('컨테이너 확인 실패')
    lines.append(measure(lambda: certificate(now)) or '서버 인증서 확인 실패')
    print('\n'.join(lines))
    state['daily'] = now
    state.pop('daily_failed', None)


def run(mode):
    now = int(time.time())
    state = load(AGENT, {})
    if mode == 'tick':
        tick(state, now)
    elif mode == 'daily':
        daily(state, now)
    elif mode == 'failure':
        add_signal(state, 'daily_failed')
        state['daily_failed'] = now
    else:
        raise ValueError('Unknown mode')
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
