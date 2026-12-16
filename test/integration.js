import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { certificates, composeFor } from './stack.js'

const origin = 'https://127.0.0.1:18081'
const upload = 'http://127.0.0.1:18080/files/'
const encode = value => Buffer.from(value).toString('base64')
const digest = data => createHash('sha256').update(data).digest('hex')

test('real tusd, restart, resume, checksum, range, isolation and lockdown', { timeout: 240000 }, async t => {
  const local = process.env.TEST_RUNNING === '1'
  const dir = local ? process.env.TEST_TLS : mkdtempSync(join(tmpdir(), 'filedrop-stack-'))
  const compose = composeFor(dir, 'filedrop-check-' + process.pid)
  if (!local) {
    t.after(() => {
      try { compose('down', '-v', '--remove-orphans') } finally { rmSync(dir, { recursive:true, force:true }) }
    })
    certificates(dir)
    if (!process.env.TEST_IMAGE) execFileSync('docker', ['build', '--quiet', '-t', 'filedrop-test:local', '.'], { stdio:'inherit' })
    compose('run', '--rm', 'init')
    compose('up', '-d', '--wait', '--wait-timeout', '60', 'app', 'tusd', 'page')
  }
  const pinned = readFileSync(join(dir, 'tls', 'fullchain.pem'))
  function call(path, method = 'GET', data, extra = {}) {
    return new Promise((resolve, reject) => {
      const body = data && JSON.stringify(data)
      const headers = { origin, ...extra }
      if (body) Object.assign(headers, { 'content-type':'application/json', 'content-length':Buffer.byteLength(body) })
      const req = request(origin + path, { method, ca:pinned, headers, timeout:10000, agent:false }, res => {
        const chunks = []
        res.on('error', reject).on('data', c => chunks.push(c)).on('end', () => {
          const data = Buffer.concat(chunks)
          resolve({ status:res.statusCode, body:data, json:() => JSON.parse(data), headers:res.headers })
        })
      })
      req.on('timeout', () => req.destroy(Error('admin timeout')))
      req.on('error', reject)
      req.end(body)
    })
  }

  const tus = (method, url, headers, body) => fetch(url, {
    method, body, redirect:'manual', signal:AbortSignal.timeout(15000), headers: {
      'Tus-Resumable':'1.0.0', 'Connection':'close', ...headers
    }
  })
  const start = (code, size) => tus('POST', upload, {
    'X-Upload-Code':code, 'Upload-Length':String(size),
    'Upload-Metadata':'filename ' + encode('전송.bin') + ',filetype ' + encode('application/octet-stream'),
    'CF-Connecting-IP':'192.0.2.44', 'CF-IPCountry':'KR', 'CF-Ray':'demo-test'
  })
  const patch = (url, start, bytes) => tus('PATCH', url, {
    'Content-Type':'application/offset+octet-stream', 'Upload-Offset':String(start),
    'CF-Connecting-IP':'192.0.2.44'
  }, bytes)
  const state = async () => (await call('/api/state')).json()
  const page = await fetch('http://127.0.0.1:18083/')
  assert.match(await page.text(), /파일 보내기/)
  assert.equal((await fetch('http://127.0.0.1:18083/api/state')).status, 404)
  assert.equal((await call('/hooks', 'POST', {})).status, 404)
  assert.equal((await start('', 100)).status, 403)
  const content = randomBytes(1024 * 1024 + 109)
  const result = await call('/api/codes', 'POST', { label: 'Integration' })
  assert.equal(result.status, 201)
  const { code } = result.json()
  const created = await start(code, content.length)
  assert.equal(created.status, 201, await created.text())
  const url = created.headers.get('location')
  assert.ok(url.startsWith(upload))
  const id = url.slice(upload.length)
  assert.match(id, /^[a-f0-9]{32}$/)
  assert.equal((await start(code, 1)).status, 413)
  const first = await patch(url, 0, content.subarray(0, 32768))
  assert.equal(first.status, 204)
  assert.equal((await state()).files.find(f => f.id === id).progress, 32768)
  assert.equal((await call('/api/files/' + id + '/download')).status, 404)
  assert.ok([404, 405].includes((await tus('GET', url)).status))
  assert.ok([404, 405].includes((await tus('DELETE', url)).status))
  if (!local) {
    compose('restart', 'app', 'tusd')
    compose('up', '-d', '--wait', '--wait-timeout', '60', 'app', 'tusd')
  }
  let head
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      head = await tus('HEAD', url)
      break
    } catch (error) {
      if (!['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(error.cause?.code) || attempt === 11) throw error
      await wait(250)
    }
  }
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('upload-offset'), '32768')
  assert.ok(!head.headers.get('upload-metadata').includes(code))
  assert.equal((await patch(url, 0, content.subarray(0, 30))).status, 409)
  assert.equal((await patch(url, 32768, content.subarray(32768))).status, 204)
  let file
  for (let i=0; i<50; i++) {
    file = (await state()).files.find(f => f.id === id)
    if (file?.status === 'ready') break
    await wait(100)
  }
  assert.equal(file?.status, 'ready')
  const path = '/api/files/' + id
  assert.equal((await tus('HEAD', url)).status, 404)
  const full = await call(path + '/download')
  assert.equal(full.status, 200)
  assert.equal(digest(full.body), digest(content))
  const last = await call(path + '/download', 'GET', null, { range:'bytes=32768-' })
  assert.equal(last.status, 206)
  assert.equal(digest(last.body), digest(content.subarray(32768)))
  const events = (await call('/api/events?type=upload_started')).json()
  assert.equal(events.rows.find(e => e.file_id === id).ip, '192.0.2.44')
  if (!local) {
    compose('restart', 'app')
    compose('up', '-d', '--wait', '--wait-timeout', '60', 'app')
    for (let n=0; n<30; n++) {
      file = (await state()).files.find(f => f.id === id)
      if (file?.sha256) break
      await wait(100)
    }
    assert.equal(file.sha256, digest(content))
  }
  const next = (await call('/api/codes','POST',{})).json()
  const active = (await start(next.code, 16)).headers.get('location')
  const lock = await call('/api/lockdown', 'POST')
  assert.ok(lock.json().cancelled >= 1)
  assert.equal((await tus('HEAD', active)).status, 404)
  assert.equal((await start(next.code, 16)).status, 403)
  assert.equal((await call(path, 'DELETE')).status, 204)
  assert.equal((await call(path + '/download')).status, 404)
})
