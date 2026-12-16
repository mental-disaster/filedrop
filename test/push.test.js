import test from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto'
import { encrypt, validSubscription, authorization, allowedEndpoint, deliver } from '../app/push.js'

const subscription = {
  id: 1, endpoint: 'https://fcm.googleapis.com/fcm/send/example',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'
}

test('RFC 8291 section 5, exact header and AES-GCM payload', () => {
  const expected = 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
    'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
    'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
  const salt = Buffer.from(expected, 'base64url').subarray(0, 16)
  const secret = Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url')
  const encrypted = encrypt(subscription, 'When I grow up, I want to be a watermelon', salt, secret)
  assert.equal(encrypted.toString('base64url'), expected)
  assert.throws(() => encrypt(subscription, 'x'.repeat(3994)))
})

test('reject untrusted push endpoints, malformed keys and redirects, validate ES256 signature', async () => {
  for (const url of ['https://127.0.0.1/push', 'https://fcm.googleapis.com.example.org/x', 'http://fcm.googleapis.com/x',
    'https://fcm.googleapis.com:444/test', 'https://fcm.googleapis.com@localhost/test', 'https://notify.windows.com.invalid/test']) {
    assert.equal(allowedEndpoint(url), false)
  }
  assert.ok(validSubscription(subscription))
  assert.ok(!validSubscription({ ...subscription, p256dh: 'invalid' }))
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const contact = 'https://upload.example.com'
  const header = authorization(subscription.endpoint, privateKey, contact, 123456)
  const token = header.split('t=')[1].split(',')[0]
  const [head, body, signature] = token.split('.')
  assert.ok(verify('sha256', Buffer.from(head + '.' + body), {
    key: createPublicKey(privateKey), dsaEncoding: 'ieee-p1363'
  }, Buffer.from(signature, 'base64url')))
  assert.deepEqual(JSON.parse(Buffer.from(body, 'base64url')), {
    aud: 'https://fcm.googleapis.com', sub: contact + '/', exp: 123456 + 43200
  })
  const requests = []
  const result = await deliver({
    subscriptions: [subscription, { ...subscription, endpoint:'https://example.org/invalid' }], message: { title:'시험' }
  }, privateKey, contact, async (url, opts) => {
    requests.push(opts)
    return new Response(null, { status: 201 })
  })
  assert.deepEqual(result.map(s => s.status), [201, 0])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].redirect, 'error')
  assert.equal(requests[0].headers['Content-Encoding'], 'aes128gcm')
})
