import {
  createCipheriv, createECDH, createPrivateKey, createPublicKey, ECDH,
  hkdfSync, randomBytes, sign
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const origins = new Set([
  'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'
])

export function allowedEndpoint(endpoint) {
  try {
    const url = new URL(endpoint)
    const host = url.hostname
    return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      !url.hash && url.pathname !== '/' && url.href === endpoint &&
      (origins.has(host) || /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/.test(host) ||
        /^[a-z0-9-]+\.push\.apple\.com$/.test(host))
  } catch { return false }
}

function keyBytes(key, length) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(key)) throw Error('Invalid key')
  const bytes = Buffer.from(key, 'base64url')
  if (bytes.length !== length) throw Error('Invalid key length')
  return bytes
}

export function validSubscription({ endpoint, p256dh, auth }) {
  try {
    if (!allowedEndpoint(endpoint)) return false
    keyBytes(auth, 16)
    const point = keyBytes(p256dh, 65)
    return ECDH.convertKey(point, 'prime256v1').equals(point)
  } catch { return false }
}

export function encrypt(subscription, message, salt = randomBytes(16), secret) {
  const receiver = keyBytes(subscription.p256dh, 65)
  const auth = keyBytes(subscription.auth, 16)
  const sender = createECDH('prime256v1')
  if (secret) sender.setPrivateKey(secret)
  else sender.generateKeys()
  const pub = sender.getPublicKey()
  const data = Buffer.from(message)
  if (data.length > 3993) throw Error('Push payload too large')
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), receiver, pub])
  const ikm = hkdfSync('sha256', sender.computeSecret(receiver), auth, info, 32)
  const key = hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12)
  const cipher = createCipheriv('aes-128-gcm', key, nonce)
  return Buffer.concat([salt, Buffer.from([0, 0, 16, 0, 65]), pub, cipher.update(data),
    cipher.update(Buffer.of(2)), cipher.final(), cipher.getAuthTag()])
}

export function authorization(endpoint, key, contact, now) {
  const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url')
  const audience = new URL(endpoint).origin
  const subject = new URL(contact)
  if (subject.protocol !== 'https:' || subject.href !== subject.origin + '/') throw Error('Invalid VAPID contact')
  const jwt = encode({ typ: 'JWT', alg: 'ES256' }) + '.' +
    encode({ aud: audience, exp: now + 43200, sub: subject.href })
  const sig = sign('sha256', Buffer.from(jwt), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
  const { x, y, crv } = createPublicKey(key).export({ format: 'jwk' })
  if (crv !== 'P-256') throw Error('Invalid signing key')
  const pub = Buffer.concat([Buffer.of(4), keyBytes(x, 32), keyBytes(y, 32)]).toString('base64url')
  return `vapid t=${jwt}.${sig}, k=${pub}`
}

export async function deliver(job, key, contact, send = fetch) {
  const results = []
  for (const sub of job.subscriptions) {
    const result = { id: sub.id, at: Math.floor(Date.now() / 1000), status: 0 }
    try {
      if (!validSubscription(sub)) throw Error('Invalid subscription')
      const res = await send(sub.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: {
          Authorization: authorization(sub.endpoint, key, contact, result.at),
          TTL: '86400', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream'
        },
        body: encrypt(sub, JSON.stringify(job.message))
      })
      result.status = res.status
      await res.body?.cancel()
    } catch {}
    results.push(result)
  }
  return results
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const key = createPrivateKey(readFileSync('/signing/vapid.pem'))
    const job = JSON.parse(readFileSync(0, 'utf8'))
    console.log(JSON.stringify(await deliver(job, key, process.env.PUBLIC_ORIGIN)))
  } catch {
    console.error('Push job failed')
    process.exitCode = 1
  }
}
