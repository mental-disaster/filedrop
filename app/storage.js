import { createHash } from 'node:crypto'
import {
  constants, closeSync, createReadStream, fstatSync, lstatSync, openSync,
  readdirSync, renameSync, unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { fileID } from './db.js'
import { Links } from './links.js'

function stat(path) {
  return lstatSync(path, { throwIfNoEntry: false })
}

function valid(info, size) {
  return info?.isFile() && info.nlink === 1 && info.size === size
}

function unlink(path) {
  try { unlinkSync(path) } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
}

export class Storage {
  constructor(store, config) {
    this.store = store
    this.config = config
    this.links = new Links(store)
  }

  path(file, completed = false) {
    if (!fileID.test(file.id)) throw Error('Invalid file id')
    return join(completed ? this.config.completed : this.config.incoming, file.id)
  }

  progress(file) {
    const info = stat(this.path(file))
    return info?.isFile() ? Math.min(info.size, file.size) : 0
  }

  open(file, options = {}) {
    const fd = openSync(this.path(file, true), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!valid(fstatSync(fd), file.size)) throw Error('Invalid data file')
      return createReadStream(null, { fd, ...options })
    } catch (err) {
      closeSync(fd)
      throw err
    }
  }

  finish(file, actor = {}) {
    const store = this.store
    if (store.file(file.id)?.status !== 'uploading') return false
    const from = this.path(file)
    const to = this.path(file, true)
    const before = stat(from)
    const moved = stat(to)
    if (valid(before, file.size) && !moved) {
      renameSync(from, to)
      const after = stat(to)
      if (!valid(after, file.size) || before.ino !== after.ino) {
        store.log('anomaly', actor, file, { reason: 'changed_during_move' })
        return false
      }
    } else if (before || !valid(moved, file.size)) {
      store.log('anomaly', actor, file, { reason: 'invalid_finish_file' })
      return false
    }
    unlink(from + '.info')
    const now = store.now()
    store.transaction(() => {
      store.sql(`UPDATE files SET status='ready',completed_at=?,expires_at=? WHERE id=?`)
        .run(now, now + store.limits.lifetime, file.id)
      store.log('upload_finished', actor, file, { seconds: now - file.created_at })
    })
    return true
  }

  remove(file, type, actor = {}) {
    if (type === 'file_deleted') this.links.cancelStreams(file.id)
    const path = this.path(file, file.status === 'ready')
    if (file.status === 'uploading') {
      unlink(path + '.info')
      unlink(this.path(file, true))
    }
    unlink(path)
    this.store.transaction(() => {
      this.store.sql('DELETE FROM files WHERE id=?').run(file.id)
      this.store.log(type, actor, file)
    })
  }

  lockdown(actor) {
    const store = this.store
    const links = this.links.lockdown()
    const revoked = store.sql('UPDATE codes SET revoked_at=? WHERE revoked_at IS NULL AND expires_at>?')
      .run(store.now(), store.now()).changes
    const active = store.sql("SELECT * FROM files WHERE status='uploading'").all()
    let cancelled = 0
    for (const file of active) {
      try {
        this.remove(file, 'upload_cancelled', actor)
        cancelled++
      } catch {
        store.log('anomaly', actor, file, { reason: 'cancel_failed' })
      }
    }
    const result = { revoked, links, cancelled, failed: active.length - cancelled }
    store.log('lockdown', actor, {}, result)
    return result
  }

  reconcile() {
    const { store } = this
    const now = store.now()
    for (const file of store.sql('SELECT * FROM files').all()) {
      try {
        const ready = stat(this.path(file, true))
        if (file.status === 'ready') {
          if (!ready) {
            store.sql('DELETE FROM files WHERE id=?').run(file.id)
            store.log('anomaly', {}, file, { reason: 'missing_data' })
          } else if (!valid(ready, file.size)) {
            store.log('anomaly', {}, file, { reason: 'bad_data' })
          } else if (file.expires_at <= now) {
            this.remove(file, 'file_expired')
          }
          continue
        }
        const data = stat(this.path(file))
        const last = data ? Math.floor(data.mtimeMs / 1000) : file.created_at
        if (ready || valid(data, file.size)) {
          this.finish(file)
        } else if (data && (!data.isFile() || data.nlink !== 1 || data.size > file.size)) {
          store.log('anomaly', {}, file, { reason: 'invalid_partial' })
          this.remove(file, 'upload_expired')
        } else if (now - last >= store.limits.idle || now - file.created_at >= store.limits.uploadTTL) {
          this.remove(file, 'upload_expired')
        }
      } catch {
        store.log('anomaly', {}, file, { reason: 'reconcile_error' })
      }
    }

    for (const entry of readdirSync(this.config.incoming, { withFileTypes: true })) {
      const [id, ext, ...other] = entry.name.split('.')
      if (entry.isDirectory()) {
        store.log('anomaly', {}, {}, { reason: 'unexpected_directory' })
        continue
      }
      const file = fileID.test(id) ? store.file(id) : null
      if (!other.length && file?.status === 'uploading' &&
          [undefined, 'info', 'lock', 'stop'].includes(ext)) continue
      if (ext === 'lock' && file?.status === 'ready') {
        const lock = stat(join(this.config.incoming, entry.name))
        if (!lock || now * 1000 - lock.mtimeMs < 60000) continue
      }
      unlink(join(this.config.incoming, entry.name))
      store.log('anomaly', {}, {}, { reason: 'untracked_incoming' })
    }
    for (const id of readdirSync(this.config.completed)) {
      if (!fileID.test(id)) {
        store.log('anomaly', {}, {}, { reason: 'unexpected_completed' })
        continue
      }
      if (store.file(id)) continue
      const data = stat(join(this.config.completed, id))
      if (!data?.isFile() || data.nlink !== 1) {
        store.log('anomaly', {}, { id }, { reason: 'invalid_completed' })
        continue
      }
      store.sql(`INSERT INTO files(id,name,size,status,created_at,completed_at,expires_at)
        VALUES(?,?,?,'ready',?,?,?)`).run(id, id, data.size, now, now, now + store.limits.lifetime)
      store.log('anomaly', {}, store.file(id), { reason: 'recovered_completed' })
    }
    store.prune()
  }

  async hashPending() {
    if (this.hashing) return
    this.hashing = true
    const store = this.store
    try {
      const pending = store.sql("SELECT * FROM files WHERE status='ready' AND sha256 IS NULL ORDER BY completed_at").all()
      for (const file of pending) {
        if (this.stopping) break
        if (!store.file(file.id)) continue
        try {
          const hash = createHash('sha256')
          let size = 0
          for await (const chunk of this.open(file)) {
            if (this.stopping) return
            hash.update(chunk)
            size += chunk.length
          }
          if (size !== file.size) throw Error('Size mismatch')
          file.sha256 = hash.digest('hex')
          store.transaction(() => {
            const updated = store.sql("UPDATE files SET sha256=? WHERE id=? AND status='ready'")
              .run(file.sha256, file.id)
            if (updated.changes) store.log('file_hashed', {}, file)
          })
        } catch {
          store.log('anomaly', {}, file, { reason: 'hash_failed' })
        }
      }
    } finally {
      this.hashing = false
    }
  }
}
