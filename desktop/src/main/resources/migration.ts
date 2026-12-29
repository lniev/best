import { promises as fs, constants as C } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, dirname, basename, relative, resolve, isAbsolute } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { LEGACY, ownerOf } from './paths'
import { inspect } from './files'

const DB = '.best/index.sqlite'
const GUIDE = 'AGENTS.md'
const FORBIDDEN = new Set(['.git', '.hg', '.svn'])
const CHUNK = 1 << 20
const SKIP_DB = new Set([DB, `${DB}-wal`, `${DB}-journal`, `${DB}-shm`])

type Stat = Awaited<ReturnType<typeof fs.lstat>>
type Row = Record<string, unknown>

function fail(msg: string): never {
  throw new Error(msg)
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent.toLowerCase(), child.toLowerCase())
  return !(rel === '..' || rel.startsWith('../') || isAbsolute(rel))
}

function stableKey(st: Stat): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

function nfc(s: string): string {
  return s.normalize('NFC')
}

function legacyTop(name: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY, name) ? LEGACY[name]! : name
}

async function realDir(p: string, label: string): Promise<string> {
  if (!isAbsolute(p)) fail(`${label}必须是绝对路径`)
  const abs = resolve(p)
  let st: Stat
  try {
    st = await fs.lstat(abs)
  } catch {
    fail(`${label}不存在或无法访问：${abs}`)
  }
  if (st.isSymbolicLink()) fail(`${label}不能是符号链接：${abs}`)
  if (!st.isDirectory()) fail(`${label}不是目录：${abs}`)
  const real = await fs.realpath(abs)
  if (real !== abs) fail(`${label}路径包含符号链接：${abs}`)
  return abs
}

async function targetState(p: string): Promise<'absent' | 'empty' | 'owned' | 'blocked'> {
  let st: Stat
  try {
    st = await fs.lstat(p)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    fail(`无法检查目标目录：${p}`)
  }
  if (st.isSymbolicLink()) fail(`目标不能是符号链接：${p}`)
  if (!st.isDirectory()) fail(`目标不是目录：${p}`)
  const real = await fs.realpath(p)
  if (real !== p) fail(`目标路径包含符号链接：${p}`)
  const entries = await fs.readdir(p)
  if (entries.length === 0) return 'empty'
  if (entries.every((n) => n === '.DS_Store' || n === GUIDE)) return 'empty'
  if (entries.includes('.best')) {
    const owner = ownerOf(p)
    if (owner) {
      try {
        const dbSt = await fs.lstat(join(p, DB))
        if (dbSt.isFile() && !dbSt.isSymbolicLink()) return 'owned'
      } catch {
        /* fallthrough */
      }
    }
  }
  return 'blocked'
}

async function sha256File(p: string, signal: AbortSignal): Promise<string> {
  const h = createHash('sha256')
  const fh = await fs.open(p, C.O_RDONLY | C.O_NOFOLLOW)
  try {
    const buf = Buffer.allocUnsafe(CHUNK)
    let pos = 0
    for (;;) {
      if (signal.aborted) fail('迁移已取消')
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos)
      if (bytesRead === 0) break
      h.update(buf.subarray(0, bytesRead))
      pos += bytesRead
    }
  } finally {
    await fh.close()
  }
  return h.digest('hex')
}

async function copyFile(src: string, dst: string, signal: AbortSignal): Promise<void> {
  const sst = await fs.lstat(src)
  if (sst.isSymbolicLink()) fail('不支持符号链接，请移除后重试')
  if (!sst.isFile()) fail(`不支持非普通文件：${src}`)
  if (sst.nlink > 1) fail('不支持硬链接文件，请移除后重试')
  const noFollow = process.platform === 'darwin' ? 0x20000000 : C.O_NOFOLLOW
  const fh = await fs.open(src, C.O_RDONLY | noFollow)
  try {
    const out = await fs.open(dst, C.O_WRONLY | C.O_CREAT | C.O_EXCL, sst.mode & 0o777)
    try {
      const buf = Buffer.allocUnsafe(CHUNK)
      let pos = 0
      for (;;) {
        if (signal.aborted) fail('迁移已取消')
        const { bytesRead } = await fh.read(buf, 0, CHUNK, pos)
        if (bytesRead === 0) break
        let written = 0
        while (written < bytesRead) {
          const r = await out.write(buf, written, bytesRead - written, pos + written)
          if (r.bytesWritten <= 0) fail('写入失败')
          written += r.bytesWritten
        }
        pos += bytesRead
      }
      await out.sync()
    } finally {
      await out.close()
    }
  } finally {
    await fh.close()
  }
  await fs.chmod(dst, sst.mode & 0o777)
  await fs.utimes(dst, sst.atime, sst.mtime)
}

