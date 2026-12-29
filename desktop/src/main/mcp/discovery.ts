import { createHmac } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { parse as parseToml } from 'smol-toml'

// 配置位置与只读解析思路参照 Orca（MIT）：
// src/main/mcp-servers/agent-configs/agent-mcp-config-locations.ts
// src/main/mcp-servers/agent-configs/agent-mcp-config-read.ts
// 许可文件：desktop/third-party/orca-LICENSE.txt

export type McpLaunch =
  | { type: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { type: 'http' | 'sse'; url: string; headers: Record<string, string> }

export type DiscoveredEntry = {
  id: string
  name: string
  sources: string[]
  transport: 'stdio' | 'http' | 'sse' | 'unknown'
  launch?: McpLaunch
  reason?: string
  only?: string[]
  excluded?: string[]
}

type Obj = Record<string, unknown>
type Kind = 'json' | 'jsonc' | 'toml'
type Format = 'codex' | 'opencode' | 'standard' | 'kimi'
type Source = { client: string; label: string; file: string; kind: Kind; serversKey: string; format: Format }

const MAX_BYTES = 4 * 1024 * 1024
const MAX_ENTRIES = 256
const MAX_NAME = 160
const utf8 = new TextDecoder('utf-8', { fatal: true })
const UNSAFE_NAME = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u

const own = (o: Obj, k: string): unknown =>
  Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const validName = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_NAME && !UNSAFE_NAME.test(v)
const isTrue = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'yes' || v === 'true'
const isFalse = (v: unknown): boolean => v === false || v === 0 || v === '0' || v === 'no' || v === 'false'
const hasVars = (s: string): boolean => /\$\{[^}]*\}|\$\w+|\$\(/.test(s)
const sortRec = (r: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))

const listKeys = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null
  const out: string[] = []
  for (const x of v) {
    if (!validName(x)) return null
    if (!out.includes(x)) out.push(x)
  }
  return out
}

const record = (v: unknown, isEnv: boolean): Record<string, string> | null => {
  if (!isObj(v)) return null
  const out: Record<string, string> = {}
  for (const k of Object.keys(v)) {
    const x = own(v, k)
    if (!validName(k) || !isStr(x)) return null
    if (isEnv) {
      if (x.includes('\u0000') || hasVars(x)) return null
    } else if (/\p{Cc}/u.test(x) || hasVars(x)) {
      return null
    }
    out[k] = x
  }
  return sortRec(out)
}

const envVal = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined

const canonical = (v: unknown): string => {
  if (v === undefined) return 'null'
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  const o = v as Obj
  return '{' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + canonical(own(o, k))).join(',') + '}'
}

const entryId = (secret: string, e: DiscoveredEntry): string => {
  const payload = canonical({
    name: e.name,
    transport: e.transport,
    launch: e.launch ?? null,
    reason: e.reason ?? null,
    only: e.only ?? null,
    excluded: e.excluded ?? null
  })
  return createHmac('sha256', secret).update(payload).digest('hex')
}

const readPrivate = async (file: string): Promise<string | null> => {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
  let fh: FileHandle
  try {
    fh = await open(file, flags)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw new Error('unreadable')
  }
  try {
    const st: Stats = await fh.stat()
    if (!st.isFile()) throw new Error('unsafe')
    const uid = typeof process.getuid === 'function' ? process.getuid() : st.uid
    if (st.uid !== uid || (st.mode & 0o022) !== 0) throw new Error('unsafe')
    if (!Number.isSafeInteger(st.size) || st.size < 0 || st.size > MAX_BYTES) throw new Error('large')
    const cap = st.size + 1
    const buf = Buffer.allocUnsafe(cap)
    let len = 0
    for (;;) {
      if (len >= cap) throw new Error('changed')
      const { bytesRead }: { bytesRead: number } = await fh.read(buf, len, cap - len, len)
      if (bytesRead <= 0) break
      len += bytesRead
    }
    const after: Stats = await fh.stat()
    if (len !== st.size || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ino !== st.ino) {
      throw new Error('changed')
    }
    return utf8.decode(buf.subarray(0, len)).replace(/^\uFEFF/, '')
  } finally {
    await fh.close().catch(() => undefined)
  }
}

