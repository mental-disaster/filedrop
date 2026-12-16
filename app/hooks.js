import Fastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { codeHash, clean, fileID } from './db.js'
import { normalizeIP } from './config.js'

function reject(status, reason) {
  return {
    RejectUpload: true,
    HTTPResponse: {
      StatusCode: status, Body: JSON.stringify({ error: reason }),
      Header: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    }
  }
}

function record(input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}

export function fileName(value) {
  if (value === undefined || value === '') return 'file'
  if (typeof value !== 'string' || /[/\\\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(value)) return null
  let name = ''
  for (const c of value.normalize('NFC').trim()) {
    if (Buffer.byteLength(name + c) > 255) break
    name += c
  }
  return !name || name === '.' || name === '..' ? null : name
}

export function handleHook(store, storage, body) {
  const invalid = reason => {
    store.log('anomaly', {}, {}, { reason })
    return reject(400, 'invalid_hook')
  }
  const event = body?.Event
  const upload = event?.Upload
  const req = event?.HTTPRequest
  if (!record(upload) || !record(req?.Header)) return invalid('invalid_hook')
  const headers = new Map()
  for (const [key, values] of Object.entries(req.Header)) {
    const lower = key.toLowerCase()
    if (headers.has(lower) || !Array.isArray(values) || values.some(v => typeof v !== 'string')) {
      return invalid('invalid_headers')
    }
    headers.set(lower, values.length === 1 ? values[0] : '')
  }
  const header = key => headers.get(key) || ''
  const actor = {
    ip: normalizeIP(header('cf-connecting-ip')),
    country: clean(header('cf-ipcountry'), 2),
    agent: clean(header('user-agent'), 200),
    ray: clean(header('cf-ray'), 64)
  }
  if (body.Type === 'post-finish') {
    if (typeof upload.ID !== 'string' || !fileID.test(upload.ID) ||
        !Number.isSafeInteger(upload.Size) || upload.Size !== upload.Offset ||
        !['PATCH', 'POST'].includes(req.Method)) return invalid('invalid_finish')
    const file = store.file(upload.ID)
    if (!file || file.size !== upload.Size) return invalid('unmatched_finish')
    if (file.status !== 'ready') storage.finish(file, actor)
    return {}
  }
  if (body.Type !== 'pre-create' || req.Method !== 'POST' || upload.ID ||
      upload.IsPartial || upload.IsFinal || (upload.MetaData != null && !record(upload.MetaData))) {
    return invalid('invalid_creation')
  }
  const { filename, filetype } = upload.MetaData || {}
  const size = upload.Size
  const file = {
    name: fileName(filename), mime: clean(filetype, 120),
    size: Number.isSafeInteger(size) ? size : null
  }
  const deny = (status, reason) => {
    store.log('upload_denied', actor, file, { reason })
    return reject(status, reason)
  }
  if (!file.name) return deny(400, 'invalid_filename')
  if (upload.SizeIsDeferred || file.size == null || size < 1 || size > store.limits.maxFile) {
    return deny(413, 'invalid_size')
  }
  return store.transaction(() => {
    const now = store.now()
    const code = store.sql(`SELECT * FROM codes WHERE code_hash=? AND
        revoked_at IS NULL AND expires_at>?`).get(codeHash(header('x-upload-code')), now)
    if (!code) return deny(403, 'invalid_code')
    file.code_id = code.id
    const used = store.sql('SELECT count(*) files,coalesce(sum(size),0) bytes FROM files WHERE code_id=?').get(code.id)
    if (used.files >= code.max_files || used.bytes + size > code.max_bytes) return deny(413, 'code_limit')
    const all = store.usage()
    if (all.files >= store.limits.maxFiles || all.bytes + size > store.limits.maxBytes) {
      return deny(507, 'storage_limit')
    }
    file.id = randomBytes(16).toString('hex')
    store.sql(`INSERT INTO files(id,code_id,name,mime,size,status,created_at)
      VALUES (?,?,?,?,?,'uploading',?)`).run(file.id, code.id, file.name, file.mime, size, now)
    store.log('upload_started', actor, file)
    return { ChangeFileInfo: { ID: file.id, MetaData: { filename: file.name, filetype: file.mime } } }
  })
}

export function hooks(store, storage) {
  const app = Fastify({ logger: false, bodyLimit: 128 * 1024, requestTimeout: 15000 })
  app.post('/hooks', (request, reply) => {
    reply.send(handleHook(store, storage, request.body))
  })
  app.setErrorHandler((error, request, reply) => {
    const malformed = error.statusCode >= 400 && error.statusCode < 500
    try { store.log('anomaly', {}, {}, { reason: malformed ? 'invalid_hook_body' : 'hook_error' }) } catch {}
    reply.code(malformed ? 400 : 500).send(reject(malformed ? 400 : 500, 'hook_error'))
  })
  return app
}
