import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { TerminalEvent } from '@best/contracts'
import type { SidebarBrowserState } from '@best/desktop-sdk'
import { stripVTControlCharacters } from 'node:util'

// Portion adapted from Orca (MIT, see desktop/third-party/orca-LICENSE.txt):
// - src/main/ports/advertised-url-parsing.ts (4 KiB PTY rollup, ANSI de-coloring, URL extraction)
// - src/main/ports/darwin-process-metadata.ts and src/shared/process-observation/lsof-*.ts
//   (lsof cwd lookup, name unescaping, non-blocking flags)

type BrowserService = NonNullable<SidebarBrowserState['services']>[number]
type ServiceSource = BrowserService['source']

const MAX_SERVICES = 16
const PTY_BUFFER_LIMIT = 4096
const URL_CANDIDATE_LIMIT = 2048
const LSOF_TIMEOUT_MS = 3000
const LSOF_MAX_BUFFER = 512 * 1024
const LSOF_NONBLOCKING_ARGS = ['-O', '-b', '-w', '-n', '-P'] as const

const URL_CANDIDATE_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi
const LSOF_ESCAPE_PATTERN = /\\([\\bfnrt])|(?:\\x[0-9a-fA-F]{2})+/g
const LSOF_ESCAPES: Record<string, string> = {
  '\\': '\\',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
}
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })

function decodeHexBytes(run: string): string {
  const bytes = run.slice(2).split('\\x')
  return utf8Decoder.decode(Uint8Array.from(bytes, (byte) => Number.parseInt(byte, 16)))
}

function unescapeLsofName(name: string): string {
  return name.includes('\\')
    ? name.replace(LSOF_ESCAPE_PATTERN, (run: string, escape?: string) =>
        escape ? LSOF_ESCAPES[escape] : decodeHexBytes(run),
      )
    : name
}

function mayContainHttpUrl(text: string): boolean {
  return (
    (text.includes('h') || text.includes('H')) &&
    (text.includes('t') || text.includes('T')) &&
    (text.includes('p') || text.includes('P')) &&
    text.includes(':') &&
    text.includes('/')
  )
}

function stripTerminalControls(text: string): string {
  let out = text.includes('\r') ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : text
  // Node's built-in stripper handles CSI/OSC/ESC sequences without hand-rolled control regexes.
  if (out.includes('\x1b')) {
    out = stripVTControlCharacters(out)
  }
  // Remaining C0 controls and DEL would otherwise glue URL fragments together.
  let cleaned = ''
  for (let i = 0; i < out.length; i++) {
    const code = out.charCodeAt(i)
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      continue
    }
    cleaned += out[i]
  }
  return cleaned
}

function lastLineBreak(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) {
    const ch = text.charCodeAt(i)
    if (ch === 0x0a || ch === 0x0d) {
      return i
    }
  }
  return -1
}

/** Normalize a hostname to a loopback host, or null when it is not usable as a local service. */
function toLoopbackHost(hostname: string): string | null {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (lower === 'localhost') {
    return 'localhost'
  }
  if (lower === '*' || lower === '0.0.0.0' || lower === '::') {
    return '127.0.0.1'
  }
  if (lower === '::1') {
    return '[::1]'
  }
  if (/^127(\.\d{1,3}){3}$/.test(lower)) {
    return lower.split('.').every((part) => Number(part) <= 255) ? lower : null
  }
  return null
}

/** Parse http(s)+valid port loopback URL; strip credentials, query string and fragment. */
function toServiceUrl(candidate: string): string | null {
  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null
  }
  if (url.username || url.password) {
    return null
  }
  if (!url.port) {
    return null
  }
  const port = Number.parseInt(url.port, 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null
  }
  const host = toLoopbackHost(url.hostname)
  if (!host) {
    return null
  }
  const pathname = url.pathname && url.pathname !== '/' ? url.pathname : ''
  return `${url.protocol}//${host}:${port}${pathname}`
}

