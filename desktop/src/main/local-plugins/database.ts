import { createCipheriv, createDecipheriv, randomBytes, type KeyObject } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check, digest, maxArchive } from './archive'
import type { LocalItem, LocalLogin } from './installations'

export type LocalStorage = Readonly<{ root: string; key: KeyObject; current(): boolean }>
type RecordRef = { item: LocalItem; hash: string; pageSha256?: string }
type Ledger = { format: 1; dirty: boolean; records: RecordRef[]; pins: string[] }
const maxIndex = 2 * 1024 * 1024
const writers = new Set<string>()
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}'
const localId = new RegExp('^local:' + uuid + '$')
const revisionId = new RegExp('^revision:' + uuid + '$')

function valid(data: Ledger) {
  check(
    data?.format === 1 &&
      typeof data.dirty === 'boolean' &&
      Array.isArray(data.records) &&
      Array.isArray(data.pins) &&
      data.records.length <= 1024 &&
      data.pins.length <= data.records.length,
  )
  const ids = new Set<string>(),
    revisions = new Set<string>(),
    plugins = new Set<string>()
  for (const { item, hash, pageSha256 } of data.records) {
    check(
      ((item.kind === 'local-reader' && pageSha256 === undefined) ||
        (item.kind === 'local-web' &&
          !('progress' in item) &&
          !('requestsResult' in item) &&
          typeof pageSha256 === 'string' &&
          /^[a-f0-9]{64}$/.test(pageSha256))) &&
        localId.test(item.localId) &&
        revisionId.test(item.localRevisionId) &&
        typeof item.enabled === 'boolean' &&
        (item.state === 'ready' || (!item.enabled && ['draining', 'removing'].includes(item.state))) &&
        Number.isSafeInteger(item.grantEpoch) &&
        item.grantEpoch > 0 &&
        Number.isSafeInteger(item.version) &&
        item.version > 0 &&
        /^[a-f0-9]{64}$/.test(hash) &&
        !ids.has(item.localId) &&
        !revisions.has(item.localRevisionId) &&
        !plugins.has(item.pluginId),
    )
    ids.add(item.localId)
    revisions.add(item.localRevisionId)
    plugins.add(item.pluginId)
  }
  check(
    new Set(data.pins).size === data.pins.length &&
      data.pins.every((id) => data.records.some((r) => r.item.localId === id && r.item.sidebar)),
  )
}

function info(path: string, dir = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  if (!stat) return
  check(
    stat.uid === BigInt(process.getuid!()) &&
      (stat.mode & 0o7777n) === (dir ? 0o700n : 0o600n) &&
      (dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n),
  )
  return stat.dev + ':' + stat.ino
}

