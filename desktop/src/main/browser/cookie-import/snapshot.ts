import {
  copyFileSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  existsSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { CookieImportError } from './types'

type FileSignature = {
  dev: bigint
  ino: bigint
  size: bigint
  mtimeNs: bigint
  ctimeNs: bigint
}

function signature(path: string): FileSignature | null {
  try {
    const stat = statSync(path, { bigint: true })
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    }
  } catch {
    return null
  }
}

function sameSignature(a: FileSignature | null, b: FileSignature | null) {
  if (!a || !b) return a === b
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined
}

function mapCopyError(error: unknown): CookieImportError {
  const code = errorCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new CookieImportError('database-not-found', '未找到浏览器的 Cookie 数据库。')
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new CookieImportError('permission-denied', '系统拒绝读取浏览器的 Cookie 数据库。')
  }
  return new CookieImportError('database-copy-failed', '无法复制 Cookie 数据库，请先完全关闭来源浏览器后重试。')
}

/**
 * Copy a cookie SQLite database and its WAL sidecars into a private temp
 * directory. The source browser may be running, so retry until the stat
 * snapshots on both sides agree. Never returns a path the caller should keep
 * after cleanup().
 */
export function snapshotSqlite(file: string, extra: string[] = ['-wal', '-shm']) {
  const directory = mkdtempSync(join(tmpdir(), 'best-cookie-import-'))
  const target = join(directory, basename(file) || 'Cookies')
  const cleanup = () => rmSync(directory, { recursive: true, force: true })
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = signature(file)
      if (!before) throw new CookieImportError('database-not-found', '未找到浏览器的 Cookie 数据库。')
      const beforeSidecars = extra.map((suffix) => signature(file + suffix))
      copyFileSync(file, target)
      for (const suffix of extra) {
        const sidecarSource = file + suffix
        try {
          if (existsSync(sidecarSource)) copyFileSync(sidecarSource, target + suffix)
          else try { unlinkSync(target + suffix) } catch { /* absent */ }
        } catch (error) {
          throw mapCopyError(error)
        }
      }
      const after = signature(file)
      const afterSidecars = extra.map((suffix) => signature(file + suffix))
      const copied = signature(target)
      const copiedSidecars = extra.map((suffix) => signature(target + suffix))
      const unchanged = sameSignature(before, after) &&
        beforeSidecars.every((item, index) => sameSignature(item, afterSidecars[index])) &&
        copied?.size === before.size &&
        beforeSidecars.every((item, index) => {
          const copy = copiedSidecars[index]
          if (!item) return !copy
          return !!copy && copy.size === item.size
        })
      if (unchanged) {
        return {
          databasePath: target,
          cleanup: () => {
            try { cleanup() } catch { /* ignore cleanup failure */ }
          },
        }
      }
    }
    throw new CookieImportError('database-changed', 'Cookie 数据库正在被浏览器写入。请先完全关闭来源浏览器后重试。')
  } catch (error) {
    cleanup()
    if (error instanceof CookieImportError) throw error
    throw mapCopyError(error)
  }
}

export function openReadonlySqlite(path: string): DatabaseSync {
  const db = new DatabaseSync(path, {
    readOnly: true,
    readBigInts: true,
    timeout: 250,
    defensive: true,
    limits: { attach: 0 },
  } as ConstructorParameters<typeof DatabaseSync>[1])
  db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;')
  return db
}

export function tableColumns(db: DatabaseSync, table = 'cookies'): Set<string> {
  try {
    return new Set(
      db.prepare(`PRAGMA table_info(${table})`).all()
        .flatMap((row) => (typeof (row as { name?: unknown }).name === 'string' ? [(row as { name: string }).name] : [])),
    )
  } catch {
    return new Set()
  }
}
