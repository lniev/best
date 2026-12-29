import { randomUUID } from 'node:crypto'
import { relative, isAbsolute } from 'node:path'
import type { LocalTask } from '@best/contracts'
import { readGeneratedImages, type GeneratedImageItem } from '../agent/adapters/codex/generated-images'
import { createExecutionImages } from '../filesystem/execution-images'
import { recoverVisualizationChanges } from '../filesystem/recover-visualization-changes'
import type { Access } from '../projects/access'
import type { Persistence } from '../storage/persistence'
import type { TaskJournal } from '../storage/task-journal'
import { previewPaths } from './codex-artifacts'

function restoreChanges(task: LocalTask, grant: Access, files: unknown[]) {
  if (!files.length) return false
  const paths = previewPaths(task)
  if (!paths.length) return false
  const rows = recoverVisualizationChanges(grant, files, paths)
  const known = new Map(task.changes.map(change => [change.path, change]))
  let changed = false
  let size = task.changes.reduce((sum, row) => sum + row.diff.length, 0)
  for (const row of rows) {
    const existing = known.get(row.path)
    if (existing?.undone || existing?.diff || existing?.canUndo) continue
    if (size + row.diff.length > 1024 * 1024) continue
    if (existing) existing.diff = row.diff
    else if (task.changes.length < 128) task.changes.push(row)
    else continue
    size += row.diff.length
    changed = true
  }
  if (!changed) return false
  // A turn-wide warning may also be about other files. Retire only the
  // original generic warning if the entire reported set has been verified.
  const verified = new Set(rows.map(row => row.path))
  if (task.changeNotice === '部分变更缺少完整的文件版本或超出预览范围，请核对项目文件。' &&
      task.changes.length === verified.size && task.changes.every(row => row.diff && verified.has(row.path)) &&
      files.every(item => {
        const changes = (item as {changes?: object}).changes
        return changes && Object.keys(changes).every(key =>
          verified.has(isAbsolute(key) ? relative(grant.root, key) : key))
      })) delete task.changeNotice
  delete task.partMessages
  return true
}

function* storedImages(task: LocalTask, store: Persistence) {
  const ids = new Map<string, boolean>()
  for (const event of task.events) for (const id of event.executionImageIds ?? []) {
    ids.set(id, !!ids.get(id) || event.text === '已生成图片')
  }
  for (const [id, generated] of ids) {
    const original = store.readExecutionImage?.(task.id, id, 'original')
    if (original) yield { id, original, generated }
  }
}

type RestoredTurn = { id: string; files: unknown[]; images: GeneratedImageItem[]; imageSections: Map<string, number> }

function restoreGenerated(
  task: LocalTask, grant: Access, journal: TaskJournal, store: Persistence,
  turn: RestoredTurn, threadId: string, home: string,
) {
  if (!turn.images.length || !store.saveExecutionImage) return false
  const steers = task.events.filter(e => e.kind === 'steer')
  const groups = new Map<number, GeneratedImageItem[]>()
  for (const item of turn.images) {
    const index = steers.length ? turn.imageSections.get(item.id) : 0
    if (index === undefined || index > steers.length) continue
    const group = groups.get(index) ?? []
    group.push(item)
    groups.set(index, group)
  }
  const ids: string[] = []
  const recorder = createExecutionImages(grant, (original, thumbnail) => {
    grant.current()
    const id = randomUUID()
    store.saveExecutionImage!(task.id, id, original, thumbnail)
    return id
  }, fresh => ids.push(...fresh), storedImages(task, store))
  const seen = new Set<string>()
  let restored = false
  for (const [index, images] of groups) {
    if (task.events.length > 2046 || task.events.reduce((n, e) => n + e.text.length, 0) > 196560) break
    ids.length = 0
    let startedAt: number | undefined
    let finishedAt: number | undefined
    for (const item of images) {
      if (seen.has(item.id) || ids.length >= 24) continue
      const inputs = readGeneratedImages(item, home, threadId)
      if (!inputs.length) continue
      seen.add(item.id)
      recorder.recordImages?.(inputs, 'generated')
      if (item.startedAt) startedAt = Math.min(startedAt ?? Infinity, item.startedAt)
      if (item.finishedAt) finishedAt = Math.max(finishedAt ?? 0, item.finishedAt)
    }
    if (!ids.length) continue
    const before = steers[index]?.seq
    const segment = task.events.slice(steers[index - 1]?.seq ?? 0, before && before - 1)
    const missing = segment.find(e =>
      (e.activity?.action === 'image-generation' && e.text === '未收到生成图片') ||
      (e.activity?.action === 'tool' && e.text === '图片生成完成' && !e.activity.subagent))
    const length = task.events.length
    if (missing || !segment.some(e => e.activity?.action === 'image-generation'))
      journal.append(task, 'progress', '图片生成完成', {
        id: missing?.activity?.id ?? 'restored-images-' + index, action: 'image-generation', state: 'completed',
        startedAt, finishedAt: finishedAt && startedAt && finishedAt < startedAt ? undefined : finishedAt,
      })
    journal.append(task, 'progress', '已生成图片', undefined, ids)
    if (before) for (const event of task.events.slice(length)) event.recoveredBefore = before
    restored = true
  }
  return restored
}

export function restoreArtifacts(
  task: LocalTask, grant: Access, journal: TaskJournal, store: Persistence,
  turn: RestoredTurn, threadId: string, home: string,
) {
  grant.current()
  const changes = restoreChanges(task, grant, turn.files)
  const images = restoreGenerated(task, grant, journal, store, turn, threadId, home)
  if (images || changes) journal.bindCodexTurn(task, turn.id)
  return images || changes
}
