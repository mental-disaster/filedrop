import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync, linkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, codeHash } from '../app/db.js'
import { Storage } from '../app/storage.js'
import { hooks, fileName } from '../app/hooks.js'
import { checkStorage, settings, defaults } from '../app/config.js'

function fixture(t, limits = {}) {
  const base = mkdtempSync(join(tmpdir(), 'filedrop-test-'))
  const incoming = join(base, 'incoming')
  const completed = join(base, 'completed')
  mkdirSync(incoming)
  mkdirSync(completed)
  let now = Math.floor(Date.now() / 1000)
  const store = new Store(join(base, 'state.sqlite'), { ...defaults, ...limits }, () => now)
  const storage = new Storage(store, { incoming, completed })
  const server = hooks(store, storage)
  t.after(async () => {
    await server.close()
    store.close()
    rmSync(base, { recursive: true, force: true })
  })
  const send = async payload => (await server.inject({ method: 'POST', url: '/hooks', payload })).json()
  const reserve = (code, size = 3, extra = {}) => send({
    Type: 'pre-create', Event: {
      HTTPRequest: { Method: 'POST', Header: {
        'X-Upload-Code': [code], 'Cf-Connecting-Ip': ['192.0.2.2'], 'User-Agent': ['X'.repeat(310)]
      } },
      Upload: { Size: size, MetaData: { filename: '이름.txt', filetype: 'text/plain' }, ...extra }
    }
  })
  const finish = (id, size = 3) => send({
    Type: 'post-finish', Event: {
      HTTPRequest: { Method: 'PATCH', Header: {} },
      Upload: { ID: id, Size: size, Offset: size }
    }
  })
  return { base, store, storage, incoming, completed, send, reserve, finish, advance: n => { now += n } }
}

test('code normalization, defaults and expiry; no plaintext in SQLite rows', async t => {
  const { store, reserve, advance } = fixture(t)
  assert.equal(codeHash('oill-abcd'), codeHash('01 11 ABCD'))
  assert.equal(codeHash('FFFFFFFFFFFF'), null)
  const { code, id } = store.issue({ ttl: 60 })
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  advance(60)
  assert.equal((await reserve(code)).HTTPResponse.StatusCode, 403)
  assert.equal((await reserve('')).HTTPResponse.StatusCode, 403)
  const record = store.sql('SELECT * FROM codes WHERE id=?').get(id)
  assert.equal(record.code_hash, codeHash(code))
  assert.ok(!JSON.stringify(store.sql('SELECT * FROM events').all()).includes(code))
  assert.equal(store.activeCodes().length, 0)
})

test('concurrent reservations serialize file and byte limits', async t => {
  const { store, reserve } = fixture(t, { maxBytes: 9, maxFiles: 3, codeBytes: 9 })
  const { code } = store.issue({ files: 2, bytes: 7 })
  const results = await Promise.all(Array.from({ length: 16 }, () => reserve(code)))
  assert.equal(results.filter(r => r.ChangeFileInfo).length, 2)
  assert.equal(results.filter(r => r.HTTPResponse?.StatusCode === 413).length, 14)
  const next = store.issue({ files: 3, bytes: 9 })
  assert.equal((await reserve(next.code, 4)).HTTPResponse.StatusCode, 507)
  assert.ok((await reserve(next.code, 3)).ChangeFileInfo)
  assert.equal((await reserve(next.code, 1)).HTTPResponse.StatusCode, 507)
  assert.deepEqual({ ...store.usage() }, { bytes: 9, files: 3 })
  assert.equal(store.sql("SELECT length(agent) len FROM events WHERE type='upload_started'").get().len, 200)
})

test('invalid size, deferred length, path, header and forged finish', async t => {
  const { store, send, reserve, finish } = fixture(t)
  const { code } = store.issue()
  for (const size of [0, -1, 1.2, '2', null, 1e13]) assert.ok((await reserve(code, size)).RejectUpload)
  assert.ok((await reserve(code, 3, { SizeIsDeferred: true })).RejectUpload)
  for (const bad of ['../a', '..\\b', 'a\r\nb', '\u202eevil', '.', '..']) {
    assert.equal(fileName(bad), null)
    assert.ok((await reserve(code, 3, { MetaData: { filename: bad } })).RejectUpload)
  }
  assert.ok(Buffer.byteLength(fileName('한'.repeat(150))) <= 255)
  assert.ok((await send({ Type: 'wrong' })).RejectUpload)
  assert.ok((await finish('../a')).RejectUpload)
  assert.ok((await finish('a'.repeat(32))).RejectUpload)
  const id = (await reserve(code)).ChangeFileInfo.ID
  assert.ok((await finish(id, 4)).RejectUpload)
  await finish(id)
  assert.equal(store.file(id).status, 'uploading')
})

