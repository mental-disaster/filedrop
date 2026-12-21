import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../app/db.js'
import { Storage } from '../app/storage.js'
import { settings } from '../app/config.js'
import { transfers } from '../app/transfers.js'
import { gateway } from '../download/gateway.js'

const origin = 'https://download.example.org'
function fixture(t) {
  let now = 1800000000
  const directory = mkdtempSync(join(tmpdir(), 'filedrop-share-'))
  const store = new Store(join(directory, 'test.sqlite'), undefined, () => now)
  const storage = new Storage(store, { completed: directory })
  t.after(() => {
    storage.links.cancelStreams()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const id = 'c'.repeat(32)
  store.sql(`INSERT INTO files(id,name,size,status,created_at,expires_at)
    VALUES (?,?,10,'ready',?,?)`).run(id, '문서.bin', now, now + 3600)
  writeFileSync(join(directory, id), '0123456789')
  const file = store.file(id)
  const { links } = storage
  const issue = (options = {}) => links.issue(file, options, { device: 'pc' })
  return { store, storage, file, links, issue, advance: seconds => { now += seconds } }
}

test('download origin is optional, HTTPS only and isolated from admin and hooks', () => {
  const env = { ADMIN_BIND: '::1', HOOK_BIND: '127.0.0.1', ADMIN_ORIGIN: 'https://admin.example.org' }
  assert.equal(settings(env).downloadOrigin, null)
  for (const DOWNLOAD_ORIGIN of [env.ADMIN_ORIGIN, 'http://outside.example.org', origin + '/', origin + '/d']) {
    assert.throws(() => settings({ ...env, DOWNLOAD_ORIGIN, SHARE_BIND: '127.0.0.2' }))
  }
  for (const SHARE_BIND of [undefined, '::', '::1', '127.0.0.1']) {
    assert.throws(() => settings({ ...env, DOWNLOAD_ORIGIN: origin, SHARE_BIND }))
  }
  assert.equal(settings({ ...env, DOWNLOAD_ORIGIN: origin, SHARE_BIND: '127.0.0.2' }).downloadOrigin, origin)
})

test('one writer per link, partial progress survives retries, expiry is checked only on start', t => {
  const { links, issue, store, advance } = fixture(t)
  const { token, id } = issue({ ttl: 30 })
  const full = links.resolve(token, {})
  const transfer = links.reserve(full, {}, () => {})
  assert.equal(links.reserve(full, {}, () => {}).status, 409)
  links.settle(transfer, 6, 4, false)
  links.settle(transfer, 10, 10, true)
  assert.equal(links.list()[0].bytes, 6)
  assert.equal(links.list()[0].uses, 0)
  const resume = links.reserve(links.resolve(token, { range: 'bytes=4-' }), {}, () => {})
  advance(31)
  assert.equal(links.resolve(token, {}).status, 404)
  links.settle(resume, 6, 6, true)
  assert.equal(store.sql('SELECT uses FROM links WHERE id=?').get(id).uses, 1)
  assert.equal(links.active.size, 0)
  store.prune()
  assert.equal(store.sql('SELECT count(*) AS n FROM links').get().n, 0)
})

test('total outbound cap also applies to repeated partial ranges and interrupted transfers', t => {
  const { links, issue, store } = fixture(t)
  const { token, id } = issue()
  const part = () => links.reserve(links.resolve(token, { range: 'bytes=0-4' }), {}, () => {})
  for (let i = 0; i < 4; i++) links.settle(part(), 5, 5, true)
  const row = store.sql('SELECT uses,bytes FROM links WHERE id=?').get(id)
  assert.equal(row.uses, 0)
  assert.equal(row.bytes, 20)
  assert.equal(links.list().length, 0)
  assert.equal(part().status, 429)
  const other = issue()
  for (let i = 0; i < 2; i++) {
    const stream = links.reserve(links.resolve(other.token, {}), {}, () => {})
    links.settle(stream, 10, 3, false)
  }
  assert.equal(links.reserve(links.resolve(other.token, {}), {}, () => {}).status, 429)
  assert.equal(links.lockdown(), 0)
})

test('overlap with a previous range cannot count an interrupted response as completed', t => {
  const { links, issue, store } = fixture(t)
  const { token } = issue()
  const tail = links.reserve(links.resolve(token, { range: 'bytes=7-' }), {}, () => {})
  links.settle(tail, 3, 3, true)
  const whole = links.reserve(links.resolve(token, {}), {}, () => {})
  links.settle(whole, 10, 8, false)
  assert.equal(links.list()[0].uses, 0)
  const retry = links.reserve(links.resolve(token, { range: 'bytes=7-' }), {}, () => {})
  links.settle(retry, 3, 3, true)
  assert.equal(links.resolve(token, {}).status, 404)
  assert.equal(store.sql("SELECT count(*) n FROM events WHERE type='public_download'").get().n, 1)
})

test('failure to record a receipt releases the transfer while preserving its reserved bytes', t => {
  const { links, issue, store } = fixture(t)
  const { token } = issue()
  const stream = links.reserve(links.resolve(token, {}), {}, () => {})
  const log = store.log
  store.log = () => { throw Error('write failure') }
  assert.throws(() => links.settle(stream, 3, 3, false), /write failure/)
  store.log = log
  assert.equal(links.active.size, 0)
  assert.equal(links.list()[0].bytes, 10)
  assert.equal(links.list()[0].uses, 0)
})

test('file deletion, emergency lockdown and explicit revocation close outstanding grants', t => {
  const { links, issue, file, storage } = fixture(t)
  for (const cause of ['revoke', 'lockdown', 'delete']) {
    const { token, id } = issue()
    let aborted = false
    const active = links.reserve(links.resolve(token, {}), {}, () => {
      aborted = true
      links.settle(active, 1, 1, false)
    })
    if (cause === 'revoke') links.revoke(id, {})
    if (cause === 'lockdown') assert.equal(storage.lockdown({}).links, 1)
    if (cause === 'delete') storage.remove(file, 'file_deleted')
    assert.equal(links.resolve(token, {}).status, 404)
    assert.equal(links.active.size, 0)
    assert.equal(aborted, true)
  }
})

test('unknown download proxy is rejected at startup', () => {
  assert.throws(() => gateway({ proxy: 'other' }), /DOWNLOAD_PROXY/)
})

test('direct downloads use only X-Real-IP', t =>
  verifyGateway(t, undefined, 'x-real-ip', '192.0.2.41', 'cf-connecting-ip'))

test('tunnel downloads use only CF-Connecting-IP', t =>
  verifyGateway(t, 'cloudflare', 'cf-connecting-ip', '2001:db8::41', 'x-real-ip'))

async function verifyGateway(t, proxy, header, ip, ignored) {
  const { storage, links, issue, store } = fixture(t)
  const host = '127.0.0.1'
  const backend = transfers(storage)
  backend.listen(0, host)
  await once(backend, 'listening')
  const server = gateway({ origin, host, port: backend.address().port, proxy })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(async () => {
    await Promise.all([server, backend].map(s => new Promise(resolve => {
      s.close(resolve)
      s.closeAllConnections()
    })))
  })
  const fetchPath = (path, init) => fetch('http://' + host + ':' + server.address().port + path, {
    ...init, redirect: 'manual', signal: AbortSignal.timeout(5000)
  })
  for (const path of ['/', '/stream', '/api/state', '/d/bad', '/hooks', '/d/open', '/receipt']) {
    assert.equal((await fetchPath(path)).status, 404)
  }
  assert.equal((await fetchPath('/d/')).status, 200)
  const { token } = issue({ uses: 2 })
  const open = from => fetchPath('/d/open', { method: 'POST', headers: { origin: from,
    'content-type': 'application/x-www-form-urlencoded' }, body: 'token=' + token })
  assert.equal((await open('https://other.example.org')).status, 400)
  const redirect = await open(origin)
  assert.equal(redirect.status, 303)
  const path = redirect.headers.get('location')
  assert.match(path, /^\/d\/[0-9a-f]{24}$/)
  const cookie = redirect.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/)
  assert.equal((await fetchPath(path)).status, 404)
  for (const value of [null, '', 'invalid', '192.0.2.5, 192.0.2.6']) {
    const headers = { cookie: cookie.split(';')[0], [ignored]: '192.0.2.99' }
    if (value !== null) headers[header] = value
    assert.equal((await fetchPath(path, { headers })).status, 503)
  }
  const read = async (method, range, expected, ifRange) => {
    const headers = { cookie: cookie.split(';')[0], [header]: ip, [ignored]: '192.0.2.99', 'x-link': 'forged' }
    if (range) headers.range = range
    if (ifRange) headers['if-range'] = ifRange
    const response = await fetchPath(path, { method, headers })
    const body = await response.text()
    assert.equal(response.status, expected, body)
    assert.match(response.headers.get('cache-control'), /no-store/)
    assert.equal(response.headers.get('x-transfer'), null)
    assert.equal(response.headers.get('x-link'), null)
    for (let n = 0; n < 100 && links.active.size; n++) await wait(5)
    assert.equal(links.active.size, 0)
    return body
  }
  assert.equal(await read('HEAD', null, 200), '')
  await read('GET', 'bytes=10-', 416)
  assert.equal(links.list()[0].bytes, 0)
  assert.equal(await read('GET', 'bytes=6-', 206), '6789')
  assert.equal(await read('GET', 'bytes=4-7', 206), '4567')
  assert.equal(links.list()[0].uses, 0)
  assert.equal(await read('GET', 'bytes=0-3', 206), '0123')
  assert.equal(links.list()[0].uses, 1)
  assert.equal(await read('GET', 'bytes=5-', 200, '"old"'), '0123456789')
  await read('GET', null, 404)
  const rows = store.sql('SELECT * FROM events').all()
  assert.equal(rows.filter(e => e.type === 'public_download' && e.ip === ip).length, 2)
  assert.ok(!JSON.stringify(rows).includes(token))
}
