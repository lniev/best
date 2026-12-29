import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { directory, identity, localToolsAvailable, readFlags, requireTool, type Access } from '../projects/access'
import { reviewable } from './explorer'
import { conflict, type Snapshot } from './files'

const maxBytes = 1024 * 1024

// Only the final out/visualizations/<name>.html may bypass the build-folder
// filter. Check every other segment with the same rules as the file explorer.
export function isVisualizationPath(path: string) {
  return (
    path.length <= 1024 &&
    /\.html$/i.test(path) &&
    !/[?#]|\.app\//i.test(path) &&
    reviewable(path.replace(/(^|\/)out\/visualizations\/(?=[^/]+$)/, '$1visualizations/'))
  )
}

function stamp(stat: BigIntStats) {
  requireTool(stat.isFile() && stat.nlink === 1n, '可视化预览仅支持普通文件')
  requireTool(stat.size > 0n && stat.size <= BigInt(maxBytes), '可视化文件为空或超过 1 MiB')
  return [identity(stat), stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}

// The reference comes from a completed answer, never from a URL parameter.
// Keep the out/ exception local to this bounded read. No file:// navigation.
export function readVisualization(project: Access, href: string): string {
  const raw = href.replace(/^\.\//, '').replace(/^\/(?=tmp\/|var\/)/, '/private/')
  requireTool(!raw.includes('//') && !/(^|\/)\.{1,2}\//.test(raw))
  const path = isAbsolute(raw) ? relative(project.root, raw) : raw
  const { file } = visualizationPoint(project, path)
  requireTool(file, '可视化文件已移动或删除')
  return file.text
}

export function visualizationPoint(project: Access, path: string): { parent: string; file: Snapshot | null } {
  requireTool(localToolsAvailable && isVisualizationPath(path), '仅支持当前项目中的 HTML 可视化文件')
  project.current()
  const absolute = join(project.root, path)
  const parent = directory(dirname(absolute))
  const initial = lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
  if (!initial) return { parent, file: null }
  const before = stamp(initial)
  const fd = openSync(absolute, readFlags)
  try {
    requireTool(stamp(fstatSync(fd, { bigint: true })) === before, conflict)
    const data = Buffer.alloc(Number(initial.size))
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset)
      requireTool(count > 0, conflict)
      offset += count
    }
    project.current()
    requireTool(
      stamp(fstatSync(fd, { bigint: true })) === before &&
        directory(dirname(absolute)) === parent &&
        stamp(lstatSync(absolute, { bigint: true })) === before,
      conflict,
    )
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    requireTool(text.trim() && !text.includes('\0'), '不支持空白或二进制文件')
    const version = [parent, before, createHash('sha256').update(data).digest('hex')].join(':')
    return { parent, file: { text, version, mode: Number(initial.mode & 0o777n) } }
  } finally {
    closeSync(fd)
  }
}
