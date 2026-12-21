import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

from server import vpn_dns as dns


class VpnDns(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.multiple(dns, ENV=root / 'env', HOSTS=root / 'hosts',
                                          DROP_IN=root / 'resolved.conf.d' / '80-filedrop.conf'))
        self.config = 'VPN_ADDR=fd00:55::1\nADMIN_ORIGIN=https://admin.example.org:8081\n'
        dns.ENV.write_text(self.config)
        self.original = b'127.0.0.1 localhost\n::1 localhost # local only\n'
        dns.HOSTS.write_bytes(self.original)
        dns.HOSTS.chmod(0o640)
        self.address = 'fd00:55::1'
        self.network = stack.enter_context(patch.object(dns, 'check_network'))
        self.listener = stack.enter_context(patch.object(dns, 'check_listener'))
        self.command = stack.enter_context(patch.object(dns, 'command'))

    def test_install_repeat_remove(self):
        self.assertEqual(dns.apply(True), 'installed')
        self.network.assert_called_once_with(self.address)
        self.listener.assert_called_once_with(self.address, 'admin.example.org')
        self.assertEqual(dns.DROP_IN.read_text(), '[Resolve]\nDNSStubListenerExtra=fd00:55::1\n')
        self.assertEqual(dns.HOSTS.read_bytes(), b'fd00:55::1 admin.example.org # filedrop-vpn\n' + self.original)
        self.assertEqual(dns.HOSTS.stat().st_mode & 0o777, 0o640)
        self.assertEqual(dns.apply(True), 'unchanged')
        self.command.assert_called_once_with('systemctl', 'restart', 'systemd-resolved')
        unrelated = b'192.0.2.1 other.example.org\n'
        with dns.HOSTS.open('ab') as stream:
            stream.write(unrelated)
        self.assertEqual(dns.apply(False), 'removed')
        self.assertEqual(dns.apply(False), 'unchanged')
        self.assertFalse(dns.DROP_IN.exists())
        self.assertEqual(dns.HOSTS.read_bytes(), self.original + unrelated)
        self.assertEqual(dns.ENV.read_text(), self.config)

    def test_reject_wrong_network_and_invalid_origin(self):
        for config in (self.config.replace('fd00:55::1', '2001:db8::1'),
                       self.config.replace('https:', 'http:'),
                       self.config.replace('admin.', 'one two.'),
                       self.config.replace(':8081', ':443'), self.config * 2):
            dns.ENV.write_text(config)
            with self.assertRaises(ValueError):
                dns.apply(True)
        self.assertEqual(dns.HOSTS.read_bytes(), self.original)
        self.command.assert_not_called()

    def test_existing_alias_or_foreign_drop_in_is_not_replaced(self):
        original = self.original + b'192.0.2.5 other.example.org ADMIN.EXAMPLE.ORG.\n'
        dns.HOSTS.write_bytes(original)
        with self.assertRaises(ValueError):
            dns.apply(True)
        self.assertEqual(dns.HOSTS.read_bytes(), original)
        dns.HOSTS.write_bytes(self.original)
        dns.DROP_IN.parent.mkdir()
        dns.DROP_IN.write_text('existing\n')
        for install in (True, False):
            with self.assertRaises(ValueError):
                dns.apply(install)
        self.assertEqual(dns.DROP_IN.read_text(), 'existing\n')
        self.assertEqual(dns.HOSTS.read_bytes(), self.original)
        self.command.assert_not_called()

    def test_firewall_required_before_writing(self):
        self.network.side_effect = ValueError('firewall')
        with self.assertRaises(ValueError):
            dns.apply(True)
        self.assertEqual(dns.HOSTS.read_bytes(), self.original)
        self.assertFalse(dns.DROP_IN.exists())
        self.command.assert_not_called()

    def test_failed_listener_check_restores_original(self):
        self.listener.side_effect = RuntimeError('missing TCP')
        with self.assertRaises(RuntimeError):
            dns.apply(True)
        self.assertEqual(dns.HOSTS.read_bytes(), self.original)
        self.assertFalse(dns.DROP_IN.exists())
        self.assertEqual(self.command.call_count, 2)

    def test_refuse_symbolic_link(self):
        dns.DROP_IN.parent.mkdir()
        dns.DROP_IN.symlink_to(dns.ENV)
        with self.assertRaises(ValueError):
            dns.apply(True)
        self.assertEqual(dns.ENV.read_text(), self.config)
        self.assertEqual(dns.HOSTS.read_bytes(), self.original)
        self.command.assert_not_called()


class NetworkChecks(unittest.TestCase):
    def test_listener_must_own_both_sockets(self):
        udp = 'udp UNCONN 0 0 [fd00:55::1]:53 [::]:* users:(("systemd-resolve",pid=12,fd=8))\n'
        tcp = udp.replace('udp UNCONN', 'tcp LISTEN')
        for invalid in (udp, udp + tcp.replace('pid=12', 'pid=123'), udp + tcp.replace('::1', '::2')):
            with patch.object(dns, 'command', side_effect=['12\n', invalid]), self.assertRaises(RuntimeError):
                dns.check_listener('fd00:55::1', 'admin.example.org')
        answer = 'admin.example.org: fd00:55::1\n'
        with patch.object(dns, 'command', side_effect=['12\n', udp + tcp, answer]) as command:
            dns.check_listener('fd00:55::1', 'admin.example.org')
            self.assertIn('--network=no', command.call_args.args)
        with patch.object(dns, 'command', side_effect=['12\n', udp + tcp, 'admin.example.org: fd00:55::10\n']):
            with self.assertRaises(RuntimeError):
                dns.check_listener('fd00:55::1', 'admin.example.org')

    def test_firewall_and_wireguard_must_match(self):
        addresses = '[{"addr_info":[{},{"local":"fd00:55::1"},{}]}]'
        rule = 'iifname "wg0" ip6 daddr fd00:55::1 meta l4proto { tcp, udp } th dport 53 accept comment "filedrop-vpn-dns"'
        with patch.object(dns, 'command', side_effect=['', '', addresses, rule]):
            dns.check_network('fd00:55::1')
        for address, rules in ((addresses, ''), (addresses, rule.replace('wg0', 'eth0')),
                               (addresses.replace('::1', '::2'), rule)):
            with patch.object(dns, 'command', side_effect=['', '', address, rules]), self.assertRaises(ValueError):
                dns.check_network('fd00:55::1')
