import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { types } from 'node:util'
import { z } from 'zod'
import type { ExecutionImageVariant } from '@best/contracts'
import { AgentError, ensure } from '../agent/errors'
import type { openPrivateProfile } from './private-profile'
import { transaction } from './sqlite'

const prefix = 'im:'
const uuid = z.uuid()
const maxOriginal = 8 * 1024 * 1024
const maxThumbnail = 512 * 1024
const maxImages = 256 * 1024 * 1024
const recordOverhead = 28
const invalid = () => new AgentError('执行截图无效')
export const imagePrefix = (taskId: string, id: string) =>
  prefix + createHash('sha256').update(JSON.stringify([taskId, id])).digest('hex')
const imageRow = (taskId: string, id: string, variant: ExecutionImageVariant) =>
  imagePrefix(taskId, id) + (variant === 'thumbnail' ? ':t' : ':o')
const mediaRow = /^im:[0-9a-f]{64}:[to]$/

export function openExecutionImages(
  db: DatabaseSync,
  profile: ReturnType<typeof openPrivateProfile>,
) {
  const { key } = profile
  const aad = (row: string) => Buffer.from(profile.owner + '/2/' + row)
  function seal(row: string, bytes: Uint8Array) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad(row))
    return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
  }
  const insert = db.prepare('INSERT INTO records(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING')
  const remove = db.prepare('DELETE FROM records WHERE id=?')
  // Distinguish an uncached image from a malformed row without fetching an oversized blob.
  const select = db.prepare('SELECT CASE WHEN length(body) BETWEEN 29 AND ? THEN body END AS body FROM records WHERE id=?')
  const sum = db.prepare("SELECT coalesce(sum(length(body)),0) AS size FROM records WHERE id GLOB 'im:*'")

  function read(taskId: string, id: string, variant: ExecutionImageVariant): Uint8Array | undefined {
    if (!uuid.safeParse(taskId).success || !uuid.safeParse(id).success) return undefined
    if (variant !== 'thumbnail' && variant !== 'original') return undefined
    const row = imageRow(taskId, id, variant)
    const stored = select.get((variant === 'thumbnail' ? maxThumbnail : maxOriginal) + recordOverhead, row)
    if (!stored) return undefined
    const data = stored.body
    ensure(types.isUint8Array(data))
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    cipher.setAAD(aad(row))
    cipher.setAuthTag(data.subarray(-16))
    return new Uint8Array(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]))
  }

  function prune(keep: Set<string>) {
    const rows = db.prepare("SELECT id FROM records WHERE id GLOB 'im:*'").all()
    for (const { id } of rows) {
      const row = String(id)
      if (mediaRow.test(row) && !keep.has(row.slice(0, -2))) remove.run(row)
    }
  }
  function drop(prefix: string) {
    remove.run(prefix + ':o')
    remove.run(prefix + ':t')
  }

  // A batch uses the caller's transaction and accounts for the existing
  // catalog once, even when importing many history rows.
  function beginBatch() {
    ensure(db.isTransaction)
    let used = Number(sum.get()?.size)
    return (taskId: string, id: string, original: Uint8Array, thumbnail: Uint8Array) => {
      if (!uuid.safeParse(taskId).success || !uuid.safeParse(id).success) throw invalid()
      if (!types.isUint8Array(original) || !types.isUint8Array(thumbnail)) throw invalid()
      if (!original.byteLength || original.byteLength > maxOriginal) throw invalid()
      if (!thumbnail.byteLength || thumbnail.byteLength > maxThumbnail) throw invalid()
      const base = imagePrefix(taskId, id)
      const thumbRow = base + ':t'
      const origRow = base + ':o'
      const required = original.byteLength + thumbnail.byteLength + 2 * recordOverhead
      ensure(used + required <= maxImages, '本机执行截图存储空间不足')
      const bodies = [seal(thumbRow, thumbnail), seal(origRow, original)]
      ensure(
        insert.run(thumbRow, bodies[0]).changes === 1 && insert.run(origRow, bodies[1]).changes === 1,
        '执行截图已存在',
      )
      used += required
    }
  }

  function save(taskId: string, id: string, original: Uint8Array, thumbnail: Uint8Array) {
    transaction(db, profile, 'write', () => beginBatch()(taskId, id, original, thumbnail))
  }

  return { read, save, beginBatch, prune, drop }
}
