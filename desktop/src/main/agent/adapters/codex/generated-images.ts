import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { AgentActivity, AgentTurn } from '@best/agent-core'
import type { JSONRPCClient } from 'json-rpc-2.0'
import { localToolsAvailable, readFlags } from '../../../projects/access'
import { imageOutputPath } from '../../../filesystem/task-images'
import { parseImageDataUrl, parseImagePart, type StructuredImage } from '../image-recording'
import { readRecord } from './orca/item-fields'
import { createIncrementalNdjsonFramer } from './orca/json-stream/main-process-ndjson-framer'
import { isRolloutImageRequest, rolloutGeneratedImage, type GeneratedImageItem } from './image-generation'

export { generatedImageItem, rolloutGeneratedImage, type GeneratedImageItem } from './image-generation'

const maxImageBytes = 8 * 1024 * 1024
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
type Output = GeneratedImageItem['outputs'][number]

// Adapted from Orca codex-image-item-translation.ts and avatar-image-agent-run.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). The child environment determines
// Codex home. Never use a savedPath from the model as a generic file reader.
function savedImage(home: string, threadId: string, path: string) {
  if (!localToolsAvailable || !isAbsolute(home) || !uuid.test(threadId)) return
  const file = basename(path)
  if (!/^[\w-]{1,200}\.(?:png|jpe?g|webp)$/i.test(file)) return
  if (path !== join(home, 'generated_images', threadId, file)) return
  const fd = openSync(path, readFlags)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > maxImageBytes) return
    const bytes = Buffer.alloc(stat.size)
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) return
      offset += n
    }
    const after = fstatSync(fd)
    if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1) return
    return bytes.toString('base64')
  } finally {
    closeSync(fd)
  }
}

function generatedImage(result: unknown) {
  if (typeof result !== 'string' || !result || result.length > Math.ceil(maxImageBytes / 3) * 4 + 32) return
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(result)) return parseImageDataUrl(result)
  if (result.startsWith('iVBORw0KGgo')) return parseImagePart(result, 'image/png')
  if (result.startsWith('/9j/')) return parseImagePart(result, 'image/jpeg')
  if (result.startsWith('UklGR')) return parseImagePart(result, 'image/webp')
}

function readOutput(output: Output, home: string, threadId: string) {
  try {
    return generatedImage(output.result) ??
      (output.savedPath ? generatedImage(savedImage(home, threadId, output.savedPath)) : undefined)
  } catch {
    // A missing generated file must not prevent another result from being read.
    return undefined
  }
}

export function readGeneratedImages(item: GeneratedImageItem, home: string, threadId: string): StructuredImage[] {
  if (item.state !== 'completed') return []
  const images: StructuredImage[] = []
  let remaining = 48 * 1024 * 1024
  for (const output of item.outputs.slice(0, 24)) {
    const image = readOutput(output, home, threadId)
    if (!image) continue
    const size = Buffer.byteLength(image.data, 'base64')
    if (size > remaining || size > maxImageBytes) continue
    remaining -= size
    images.push(image)
  }
  return images
}

