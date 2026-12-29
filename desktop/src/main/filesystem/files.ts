import { createHash } from 'node:crypto'
import { allowedProjectComponent } from '@best/contracts'
import {
  closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { directory, identity, readFlags, requireTool, ToolError, type Access, type ToolContext } from '../projects/access'

const maxBytes = 128 * 1024
// A UTF-16 code unit takes at most three bytes when encoded as UTF-8.
const previewUnits = 512 * 1024
export const previewBytes = previewUnits * 3
export const conflict = '文件或所在目录已更改，请重新读取并审阅修改'

export function allowed(path: string) {
  return path.length <= 1024 && !/[\p{Cc}\p{Cf}\p{Cs}\\:]/u.test(path) &&
    path.split('/').every(allowedProjectComponent)
}

export function target(project: Access, path: string) {
  requireTool(allowed(path), '只允许项目内相对路径，不支持隐藏、凭据或构建目录')
  project.current()
  const absolute = join(project.root, path)
  return { absolute, parent: directory(dirname(absolute)) }
}

export function textOnly(text: string, purpose: 'tool' | 'preview' = 'tool') {
  if (purpose === 'preview') requireTool(text.length <= previewUnits, '文件过大，无法预览超过 512 Ki 字符的文本')
  else requireTool(text.length <= 32768 && Buffer.byteLength(text) <= maxBytes, '文件过大，仅支持 32768 字符以内的文本')
  requireTool(!/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(text.replace(/\r\n|[\t\n]/g, '')),
    '仅支持 UTF-8 纯文本文件')
}

export function decodeText(bytes: Uint8Array, purpose: 'tool' | 'preview') {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new ToolError('仅支持 UTF-8 纯文本文件')
  }
  textOnly(text, purpose)
  return text
}

function stamp(stat: BigIntStats, purpose: 'tool' | 'preview') {
  requireTool(stat.isFile() && stat.nlink === 1n, '只支持普通文件，不允许链接')
  if (purpose === 'preview') requireTool(stat.size <= previewBytes, '文件过大，无法预览超过 512 Ki 字符的文本')
  else requireTool(stat.size <= maxBytes, '文件超过 128 KiB')
  return [identity(stat), stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}

export type Snapshot = { text: string; version: string; mode: number }

export function snapshot(project: Access, path: string, purpose: 'tool' | 'preview' = 'tool'): Snapshot | null {
  const { absolute, parent } = target(project, path)
  const initial = lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
  if (!initial) return null
  const before = stamp(initial, purpose)
  const fd = openSync(absolute, readFlags)
  try {
    requireTool(stamp(fstatSync(fd, { bigint: true }), purpose) === before, conflict)
    const bytes = Buffer.alloc(Number(initial.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset)
      requireTool(count > 0, conflict)
      offset += count
    }
    requireTool(stamp(fstatSync(fd, { bigint: true }), purpose) === before && target(project, path).parent === parent, conflict)
    const text = decodeText(bytes, purpose)
    const digest = createHash('sha256').update(bytes).digest('hex')
    return { text, version: [parent, before, digest].join(':'), mode: Number(initial.mode & 0o777n) }
  } finally {
    closeSync(fd)
  }
}

export function recordVersion(project: Access, ctx: ToolContext, path: string, snapshot: Snapshot | null) {
  const reads = project.reads.get(ctx) ?? new Map<string, string>()
  if (snapshot) reads.set(path, snapshot.version)
  else reads.delete(path)
  project.reads.set(ctx, reads)
}

export function read(project: Access, path: string, ctx: ToolContext) {
  const file = snapshot(project, path)
  requireTool(file, '文件不存在')
  recordVersion(project, ctx, path, file)
  return file.text
}
