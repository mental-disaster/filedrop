import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { Store, codeHash } from '../app/db.js'
import { Storage } from '../app/storage.js'
import { admin } from '../app/admin.js'
import { range, disposition } from '../app/download.js'
import { refreshHost, certificateStatus } from '../app/status.js'
import { defaults, day } from '../app/config.js'

const origin = 'https://[::1]:8081'
const host = '[::1]:8081'
const ip = '2001:db8::2'
async function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'filedrop-http-'))
  let now = 1800000000
  const store = new Store(':memory:', defaults, () => now)
  const config = {
    incoming: join(base, 'incoming'), completed: join(base, 'completed'), status: base, origin,
    devices: { [ip]: 'desktop' },
    certificates: {
      server: { validFrom: new Date((now - 166 * day) * 1000).toUTCString(),
        validTo: new Date((now + 14 * day) * 1000).toUTCString() }
    }
  }
  mkdirSync(config.incoming)
  mkdirSync(config.completed)
  const storage = new Storage(store, config)
  const app = admin(store, storage, config)
  const request = (url, method = 'GET', payload, headers = {}, remoteAddress = ip) =>
    app.inject({ url, method, payload, remoteAddress, headers: { host, origin, ...headers } })
  t.after(async () => {
    await app.close()
    store.close()
    rmSync(base, { recursive: true, force: true })
  })
  await app.ready()
  return { request, app, store, config, storage, advance(n) { now += n } }
}

test('admin Host, Origin and cross-site checks precede writes; secrets absent from history and state', async t => {
  const { request, app, store, advance } = await fixture(t)
  assert.equal((await request('/', 'GET', undefined, { host: 'wrong.example' })).statusCode, 403)
  assert.equal((await app.inject({ url: '/api/codes', method: 'POST', headers: { host }, payload: {} })).statusCode, 403)
  assert.equal((await request('/api/codes', 'POST', {}, { origin: 'https://wrong.example' })).statusCode, 403)
  assert.equal((await request('/api/state', 'GET', undefined, { 'sec-fetch-site': 'cross-site' })).statusCode, 403)
  assert.equal(store.activeCodes().length, 0)
  assert.equal((await request('/api/codes', 'POST', { files: -1 })).statusCode, 400)
  assert.equal((await request('/api/codes', 'POST', { files: 501 })).statusCode, 400)
  assert.equal((await request('/api/codes', 'POST', { invalid: 1 })).statusCode, 400)
  const { code, id } = (await request('/api/codes', 'POST', { label: '메모' })).json()
  assert.ok(code)
  const res = await request('/api/state')
  assert.equal(res.json().codes[0].id, id)
  assert.deepEqual(res.json().certificates.map(c => [c.name, c.level]), [['server', 'urgent']])
  assert.ok(!res.body.includes(code) && !res.body.includes('code_hash'))
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-frame-options'], 'DENY')
  assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/)
  const history = await request('/api/events')
  assert.equal(history.json().rows.filter(r => r.type === 'admin_denied').length, 4)
  assert.ok(!history.body.includes(code))
  assert.equal(history.json().rows[0].device, 'desktop')
  advance(601)
  assert.equal((await request('/api/codes/' + id, 'DELETE')).statusCode, 204)
  assert.equal(store.activeCodes().length, 0)
  assert.equal((await request('/api/events?type=admin_visit')).json().rows.length, 2)
  assert.equal((await request('/api/lockdown', 'POST')).json().failed, 0)
})

test('separate collection times, stale warnings and allowlisted host measurements', async t => {
  const { request, store, config, advance } = await fixture(t)
  const host = async () => (await request('/api/state')).json().host
  assert.equal((await host()).at, null)
  const tick = join(config.status, 'health.json')
  const daily = join(config.status, 'daily.json')
  writeFileSync(tick, JSON.stringify({
    at: store.now(), root: 23, data: 81, database: true, peers: true,
    reboot: { pending: true, days: 0 }, containers: { running: 2, expected: 3, restarts: 1, token: 'secret' }
  }))
  writeFileSync(daily, JSON.stringify({
    at: store.now(), patches: { installed: 0, failures: 1 }, image: { pending: true, days: 5 }, oom: 2,
    database: false, secret: 'secret'
  }))
  const initial = await host()
  assert.doesNotMatch(JSON.stringify(initial), /secret/)
  assert.equal(initial.daily.image.days, 5)
  assert.equal(initial.daily.oom, 2)
  assert.equal(initial.daily.patches.failures, 1)
  assert.equal(initial.containers.running, 2)
  assert.equal(initial.stale, false)
  advance(180)
  assert.equal((await host()).stale, true)
  assert.equal((await host()).daily.stale, false)
  advance(26 * 3600)
  assert.equal((await host()).daily.stale, true)
  writeFileSync(tick, '{')
  writeFileSync(daily, JSON.stringify({ at: store.now() + 100, oom: -1 }))
  assert.equal((await host()).at, null)
  assert.equal((await host()).daily.oom, null)
  assert.equal((await host()).daily.stale, true)
})

