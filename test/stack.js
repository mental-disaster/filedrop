import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

export function certificates(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const run = (...args) => execFileSync(process.env.OPENSSL || 'openssl', args, { cwd: directory, stdio: 'pipe' })
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes']
  run('req', '-x509', ...key, '-days', '2', '-subj', '/CN=Filedrop Disposable Test CA',
    '-keyout', 'ca.key', '-out', 'ca.crt', '-addext', 'basicConstraints=critical,CA:TRUE')
  run('req', '-new', ...key, '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr')
  writeFileSync(join(directory, 'server.ext'), 'basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,IP:::1\n')
  run('x509', '-req', '-days', '1', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key',
    '-CAcreateserial', '-extfile', 'server.ext', '-out', 'server.crt')
  const tls = join(directory, 'tls')
  mkdirSync(tls, { mode: 0o755 })
  for (const file of ['server.key', 'server.crt', 'ca.crt']) {
    copyFileSync(join(directory, file), join(tls, file))
    chmodSync(join(tls, file), 0o644)
  }
  return tls
}

export function composeFor(directory, project) {
  const env = {
    ...process.env, APP_IMAGE: process.env.TEST_IMAGE || 'filedrop-test:local',
    COMPOSE_FILE: ['compose.yml', 'test/compose.yml'].join(delimiter),
    COMPOSE_PROJECT_NAME: project, TEST_TLS: join(directory, 'tls'),
    COMPOSE_DISABLE_ENV_FILE: '1', VPN_ADDR: '::1', DEVICES: '{}',
    PUBLIC_ORIGIN: 'https://upload.example.org'
  }
  return (...args) => execFileSync('docker', ['compose', ...args], { env, stdio: 'inherit' })
}
