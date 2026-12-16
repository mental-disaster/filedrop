import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import { Store } from './db.js'
import { Storage } from './storage.js'
import { settings, checkStorage } from './config.js'
import { admin } from './admin.js'
import { hooks } from './hooks.js'
import { refreshHost } from './status.js'

process.umask(0o077)
const config = settings()
checkStorage(config)
const https = { cert: readFileSync(config.cert), key: readFileSync(config.key), minVersion: 'TLSv1.2' }
const server = new X509Certificate(https.cert)
const ca = new X509Certificate(readFileSync(config.ca))
const host = new URL(config.origin).hostname.replace(/^\[|\]$/g, '')
if (!server.checkPrivateKey(createPrivateKey(https.key)) || !server.verify(ca.publicKey) || !ca.ca ||
    !(isIP(host) ? server.checkIP(host) : server.checkHost(host))) throw Error('Invalid TLS certificate')
config.certificates = { server, ca }
const store = new Store(config.database, config.limits)
const storage = new Storage(store, config)
const dashboard = admin(store, storage, config, { https })
const receiver = hooks(store, storage)
let hashing
function maintenance() {
  storage.reconcile()
  if (!storage.hashing) hashing = storage.hashPending()
  try {
    config.results = refreshHost(store, config)
  } catch {
    store.log('anomaly', {}, {}, { reason: 'host_status' })
  }
}

store.log('started')
maintenance()
await dashboard.listen({ host: config.adminHost, port: 8081 })
await receiver.listen({ host: config.hookHost, port: 8082 })
const timer = setInterval(maintenance, 60000)
console.info('Filedrop ready')

async function stop() {
  if (storage.stopping) return
  storage.stopping = true
  clearInterval(timer)
  await Promise.all([dashboard.close(), receiver.close(), hashing])
  store.close()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
