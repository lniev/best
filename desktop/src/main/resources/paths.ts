import fs from 'node:fs'
import path from 'node:path'

export const FOLDERS = [
  'Inbox',
  'Documents',
  'Notes',
  'Artifacts',
  'Automations',
  'Sites',
  'Assets',
  'Assets/Images',
  'Archive',
] as const
export const LEGACY: Readonly<Record<string, string>> = {
  收件箱: 'Inbox',
  我的笔记: 'Notes',
  对话产物: 'Artifacts',
  日常任务: 'Automations',
}

const SCOPE_RE = /^[0-9a-f]{64}$/
const OWNER_MAX = 256
const CHOICE_MAX = 8 * 1024
const INDEX_FILE = '.best/index.sqlite'

const GUIDE = `# AIWorkspace

本目录是当前 AI 工作区，请按以下约定整理文件。

- \`Inbox\` 用于存放新导入的原始文件。
- \`Documents\` 用于存放报告与文档。
- \`Notes\` 用于存放笔记与摘要。
- \`Artifacts\` 用于存放对话产出结果。
- \`Automations/<task>/<YYYY-MM>/<date>-topic.md\` 用于存放自动化任务结果。
- \`Sites\` 用于存放站点文件。
- \`Assets/Images\` 用于存放图片素材。
- \`Archive\` 用于存放归档内容。
- \`.best/\` 保留给 Everon 管理的索引，请勿手动改动。

外部项目文件只按路径引用，不要复制或改动。
不要覆盖已有文件，除非用户明确要求。
`

function assertScope(scope: string): void {
  if (!SCOPE_RE.test(scope)) throw new Error('无效的账户标识')
}

function realDir(p: string): string | undefined {
  try {
    const st = fs.statSync(p)
    if (!st.isDirectory()) return undefined
    return fs.realpathSync(p)
  } catch {
    return undefined
  }
}

function isRegularFile(p: string): boolean {
  try {
    const st = fs.lstatSync(p)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function readSmallNoLink(p: string, max: number): string | undefined {
  let fd: number | undefined
  try {
    const st = fs.lstatSync(p)
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('标记文件无效')
    if (st.size > max) throw new Error('标记文件过大')
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const buf = Buffer.alloc(max + 1)
    let total = 0
    for (;;) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null)
      if (n <= 0) break
      total += n
      if (total > max) throw new Error('标记文件过大')
    }
    return buf.subarray(0, total).toString('utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return undefined
    throw e
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function readOwner(root: string): string | undefined {
  const real = realDir(root)
  if (!real) return undefined
  const best = path.join(real, '.best')
  let st: fs.Stats
  try {
    st = fs.lstatSync(best)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('工作区标记损坏')
  const raw = readSmallNoLink(path.join(best, 'owner'), OWNER_MAX)
  if (raw === undefined) return undefined
  const owner = raw.trim()
  if (!owner || owner.length > OWNER_MAX || /[\r\n\0]/.test(owner)) throw new Error('工作区标记损坏')
  return owner
}

export function ownerOf(root: string): string | undefined {
  return readOwner(root)
}

export function ensureGuide(root: string): void {
  const real = realDir(root)
  if (!real) throw new Error('工作区目录不存在')
  const guide = path.join(real, 'AGENTS.md')
  try {
    const st = fs.lstatSync(guide)
    if (st.isSymbolicLink() || !st.isFile()) throw new Error('AGENTS.md 无效')
    return
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  try {
    fs.writeFileSync(guide, GUIDE, { encoding: 'utf8', flag: 'wx', mode: 0o644, flush: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
}

function suffix(scope: string): string {
  return scope.slice(0, 16)
}

export function defaultRoot(documents: string, scope: string): string {
  assertScope(scope)
  const docs = realDir(documents)
  if (!docs) throw new Error('文档目录不可用')
  const base = path.join(docs, 'AIWorkspace')
  let owner: string | undefined
  try {
    owner = readOwner(base)
  } catch {
    throw new Error('工作区标记损坏')
  }
  if (owner === undefined || owner === scope) return base
  return path.join(docs, 'AIWorkspace-' + suffix(scope))
}

export function oldRoot(documents: string, scope: string): string | undefined {
  assertScope(scope)
  const docs = realDir(documents)
  if (!docs) return undefined
  const candidates = [path.join(docs, 'Best'), path.join(docs, 'Best-' + suffix(scope))]
  for (const c of candidates) {
    const real = realDir(c)
    if (!real || real !== c) continue
    let owner: string | undefined
    try {
      owner = readOwner(real)
    } catch {
      continue
    }
    if (owner !== scope) continue
    if (!isRegularFile(path.join(real, INDEX_FILE))) continue
    return real
  }
  return undefined
}

function choicePath(profile: string, scope: string): string {
  return path.join(profile, 'resource-root-' + scope + '.json')
}

export function loadChoice(profile: string, scope: string): string | undefined {
  assertScope(scope)
  const file = choicePath(profile, scope)
  let raw: string | undefined
  try {
    raw = readSmallNoLink(file, CHOICE_MAX)
  } catch {
    throw new Error('已保存的工作区位置损坏')
  }
  if (raw === undefined) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('已保存的工作区位置损坏')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error('已保存的工作区位置损坏')
  const rec = parsed as Record<string, unknown>
  if (rec.scope !== scope || typeof rec.root !== 'string' || !path.isAbsolute(rec.root)) {
    throw new Error('已保存的工作区位置损坏')
  }
  const abs = path.resolve(rec.root)
  const real = realDir(abs)
  if (!real || real !== abs) throw new Error('已保存的工作区位置不可用，请检查磁盘或重新选择')
  let owner: string | undefined
  try {
    owner = readOwner(real)
  } catch {
    throw new Error('已保存的工作区标记损坏')
  }
  if (owner !== scope) throw new Error('已保存的工作区属于其他账户')
  if (!isRegularFile(path.join(real, INDEX_FILE))) throw new Error('已保存的工作区缺少数据库')
  return real
}

export function saveChoice(profile: string, scope: string, root: string): void {
  assertScope(scope)
  if (!path.isAbsolute(root)) throw new Error('工作区路径无效')
  const file = choicePath(profile, scope)
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, '.resource-root-' + scope + '.' + process.pid + '.' + Date.now() + '.tmp')
  const data = JSON.stringify({ scope, root })
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true })
    fs.renameSync(tmp, file)
  } catch (e) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw e
  }
}
