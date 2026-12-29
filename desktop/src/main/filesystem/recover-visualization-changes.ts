import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import type { LocalTask } from '@best/contracts'
import type { Access } from '../projects/access'
import { exactUpdate } from './exact-update'
import { textOnly } from './files'
import { revisionPatch } from './turn-restore'
import { isVisualizationPath, visualizationPoint } from './visualization'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function htmlPath(project: Access, value: string) {
  const raw = value.replace(/^\.\//, '').replace(/^\/(?=tmp\/|var\/)/, '/private/')
  if (raw.length > 4096 || raw.includes('//') || /(^|\/)\.{1,2}\//.test(raw)) return
  const path = isAbsolute(raw) ? relative(project.root, raw) : raw
  if (isVisualizationPath(path)) return path
}

// The caller verifies the native session and turn. Only the intersection of
// its completed FileChange records and its own answer's HTML references may
// reach disk. A historic add is display evidence, never an undo snapshot.
export function recoverVisualizationChanges(
  project: Access,
  items: readonly unknown[],
  paths: readonly string[],
): LocalTask['changes'] {
  if (items.length > 2048 || paths.length > 128) return []
  const allowed = new Set<string>()
  for (const value of paths) {
    const path = htmlPath(project, value)
    if (path) allowed.add(path)
  }
  if (!allowed.size) return []
  // A broken chain stays broken, even if another add follows it.
  const files = new Map<string, string | null>()
  const seen = new Set<string>()
  let work = 0
  for (const item of items) {
    if (!record(item) || item.type !== 'FileChange') continue
    if (!record(item.changes) || typeof item.id !== 'string' || !item.id || seen.has(item.id)) return []
    seen.add(item.id)
    for (const [name, change] of Object.entries(item.changes)) {
      if (record(change) && typeof change.move_path === 'string') {
        const destination = htmlPath(project, change.move_path)
        if (destination && allowed.has(destination)) files.set(destination, null)
      }
      const path = htmlPath(project, name)
      if (!path || !allowed.has(path)) continue
      const previous = files.get(path)
      files.set(path, null)
      if (previous === null || item.status !== 'completed' || !record(change) || change.move_path != null) continue
      if (change.type === 'add' && previous === undefined && typeof change.content === 'string') {
        work += change.content.length
        if (work > 8 * 1024 * 1024) return []
        try {
          textOnly(change.content, 'preview')
          files.set(path, change.content)
        } catch {
          // No fallback to the current file as a presumed creation.
        }
      } else if (change.type === 'update' && previous !== undefined && typeof change.unified_diff === 'string') {
        work += previous.length + change.unified_diff.length
        if (work > 8 * 1024 * 1024) return []
        files.set(path, exactUpdate(previous, change.unified_diff) ?? null)
      }
    }
  }
  const changes: LocalTask['changes'] = []
  let size = 0
  for (const [path, text] of files) {
    if (!text) continue
    try {
      const { parent, file } = visualizationPoint(project, path)
      // visualizationPoint decodes UTF-8 for display. Check the digest of the
      // original bytes too, so a stripped BOM cannot hide a different file.
      if (!file || file.text !== text || !file.version.endsWith(':' + createHash('sha256').update(text).digest('hex')))
        continue
      const diff = revisionPatch({ path, parent, before: null, after: file })
      if (size + diff.length > 1024 * 1024) continue
      size += diff.length
      changes.push({ id: randomUUID(), path, diff, undone: false, canUndo: false })
    } catch {
      // An expired grant, changed path, link or oversized patch has no proof.
    }
  }
  return changes
}
