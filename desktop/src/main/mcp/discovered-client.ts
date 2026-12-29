import type { McpLaunch } from './discovery'
import { discoveryPath } from '../agent/adapters/process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown> }
const NAME = /^[A-Za-z0-9_.-]{1,128}$/
const CONNECT_MS = 10_000,
  CALL_MS = 30_000,
  MAX_SCHEMA = 16 * 1024,
  MAX_DIR = 64 * 1024,
  MAX_TEXT = 8000,
  MAX_RAW = 64 * 1024,
  MAX_PAGES = 8,
  MAX_TOOLS = 64
const DROP = new Set([
  'host',
  'origin',
  'connection',
  'proxy-connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'content-length',
  'expect',
  'cookie',
  'cookie2',
  'proxy-authorization',
])
const LOCAL = new Set(['localhost', '127.0.0.1', '::1'])
const SECRET_KEY =
  /(pass(word|wd|phrase)?|secret|token|api[-_]?key|auth(orization)?|credential|private[-_]?key|access[-_]?key|session|cookie)/i

export async function connectDiscoveredMcp(
  config: McpLaunch,
  signal: AbortSignal,
): Promise<{
  tools: Tool[]
  startupMs: number
  memoryMiB?: number
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string>
  close(): Promise<void>
}> {
  if (signal.aborted) throw new Error('连接已取消')
  function need(ok: unknown): asserts ok {
    if (!ok) throw new Error('invalid')
  }

  // Secret values from config are scrubbed once, bounded, from every string the server returns.
  const secrets = new Set<string>()
  const add = (v: unknown): void => {
    if (typeof v === 'string' && v.length > 0) secrets.add(v)
  }
  const bearer = (v: string): void => {
    const m = /^bearer\s+(\S+)$/i.exec(v.trim())
    if (m) add(m[1])
  }
  const addHeader = (h: string): void => {
    add(h)
    bearer(h)
    const i = h.indexOf(':')
    const v = (i >= 0 ? h.slice(i + 1) : h).trim()
    add(v)
    bearer(v)
  }
  const addQuery = (url: string): void => {
    const q = url.indexOf('?')
    if (q >= 0) {
      try {
        for (const [k, v] of new URL(url).searchParams) if (SECRET_KEY.test(k)) add(v)
      } catch {
        /* ignore */
      }
    }
  }
  const addUrl = (v: string): void => {
    const i = v.search(/^https?:\/\//i)
    if (i >= 0) add(v.slice(i))
  }
  if (config.type === 'stdio') {
    if (config.command.startsWith('/')) add(config.command)
    const args = config.args
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      const eq =
        /^--(token|secret|api[-_]?key|password|passwd|passphrase|key|auth|authorization|credential|private[-_]?key|access[-_]?key|session|cookie|header)=(.+)$/i.exec(
          a,
        )
      if (eq) {
        const v = eq[2]
        if (eq[1].toLowerCase() === 'header') addHeader(v)
        else add(v)
        continue
      }
      const m =
        /^--(token|secret|api[-_]?key|password|passwd|passphrase|key|auth|authorization|credential|private[-_]?key|access[-_]?key|session|cookie|header)$/i.exec(
          a,
        )
      if (m && i + 1 < args.length) {
        const v = args[++i]
        if (m[1].toLowerCase() === 'header') addHeader(v)
        else {
          add(v)
          bearer(v)
        }
        continue
      }
      addUrl(a)
      addQuery(a)
    }
    for (const [k, v] of Object.entries(config.env)) {
      if (SECRET_KEY.test(k)) {
        add(v)
        bearer(v)
      }
      addUrl(v)
      addQuery(v)
    }
  } else {
    add(config.url)
    addQuery(config.url)
    try {
      add(decodeURIComponent(config.url))
      addQuery(decodeURIComponent(config.url))
    } catch {
      /* ignore */
    }
    for (const h of Object.values(config.headers)) addHeader(h)
  }
  const order = [...secrets].sort((a, b) => b.length - a.length)
  const hasSecret = (t: string): boolean => order.some((x) => t.includes(x))
  const redact = (t: string): string => {
    let s = t.slice(0, MAX_RAW)
    for (const x of order) s = s.split(x).join('*')
    return s.slice(0, MAX_TEXT)
  }
  // Guard: HTTP(S), same origin, no credentials, no reserved hop-by-hop/proxy headers.
  const guard = (raw: string, origin: URL, headers: Headers): void => {
    const u = new URL(raw)
    need(
      u.origin === origin.origin &&
        (u.protocol === 'http:' || u.protocol === 'https:') &&
        !u.username &&
        !u.password,
    )
    for (const k of headers.keys()) {
      const lk = k.toLowerCase()
      need(!DROP.has(lk) && !lk.startsWith('proxy-'))
    }
  }

  const lifetime = new AbortController()
  const client = new Client({ name: 'discovered-client', version: '1.0.0' })
  let closing: Promise<void> | null = null
  const tools: Tool[] = []
  const allowed = new Set<string>()
  // Idempotent teardown shared by concurrent callers: cancel pending work, then close the client.
  const close = (): Promise<void> => {
    if (closing) return closing
    lifetime.abort()
    closing = (async () => {
      signal.removeEventListener('abort', signalAbort)
      await client.close().catch(() => {
        /* ignore */
      })
    })()
    return closing
  }
  const signalAbort = (): void => {
    if (signal.aborted) void close()
  }
  if (signal.aborted) signalAbort()
  signal.addEventListener('abort', signalAbort, { once: true })

  /** Bounded request: settles immediately when sig aborts even if the SDK call hangs. */
  const bounded = async <T,>(operation: Promise<T>, sig: AbortSignal): Promise<T> => {
    sig.throwIfAborted()
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(sig.reason ?? new DOMException('aborted', 'AbortError'))
      }
      sig.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const result = await Promise.race([operation, aborted])
      return result
    } finally {
      if (onAbort) sig.removeEventListener('abort', onAbort)
    }
  }

  const started = performance.now()
  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport
  const deadline = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(CONNECT_MS)])
  try {
    if (config.type === 'stdio') {
      const env = { ...config.env, PATH: config.env.PATH ?? discoveryPath() }
      // Never spread process.env; the SDK adds its own safe defaults.
      transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env,
        stderr: 'ignore',
      })
    } else {
      const url = new URL(config.url)
      const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase()
      need(!url.username && !url.password)
      need(
        url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            (LOCAL.has(host) || (Object.keys(config.headers).length === 0 && !url.search))),
      )
      const origin = new URL(url.origin)
      guard(url.href, origin, new Headers(config.headers))
      const guardedFetch: FetchLike = (input, init) => {
        const raw = String(input)
        const headers = new Headers(init?.headers)
        try {
          guard(raw, origin, headers)
        } catch {
          return Promise.reject(new Error('blocked'))
        }
        return fetch(raw, {
          ...init,
          headers,
          redirect: 'error',
          credentials: 'omit',
          signal: AbortSignal.any([lifetime.signal, ...(init?.signal ? [init.signal] : [])]),
        })
      }
      const opts = {
        requestInit: {
          headers: { ...config.headers },
          redirect: 'error' as const,
          credentials: 'omit' as const,
        },
        fetch: guardedFetch,
      }
      const target = new URL(url.href)
      // Both transports use guardedFetch, so the SSE initial GET is covered too.
      transport =
        config.type === 'http'
          ? new StreamableHTTPClientTransport(target, opts)
          : new SSEClientTransport(target, opts)
    }
    await bounded(client.connect(transport, { signal: deadline, timeout: CONNECT_MS }), deadline)

    let cursor: string | undefined
    const seen = new Set<string>()
    let total = 0
    for (let page = 0; ; page++) {
      need(page < MAX_PAGES)
      const r = await bounded(
        client.listTools(cursor === undefined ? undefined : { cursor }, {
          signal: deadline,
          timeout: CONNECT_MS,
        }),
        deadline,
      )
      for (const t of r.tools ?? []) {
        need(
          tools.length < MAX_TOOLS &&
            typeof t?.name === 'string' &&
            NAME.test(t.name) &&
            !allowed.has(t.name),
        )
        need(t.description === undefined || typeof t.description === 'string')
        const schema = t.inputSchema
        need(schema && typeof schema === 'object' && !Array.isArray(schema))
        need(!hasSecret(t.name))
        const clean: Record<string, unknown> = { ...schema }
        let json: string
        try {
          json = JSON.stringify(clean)
        } catch {
          throw new Error('invalid')
        }
        need(!hasSecret(json))
        need(typeof json === 'string' && Buffer.byteLength(json) <= MAX_SCHEMA)
        need(total <= MAX_DIR)
        allowed.add(t.name)
        const entry =
          t.description === undefined
            ? { name: t.name, inputSchema: clean }
            : { name: t.name, description: redact(t.description).slice(0, 1024), inputSchema: clean }
        tools.push(entry)
        total += Buffer.byteLength(JSON.stringify(entry))
        need(total <= MAX_DIR)
      }
      const next: unknown = r.nextCursor
      if (next === undefined || next === null || next === '') break
      need(typeof next === 'string' && !seen.has(next))
      seen.add(next)
      cursor = next
    }
  } catch {
    await close()
    throw new Error('连接失败')
  }

  const call = async (
    name: string,
    args: Record<string, unknown>,
    callSignal: AbortSignal,
  ): Promise<string> => {
    if (lifetime.signal.aborted || signal.aborted || callSignal.aborted) {
      await close()
      throw new Error('调用已取消')
    }
    if (!allowed.has(name) || !args || typeof args !== 'object' || Array.isArray(args))
      throw new Error('调用失败')
    const callDeadline = AbortSignal.any([signal, lifetime.signal, callSignal, AbortSignal.timeout(CALL_MS)])
    try {
      const r = await bounded(
        client.callTool({ name, arguments: args }, undefined, { signal: callDeadline, timeout: CALL_MS }),
        callDeadline,
      )
      need(!r.isError)
      const raw: string[] = []
      const sc = r.structuredContent
      if (sc !== undefined && sc !== null) {
        let s: unknown
        try {
          s = typeof sc === 'string' ? sc : JSON.stringify(sc)
        } catch {
          throw new Error('invalid')
        }
        need(typeof s === 'string')
        raw.push(s as string)
      }
      const parts: string[] = []
      for (const b of Array.isArray(r.content) ? r.content : []) {
        if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      }
      need(parts.length > 0 || raw.length > 0)
      return redact([...raw, ...parts].join('\n'))
    } catch {
      const cancelled = lifetime.signal.aborted || signal.aborted || callSignal.aborted
      await close()
      throw new Error(cancelled ? '调用已取消' : '调用失败')
    }
  }
  const startupMs = Math.round(performance.now() - started)
  const memoryMiB = await (async (): Promise<number | undefined> => {
    if (
      !signal.aborted &&
      !lifetime.signal.aborted &&
      !deadline.aborted &&
      transport instanceof StdioClientTransport &&
      process.platform === 'darwin' &&
      typeof transport.pid === 'number' &&
      Number.isInteger(transport.pid) &&
      transport.pid > 0
    ) {
      const { stdout } = await promisify(execFile)('/bin/ps', ['-p', String(transport.pid), '-o', 'rss='], {
        env: { LC_ALL: 'C' },
        timeout: 600,
        maxBuffer: 4096,
        signal: deadline,
        encoding: 'utf8',
      })
      const rss = Number(stdout.trim())
      if (Number.isFinite(rss) && rss > 0) return Math.round(rss / 1024)
    }
    return undefined
  })().catch(() => undefined)
  if (signal.aborted || lifetime.signal.aborted || deadline.aborted) {
    const err = new Error('连接已取消')
    await close()
    throw err
  }
  return { tools, startupMs, ...(memoryMiB === undefined ? {} : { memoryMiB }), call, close }
}
