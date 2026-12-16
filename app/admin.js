import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { clean } from './db.js'
import { normalizeIP, day } from './config.js'
import { certificateStatus } from './status.js'
import { validSubscription } from './push.js'
import { download } from './download.js'

const positive = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
const short = maxLength => ({ type: 'string', maxLength })
const object = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const idParams = { schema: { params: object({ id: { type: 'string', pattern: '^[1-9][0-9]{0,14}$' } }, ['id']) } }
const fileParams = { schema: { params: object({ id: { type: 'string', pattern: '^[a-f0-9]{32}$' } }, ['id']) } }

export function admin(store, storage, config, options = {}) {
  const server = Fastify({
    ...options, logger: false, requestTimeout: 15000, bodyLimit: 8192, trustProxy: false,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
  })
  const { origin, devices } = config
  const host = new URL(origin).host
  const lastSeen = new Map()
  server.decorateRequest('actor', null)
  server.addHook('onRequest', async (request, reply) => {
    const ip = normalizeIP(request.raw.socket.remoteAddress)
    const { headers, method } = request
    const actor = { ip, agent: clean(headers['user-agent'], 200), device: devices[ip] || null }
    request.actor = actor
    reply.headers({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer'
    })
    if (headers.host !== host || (headers.origin != null && headers.origin !== origin) ||
        (!['GET','HEAD'].includes(method) && headers.origin !== origin) ||
        headers['sec-fetch-site'] === 'cross-site') {
      store.log('admin_denied', actor, {}, { host: clean(headers.host, 255), origin: clean(headers.origin, 255) })
      return reply.code(403).send({ error: 'forbidden' })
    }
    const now = store.now()
    if (!lastSeen.has(ip) || now - lastSeen.get(ip) >= 600) store.log('admin_visit', actor)
    lastSeen.set(ip, now)
  })
  server.setErrorHandler((error, request, reply) => {
    const client = error.statusCode >= 400 && error.statusCode <= 499
    if (!client) console.error('Admin request failed', error.code || error.name)
    reply.code(client ? error.statusCode : 500).send({ error: client ? 'invalid_request' : 'server_error' })
  })
  server.setNotFoundHandler((request, reply) => reply.code(404).send({ error: 'missing' }))
  for (const [name, type] of Object.entries({
    'index.html': 'text/html; charset=utf-8', 'style.css': 'text/css; charset=utf-8',
    'admin.js': 'text/javascript; charset=utf-8', 'sw.js': 'text/javascript; charset=utf-8',
    'manifest.webmanifest': 'application/manifest+json', 'icon.svg': 'image/svg+xml',
    'icon-192.png': 'image/png', 'icon-512.png': 'image/png'
  })) {
    const content = readFileSync(new URL('./public/' + name, import.meta.url))
    server.get(name === 'index.html' ? '/' : '/' + name, (request, reply) => reply.type(type).send(content))
  }

  server.get('/api/state', async () => {
    const files = store.sql('SELECT * FROM files ORDER BY created_at DESC, id DESC').all()
    for (const file of files) {
      if (file.status === 'uploading') file.progress = storage.progress(file)
    }
    const errors = store.sql(`SELECT count(*) n FROM events WHERE type='upload_denied' AND at>=?
      AND json_extract(detail,'$.reason')='invalid_code'`).get(store.now() - day)
    const subscriptions = store.sql('SELECT id, device, created_at FROM push_subscriptions ORDER BY id').all()
    for (const sub of subscriptions) sub.result = config.results?.find(r => r.id === sub.id)
    return {
      files, codes: store.activeCodes(), limits: store.limits, usage: store.usage(),
      errors: errors.n, now: store.now(), subscriptions, publicKey: config.publicKey,
      certificates: certificateStatus(config.certificates, store.now())
    }
  })
  server.get('/api/events', {
    schema: { querystring: object({ type: short(40), before: { type: 'string', pattern: '^[1-9][0-9]{0,15}$' } }) }
  }, async ({ query }) => {
    const before = Number(query.before || Number.MAX_SAFE_INTEGER)
    const rows = query.type
      ? store.sql('SELECT * FROM events WHERE id<? AND type=? ORDER BY id DESC LIMIT 51').all(before, query.type)
      : store.sql('SELECT * FROM events WHERE id<? ORDER BY id DESC LIMIT 51').all(before)
    const more = rows.length > 50
    if (more) rows.pop()
    for (const item of rows) {
      item.detail = item.detail && JSON.parse(item.detail)
      if (item.code_id) {
        item.code_info = store.sql(`SELECT c.label,c.created_at,c.expires_at,c.max_files,c.max_bytes,e.device
          FROM codes c LEFT JOIN events e ON e.code_id=c.id AND e.type='code_issued' WHERE c.id=?`).get(item.code_id)
      }
      if (item.file_id && !item.sha256) {
        item.sha256 = store.sql("SELECT sha256 FROM events WHERE type='file_hashed' AND file_id=?")
          .get(item.file_id)?.sha256 ?? null
      }
    }
    return { rows, next: more ? rows.at(-1).id : null }
  })
  server.post('/api/codes', {
    schema: { body: object({ label: short(80), files: positive, bytes: positive, ttl: positive }) }
  }, async (request, reply) => {
    try {
      return reply.code(201).send(store.issue(request.body, request.actor))
    } catch (error) {
      if (error instanceof RangeError) return reply.code(400).send({ error: 'invalid_limits' })
      throw error
    }
  })
  server.delete('/api/codes/:id', idParams, async (request, reply) => {
    const id = Number(request.params.id)
    const result = store.sql('UPDATE codes SET revoked_at=? WHERE id=? AND revoked_at IS NULL').run(store.now(), id)
    if (result.changes) store.log('code_revoked', request.actor, { code_id: id })
    return reply.code(204).send()
  })
  server.route({
    method: ['GET', 'HEAD'], url: '/api/files/:id/download', ...fileParams, exposeHeadRoute: false,
    handler: (request, reply) => download(request, reply, store, storage)
  })
  server.delete('/api/files/:id', fileParams, async (request, reply) => {
    const file = store.file(request.params.id)
    if (!file) return reply.code(404).send({ error: 'missing' })
    storage.remove(file, file.status === 'ready' ? 'file_deleted' : 'upload_cancelled', request.actor)
    return reply.code(204).send()
  })
  server.post('/api/lockdown', async request => storage.lockdown(request.actor))
  server.post('/api/push/subscriptions', {
    schema: { body: object({ endpoint: short(2048), p256dh: short(100), auth: short(40) },
      ['endpoint', 'p256dh', 'auth']) }
  }, async (request, reply) => {
    if (!config.publicKey || !validSubscription(request.body)) return reply.code(400).send({ error: 'invalid_endpoint' })
    const { endpoint, p256dh, auth } = request.body
    const { id } = store.sql(`INSERT INTO push_subscriptions(endpoint,p256dh,auth,device,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,
      auth=excluded.auth,device=excluded.device,created_at=excluded.created_at RETURNING id`)
      .get(endpoint, p256dh, auth, request.actor.device, store.now())
    store.log('push_subscribed', request.actor, {}, { id })
    return { id }
  })
  server.delete('/api/push/subscriptions/:id', idParams, async (request, reply) => {
    const id = Number(request.params.id)
    if (store.sql('DELETE FROM push_subscriptions WHERE id=?').run(id).changes) {
      store.log('push_unsubscribed', request.actor, {}, { id })
    }
    return reply.code(204).send()
  })
  server.post('/api/push/test', async (request, reply) => {
    if (!store.sql('SELECT 1 FROM push_subscriptions LIMIT 1').get()) return reply.code(409).send({ error: 'no_device' })
    store.log('push_test', request.actor)
    return reply.code(202).send({ queued: true })
  })
  return server
}
