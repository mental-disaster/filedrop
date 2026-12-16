import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const load = path => readFileSync(new URL(path, import.meta.url))
const assets = new Map([
  ['/', ['text/html; charset=utf-8', load('./public/index.html')]],
  ['/upload.css', ['text/css; charset=utf-8', load('./public/upload.css')]],
  ['/upload.js', ['text/javascript; charset=utf-8', load('./public/upload.js')]],
  ['/tus.min.js', ['text/javascript; charset=utf-8', load('../node_modules/tus-js-client/dist/tus.min.js')]],
  ['/icon.svg', ['image/svg+xml', load('../app/public/icon.svg')]]
])
const server = createServer({ requestTimeout: 10000 }, (req, res) => {
  const asset = assets.get(req.url.split('?')[0])
  if (!asset || !['GET', 'HEAD'].includes(req.method)) {
    res.writeHead(404).end()
    return
  }
  const [type, content] = asset
  res.writeHead(200, {
    'Content-Type': type, 'Content-Length': content.length,
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cross-Origin-Resource-Policy': 'same-origin'
  })
  res.end(req.method === 'HEAD' ? undefined : content)
})
server.listen(8083, '0.0.0.0')
process.on('SIGTERM', () => server.close())