test('repeat finish, hash and expiry keep event history', async t => {
  const { store, storage, incoming, completed, reserve, finish, advance } = fixture(t)
  const { code } = store.issue()
  const id = (await reserve(code)).ChangeFileInfo.ID
  writeFileSync(join(incoming, id), 'abc')
  writeFileSync(join(incoming, id + '.info'), '{}')
  await finish(id)
  await finish(id)
  assert.deepEqual(readdirSync(incoming), [])
  assert.equal(readFileSync(join(completed, id), 'utf8'), 'abc')
  assert.equal(store.file(id).status, 'ready')
  await Promise.all([storage.hashPending(), storage.hashPending()])
  assert.equal(store.file(id).sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  advance(store.limits.lifetime)
  storage.reconcile()
  assert.equal(store.usage().files, 0)
  assert.deepEqual(readdirSync(completed), [])
  assert.deepEqual(store.sql('SELECT type FROM events ORDER BY id').all().map(e => e.type),
    ['code_issued', 'upload_started', 'upload_finished', 'file_hashed', 'file_expired'])
})

test('lost hook, interrupted rename, orphan and missing data recovery', async t => {
  const { store, storage, incoming, completed, reserve } = fixture(t)
  const { code } = store.issue({ files: 2 })
  const a = (await reserve(code)).ChangeFileInfo.ID
  const b = (await reserve(code)).ChangeFileInfo.ID
  writeFileSync(join(incoming, a), 'abc')
  writeFileSync(join(completed, b), 'xyz')
  writeFileSync(join(incoming, b + '.info'), '{}')
  writeFileSync(join(incoming, 'extra'), 'abc')
  writeFileSync(join(completed, 'c'.repeat(32)), 'safe')
  storage.reconcile()
  assert.equal(store.file(a).status, 'ready')
  assert.equal(store.file(b).status, 'ready')
  assert.equal(store.file('c'.repeat(32)).size, 4)
  assert.deepEqual(readdirSync(incoming), [])
  rmSync(join(completed, a))
  storage.reconcile()
  assert.equal(store.file(a), undefined)
  assert.equal(store.usage().files, 2)
})

test('idle, maximum lifetime, hard link rejection, lockdown and event cap', async t => {
  const { store, storage, incoming, base, reserve, advance } = fixture(t, { eventCap: 3 })
  const { code } = store.issue({ files: 4, ttl: 86400 })
  const a = (await reserve(code)).ChangeFileInfo.ID
  const b = (await reserve(code)).ChangeFileInfo.ID
  writeFileSync(join(base, 'other'), 'abc')
  linkSync(join(base, 'other'), join(incoming, a))
  storage.reconcile()
  assert.equal(store.file(a), undefined)
  assert.ok(existsSync(join(base, 'other')))
  advance(3601)
  storage.reconcile()
  assert.equal(store.file(b), undefined)
  const c = (await reserve(code)).ChangeFileInfo.ID
  writeFileSync(join(incoming, c), 'a')
  advance(21600)
  utimesSync(join(incoming, c), store.now(), store.now())
  storage.reconcile()
  assert.equal(store.file(c), undefined)
  await reserve(code)
  assert.equal(storage.lockdown({}).cancelled, 1)
  assert.equal(store.activeCodes().length, 0)
  for (let i = 0; i < 10; i++) assert.equal((await reserve(code)).HTTPResponse.StatusCode, 403)
  storage.reconcile()
  assert.equal(store.sql("SELECT count(*) n FROM events WHERE type='upload_denied'").get().n, 3)
  assert.equal(store.sql("SELECT count(*) n FROM events WHERE type='lockdown'").get().n, 1)
  advance(store.limits.history + 86400)
  storage.reconcile()
  assert.equal(store.sql('SELECT count(*) n FROM codes').get().n, 0)
  assert.equal(store.sql('SELECT count(*) n FROM events').get().n, 0)
})

test('repeated denials cannot evict other kinds of evidence', () => {
  const store = new Store(':memory:', { ...defaults, eventCap: 5 })
  try {
    const kinds = ['anomaly', 'admin_denied', 'upload_denied']
    for (const type of [...kinds, 'download']) store.log(type, {}, {}, { n: 0 })
    for (let n = 1; n <= 6; n++) store.log('upload_denied', {}, {}, { n })
    store.prune()
    const values = type => store.sql('SELECT detail FROM events WHERE type=? ORDER BY id').all(type)
      .map(row => JSON.parse(row.detail).n)
    assert.deepEqual(values('anomaly'), [0])
    assert.deepEqual(values('admin_denied'), [0])
    assert.deepEqual(values('upload_denied'), [2, 3, 4, 5, 6])
    for (let n = 1; n <= 8; n++) {
      for (const type of kinds) store.log(type, {}, {}, { n })
    }
    store.prune()
    for (const type of kinds) assert.deepEqual(values(type), [4, 5, 6, 7, 8])
    assert.deepEqual(values('download'), [0])
  } finally {
    store.close()
  }
})

test('management requires an explicit HTTPS origin without credentials or paths', () => {
  const env = { ADMIN_BIND: '::1', HOOK_BIND: '127.0.0.1' }
  for (const ADMIN_ORIGIN of [undefined, '', 'http://admin.example.org:8081',
    'https://user@admin.example.org:8081', 'https://admin.example.org:8081/login']) {
    assert.throws(() => settings({ ...env, ADMIN_ORIGIN }))
  }
  const origin = 'https://admin.example.org:8081'
  const config = settings({ ...env, ADMIN_ORIGIN: origin })
  assert.equal(config.origin, origin)
  assert.equal(config.cert, '/tls/fullchain.pem')
  assert.equal(config.key, '/tls/privkey.pem')
})

test('disjoint listener addresses and data volume limit', t => {
  const { base } = fixture(t)
  const env = { ADMIN_ORIGIN: 'https://[::1]:8081', ADMIN_BIND: '::1', HOOK_BIND: '127.0.0.1', DATA_DIR: base }
  assert.throws(() => settings({ ...env, ADMIN_BIND: '::' }))
  assert.throws(() => settings({ ...env, ADMIN_BIND: '127.0.0.1' }))
  assert.throws(() => checkStorage(settings({ ...env, MAX_BYTES: String(Number.MAX_SAFE_INTEGER) })))
})
