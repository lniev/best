import { lstatSync } from 'node:fs'
import { opendir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReviewResult } from '@best/contracts'
import { directory, requireTool, type Access } from '../projects/access'
import { allowed, conflict, snapshot } from './files'

type Tree = Extract<ReviewResult, { op: 'tree' }>

// Orca 1.4.214 shared/file-listing/file-name-sort.ts (MIT).
const byName = new Intl.Collator('en', { numeric: true })

function compare(a: Tree['entries'][number], b: Tree['entries'][number]) {
  if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
  return byName.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
}

export function reviewable(path: string) {
  return (
    allowed(path) &&
    !path.includes('\ufffd') &&
    path.split('/').every((part) => part.length <= 255) &&
    !/(^|\/)(?:passwords?|tokens?|api[_-]?keys?|auth)\.(?:env|json|txt|ya?ml)$/i.test(path)
  )
}

export async function listDirectory(project: Access, path: string, signal: AbortSignal): Promise<Tree> {
  requireTool(!path || reviewable(path), '只能展开已授权项目中的普通目录')
  const root = join(project.root, path)
  const original = directory(root)
  const entries: Tree['entries'] = []
  let scanned = 0
  let truncated = false
  // Bound the scan itself, including ignored entries. Never follow symlinks.
  for await (const entry of await opendir(root)) {
    signal.throwIfAborted()
    if (++scanned > 10000 || entries.length >= 2000) {
      truncated = true
      break
    }
    const name = entry.name
    if (name.length > 255 || !reviewable(path ? path + '/' + name : name)) continue
    if (entry.isDirectory()) entries.push({ name, kind: 'directory' })
    else if (entry.isFile()) {
      const stat = lstatSync(join(root, name), { throwIfNoEntry: false })
      if (stat?.isFile() && stat.nlink === 1) entries.push({ name, kind: 'file' })
    }
  }
  project.current()
  requireTool(directory(root) === original, conflict)
  return { op: 'tree', entries: entries.sort(compare), truncated }
}

export function previewFile(project: Access, path: string) {
  requireTool(reviewable(path), '仅支持项目内普通文件，不能预览凭据、隐藏文件或链接')
  const file = snapshot(project, path, 'preview')
  requireTool(file, '文件不存在，请刷新文件树')
  return file.text
}
