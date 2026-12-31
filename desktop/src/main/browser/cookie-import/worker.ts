import { parentPort } from 'node:worker_threads'
import { detectCookieSources, type SourceListOptions } from './sources'
import { listCookieSourceSites } from './list'
import type { BrowserCookieSite, BrowserCookieSource, BrowserCookieSourceRef } from './types'
import { CookieImportError } from './types'

type Request =
  | { id: number; kind: 'detect'; options?: SourceListOptions }
  | {
      id: number
      kind: 'sites'
      ref: BrowserCookieSourceRef
      options?: { platform?: NodeJS.Platform; home?: string; now: number }
    }

type Response =
  | { id: number; ok: true; result: BrowserCookieSource[] | BrowserCookieSite[] }
  | { id: number; ok: false; error: { code?: string; message: string } }

if (parentPort) {
  const port = parentPort
  port.on('message', async (message: Request) => {
    try {
      if (message.kind === 'detect') {
        const result = await detectCookieSources(message.options)
        port.postMessage({ id: message.id, ok: true, result } satisfies Response)
        return
      }
      const now = message.options?.now ?? Date.now()
      const result = await listCookieSourceSites(message.ref, {
        ...message.options,
        now: () => now,
      })
      port.postMessage({ id: message.id, ok: true, result } satisfies Response)
    } catch (error) {
      const failure = error instanceof CookieImportError
        ? { code: error.code, message: error.message }
        : { message: error instanceof Error ? error.message : String(error) }
      port.postMessage({ id: message.id, ok: false, error: failure } satisfies Response)
    }
  })
}
