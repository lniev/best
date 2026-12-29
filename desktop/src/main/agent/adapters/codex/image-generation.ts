import { readFirstString, readRecord, readString } from './orca/item-fields'

// Private to Main. Only the lifecycle fields may be copied to an activity.
type Output = { result?: string; savedPath?: string; fileId?: string }
export type GeneratedImageItem = {
  id: string
  state: 'running' | 'completed' | 'failed' | 'cancelled'
  startedAt?: number
  finishedAt?: number
  imageCount?: number
  outputs: Output[]
}

export function isGeneratedImageItem(value: unknown) {
  const item = readRecord(value)
  switch (readString(item, 'type')?.toLowerCase()) {
    case 'imagegeneration':
    case 'image_generation_call':
      return true
    case 'extension':
      return item.kind === 'image_gen.generation'
    default:
      return false
  }
}

function epoch(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
    ? value
    : undefined
}

function output(value: unknown): Output {
  if (typeof value === 'string') return { result: value }
  const item = readRecord(value)
  if (
    item.failure || item.error || item.success === false ||
    (item.status != null && readString(item, 'status')?.toLowerCase() !== 'completed')
  ) return {}
  const result = readString(item, 'result')
  const savedPath = readFirstString(item, ['savedPath', 'saved_path'])
  const fileId = readFirstString(item, ['fileId', 'file_id'])
  return {
    ...(result && { result }),
    ...(savedPath && savedPath.length <= 4096 && { savedPath }),
    ...(fileId && fileId.length <= 512 && { fileId }),
  }
}

export function generatedImageItem(
  value: unknown,
  phase: 'started' | 'completed' = 'completed',
  envelope?: unknown,
): GeneratedImageItem | undefined {
  if (!isGeneratedImageItem(value)) return
  const item = readRecord(value)
  const id = readFirstString(item, ['id', 'generationId'])
  if (!id?.trim() || id.length > 512) return
  const frame = readRecord(envelope)
  const meta = readRecord(item.internal_chat_message_metadata_passthrough)
  const thread = readRecord(frame.thread).id ?? frame.threadId ?? frame.thread_id
  const turn = readRecord(frame.turn).id ?? frame.turnId ?? frame.turn_id
  for (const record of [frame, item, meta]) {
    if (thread && [record.threadId, record.thread_id].some((v) => v != null && v !== thread)) return
    if (turn && [record.turnId, record.turn_id].some((v) => v != null && v !== turn)) return
  }
  const status = readString(item, 'status')?.toLowerCase()
  let state: GeneratedImageItem['state']
  if (status && ['cancelled', 'canceled', 'interrupted', 'declined'].includes(status)) state = 'cancelled'
  else if (
    item.failure || item.error || item.success === false || readRecord(item.result).isError ||
    (Number.isSafeInteger(item.exitCode) && item.exitCode !== 0) || status === 'failed'
  ) state = 'failed'
  else if (phase === 'started') state = 'running'
  else if (status === 'completed') state = 'completed'
  else return
  const startedAt = epoch(frame.started_at_ms ?? frame.startedAtMs ?? item.startedAtMs ?? item.started_at_ms)
  const finishedAt = state !== 'running'
    ? epoch(frame.completed_at_ms ?? frame.completedAtMs ?? item.completedAtMs ?? item.completed_at_ms)
    : undefined
  // Only explicit output slots are evidence for additional images. In
  // particular, do not inspect inputImages, custom tool output or prompts.
  const slots = [item.results, item.result, item.outputs].find(Array.isArray)
  const outputs: Output[] = []
  if (state === 'completed') {
    if (!slots) outputs.push(output(item))
    else for (const slot of slots.slice(0, 24)) {
      const entry = readRecord(slot)
      outputs.push(!entry.type || entry.type === 'output_image' ? output(slot) : {})
    }
  }
  const completeList = slots && outputs.length === slots.length &&
    outputs.every((entry) => entry.result || entry.savedPath || entry.fileId)
  const count = item.imageCount ?? item.image_count ?? (completeList ? outputs.length : undefined)
  return {
    id, state, outputs,
    ...(startedAt && { startedAt }),
    ...(finishedAt && (!startedAt || finishedAt >= startedAt) && { finishedAt }),
    ...(typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= 24 && { imageCount: count }),
  }
}

// Caller checks the rollout's exact location and file identity. Even within
// that file, accept only a structured item explicitly owned by this turn.
export function rolloutGeneratedImage(
  value: unknown,
  turnId: string,
  threadId: string,
): GeneratedImageItem | undefined {
  if (!turnId || !threadId) return
  const row = readRecord(value)
  const payload = readRecord(row.payload)
  if (row.type === 'event_msg') {
    if (payload.thread_id !== threadId || payload.turn_id !== turnId) return
    if (payload.type === 'item_started') return generatedImageItem(payload.item, 'started', payload)
    if (payload.type === 'item_completed') return generatedImageItem(payload.item, 'completed', payload)
  }
  if (row.type !== 'response_item' || payload.type !== 'image_generation_call') return
  const meta = readRecord(payload.internal_chat_message_metadata_passthrough)
  if (meta.turn_id !== turnId || (meta.thread_id != null && meta.thread_id !== threadId)) return
  return generatedImageItem(payload, 'completed', { threadId, turnId })
}

// Some exec-backed generations only produce an Extension at completion.
// Test the first instruction of the call, optionally after the exec timeout
// directive. Never evaluate code, inspect arguments or use this as output.
const timeoutDirective = /^\/\/[ \t]*@exec:[ \t]*\{[ \t]*"yield_time_ms"[ \t]*:[ \t]*\d{1,9}[ \t]*\}[ \t]*\r?\n/
const directImageCall = /^(?:(?:const|let|var)\s+[$a-zA-Z_][$\w]*\s*=\s*)?await\s+tools\.image_gen__imagegen\s*\(\s*\{/

export function isRolloutImageRequest(value: unknown, turnId: string, threadId: string) {
  const row = readRecord(value)
  if (row.type !== 'response_item' || !turnId || !threadId) return false
  const call = readRecord(row.payload)
  if (
    call.type !== 'custom_tool_call' || call.name !== 'exec' || call.status !== 'completed' ||
    call.failure || call.error || call.success === false ||
    !/^ctc_[\w-]{1,500}$/.test(readString(call, 'id') ?? '') ||
    !/^call_[\w-]{1,500}$/.test(readString(call, 'call_id') ?? '') || typeof call.input !== 'string'
  ) return false
  const metadata = readRecord(call.internal_chat_message_metadata_passthrough)
  if (metadata.turn_id !== turnId) return false
  for (const record of [call, metadata]) {
    if ([record.threadId, record.thread_id].some((v) => v != null && v !== threadId)) return false
    if ([record.turnId, record.turn_id].some((v) => v != null && v !== turnId)) return false
  }
  const start = call.input.slice(0, 512).trimStart().replace(timeoutDirective, '').trimStart()
  return directImageCall.test(start)
}
