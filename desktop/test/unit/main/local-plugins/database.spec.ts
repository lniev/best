import { generateKeySync, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../../../src/main/local-plugins/database'
import type { LocalItem } from '../../../../src/main/local-plugins/installations'

let root: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-index-')))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function example() {
  const storage = { root, key: generateKeySync('aes', { length: 256 }), current: () => true }
  const login = Object.freeze({
    userId: 7,
    realm: '0'.repeat(64),
    deviceScope: '1'.repeat(64),
    loginScope: '2'.repeat(64),
    signal: new AbortController().signal,
  })
  const item: LocalItem = Object.freeze({
    kind: 'local-reader',
    pluginId: 'sample',
    name: 'Sample',
    sidebar: true,
    progress: true,
    requestsResult: false,
    packageVersion: '1.0.0',
    bundleDigest: 'a'.repeat(64),
    localId: 'local:' + randomUUID(),
    localRevisionId: 'revision:' + randomUUID(),
    version: 1,
    grantEpoch: 1,
    enabled: false,
    state: 'ready',
    sourceId: 'example',
    programId: 'reader',
    programDigest: 'b'.repeat(64),
    programVersion: '1.2',
    policyRevision: 'p',
  })
  const data = Buffer.from('private fixture bytes')
  const db = openDatabase(storage, login)
  db.replace(null, item, data)
  const path = join(root, readdirSync(root)[0])
  return { storage, login, item, path, db, data }
}

describe('local reader disk transactions', () => {
  it('rejects a second writer, altered mode and wrong protected key', () => {
    const { storage, login, db, path } = example()
    expect(() => openDatabase(storage, login)).toThrow()
    db.close()
    expect(() => openDatabase({ ...storage, key: generateKeySync('aes', { length: 256 }) }, login)).toThrow()
    chmodSync(path, 0o644)
    expect(() => openDatabase(storage, login)).toThrow()
    chmodSync(path, 0o600)
    const reopened = openDatabase(storage, login)
    expect(reopened.index().records).toHaveLength(1)
    reopened.close()
  })
  it('refuses an aliased database or sidecar and leaves the unrelated file intact', () => {
    const { db, storage, path, login } = example()
    db.close()
    const other = join(root, 'original')
    writeFileSync(other, 'unrelated', { mode: 0o600 })
    symlinkSync(other, path + '-journal')
    expect(() => openDatabase(storage, login)).toThrow()
    unlinkSync(path + '-journal')
    linkSync(path, join(root, 'alias'))
    expect(() => openDatabase(storage, login)).toThrow()
    expect(readFileSync(other, 'utf8')).toBe('unrelated')
  })
  it('rolls back a staged replacement if ownership is lost after writing the journal', () => {
    const { db, storage, path, login, item, data } = example()
    storage.current = () => !existsSync(path + '-journal')
    const changed = { ...item, localRevisionId: 'revision:' + randomUUID(), packageVersion: '2.0.0' }
    expect(() => db.replace(item, changed, Buffer.from('new bytes'))).toThrow()
    expect(db.current()).toBe(false)
    db.close()
    storage.current = () => true
    const reopened = openDatabase(storage, login)
    expect(reopened.index().records[0].item).toEqual(item)
    expect(reopened.object(reopened.index().records[0])).toEqual(data)
    reopened.close()
  })
  it('survives process exit with a real SQLite write transaction still open', () => {
    const { db, storage, path, login, data } = example()
    db.close()
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `
      const db=new (require("node:sqlite").DatabaseSync)(process.argv[1])
      db.exec("PRAGMA cache_size=2; BEGIN IMMEDIATE; DELETE FROM local_data; INSERT INTO local_data VALUES ('partial',zeroblob(1000000))")
      process.exit(73)
    `,
        path,
      ],
      { cwd: root, env: { HOME: root, TMPDIR: root, NODE_DISABLE_COMPILE_CACHE: '1' }, timeout: 5000 },
    )
    expect(result.status).toBe(73)
    expect(existsSync(path + '-journal')).toBe(true)
    const reopened = openDatabase(storage, login)
    expect(reopened.object(reopened.index().records[0])).toEqual(data)
    reopened.close()
  })
  it('detects tampered revision bytes before deleting any private record', () => {
    const { db, storage, path, login } = example()
    db.close()
    const raw = new DatabaseSync(path)
    raw.exec("UPDATE local_data SET body=randomblob(length(body)) WHERE id <> 'index'")
    raw.close()
    const reopened = openDatabase(storage, login)
    expect(() => reopened.replace(reopened.index().records[0].item, null)).toThrow()
    reopened.close()
    const check = new DatabaseSync(path)
    expect(check.prepare('SELECT count(*) AS n FROM local_data').get()?.n).toBe(2)
    check.close()
  })
})
