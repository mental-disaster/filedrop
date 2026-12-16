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
  const results = snapshot(config.status, 'push.json') || []
  if (!Array.isArray(results)) throw Error('Invalid push results')
  for (const item of results) {
    if (![404, 410].includes(item.status)) continue
    const removed = store.sql('DELETE FROM push_subscriptions WHERE id=? AND created_at<=?').run(item.id, item.at)
    if (removed.changes) store.log('push_expired', {}, {}, { id: item.id })
  }
  return results
}

export function certificateStatus(certificates, time) {
  return Object.entries(certificates).map(([name, cert]) => {
    const expires = Date.parse(cert.validTo) / 1000
    const days = Math.ceil((expires - time) / day)
    return { name, days, expires, level: days <= 14 ? 'urgent' : days <= 60 ? 'warning' : 'normal' }
  })
}
