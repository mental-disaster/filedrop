import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export function certificates(directory) {
  const tls = join(directory, 'tls')
  mkdirSync(tls, { recursive: true, mode: 0o755 })
  execFileSync(process.env.OPENSSL || 'openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-days', '1', '-subj', '/CN=localhost', '-keyout', 'privkey.pem', '-out', 'fullchain.pem',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'extendedKeyUsage=serverAuth',
    '-addext', 'subjectAltName=IP:127.0.0.1,IP:::1'
  ], { cwd: tls, stdio: 'pipe' })
  for (const file of ['privkey.pem', 'fullchain.pem']) {
    chmodSync(join(tls, file), 0o644)
  }
  return tls
}

export function composeFor(directory, project, sharing = true) {
  const env = {
    ...process.env, APP_IMAGE: process.env.TEST_IMAGE || 'filedrop-test:local',
    COMPOSE_FILE: ['compose.yml', 'test/compose.yml'].join(delimiter),
    COMPOSE_PROJECT_NAME: project, TEST_TLS: join(directory, 'tls'), COMPOSE_PROFILES: sharing ? 'download' : '',
    TEST_DOWNLOAD_ORIGIN: sharing ? 'https://127.0.0.1:18085' : '',
    COMPOSE_DISABLE_ENV_FILE: '1', VPN_ADDR: '::1', DEVICES: '{}',
    ADMIN_ORIGIN: 'https://127.0.0.1:18081'
  }
  return (...args) => execFileSync('docker', ['compose', ...args], { env, stdio: 'inherit' })
}