const failReason = (err: unknown): string => {
  const m = err instanceof Error ? err.message : ''
  if (m === 'unreadable') return '无法读取'
  if (m === 'unsafe') return '文件不安全（需为当前用户的普通文件且不可被他人写入）'
  if (m === 'large') return '文件过大'
  if (m === 'changed') return '文件在读取期间发生变化'
  return '解析失败'
}

const normUrl = (raw: string): string | null => {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (u.username || u.password) return null
    return u.href
  } catch {
    return null
  }
}

const toolDenied = (v: unknown): boolean | null => {
  if (!isObj(v)) return null
  const en = own(v, 'enabled')
  if (en !== undefined && typeof en !== 'boolean') return null
  const dis = own(v, 'disabled')
  if (dis !== undefined && typeof dis !== 'boolean') return null
  const mode = own(v, 'approval_mode')
  if (mode !== undefined && !isStr(mode)) return null
  return en === false || dis === true || mode === 'deny'
}

const collectTools = (o: Obj): { only?: string[]; excluded?: string[] } | null => {
  const allow = new Set<string>()
  const deny = new Set<string>()
  let hasOnly = false
  for (const key of ['enabled_tools', 'enabledTools', 'includeTools']) {
    const v = own(o, key)
    if (v === undefined) continue
    const list = listKeys(v)
    if (!list) return null
    hasOnly = true
    for (const n of list) allow.add(n)
  }
  for (const key of ['disabled_tools', 'disabledTools', 'excludeTools']) {
    const v = own(o, key)
    if (v === undefined) continue
    const list = listKeys(v)
    if (!list) return null
    for (const n of list) deny.add(n)
  }
  const tools = own(o, 'tools')
  if (tools !== undefined) {
    if (!isObj(tools)) return null
    for (const k of Object.keys(tools)) {
      if (!validName(k)) return null
      const m = toolDenied(own(tools, k))
      if (m === null) return null
      if (m === true) deny.add(k)
    }
  }
  if (deny.has('*')) return { only: [] }
  return {
    ...(hasOnly ? { only: [...allow].filter(name => !deny.has(name)).sort() } : {}),
    ...(deny.size ? { excluded: [...deny].sort() } : {})
  }
}

const envRef = (v: unknown): string | null | undefined => {
  if (v === undefined) return undefined
  if (!validName(v)) return null
  return v
}

const applyHttpEnv = (
  o: Obj,
  headers: Record<string, string>,
  env: NodeJS.ProcessEnv
): Record<string, string> | null => {
  const out = { ...headers }
  const bearer = envRef(own(o, 'bearer_token_env_var'))
  if (bearer === null) return null
  if (bearer !== undefined) {
    const val = envVal(env, bearer)
    if (val === undefined || !val || UNSAFE_NAME.test(val)) return null
    out.Authorization = `Bearer ${val}`
  }
  for (const k of ['env_http_headers', 'envHttpHeaders']) {
    const raw = own(o, k)
    if (raw === undefined) continue
    if (!isObj(raw)) return null
    for (const [name, ref] of Object.entries(raw)) {
      if (!validName(name) || !validName(ref)) return null
      const val = envVal(env, ref)
      if (val === undefined) return null
      if (UNSAFE_NAME.test(val)) return null
      out[name] = val
    }
  }
  return sortRec(out)
}

const serverSwitches = (o: Obj): boolean | null => {
  for (const k of ['disabled', 'isDisabled', 'is_disabled']) {
    const v = own(o, k)
    if (v === undefined) continue
    if (isTrue(v)) return true
    if (isFalse(v)) return false
    return null
  }
  return false
}

const authExtra = (o: Obj): boolean => {
  for (const k of [
    'api_key',
    'apiKey',
    'auth',
    'authorization',
    'api_key_env',
    'apiKeyEnv',
    'oauth',
    'oauth2'
  ]) {
    const v = own(o, k)
    if (v === undefined) continue
    if (isStr(v) ? v.length > 0 : v !== false && v !== null) return true
  }
  return false
}

const blockedEntry = (
  name: string,
  sources: string[],
  reason: string,
  transport: DiscoveredEntry['transport'] = 'unknown'
): DiscoveredEntry => ({ id: '', name, sources, transport, reason })

