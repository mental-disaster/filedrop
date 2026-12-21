import { createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { readFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'

const assets = new Map()
for (const [name, type] of [['index.html', 'text/html'], ['start.js', 'text/javascript'], ['style.css', 'text/css']]) {
  assets.set('/d/' + (name === 'index.html' ? '' : name), {
    type: type + '; charset=utf-8', body: readFileSync(new URL('./public/' + name, import.meta.url))
  })
}

function error(response, status) {
  if (response.headersSent) return response.destroy()
  if (status === 409) response.setHeader('retry-after', '1')
  const message = status === 409 ? '이미 전송 중이에요. 잠시 후 다시 시도해 주세요.'
    : status === 429 ? '링크의 남은 전송량이 부족해요.'
    : status === 416 ? '요청한 파일 범위를 받을 수 없어요.'
    : status === 503 ? '다운로드 서버에 연결하지 못했어요.'
    : '링크가 유효하지 않거나 사용 기한이 지났어요.'
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(message)
}

function pathFor(token) {
  return '/d/' + createHash('sha256').update('path:' + token).digest('hex').slice(0, 24)
}

async function open(req, res, origin) {
  if (req.headers.origin !== origin || req.headers['content-length'] !== '49' ||
      req.headers['content-type'] !== 'application/x-www-form-urlencoded') return error(res, 400)
  let data = ''
  for await (const chunk of req) data += chunk.toString('utf8')
  if (!/^token=[A-Za-z0-9_-]{43}$/.test(data)) return error(res, 400)
  const token = data.slice(6)
  const path = pathFor(token)
  res.writeHead(303, {
    'set-cookie': `__Secure-filedrop=${token}; Path=${path}; HttpOnly; Secure; SameSite=Strict; Max-Age=86400`,
    location: path
  }).end()
}

function call(host, port, path, method, headers, signal) {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method, headers, signal, agent: false }, resolve)
    req.on('error', reject)
    req.setTimeout(path === '/receipt' ? 5000 : 120000, () => req.destroy(Error('timeout')))
    req.end()
  })
}

export function gateway({ origin, host, port = 8085, proxy = 'direct' }) {
  if (!['direct', 'cloudflare'].includes(proxy)) throw Error('Invalid DOWNLOAD_PROXY')
  const ipHeader = proxy === 'cloudflare' ? 'cf-connecting-ip' : 'x-real-ip'
  async function serve(req, res) {
    const { method, url, headers } = req
    res.setHeader('cache-control', 'private, no-store, no-transform')
    res.setHeader('referrer-policy', 'same-origin')
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('x-robots-tag', 'noindex, nofollow, noarchive')
    res.setHeader('content-security-policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    if (url === '/d/open' && method === 'POST') return open(req, res, origin)
    if (!['GET', 'HEAD'].includes(method)) return error(res, 404)
    const asset = assets.get(url)
    if (asset) return res.writeHead(200, { 'content-type': asset.type }).end(asset.body)
    const token = /(?:^|;\s*)__Secure-filedrop=([A-Za-z0-9_-]{43})(?:;|$)/.exec(headers.cookie || '')?.[1]
    if (!token || url !== pathFor(token)) return error(res, 404)
    const forwarded = { 'x-link': token }
    if (headers[ipHeader]) forwarded['x-real-ip'] = headers[ipHeader]
    for (const name of ['range', 'if-range', 'user-agent']) {
      if (headers[name]) forwarded[name] = headers[name]
    }
    const controller = new AbortController()
    res.once('close', () => { if (!res.writableFinished) controller.abort() })
    const file = await call(host, port, '/stream', method, forwarded, controller.signal)
    const status = file.statusCode
    if (file.headers['content-range']) res.setHeader('content-range', file.headers['content-range'])
    if (status !== 200 && status !== 206) {
      file.resume()
      return error(res, [404, 409, 416, 429].includes(status) ? status : 503)
    }
    for (const name of ['content-type', 'content-length', 'content-disposition', 'accept-ranges', 'etag']) {
      res.setHeader(name, file.headers[name])
    }
    res.statusCode = status
    if (method === 'HEAD') {
      file.resume()
      return res.end()
    }
    let delivered = 0
    file.on('data', chunk => { delivered += chunk.length })
    try {
      await pipeline(file, res)
    } finally {
      const receipt = await call(host, port, '/receipt', 'POST', {
        'x-transfer': file.headers['x-transfer'], 'x-delivered': String(delivered),
        'x-finished': res.writableFinished && file.complete ? '1' : '0'
      })
      receipt.resume()
    }
  }
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    serve(req, res).catch(() => error(res, 503))
  })
  server.setTimeout(120000)
  return server
}
