// Independent storage for images shown by agent tool results. Bytes are
// decoded from a strict pure-base64 payload, validated against the claimed
// kind and pixel budget, and only then inspected or re-encoded; paths and
// original bytes never leave Main unless they pass those checks. Reference:
// Orca acp-tool-images (MIT, see desktop/third-party/orca-LICENSE.txt).
import { createHash } from 'node:crypto'
import { nativeImage } from 'electron'
import { imageSize } from 'image-size'
import type { AgentTurn } from '@best/agent-core'
import type { ExecutionImage } from '@best/contracts'
import { localToolsAvailable, type Access } from '../projects/access'
import { readTaskImage } from './chat-link'
import { imageOutputPath } from './task-images'

const maxImagesPerTurn = 24
const maxBytesPerTurn = 48 * 1024 * 1024
const maxOriginalBytes = 8 * 1024 * 1024
const maxThumbnailBytes = 512 * 1024
const maxThumbnailWidth = 420
const maxThumbnailHeight = 280
const maxPixels = 24_000_000
const maxPathLength = 4096
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/

type Kind = { mime: string; type: string }
const png: Kind = { mime: 'image/png', type: 'png' }
const jpeg: Kind = { mime: 'image/jpeg', type: 'jpg' }
const webp: Kind = { mime: 'image/webp', type: 'webp' }
const kinds: Record<string, Kind> = {
  'image/png': png,
  'image/jpeg': jpeg,
  'image/webp': webp,
}

function kindForMime(mime: unknown) {
  return typeof mime === 'string' ? kinds[mime.toLowerCase()] : undefined
}

function kindForPath(path: string) {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return undefined
  const extension = path.slice(dot + 1).toLowerCase()
  return extension === 'png' ? png : extension === 'webp' ? webp : /^jpe?g$/.test(extension) ? jpeg : undefined
}

// Decodes a pure-base64 payload after rejecting anything that could be a
// forged or huge string. The round trip guarantees the result re-encodes
// exactly, so padding or alphabet tricks cannot smuggle extra bytes.
function decodeBase64(data: unknown): Buffer | undefined {
  if (typeof data !== 'string' || !data.length || data.length % 4 !== 0) return undefined
  if (data.length > Math.ceil(maxOriginalBytes / 3) * 4) return undefined
  if (!base64Pattern.test(data)) return undefined
  const bytes = Buffer.from(data, 'base64')
  return bytes.toString('base64') === data ? bytes : undefined
}

// Validates the claimed bytes against the real image content. The bytes must
// already be decoded; nothing here reads the filesystem.
function checkedImage(bytes: Uint8Array, kind: Kind): Buffer | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > maxOriginalBytes) return undefined
  let type: string | undefined
  let width = 0
  let height = 0
  try {
    ;({ type, width, height } = imageSize(bytes))
  } catch {
    return undefined
  }
  if (type !== kind.type || !width || !height || width * height > maxPixels) return undefined
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

// Thumbnails are decoded from checked bytes only, never from an OS-reopened
// path, then re-encoded as PNG within the renderer budget.
function thumbnailFor(bytes: Buffer, kind: Kind): Buffer | undefined {
  // WebP is not decodable by Electron's nativeImage on every platform: an
  // empty thumbnail is the explicit marker for the storage worker to generate
  // it with sharp. PNG/JPEG keep the native path.
  if (kind === webp) return Buffer.alloc(0)
  try {
    const image = nativeImage.createFromBuffer(bytes)
    if (!image.isEmpty()) {
      const { width, height } = image.getSize()
      if (width > 0 && height > 0) {
        const scale = Math.min(1, maxThumbnailWidth / width, maxThumbnailHeight / height)
        const png = image
          .resize({
            width: Math.max(1, Math.round(width * scale)),
            height: Math.max(1, Math.round(height * scale)),
          })
          .toPNG()
        if (png.byteLength > 0 && png.byteLength <= maxThumbnailBytes) return png
      }
    }
  } catch {
    // Decode failure rejects the image below.
  }
  return undefined
}

