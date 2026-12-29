import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type {
  DiskResource,
  ResourceCatalog,
  ResourceLocalRow,
  ResourceReply,
  ResourceRequest,
  ResourceSnapshot,
} from '@best/contracts'
import { resourceCatalogSchema } from '@best/contracts'
import {
  allowedRelative,
  automationFolder,
  attachment,
  bytes,
  candidate,
  createArea,
  inspect,
  publish,
  read,
  replace,
  scan,
  trash,
  type Entry,
} from './files'

const PAGE_FOLDER = 'Notes'
const INBOX_FOLDER = 'Inbox'
const WATCH_DEBOUNCE = 400
const FALLBACK_INTERVAL = 5000

interface IndexRow {
  id: string
  relative: string
  identity: string
  size: number
  version: string
  updated: number
  page: number
  kind: string | null
  live: number
}

interface ReceiptRow {
  id: string
  relative: string
  digest: string
  done: number
}

interface MetaRow {
  catalog: string
  revision: number
  migrated: number
}

const EMPTY_CATALOG: ResourceCatalog = {
  spaces: [],
  rules: [],
  stars: [],
  recent: [],
  threads: {},
}

function digestOf(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex')
}

function parseCatalog(raw: string): ResourceCatalog {
  return resourceCatalogSchema.parse(JSON.parse(raw))
}

function isPagePath(relative: string): boolean {
  return relative.startsWith(`${PAGE_FOLDER}/`) && relative.toLowerCase().endsWith('.md')
}

function toDisk(row: IndexRow): DiskResource {
  return {
    id: row.id,
    name: row.relative.split('/').pop() ?? row.relative,
    relative: row.relative,
    updated: row.updated,
    page: row.page === 1,
    size: row.size,
    version: row.version,
  }
}

function sameRow(a: IndexRow, b: IndexRow): boolean {
  return (
    a.relative === b.relative &&
    a.identity === b.identity &&
    a.size === b.size &&
    a.version === b.version &&
    a.updated === b.updated &&
    a.page === b.page &&
    a.kind === b.kind &&
    a.live === b.live
  )
}

