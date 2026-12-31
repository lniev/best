import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import type { BrowserCookieSite, BrowserCookieSource, BrowserCookieSourceRef } from './types'
import { CookieImportError } from './types'
import type { SourceListOptions } from './sources'

type Pending = {
  resolve(value: unknown): void
  reject(error: unknown): void
}

let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, Pending>()

function ensureWorker() {
  if (worker) return worker
  const instance = new Worker(join(__dirname, 'cookie-import-worker.js'))
  instance.on('message', (message: { id: number; ok: boolean; result?: unknown; error?: { code?: string; message: string } }) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) entry.resolve(message.result)
    else {
      const error = message.error?.code
        ? new CookieImportError(message.error.code as never, message.error.message)
        : new Error(message.error?.message ?? 'Cookie worker failed')
      entry.reject(error)
    }
  })
  const fail = () => {
    if (worker !== instance) return
    worker = undefined
    for (const entry of pending.values()) entry.reject(new Error('Cookie worker stopped'))
    pending.clear()
  }
  instance.on('error', fail)
  instance.on('exit', fail)
  instance.unref?.()
  worker = instance
  return instance
}

function request<T>(
  message: Record<string, unknown>,
  timeoutMs = 60_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let instance: Worker
    try {
      instance = ensureWorker()
    } catch (error) {
      reject(error)
      return
    }
    const id = ++nextId
    const timer = setTimeout(() => {
      pending.delete(id)
      failInstance(instance)
      reject(new Error('Cookie worker timed out'))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, {
      resolve(value) {
        clearTimeout(timer)
        resolve(value as T)
      },
      reject(error) {
        clearTimeout(timer)
        reject(error)
      },
    })
    try {
      instance.postMessage({ id, ...message })
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      failInstance(instance)
      reject(error)
    }
  })
}

function failInstance(instance: Worker) {
  if (worker === instance) worker = undefined
  try { void instance.terminate() } catch { /* ignore */ }
  for (const entry of pending.values()) entry.reject(new Error('Cookie worker failed'))
  pending.clear()
}

export function detectCookieSourcesInWorker(options?: SourceListOptions) {
  return request<BrowserCookieSource[]>({ kind: 'detect', options }, 15_000)
}

export function listCookieSourceSitesInWorker(
  ref: BrowserCookieSourceRef,
  options?: { platform?: NodeJS.Platform; home?: string; now?: () => number },
) {
  return request<BrowserCookieSite[]>({
    kind: 'sites',
    ref,
    options: { ...options, now: options?.now?.() ?? Date.now() },
  }, 60_000)
}