const standardParse = (
  name: string,
  o: Obj,
  sources: string[],
  env: NodeJS.ProcessEnv,
  options: { kvEnv: boolean; remoteOnly?: boolean }
): DiscoveredEntry => {
  const declaredRaw = own(o, 'type')
  let declared: 'stdio' | 'http' | 'sse' | undefined
  if (declaredRaw !== undefined) {
    if (!isStr(declaredRaw)) return blockedEntry(name, sources, '传输类型不受支持')
    const t = declaredRaw.trim().toLowerCase()
    if (t === 'stdio') declared = 'stdio'
    else if (t === 'http' || t === 'streamable-http' || t === 'streamablehttp') declared = 'http'
    else if (t === 'sse') declared = 'sse'
    else if (t === 'local') declared = 'stdio'
    else return blockedEntry(name, sources, '传输类型不受支持')
  }
  let urlRaw: unknown
  for (const k of ['url', 'httpUrl', 'serverUrl']) {
    if (own(o, k) !== undefined) {
      urlRaw = own(o, k)
      break
    }
  }
  const cmdRaw = own(o, 'command')
  if (urlRaw !== undefined && cmdRaw !== undefined) return blockedEntry(name, sources, '配置格式未知')
  if (options.remoteOnly && cmdRaw !== undefined) return blockedEntry(name, sources, '配置格式未知', 'http')
  let envOut: Record<string, string> = {}
  const envRaw = own(o, 'env')
  const envForStdio = envRaw !== undefined && cmdRaw !== undefined && urlRaw === undefined
  if (envRaw !== undefined) {
    const r = record(envRaw, envForStdio)
    if (!r) return blockedEntry(name, sources, '环境变量含动态变量或无效', declared ?? 'unknown')
    envOut = r
  }
  if (options.kvEnv && (own(o, 'envVars') !== undefined || own(o, 'env_vars') !== undefined)) {
    return blockedEntry(name, sources, '配置格式未知', declared ?? 'unknown')
  }

  const sw = serverSwitches(o)
  if (sw === null) return blockedEntry(name, sources, '状态无法识别', declared ?? 'unknown')
  let transport: 'stdio' | 'http' | 'sse'
  let launch: McpLaunch
  if (urlRaw !== undefined) {
    if (declared === 'stdio') return blockedEntry(name, sources, '传输类型与地址冲突', 'stdio')
    transport = declared ?? (own(o, 'httpUrl') !== undefined ? 'http' : 'sse')
    if (!isStr(urlRaw) || !urlRaw || hasVars(urlRaw)) return blockedEntry(name, sources, '地址含动态变量或无效', transport)
    const u = normUrl(urlRaw)
    if (!u) return blockedEntry(name, sources, '仅支持不含账号密码的 http(s) 地址', transport)
    let headers: Record<string, string> = {}
    for (const k of ['headers', 'http_headers', 'httpHeaders']) {
      const v = own(o, k)
      if (v === undefined) continue
      const r = record(v, false)
      if (!r) return blockedEntry(name, sources, '请求头含动态变量或无效', transport)
      headers = sortRec({ ...headers, ...r })
    }
    const merged = applyHttpEnv(o, headers, env)
    if (!merged) return blockedEntry(name, sources, '鉴权环境变量缺失或无效', transport)
    headers = merged
    launch = { type: transport, url: u, headers }
  } else if (cmdRaw !== undefined) {
    if (declared && declared !== 'stdio') return blockedEntry(name, sources, '传输类型与命令冲突', declared)
    transport = 'stdio'
    if (!isStr(cmdRaw) || !cmdRaw.trim() || hasVars(cmdRaw) || UNSAFE_NAME.test(cmdRaw)) {
      return blockedEntry(name, sources, '命令含动态变量或无效', 'stdio')
    }
    const argsRaw = own(o, 'args') ?? own(o, 'arguments')
    let args: string[] = []
    if (argsRaw !== undefined) {
      if (!Array.isArray(argsRaw) || argsRaw.some(x => !isStr(x) || hasVars(x) || UNSAFE_NAME.test(x))) {
        return blockedEntry(name, sources, '参数含动态变量或无效', 'stdio')
      }
      args = argsRaw as string[]
    }
    const cwdBlocked = own(o, 'cwd') !== undefined
    if (cwdBlocked) return blockedEntry(name, sources, '工作目录无法复现', 'stdio')
    launch = { type: 'stdio', command: cmdRaw.trim(), args, env: envOut }
  } else {
    return blockedEntry(name, sources, declared ? '缺少启动配置' : '配置格式未知', declared ?? 'unknown')
  }

  const policy = collectTools(o)
  if (!policy) return blockedEntry(name, sources, '工具筛选无法识别', transport)

  let disabled = sw
  if (authExtra(o)) return blockedEntry(name, sources, '需要额外鉴权', transport)
  if (disabled) return blockedEntry(name, sources, '已禁用', transport)
  return { id: '', name, sources, transport, launch, ...policy }
}