// Only an exact thread file supplied by thread/start or thread/resume can
// supply events. Never scan a directory or guess from nearby timestamps.
function rolloutSource(home: string, threadId: string, path: string | null, fresh: boolean) {
  if (!localToolsAvailable || !isAbsolute(home) || !uuid.test(threadId) || !path) return
  const prefix = join(home, 'sessions') + '/'
  const suffix = path.slice(prefix.length)
  if (!path.startsWith(prefix) || !suffix.endsWith('-' + threadId + '.jsonl')) return
  if (!/^\d{4}\/\d{2}\/\d{2}\/rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[\da-f-]{36}\.jsonl$/i.test(suffix))
    return
  try {
    const fd = openSync(path, readFlags)
    try {
      const before = fstatSync(fd, { bigint: true })
      if (before.isFile() && before.nlink === 1n) return { path, before }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    // A new thread may create its file only after the first turn starts.
    if (fresh && readRecord(error).code === 'ENOENT') return { path, before: undefined }
  }
}

function imageReader(
  source: { path: string; before?: BigIntStats },
  threadId: string,
  turnId: string,
  signal: AbortSignal,
  accept: (item: GeneratedImageItem) => void,
) {
  let before = source.before
  let offset = before?.size ?? 0n
  let requested = false
  const limit = offset + 64n * 1024n * 1024n
  const framer = createIncrementalNdjsonFramer(
    (row) => {
      const item = rolloutGeneratedImage(row, turnId, threadId)
      if (item) accept(item)
      else if (isRolloutImageRequest(row, turnId, threadId)) requested = true
    },
    () => {},
    {
      acceptLine: (line) => line.includes(turnId) && !line.includes('"custom_tool_call_output"') &&
        (line.includes('"custom_tool_call"') || line.includes('"image_generation_call"') ||
          line.includes('"image_gen.generation"') || line.includes('"ImageGeneration"') ||
          line.includes('"imageGeneration"')),
    },
  )
  return async () => {
    if (signal.aborted || offset >= limit) return
    requested = false
    const handle = await open(source.path, readFlags)
    try {
      const after = await handle.stat({ bigint: true })
      before ??= after
      if (!after.isFile() || after.nlink !== 1n || after.dev !== before.dev || after.ino !== before.ino ||
        after.birthtimeNs !== before.birthtimeNs || after.size <= offset || after.size > limit ||
        after.size > Number.MAX_SAFE_INTEGER) return
      // Keep one framer across reads: polling may catch a partially written line.
      const stream = handle.createReadStream({
        start: Number(offset), end: Number(after.size) - 1, signal, autoClose: false, encoding: 'utf8',
      })
      for await (const chunk of stream) framer.feed(chunk)
      offset = after.size
      return requested
    } finally {
      await handle.close()
    }
  }
}

export function codexImages(
  turn: AgentTurn,
  threadId = '',
  env?: Record<string, string>,
  rollout?: string | null,
) {
  const home = env?.CODEX_HOME ?? join(env?.HOME ?? homedir(), '.codex')
  const source = turn.recordImages && (!turn.nativeId || turn.nativeId === threadId) && !turn.task.compact
    ? rolloutSource(home, threadId, rollout ?? null, turn.nativeId === undefined)
    : undefined
  const seen = new Set<string>()
  const activities = new Map<string, AgentActivity>()
  const deferred = new Map<string, { itemId: string; index: number }>()
  let captures = 0
  let stopped = false
  let placeholder: AgentActivity | undefined

  function capture(item: Output & { id: string }, index = 0) {
    if (stopped || turn.signal.aborted || captures >= 24 || (!turn.recordImages && !turn.recordImagePath)) return
    const key = index + ':' + item.id
    if (!item.id || item.id.length > 512 || seen.has(key)) return
    if (item.fileId && deferred.size < 24) deferred.set(key, { itemId: item.id, index })
    try {
      const path = item.savedPath
      const image = readOutput(item, home, threadId)
      if (image && turn.recordImages) {
        turn.recordImages([image], 'generated')
      } else if (path && turn.recordImagePath && imageOutputPath(turn.root, path)) {
        turn.recordImagePath(path, 'generated')
      } else return
      captures++
      seen.add(key)
      deferred.delete(key)
    } catch {
      // A missing preview must never stop a successful model turn.
    }
  }

  function observe(item: GeneratedImageItem) {
    if (stopped || turn.signal.aborted || turn.task.compact) return
    // exec call IDs and Extension IDs are unrelated. Transfer the single
    // provisional row to the first real item without counting another job.
    if (placeholder) {
      activities.set(item.id, {
        ...placeholder,
        ...(item.startedAt && { startedAt: item.startedAt }),
        ...(item.imageCount && { imageCount: item.imageCount }),
      })
      placeholder = undefined
    }
    const prior = activities.get(item.id)
    if (!prior && activities.size >= 128) return
    // The same call may arrive on the app-server, raw and rollout streams.
    // A later copy can supply missing bytes, never a second terminal event.
    if (!prior || (prior.state === 'running' && item.state !== 'running')) {
      const startedAt = item.startedAt ?? prior?.startedAt ?? (item.state === 'running' ? Date.now() : undefined)
      const finishedAt = item.state === 'running' ? undefined : item.finishedAt ?? Date.now()
      const imageCount = item.imageCount ?? prior?.imageCount
      const activity: AgentActivity = {
        id: prior?.id ?? 'ig' + (activities.size + 1),
        action: 'image-generation',
        state: item.state,
        ...(startedAt && (!finishedAt || startedAt <= finishedAt) && { startedAt }),
        ...(finishedAt && { finishedAt }),
        ...(imageCount && { imageCount }),
      }
      activities.set(item.id, activity)
      const title = {
        running: '正在生成图片',
        completed: '图片生成完成',
        cancelled: '图片生成已取消',
        failed: '图片生成失败',
      }[item.state]
      turn.emit('progress', title, activity)
    }
    if (item.state === 'completed' && activities.get(item.id)?.state === 'completed')
      item.outputs.forEach((output, index) => capture({ id: item.id, ...output }, index))
  }

  let timer: NodeJS.Timeout | undefined
  let pending: Promise<void> | undefined
  let read: (() => Promise<boolean | undefined>) | undefined
  function begin(turnId: string) {
    if (!source || read || stopped || turn.signal.aborted) return
    read = imageReader(source, threadId, turnId, turn.signal, observe)
    // Some Codex versions publish extension events only in the rollout.
    timer = setInterval(() => {
      if (pending || !read || turn.signal.aborted || stopped) return
      pending = read()
        .then((requested) => {
          // Prefer all structured events in the same batch. No synthetic
          // progress on final catch-up, after cancellation or during recovery.
          if (!requested || !timer || stopped || turn.signal.aborted || placeholder || activities.size) return
          placeholder = { id: 'ig1', action: 'image-generation', state: 'running', startedAt: Date.now() }
          turn.emit('progress', '正在生成图片', placeholder)
        })
        .catch(() => {})
        .finally(() => { pending = undefined })
    }, 1000)
    timer.unref()
  }

  function stop() {
    stopped = true
    clearInterval(timer)
  }

  async function finish(rpc: JSONRPCClient, turnId: string) {
    clearInterval(timer)
    timer = undefined
    if (!turn.recordImages || turn.signal.aborted) return
    if (source) {
      await pending
      read ??= imageReader(source, threadId, turnId, turn.signal, observe)
      await read().catch(() => {})
    }
    if (placeholder && !turn.signal.aborted && !stopped) {
      turn.emit('progress', '未收到生成图片', { ...placeholder, state: 'failed', finishedAt: Date.now() })
      placeholder = undefined
    }
    // Only request a generated item index backed by an explicit fileId.
    await Promise.all(
      [...deferred.values()].map(async ({ itemId, index }) => {
        if (turn.signal.aborted) return
        try {
          const response = await rpc.timeout(2000).request('thread/images/read', {
            threadId,
            turnId,
            itemId,
            index,
          })
          const result = readRecord(response).result
          if (typeof result === 'string') capture({ id: itemId, result }, index)
        } catch {
          // Older app servers do not implement thread/images/read.
        }
      }),
    )
  }

  return { capture, observe, begin, finish, stop, rolloutPath: source?.path }
}
