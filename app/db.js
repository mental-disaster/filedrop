import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { defaults } from './config.js'

export const timestamp = () => Math.floor(Date.now() / 1000)
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const fileID = /^[0-9a-f]{32}$/
export const clean = (input, limit) => typeof input === 'string'
  ? input.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, limit)
  : ''

export function codeHash(input) {
  if (typeof input !== 'string' || input.length > 64) return null
  const code = input.toUpperCase().replace(/[-\s]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (code.length !== 8 || ![...code].every(c => alphabet.includes(c))) return null
  return createHash('sha256').update(code).digest('hex')
}

export class Store {
  constructor(path, limits = defaults, now = timestamp) {
    this.db = new DatabaseSync(path)
    this.limits = limits
    this.now = now
    this.cache = new Map()
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA trusted_schema=OFF;
      CREATE TABLE IF NOT EXISTS codes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        max_files INTEGER NOT NULL, max_bytes INTEGER NOT NULL, revoked_at INTEGER, label TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, code_id INTEGER REFERENCES codes(id) ON DELETE SET NULL,
        name TEXT NOT NULL, mime TEXT, size INTEGER NOT NULL CHECK(size>=0), sha256 TEXT,
        status TEXT NOT NULL CHECK(status IN ('uploading','ready')),
        created_at INTEGER NOT NULL, completed_at INTEGER, expires_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS files_code ON files(code_id);
      CREATE TABLE IF NOT EXISTS links (
        id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL UNIQUE,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, max_uses INTEGER NOT NULL,
        uses INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
        covered TEXT NOT NULL DEFAULT '[]'
      ) STRICT;
      CREATE INDEX IF NOT EXISTS links_file ON links(file_id);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL,
        ip TEXT, country TEXT, agent TEXT, device TEXT, ray TEXT,
        file_id TEXT, name TEXT, size INTEGER, mime TEXT, sha256 TEXT, code_id INTEGER, detail TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_type ON events(type,id);
      CREATE INDEX IF NOT EXISTS events_time ON events(at);
      CREATE INDEX IF NOT EXISTS events_issued ON events(code_id) WHERE type='code_issued';
      CREATE INDEX IF NOT EXISTS events_hashed ON events(file_id) WHERE type='file_hashed';
    `)
  }

  sql(query) {
    if (!this.cache.has(query)) this.cache.set(query, this.db.prepare(query))
    return this.cache.get(query)
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  log(type, actor = {}, file = {}, detail = null) {
    const fields = [this.now(), type, actor.ip, actor.country, actor.agent, actor.device, actor.ray,
      file.id, file.name, file.size, file.mime, file.sha256, file.code_id,
      detail && JSON.stringify(detail)]
    this.sql(`INSERT INTO events
      (at,type,ip,country,agent,device,ray,file_id,name,size,mime,sha256,code_id,detail)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...fields.map(value => value ?? null))
  }

  issue({ label = '', files, bytes, ttl } = {}, actor) {
    const { maxFiles, maxBytes, codeTTL, codeFiles, codeBytes } = this.limits
    files ??= codeFiles
    bytes ??= codeBytes
    ttl ??= codeTTL
    if (![files, bytes, ttl].every(n => Number.isSafeInteger(n) && n > 0) ||
        files > maxFiles || bytes > maxBytes || ttl > 86400) throw new RangeError('Invalid code limits')
    const raw = [...randomBytes(8)].map(n => alphabet[n & 31]).join('')
    const now = this.now()
    const memo = clean(label, 80).trim()
    return this.transaction(() => {
      const { lastInsertRowid: id } = this.sql(`INSERT INTO codes
        (code_hash,created_at,expires_at,max_files,max_bytes,label) VALUES(?,?,?,?,?,?)`)
        .run(codeHash(raw), now, now + ttl, files, bytes, memo)
      this.log('code_issued', actor, { code_id: id }, { label: memo, expires: now + ttl, files, bytes })
      return { id, code: raw.slice(0, 4) + '-' + raw.slice(4), expires: now + ttl }
    })
  }

  usage() {
    return this.sql('SELECT count(*) files, coalesce(sum(size),0) bytes FROM files').get()
  }

  file(id) {
    return this.sql('SELECT * FROM files WHERE id=?').get(id)
  }

  activeCodes() {
    return this.sql(`SELECT c.id,c.label,c.max_files,c.max_bytes,c.created_at,c.expires_at,
      count(f.id) used_files,coalesce(sum(f.size),0) used_bytes FROM codes c
      LEFT JOIN files f ON f.code_id=c.id WHERE revoked_at IS NULL AND c.expires_at>?
      GROUP BY c.id ORDER BY c.id DESC`).all(this.now())
  }

  prune() {
    const cutoff = this.now() - this.limits.history
    this.sql('DELETE FROM links WHERE expires_at<=?').run(this.now())
    this.sql('DELETE FROM codes WHERE expires_at<?').run(cutoff)
    this.sql('DELETE FROM events WHERE at<?').run(cutoff)
    for (const type of ['upload_denied', 'admin_denied', 'anomaly', 'download_part']) {
      this.sql(`DELETE FROM events WHERE type=? AND id <=
        (SELECT id FROM events WHERE type=? ORDER BY id DESC LIMIT 1 OFFSET ?)`)
        .run(type, type, this.limits.eventCap)
    }
  }

  close() {
    this.db.close()
  }
}