// Only validated original bytes are converted to a data URL. The result is
// re-checked by the IPC boundary against executionImageSchema.
export function executionImageData(bytes: Uint8Array): ExecutionImage {
  for (const kind of [png, jpeg, webp]) {
    const valid = checkedImage(bytes, kind)
    if (valid) return { dataUrl: 'data:' + kind.mime + ';base64,' + valid.toString('base64') }
  }
  throw new Error('无效的执行图像')
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex')
}

// Returns the project-relative image path, or undefined for anything that is
// not a real raster image inside the currently authorized project.
function projectImagePath(project: Access, path: string) {
  if (!path || path.length > maxPathLength) return undefined
  const relative = imageOutputPath(project.root, path)
  if (!relative || !kindForPath(relative)) return undefined
  return relative
}

export function createExecutionImages(
  project: Access,
  record: (original: Uint8Array, thumbnail: Uint8Array) => string | undefined,
  publish: (ids: string[], source?: 'generated') => void,
  prior: Iterable<{ id: string; original: Uint8Array; generated: boolean }> = [],
): Pick<AgentTurn, 'recordImages' | 'recordImagePath'> {
  const seen = new Map<string, { id: string; generated: boolean }>()
  let images = 0
  let bytes = 0
  for (const item of prior) {
    seen.set(digest(item.original), { id: item.id, generated: item.generated })
    images++
    bytes += item.original.byteLength
  }

  function accept(kind: Kind, image: Buffer, source?: 'generated'): string | undefined {
    const key = digest(image)
    const previous = seen.get(key)
    if (previous) {
      // A later generation event can promote an inspected image, but never
      // store it twice or demote it when another tool returns the same bytes.
      if (!source || previous.generated) return
      previous.generated = true
      return previous.id
    }
    if (images >= maxImagesPerTurn || bytes + image.byteLength > maxBytesPerTurn) return undefined
    const thumbnail = thumbnailFor(image, kind)
    // undefined means the native decode failed; an empty Buffer is the WebP
    // marker that asks the storage worker to build the thumbnail with sharp.
    if (!thumbnail) return undefined
    let id: string | undefined
    try {
      id = record(image, thumbnail)
    } catch {
      id = undefined
    }
    if (!id) return undefined
    seen.set(key, { id, generated: source === 'generated' })
    images++
    bytes += image.byteLength
    return id
  }

  function publishIds(ids: string[], source?: 'generated') {
    if (!ids.length) return
    try {
      publish(ids, source)
    } catch {
      // A failed publish must not affect the tool result.
    }
  }

  function recordImages(input: ReadonlyArray<{ data: string; mimeType: string }>, source?: 'generated') {
    const ids: string[] = []
    try {
      let processed = 0
      for (const item of input) {
        if (processed >= maxImagesPerTurn) break
        processed++
        if (typeof item !== 'object' || item === null) continue
        const kind = kindForMime(item.mimeType)
        const decoded = decodeBase64(item.data)
        if (!kind || !decoded) continue
        const image = checkedImage(decoded, kind)
        if (!image) continue
        const id = accept(kind, image, source)
        if (id) ids.push(id)
      }
    } catch {
      // Invalid input is ignored per image and must never affect the tool.
    }
    publishIds(ids, source)
  }

  function recordImagePath(path: string, source?: 'generated') {
    try {
      // Codex imageView paths are untrusted. Only a real image inside the
      // authorized project, with no links or special files, is ever read.
      if (typeof path !== 'string' || !localToolsAvailable) return
      const relative = projectImagePath(project, path)
      if (!relative) return
      const kind = kindForPath(relative)
      if (!kind) return
      let result
      try {
        result = readTaskImage(project, relative, true)
      } catch {
        return
      }
      // readTaskImage already checks type and MIME; re-validate the decoded
      // bytes so the stored image matches the kind we publish.
      if (result.kind !== 'image') return
      const encoded = 'image' in result ? result.image : undefined
      const match = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(encoded ?? '')
      if (!match) return
      const decoded = Buffer.from(match[1], 'base64')
      const image = checkedImage(decoded, kind)
      if (!image) return
      const id = accept(kind, image, source)
      if (!id) return
      publishIds([id], source)
    } catch {
      // Paths from untrusted image-view events are ignored when invalid.
    }
  }

  return { recordImages, recordImagePath }
}
