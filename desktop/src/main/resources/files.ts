import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { CloudAttachment } from '@best/contracts'
import { localAttachmentNameSchema, cloudAttachmentSchema } from '@best/contracts'
import { FOLDERS, defaultRoot, ensureGuide } from './paths'

export type Entry = { relative: string; size: number; updated: number; identity: string; version: string }

const MAX_PATH = 4096,
  MAX_DEPTH = 12,
  MAX_FILES = 10000,
  MAX_READ = 4 * 1024 * 1024
const EXT = new Set([
  '.md',
  '.mdx',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.html',
  '.htm',
  '.png',
  '.jpeg',
  '.jpg',
  '.webp',
  '.log',
])
const IMG = new Set(['.png', '.jpeg', '.jpg', '.webp'])
const O_NOFOLLOW = (fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0
const O_NOFOLLOW_ANY = process.platform === 'darwin' ? 0x20000000 : O_NOFOLLOW
const O_NONBLOCK = (fs.constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0
const SKIP_DIRS = new Set(['.best', '.git', 'node_modules'])

function fail(code: string, msg: string): never {
  const e = new Error(msg) as NodeJS.ErrnoException
  e.code = code
  throw e
}
function nfc(s: string): string {
  return s.normalize('NFC')
}
function isHidden(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules'
}
function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
  }
  return false
}
function safeComponent(c: string): boolean {
  if (!c || c === '.' || c === '..' || c.includes('/') || c.includes('\\') || c.includes('\0')) return false
  if (hasControl(c)) return false
  if (isHidden(c)) return false
  return localAttachmentNameSchema.safeParse(c).success
}
export function allowedRelative(relative: string): boolean {
  if (!relative || relative.length > MAX_PATH || relative.includes('\0') || relative.includes('\\'))
    return false
  if (hasControl(relative)) return false
  const parts = nfc(relative).split('/')
  if (parts.length > MAX_DEPTH + 1) return false
  return parts.every(safeComponent)
}
function rootId(root: string): { dev: bigint; ino: bigint } {
  const st = fs.lstatSync(root, { bigint: true })
  if (!st.isDirectory() || st.isSymbolicLink()) fail('EUNSAFE', '资源根目录不安全')
  return { dev: st.dev, ino: st.ino }
}
function checkRoot(root: string, id: { dev: bigint; ino: bigint }): void {
  const cur = rootId(root)
  if (cur.dev !== id.dev || cur.ino !== id.ino) fail('EUNSAFE', '资源根目录已变更')
}
function checkDirChain(root: string, rel: string): void {
  const parts = nfc(rel).split('/').filter(Boolean)
  let cur = root
  for (const p of parts) {
    cur = path.join(cur, p)
    const st = fs.lstatSync(cur, { bigint: true })
    if (st.isSymbolicLink() || !st.isDirectory()) fail('EUNSAFE', '目录结构不安全')
  }
}
function walk(
  root: string,
  relative: string,
  id: { dev: bigint; ino: bigint },
  leaf: (full: string, st: fs.BigIntStats) => void,
): void {
  if (!allowedRelative(relative)) fail('EUNSAFE', '路径不安全')
  checkRoot(root, id)
  const parts = nfc(relative).split('/')
  let cur = root
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i])
    const st = fs.lstatSync(cur, { bigint: true })
    if (st.isSymbolicLink()) fail('EUNSAFE', '不允许符号链接')
    if (i < parts.length - 1) {
      if (!st.isDirectory()) fail('EUNSAFE', '目录结构异常')
      continue
    }
    if (!st.isFile()) fail('EUNSAFE', '仅支持普通文件')
    if (st.nlink !== 1n) fail('EUNSAFE', '不允许硬链接文件')
    leaf(cur, st)
  }
}
function versionOf(st: fs.BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
}
function entryOf(relative: string, st: fs.BigIntStats): Entry {
  return {
    relative: nfc(relative),
    size: Number(st.size),
    updated: Number(st.mtimeMs),
    identity: `${st.dev}:${st.ino}:${st.birthtimeMs}`,
    version: versionOf(st),
  }
}
function openNoFollow(full: string): number {
  const fd = fs.openSync(full, fs.constants.O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
  const st = fs.fstatSync(fd, { bigint: true })
  if (!st.isFile() || st.nlink !== 1n) {
    fs.closeSync(fd)
    fail('EUNSAFE', '文件不安全')
  }
  return fd
}
function readCapped(full: string): Buffer {
  const fd = openNoFollow(full)
  try {
    const st = fs.fstatSync(fd, { bigint: true })
    if (st.size > BigInt(MAX_READ)) fail('EFBIG', '文件超过 4 MiB 限制')
    const buf = Buffer.alloc(Number(st.size))
    let off = 0
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off)
      if (n <= 0) break
      off += n
    }
    if (off !== buf.length) fail('EIO', '文件读取不完整，请刷新后重试')
    const after = fs.fstatSync(fd, { bigint: true })
    if (after.size !== st.size || after.mtimeNs !== st.mtimeNs || after.ino !== st.ino)
      fail('EAGAIN', '文件已被修改，请刷新后重试')
    return buf
  } finally {
    fs.closeSync(fd)
  }
}
function checkDb(dbPath: string): void {
  for (const p of [dbPath, `${dbPath}-journal`, `${dbPath}-shm`, `${dbPath}-wal`]) {
    let st: fs.BigIntStats
    try {
      st = fs.lstatSync(p, { bigint: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw e
    }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) fail('EUNSAFE', '数据库文件不安全')
  }
}
function ensureRealDir(parent: string, name: string): string {
  const dir = path.join(parent, name)
  let st: fs.BigIntStats | undefined
  try {
    st = fs.lstatSync(dir, { bigint: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) fail('EUNSAFE', '目录不安全')
    return dir
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const after = fs.lstatSync(dir, { bigint: true })
  if (after.isSymbolicLink() || !after.isDirectory()) fail('EUNSAFE', '目录不安全')
  return dir
}
function readOwner(dir: string): string | undefined {
  const m = path.join(dir, '.best', 'owner')
  let st: fs.BigIntStats
  try {
    st = fs.lstatSync(m, { bigint: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) fail('EUNSAFE', '所有者标记不安全')
  return fs.readFileSync(m, 'utf8').trim()
}
function hasIndex(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, '.best', 'index.sqlite'))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
}
export function createArea(
  documents: string,
  scope: string,
  exactRoot?: string,
): { root: string; dbPath: string; check(): void } {
  if (!/^[0-9a-f]{64}$/i.test(scope)) fail('EINVAL', 'scope 无效')
  let docs: string
  try {
    docs = fs.realpathSync(documents)
  } catch {
    fail('EINVAL', '文档目录不存在')
  }
  const dst = fs.lstatSync(docs, { bigint: true })
  if (!dst.isDirectory() || dst.isSymbolicLink()) fail('EUNSAFE', '文档目录不安全')
  const selected = exactRoot ?? defaultRoot(docs, scope)
  const parent = path.dirname(selected)
  const parentReal = fs.realpathSync(parent)
  if (parentReal !== parent) fail('EUNSAFE', '工作区父目录不安全')
  const pst = fs.lstatSync(parentReal, { bigint: true })
  if (!pst.isDirectory() || pst.isSymbolicLink()) fail('EUNSAFE', '工作区父目录不安全')
  const root = ensureRealDir(parentReal, path.basename(selected))
  const owner = readOwner(root)
  if (owner === undefined) {
    if (hasIndex(root)) fail('EUNSAFE', '索引存在但缺少所有者标记，拒绝使用')
  } else if (owner !== scope) {
    fail('EUNSAFE', '工作区所有者不匹配')
  }
  const bestDir = ensureRealDir(root, '.best')
  ensureRealDir(bestDir, 'Trash')
  for (const r of FOLDERS) {
    const parts = r.split('/')
    let cur = root
    for (const p of parts) cur = ensureRealDir(cur, p)
  }
  ensureGuide(root)
  const own = path.join(bestDir, 'owner')
  let ownSt: fs.BigIntStats | undefined
  try {
    ownSt = fs.lstatSync(own, { bigint: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (!ownSt) {
    if (hasIndex(root)) fail('EUNSAFE', '索引缺少所有者信息')
    const fd = fs.openSync(own, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    try {
      fs.writeFileSync(fd, scope)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } else {
    if (ownSt.isSymbolicLink() || !ownSt.isFile() || ownSt.nlink !== 1n) fail('EUNSAFE', '所有者标记不安全')
    if (fs.readFileSync(own, 'utf8').trim() !== scope) fail('EUNSAFE', '所有者不匹配，拒绝混合读取')
  }
  const dbPath = path.join(bestDir, 'index.sqlite')
  let dbSt: fs.BigIntStats | undefined
  try {
    dbSt = fs.lstatSync(dbPath, { bigint: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  if (!dbSt) {
    const fd = fs.openSync(dbPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    dbSt = fs.lstatSync(dbPath, { bigint: true })
  }
  if (dbSt.isSymbolicLink() || !dbSt.isFile() || dbSt.nlink !== 1n) fail('EUNSAFE', '数据库文件不安全')
  const id = rootId(root)
  const bestId = rootId(bestDir)
  const trashId = rootId(path.join(bestDir, 'Trash'))
  const dbId = { dev: dbSt.dev, ino: dbSt.ino }
  return {
    root,
    dbPath,
    check() {
      checkRoot(root, id)
      if (readOwner(root) !== scope) fail('EUNSAFE', '所有者不匹配，拒绝混合读取')
      checkRoot(bestDir, bestId)
      checkRoot(path.join(bestDir, 'Trash'), trashId)
      checkDb(dbPath)
      const cur = fs.lstatSync(dbPath, { bigint: true })
      if (cur.dev !== dbId.dev || cur.ino !== dbId.ino) fail('EUNSAFE', '数据库文件已变更')
    },
  }
}
export function inspect(root: string, relative: string): Entry {
  const id = rootId(root)
  let out: Entry | undefined
  walk(root, relative, id, (_f, st) => {
    out = entryOf(relative, st)
  })
  if (!out) fail('ENOENT', '文件不存在')
  return out
}
export async function scan(
  root: string,
  known: Set<string>,
  signal: AbortSignal,
): Promise<{ entries: Entry[]; partial: boolean }> {
  const id = rootId(root),
    entries: Entry[] = []
  let partial = false
  const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (signal.aborted || entries.length >= MAX_FILES) {
      partial = true
      return
    }
    let handle: fs.Dir
    try {
      handle = await fs.promises.opendir(dir)
    } catch {
      partial = true
      return
    }
    try {
      for await (const d of handle) {
        if (signal.aborted || entries.length >= MAX_FILES) {
          partial = true
          return
        }
        if (isHidden(d.name) || SKIP_DIRS.has(d.name)) continue
        if (!rel && d.name === 'AGENTS.md') continue
        const childRel = rel ? `${rel}/${d.name}` : d.name
        if (!allowedRelative(childRel)) continue
        const full = path.join(dir, d.name)
        let st: fs.BigIntStats
        try {
          st = fs.lstatSync(full, { bigint: true })
        } catch {
          partial = true
          continue
        }
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          if (depth < MAX_DEPTH) await visit(full, childRel, depth + 1)
          else partial = true
          continue
        }
        if (!st.isFile() || st.nlink !== 1n) continue
        const ext = path.extname(d.name).toLowerCase()
        if (!EXT.has(ext) && !known.has(nfc(childRel))) continue
        entries.push(entryOf(childRel, st))
      }
    } catch {
      partial = true
    }
  }
  await visit(root, '', 0)
  checkRoot(root, id)
  return { entries, partial }
}
export function bytes(attachment: CloudAttachment): Buffer {
  const parsed = cloudAttachmentSchema.safeParse(attachment)
  if (!parsed.success) fail('EINVAL', '附件格式无效')
  const a = parsed.data
  if (a.kind === 'text') return Buffer.from(a.text, 'utf8')
  const idx = a.data.indexOf(',')
  if (idx < 0) fail('EINVAL', '图片数据无效')
  return Buffer.from(a.data.slice(idx + 1), 'base64')
}
export function read(root: string, relative: string): Buffer {
  const id = rootId(root)
  let buf: Buffer | undefined
  walk(root, relative, id, (full) => {
    buf = readCapped(full)
  })
  if (!buf) fail('ENOENT', '文件不存在')
  return buf
}
function sniffImage(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
    return 'image/webp'
  return undefined
}
export function attachment(root: string, relative: string, hint?: 'image' | 'text'): CloudAttachment {
  const ext = path.extname(relative).toLowerCase()
  const buf = read(root, relative)
  const name = path.basename(relative)
  const wantImage = hint === 'image' || (hint === undefined && IMG.has(ext))
  let att: CloudAttachment
  if (wantImage) {
    const mime = sniffImage(buf)
    if (!mime) fail('EINVAL', '图片格式不受支持')
    att = { kind: 'image', name, data: `data:${mime};base64,${buf.toString('base64')}` }
  } else {
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf)
    } catch {
      fail('EINVAL', '文本不是有效的 UTF-8')
    }
    if (text.length > 32768) fail('EINVAL', '文本超过 32768 字符限制')
    att = { kind: 'text', name, text }
  }
  const parsed = cloudAttachmentSchema.safeParse(att)
  if (!parsed.success) fail('EINVAL', '附件不受支持或超出限制')
  return parsed.data
}
function truncateUtf8(s: string, maxBytes: number): string {
  let out = ''
  for (const ch of s) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break
    out += ch
  }
  return out
}
export function automationFolder(root: string, subscriptionId: string, day: string): string {
  const month = day.slice(0, 7)
  const id = rootId(root)
  if (!safeComponent(subscriptionId) || !/^\d{4}-\d{2}$/.test(month)) fail('EUNSAFE', '订阅目录不安全')
  const folder = ensureRealDir(root, 'Automations')
  const subscription = ensureRealDir(folder, subscriptionId)
  ensureRealDir(subscription, month)
  checkRoot(root, id)
  return ['Automations', subscriptionId, month].join('/')
}

export function candidate(root: string, folder: string, filename: string): string {
  const id = rootId(root)
  const cleanFolder = nfc(folder).replace(/^\/+|\/+$/g, '')
  if (cleanFolder && !allowedRelative(cleanFolder)) fail('EUNSAFE', '目录不安全')
  if (cleanFolder) checkDirChain(root, cleanFolder)
  const base = nfc(path.basename(filename))
  const rawExt = path.extname(base),
    ext = rawExt.length > 100 ? '' : rawExt,
    stem = base.slice(0, base.length - ext.length)
  if (!safeComponent(base)) fail('EUNSAFE', '文件名不安全')
  for (let i = 1; i < 10000; i++) {
    const suffix = i === 1 ? '' : ` (${i})`
    const maxStem = 250 - Buffer.byteLength(ext + suffix, 'utf8')
    const name = truncateUtf8(stem, Math.max(1, maxStem)) + suffix + ext
    if (Buffer.byteLength(name, 'utf8') > 255) continue
    const rel = cleanFolder ? `${cleanFolder}/${name}` : name
    if (!allowedRelative(rel)) continue
    const full = path.join(root, rel)
    try {
      fs.lstatSync(full)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        checkRoot(root, id)
        return rel
      }
      throw e
    }
  }
  fail('EEXIST', '无法生成唯一文件名')
}
function tempName(dir: string): string {
  return path.join(dir, `.best-tmp-${crypto.randomBytes(12).toString('hex')}`)
}
function writeTemp(dir: string, body: Buffer, updated?: number): string {
  const tmp = tempName(dir)
  const fd = fs.openSync(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_ANY,
    0o600,
  )
  try {
    try {
      fs.writeFileSync(fd, body)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (updated !== undefined) {
      const t = new Date(updated)
      fs.utimesSync(tmp, t, t)
    }
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {}
    throw error
  }
  return tmp
}
function validateParent(root: string, relative: string): string {
  const parts = nfc(relative).split('/')
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i])
    const st = fs.lstatSync(cur, { bigint: true })
    if (st.isSymbolicLink() || !st.isDirectory()) fail('EUNSAFE', '目录结构不安全')
  }
  return cur
}
export function publish(root: string, relative: string, body: Buffer, updated?: number): Entry {
  const id = rootId(root)
  if (!allowedRelative(relative)) fail('EUNSAFE', '路径不安全')
  const dir = validateParent(root, relative)
  const full = path.join(root, relative)
  const tmp = writeTemp(dir, body, updated)
  try {
    try {
      fs.linkSync(tmp, full)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') fail('EEXIST', '目标文件已存在')
      throw e
    }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
  checkRoot(root, id)
  return inspect(root, relative)
}
export function replace(root: string, relative: string, body: Buffer, version: string): Entry {
  const id = rootId(root)
  const cur = inspect(root, relative)
  if (cur.version !== version) fail('ESTALE', '文件已被修改，请刷新后重试')
  const dir = validateParent(root, relative)
  const full = path.join(root, relative)
  const tmp = writeTemp(dir, body)
  try {
    const again = inspect(root, relative)
    if (again.version !== version) fail('ESTALE', '文件已被修改，请刷新后重试')
    const bestDir = path.join(root, '.best')
    const trashDir = path.join(bestDir, 'Trash')
    checkDirChain(root, '.best/Trash')
    const baseName = truncateUtf8(path.basename(relative), 180)
    const backup = path.join(trashDir, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${baseName}`)
    fs.copyFileSync(full, backup, fs.constants.COPYFILE_EXCL)
    const recheck = inspect(root, relative)
    if (recheck.version !== version) fail('ESTALE', '文件已被修改，请刷新后重试')
    fs.renameSync(tmp, full)
    checkRoot(root, id)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
  return inspect(root, relative)
}
export function trash(root: string, relative: string, version: string): void {
  const id = rootId(root)
  const cur = inspect(root, relative)
  if (cur.version !== version) fail('ESTALE', '文件已被修改，请刷新后重试')
  const full = path.join(root, relative)
  checkDirChain(root, '.best/Trash')
  const trashDir = path.join(root, '.best', 'Trash')
  const baseName = truncateUtf8(path.basename(relative), 180)
  const dest = path.join(trashDir, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${baseName}`)
  fs.renameSync(full, dest)
  checkRoot(root, id)
}
