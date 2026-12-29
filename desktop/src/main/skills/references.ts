import { type BigIntStats, constants } from 'node:fs'
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { isPackageText, looksSensitive } from '@best/contracts'
import { AgentError } from '../agent/errors'

// 有限深度遍历参考 Orca MIT src/main/skills/discovery/skill-root-file-walk.ts（desktop/third-party/orca-LICENSE.txt）；
// 路径/身份/权限校验遵循 Best 本机技能 reader.ts 的安全逻辑。
const UNAVAILABLE = '参考文档不可用，请刷新技能'
const MAX_DEPTH = 2,
  MAX_ENTRIES = 512,
  MAX_LIST = 32,
  MAX_PATH = 240,
  MAX_BYTES = 24576
const SEGMENT = /^[\p{Script=Han}A-Za-z0-9._-]+(?: [\p{Script=Han}A-Za-z0-9._-]+)*$/u
const SECRET =
  /(?:^|[._ -])(?:credentials?|secrets?|passwords?|passwd|tokens?|private[-_ ]?key|api[-_ ]?key|id_rsa|id_ed25519|env|npmrc)(?:$|[._ -])/i
const API_KEY =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*\S{8,})/i
const DEVICE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i

function validSegment(segment: string): boolean {
  if (
    segment === '' ||
    segment.startsWith('.') ||
    segment.endsWith('.') ||
    segment === '..' ||
    /[\\%:]/.test(segment)
  )
    return false
  if (DEVICE.test(segment)) return false
  if (SECRET.test(segment)) return false
  return SEGMENT.test(segment)
}

// Only POSIX paths strictly under references/, at most two nested directories.
function validRelative(path: string): string[] | undefined {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH || /[\\%:]/.test(path)) return
  const segments = path.split('/')
  if (segments[0] !== 'references' || segments.length < 2 || segments.length > MAX_DEPTH + 2) return
  if (!segments.every(validSegment)) return
  const last = segments[segments.length - 1]
  if (!(last.endsWith('.md') || last.endsWith('.txt'))) return
  return segments
}

function trusted(info: BigIntStats): boolean {
  return (
    (typeof process.geteuid !== 'function' || info.uid === 0n || info.uid === BigInt(process.geteuid())) &&
    (info.mode & 0o022n) === 0n
  )
}

function fileSafe(info: BigIntStats): boolean {
  return (
    trusted(info) && info.isFile() && info.nlink === 1n && info.size > 0n && info.size <= BigInt(MAX_BYTES)
  )
}

function same(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs
  )
}

async function checkDir(dir: string): Promise<BigIntStats> {
  const info = await lstat(dir, { bigint: true })
  if (!trusted(info) || !info.isDirectory() || (await realpath(dir)) !== dir) throw new Error(UNAVAILABLE)
  return info
}

export async function listSkillReferences(directory: string, stamps?: Map<string, BigIntStats>): Promise<string[]> {
  const found: string[] = []
  const sync = (): void => {
    if (!stamps) return
    const keep = new Set(found)
    for (const key of [...stamps.keys()]) if (!keep.has(key)) stamps.delete(key)
  }
  let scanned = 0
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    let info: BigIntStats
    try {
      info = await checkDir(dir)
    } catch {
      return
    }
    const start = found.length
    let ok = true
    try {
      for await (const entry of await opendir(dir, { bufferSize: 32 })) {
        if (scanned >= MAX_ENTRIES || found.length >= MAX_LIST) break
        scanned += 1
        const name = entry.name
        const rel = `${prefix}/${name}`
        if (rel.length > MAX_PATH || !validSegment(name)) continue
        const full = join(dir, name)
        try {
          const info = await lstat(full, { bigint: true })
          if (trusted(info) && info.isDirectory() && depth < MAX_DEPTH) {
            await walk(full, rel, depth + 1)
            continue
          }
          if (!fileSafe(info)) continue
          if (
            (name.endsWith('.md') || name.endsWith('.txt')) &&
            (await realpath(full)) === full &&
            found.length < MAX_LIST
          ) {
            sync()
            found.push(rel)
            stamps?.set(rel, info)
          }
        } catch {
          continue
        }
      }
    } catch {
      ok = false
    }
    if (!ok) {
      found.length = start
      sync()
      return
    }
    try {
      if (!same(await checkDir(dir), info)) {
        found.length = start
        sync()
      }
    } catch {
      found.length = start
      sync()
    }
  }
  try {
    await checkDir(directory)
    await walk(join(directory, 'references'), 'references', 0)
  } catch {
    return []
  }
  return found.sort()
}

export async function readSkillReference(
  directory: string,
  path: string,
  expected?: BigIntStats,
): Promise<string> {
  const rel = validRelative(path)
  if (rel === undefined) throw new AgentError(UNAVAILABLE)
  let fd: FileHandle | undefined
  try {
    const dirs: { dir: string; info: BigIntStats }[] = []
    let current = directory
    dirs.push({ dir: current, info: await checkDir(current) })
    for (const segment of rel.slice(0, -1)) {
      current = join(current, segment)
      dirs.push({ dir: current, info: await checkDir(current) })
    }
    const file = join(current, rel[rel.length - 1])
    const before = await lstat(file, { bigint: true })
    if (expected && !same(expected, before)) throw new AgentError(UNAVAILABLE)
    if (!fileSafe(before) || (await realpath(file)) !== file) throw new AgentError(UNAVAILABLE)
    const flags =
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (process.platform === 'darwin' ? 0x20000000 /* O_NOFOLLOW_ANY */ : constants.O_NOFOLLOW)
    fd = await open(file, flags)
    const mid = await fd.stat({ bigint: true })
    if (
      !fileSafe(mid) ||
      !same(mid, before) ||
      !same(before, await lstat(file, { bigint: true })) ||
      (await realpath(file)) !== file
    )
      throw new AgentError(UNAVAILABLE)
    const size = Number(mid.size)
    const buffer = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead }: { bytesRead: number } = await fd.read(buffer, offset, buffer.length - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== size) throw new AgentError(UNAVAILABLE)
    const after = await fd.stat({ bigint: true })
    if (
      !fileSafe(after) ||
      !same(after, mid) ||
      !same(await lstat(file, { bigint: true }), mid) ||
      (await realpath(file)) !== file
    )
      throw new AgentError(UNAVAILABLE)
    for (const { dir, info } of dirs) {
      if (!same(await checkDir(dir), info)) throw new AgentError(UNAVAILABLE)
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))
    if (text.trim() === '' || !isPackageText(text) || looksSensitive(text) || API_KEY.test(text))
      throw new AgentError(UNAVAILABLE)
    return text
  } catch {
    throw new AgentError(UNAVAILABLE)
  } finally {
    if (fd !== undefined) await fd.close().catch(() => undefined)
  }
}
