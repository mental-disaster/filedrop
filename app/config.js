import { isIP } from 'node:net'
import { resolve, join } from 'node:path'
import { statfsSync, statSync } from 'node:fs'

export const GiB = 1024 ** 3
export const day = 86400
export const defaults = {
  maxFile: 10 * GiB, maxBytes: 20 * GiB, maxFiles: 500,
  lifetime: 48 * 3600, idle: 3600, uploadTTL: 6 * 3600,
  history: 90 * day, eventCap: 100000, codeTTL: 1800,
  codeFiles: 1, codeBytes: 2 * GiB
}

export function normalizeIP(ip) {
  if (!isIP(ip) || ip.includes('%')) return null
  if (isIP(ip) === 4) return ip
  if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) return ip.slice(7)
  return new URL(`http://[${ip}]`).hostname.slice(1, -1)
}

export function settings(env = process.env) {
  const limits = {}
  for (const [key, fallback] of Object.entries(defaults)) {
    const name = key.replace(/[A-Z]+/g, part => '_' + part).toUpperCase()
    const value = Number(env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < 1) throw Error(`Invalid ${name}`)
    limits[key] = value
  }
  if (limits.maxBytes < limits.maxFile || limits.maxFiles < limits.codeFiles ||
      limits.maxBytes < limits.codeBytes || limits.codeTTL > 86400) throw Error('Inconsistent limits')
  const data = resolve(env.DATA_DIR || '/data')
  const state = resolve(env.STATE_DIR || '/state')
  const devices = {}
  for (const [ip, name] of Object.entries(JSON.parse(env.DEVICES || '{}'))) {
    const addr = normalizeIP(ip)
    if (!addr || typeof name !== 'string' || !name.trim() || name.length > 64) throw Error('Invalid device')
    devices[addr] = name.trim()
  }
  const origin = new URL(env.ADMIN_ORIGIN)
  if (origin.protocol !== 'https:' || origin.origin !== env.ADMIN_ORIGIN) throw Error('Invalid ADMIN_ORIGIN')
  const adminHost = normalizeIP(env.ADMIN_BIND)
  const hookHost = normalizeIP(env.HOOK_BIND)
  if (!adminHost || !hookHost || [adminHost, hookHost].some(host => ['0.0.0.0', '::'].includes(host)) ||
      adminHost === hookHost) throw Error('Use two distinct listener addresses')
  return {
    data, incoming: join(data, 'incoming'), completed: join(data, 'completed'),
    database: join(state, 'state.sqlite'), status: resolve(env.STATUS_DIR || '/status'),
    limits, devices, adminHost, hookHost, origin: origin.origin,
    cert: env.TLS_CERT || '/tls/server.crt', key: env.TLS_KEY || '/tls/server.key',
    ca: env.CA_CERT || '/tls/ca.crt', publicKey: env.VAPID_PUBLIC_KEY || ''
  }
}

export function checkStorage(config) {
  const { incoming, completed, limits } = config
  const fs = statfsSync(incoming)
  if (limits.maxBytes > fs.bsize * fs.blocks * 0.9) throw Error('Data limit exceeds 90% of filesystem')
  const a = statSync(incoming)
  const b = statSync(completed)
  if (!a.isDirectory() || !b.isDirectory() || a.dev !== b.dev) throw Error('Invalid data directories')
}
