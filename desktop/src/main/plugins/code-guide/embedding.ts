import { Worker } from 'node:worker_threads'
import { basename, dirname, join, resolve } from 'node:path'

interface Pending {
  id: number
  texts: string[]
  resolve: (vectors: Float32Array[]) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  cleanup: () => void
}

interface WorkerReply {
  id: number
  vectors?: Float32Array[]
  error?: boolean
}

const MAX_BATCH = 12
const MAX_QUEUE = 64
const EMBEDDING_DIMENSION = 512
const BATCH_TIMEOUT_MS = 30_000
const MAX_TEXT_LENGTH = 1024

let worker: Worker | null = null
let nextId = 1
let current: Pending | null = null
const queue: Pending[] = []
let dispatching = false

function resolveWorkerConfig(): { workerPath: string; modelDir: string; runtimeRoot: string } {
  const isTestSource = basename(__dirname) === 'code-guide'
  if (isTestSource) {
    const desktopRoot = resolve(__dirname, '../../../..')
    return {
      workerPath: join(__dirname, 'embedding-worker.ts'),
      modelDir: join(desktopRoot, 'resources', 'knowledge-model'),
      runtimeRoot: desktopRoot,
    }
  }
  const root = resolve(__dirname, '../..')
  const packaged = basename(root) === 'app.asar'
  const runtimeRoot = packaged ? dirname(root) : root
  return {
    workerPath: join(__dirname, 'embedding-worker.js'),
    modelDir: packaged
      ? join(runtimeRoot, 'knowledge-model')
      : join(root, 'resources', 'knowledge-model'),
    runtimeRoot,
  }
}

function rejectPending(pending: Pending, error: Error): void {
  if (pending.timer !== null) clearTimeout(pending.timer)
  pending.cleanup()
  pending.reject(error)
}

function resetWorker(error: Error): void {
  const w = worker
  worker = null
  if (w) {
    w.removeAllListeners()
    w.on('error', () => {})
    void w.terminate().catch(() => {})
  }
  if (current) {
    const pending = current
    current = null
    rejectPending(pending, error)
  }
  while (queue.length > 0) {
    rejectPending(queue.shift()!, error)
  }
}

function ensureWorker(): Worker | null {
  if (worker) return worker
  let w: Worker
  try {
    const { workerPath, modelDir, runtimeRoot } = resolveWorkerConfig()
    w = new Worker(workerPath, { workerData: { modelDir, runtimeRoot } })
  } catch {
    return null
  }
  worker = w
  w.unref()
  w.on('message', (message: WorkerReply) => {
    if (worker !== w) return
    if (!current || message.id !== current.id) return
    const pending = current
    current = null
    if (pending.timer !== null) clearTimeout(pending.timer)
    pending.cleanup()
    if (message.error === true || !Array.isArray(message.vectors)) {
      pending.reject(new Error('Embedding computation failed'))
    } else if (message.vectors.length !== pending.texts.length) {
      pending.reject(new Error('Embedding result count mismatch'))
    } else if (
      !message.vectors.every(
        (vector) => vector instanceof Float32Array && vector.length === EMBEDDING_DIMENSION,
      )
    ) {
      pending.reject(new Error('Embedding result is invalid'))
    } else {
      pending.resolve(message.vectors)
    }
    if (!current && queue.length === 0) w.unref()
    scheduleDispatching()
  })
  w.on('error', () => {
    if (worker !== w) return
    resetWorker(new Error('Embedding worker error'))
  })
  w.on('exit', () => {
    if (worker !== w) return
    resetWorker(new Error('Embedding worker exited'))
  })
  return w
}

function dispatch(): void {
  if (current || queue.length === 0) return
  const worker = ensureWorker()
  if (!worker) {
    while (queue.length > 0) {
      rejectPending(queue.shift()!, new Error('Embedding worker unavailable'))
    }
    return
  }
  const pending = queue.shift()!
  current = pending
  worker.ref()
  pending.timer = setTimeout(() => {
    if (current !== pending) return
    current = null
    rejectPending(pending, new Error('Embedding request timed out'))
    resetWorker(new Error('Embedding worker timed out'))
    scheduleDispatching()
  }, BATCH_TIMEOUT_MS)
  try {
    worker.postMessage({ id: pending.id, texts: pending.texts })
  } catch {
    current = null
    rejectPending(pending, new Error('Embedding request failed to send'))
    resetWorker(new Error('Embedding worker postMessage failed'))
    scheduleDispatching()
  }
}

function scheduleDispatching(): void {
  if (dispatching) return
  dispatching = true
  queueMicrotask(() => {
    dispatching = false
    dispatch()
  })
}

function enqueue(batch: string[], signal?: AbortSignal): Promise<Float32Array[]> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Embedding request aborted'))
  }
  if (queue.length >= MAX_QUEUE) {
    return Promise.reject(new Error('Embedding queue is full'))
  }
  return new Promise<Float32Array[]>((resolvePromise, rejectPromise) => {
    const pending: Pending = {
      id: nextId++,
      texts: batch,
      resolve: resolvePromise,
      reject: rejectPromise,
      timer: null,
      cleanup: () => {},
    }
    if (signal) {
      const onAbort = (): void => {
        const index = queue.indexOf(pending)
        if (index !== -1) {
          queue.splice(index, 1)
          rejectPending(pending, new Error('Embedding request aborted'))
          return
        }
        if (current === pending) {
          pending.cleanup()
          pending.reject(new Error('Embedding request aborted'))
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.cleanup = () => signal.removeEventListener('abort', onAbort)
    }
    queue.push(pending)
    scheduleDispatching()
  })
}

export async function embedTexts(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
  if (!Array.isArray(texts)) throw new TypeError('texts must be an array')
  if (texts.length === 0) return []
  if (signal?.aborted) throw new Error('Embedding request aborted')

  const normalized: string[] = []
  for (const raw of texts) {
    if (typeof raw !== 'string') throw new TypeError('Each text must be a string')
    const truncated = raw.length > MAX_TEXT_LENGTH ? raw.slice(0, MAX_TEXT_LENGTH) : raw
    const trimmed = truncated.trim()
    if (trimmed.length === 0) throw new Error('Text must not be empty')
    normalized.push(trimmed)
  }

  const results: Float32Array[] = []
  for (let offset = 0; offset < normalized.length; offset += MAX_BATCH) {
    if (signal?.aborted) throw new Error('Embedding request aborted')
    const batch = normalized.slice(offset, offset + MAX_BATCH)
    const vectors = await enqueue(batch, signal)
    results.push(...vectors)
  }
  return results
}

export function cosine(a: Float32Array, b: Float32Array): number {
  try {
    if (!a || !b) return 0
    const length = a.length
    if (length === 0 || b.length !== length) return 0
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < length; i++) {
      const x = a[i]
      const y = b[i]
      if (!Number.isFinite(x) || !Number.isFinite(y)) return 0
      dot += x * y
      normA += x * x
      normB += y * y
    }
    if (normA === 0 || normB === 0 || !Number.isFinite(normA) || !Number.isFinite(normB)) return 0
    const value = dot / (Math.sqrt(normA) * Math.sqrt(normB))
    if (!Number.isFinite(value)) return 0
    if (value > 1) return 1
    if (value < -1) return -1
    return value
  } catch {
    return 0
  }
}
