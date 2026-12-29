import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { AgentTurn } from '@best/agent-core'
import type { JSONRPCClient } from 'json-rpc-2.0'
import { localToolsAvailable, readFlags } from '../../../projects/access'
import { imageOutputPath } from '../../../filesystem/task-images'
import { parseImageDataUrl, parseImagePart } from '../image-recording'
import { readRecord, readString } from './orca/item-fields'
import { createIncrementalNdjsonFramer } from './orca/json-stream/main-process-ndjson-framer'

const maxImageBytes = 8 * 1024 * 1024
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
type Item = Record<string, unknown>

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

// Codex 0.180 excludes raw events on thread/resume. Remember only the position
// in the existing, exact thread file, before sending the new prompt. No directory
// enumeration, old-turn reads or recovery based on approximate timestamps.
function resumeOffset(home: string, threadId: string, path: string | null) {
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
      if (before.isFile() && before.nlink === 1n && before.size > 0n) return { path, before }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Optional fallback. A missing or unsupported rollout cannot fail a turn.
  }
}

async function readAppendedImages(
  source: NonNullable<ReturnType<typeof resumeOffset>>,
  turnId: string,
  signal: AbortSignal,
  accept: (item: Item) => void,
) {
  const { path, before } = source
  const handle = await open(path, readFlags)
  try {
    const after = await handle.stat({ bigint: true })
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== before.dev ||
      after.ino !== before.ino ||
      after.birthtimeNs !== before.birthtimeNs ||
      after.size <= before.size ||
      after.size - before.size > 64n * 1024n * 1024n ||
      after.size > Number.MAX_SAFE_INTEGER
    )
      return
    const framer = createIncrementalNdjsonFramer(
      (line) => {
        const row = readRecord(line)
        const item = readRecord(row.payload)
        if (row.type !== 'response_item' || item.type !== 'image_generation_call') return
        if (readRecord(item.internal_chat_message_metadata_passthrough).turn_id !== turnId) return
        if (item.status === 'completed' && !item.failure) accept({ id: item.id, result: item.result })
      },
      () => {},
      {
        acceptLine: (line) => line.includes('"image_generation_call"') && line.includes(turnId),
      },
    )
    const stream = handle.createReadStream({
      start: Number(before.size),
      end: Number(after.size) - 1,
      signal,
      autoClose: false,
      encoding: 'utf8',
    })
    for await (const chunk of stream) framer.feed(chunk)
  } finally {
    await handle.close()
  }
}

export function codexImages(
  turn: AgentTurn,
  threadId = '',
  env?: Record<string, string>,
  rollout?: string | null,
) {
  const home = env?.CODEX_HOME ?? join(env?.HOME ?? homedir(), '.codex')
  const source =
    turn.recordImages && turn.nativeId === threadId && !turn.task.compact
      ? resumeOffset(home, threadId, rollout ?? null)
      : undefined
  const seen = new Set<string>()
  const deferred = new Set<string>()
  let captures = 0

  function capture(item: Item) {
    if (turn.signal.aborted || captures >= 24 || (!turn.recordImages && !turn.recordImagePath)) return
    const id = readString(item, 'id')
    if (id && (id.length > 512 || seen.has(id))) return
    if (id && readString(item, 'fileId') && deferred.size < 24) deferred.add(id)
    try {
      const path = readString(item, 'savedPath')
      if (path && path.length > 4096) return
      const image = generatedImage(item.result) ?? (path && generatedImage(savedImage(home, threadId, path)))
      if (image && turn.recordImages) {
        turn.recordImages([image], 'generated')
      } else if (path && turn.recordImagePath && imageOutputPath(turn.root, path)) {
        turn.recordImagePath(path, 'generated')
      } else return
      captures++
      if (id) {
        seen.add(id)
        deferred.delete(id)
      }
    } catch {
      // A missing preview must never stop a successful model turn.
    }
  }

  async function finish(rpc: JSONRPCClient, turnId: string) {
    if (!turn.recordImages || turn.signal.aborted) return
    if (source && (!captures || deferred.size))
      await readAppendedImages(source, turnId, turn.signal, capture).catch(() => {})
    // Some versions persist a fileId instead of returning bytes. Only request
    // generated item index zero, and never accept a user image URL in its place.
    await Promise.all(
      [...deferred].map(async (itemId) => {
        if (turn.signal.aborted) return
        try {
          const response = await rpc.timeout(2000).request('thread/images/read', {
            threadId,
            turnId,
            itemId,
            index: 0,
          })
          capture({ id: itemId, result: readRecord(response).result })
        } catch {
          // Older app servers do not implement thread/images/read.
        }
      }),
    )
  }

  return { capture, finish }
}