const parseCodex = (name: string, o: Obj, sources: string[], env: NodeJS.ProcessEnv): DiscoveredEntry => {
  if (own(o, 'enabled') !== undefined) {
    const v = own(o, 'enabled')
    if (isFalse(v)) return blockedEntry(name, sources, '已禁用')
    if (!isTrue(v)) return blockedEntry(name, sources, '状态无法识别')
  }
  const cmdRaw = own(o, 'command')
  if (cmdRaw === undefined) {
    if (own(o, 'url') !== undefined || own(o, 'httpUrl') !== undefined) {
      return standardParse(name, o, sources, env, { kvEnv: false })
    }
    return blockedEntry(name, sources, '配置格式未知')
  }
  if (!isStr(cmdRaw) || !cmdRaw.trim() || hasVars(cmdRaw) || UNSAFE_NAME.test(cmdRaw)) {
    return blockedEntry(name, sources, '命令含动态变量或无效', 'stdio')
  }
  const argsRaw = own(o, 'args')
  let args: string[] = []
  if (argsRaw !== undefined) {
    if (!Array.isArray(argsRaw) || argsRaw.some(x => !isStr(x) || hasVars(x) || UNSAFE_NAME.test(x))) {
      return blockedEntry(name, sources, '参数含动态变量或无效', 'stdio')
    }
    args = argsRaw as string[]
  }
  const cwd = own(o, 'cwd')
  if (cwd !== undefined && typeof cwd !== 'string') return blockedEntry(name, sources, '配置格式未知', 'stdio')
  if (cwd !== undefined) return blockedEntry(name, sources, '工作目录无法复现', 'stdio')
  const envR = record(own(o, 'env') ?? {}, true)
  if (!envR) return blockedEntry(name, sources, '环境变量格式无法识别', 'stdio')
  const outEnv: Record<string, string> = { ...envR }
  const envVars = own(o, 'env_vars')
  if (envVars !== undefined) {
    if (!Array.isArray(envVars)) return blockedEntry(name, sources, '环境变量引用无效', 'stdio')
    for (const n of envVars) {
      if (!validName(n)) return blockedEntry(name, sources, '环境变量引用无效', 'stdio')
      const val = envVal(env, n)
      if (val === undefined) continue
      if (val.includes('\u0000')) return blockedEntry(name, sources, '环境变量引用无效', 'stdio')
      outEnv[n] = val
    }
  }
  const hh = own(o, 'http_headers')
  if (hh !== undefined && (isObj(hh) ? Object.keys(hh).length > 0 : true)) {
    return blockedEntry(name, sources, '需要额外鉴权', 'stdio')
  }
  if (own(o, 'bearer_token_env_var') !== undefined || own(o, 'env_http_headers') !== undefined || own(o, 'envHttpHeaders') !== undefined) {
    return blockedEntry(name, sources, '远程鉴权不适用于本地命令', 'stdio')
  }
  const policy = collectTools(o)
  if (!policy) return blockedEntry(name, sources, '工具筛选无法识别', 'stdio')
  const launch: McpLaunch = { type: 'stdio', command: cmdRaw.trim(), args, env: sortRec(outEnv) }
  return { id: '', name, sources, transport: 'stdio', launch, ...policy }
}

