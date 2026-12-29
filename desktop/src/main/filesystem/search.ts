import { opendir } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join, relative } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import glob from 'fast-glob'
import { checkActive, directory, requireTool, type Access, type ToolContext } from '../projects/access'
import { allowed, snapshot } from './files'

// Only the fixed pattern reaches the glob parser. A query is always literal.
export async function search(project: Access, query: string, ctx: ToolContext) {
  const term = query.toLowerCase()
  const hits: string[] = []
  let entries = 0
  let bytes = 0
  let partial = false
  const inspect = async (dir: string) => {
    const list: Dirent[] = []
    if (partial) return list
    checkActive(ctx)
    project.current()
    const before = directory(dir)
    for await (const child of await opendir(dir)) {
      checkActive(ctx)
      if (++entries > 8000) {
        partial = true
        break
      }
      if ((child.isDirectory() || child.isFile()) && allowed(relative(project.root, join(dir, child.name)))) {
        list.push(child)
      }
    }
    project.current()
    requireTool(directory(dir) === before, '搜索期间目录已更改')
    return list
  }
  // fast-glob uses readdir(withFileTypes) when following symlinks is disabled.
  type Callback = (error: NodeJS.ErrnoException | null, files: Dirent[]) => void
  const readdir: glob.FileSystemAdapter['readdir'] = (dir, options, callback?: Callback) => {
    if (typeof options === 'function') return options(new Error('需要文件类型'), [])
    requireTool(callback)
    inspect(dir).then(files => callback(null, files), error => callback(error, []))
  }
  const files = await glob('**/*', {
    cwd: project.root, fs: { readdir }, followSymbolicLinks: false, deep: 20, concurrency: 2,
  })
  const ordered = files.sort((a, b) =>
    Number(b.toLowerCase().includes(term)) - Number(a.toLowerCase().includes(term)) || a.localeCompare(b),
  )
  let length = 0
  for (let index = 0; index < ordered.length; index++) {
    if (index % 16 === 0) await nextTurn()
    checkActive(ctx)
    const path = ordered[index]
    if (hits.length >= 100 || length > 12000 || index >= 1500 || bytes >= 4 * 1024 * 1024) {
      partial = true
      break
    }
    let line = path
    if (!path.toLowerCase().includes(term)) {
      try {
        const file = snapshot(project, path)
        if (!file) continue
        bytes += Buffer.byteLength(file.text)
        const position = file.text.toLowerCase().indexOf(term)
        if (position < 0) continue
        line = path + ':' + file.text.slice(0, position).split('\n').length
      } catch {
        // Skip non-text, oversized and unavailable entries. Recheck the grant
        // separately so a changed project can never produce partial results.
        project.current()
        continue
      }
    }
    hits.push(line)
    length += line.length
  }
  project.current()
  checkActive(ctx)
  if (partial) hits.push('（达到搜索上限，仅展示部分结果）')
  return hits.join('\n') || '没有匹配的文件'
}
