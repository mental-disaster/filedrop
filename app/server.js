import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { X509Certificate, createPrivateKey } from 'node:crypto'
import { Store } from './db.js'
import { Storage } from './storage.js'
import { settings, checkStorage } from './config.js'
import { admin } from './admin.js'
import { hooks } from './hooks.js'
import { refreshHost } from './status.js'
import { transfers } from './transfers.js'
import { once } from 'node:events'

process.umask(0o077)
const config = settings()
checkStorage(config)
const https = { cert: readFileSync(config.cert), key: readFileSync(config.key), minVersion: 'TLSv1.2' }
const server = new X509Certificate(https.cert)
const host = new URL(config.origin).hostname.replace(/^\[|\]$/g, '')
if (!server.checkPrivateKey(createPrivateKey(https.key)) || server.ca ||
    Date.parse(server.validFrom) > Date.now() || Date.parse(server.validTo) <= Date.now() ||
    !(isIP(host) ? server.checkIP(host) : server.checkHost(host))) throw Error('Invalid TLS certificate')
config.certificates = { server }
const store = new Store(config.database, config.limits)
const storage = new Storage(store, config)
const dashboard = admin(store, storage, config, { https })
const receiver = hooks(store, storage)
const shares = config.downloadOrigin ? transfers(storage) : null
let hashing
function maintenance() {
  storage.reconcile()
  if (!storage.hashing) hashing = storage.hashPending()
  try {
    refreshHost(store, config)
  } catch {
    store.log('anomaly', {}, {}, { reason: 'host_status' })
  }
}

store.log('started')
maintenance()
await dashboard.listen({ host: config.adminHost, port: 8081 })
if (shares) {
  shares.listen(8085, config.shareHost)
  await once(shares, 'listening')
}
await receiver.listen({ host: config.hookHost, port: 8082 })
const timer = setInterval(maintenance, 60000)
console.info('Filedrop ready')

async function stop() {
  if (storage.stopping) return
  storage.stopping = true
  clearInterval(timer)
  if (shares) {
    const closed = once(shares, 'close')
    shares.close()
    storage.links.cancelStreams()
    shares.closeAllConnections()
    await closed
  }
  await Promise.all([dashboard.close(), receiver.close(), hashing])
  store.close()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