const parseOpencode = (name: string, o: Obj, sources: string[]): DiscoveredEntry => {
  if (own(o, 'enabled') === false) return blockedEntry(name, sources, '已禁用')
  if (own(o, 'enabled') !== undefined && !isTrue(own(o, 'enabled'))) {
    return blockedEntry(name, sources, '状态无法识别')
  }
  const type = own(o, 'type')
  const cmd = own(o, 'command')
  const url = own(o, 'url')
  if (type === undefined) {
    if (url === undefined) return blockedEntry(name, sources, '配置格式未知')
    if (!isStr(url) || hasVars(url)) return blockedEntry(name, sources, '地址含动态变量或无效', 'http')
    const u = normUrl(url)
    if (!u) return blockedEntry(name, sources, '仅支持不含账号密码的 http(s) 地址', 'http')
    let headers: Record<string, string> = {}
    const hr = own(o, 'headers')
    if (hr !== undefined) {
      const r = record(hr, false)
      if (!r) return blockedEntry(name, sources, '请求头含动态变量或无效', 'http')
      headers = r
    }
    const policy = collectTools(o)
    if (!policy) return blockedEntry(name, sources, '工具筛选无法识别', 'http')
    const launch: McpLaunch = { type: 'http', url: u, headers }
    return { id: '', name, sources, transport: 'http', launch, ...policy }
  }
  if (type === 'remote') {
    if (cmd !== undefined) return blockedEntry(name, sources, '配置格式未知', 'http')
    if (!isStr(url) || hasVars(url)) return blockedEntry(name, sources, '地址含动态变量或无效', 'http')
    const u = normUrl(url)
    if (!u) return blockedEntry(name, sources, '仅支持不含账号密码的 http(s) 地址', 'http')
    let headers: Record<string, string> = {}
    const hr = own(o, 'headers')
    if (hr !== undefined) {
      const r = record(hr, false)
      if (!r) return blockedEntry(name, sources, '请求头含动态变量或无效', 'http')
      headers = r
    }
    const policy = collectTools(o)
    if (!policy) return blockedEntry(name, sources, '工具筛选无法识别', 'http')
    const launch: McpLaunch = { type: 'http', url: u, headers }
    return { id: '', name, sources, transport: 'http', launch, ...policy }
  }
  if (type === 'local' || type === 'stdio') {
    if (url !== undefined) return blockedEntry(name, sources, '配置格式未知', 'stdio')
    if (
      !Array.isArray(cmd) ||
      cmd.length === 0 ||
      !cmd.every(isStr) ||
      !cmd[0].trim() ||
      cmd.some(hasVars) ||
      cmd.some(s => UNSAFE_NAME.test(s))
    ) {
      return blockedEntry(name, sources, '命令含动态变量或无效', 'stdio')
    }
    const opt = isObj(own(o, 'options')) ? (own(o, 'options') as Obj) : {}
    const envObj = own(opt, 'environment') ?? own(o, 'environment')
    let envOut: Record<string, string> = {}
    if (envObj !== undefined) {
      const r = record(envObj, true)
      if (!r) return blockedEntry(name, sources, '环境变量含动态变量或无效', 'stdio')
      envOut = r
    }
    const cwd = own(opt, 'cwd')
    if (cwd !== undefined) return blockedEntry(name, sources, '配置格式未知', 'stdio')
    const policy = collectTools(o)
    if (!policy) return blockedEntry(name, sources, '工具筛选无法识别', 'stdio')
    const launch: McpLaunch = {
      type: 'stdio',
      command: (cmd[0] as string).trim(),
      args: (cmd as string[]).slice(1),
      env: envOut
    }
    return { id: '', name, sources, transport: 'stdio', launch, ...policy }
  }
  return blockedEntry(name, sources, '传输类型不受支持')
}

const parseEntry = (src: Source, name: string, v: unknown, sources: string[], env: NodeJS.ProcessEnv): DiscoveredEntry => {
  if (!isObj(v)) return blockedEntry(name, sources, '配置格式未知')
  for (const k of ['disabled', 'isDisabled', 'is_disabled', 'enabled']) {
    const value = own(v, k)
    if (value === undefined) continue
    if (typeof value !== 'boolean') return blockedEntry(name, sources, '状态无法识别')
    if (k === 'enabled' ? isFalse(value) : isTrue(value)) {
      return blockedEntry(
        name,
        sources,
        '已在来源客户端停用',
        own(v, 'command') !== undefined ? 'stdio' : own(v, 'url') !== undefined ? 'http' : 'unknown'
      )
    }
  }
  if (src.format === 'codex') return parseCodex(name, v, sources, env)
  if (src.format === 'opencode') return parseOpencode(name, v, sources)
  if (src.format === 'kimi') return standardParse(name, v, sources, env, { kvEnv: false, remoteOnly: false })
  return standardParse(name, v, sources, env, { kvEnv: true })
}

