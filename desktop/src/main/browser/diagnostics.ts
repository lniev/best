// Adapted from Orca MIT (desktop/third-party/orca-LICENSE.txt):
// src/main/browser/cdp/debugger/cdp-debugger-events.ts (log cap, console/network capture shape).
// Difference: uses Electron webRequest + webContents console events instead of CDP, and never reads headers or bodies.
import type { SidebarBrowserState } from '@best/contracts'

type Diagnostics = NonNullable<SidebarBrowserState['diagnostics']>
type LogEntry = Diagnostics['logs'][number]
type RequestEntry = Diagnostics['requests'][number]

const MAX_ITEMS = 200
const MAX_STARTS = 2000
const LIMITS = { source: 512, url: 2048, error: 256 } as const

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max - 1) + '…' : value
}
const SENSITIVE_LINE =
  /(password|passwd|pwd|secret|token|refresh_?token|access_?token|cookie|set-cookie|authorization|api[_-]?key|credit\s*card|card\s*number|ssn|social\s*security|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i

function redactText(text: string): string | null {
  if (!text) return ''
  const flat = text.replace(/[\r\n]+/g, ' ').trim()
  if (SENSITIVE_LINE.test(flat)) return null
  return flat.length > 500 ? flat.slice(0, 500) + '…' : flat
}

function safeUrl(raw: string): string {
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    url.search = ''
    url.hash = ''
    url.pathname = url.pathname
      .split('/')
      .map((segment) => {
        if (segment.length <= 24) return segment
        try {
          return decodeURIComponent(segment).length > 24 ? '…' : segment
        } catch {
          return '…'
        }
      })
      .join('/')
    return clip(url.toString(), LIMITS.url)
  } catch {
    return '（无法显示地址）'
  }
}

export function createDiagnostics(session: Electron.Session) {
  const pages = new Map<number, Diagnostics>()
  const starts = new Map<string, number>()

  const page = (id: number): Diagnostics => {
    let entry = pages.get(id)
    if (!entry) {
      entry = { logs: [], requests: [] }
      pages.set(id, entry)
    }
    return entry
  }
  const push = <T>(list: T[], item: T) => {
    list.push(item)
    if (list.length > MAX_ITEMS) list.splice(0, list.length - MAX_ITEMS)
  }
  const elapsed = (id: number, key: string, now: number) => {
    const start = starts.get(key)
    starts.delete(key)
    return Math.max(0, now - (start ?? now))
  }

  const onBeforeSendHeaders = (
    details: Electron.OnBeforeSendHeadersListenerDetails,
    reply: (response: Electron.BeforeSendResponse) => void
  ) => {
    const id = details.webContentsId
    if (typeof id === 'number' && pages.has(id)) {
      const key = `${id}:${details.id}`
      starts.delete(key)
      starts.set(key, Date.now())
      while (starts.size > MAX_STARTS) {
        const oldest = starts.keys().next().value
        if (oldest === undefined) break
        starts.delete(oldest)
      }
    }
    reply({})
  }

  const recordRequest = (
    details: Electron.OnCompletedListenerDetails | Electron.OnErrorOccurredListenerDetails,
    status: number,
    error?: string
  ) => {
    const id = details.webContentsId
    if (typeof id !== 'number') return
    const entry = pages.get(id)
    if (!entry) {
      starts.delete(`${id}:${details.id}`)
      return
    }
    const key = `${id}:${details.id}`
    const hasStart = starts.has(key)
    if (!hasStart && status !== 0) {
      // 跨导航残留的完成事件没有起点，丢弃；错误事件可能是 DNS 等无起点的失败，保留归属。
      return
    }
    const now = Date.now()
    const item: RequestEntry = {
      at: now,
      method: details.method,
      url: safeUrl(details.url),
      status,
      ms: hasStart ? elapsed(id, key, now) : 0,
      type: details.resourceType,
    }
    if (error !== undefined) item.error = clip(error, LIMITS.error)
    push(entry.requests, item)
  }

  const onCompleted = (details: Electron.OnCompletedListenerDetails) => {
    recordRequest(details, typeof details.statusCode === 'number' ? details.statusCode : 0)
  }
  const onErrorOccurred = (details: Electron.OnErrorOccurredListenerDetails) => {
    const error = redactText(details.error || '')
    recordRequest(details, 0, error === null ? '错误详情已隐藏' : error || '网络请求失败')
  }

  session.webRequest.onBeforeSendHeaders(onBeforeSendHeaders)
  session.webRequest.onCompleted(onCompleted)
  session.webRequest.onErrorOccurred(onErrorOccurred)

  const levelMap: Record<string, LogEntry['level']> = {
    info: 'info',
    warning: 'warn',
    warn: 'warn',
    error: 'error',
    debug: 'debug',
  }

  const attach = (wc: Electron.WebContents): (() => void) => {
    const id = wc.id
    const onConsole = (event: Electron.Event<Electron.WebContentsConsoleMessageEventParams>) => {
      const entry = pages.get(id)
      if (!entry) return
      const text = redactText(event.message || '')
      if (text === null) return
      push(entry.logs, {
        at: Date.now(),
        level: levelMap[event.level] ?? 'info',
        text,
        source: clip(`${safeUrl(event.sourceId || '')}:${event.lineNumber ?? 0}`, LIMITS.source),
      })
    }
    const onStartNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) clear(id)
    }
    const onDestroyed = () => {
      clear(id)
      pages.delete(id)
      wc.off('console-message', onConsole)
      wc.off('did-start-navigation', onStartNavigation)
      wc.off('destroyed', onDestroyed)
    }
    page(id)
    wc.on('console-message', onConsole)
    wc.on('did-start-navigation', onStartNavigation)
    wc.on('destroyed', onDestroyed)
    return () => {
      clear(id)
      pages.delete(id)
      wc.off('console-message', onConsole)
      wc.off('did-start-navigation', onStartNavigation)
      wc.off('destroyed', onDestroyed)
    }
  }

  const snapshot = (guestId: number): Diagnostics => {
    const entry = pages.get(guestId)
    if (!entry) return { logs: [], requests: [] }
    return {
      logs: entry.logs.map((item) => ({ ...item })),
      requests: entry.requests.map((item) => ({ ...item })),
    }
  }

  const clear = (guestId: number) => {
    const entry = pages.get(guestId)
    if (entry) {
      entry.logs.length = 0
      entry.requests.length = 0
    }
    const prefix = `${guestId}:`
    for (const key of starts.keys()) {
      if (key.startsWith(prefix)) starts.delete(key)
    }
  }

  const dispose = () => {
    pages.clear()
    starts.clear()
    session.webRequest.onBeforeSendHeaders(null)
    session.webRequest.onCompleted(null)
    session.webRequest.onErrorOccurred(null)
  }

  return { attach, snapshot, clear, dispose }
}