function uniqueName(taken: Set<string>, base: string): string {
  if (!taken.has(base)) return base
  const dot = base.lastIndexOf('.')
  const stem = dot > 0 ? base.slice(0, dot) : base
  const ext = dot > 0 ? base.slice(dot) : ''
  for (let i = 1; i < 100000; i++) {
    const cand = `${stem}-${i}${ext}`
    if (!taken.has(cand)) return cand
  }
  fail(`无法为 ${base} 生成唯一名称`)
}

interface Ctx {
  signal: AbortSignal
  legacy: boolean
  renames: Map<string, string>
  srcStats: Map<string, string>
  dirStats: Map<string, string>
}

async function copyDir(
  sourceDir: string,
  targetDir: string,
  srcRelative: string,
  dstRelative: string,
  ctx: Ctx,
): Promise<void> {
  if (ctx.signal.aborted) fail('迁移已取消')
  const sst = await fs.lstat(sourceDir)
  if (sst.isSymbolicLink()) fail('不支持符号链接，请移除后重试')
  if (!sst.isDirectory()) fail(`不是目录：${sourceDir}`)
  ctx.dirStats.set(srcRelative, stableKey(sst))
  await fs.mkdir(targetDir, { recursive: true, mode: sst.mode & 0o777 })
  const names = (await fs.readdir(sourceDir)).sort()
  const taken = new Set(await fs.readdir(targetDir))
  for (const name of names) {
    if (ctx.signal.aborted) fail('迁移已取消')
    const top = srcRelative === ''
    if (top && FORBIDDEN.has(name)) fail(`源目录包含禁止的版本控制目录：${name}`)
    const s = join(sourceDir, name)
    const st = await fs.lstat(s)
    if (st.isSymbolicLink()) fail('不支持符号链接，请移除后重试')
    const childSrcRel = srcRelative ? `${srcRelative}/${name}` : name
    if (SKIP_DB.has(childSrcRel)) continue
    const mapped = top && ctx.legacy ? legacyTop(name) : name
    let outName = mapped
    if (taken.has(outName)) {
      if (st.isDirectory()) {
        const existing = join(targetDir, outName)
        const est = await fs.lstat(existing)
        if (!est.isDirectory() || est.isSymbolicLink()) outName = uniqueName(taken, mapped)
      } else {
        outName = uniqueName(taken, mapped)
      }
    }
    taken.add(outName)
    const d = join(targetDir, outName)
    const childDstRel = dstRelative ? `${dstRelative}/${outName}` : outName
    ctx.renames.set(nfc(childSrcRel), nfc(childDstRel))
    if (st.isDirectory()) {
      await copyDir(s, d, childSrcRel, childDstRel, ctx)
    } else if (st.isFile()) {
      if (st.nlink > 1) fail('不支持硬链接文件，请移除后重试')
      ctx.srcStats.set(childSrcRel, stableKey(st))
      await copyFile(s, d, ctx.signal)
      const sHash = await sha256File(s, ctx.signal)
      const dHash = await sha256File(d, ctx.signal)
      if (sHash !== dHash) fail(`校验失败，文件内容不一致：${s}`)
    } else {
      fail(`不支持的文件类型：${s}`)
    }
  }
  await fs.chmod(targetDir, sst.mode & 0o777)
  await fs.utimes(targetDir, sst.atime, sst.mtime)
}

async function verifySource(sourceDir: string, srcRelative: string, ctx: Ctx): Promise<void> {
  if (ctx.signal.aborted) fail('迁移已取消')
  const sst = await fs.lstat(sourceDir)
  if (sst.isSymbolicLink()) fail('不支持符号链接，请移除后重试')
  if (!sst.isDirectory()) fail(`源目录变化：${sourceDir}`)
  const prev = ctx.dirStats.get(srcRelative)
  if (!prev || prev !== stableKey(sst)) fail(`源目录在迁移期间发生变化：${sourceDir}`)
  const names = (await fs.readdir(sourceDir)).sort()
  for (const name of names) {
    const s = join(sourceDir, name)
    const st = await fs.lstat(s)
    if (st.isSymbolicLink()) fail('不支持符号链接，请移除后重试')
    const childSrcRel = srcRelative ? `${srcRelative}/${name}` : name
    if (SKIP_DB.has(childSrcRel)) continue
    if (st.isDirectory()) {
      await verifySource(s, childSrcRel, ctx)
    } else if (st.isFile()) {
      const key = ctx.srcStats.get(childSrcRel)
      if (!key || key !== stableKey(st)) fail(`源文件在迁移期间发生变化：${s}`)
    } else {
      fail(`不支持的文件类型：${s}`)
    }
  }
}