// SQLite owns rollback journals inside the exclusively held private directory.
// Only authenticated revision rows are removed. Never enumerate or unlink paths.
export function openDatabase(storage: LocalStorage, owner: LocalLogin) {
  const partition = JSON.stringify(['best.local.reader.v1', owner.realm, owner.deviceScope, owner.userId])
  const { key, root } = storage
  const name = digest(partition)
  const path = join(root, name + '.sqlite')
  let db: DatabaseSync | undefined
  let locked = false
  try {
    check(
      storage.current() === true &&
        key.type === 'secret' &&
        key.symmetricKeySize === 32 &&
        isAbsolute(root) &&
        realpathSync(root) === root,
    )
    const directory = info(root, true)
    check(directory && !writers.has(path))
    writers.add(path)
    locked = true
    const existing = info(path)
    function sidecars() {
      check(!info(path + '-wal') && !info(path + '-shm'))
      if (info(path + '-journal')) check(existing || db)
    }
    sidecars()
    if (!existing)
      closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600))
    const identity = info(path)
    check(identity)
    const sql = (db = new DatabaseSync(path, { allowExtension: false }))
    sql.exec(
      'PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA secure_delete=ON',
    )
    check(sql.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete')
    let failed = false
    let closed = false
    const version = sql.prepare('PRAGMA data_version').get()?.data_version
    function guard() {
      check(
        !closed &&
          !failed &&
          storage.current() === true &&
          info(root, true) === directory &&
          realpathSync(root) === root &&
          info(path) === identity,
      )
      sidecars()
      check(sql.prepare('PRAGMA data_version').get()?.data_version === version)
    }
    function seal(id: string, plain: Buffer) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(partition + '|' + id))
      return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()])
    }
    function read(id: string, limit: number) {
      guard()
      const row = sql
        .prepare('SELECT body FROM local_data WHERE id=? AND length(body) BETWEEN 29 AND ?')
        .get(id, limit + 28)
      check(row?.body instanceof Uint8Array)
      const encrypted = Buffer.from(row.body)
      const cipher = createDecipheriv('aes-256-gcm', key, encrypted.subarray(0, 12))
      cipher.setAAD(Buffer.from(partition + '|' + id))
      cipher.setAuthTag(encrypted.subarray(-16))
      return Buffer.concat([cipher.update(encrypted.subarray(12, -16)), cipher.final()])
    }
    function object(ref: RecordRef) {
      const data = read(ref.item.localRevisionId, maxArchive)
      check(digest(data) === ref.hash)
      return data
    }
    let ledger: Ledger = { format: 1, dirty: false, records: [], pins: [] }
    if (existing) {
      ledger = JSON.parse(read('index', maxIndex).toString('utf8'))
      valid(ledger)
      check(sql.prepare('SELECT count(*) AS n FROM local_data').get()?.n === ledger.records.length + 1)
      for (const ref of ledger.records) Object.freeze(ref.item)
    } else {
      guard()
      sql.exec('BEGIN IMMEDIATE; CREATE TABLE local_data(id TEXT PRIMARY KEY,body BLOB NOT NULL) STRICT')
      sql
        .prepare('INSERT INTO local_data VALUES (?,?)')
        .run('index', seal('index', Buffer.from(JSON.stringify(ledger))))
      sql.exec('COMMIT')
    }
    function save(next: Ledger, before?: RecordRef, addition?: { id: string; body: Buffer }) {
      try {
        valid(next)
        const bytes = Buffer.from(JSON.stringify(next))
        check(bytes.length <= maxIndex)
        guard()
        sql.exec('BEGIN IMMEDIATE')
        if (before) {
          object(before).fill(0)
          check(sql.prepare('DELETE FROM local_data WHERE id=?').run(before.item.localRevisionId).changes === 1)
        }
        if (addition)
          sql.prepare('INSERT INTO local_data VALUES (?,?)').run(addition.id, seal(addition.id, addition.body))
        check(sql.prepare('UPDATE local_data SET body=? WHERE id=?').run(seal('index', bytes), 'index').changes === 1)
        guard()
        sql.exec('COMMIT')
        ledger = next
      } catch {
        failed = true
        try {
          sql.exec('ROLLBACK')
        } catch {
          /* uncertain commit, reopen under recovery */
        }
        throw new Error('本机插件写入未确认')
      }
    }
    return {
      current() {
        try {
          guard()
          return true
        } catch {
          failed = true
          return false
        }
      },
      index: () => ledger,
      object,
      dirty(value: boolean) {
        save({ ...ledger, dirty: value })
      },
      pins(ids: string[]) {
        save({ ...ledger, pins: [...ids] })
      },
      replace(previous: LocalItem | null, next: LocalItem | null, body?: Buffer, pageSha256?: string) {
        const old = ledger.records.find((r) => r.item === previous)
        check(!previous || old)
        const records = ledger.records.filter((r) => r !== old)
        if (next) {
          check(!previous || (next.localId === previous.localId && next.kind === previous.kind))
          if (body)
            check(body.length > 0 && body.length <= maxArchive && old?.item.localRevisionId !== next.localRevisionId)
          else check(old && old.item.localRevisionId === next.localRevisionId)
          // Bind the signed page to the revision, never to an enable toggle.
          const page = body ? pageSha256 : old?.pageSha256
          records.push({
            item: next,
            hash: body ? digest(body) : old!.hash,
            ...(page === undefined ? {} : { pageSha256: page }),
          })
        } else check(old && !body)
        const pins = ledger.pins.filter((id) => records.some((r) => r.item.localId === id && r.item.sidebar))
        save(
          { ...ledger, records, pins },
          !next || body ? old : undefined,
          body ? { id: next!.localRevisionId, body } : undefined,
        )
      },
      close() {
        if (closed) return
        closed = true
        sql.close()
        writers.delete(path)
      },
    }
  } catch {
    db?.close()
    if (locked) writers.delete(path)
    throw new Error('本机插件存储不可用')
  }
}
