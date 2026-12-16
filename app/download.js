import { clean } from './db.js'

export function disposition(name) {
  const filename = clean(name, 255).toWellFormed().replace(/[\\/]/g, '_') || 'file'
  const ascii = filename.replace(/[^\x20-\x7e]|["%]/g, '_')
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt().toString(16))
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function range(header, size) {
  if (header === undefined) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || !size || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) return null
  return { start, end }
}

export function download(request, reply, store, storage) {
  const file = store.file(request.params.id)
  if (!file || file.status !== 'ready' || file.expires_at <= store.now()) return reply.code(404).send({ error: 'missing' })
  const tag = `"${file.id}-${file.size}"`
  const ifRange = request.headers['if-range']
  const requested = !ifRange || ifRange === tag ? request.headers.range : undefined
  const segment = range(requested, file.size)
  reply.header('Accept-Ranges', 'bytes').header('ETag', tag)
  if (!segment) return reply.code(416).header('Content-Range', `bytes */${file.size}`).send()
  const { start, end } = segment
  const length = end - start + 1
  const head = request.method === 'HEAD'
  let stream
  try {
    if (!head && length) stream = storage.open(file, segment)
  } catch {
    store.log('anomaly', request.actor, file, { reason: 'download_unavailable' })
    return reply.code(404).send({ error: 'missing' })
  }
  if (requested !== undefined) reply.code(206).header('Content-Range', `bytes ${start}-${end}/${file.size}`)
  reply.header('Content-Disposition', disposition(file.name)).header('Content-Length', length)
    .type('application/octet-stream')
  if (head) return reply.send()
  const begun = performance.now()
  reply.raw.once('close', () => {
    const bytes = stream?.bytesRead ?? 0
    const complete = reply.raw.writableFinished && bytes === length
    store.log('download', request.actor, file, {
      range: requested || null, bytes, complete, ms: Math.round(performance.now() - begun)
    })
  })
  return reply.send(stream || Buffer.alloc(0))
}