const readJson = async (file: string, kind: Kind): Promise<{ data?: unknown; error?: string }> => {
  let text: string | null
  try {
    text = await readPrivate(file)
  } catch (err) {
    return { error: failReason(err) }
  }
  if (text === null) return {}
  try {
    if (kind === 'toml') return { data: parseToml(text) }
    if (kind === 'json') return { data: JSON.parse(text) }
    const errors: ParseError[] = []
    const data = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
    if (errors.length > 0) return { error: '解析失败' }
    return { data }
  } catch {
    return { error: '解析失败' }
  }
}

export async function scanMcpConfigs(
  secret: string,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env
): Promise<{ entries: DiscoveredEntry[]; warnings: string[] }> {
  const entries = new Map<string, DiscoveredEntry>()
  const warnings: string[] = []

  const isMac = process.platform === 'darwin'
  const isLinux = process.platform === 'linux'
  const claudeDesktopFile = join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  const vscodeFile = isMac
    ? join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
    : isLinux
      ? join(home, '.config', 'Code', 'User', 'mcp.json')
      : join(home, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json')

  const codexHome = envVal(env, 'CODEX_HOME')
  const codexDir = codexHome && isAbsolute(codexHome) ? codexHome : join(home, '.codex')

  const sources: Source[] = [
    { client: 'Codex', label: 'Codex', file: join(codexDir, 'config.toml'), kind: 'toml', serversKey: 'mcp_servers', format: 'codex' },
    { client: 'Claude Code', label: 'Claude Code', file: join(home, '.claude.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Claude Desktop', label: 'Claude Desktop', file: claudeDesktopFile, kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Cursor', label: 'Cursor', file: join(home, '.cursor', 'mcp.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Gemini CLI', label: 'Gemini CLI', file: join(home, '.gemini', 'settings.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Kimi Code', label: 'Kimi Code', file: join(home, '.kimi', 'mcp.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'kimi' },
    { client: 'Kimi Code', label: 'Kimi Code', file: join(home, '.kimi-code', 'mcp.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'kimi' },
    { client: 'Copilot', label: 'Copilot', file: join(home, '.copilot', 'mcp-config.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Qwen Code', label: 'Qwen Code', file: join(home, '.qwen', 'settings.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Windsurf', label: 'Windsurf', file: join(home, '.codeium', 'windsurf', 'mcp_config.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'Kiro', label: 'Kiro', file: join(home, '.kiro', 'settings', 'mcp.json'), kind: 'jsonc', serversKey: 'mcpServers', format: 'standard' },
    { client: 'VS Code', label: 'VS Code', file: vscodeFile, kind: 'jsonc', serversKey: 'servers', format: 'standard' },
    { client: 'OpenCode', label: 'OpenCode', file: join(home, '.config', 'opencode', 'opencode.json'), kind: 'jsonc', serversKey: 'mcp', format: 'opencode' }
  ]

  const addEntry = (e: DiscoveredEntry): boolean => {
    e.id = entryId(secret, e)
    const existing = entries.get(e.id)
    if (existing) {
      for (const s of e.sources) if (!existing.sources.includes(s)) existing.sources.push(s)
      return true
    }
    if (entries.size >= MAX_ENTRIES) return false
    entries.set(e.id, e)
    return true
  }

  for (const src of sources) {
    let res = await readJson(src.file, src.kind)
    if (src.client === 'OpenCode' && res.error === undefined && res.data === undefined) {
      const alt = join(home, '.config', 'opencode', 'opencode.jsonc')
      const res2 = await readJson(alt, 'jsonc')
      if (res2.data !== undefined || res2.error !== undefined) res = res2
    }
    if (res.error) {
      warnings.push(`${src.client}：文件无法读取或已损坏（${res.error}）`)
      continue
    }
    if (res.data === undefined) continue
    if (!isObj(res.data)) {
      warnings.push(`${src.client}：文件内容格式无法识别`)
      continue
    }
    const servers = own(res.data, src.serversKey)
    if (servers === undefined) continue
    if (!isObj(servers)) {
      warnings.push(`${src.client}：服务器配置格式无法识别`)
      continue
    }
    for (const name of Object.keys(servers)) {
      if (!validName(name)) continue
      const entry = parseEntry(src, name, own(servers, name), [src.label], env)
      if (!addEntry(entry)) {
        warnings.push(`${src.client}：条目数超过上限，已截断`)
        break
      }
    }
  }

  return { entries: [...entries.values()], warnings }
}
