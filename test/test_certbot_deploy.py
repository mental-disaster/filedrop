from contextlib import ExitStack
import os
from pathlib import Path
import ssl
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from server import certbot_deploy as deploy


class Deploy(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.config = self.root / 'config'
        self.source = self.root / 'live' / 'filedrop-admin'
        self.tls = self.config / 'tls'
        self.env = self.config / 'project.env'
        self.config.mkdir()
        self.source.mkdir(parents=True)
        self.settings = 'VPN_ADDR=fd00::10\nADMIN_ORIGIN=\nDOWNLOAD_ORIGIN=\n'
        self.env.write_text(self.settings)
        stack.enter_context(patch.multiple(deploy, CONFIG=self.config, SOURCE=self.source))
        self.running = stack.enter_context(patch.object(deploy, 'running_app', return_value=None))
        if os.geteuid():
            stack.enter_context(patch.object(os, 'chown'))
        stack.enter_context(patch.dict(os.environ, {'SSL_CERT_FILE': str(self.root / 'issuer.pem')}))
        self.openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384',
                     '-nodes', '-days', '1', '-subj', '/CN=Local test issuer',
                     '-addext', 'basicConstraints=critical,CA:true',
                     '-keyout', 'issuer.key', '-out', 'issuer.pem')
        self.issue()

    def openssl(self, *args):
        subprocess.run(['openssl', *args], cwd=self.root, check=True, capture_output=True)

    def issue(self, name='admin.example.org'):
        self.openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384',
                     '-nodes', '-subj', '/CN=test', '-keyout', self.source / 'privkey.pem',
                     '-out', 'request.csr')
        (self.root / 'extensions').write_text('subjectAltName=DNS:' + name + '\nextendedKeyUsage=serverAuth\n')
        self.openssl('x509', '-req', '-in', 'request.csr', '-CA', 'issuer.pem', '-CAkey',
                     'issuer.key', '-days', '1', '-extfile', 'extensions', '-out', self.source / 'fullchain.pem')

    def assert_pair(self):
        for name in deploy.FILES:
            self.assertEqual((self.tls / name).read_bytes(), (self.source / name).read_bytes())
        for path in [self.tls, self.tls / 'current', *(self.tls / name for name in deploy.FILES)]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o750 if path.is_dir() else 0o640)
            if not os.geteuid():
                self.assertEqual((path.stat().st_uid, path.stat().st_gid), (0, 12001))
        self.assertEqual(len(list(self.tls.glob('pair-*'))), 1)

    def test_install_and_stopped_renewal(self):
        self.assertEqual(deploy.apply(True), 'staged')
        self.assertEqual(self.env.read_text(), self.settings.replace(
            'ADMIN_ORIGIN=', 'ADMIN_ORIGIN=https://admin.example.org:8081'))
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        self.assert_pair()
        mount = self.tls.stat().st_ino
        self.assertEqual(deploy.apply(True), 'unchanged')
        self.issue()
        with patch.object(deploy, 'restart') as restart:
            self.assertEqual(deploy.apply(False), 'staged')
            restart.assert_not_called()
        self.assertEqual(mount, self.tls.stat().st_ino)
        self.assert_pair()

    def test_running_renewal(self):
        deploy.apply(True)
        self.running.return_value = 'a' * 64
        with patch.object(deploy, 'restart') as restart:
            self.assertEqual(deploy.apply(False), 'unchanged')
            restart.assert_not_called()
            self.issue()
            self.assertEqual(deploy.apply(False), 'restarted')
            restart.assert_called_once_with('a' * 64, 'fd00::10', 'admin.example.org',
                                            deploy.validate(self.source)[1])
        self.assert_pair()

    def test_wrong_host_and_mismatched_key_keep_old_files(self):
        deploy.apply(True)
        previous = os.readlink(self.tls / 'current')
        self.issue('other.example.org')
        with self.assertRaises(ValueError):
            deploy.apply(False)
        (self.source / 'privkey.pem').write_bytes((self.tls / 'privkey.pem').read_bytes())
        with self.assertRaises(ssl.SSLError):
            deploy.apply(False)
        self.assertEqual(os.readlink(self.tls / 'current'), previous)
        deploy.validate(self.tls)

    def test_untrusted_certificate_is_not_installed(self):
        with patch.dict(os.environ, {'SSL_CERT_FILE': str(self.root / 'missing')}):
            with self.assertRaises(subprocess.CalledProcessError):
                deploy.apply(True)
        self.assertFalse(self.tls.exists())
        self.assertEqual(self.env.read_text(), self.settings)

    def test_failed_restart_restores_pair(self):
        deploy.apply(True)
        old = os.readlink(self.tls / 'current')
        self.issue()
        self.running.return_value = 'a' * 64
        run = deploy.command
        with patch.object(deploy, 'restart', side_effect=RuntimeError('bad response')), \
             patch.object(deploy, 'command') as command:
            command.side_effect = lambda *args: b'' if args[0] == 'docker' else run(*args)
            with self.assertRaises(RuntimeError):
                deploy.apply(False)
            command.assert_called_with('docker', 'restart', '--timeout', '30', 'a' * 64)
        self.assertEqual(os.readlink(self.tls / 'current'), old)
        self.assertEqual(len(list(self.tls.glob('pair-*'))), 1)
        deploy.validate(self.tls)

    def test_unmanaged_directory_is_preserved(self):
        self.tls.mkdir()
        existing = self.tls / 'privkey.pem'
        existing.write_text('untouched')
        with self.assertRaises(ValueError):
            deploy.apply(True)
        self.assertEqual(existing.read_text(), 'untouched')

    def test_unexpected_key_link_is_rejected(self):
        deploy.apply(True)
        key = self.tls / 'current' / 'privkey.pem'
        key.unlink()
        other = self.root / 'unrelated'
        other.write_text('untouched')
        key.symlink_to(other)
        with self.assertRaises(ValueError):
            deploy.apply(False)
        self.assertEqual(other.read_text(), 'untouched')

    def test_multiple_domains_do_not_choose_an_origin(self):
        self.issue('admin.example.org,DNS:other.example.org')
        with self.assertRaises(ValueError):
            deploy.apply(True)
        self.assertEqual(self.env.read_text(), self.settings)
        self.assertFalse(self.tls.exists())

    def test_no_install_over_running_app(self):
        self.running.return_value = 'a' * 64
        with self.assertRaises(ValueError):
            deploy.apply(True)
        self.assertEqual(self.env.read_text(), self.settings)
        self.assertFalse(self.tls.exists())

    def test_unrelated_certificate_is_ignored(self):
        with patch.object(deploy.sys, 'argv', ['hook']), \
             patch.dict(os.environ, {'RENEWED_LINEAGE': '/etc/letsencrypt/live/other'}):
            deploy.main()
        self.assertFalse(self.tls.exists())
        self.running.assert_not_called()