function extractServiceUrls(cleaned: string): string[] {
  const results: string[] = []
  for (const match of cleaned.matchAll(URL_CANDIDATE_PATTERN)) {
    const original = match[0]
    let candidate = original
    if (candidate.length > URL_CANDIDATE_LIMIT) {
      continue
    }
    while (candidate.length > 0 && /[.,;:!?)\]}>'"`]/.test(candidate.slice(-1))) {
      candidate = candidate.slice(0, -1)
    }
    // A trimmed ] that closed an IPv6 host such as http://[::1]:3000.
    const restored = original[candidate.length] === ']' ? `${candidate}]` : null
    const url = toServiceUrl(candidate) ?? (restored ? toServiceUrl(restored) : null)
    if (url) {
      results.push(url)
    }
  }
  return results
}

/** Retains an incomplete URL/ANSI tail across PTY chunks, including a pending line without a newline yet. */
class PtyBuffer {
  private raw = ''

  ingest(chunk: string): string {
    // Finalize only complete lines; keep the unfinished tail (even if a chunk boundary
    // falls inside a URL or port) buffered for the next chunk. A pending line without a
    // newline yet stays buffered and is not emitted as a final address.
    let combined: string
    if (chunk.length >= PTY_BUFFER_LIMIT) {
      combined = chunk.slice(-PTY_BUFFER_LIMIT)
    } else if (this.raw.length + chunk.length > PTY_BUFFER_LIMIT) {
      combined = this.raw.slice(-(PTY_BUFFER_LIMIT - chunk.length)) + chunk
    } else {
      combined = this.raw + chunk
    }
    const last = lastLineBreak(combined)
    if (last === -1) {
      this.raw = combined
      return ''
    }
    const finalized = combined.slice(0, last + 1)
    this.raw = combined.slice(last + 1)
    return mayContainHttpUrl(finalized) ? stripTerminalControls(finalized) : ''
  }
}

function isSubPath(child: string, root: string): boolean {
  if (child === root) {
    return true
  }
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  return child.startsWith(prefix)
}

function runLsof(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(
        '/usr/sbin/lsof',
        args,
        { timeout: LSOF_TIMEOUT_MS, maxBuffer: LSOF_MAX_BUFFER, windowsHide: true },
        (error, stdout) => resolve(error && !stdout ? '' : (stdout ?? '')),
      )
    } catch {
      resolve('')
    }
  })
}

type ListenRecord = { pid: number; host: string; port: number }

/** Extract PID + listening name (`host:port`) pairs from `lsof -Fn -Fpcn` output. */
function parseListenRecords(output: string): ListenRecord[] {
  const records: ListenRecord[] = []
  let pid: number | null = null
  for (const raw of output.split('\n')) {
    if (raw.startsWith('p')) {
      const parsed = Number.parseInt(raw.slice(1), 10)
      pid = Number.isFinite(parsed) ? parsed : null
      continue
    }
    if (!raw.startsWith('n') || pid == null) {
      continue
    }
    // e.g. "127.0.0.1:3000", "*:3000", "[::1]:3000" (with or without trailing "(LISTEN)").
    const name = raw.slice(1).replace(/\s+\(LISTEN\)$/, '')
    const match = name.match(/^\[?(.*?)\]?:(\d+)$/)
    if (!match) {
      continue
    }
    const port = Number.parseInt(match[2], 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      continue
    }
    // Wildcard binds (*, 0.0.0.0, ::) are normalized to loopback below.
    records.push({ pid, host: match[1] || '*', port })
  }
  return records
}

/** Map PID -> cwd from `lsof -p ... -d cwd -Fn` output. */
function parseCwdOutput(output: string): Map<number, string> {
  const result = new Map<number, string>()
  let pid: number | null = null
  for (const raw of output.split('\n')) {
    if (raw.startsWith('p')) {
      const parsed = Number.parseInt(raw.slice(1), 10)
      pid = Number.isFinite(parsed) ? parsed : null
    } else if (raw.startsWith('n') && pid != null) {
      const dir = unescapeLsofName(raw.slice(1))
      if (dir.startsWith('/')) {
        result.set(pid, dir)
      }
    }
  }
  return result
}

