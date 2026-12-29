import { lstat, opendir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { AgentError } from '../../errors'

const MAX_ITEMS = 8192
const MAX_MANIFESTS = 512
const MAX_DEPTH = 12

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error('已中止')
}

function fail(message: string, cause?: unknown): AgentError {
  return new AgentError(message, cause === undefined ? undefined : { cause })
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function canonical(path: string, win: boolean): string {
  return win ? path.toLowerCase() : path
}

function within(base: string, path: string, win: boolean): boolean {
  const rel = relative(canonical(base, win), canonical(path, win))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    await lstat(join(dir, '.git'))
    return true
  } catch (error) {
    if (absent(error)) return false
    throw fail('无法确认项目根目录标记', error)
  }
}

export async function projectSkillExclusions(root: string, signal: AbortSignal): Promise<string[]> {
  checkSignal(signal)
  const win = process.platform === 'win32'
  const same = (a: string, b: string) => canonical(a, win) === canonical(b, win)
  if (!root || (!win && !isAbsolute(root)) || /\p{Cc}/u.test(root))
    throw fail('项目根目录不是规范路径，无法安全扫描项目技能')
  if (root.split(/[\\/]/).some((s) => s === '.' || s === '..'))
    throw fail('项目根目录不是规范路径，无法安全扫描项目技能')
  let base: string
  try {
    base = await realpath(root)
  } catch (error) {
    throw fail('无法确认项目根目录是否为规范路径', error)
  }
  let home: string
  try {
    home = await realpath(homedir())
  } catch {
    home = homedir()
  }
  if (same(base, home)) return []
  const levels: string[] = []
  let current = base
  let inRepo = false
  while (!same(current, home) && !same(dirname(current), current)) {
    checkSignal(signal)
    levels.push(current)
    if (await hasGitMarker(current)) {
      inRepo = true
      break
    }
    current = dirname(current)
  }
  if (!inRepo) levels.splice(1)
  const found = new Set<string>()
  let items = 0
  let manifests = 0
  async function visit(skillRoot: string, dir: string, depth: number): Promise<void> {
    checkSignal(signal)
    if (depth > MAX_DEPTH) throw fail('项目技能目录层级超过允许上限', new Error(dir))
    let handle: Awaited<ReturnType<typeof opendir>>
    try {
      handle = await opendir(dir)
    } catch (error) {
      if (absent(error)) return
      throw fail('无法读取项目技能目录，请检查目录权限', error)
    }
    for await (const entry of handle) {
      checkSignal(signal)
      if (++items > MAX_ITEMS) throw fail('项目技能目录条目数超过允许上限')
      const path = join(dir, entry.name)
      if (entry.name === 'SKILL.md') {
        if (++manifests > MAX_MANIFESTS) throw fail('项目技能清单数量超过允许上限')
        if (!entry.isSymbolicLink() && !entry.isFile())
          throw fail('项目技能清单不是普通文件，无法确认是否安全', new Error(path))
        if (/\p{Cc}/u.test(path)) throw fail('项目技能路径包含非法控制字符')
        found.add(path)
        continue
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.isSymbolicLink()) {
        if (++manifests > MAX_MANIFESTS) throw fail('项目技能清单数量超过允许上限')
        if (/\p{Cc}/u.test(path)) throw fail('项目技能路径包含非法控制字符')
        found.add(join(path, 'SKILL.md'))
        continue
      }
      let resolved: string
      try {
        resolved = await realpath(path)
      } catch (error) {
        if (!absent(error)) throw fail('无法验证项目技能目录指向的位置', error)
        continue
      }
      if (!same(resolved, path) || !within(skillRoot, path, win)) {
        throw fail('项目技能目录指向项目外部或非常规位置，已拒绝扫描', new Error(path))
      }
      const stat = await lstat(path).catch((error) => {
        throw fail('无法确认项目技能目录类型', error)
      })
      if (!stat.isDirectory()) throw fail('项目技能目录不是普通目录，已拒绝扫描', new Error(path))
      await visit(skillRoot, path, depth + 1)
    }
  }
  for (const level of levels) {
    checkSignal(signal)
    for (const rel of ['.agents/skills', '.codex/skills']) {
      checkSignal(signal)
      const skillRoot = join(level, rel)
      let resolved: string
      try {
        resolved = await realpath(skillRoot)
      } catch (error) {
        if (absent(error)) continue
        throw fail('无法验证项目技能目录是否为规范目录', error)
      }
      if (!same(resolved, skillRoot) || !within(level, skillRoot, win))
        throw fail('项目技能目录不是规范目录，已拒绝扫描', new Error(skillRoot))
      const stat = await lstat(skillRoot).catch((error) => {
        throw fail('无法确认项目技能目录类型', error)
      })
      if (!stat.isDirectory()) throw fail('项目技能目录不是普通目录，已拒绝扫描', new Error(skillRoot))
      await visit(skillRoot, skillRoot, 0)
    }
  }
  return [...found].sort()
}