test('certificate thresholds scale to the actual certificate lifetime', () => {
  const start = 1800000000
  function level(lifetime, remaining) {
    const server = { validFrom: new Date(start * 1000), validTo: new Date((start + lifetime * day) * 1000) }
    return certificateStatus({ server }, start + (lifetime - remaining) * day)[0].level
  }
  assert.equal(level(90, 31), 'normal')
  assert.equal(level(90, 30), 'warning')
  assert.equal(level(90, 9), 'urgent')
  assert.equal(level(3650, 91), 'normal')
  assert.equal(level(3650, 30), 'urgent')
  assert.equal(level(45, 5), 'urgent')
})

test('safe attachment, partial retrieval, HEAD, deletion and download log', async t => {
  const { config, request, store } = await fixture(t)
  assert.doesNotMatch(disposition('x\r\nbad:"🌊.zip'), /[\r\n]/)
  assert.match(disposition('한글.txt'), /filename\*=UTF-8''%ED%95%9C/)
  assert.deepEqual(range('bytes=-3', 10), { start: 7, end: 9 })
  assert.deepEqual(range('bytes=2-', 10), { start: 2, end: 9 })
  for (const value of ['bytes=9-0', 'bytes=10-', 'bytes=-0', 'bytes=0-2,6-7', 'invalid']) {
    assert.equal(range(value, 10), null)
  }
  const id = '7'.repeat(32)
  const path = '/api/files/' + id
  store.sql("INSERT INTO files(id,name,size,status,created_at) VALUES (?,?,?,'uploading',?)").run(id, '한글.txt', 6, store.now())
  const url = path + '/download'
  assert.equal((await request(url)).statusCode, 404)
  writeFileSync(join(config.completed, id), 'abcdef')
  store.sql("UPDATE files SET status='ready',expires_at=?").run(store.now() + 60)
  const full = await request(url)
  assert.equal(full.body, 'abcdef')
  assert.equal(full.headers['content-length'], '6')
  assert.match(full.headers['content-type'], /octet-stream/)
  const head = await request(url, 'HEAD')
  assert.equal(head.body, '')
  assert.equal(head.headers['content-length'], '6')
  const part = await request(url, 'GET', undefined, { range: 'bytes=2-4', 'if-range': full.headers.etag })
  assert.equal(part.statusCode, 206)
  assert.equal(part.headers['content-range'], 'bytes 2-4/6')
  assert.equal(part.body, 'cde')
  assert.equal((await request(url, 'GET', undefined, { range: 'bytes=3-', 'if-range': '"old"' })).body, 'abcdef')
  assert.equal((await request(url, 'GET', undefined, { range: 'bytes=6-' })).statusCode, 416)
  assert.equal((await request(path, 'DELETE')).statusCode, 204)
  assert.equal((await request(url)).statusCode, 404)
  await new Promise(resolve => setImmediate(resolve))
  const downloads = (await request('/api/events?type=download')).json().rows
  assert.equal(downloads.length, 3)
  assert.equal(downloads[1].detail.bytes, 3)
  assert.ok(downloads[1].detail.complete)
  assert.equal(downloads[1].name, '한글.txt')
})

test('file history keeps issuer, limits and checksum after deletion without revealing the code', async t => {
  const { request, config, store, storage } = await fixture(t)
  const issued = (await request('/api/codes', 'POST', { label:'전송', files:2, bytes:100, ttl:60 })).json()
  const id = '4'.repeat(32)
  const data = Buffer.from('abc')
  store.sql(`INSERT INTO files(id,code_id,name,size,status,created_at)
    VALUES (?,?,?,?,'uploading',?)`).run(id, issued.id, 'test.txt', data.length, store.now())
  writeFileSync(join(config.incoming, id), data)
  assert.ok(storage.finish(store.file(id), { ip:'192.0.2.1' }))
  await storage.hashPending()
  assert.equal((await request('/api/files/' + id, 'DELETE')).statusCode, 204)
  assert.equal((await request('/api/codes/' + issued.id, 'DELETE')).statusCode, 204)
  const history = await request('/api/events?type=upload_finished')
  const [event] = history.json().rows
  assert.deepEqual(event.code_info, {
    label:'전송', device:'desktop', created_at:store.now(), expires_at:issued.expires, max_files:2, max_bytes:100
  })
  assert.equal(event.ip, '192.0.2.1')
  assert.equal(event.sha256, createHash('sha256').update(data).digest('hex'))
  assert.ok(!history.body.includes(issued.code) && !history.body.includes(codeHash(issued.code)))
})

