// Collects only structured images actually returned by agent tools.
// Never scans files, never downloads remote URLs, and never logs image data.
import type { AgentTurn } from '@best/agent-core'

export type StructuredImage = { data: string; mimeType: string }

const MAX_IMAGES = 24
// Decoded base64 size must not exceed 12 MiB (4/3 expansion plus padding).
const MAX_BASE64_LENGTH = 16 * 1024 * 1024
const dataUrlPattern = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i
const pureBase64Pattern = /^[A-Za-z0-9+/]+={0,2}$/

function base64Payload(value: string): string | undefined {
  if (!value || value.length > MAX_BASE64_LENGTH) return undefined
  if (value.length % 4 !== 0 || !pureBase64Pattern.test(value)) return undefined
  try {
    return Buffer.from(value, 'base64').toString('base64') === value ? value : undefined
  } catch {
    return undefined
  }
}

/** Parses a structured image part with raw base64 data and a mime type. */
export function parseImagePart(data: unknown, mimeType: unknown): StructuredImage | undefined {
  if (typeof data !== 'string' || typeof mimeType !== 'string') return undefined
  if (!/^image\/[a-z0-9.+-]+$/i.test(mimeType)) return undefined
  const payload = base64Payload(data)
  return payload ? { data: payload, mimeType } : undefined
}

/** Parses only a local base64 data:image URL (never a remote URL). */
export function parseImageDataUrl(value: unknown): StructuredImage | undefined {
  if (typeof value !== 'string') return undefined
  const match = dataUrlPattern.exec(value)
  if (!match) return undefined
  const payload = base64Payload(match[2])
  return payload ? { data: payload, mimeType: match[1] } : undefined
}

function parseStructuredPart(part: unknown): StructuredImage | undefined {
  if (typeof part !== 'object' || part === null || Array.isArray(part)) return undefined
  const record = part as Record<string, unknown>
  if (record.type === 'image' || record.type === 'image_url') {
    const source = typeof record.source === 'object' && record.source !== null
      ? (record.source as Record<string, unknown>).data
      : record.data
    const mimeType = typeof record.mimeType === 'string'
      ? record.mimeType
      : typeof record.mime_type === 'string'
        ? record.mime_type
        : undefined
    const direct = parseImagePart(source, mimeType)
    if (direct) return direct
  }
  return parseImageDataUrl(record.dataUrl) ?? parseImageDataUrl(record.imageUrl)
}

function parseContentList(list: unknown, out: StructuredImage[], limit: number) {
  if (!Array.isArray(list)) return
  for (const item of list) {
    if (out.length >= limit) return
    if (typeof item === 'string') continue
    const parsed = parseStructuredPart(item)
    if (parsed) out.push(parsed)
  }
}

/** Reads result.content or contentItems for structured image parts only. */
export function parseStructuredImages(result: unknown, limit = MAX_IMAGES): StructuredImage[] {
  const out: StructuredImage[] = []
  if (limit <= 0) return out
  if (Array.isArray(result)) {
    parseContentList(result, out, limit)
    return out
  }
  if (typeof result === 'object' && result !== null) {
    const record = result as Record<string, unknown>
    parseContentList(record.content, out, limit)
    parseContentList(record.contentItems, out, limit)
    return out
  }
  parseContentList(result, out, limit)
  return out
}

/** Records parsed images for a turn, capped at 24 per call and respecting abort. */
export function recordStructuredImages(turn: AgentTurn, images: readonly StructuredImage[]) {
  if (!images.length || !turn.recordImages || turn.signal.aborted) return
  try {
    turn.recordImages(images.slice(0, MAX_IMAGES).map(({ data, mimeType }) => ({ data, mimeType })))
  } catch {
    // Image capture must never break ordinary event handling.
  }
}

export function recordImagePath(turn: AgentTurn, path: string | null) {
  if (!path || !turn.recordImagePath || turn.signal.aborted) return
  try {
    turn.recordImagePath(path)
  } catch {
    // Image capture must never break ordinary event handling.
  }
}
