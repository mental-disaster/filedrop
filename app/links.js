import { createHash, randomBytes } from 'node:crypto'
import { day } from './config.js'
import { range } from './download.js'

function digest(token) {
  return createHash('sha256').update(token).digest('hex')
}

// Half-open ranges keep repeated or overlapping resume requests from counting twice.
function cover(previous, start, length) {
  const merged = []
  for (const [a, b] of [...previous, [start, start + length]].sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1)
    if (last && a <= last[1]) last[1] = Math.max(last[1], b)
    else if (b > a) merged.push([a, b])
  }
  return merged
}

export class Links {
  constructor(store) {
    this.store = store
    this.active = new Map()
  }

  issue(file, { ttl, uses }, actor) {
    const store = this.store
    ttl ??= store.limits.linkTTL
    uses ??= store.limits.linkUses
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > day ||
        !Number.isSafeInteger(uses) || uses < 1 || uses > store.limits.maxLinkUses) {
      throw new RangeError('Invalid link limits')
    }
    const now = store.now()
    if (!file || file.status !== 'ready' || !file.size || !(file.expires_at > now)) return null
    const expires = Math.min(now + ttl, file.expires_at)
    const token = randomBytes(32).toString('base64url')
    return store.transaction(() => {
      const { lastInsertRowid: id } = store.sql(`INSERT INTO links
        (file_id,token_hash,created_at,expires_at,max_uses) VALUES(?,?,?,?,?)`)
        .run(file.id, digest(token), now, expires, uses)
      store.log('link_issued', actor, file, { link: id, expires, uses })
      return { id, token, expires, uses }
    })
  }

  list() {
    const now = this.store.now()
    const rows = this.store.sql(`SELECT l.id,l.file_id,l.expires_at,l.max_uses,l.uses,l.bytes,
        l.bytes>=f.size*(l.max_uses+1) AS exhausted
      FROM links l JOIN files f ON f.id=l.file_id
      WHERE l.expires_at>? AND f.expires_at>? AND l.uses<l.max_uses
      ORDER BY l.id DESC`).all(now, now)
    return rows.flatMap(({ exhausted, ...row }) => {
      const active = this.active.has(row.id)
      return exhausted && !active ? [] : [{ ...row, active }]
    })
  }

  revoke(id, actor) {
    const store = this.store
    const link = store.sql('SELECT file_id FROM links WHERE id=?').get(id)
    if (link) store.transaction(() => {
      store.sql('DELETE FROM links WHERE id=?').run(id)
      store.log('link_revoked', actor, store.file(link.file_id), { link: id })
    })
    this.active.get(id)?.cancel()
  }

  lockdown() {
    const ids = new Set([...this.active.keys(), ...this.list().map(link => link.id)])
    this.store.sql('DELETE FROM links').run()
    this.cancelStreams()
    return ids.size
  }

  cancelStreams(fileId) {
    for (const transfer of this.active.values()) {
      if (!fileId || transfer.file.id === fileId) transfer.cancel()
    }
  }

  resolve(token, headers) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return { status: 404 }
    const now = this.store.now()
    const link = this.store.sql(`SELECT * FROM links WHERE token_hash=? AND expires_at>? AND uses<max_uses`)
      .get(digest(token), now)
    const file = link && this.store.file(link.file_id)
    if (!file || file.status !== 'ready' || !(file.expires_at > now)) return { status: 404 }
    const etag = '"link-' + link.id + '"'
    const requested = !headers['if-range'] || headers['if-range'] === etag ? headers.range : undefined
    const segment = range(requested, file.size)
    if (!segment) return { status: 416, size: file.size }
    const length = segment.end + 1 - segment.start
    return { status: requested === undefined ? 200 : 206, file, link, etag, segment, length }
  }

  reserve(info, actor, cancel) {
    const { file, link, segment, length } = info
    if (this.active.has(link.id)) return { status: 409 }
    const previous = JSON.parse(link.covered)
    if (cover(previous, segment.start, length).length > 128) return { status: 416, size: file.size }
    const budget = file.size * (link.max_uses + 1)
    // Debit before opening the stream. A crash must not restore the outbound budget.
    const changed = this.store.sql(`UPDATE links SET bytes=bytes+? WHERE id=? AND expires_at>?
      AND uses<max_uses AND bytes+?<=?`).run(length, link.id, this.store.now(), length, budget)
    if (!changed.changes) return { status: 429 }
    const transfer = { ...info, actor, cancel, id: randomBytes(24).toString('hex'), previous }
    this.active.set(link.id, transfer)
    return transfer
  }

  settle(transfer, sent, delivered, finished) {
    const { link, file, segment, length, actor, previous } = transfer
    if (this.active.get(link.id) !== transfer) return
    const bytes = Math.min(length, Math.max(sent, delivered))
    const confirmed = finished ? length : Math.min(delivered, length - 1)
    const covered = cover(previous, segment.start, confirmed)
    const complete = finished && covered.length === 1 && covered[0][0] === 0 && covered[0][1] === file.size
    try {
      this.store.transaction(() => {
        this.store.sql(`UPDATE links SET bytes=bytes-?,uses=uses+?,covered=? WHERE id=?`)
          .run(length - bytes, Number(complete), JSON.stringify(complete ? [] : covered), link.id)
        this.store.log(complete ? 'public_download' : 'download_part', actor, file,
          { link: link.id, start: segment.start, bytes, delivered, finished, complete })
      })
    } finally {
      this.active.delete(link.id)
    }
  }
}
