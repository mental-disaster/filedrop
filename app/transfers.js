import { createServer } from 'node:http'
import { pipeline } from 'node:stream'
import { clean } from './db.js'
import { normalizeIP } from './config.js'
import { disposition } from './download.js'

function end(response, status, size) {
  if (status === 416) response.setHeader('content-range', 'bytes */' + size)
  response.writeHead(status).end()
}

// This listener is on the private network shared only with the download service.
export function transfers(storage) {
  const links = storage.links
  function serve(request, response) {
    const { headers, method, url } = request
    if (method === 'POST' && url === '/receipt') {
      const [key, id] = (headers['x-transfer'] || '').split('.')
      const transfer = links.active.get(Number(key))
      const delivered = Number(headers['x-delivered'])
      if (!transfer || id !== transfer.id || !Number.isSafeInteger(delivered) ||
          delivered < 0 || delivered > transfer.length) return end(response, 404)
      const ok = transfer.finish(delivered, headers['x-finished'] === '1' && delivered === transfer.length)
      return end(response, ok ? 204 : 503)
    }
    if (!['GET', 'HEAD'].includes(method) || url !== '/stream') return end(response, 404)
    const info = links.resolve(headers['x-link'], headers)
    const { status, segment, file, link, length, etag } = info
    if (!file) return end(response, status, info.size)
    let stream, transfer, timer
    function finish(delivered, finished) {
      clearTimeout(timer)
      if (!finished) stream?.destroy()
      try {
        links.settle(transfer, stream?.bytesRead || 0, delivered, finished && stream?.bytesRead === length)
        return true
      } catch {
        console.error('Download receipt could not be recorded')
        return false
      }
    }
    function cancel() {
      if (stream) stream.destroy()
      response.destroy()
      finish(0, false)
    }
    if (method === 'GET') {
      const actor = {
        ip: normalizeIP(headers['x-real-ip']), agent: clean(headers['user-agent'], 200)
      }
      if (!actor.ip) return end(response, 503)
      transfer = links.reserve(info, actor, cancel)
      if (!transfer.id) return end(response, transfer.status, transfer.size)
      transfer.finish = finish
      try {
        stream = storage.open(file, segment)
      } catch {
        finish(0, false)
        links.store.log('anomaly', actor, file, { reason: 'download_unavailable' })
        return end(response, 404)
      }
      response.setHeader('x-transfer', link.id + '.' + transfer.id)
    }
    if (status === 206) response.setHeader('content-range', `bytes ${segment.start}-${segment.end}/${file.size}`)
    response.writeHead(status, {
      'accept-ranges': 'bytes', 'content-length': length, 'content-type': 'application/octet-stream',
      'content-disposition': disposition(file.name), etag
    })
    if (!stream) return response.end()
    pipeline(stream, response, () => {
      // A gateway crash leaves no receipt. Keep sent bytes charged and release the lock.
      if (links.active.get(link.id) === transfer) {
        timer = setTimeout(() => finish(0, false), 120000).unref()
      }
    })
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (request, response) => {
    try { serve(request, response) } catch {
      if (response.headersSent) response.destroy()
      else end(response, 503)
    }
  })
  server.setTimeout(120000)
  return server
}
