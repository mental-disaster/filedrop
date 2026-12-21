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
  const project = 'filedrop-check-' + process.pid
  const compose = composeFor(dir, project)
  if (!local) {
    t.after(() => {
      try { compose('down', '-v', '--remove-orphans') } finally { rmSync(dir, { recursive:true, force:true }) }
    })
    certificates(dir)
    if (!process.env.TEST_IMAGE) execFileSync('docker', ['build', '--quiet', '-t', 'filedrop-test:local', '.'], { stdio:'inherit' })
    compose('run', '--rm', 'init')
    compose('up', '-d', '--wait', '--wait-timeout', '60', 'app', 'tusd', 'page', 'download')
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
  const gateway = 'http://127.0.0.1:18084'
  const outside = (url, options = {}) => fetch(gateway + url, {
    redirect: 'manual', signal: AbortSignal.timeout(10000), ...options
  })
  async function createLink() {
    const issued = await call(path + '/links', 'POST', {})
    assert.equal(issued.status, 201)
    const { url, id } = issued.json()
    const link = new URL(url)
    assert.equal(link.origin, 'https://127.0.0.1:18085')
    const response = await outside('/d/open', {
      method: 'POST', headers: { origin: link.origin, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'token=' + link.hash.slice(1)
    })
    assert.equal(response.status, 303)
    const location = response.headers.get('location')
    const cookie = response.headers.get('set-cookie').split(';')[0]
    const read = (headers = {}, method = 'GET') => outside(location, {
      method, headers: { cookie, 'cf-connecting-ip': '203.0.113.44', 'x-real-ip': '192.0.2.1', ...headers }
    })
    return { id, read, location }
  }
  for (const url of ['/api/state', path + '/download', '/api/events', '/hooks', '/stream']) {
    assert.equal((await outside(url)).status, 404)
  }
  assert.equal((await outside(path + '/links', { method: 'POST' })).status, 404)
  const link = await createLink()
  assert.equal((await outside(link.location)).status, 404)
  assert.equal((await link.read({}, 'HEAD')).status, 200)
  const firstPart = await link.read({ range: 'bytes=0-32767' })
  assert.equal(firstPart.status, 206)
  assert.equal(digest(Buffer.from(await firstPart.arrayBuffer())), digest(content.subarray(0, 32768)))
  for (let n = 0; n < 50; n++) {
    if ((await call('/api/events?type=download_part')).json().rows.length) break
    await wait(50)
  }
  assert.equal((await state()).links[0].uses, 0)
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
  const rest = await link.read({ range: 'bytes=32768-' })
  assert.equal(rest.status, 206)
  assert.equal(digest(Buffer.from(await rest.arrayBuffer())), digest(content.subarray(32768)))
  for (let n = 0; n < 50 && (await state()).links.length; n++) await wait(50)
  assert.equal((await link.read()).status, 404)
  const publicLogs = (await call('/api/events?type=public_download')).json().rows
  assert.equal(publicLogs[0].ip, '203.0.113.44')
  assert.equal(publicLogs[0].detail.link, link.id)
  const revoked = await createLink()
  assert.equal((await call('/api/links/' + revoked.id, 'DELETE')).status, 204)
  assert.equal((await revoked.read()).status, 404)
  const blocked = await createLink()
  const next = (await call('/api/codes','POST',{})).json()
  const active = (await start(next.code, 16)).headers.get('location')
  const lock = await call('/api/lockdown', 'POST')
  assert.ok(lock.json().cancelled >= 1)
  assert.ok(lock.json().links >= 1)
  assert.equal((await blocked.read()).status, 404)
  assert.equal((await tus('HEAD', active)).status, 404)
  assert.equal((await start(next.code, 16)).status, 403)
  const deleted = await createLink()
  assert.equal((await call(path, 'DELETE')).status, 204)
  assert.equal((await deleted.read()).status, 404)
  assert.equal((await call(path + '/download')).status, 404)
  if (!local) {
    const basic = composeFor(dir, project, false)
    basic('--profile', 'download', 'stop', 'download')
    basic('up', '-d', '--wait', '--wait-timeout', '60', 'app', 'tusd', 'page')
    assert.equal((await state()).sharing, false)
    assert.equal((await call(path + '/links', 'POST', {})).status, 403)
    await assert.rejects(outside('/d/'))
  }
})
