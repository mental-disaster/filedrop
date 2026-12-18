import ipaddress
import sqlite3
import tempfile
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch
import unittest
from server import monitor as m
from server.configure import config_values


class Monitor(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.execute('CREATE TABLE events(id INTEGER PRIMARY KEY, type TEXT, ip TEXT, device TEXT, detail TEXT, at INTEGER)')
        self.state = {}

    def event(self, name, device=None, info=None, ip='192.0.2.5'):
        self.db.execute('INSERT INTO events(type,ip,device,detail,at) VALUES (?,?,?,?,100)', (name, ip, device, info))

    def test_hosts(self):
        allowed = 'a\t2001:db8::1/128\nb\t2001:db8::2/128\nc\t2001:db8::3/128'
        endpoints = 'b\t[2001:db8:3::6]:98\na\t203.0.113.2:80\nc\t(none)'
        self.assertEqual(m.peer_status(allowed, endpoints), {
            '2001:db8::1':'203.0.113.2', '2001:db8::2':'2001:db8:3::6'
        })

    def test_signals(self):
        self.event('admin_visit')
        self.event('admin_visit', 'phone')
        self.event('vpn_change', 'pc', '{"first":true}')
        self.event('vpn_change', 'pc', '{"first":false}')
        self.event('anomaly', info='{"name":"private.pdf"}', ip=None)
        self.event('upload_finished')
        self.event('upload_denied')
        m.collect(self.db, self.state, 10000)
        m.collect(self.db, self.state, 10001)
        self.assertEqual(self.state['pending']['unknown']['count'], 1)
        keys, message = m.ready_alerts(self.state, 10000)
        self.assertEqual(set(keys), {'first','unknown','anomaly'})
        self.assertNotIn('private.pdf', message)
        self.assertNotIn('192.0.2.5', message)
        self.state['sent'] = {'first':10000}
        self.assertNotIn('first', m.ready_alerts(self.state, 13599)[0])
        self.assertIn('first', m.ready_alerts(self.state, 13600)[0])
        m.add_signal(self.state, 'daily_failed')
        self.assertIn('daily_failed', m.ready_alerts(self.state, 14000)[0])
        text = m.summarize(self.db, 200)
        self.assertIn('업로드 1', text)
        self.assertIn('새 대역 1', text)
        self.assertNotIn('private.pdf', text)
        self.assertNotIn('192.0.2.5', text)

    def test_journal(self):
        logs = ('sshd: Accepted publickey for ubuntu from 192.0.2.13 port 5000 ssh2\n'
                'sshd: Failed password for test from 192.0.2.11 port 5001 ssh2\n'
                'sshd: Accepted publickey for tester from 2001:db8::2 port 222 ssh2')
        result = m.journal_counts(logs)
        self.assertIn('성공 2 (IP 2)', result)
        self.assertNotIn('VPN', result)
        with patch.object(m, 'command', return_value='Out of memory: Killed process 162'):
            self.assertEqual(m.memory_kills(), 1)

    def test_health_and_daily_survive_unavailable_database(self):
        with tempfile.TemporaryDirectory() as directory:
            status = Path(directory)
            output = StringIO()
            with patch.object(m, 'STATUS', status), patch.object(m.os, 'chown'), \
                    patch.object(m, 'read_db', side_effect=sqlite3.OperationalError('read-only WAL')), \
                    patch.object(m, 'command', return_value=''), patch.object(m, 'disk', return_value=42), \
                    patch.object(m, 'deployment', return_value={'days': 2, 'pending': True}), \
                    patch.object(m, 'patch_status', return_value={'installed': 1, 'failures': 2}), \
                    patch.object(m, 'containers', return_value={'running': 2, 'expected': 3, 'restarts': 7}), \
                    redirect_stdout(output):
                m.tick(self.state, 10000)
                m.daily(self.state, 10002)
            health = m.load(status / 'health.json', None)
            daily = m.load(status / 'daily.json', None)
            self.assertEqual(health['at'], 10000)
            self.assertFalse(health['database'])
            self.assertEqual(health['containers']['restarts'], 7)
            self.assertEqual(health['root'], 42)
            self.assertEqual(daily['at'], 10002)
            self.assertFalse(daily['database'])
            self.assertEqual(daily['image']['days'], 2)
            self.assertEqual(daily['patches']['failures'], 2)
            self.assertIn('앱 이력 확인 실패', output.getvalue())
            self.assertIn('컨테이너 2/3', output.getvalue())
            self.assertNotIn('VPN 밖 SSH', output.getvalue())

    def test_container_counts_ignore_unhealthy_and_foreign_services(self):
        records = 'app running healthy 2\npage running none 0\ntusd running unhealthy 1\nother running none 7'
        with patch.object(m, 'command', side_effect=['app\npage\ntusd', '1\n2\n3\n4', records]):
            self.assertEqual(m.containers(), {'running': 2, 'expected': 3, 'restarts': 3})
        with patch.object(m, 'command', side_effect=['app\npage\ntusd', '']):
            self.assertEqual(m.containers(), {'running': 0, 'expected': 3, 'restarts': 0})

    def test_expiration_levels_follow_certificate_lifetime(self):
        dates = 'notBefore=Jan  1 00:00:00 2026 GMT\nnotAfter=Apr  1 00:00:00 2026 GMT'
        end = m.ssl.cert_time_to_seconds(dates.split('notAfter=')[1])
        with patch.object(m, 'command', return_value=dates):
            for remaining, text in [(31, '31일'), (30, '30일 경고'), (10, '10일 경고'), (9, '9일 긴급')]:
                self.assertEqual(m.certificate(end - remaining * 86400), '서버 인증서 ' + text)

    def test_config(self):
        args = ({'fd00:1234::2':'Desktop'}, ipaddress.ip_address('fd00:1234::1'))
        image = 'example/receiver@sha256:' + '1'*64
        lines = config_values(image, *args)
        self.assertTrue(lines[2].startswith('DEVICES='))
        self.assertEqual(lines[3:], ['ADMIN_ORIGIN=', 'DOWNLOAD_ORIGIN='])
        with self.assertRaises(ValueError):
            config_values('example/receiver:latest', *args)
        with self.assertRaises(ValueError):
            config_values(image, {}, ipaddress.ip_address('192.0.2.10'))