async function checkSidecars(dir: string): Promise<void> {
  for (const suffix of ['-wal', '-journal', '-shm']) {
    const p = join(dir, DB + suffix)
    try {
      await fs.lstat(p)
      fail(`检测到未合并的 SQLite 日志文件，请先关闭应用：${p}`)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
}

async function copyDatabase(srcRoot: string, stageRoot: string, ctx: Ctx): Promise<void> {
  const srcDb = join(srcRoot, DB)
  const dstDb = join(stageRoot, DB)
  const sst = await fs.lstat(srcDb)
  if (sst.isSymbolicLink() || !sst.isFile()) fail(`源数据库不是普通文件：${srcDb}`)
  const before = stableKey(sst)
  const src = new DatabaseSync(srcDb, { readOnly: true })
  try {
    src.exec('PRAGMA trusted_schema=OFF')
    const dvRow = src.prepare('PRAGMA data_version').get() as unknown as Row | undefined
    const dvBefore = Number(dvRow?.data_version ?? 0)
    const ic = src.prepare('PRAGMA integrity_check').get() as unknown as Row | undefined
    if (ic?.integrity_check !== 'ok') fail('源数据库完整性检查失败')
    if (ctx.legacy) {
      const uv = src.prepare('PRAGMA user_version').get() as unknown as Row | undefined
      if (Number(uv?.user_version ?? 0) !== 1) fail('源数据库版本不受支持')
    }
    await backup(src, dstDb)
    await fs.chmod(dstDb, 0o600)
    const dst = new DatabaseSync(dstDb)
    try {
      dst.exec('PRAGMA trusted_schema=OFF')
      dst.exec('PRAGMA journal_mode=DELETE')
      const ic2 = dst.prepare('PRAGMA integrity_check').get() as unknown as Row | undefined
      if (ic2?.integrity_check !== 'ok') fail('目标数据库完整性检查失败')
      const rewrite = (rel: string): string => {
        const norm = nfc(rel)
        const direct = ctx.renames.get(norm)
        if (direct !== undefined) return direct
        const parts = norm.split('/')
        for (let i = parts.length - 1; i > 0; i--) {
          const prefix = parts.slice(0, i).join('/')
          const mapped = ctx.renames.get(prefix)
          if (mapped !== undefined) return [mapped, ...parts.slice(i)].join('/')
        }
        if (ctx.legacy && parts.length > 0) {
          const top = parts[0]!
          parts[0] = legacyTop(top)
          return parts.join('/')
        }
        return rel
      }
      dst.exec('BEGIN IMMEDIATE')
      try {
        const resRows = dst.prepare('SELECT id, relative, live FROM resources').all() as unknown as Row[]
        const updFull = dst.prepare('UPDATE resources SET relative=?, identity=?, version=? WHERE id=?')
        const updRel = dst.prepare('UPDATE resources SET relative=? WHERE id=?')
        for (const row of resRows) {
          if (ctx.signal.aborted) fail('迁移已取消')
          const id = String(row.id)
          const newRel = rewrite(String(row.relative))
          let identity: string | null = null
          let version: string | null = null
          if (Number(row.live) !== 0) {
            try {
              const info = await inspect(stageRoot, newRel)
              if (info) {
                identity = info.identity
                version = info.version
              }
            } catch {
              /* keep existing identity/version */
            }
          }
          if (identity !== null && version !== null) updFull.run(newRel, identity, version, id)
          else updRel.run(newRel, id)
        }
        const recRows = dst.prepare('SELECT id, relative FROM receipts').all() as unknown as Row[]
        const updRec = dst.prepare('UPDATE receipts SET relative=? WHERE id=?')
        for (const row of recRows) {
          if (ctx.signal.aborted) fail('迁移已取消')
          updRec.run(rewrite(String(row.relative)), String(row.id))
        }
        dst.exec('COMMIT')
      } catch (e) {
        dst.exec('ROLLBACK')
        throw e
      }
      const ic3 = dst.prepare('PRAGMA integrity_check').get() as unknown as Row | undefined
      if (ic3?.integrity_check !== 'ok') fail('目标数据库完整性检查失败')
    } finally {
      dst.close()
    }
    const dvAfter = src.prepare('PRAGMA data_version').get() as unknown as Row | undefined
    if (Number(dvAfter?.data_version ?? 0) !== dvBefore) fail('源数据库在迁移期间被修改')
    const after = await fs.lstat(srcDb)
    if (stableKey(after) !== before) fail('源数据库文件在迁移期间发生变化')
  } finally {
    src.close()
  }
}

async function backupName(parent: string, base: string): Promise<string> {
  for (let i = 0; i < 100000; i++) {
    const cand = join(parent, `${base}.backup-${Date.now()}-${i}`)
    try {
      await fs.lstat(cand)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return cand
    }
  }
  fail('无法生成备份目录名')
}

async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.lstat(p)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

export async function copyWorkspace(
  source: string,
  target: string,
  scope: string,
  legacy: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) fail('迁移已取消')
  const src = await realDir(source, '源目录')
  if (ownerOf(src) !== scope) fail('源目录所有者与当前账户不匹配，拒绝迁移')
  const srcDbSt = await fs.lstat(join(src, DB))
  if (srcDbSt.isSymbolicLink() || !srcDbSt.isFile()) fail('源数据库缺失或不是普通文件')
  if (srcDbSt.nlink > 1) fail('源数据库不能是硬链接文件')
  await checkSidecars(src)

  if (!isAbsolute(target)) fail('目标路径必须是绝对路径')
  const tgt = resolve(target)
  const parent = dirname(tgt)
  const parentReal = await realDir(parent, '目标父目录')
  if (parentReal !== parent) fail('目标父目录包含符号链接')
  if (isInside(src, tgt) || isInside(tgt, src)) fail('源目录与目标目录不能相同或互相嵌套')

  const state = await targetState(tgt)
  const originalTarget = state === 'absent' ? null : stableKey(await fs.lstat(tgt))
  if (state === 'blocked') fail('请选择专用空文件夹，当前目录已包含其他文件')
  if (state === 'owned' && ownerOf(tgt) !== scope) fail('目标目录属于其他账户，拒绝覆盖')

  const stage = await fs.mkdtemp(join(parent, '.best-migrate-'))
  let published = false
  try {
    const ctx: Ctx = { signal, legacy, renames: new Map(), srcStats: new Map(), dirStats: new Map() }
    await copyDir(src, stage, '', '', ctx)
    await copyDatabase(src, stage, ctx)
    await verifySource(src, '', ctx)
    if (signal.aborted) fail('迁移已取消')

    const srcGuide = join(src, GUIDE)
    const stageGuide = join(stage, GUIDE)
    const tgtGuide = join(tgt, GUIDE)
    const srcHasGuide = await fileExists(srcGuide)
    const tgtHasGuide = state !== 'absent' && (await fileExists(tgtGuide))
    if (tgtHasGuide) {
      if (srcHasGuide && (await sha256File(srcGuide, signal)) !== (await sha256File(tgtGuide, signal))) {
        const archive = join(stage, 'Archive')
        await fs.mkdir(archive, { recursive: true })
        const taken = new Set(await fs.readdir(archive))
        const name = uniqueName(taken, 'AGENTS-previous.md')
        await copyFile(srcGuide, join(archive, name), signal)
      }
      if (await fileExists(stageGuide)) await fs.rm(stageGuide, { force: true })
      await copyFile(tgtGuide, stageGuide, signal)
    } else if (!srcHasGuide && (await fileExists(stageGuide))) {
      await fs.rm(stageGuide, { force: true })
    }

    const stateNow = await targetState(tgt)
    if (stateNow !== state) fail('目标目录在迁移期间发生变化，已中止')
    let rootStat: Stat | undefined
    if (state !== 'absent') {
      rootStat = await fs.lstat(tgt)
      if (stableKey(rootStat) !== originalTarget) fail('目标目录在迁移期间发生变化，已中止')
    }
    if (signal.aborted) fail('迁移已取消')

    let backupDir: string | undefined
    if (state !== 'absent') {
      const entries = await fs.readdir(tgt)
      if (entries.length > 0) {
        backupDir = await backupName(parent, basename(tgt))
        await fs.rename(tgt, backupDir)
      } else {
        await fs.rmdir(tgt)
      }
    }
    try {
      await fs.rename(stage, tgt)
      published = true
    } catch (e) {
      if (backupDir) {
        try {
          await fs.rename(backupDir, tgt)
        } catch {
          /* best effort restore */
        }
      }
      throw e
    }
    if (rootStat) {
      const after = await fs.lstat(tgt)
      if (!after.isDirectory() || after.isSymbolicLink()) fail('发布后的目标目录状态异常')
    }
  } finally {
    if (!published) {
      try {
        await fs.rm(stage, { recursive: true, force: true })
      } catch {
        /* ignore cleanup failure */
      }
    }
  }
}
