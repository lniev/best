import { constants, lstat, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'

export type SkillRoot = { path: string; label: string }

const MAX = 1024 * 1024
const MAX_PLUGINS = 64
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
type Obj = Record<string, unknown>
const obj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v)

const abs = (v: unknown): string | null => {
  if (typeof v !== 'string' || !v.startsWith('/') || /[\p{Cc}\\]/u.test(v)) return null
  const s = v.length > 1 && v.endsWith('/') ? v.slice(0, -1) : v
  const p = path.posix.normalize(s)
  return p === s && p !== '/' ? p : null
}

async function dir(p: string): Promise<string | undefined> {
  if (abs(p) === null) return undefined
  try {
    const s = await lstat(p)
    return s.isDirectory() && (await realpath(p)) === p ? p : undefined
  } catch {
    return undefined
  }
}

async function readBounded(file: string, parent: string): Promise<string | null> {
  if (!(await dir(parent)) || path.posix.dirname(file) !== parent) return null
  let h: FileHandle | undefined
  try {
    const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW
    h = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | noFollow)
    const f = await h.stat()
    if (
      !f.isFile() ||
      f.uid !== process.getuid?.() ||
      f.nlink !== 1 ||
      (f.mode & 0o022) !== 0 ||
      f.size > MAX
    )
      return null
    const b = Buffer.allocUnsafe(MAX + 1)
    let n = 0
    while (n <= MAX) {
      const r = await h.read(b, n, MAX + 1 - n, n)
      if (r.bytesRead === 0) break
      n += r.bytesRead
    }
    if (n > MAX) return null
    const s = await h.stat()
    if (s.ino !== f.ino || s.dev !== f.dev || s.size !== n || s.mtimeMs !== f.mtimeMs) return null
    return new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, n))
  } catch {
    return null
  } finally {
    await h?.close().catch(() => {})
  }
}

function jsonc(text: string): unknown {
  const errors: ParseError[] = []
  const v: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length ? null : v
}

function parseKey(k: string): { name: string; market: string } | undefined {
  const parts = k.split('@')
  if (parts.length !== 2) return undefined
  const [name, market] = parts
  return name !== undefined && market !== undefined && isId(name) && isId(market)
    ? { name, market }
    : undefined
}

async function codexVersion(base: string): Promise<string | undefined> {
  if (!(await dir(base))) return undefined
  try {
    const d = await opendir(base)
    const vs: string[] = []
    let seen = 0
    for await (const entry of d) {
      if (++seen > MAX_PLUGINS) return undefined
      if (entry.isDirectory() && isId(entry.name)) vs.push(entry.name)
    }
    if (vs.length === 0) return undefined
    const latest = vs.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0]!
    return await dir(path.join(base, latest, 'skills'))
  } catch {}
  return undefined
}

export async function skillRoots(home: string, env: NodeJS.ProcessEnv): Promise<SkillRoot[]> {
  const h = abs(home)
  if (!h || !(await dir(h))) return []
  const codex = abs(env.CODEX_HOME) ?? path.join(h, '.codex')
  const claude = abs(env.CLAUDE_CONFIG_DIR) ?? path.join(h, '.claude')
  const xdg = abs(env.XDG_CONFIG_HOME) ?? path.join(h, '.config')
  const dsh = abs(env.DSH_HOME) ?? path.join(h, '.dsh')
  const copilot = abs(env.COPILOT_HOME) ?? path.join(h, '.copilot')
  const pi = abs(env.PI_CODING_AGENT_DIR) ?? path.join(h, '.pi', 'agent')
  const table: [string, string][] = [
    [path.join(codex, 'skills'), 'Codex 技能'],
    [path.join(codex, 'skills', '.system'), 'Codex 系统技能'],
    [path.join(claude, 'skills'), 'Claude Code 技能'],
    [path.join(dsh, 'skills'), 'DeepSeek Harness 技能'],
    [path.join(copilot, 'skills'), 'GitHub Copilot 技能'],
    [path.join(pi, 'skills'), 'Pi 技能'],
    [path.join(h, '.agents', 'skills'), 'Agents 技能'],
    [path.join(h, '.cursor', 'skills'), 'Cursor 技能'],
    [path.join(h, '.cursor', 'skills-cursor'), 'Cursor 内置技能'],
    [path.join(h, '.gemini', 'skills'), 'Gemini 技能'],
    [path.join(h, '.kiro', 'skills'), 'Kiro 技能'],
    [path.join(h, '.qwen', 'skills'), 'Qwen 技能'],
    [path.join(h, '.kimi', 'skills'), 'Kimi 技能'],
    [path.join(h, '.kimi-code', 'skills'), 'Kimi Code 技能'],
    [path.join(h, '.factory', 'skills'), 'Factory 技能'],
    [path.join(xdg, 'agents', 'skills'), 'Agents 配置技能'],
    [path.join(xdg, 'opencode', 'skills'), 'OpenCode 技能'],
  ]
  const found = new Map<string, string>()
  for (const [p, label] of table) {
    const d = await dir(p)
    if (d && !found.has(d)) found.set(d, label)
  }
  const add = (p: string, label: string) => {
    if (!found.has(p)) found.set(p, label)
  }
  if (await dir(codex)) {
    try {
      const text = await readBounded(path.join(codex, 'config.toml'), codex)
      const t = text === null ? null : parseToml(text)
      const plugins = obj(t) && obj(t.plugins) ? t.plugins : {}
      let count = 0
      for (const [k, v] of Object.entries(plugins)) {
        if (count >= MAX_PLUGINS) break
        const p = parseKey(k)
        if (!p || !obj(v) || v.enabled !== true) continue
        count++
        const s = await codexVersion(path.join(codex, 'plugins', 'cache', p.market, p.name))
        if (s) add(s, 'Codex 插件 · ' + p.name)
      }
    } catch {}
  }
  if (await dir(claude)) {
    try {
      const st = jsonc((await readBounded(path.join(claude, 'settings.json'), claude)) ?? '')
      const en = obj(st) && obj(st.enabledPlugins) ? st.enabledPlugins : {}
      if (!Object.values(en).some((v) => v === true)) return sorted(found)
      const inst = jsonc(
        (await readBounded(
          path.join(claude, 'plugins', 'installed_plugins.json'),
          path.join(claude, 'plugins'),
        )) ?? '',
      )
      if (!obj(inst) || (inst.version !== undefined && inst.version !== 2)) return sorted(found)
      const plugins = obj(inst.plugins) ? inst.plugins : {}
      let count = 0
      for (const [k, entries] of Object.entries(plugins)) {
        if (count >= MAX_PLUGINS) break
        const p = parseKey(k)
        if (!p || en[k] !== true || !Array.isArray(entries)) continue
        count++
        const bd = path.join(claude, 'plugins', 'cache', p.market, p.name)
        let n = 0
        for (const e of entries) {
          if (++n > MAX_PLUGINS) break
          if (!obj(e) || e.scope !== 'user') continue
          const ip = abs(e.installPath)
          if (ip === null || path.posix.dirname(ip) !== bd || !isId(path.posix.basename(ip))) continue
          if (!(await dir(ip))) continue
          const s = await dir(path.join(ip, 'skills'))
          if (s) add(s, 'Claude Code 插件 · ' + p.name)
          break
        }
      }
    } catch {}
  }
  return sorted(found)
}

function sorted(found: Map<string, string>): SkillRoot[] {
  return [...found]
    .map(([p, label]) => ({ path: p, label }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
