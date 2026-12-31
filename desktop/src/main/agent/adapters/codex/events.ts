import { basename, isAbsolute, relative } from 'node:path'
import type { AgentActivity, AgentFileEdit, AgentTurn } from '@best/agent-core'
import { agentUsageSchema } from '@best/contracts'
import { activityTargets } from '../activity-targets'
import { commandHints, maxCommandChars } from '../command-input'
import { computerToolLabel } from '../computer-use'
import { parseStructuredImages, recordImagePath, recordStructuredImages } from '../image-recording'
import { codexImages, generatedImageItem } from './generated-images'
import { contextWindow, tokenCount } from '../usage'
import { readRecord, readString, readTextContent } from './orca/item-fields'
import { codexCollab } from './collab'
import { codexSummaries } from './summaries'

type Params = Record<string, unknown>

export function commandCall(item: Params) {
  return item.type === 'function_call' && (item.name === 'exec_command' || item.name === 'shell_command') &&
    typeof item.arguments === 'string' && item.arguments.length <= maxCommandChars &&
    typeof item.call_id === 'string' && item.call_id.length > 0 && item.call_id.length <= 512
}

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

function resultState(item: Params): 'completed' | 'failed' | 'cancelled' {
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
  const runningCommands = new Set<string>()
  const summaries = codexSummaries(turn)
  const activities = new Map<string, AgentActivity>()
  const targets = activityTargets(turn.root)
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
    const { id } = activity
    const files = edits.get(id) ?? new Map<string, FileHint>()
    for (const hint of codexFileHints(changes)) {
      if (phase === 'start' && !files.has(hint.path)) turn.fileEdit?.({ ...hint, id, phase })
      files.set(hint.path, turn.fileEdit ? { ...files.get(hint.path), ...hint } : { path: hint.path })
    }
    if (phase === 'start') edits.set(id, files)
    else {
      edits.delete(id)
      for (const hint of files.values()) turn.fileEdit?.({ ...hint, id, phase })
    }
    return targets.file('edit', files.keys())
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
    if (id && method === 'item/commandExecution/requestApproval') {
      if (!turn.command || finished.has(id) || params.kind === 'writeStdin' || params.networkApprovalContext ||
          commandAction(params) !== 'command') return
      const activity = activityFor(id, 'command')
      if (activity.action === 'command') {
        runningCommands.add(id)
        turn.command({ id, phase: 'start', ...commandHints(params) })
      }
      return
    }
    if (method.startsWith('item/reasoning/')) {
      if (!id || finished.has(id)) return
      if (method === 'item/reasoning/summaryPartAdded') summaries.update(id, params.summaryIndex)
      if (method === 'item/reasoning/summaryTextDelta') {
        const text = readString(params, 'delta')
        if (text) summaries.update(id, params.summaryIndex, text)
      }
      return
    }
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
    const raw = method === 'rawResponseItem/started' || method === 'rawResponseItem/completed'
    if (!raw && method !== 'item/started' && method !== 'item/completed') return
    const complete = method === 'item/completed' || method === 'rawResponseItem/completed'
    const item = readRecord(params.item)
    // Unified exec can report both lifecycle events after a short process
    // exited. Only a matching public commandExecution can use this snapshot.
    if (raw && complete && turn.command && commandCall(item)) {
      const id = readString(item, 'call_id')!
      if (runningCommands.has(id) || finished.has(id)) return
      try {
        const hints = commandHints(JSON.parse(readString(item, 'arguments')!))
        if (hints.command) turn.command({ id, phase: 'prepare', ...hints })
      } catch {
        // A malformed suggestion cannot invalidate the public command stream.
      }
      return
    }
    const generation = generatedImageItem(item, complete ? 'completed' : 'started', params)
    if (generation) return images.observe(generation)
    if (raw) return
    const itemId = readString(item, 'id')
    if (!itemId || finished.has(itemId)) return
    if (complete) finished.add(itemId)
    if (collab.parent(method, item)) return
    if (item.type === 'agentMessage' && complete && !answers.has(itemId)) {
      const text = readTextContent(item, 'text')
      if (text) turn.emit('answer', text)
    } else if (item.type === 'reasoning') {
      if (complete) summaries.complete(itemId, item.summary, params.startedAtMs, params.completedAtMs)
      else summaries.start(itemId, params.startedAtMs)
    } else if (item.type === 'commandExecution') {
      const action = commandAction(item)
      let activity = activityFor(itemId, action)
      // Completion may supply the structured command for the first time or
      // reveal more than one target. Never infer these fields from shell text.
      if (Array.isArray(item.commandActions) && item.commandActions.length) {
        const facts = item.commandActions.length === 1 ? readRecord(item.commandActions[0]) : {}
        const cwd = readString(item, 'cwd')
        const groupKey = facts.type === 'read'
          ? targets.file('read', [readString(facts, 'path')], cwd)
          : facts.type === 'search' ? targets.search(facts, undefined, cwd) : undefined
        if (groupKey !== activity.groupKey || action !== activity.action) {
          activity = { id: activity.id, state: activity.state, action, ...(groupKey && { groupKey }) }
          activities.set(itemId, activity)
        }
      }
      const command = readString(item, 'command')
      const state = complete ? resultState(item) : 'running'
      if (turn.command) {
        if (activity.action === 'command') {
          if (complete) runningCommands.delete(itemId)
          else runningCommands.add(itemId)
          turn.command({
            id: itemId,
            phase: state === 'running' ? 'start' : state === 'completed' ? 'done' : state,
            ...(typeof item.startedAtMs === 'number' && { startedAtMs: item.startedAtMs }),
            ...commandHints(item),
          })
        } else if (runningCommands.delete(itemId)) {
          // Final metadata may identify a provisional command as a read/search.
          turn.command({ id: itemId, phase: 'cancelled' })
        }
      }
      if (command && !commands.has(itemId)) {
        commands.add(itemId)
        turn.emit('command', command, activity)
      }
      if (!complete) return
      const output = readString(item, 'aggregatedOutput')
      if (output && !outputs.has(itemId)) turn.emit('output', output, activity)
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
      const groupKey = fileChanges(activity, item.changes, !complete ? 'start' : state === 'completed' ? 'done' : 'failed')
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
      turn.emit('file', names ? action + ' · ' + names : action, { ...activity, state, ...(groupKey && { groupKey }) })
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
