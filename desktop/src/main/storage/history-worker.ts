// Adapted from Orca primary-state-write-worker.ts and streamed-text-checkpoint-gate.ts (c) 2026 Lovecast Inc., MIT, desktop/third-party/orca-LICENSE.txt
import { parentPort } from 'node:worker_threads'
import { HistoryBusyError } from '../agent/errors'
import type { Ack, Reply, Request, Row } from './history-protocol'
import type { StoredState } from './persistence'
import { openWorkspaceHistory } from './device-projects'

let store: ReturnType<typeof openWorkspaceHistory> | undefined
let baseline: StoredState | undefined
let failed = false

const fail = () => {
  failed = true
  try {
    store?.close()
  } catch {}
  store = undefined
  baseline = undefined
}

function applyStreaming(tasks?: readonly Row[]) {
  if (!tasks?.length) return
  if (!store || !baseline) throw new Error('closed')
  const current = new Map(baseline.tasks.map((task) => [task.id, task]))
  const seen = new Set<string>()
  for (const row of tasks) {
    const prev = current.get(row.id)
    if (!prev || seen.has(row.id)) throw new Error('invalid task')
    if (
      prev.projectId !== row.projectId ||
      prev.conversationId !== row.conversationId ||
      prev.agentId !== row.agentId
    )
      throw new Error('mismatch')
    seen.add(row.id)
    current.set(row.id, { ...row, changes: row.changes.map((change) => ({ ...change, canUndo: false })) })
  }
  const next: StoredState = { ...baseline, tasks: [...current.values()] }
  store.checkpoint(next)
  baseline = next
}

const maxPixels = 24_000_000
const maxThumbnailBytes = 512 * 1024

// WebP originals arrive with an empty thumbnail, which marks them for sharp:
// Electron's nativeImage cannot decode WebP on every platform. The input is
// re-validated and decoded inside the worker; any failure only fails this
// image and is reported back as imageError.
async function webpThumbnail(original: Uint8Array): Promise<Buffer> {
  const { default: sharp } = await import('sharp')
  const input = Buffer.from(original)
  const image = sharp(input, {
    limitInputPixels: maxPixels,
    pages: 1,
    failOn: 'error',
  })
  const metadata = await image.metadata()
  if (
    metadata.format !== 'webp' ||
    !metadata.width ||
    !metadata.height ||
    metadata.width * metadata.height > maxPixels
  )
    throw new Error('invalid')
  const png = await image
    .autoOrient()
    .resize({ width: 420, height: 280, fit: 'inside', withoutEnlargement: true })
    .png()
    .toBuffer()
  if (png.byteLength === 0 || png.byteLength > maxThumbnailBytes) throw new Error('invalid')
  return png
}

// Control commands are handled strictly one at a time: the handler can await
// sharp, and queueing keeps later messages (including signals or close) in
// arrival order so no two commands touch the store concurrently.
let queue: Promise<void> = Promise.resolve()

parentPort!.on('message', (req: Request) => {
  if (req.type === 'stream') {
    try {
      if (failed) throw new Error('failed')
      applyStreaming(req.tasks)
      parentPort!.postMessage({ id: req.id, ok: true } satisfies Ack)
    } catch {
      fail()
      parentPort!.postMessage({ id: req.id, ok: false } satisfies Ack)
    }
    return
  }
  queue = queue.then(() => handleControl(req)).catch(() => {})
})

async function handleControl(req: Extract<Request, { type: 'control' }>): Promise<void> {
  const { command, port } = req
  let reply: Reply = { ok: false }
  try {
    if (failed) throw new Error('failed')
    if (command.op === 'open') {
      if (store) throw new Error('open')
      const opened = openWorkspaceHistory(command.root, command.api, command.userId, command.sessionsHome)
      store = opened
      baseline = opened.load()
      reply = { ok: true, state: baseline, directory: store.directory }
    } else {
      applyStreaming(req.pending)
      if (command.op === 'load') reply = { ok: true, state: store!.load() }
      else if (command.op === 'save') {
        store!.save(command.state, command.previews)
        baseline = command.state
        reply = { ok: true }
      } else if (command.op === 'readPreview') {
        reply = { ok: true, html: store!.readPreview!(command.taskId, command.index) }
      } else if (command.op === 'saveExecutionImage' || command.op === 'readExecutionImage') {
        // 图片存取只走独立分支，失败不影响历史状态或 worker 存活。
        try {
          if (!store) throw new Error('closed')
          if (command.op === 'saveExecutionImage') {
            let thumb = command.thumbnail
            // 空缩略图是主进程标记的 WebP 原图，必须在 worker 内验证并生成；
            // 任何解码异常只让这张图片失败，绝不把空缩略图写库。
            if (thumb.byteLength === 0) thumb = await webpThumbnail(command.original)
            store.saveExecutionImage!(command.taskId, command.id, command.original, thumb)
            reply = { ok: true }
          } else {
            const image = store.readExecutionImage!(command.taskId, command.id, command.variant)
            reply = { ok: true, image }
          }
        } catch {
          reply = { ok: true, imageError: command.op }
        }
      } else {
        store?.close()
        store = undefined
        baseline = undefined
        reply = { ok: true }
      }
    }
  } catch (error) {
    fail()
    reply = command.op === 'open' && error instanceof HistoryBusyError
      ? { ok: false, openError: 'busy' }
      : { ok: false }
  } finally {
    port.postMessage(reply)
    port.close()
    Atomics.store(req.status, 0, 1)
    Atomics.notify(req.status, 0)
    if (command.op === 'close' || failed) parentPort?.close()
  }
}
