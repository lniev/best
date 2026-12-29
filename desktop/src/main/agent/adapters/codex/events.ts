import { basename, isAbsolute, relative } from 'node:path'
import type { AgentActivity, AgentFileEdit, AgentTurn } from '@best/agent-core'
import { agentUsageSchema } from '@best/contracts'
import { computerToolLabel } from '../computer-use'
import { parseStructuredImages, recordImagePath, recordStructuredImages } from '../image-recording'
import { codexImages } from './generated-images'
import { contextWindow, tokenCount } from '../usage'
import { readRecord, readString, readTextContent } from './orca/item-fields'
import { codexCollab } from './collab'

type Params = Record<string, unknown>

// Orca 1.4.214 codex-context-usage.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// last.totalTokens is context in use. total is cumulative thread consumption.
function recordUsage(turn: AgentTurn, params: Params) {
  const usage = readRecord(params.tokenUsage)
  const total = readRecord(usage.total)
  const context = contextWindow(readRecord(usage.last).totalTokens, usage.modelContextWindow)
  const parsed = agentUsageSchema.safeParse({
    input: total.inputTokens,
    output: total.outputTokens,
    total: total.totalTokens,
    cached: tokenCount(total.cachedInputTokens),
    reasoning: tokenCount(total.reasoningOutputTokens),
    ...context,
  })
  if (parsed.success) turn.usage?.(parsed.data)
  else if (context) turn.usage?.(context)
}

// Adapted from Orca codex-structured-journal-compactions.ts. Versions emitting
// both the item and the compatibility notification describe one compaction.
export function compactionEvent(method: string, params: Params) {
  if (method === 'thread/compacted') return 'done'
  if (readRecord(params.item).type !== 'contextCompaction') return
  if (method === 'item/started') return 'start'
  if (method === 'item/completed') return 'done'
}

function fileNames(turn: AgentTurn, changes: unknown) {
  if (!Array.isArray(changes)) return ''
  return changes
    .slice(0, 32)
    .flatMap((change) => {
      const path = readString(readRecord(change), 'path')
      if (!path) return []
      const name = isAbsolute(path) ? relative(turn.root, path) : path
      return [name.startsWith('..') ? basename(name) : name]
    })
    .join('、')
}

type FileHint = Omit<AgentFileEdit, 'id' | 'phase'>

// Orca 1.4.214 native-chat-edit-normalize.ts, native-chat-edit-patch-files.ts
// and codex-file-change-patch.ts (MIT). Codex sends *contents* on add/delete,
// including empty files. Only an update carries hunks and optional move prose.
function codexFileHints(changes: unknown): FileHint[] {
  if (!Array.isArray(changes)) return []
  return changes.flatMap((entry): FileHint[] => {
    const change = readRecord(entry)
    const path = readString(change, 'path')
    if (!path) return []
    const kind = readRecord(change.kind)
    const type = readString(kind, 'type') ?? readString(change, 'kind')
    const diff = typeof change.diff === 'string' ? change.diff : undefined
    if (type === 'add') return [{ path, before: null, ...(diff !== undefined && { after: diff }) }]
    if (type === 'delete') return [{ path, after: null, ...(diff !== undefined && { before: diff }) }]
    const move =
      readString(kind, 'move_path') ?? readString(kind, 'movePath') ?? readString(change, 'movePath')
    // The hunk compares two different paths. Never apply it over the destination's prior contents.
    if (move && move !== path) return [{ path, after: null }, { path: move }]
    if (!diff) return [{ path }]
    const marker = /(?:^|\n)Moved to: (.+)$/.exec(diff)
    return [{ path, patch: marker ? diff.slice(0, marker.index) : diff }]
  })
}

// Adapted from Orca's codex-command-action-class.ts. Keep the original shell
// command for details and classify only a single unambiguous action class.
function commandAction(item: Params): AgentActivity['action'] {
  if (!Array.isArray(item.commandActions)) return 'command'
  const types = new Set(item.commandActions.map((action) => readRecord(action).type))
  if (types.size === 1) {
    if (types.has('read')) return 'read'
    if (types.has('search')) return 'search'
    if (types.has('listFiles')) return 'list'
  }
  return 'command'
}

function resultState(item: Params): AgentActivity['state'] {
  if (
    typeof item.status === 'string' &&
    ['declined', 'cancelled', 'canceled', 'interrupted'].includes(item.status)
  )
    return 'cancelled'
  if (
    item.status === 'failed' ||
    (Number.isSafeInteger(item.exitCode) && item.exitCode !== 0) ||
    item.success === false ||
    item.error != null ||
    readRecord(item.result).isError === true
  )
    return 'failed'
  return 'completed'
}

