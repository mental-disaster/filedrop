import ipaddress
import sqlite3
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
        result = m.journal_counts(logs, 'Out of memory: Killed process 162', ipaddress.ip_network('2001:db8::/64'))
        self.assertIn('성공 2 (IP 2)', result)
        self.assertIn('기록 2', result)
        self.assertIn('OOM 1', result)

    def test_config(self):
        args = ({'fd00:1234::2':'Desktop'}, ipaddress.ip_address('fd00:1234::1'))
        image = 'example/receiver@sha256:' + '1'*64
        lines = config_values(image, *args)
        self.assertTrue(lines[2].startswith('DEVICES='))
        self.assertEqual(lines[3:], ['ADMIN_ORIGIN='])
        with self.assertRaises(ValueError):
            config_values('example/receiver:latest', *args)
        with self.assertRaises(ValueError):
            config_values(image, {}, ipaddress.ip_address('192.0.2.10'))