function uidArgs(): string[] {
  return typeof process.getuid === 'function' ? ['-u', String(process.getuid())] : []
}

/** Current user's listening TCP sockets (no command-line access), then cwd for the owning PIDs. */
async function scanDarwinServices(root: string): Promise<string[]> {
  const normalizedRoot = path.resolve(await realpath(root).catch(() => path.resolve(root)))
  const listenOutput = await runLsof([
    ...LSOF_NONBLOCKING_ARGS,
    '-a',
    ...uidArgs(),
    '-iTCP',
    '-sTCP:LISTEN',
    '-Fn',
    '-Fpcn',
  ])
  const records = parseListenRecords(listenOutput)
  if (records.length === 0) {
    return []
  }
  const pids = Array.from(new Set(records.map((record) => record.pid)))
  const cwdOutput = await runLsof([
    ...LSOF_NONBLOCKING_ARGS,
    '-a',
    '-p',
    pids.join(','),
    '-d',
    'cwd',
    '-Fn',
  ])
  const realCwd = new Map<number, string>()
  for (const [pid, cwd] of parseCwdOutput(cwdOutput)) {
    const resolved = await realpath(cwd).catch(() => null)
    if (resolved) {
      realCwd.set(pid, path.resolve(resolved))
    }
  }
  const urls: string[] = []
  for (const record of records) {
    const cwd = realCwd.get(record.pid)
    if (!cwd || !isSubPath(cwd, normalizedRoot)) {
      continue
    }
    const host = toLoopbackHost(record.host)
    if (!host) {
      continue
    }
    urls.push(`http://${host}:${record.port}`)
  }
  return urls
}

export function createDevServices(): {
  observe(event: TerminalEvent): void
  list(projectId: string, root: string): Promise<BrowserService[]>
  dispose(): void
} {
  const ptyBuffers = new Map<string, PtyBuffer>()
  const terminalCandidates = new Map<string, string[]>()
  let disposed = false

  const terminalKey = (projectId: string, terminalId: string) => `${projectId}\u0000${terminalId}`

  const addTerminalUrls = (key: string, urls: string[]) => {
    if (urls.length === 0) {
      return
    }
    const list = terminalCandidates.get(key) ?? []
    for (const url of urls) {
      const existing = list.indexOf(url)
      if (existing >= 0) {
        list.splice(existing, 1)
      }
      list.unshift(url)
    }
    if (list.length > MAX_SERVICES) {
      list.length = MAX_SERVICES
    }
    terminalCandidates.set(key, list)
  }

  const observe = (event: TerminalEvent) => {
    if (disposed) {
      return
    }
    const key = terminalKey(event.projectId, event.terminalId)
    if (event.kind === 'exit') {
      ptyBuffers.delete(key)
      terminalCandidates.delete(key)
      return
    }
    let buffer = ptyBuffers.get(key)
    if (!buffer) {
      buffer = new PtyBuffer()
      ptyBuffers.set(key, buffer)
    }
    const finalized = buffer.ingest(event.data)
    if (finalized) {
      addTerminalUrls(key, extractServiceUrls(finalized))
    }
  }

  const list = async (projectId: string, root: string): Promise<BrowserService[]> => {
    if (disposed) {
      return []
    }
    const result: BrowserService[] = []
    const seen = new Set<string>()
    const push = (url: string, source: ServiceSource) => {
      if (seen.has(url) || result.length >= MAX_SERVICES) {
        return
      }
      seen.add(url)
      result.push({ url, source })
    }

    if (process.platform === 'darwin') {
      try {
        for (const url of await scanDarwinServices(root)) {
          push(url, 'process')
        }
      } catch {
        // Process scan is best-effort; terminal candidates remain available.
      }
    }
    const prefix = `${projectId}\u0000`
    for (const [key, urls] of terminalCandidates) {
      if (!key.startsWith(prefix)) {
        continue
      }
      for (const url of urls) {
        push(url, 'terminal')
      }
    }
    return result
  }

  const dispose = () => {
    disposed = true
    ptyBuffers.clear()
    terminalCandidates.clear()
  }

  return { observe, list, dispose }
}