test('VPN change tracking, first prefix per device and event pagination', async t => {
  const { config, request, store } = await fixture(t)
  function update(address) {
    writeFileSync(join(config.status, 'peers.json'), JSON.stringify({ [ip]: address }))
    refreshHost(store, config)
  }
  for (const value of ['192.0.2.1','192.0.2.1','192.0.2.2','2001:db8:1::1','2001:db8:1::2','2001:db8:2::2']) update(value)
  const changes = (await request('/api/events?type=vpn_change')).json().rows.reverse()
  assert.deepEqual(changes.map(c => c.detail.first), [true, false, true, false])
  assert.ok(changes.every(c => c.device === 'desktop'))
  for (let i = 0; i < 52; i++) store.log('anomaly')
  const first = (await request('/api/events?type=anomaly')).json()
  const last = (await request('/api/events?type=anomaly&before=' + first.next)).json()
  assert.equal(first.rows.length, 50)
  assert.equal(last.rows.length, 2)
  assert.equal(last.next, null)
  assert.equal((await request('/api/events?type=anomaly&before=bad')).statusCode, 400)
})

test('VPN-only link issuance, expiry clamp, revocation and secret redaction', async t => {
  const { request, config, store, advance } = await fixture(t)
  const id = '9'.repeat(32)
  const path = '/api/files/' + id + '/links'
  const create = (data = {}, headers) => request(path, 'POST', data, headers)
  assert.equal((await create()).statusCode, 403)
  config.downloadOrigin = 'https://download.example.org'
  assert.equal((await create()).statusCode, 404)
  store.sql("INSERT INTO files(id,name,size,status,created_at) VALUES (?,?,?,'uploading',?)")
    .run(id, 'file.bin', 12, store.now())
  assert.equal((await create()).statusCode, 404)
  store.sql("UPDATE files SET status='ready',expires_at=?").run(store.now() + 300)
  for (const input of [{ ttl: 0 }, { ttl: 86401 }, { uses: -1 }, { uses: 11 }, { uses: '1' }, { id }]) {
    assert.equal((await create(input)).statusCode, 400)
  }
  assert.equal((await create({}, { origin: 'https://download.example.org' })).statusCode, 403)
  const issued = await create()
  assert.equal(issued.statusCode, 201)
  const { url, expires, uses, id: linkId } = issued.json()
  assert.match(url, /^https:\/\/download\.example\.org\/d\/#[\w-]{43}$/)
  assert.equal(expires, store.now() + 300)
  assert.equal(uses, 1)
  const token = new URL(url).hash.slice(1)
  const rows = store.sql('SELECT * FROM links').all()
  assert.equal(rows[0].token_hash, createHash('sha256').update(token).digest('hex'))
  assert.ok(!JSON.stringify(rows).includes(token))
  const state = await request('/api/state')
  assert.equal(state.json().links[0].file_id, id)
  for (const result of [state, await request('/api/events')]) {
    assert.ok(!result.body.includes(token) && !result.body.includes(rows[0].token_hash))
  }
  assert.equal((await request('/api/links/' + linkId, 'DELETE')).statusCode, 204)
  assert.equal((await request('/api/state')).json().links.length, 0)
  await create({ ttl: 60, uses: 2 })
  advance(60)
  assert.equal((await request('/api/state')).json().links.length, 0)
  advance(240)
  assert.equal((await create()).statusCode, 404)
})

test('ordinary browser management serves no app manifest, worker or subscription API', async t => {
  const { request } = await fixture(t)
  const home = await request('/')
  assert.equal(home.statusCode, 200)
  assert.equal(home.headers['cache-control'], 'no-store')
  assert.doesNotMatch(home.body, /rel="manifest"|id="subscribe"/)
  const client = await request('/admin.js')
  assert.doesNotMatch(client.body, /serviceWorker|pushManager|Notification\.requestPermission/)
  for (const path of ['/sw.js','/manifest.webmanifest','/icon-192.png','/icon-512.png']) {
    assert.equal((await request(path)).statusCode, 404)
  }
  for (const path of ['/api/push/subscriptions','/api/push/test']) {
    assert.equal((await request(path, 'POST', {})).statusCode, 404)
  }
  const state = (await request('/api/state')).json()
  assert.ok(!('subscriptions' in state || 'publicKey' in state))
})
