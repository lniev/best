import { DatabaseSync } from 'node:sqlite'
import { types } from 'node:util'
import { ensure } from '../agent/errors'
import type { openPrivateProfile } from './private-profile'

// Adapted from Orca src/main/sqlite/sqlite-schema-write-floor.ts and
// src/main/runtime/orchestration/db/lifecycle-{transition,write-transaction-runner}.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.
const schema = 'CREATE TABLE records (id TEXT PRIMARY KEY, body BLOB NOT NULL) STRICT, WITHOUT ROWID'
const version = 1
const application = 0x42455354

// node:sqlite reports SQLite's result code separately from the Node error
// code. Extended result codes retain their primary code in the low byte.
export function sqliteBusy(error: unknown) {
  if (!types.isNativeError(error) || !('code' in error) || error.code !== 'ERR_SQLITE_ERROR' ||
    !('errcode' in error) || typeof error.errcode !== 'number' || !Number.isSafeInteger(error.errcode) ||
    error.errcode < 0) return false
  const primary = error.errcode & 0xff
  return primary === 5 || primary === 6 // SQLITE_BUSY, SQLITE_LOCKED
}

export function openSqlite(profile: ReturnType<typeof openPrivateProfile>, readOnly = false) {
  const db = new DatabaseSync(profile.path, {
    readOnly,
    allowExtension: false,
    enableDoubleQuotedStringLiterals: false,
    defensive: true,
    limits: { attach: 0 },
    timeout: 0,
  })
  try {
    db.exec(
      'PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON',
    )
    ensure(db.prepare('PRAGMA journal_mode').get()?.journal_mode === 'delete')
    // Keep the exclusive lock between transactions, including while the UI is idle.
    ensure(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode === 'exclusive')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function transaction<T>(
  db: DatabaseSync,
  profile: ReturnType<typeof openPrivateProfile>,
  mode: 'open' | 'read' | 'write',
  operation: () => T,
): T {
  profile.check()
  db.exec(mode === 'open' ? 'BEGIN EXCLUSIVE' : mode === 'read' ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    if (mode === 'open' && profile.fresh) {
      db.exec(schema)
      db.exec('PRAGMA application_id = ' + application)
      db.exec('PRAGMA user_version = ' + version)
    }
    ensure(db.prepare('PRAGMA application_id').get()?.application_id === application)
    ensure(db.prepare('PRAGMA user_version').get()?.user_version === version)
    const tables = db.prepare('SELECT sql FROM sqlite_schema LIMIT 2').all()
    ensure(tables.length === 1 && tables[0].sql === schema)
    const result = operation()
    profile.check()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // SQLite may have rolled back already on SQLITE_FULL or I/O error.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