// The caller has already matched the live thread and turn. Only structured
// public summary fields are read. Never forward raw reasoning content/deltas.
export function codexEvents(
  turn: AgentTurn,
  images = codexImages(turn),
  collab = codexCollab(turn),
) {
  const answers = new Set<string>()
  const outputs = new Set<string>()
  const commands = new Set<string>()
  const summaries = new Map<string, number>()
  const activities = new Map<string, AgentActivity>()
  const edits = new Map<string, Map<string, FileHint>>()
  const finished = new Set<string>()
  let sequence = 0
  function activityFor(itemId: string, action: AgentActivity['action']): AgentActivity {
    let activity = activities.get(itemId)
    if (!activity) {
      activity = { id: 'c' + ++sequence, action, state: 'running' }
      activities.set(itemId, activity)
    }
    return activity
  }

  // A final item may contain only status. Remember the latest structured
  // patch per file, and take the pre-edit snapshot just once alongside it.
  function fileChanges(activity: AgentActivity, changes: unknown, phase: AgentFileEdit['phase']) {
    if (!turn.fileEdit) return
    const { id } = activity
    const files = edits.get(id) ?? new Map<string, FileHint>()
    for (const hint of codexFileHints(changes)) {
      if (phase === 'start' && !files.has(hint.path)) turn.fileEdit({ ...hint, id, phase })
      files.set(hint.path, { ...files.get(hint.path), ...hint })
    }
    if (phase === 'start') edits.set(id, files)
    else {
      edits.delete(id)
      for (const hint of files.values()) turn.fileEdit({ ...hint, id, phase })
    }
  }
  let compactId: string | undefined
  let compacted = false
  let previousDiff: string | undefined
  return (method: string, params: Params) => {
    if (method === 'thread/tokenUsage/updated') return recordUsage(turn, params)
    const compaction = compactionEvent(method, params)
    if (compaction) {
      if (compaction === 'start' && !compactId) {
        compacted = false
        compactId = 'c' + ++sequence
        turn.emit('compact', '正在压缩上下文', { id: compactId, action: 'compact', state: 'running' })
      } else if (compaction === 'done' && !compacted) {
        compacted = true
        turn.emit('compact', '上下文已压缩', {
          id: compactId ?? 'c' + ++sequence,
          action: 'compact',
          state: 'completed',
        })
        compactId = undefined
      }
      return
    }
    const id = readString(params, 'itemId')
    if (id && (method === 'item/fileChange/patchUpdated' || method === 'item/fileChange/requestApproval')) {
      if (!finished.has(id) && Array.isArray(params.changes))
        fileChanges(activityFor(id, 'edit'), params.changes, 'start')
      return
    }
    const delta = readString(params, 'delta')
    if (id && delta) {
      if (method === 'item/agentMessage/delta') {
        answers.add(id)
        turn.emit('answer', delta)
      } else if (method === 'item/commandExecution/outputDelta' && !finished.has(id)) {
        outputs.add(id)
        turn.emit('output', delta, activityFor(id, 'command'))
      } else if (method === 'item/reasoning/summaryTextDelta') {
        const index = typeof params.summaryIndex === 'number' ? params.summaryIndex : 0
        const prior = summaries.get(id)
        turn.emit('summary', (prior !== undefined && prior !== index ? '\n' : '') + delta)
        summaries.set(id, index)
      }
      return
    }
    if (method === 'turn/diff/updated') {
      const diff = params.diff
      if (typeof diff === 'string' && diff !== previousDiff) {
        const initiallyEmpty = previousDiff === undefined && !diff
        previousDiff = diff
        turn.turnDiff?.(diff)
        if (initiallyEmpty) return
        // Each update is a full snapshot, not a new file operation.
        const activity: AgentActivity = { id: 'diff', action: 'diff', state: 'completed' }
        turn.emit('file', diff ? '本轮文件差异' : '本轮已无文件差异', activity)
        if (diff) turn.emit('output', diff, activity)
      }
      return
    }
    if (method === 'rawResponseItem/completed') {
      const item = readRecord(params.item)
      if (item.type === 'image_generation_call' && item.status === 'completed' && !item.failure)
        images.capture({ id: item.id, result: item.result })
      return
    }
    if (method !== 'item/started' && method !== 'item/completed') return
    const complete = method === 'item/completed'
    const item = readRecord(params.item)
    const itemId = readString(item, 'id')
    if (!itemId || finished.has(itemId)) return
    if (complete) finished.add(itemId)
    if (collab.parent(method, item)) return
    if (item.type === 'agentMessage' && complete && !answers.has(itemId)) {
      const text = readTextContent(item, 'text')
      if (text) turn.emit('answer', text)
    } else if (item.type === 'reasoning' && complete && !summaries.has(itemId)) {
      const summary = Array.isArray(item.summary)
        ? item.summary.filter((v) => typeof v === 'string').join('\n')
        : readString(item, 'summary')
      if (summary) turn.emit('summary', summary)
    } else if (item.type === 'commandExecution') {
      const activity = activityFor(itemId, commandAction(item))
      const command = readString(item, 'command')
      if (command && !commands.has(itemId)) {
        commands.add(itemId)
        turn.emit('command', command, activity)
      }
      if (!complete) return
      const output = readString(item, 'aggregatedOutput')
      if (output && !outputs.has(itemId)) turn.emit('output', output, activity)
      const state = resultState(item)
      const status =
        item.status === 'declined'
          ? '命令未获授权'
          : Number.isSafeInteger(item.exitCode)
            ? '退出码 ' + item.exitCode
            : state === 'failed'
              ? '命令执行失败'
              : state === 'cancelled'
                ? '命令已取消'
                : '命令执行完成'
      turn.emit('progress', status, { ...activity, state })
    } else if (item.type === 'fileChange') {
      const activity = activityFor(itemId, 'edit')
      const state = complete ? resultState(item) : 'running'
      fileChanges(activity, item.changes, !complete ? 'start' : state === 'completed' ? 'done' : 'failed')
      const names = fileNames(turn, item.changes)
      const action = !complete
        ? '正在修改文件'
        : state === 'completed'
          ? '已修改文件'
          : state === 'failed'
            ? '文件修改失败'
            : item.status === 'declined'
              ? '文件修改未获授权'
              : '文件修改已取消'
      turn.emit('file', names ? action + ' · ' + names : action, { ...activity, state })
    } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall' || item.type === 'webSearch') {
      // Never forward tool arguments, search queries, or raw server replies.
      const search = item.type === 'webSearch'
      const activity = activityFor(itemId, search ? 'search' : 'tool')
      const name = !search && readString(item, 'tool')
      const cuaLabel = item.type === 'mcpToolCall' && name ? computerToolLabel(name) : undefined
      if (complete && !search && resultState(item) === 'completed') {
        try {
          // Real dynamicToolCall items may carry contentItems directly; never arguments.
          const source = item.type === 'dynamicToolCall' && item.result == null
            ? item.contentItems
            : item.result
          recordStructuredImages(turn, parseStructuredImages(source))
        } catch {
          // Never break ordinary tool events when image parsing fails.
        }
      }
      const label = cuaLabel ?? (search ? '搜索网页' : item.type === 'mcpToolCall' ? 'MCP 工具' : '使用工具')
      const title = cuaLabel
        ? cuaLabel
        : name && /^[\w.-]{1,128}$/.test(name)
          ? label + ' · ' + name
          : label
      turn.emit('progress', title, { ...activity, state: complete ? resultState(item) : 'running' })
    } else if (item.type === 'imageGeneration') {
      const activity = activityFor(itemId, 'tool')
      const state = !complete
        ? 'running'
        : resultState(item) === 'cancelled'
          ? 'cancelled'
          : item.status === 'completed' && !item.failure && resultState(item) === 'completed'
            ? 'completed'
            : 'failed'
      if (state === 'completed') images.capture(item)
      const label = {
        running: '正在生成图片',
        completed: '图片生成完成',
        cancelled: '图片生成已取消',
        failed: '图片生成失败',
      }[state]
      turn.emit('progress', label, { ...activity, state })
    } else if (item.type === 'imageView') {
      const activity = activityFor(itemId, 'read')
      const state = complete ? resultState(item) : 'running'
      if (complete && state === 'completed') {
        const path = readString(item, 'path')
        recordImagePath(turn, path)
      }
      const label = complete
        ? state === 'completed'
          ? '已查看图像'
          : state === 'failed'
            ? '图像查看失败'
            : '图像查看已取消'
        : '正在查看图像'
      turn.emit('progress', label, { ...activity, state })
    }
  }
}
