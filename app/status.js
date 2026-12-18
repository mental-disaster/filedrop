import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeIP, day } from './config.js'

function snapshot(directory, file) {
  try {
    return JSON.parse(readFileSync(join(directory, file), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function prefix(ip, wide) {
  if (!ip.includes(':')) return wide ? ip.split('.').slice(0, 2).join('.') : ip
  const [l, r = ''] = ip.split('::')
  const start = l ? l.split(':') : []
  const end = r ? r.split(':') : []
  return [...start, ...Array(8 - start.length - end.length).fill('0'), ...end].slice(0, wide ? 2 : 4).join(':')
}

export function refreshHost(store, config) {
  const peers = snapshot(config.status, 'peers.json') || {}
  for (const [vpn, endpoint] of Object.entries(peers)) {
    const address = normalizeIP(vpn)
    const ip = normalizeIP(endpoint)
    if (!address || !ip) continue
    const latest = store.sql(`SELECT ip FROM events WHERE type='vpn_change'
      AND json_extract(detail,'$.vpn')=? ORDER BY id DESC LIMIT 1`).get(address)
    if (latest && prefix(latest.ip, false) === prefix(ip, false)) continue
    const network = prefix(ip, true)
    const known = store.sql(`SELECT 1 FROM events WHERE type='vpn_change' AND at>=?
      AND json_extract(detail,'$.vpn')=? AND json_extract(detail,'$.network')=? LIMIT 1`)
      .get(store.now() - store.limits.history, address, network)
    store.log('vpn_change', { ip, device: config.devices[address] }, {}, {
      vpn: address, network, first: !known
    })
  }
}

export function certificateStatus(certificates, time) {
  return Object.entries(certificates).map(([name, cert]) => {
    const expires = Date.parse(cert.validTo) / 1000
    const lifetime = (expires - Date.parse(cert.validFrom) / 1000) / day
    const urgent = Math.min(30, Math.ceil(lifetime / 10))
    const warning = Math.min(90, Math.ceil(lifetime / 3))
    const days = Math.ceil((expires - time) / day)
    return { name, days, expires, level: days <= urgent ? 'urgent' : days <= warning ? 'warning' : 'normal' }
  })
}

const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
const percent = n => count(n) != null && n <= 100 ? n : null
function pending(value) {
  return typeof value?.pending === 'boolean' && count(value.days) != null
    ? { pending: value.pending, days: value.days } : null
}

export function hostStatus(directory, now) {
  function read(name, maxAge) {
    let data
    try { data = snapshot(directory, name) } catch {}
    const at = count(data?.at)
    if (!at) return { at: null, stale: true }
    return { ...data, stale: now < at || now - at >= maxAge }
  }
  const health = read('health.json', 180)
  const daily = read('daily.json', 26 * 3600)
  const c = health.containers
  const patches = daily.patches
  return {
    at: health.at, stale: health.stale, database: health.database === true, peers: health.peers === true,
    root: percent(health.root), data: percent(health.data), reboot: pending(health.reboot),
    containers: count(c?.running) != null && count(c.expected) && c.running <= c.expected && count(c.restarts) != null
      ? { running: c.running, expected: c.expected, restarts: c.restarts } : null,
    daily: {
      at: daily.at, stale: daily.stale, failed: health.dailyFailed === true, database: daily.database === true,
      patches: count(patches?.installed) != null && count(patches.failures) != null
        ? { installed: patches.installed, failures: patches.failures } : null,
      image: pending(daily.image), oom: count(daily.oom)
    }
  }
}