export function openResources(
  documents: string,
  scope: string,
  notify: () => void,
  exactRoot?: string,
): { root: string; request(input: ResourceRequest): Promise<ResourceReply>; close(): void } {
  const area = createArea(documents, scope, exactRoot)
  const root = area.root
  area.check()

  const db = new DatabaseSync(area.dbPath)
  const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
  const version = versionRow?.user_version ?? 0
  if (version > 1) {
    db.close()
    throw new Error('数据库版本不兼容，请升级应用')
  }
  db.exec('PRAGMA trusted_schema = OFF')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA journal_mode = DELETE')
  db.exec(`
    CREATE TABLE IF NOT EXISTS resources (
      id TEXT PRIMARY KEY,
      relative TEXT NOT NULL,
      identity TEXT NOT NULL,
      size INTEGER NOT NULL,
      version TEXT NOT NULL,
      updated INTEGER NOT NULL,
      page INTEGER NOT NULL,
      kind TEXT,
      live INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS resources_relative ON resources(relative);
    CREATE INDEX IF NOT EXISTS resources_identity ON resources(identity);
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      catalog TEXT NOT NULL,
      revision INTEGER NOT NULL,
      migrated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY,
      relative TEXT NOT NULL,
      digest TEXT NOT NULL,
      done INTEGER NOT NULL
    );
  `)
  if (version < 1) db.exec('PRAGMA user_version = 1')

  const metaRow = db.prepare('SELECT catalog, revision, migrated FROM meta WHERE id = 1').get() as
    MetaRow | undefined
  if (!metaRow) {
    db.prepare('INSERT INTO meta (id, catalog, revision, migrated) VALUES (1, ?, 0, 0)').run(
      JSON.stringify(EMPTY_CATALOG),
    )
  }

  const stmt = {
    all: db.prepare('SELECT * FROM resources ORDER BY updated DESC'),
    byId: db.prepare('SELECT * FROM resources WHERE id = ?'),
    byRelative: db.prepare('SELECT * FROM resources WHERE relative = ?'),
    insert: db.prepare(
      'INSERT INTO resources (id, relative, identity, size, version, updated, page, kind, live) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    update: db.prepare(
      'UPDATE resources SET relative = ?, identity = ?, size = ?, version = ?, updated = ?, page = ?, kind = ?, live = ? WHERE id = ?',
    ),
    remove: db.prepare('DELETE FROM resources WHERE id = ?'),
    meta: db.prepare('SELECT catalog, revision, migrated FROM meta WHERE id = 1'),
    setCatalog: db.prepare('UPDATE meta SET catalog = ?, revision = ? WHERE id = 1'),
    receipt: db.prepare('SELECT * FROM receipts WHERE id = ?'),
    insertReceipt: db.prepare('INSERT INTO receipts (id, relative, digest, done) VALUES (?, ?, ?, 0)'),
    updateReceipt: db.prepare('UPDATE receipts SET relative = ?, digest = ?, done = ? WHERE id = ?'),
    pendingCount: db.prepare('SELECT COUNT(*) AS n FROM receipts WHERE done = 0'),
  }

  let closed = false
  let queue: Promise<unknown> = Promise.resolve()
  let watcher: FSWatcher | null = null
  let debounceTimer: NodeJS.Timeout | null = null
  let fallbackTimer: NodeJS.Timeout | null = null
  const abort = new AbortController()

  const ensureOpen = (): void => {
    if (closed) throw new Error('资源存储已关闭')
    area.check()
  }

  const enqueue = <T>(task: () => Promise<T> | T): Promise<T> => {
    const run = queue.then(async () => {
      ensureOpen()
      return task()
    })
    queue = run.catch(() => undefined)
    return run
  }

  const readMeta = (): MetaRow => {
    const row = stmt.meta.get() as MetaRow | undefined
    if (!row) throw new Error('资源索引元数据缺失')
    return row
  }

  const upsertRow = (row: IndexRow): void => {
    const existing = stmt.byId.get(row.id) as IndexRow | undefined
    if (existing) {
      if (!sameRow(existing, row)) {
        stmt.update.run(
          row.relative,
          row.identity,
          row.size,
          row.version,
          row.updated,
          row.page,
          row.kind,
          row.live,
          row.id,
        )
      }
    } else {
      stmt.insert.run(
        row.id,
        row.relative,
        row.identity,
        row.size,
        row.version,
        row.updated,
        row.page,
        row.kind,
        row.live,
      )
    }
  }

  const syncIndex = async (): Promise<{ partial: boolean; seen: Set<string> }> => {
    const rows = stmt.all.all() as unknown as IndexRow[]
    const known = new Set<string>()
    for (const row of rows) known.add(row.relative)
    const result = await scan(root, known, abort.signal)
    ensureOpen()

    const liveByIdentity = new Map<string, IndexRow>()
    const liveByRelative = new Map<string, IndexRow>()
    for (const row of rows) {
      if (row.live !== 1) continue
      if (!liveByIdentity.has(row.identity)) liveByIdentity.set(row.identity, row)
      if (!liveByRelative.has(row.relative)) liveByRelative.set(row.relative, row)
    }
    const scannedIdentities = new Set(result.entries.map((e) => e.identity))

    const reserved = new Map<string, string>()
    const usedIds = new Set<string>()
    for (const entry of result.entries) {
      const byIdentity = liveByIdentity.get(entry.identity)
      if (byIdentity && !usedIds.has(byIdentity.id)) {
        reserved.set(entry.identity, byIdentity.id)
        usedIds.add(byIdentity.id)
        continue
      }
      const byRelative = liveByRelative.get(entry.relative)
      if (byRelative && !usedIds.has(byRelative.id)) {
        const oldIdentityStillLive = scannedIdentities.has(byRelative.identity)
        if (!oldIdentityStillLive) {
          reserved.set(entry.identity, byRelative.id)
          usedIds.add(byRelative.id)
          continue
        }
      }
      const id = `local:${randomUUID()}`
      reserved.set(entry.identity, id)
      usedIds.add(id)
    }

    const seenIds = new Set<string>()
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const entry of result.entries) {
        const id = reserved.get(entry.identity)
        if (!id) continue
        const existing = stmt.byId.get(id) as IndexRow | undefined
        const page = existing ? existing.page === 1 : isPagePath(entry.relative)
        const kind = existing?.kind ?? null
        const next: IndexRow = {
          id,
          relative: entry.relative,
          identity: entry.identity,
          size: entry.size,
          version: entry.version,
          updated: entry.updated,
          page: page ? 1 : 0,
          kind,
          live: 1,
        }
        upsertRow(next)
        seenIds.add(id)
      }
      if (!result.partial) {
        for (const row of rows) {
          if (row.live !== 1) continue
          if (seenIds.has(row.id)) continue
          const next: IndexRow = { ...row, live: 0 }
          if (!sameRow(row, next)) {
            stmt.update.run(
              next.relative,
              next.identity,
              next.size,
              next.version,
              next.updated,
              next.page,
              next.kind,
              next.live,
              next.id,
            )
          }
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { partial: result.partial, seen: seenIds }
  }

  const buildSnapshot = (partial: boolean, seen: Set<string> | null): ResourceSnapshot => {
    const meta = readMeta()
    const rows = stmt.all.all() as unknown as IndexRow[]
    const items = rows.filter((row) => row.live === 1 && (seen === null || seen.has(row.id))).map(toDisk)
    return {
      root,
      items,
      catalog: parseCatalog(meta.catalog),
      revision: meta.revision,
      partial,
      migrated: meta.migrated === 1,
    }
  }

  const requireRow = (id: string): IndexRow => {
    const row = stmt.byId.get(id) as IndexRow | undefined
    if (!row || row.live !== 1) throw new Error('资源不存在或已被移除')
    if (!allowedRelative(row.relative)) throw new Error('资源路径不安全')
    return row
  }

  const verifyCurrent = (row: IndexRow): Entry => {
    const entry = inspect(root, row.relative)
    if (entry.version !== row.version || entry.identity !== row.identity) {
      throw new Error('资源已被外部修改，请刷新后重试')
    }
    return entry
  }

  const handleList = async (): Promise<ResourceReply> => {
    const { partial, seen } = await syncIndex()
    return { op: 'list', snapshot: buildSnapshot(partial, partial ? seen : null) }
  }

  const handleRead = (id: string): ResourceReply => {
    const row = requireRow(id)
    verifyCurrent(row)
    const hint = row.kind === 'image' ? 'image' : row.kind === 'text' ? 'text' : undefined
    const value = attachment(root, row.relative, hint)
    return { op: 'read', attachment: value }
  }

  const handleSave = (input: Extract<ResourceRequest, { op: 'save' }>): ResourceReply => {
    const meta = readMeta()
    if (meta.migrated !== 1) throw new Error('请先完成旧数据迁移')
    const body = bytes(input.attachment)
    const kind = input.attachment.kind
    if (input.page && (kind !== 'text' || !input.attachment.name.toLowerCase().endsWith('.md')))
      throw new Error('页面仅支持 Markdown 文本')
    if (input.id) {
      const row = requireRow(input.id)
      if (!input.version) throw new Error('缺少版本信息')
      if (input.version !== row.version) throw new Error('资源版本已过期，请刷新后重试')
      if (row.page !== 1) throw new Error('该资源不支持页面编辑')
      if (input.page !== true) throw new Error('该资源不支持页面编辑')
      verifyCurrent(row)
      const currentName = row.relative.split('/').pop() ?? row.relative
      const nextName = input.attachment.name
      if (nextName === currentName) {
        const entry = replace(root, row.relative, body, row.version)
        const written = read(root, row.relative)
        if (!written.equals(body)) throw new Error('写入校验失败')
        upsertRow({
          id: row.id,
          relative: row.relative,
          identity: entry.identity,
          size: entry.size,
          version: entry.version,
          updated: entry.updated,
          page: 1,
          kind,
          live: 1,
        })
        return { op: 'save', item: toDisk(requireRow(row.id)) }
      }
      const folder = row.relative.includes('/') ? row.relative.slice(0, row.relative.lastIndexOf('/')) : ''
      const relative = candidate(root, folder, nextName)
      if (!allowedRelative(relative)) throw new Error('资源路径不安全')
      const entry = publish(root, relative, body)
      const written = read(root, relative)
      if (!written.equals(body)) throw new Error('写入校验失败')
      trash(root, row.relative, row.version)
      upsertRow({
        id: row.id,
        relative,
        identity: entry.identity,
        size: entry.size,
        version: entry.version,
        updated: entry.updated,
        page: 1,
        kind,
        live: 1,
      })
      return { op: 'save', item: toDisk(requireRow(row.id)) }
    }
    const folder = input.automation && input.page
      ? automationFolder(root, input.automation.subscriptionId, input.automation.day)
      : input.fromChat && input.page ? 'Artifacts' : input.page ? PAGE_FOLDER : INBOX_FOLDER
    const relative = candidate(root, folder, input.attachment.name)
    if (!allowedRelative(relative)) throw new Error('资源路径不安全')
    const entry = publish(root, relative, body)
    const written = read(root, relative)
    if (!written.equals(body)) throw new Error('写入校验失败')
    const id = `local:${randomUUID()}`
    upsertRow({
      id,
      relative,
      identity: entry.identity,
      size: entry.size,
      version: entry.version,
      updated: entry.updated,
      page: input.page ? 1 : 0,
      kind,
      live: 1,
    })
    return { op: 'save', item: toDisk(requireRow(id)) }
  }

  const handleRemove = (id: string, version: string): ResourceReply => {
    const meta = readMeta()
    if (meta.migrated !== 1) throw new Error('请先完成旧数据迁移')
    const row = requireRow(id)
    if (version !== row.version) throw new Error('资源版本已过期，请刷新后重试')
    verifyCurrent(row)
    trash(root, row.relative, row.version)
    stmt.update.run(
      row.relative,
      row.identity,
      row.size,
      row.version,
      row.updated,
      row.page,
      row.kind,
      0,
      row.id,
    )
    return { op: 'ok' }
  }

  const finalizeMigration = (
    row: ResourceLocalRow,
    relative: string,
    entry: Entry,
    digest: string,
    kind: 'text' | 'image',
  ): void => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const owner = stmt.byRelative.get(relative) as IndexRow | undefined
      if (owner && owner.id !== row.id) stmt.remove.run(owner.id)
      upsertRow({
        id: row.id,
        relative,
        identity: entry.identity,
        size: entry.size,
        version: entry.version,
        updated: row.updated,
        page: row.page ? 1 : 0,
        kind,
        live: 1,
      })
      stmt.updateReceipt.run(relative, digest, 1, row.id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  const handleMigrate = (row: ResourceLocalRow): ResourceReply => {
    const existingReceipt = stmt.receipt.get(row.id) as ReceiptRow | undefined
    const body = bytes(row.attachment)
    const digest = digestOf(body)
    if (existingReceipt && existingReceipt.done === 1) {
      if (existingReceipt.digest !== digest) throw new Error('迁移记录冲突：内容摘要不一致')
      return { op: 'ok' }
    }
    if (readMeta().migrated === 1) throw new Error('迁移已完成，拒绝重复迁移')
    const kind = row.attachment.kind
    const folder = row.page ? PAGE_FOLDER : INBOX_FOLDER

    if (existingReceipt && existingReceipt.digest === digest) {
      const relative = existingReceipt.relative
      if (allowedRelative(relative)) {
        let matches = false
        try {
          matches = read(root, relative).equals(body)
        } catch {
          matches = false
        }
        if (matches) {
          const entry = inspect(root, relative)
          finalizeMigration(row, relative, entry, digest, kind)
          return { op: 'ok' }
        }
      }
    }

    let relative = candidate(root, folder, row.attachment.name)
    if (!allowedRelative(relative)) throw new Error('资源路径不安全')
    if (existingReceipt) {
      stmt.updateReceipt.run(relative, digest, 0, row.id)
    } else {
      stmt.insertReceipt.run(row.id, relative, digest)
    }

    let entry: Entry
    try {
      entry = publish(root, relative, body, row.updated)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      relative = candidate(root, folder, row.attachment.name)
      if (!allowedRelative(relative)) throw new Error('资源路径不安全')
      stmt.updateReceipt.run(relative, digest, 0, row.id)
      entry = publish(root, relative, body, row.updated)
    }
    const written = read(root, relative)
    if (!written.equals(body)) throw new Error('迁移写入校验失败')
    finalizeMigration(row, relative, entry, digest, kind)
    return { op: 'ok' }
  }

  const handleFinish = (catalog: ResourceCatalog): ResourceReply => {
    const meta = readMeta()
    if (meta.migrated === 1) return { op: 'ok' }
    const pending = stmt.pendingCount.get() as { n: number } | undefined
    if ((pending?.n ?? 0) > 0) throw new Error('仍有未完成的迁移任务')
    db.exec('BEGIN IMMEDIATE')
    try {
      stmt.setCatalog.run(JSON.stringify(catalog), meta.revision)
      db.prepare('UPDATE meta SET migrated = 1 WHERE id = 1').run()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    return { op: 'ok' }
  }

  const handleCatalog = (catalog: ResourceCatalog, revision: number): ResourceReply => {
    const meta = readMeta()
    if (meta.migrated !== 1) throw new Error('请先完成旧数据迁移')
    if (revision !== meta.revision) throw new Error('目录版本已过期，请刷新后重试')
    const next = meta.revision + 1
    stmt.setCatalog.run(JSON.stringify(catalog), next)
    return { op: 'catalog', revision: next }
  }

  const dispatch = async (input: ResourceRequest): Promise<ResourceReply> => {
    switch (input.op) {
      case 'list':
        return handleList()
      case 'read':
        return handleRead(input.id)
      case 'save':
        return handleSave(input)
      case 'remove':
        return handleRemove(input.id, input.version)
      case 'migrate':
        return handleMigrate(input.row)
      case 'finish':
        return handleFinish(input.catalog)
      case 'catalog':
        return handleCatalog(input.catalog, input.revision)
      case 'reveal':
        return { op: 'ok' }
      default:
        throw new Error('不支持的操作')
    }
  }

  const scheduleNotify = (): void => {
    if (closed) return
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = null
      if (closed) return
      try {
        notify()
      } catch {
        // ignore listener errors
      }
    }, WATCH_DEBOUNCE)
  }

  const startFallback = (): void => {
    if (fallbackTimer || closed) return
    fallbackTimer = setInterval(() => {
      if (closed) return
      try {
        notify()
      } catch {
        // ignore
      }
    }, FALLBACK_INTERVAL)
  }

  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (closed) return
      const name = typeof filename === 'string' ? filename : ''
      if (!name) {
        scheduleNotify()
        return
      }
      const segments = name.split(/[\\/]/)
      if (segments.some((segment) => segment.startsWith('.'))) return
      scheduleNotify()
    })
    watcher.on('error', () => {
      watcher?.close()
      watcher = null
      startFallback()
    })
  } catch {
    startFallback()
  }

  return {
    root,
    request(input: ResourceRequest): Promise<ResourceReply> {
      return enqueue(() => dispatch(input))
    },
    close(): void {
      if (closed) return
      closed = true
      abort.abort()
      if (debounceTimer) clearTimeout(debounceTimer)
      if (fallbackTimer) clearInterval(fallbackTimer)
      debounceTimer = null
      fallbackTimer = null
      try {
        watcher?.close()
      } catch {
        // ignore
      }
      watcher = null
      try {
        db.close()
      } catch {
        // ignore
      }
    },
  }
}
