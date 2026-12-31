import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { executionImageIdsSchema, type LocalStreamChange, type LocalTask } from '@best/contracts'
import type { AgentActivity, AgentEventKind } from '@best/agent-core'
import type { Access } from '../projects/access'
import { snapshot, target } from '../filesystem/files'
import type { FileRevision } from '../filesystem/turn-restore'
import { ensure } from '../agent/errors'
import type { HostAdapter } from '../agent/registry'
import type { StoredHandle, StoredState } from './persistence'
import { taskMessages } from '../../shared/task-parts'
import { conversationText, TurnMemories } from '../tasks/turn-memory'
import { completedCompaction } from '../tasks/context-usage'

// As with Orca's provider handles, each conversationId/agentId pair is
// independently authorized for a program. Include the configured command,
// without storing arguments.
// Orca reference: structured-agent-session-provider-handoff.ts (MIT, Copyright (c) 2026 Lovecast Inc.,
// desktop/third-party/orca-LICENSE.txt).
function program(adapter: HostAdapter) {
  return createHash('sha256')
    .update(JSON.stringify([adapter.info.id, adapter.executable]))
    .digest('hex')
}

function binary(adapter: HostAdapter) {
  return adapter.fingerprint ? createHash('sha256').update(adapter.fingerprint).digest('hex') : undefined
}

function revisionSize(file: FileRevision) {
  return (file.before?.text.length ?? 0) + (file.after?.text.length ?? 0)
}

function handleKey(conversationId: string, agentId: LocalTask['agentId']) {
  return `${conversationId}/${agentId}`
}

const sharedNotice = '本轮与其他任务并行修改同一目录，差异可能包含其他任务的改动，仅供查看。'
const turnIdSchema = z.uuid()

// Every category may use the shared space, but tool logs must not consume
// the answer, completion or failure slots. Never rewrite a published event.
function budget() {
  const reserves = {
    tool: { chars: 0, rows: 0 },
    answer: { chars: 65536, rows: 64 },
    steer: { chars: 8192, rows: 4 },
    result: { chars: 16384, rows: 64 },
    notice: { chars: 2048, rows: 8 },
    compact: { chars: 2048, rows: 1 },
    error: { chars: 2048, rows: 1 },
  }
  let chars = 196608, rows = 2050
  for (const reserved of Object.values(reserves)) {
    chars -= reserved.chars
    rows -= reserved.rows
  }
  return { chars, rows, reserves }
}

type Budget = ReturnType<typeof budget>
type Category = keyof Budget['reserves']

function category(kind: AgentEventKind, value: string, activity?: AgentActivity): Category {
  if (kind === 'answer' || kind === 'steer') return kind
  if (kind === 'error') return 'error'
  if (kind === 'compact' && completedCompaction(value, activity)) return 'compact'
  if ((kind === 'progress' || kind === 'file') && activity &&
    activity.state !== 'pending' && activity.state !== 'running') return 'result'
  return 'tool'
}

function consume(size: Budget, bucket: Category, length: number, rows: number) {
  const reserved = size.reserves[bucket]
  size.chars -= Math.max(0, length - reserved.chars)
  size.rows -= Math.max(0, rows - reserved.rows)
  reserved.chars = Math.max(0, reserved.chars - length)
  reserved.rows = Math.max(0, reserved.rows - rows)
}

function remaining(task: LocalTask) {
  const size = budget()
  for (const { kind, text, activity } of task.events)
    consume(size, category(kind, text, activity), text.length, 1)
  // Older journals could already fill the entire shared allowance with
  // output. Give back only physically available space, prioritising errors.
  for (const reserve of Object.values(size.reserves)) {
    if (size.chars >= 0 && size.rows >= 0) break
    const chars = Math.min(Math.max(0, -size.chars), reserve.chars)
    const rows = Math.min(Math.max(0, -size.rows), reserve.rows)
    reserve.chars -= chars
    reserve.rows -= rows
    size.chars += chars
    size.rows += rows
  }
  return size
}

const truncated = '\n[输出已截断]'
function bounded(value: string, limit: number) {
  if (value.length <= limit) return value
  const suffix = limit < truncated.length ? '…' : truncated
  return value.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, '…') + suffix
}

export class TaskJournal {
  readonly memories: TurnMemories
  readonly tasks = new Map<string, LocalTask>()
  private readonly native = new Map<string, StoredHandle>()
  private readonly changes = new Map<string, { revision: FileRevision; row: LocalTask['changes'][number] }>()
  private retainedChars = 0
  private readonly sizes = new WeakMap<LocalTask, Budget>()
  private readonly subagentChars = new WeakMap<LocalTask, number>()
  private readonly sharedTurns = new WeakSet<LocalTask>()

  constructor(saved?: StoredState) {
    this.memories = new TurnMemories(saved?.turnMemories)
    for (const task of saved?.tasks ?? []) {
      this.tasks.set(task.id, task)
      for (const change of task.changes) change.canUndo = false
      delete task.resumeIssue
      delete task.steerable
    }
    for (const handle of saved?.handles ?? [])
      this.native.set(handleKey(handle.conversationId, handle.agentId), handle)
  }

  insert(task: LocalTask, after?: LocalTask) {
    // Queue entries were created before automatic compaction, but must stay
    // after it in both the persisted history and the next snapshot.
    task.partsVersion = 1
    this.tasks.set(task.id, task)
    if (!after) return
    const entries = Array.from(this.tasks.values())
    for (const later of entries.slice(entries.indexOf(after) + 1, -1)) {
      this.tasks.delete(later.id)
      this.tasks.set(later.id, later)
    }
  }

  interruptPending(projectId?: string) {
    for (const task of this.tasks.values()) {
      if (projectId && task.projectId !== projectId) continue
      if (
        task.status === 'queued' ||
        task.status === 'scheduled' ||
        task.status === 'running' ||
        task.status === 'waiting'
      ) {
        const queued = task.status === 'queued'
        const scheduled = task.status === 'scheduled'
        task.status = 'interrupted'
        this.append(
          task,
          'error',
          queued
            ? '排队消息已中断，未自动发送。'
            : scheduled
              ? '预约已中断，未自动启动。'
              : '上次执行中断，请核对已完成的操作后再继续。',
        )
      }
    }
  }

  // Orca 1.4.214 journal-queue-failure-policy.ts and structured-agent-session-queued-stop.ts
  // (MIT). Stop only the matching conversation's outstanding sends. Their text
  // remains visible so the user can decide whether to send a new turn.
  interruptQueue(conversationId: string) {
    for (const task of this.tasks.values()) {
      if (task.conversationId !== conversationId || task.status !== 'queued') continue
      task.status = 'interrupted'
      this.append(task, 'error', '上一轮未正常完成，此条排队消息未发送。')
    }
  }

  persisted() {
    const turnMemories = this.memories.saved()
    return {
      ...(turnMemories.length && { turnMemories }),
      handles: Array.from(this.native.values()),
      tasks: Array.from(this.tasks.values(), (task) => ({
        ...task,
        ...(task.partsVersion === 1 && { partMessages: taskMessages(task) }),
        changes: task.changes.map((change) => ({ ...change, canUndo: false })),
      })),
    }
  }

  appendNotice(task: LocalTask, message: string) {
    return this.writeEvent(task, 'error', message, 'notice')
  }

  append(
    task: LocalTask,
    kind: AgentEventKind,
    value: string,
    activity?: AgentActivity,
    executionImageIds?: readonly string[],
  ): LocalStreamChange | undefined {
    return this.writeEvent(task, kind, value, category(kind, value, activity), activity, executionImageIds)
  }

  // Text append follows Orca's from-offset logic
  // (desktop/third-party/orca-LICENSE.txt and agent-session-text-append.ts):
  // a growing row sends only the appended slice with `from` at the held length.
  private writeEvent(
    task: LocalTask,
    kind: AgentEventKind,
    value: string,
    bucket: Category,
    activity?: AgentActivity,
    executionImageIds?: readonly string[],
  ): LocalStreamChange | undefined {
    if (!value) return
    const size = this.sizes.get(task) ?? remaining(task)
    this.sizes.set(task, size)
    // Repeated completion frames must not replace a richer token report
    // or consume a second reserved boundary once the shared budget is gone.
    if (bucket === 'compact' && (size.chars <= 0 || size.rows <= 0) &&
      task.events.some(e => e.kind === 'compact' && completedCompaction(e.text, e.activity))) return
    const reserved = size.reserves[bucket]
    const room = size.chars + reserved.chars
    if (room <= 0) return
    const short = bucket === 'compact' || bucket === 'error' || bucket === 'notice'
    const text = bounded(value, Math.min(short ? 2048 : 65536, room))
    const imageIds = executionImageIds?.length ? executionImageIdsSchema.parse(executionImageIds) : undefined
    const last = task.events.at(-1)
    const extend = !imageIds &&
      (kind === 'answer' || kind === 'output' || kind === 'summary') &&
      !last?.executionImageIds &&
      last?.kind === kind &&
      last.activity?.id === activity?.id &&
      last.activity?.action === activity?.action &&
      last.activity?.state === activity?.state &&
      last.text.length + text.length <= 65536
    if (!extend && size.rows + reserved.rows <= 0) return
    consume(size, bucket, text.length, extend ? 0 : 1)
    delete task.partMessages
    if (activity?.subagent) {
      const subagent = { ...activity.subagent, recordedAt: Date.now() }
      const usedSubagent = this.subagentChars.get(task) ??
        task.events.reduce((n, e) => n + (e.activity?.subagent ? JSON.stringify(e.activity.subagent).length : 0), 0)
      const { key, stage, recordedAt } = subagent
      const saved = usedSubagent + JSON.stringify(subagent).length > 96 * 1024
        ? { key, recordedAt, ...(stage && { stage }) }
        : subagent
      activity = { ...activity, subagent: saved }
      this.subagentChars.set(task, usedSubagent + JSON.stringify(saved).length)
    }
    if (extend) {
      const from = last.text.length
      last.text += text
      return {
        taskId: task.id,
        from,
        event: {
          ...last,
          ...(last.activity && { activity: { ...last.activity } }),
          text,
        },
      }
    }
    const row: LocalTask['events'][number] = {
      seq: task.events.length + 1,
      kind,
      text,
      ...(activity && { activity }),
      ...(imageIds && { executionImageIds: imageIds }),
    }
    task.events.push(row)
    return {
      taskId: task.id,
      from: 0,
      event: {
        ...row,
        ...(row.activity && { activity: { ...row.activity } }),
        ...(row.executionImageIds && { executionImageIds: [...row.executionImageIds] }),
      },
    }
  }

  bind(conversationId: string, id: string, adapter: HostAdapter) {
    const key = handleKey(conversationId, adapter.info.id)
    const existing = this.native.get(key)
    ensure(existing || [...this.tasks.values()].some(t =>
      !t.relocated && t.conversationId === conversationId && t.agentId === adapter.info.id))
    ensure(
      typeof id === 'string' && id.trim() && id.length <= 512 && (!existing || existing.nativeId === id),
      'Agent 返回了不同的会话，已停止',
    )
    ensure(
      !existing ||
        (existing.agentId === adapter.info.id &&
          existing.program === program(adapter) &&
          (!existing.binary || existing.binary === binary(adapter))),
      'Agent 程序已变化，不能替换已有会话',
    )
    this.native.set(key, {
      ...existing,
      conversationId,
      nativeId: id,
      agentId: adapter.info.id,
      program: program(adapter),
      binary: binary(adapter),
    })
  }

  codexHandle(conversationId: string) {
    return this.native.get(handleKey(conversationId, 'codex'))
  }

  bindCodexTurn(task: LocalTask, turnId: string, rolloutPath?: string) {
    const handle = this.codexHandle(task.conversationId)
    if (task.relocated || task.agentId !== 'codex' || !handle || this.tasks.get(task.id) !== task ||
        !turnIdSchema.safeParse(turnId).success) return
    const turns = handle.codexTurns ??= {}
    if (turns[task.id] && turns[task.id] !== turnId) return
    if (!turns[task.id] && Object.values(turns).includes(turnId)) return
    turns[task.id] = turnId
    if (rolloutPath && rolloutPath.length <= 4096) handle.rolloutPath = rolloutPath
  }

  resumeIssue(task: LocalTask, adapter?: HostAdapter) {
    if (task.agentId === 'best-local') return 'Everon Local 已下线，仅可查看历史会话。'
    if (!adapter?.info.available) return '原 Agent 当前不可用，仍可查看本机历史。'
    if (adapter.info.id !== task.agentId) return '原 Agent 的启动程序或参数已变化。请恢复原配置或新建会话。'
    const handle = this.native.get(handleKey(task.conversationId, task.agentId))
    if (!handle) {
      // Moving a conversation deliberately retired this directory's handle.
      if (task.relocated) return
      // Declining the initial access elevation must leave a usable draft.
      if (task.status === 'cancelled' && task.permission === 'full-access' &&
          !task.events.some(event => event.kind === 'progress')) return
      if (!['scheduled', 'queued', 'running', 'waiting'].includes(task.status))
        return '原会话未取得可恢复的标识，请新建会话。'
      return
    }
    if (
      handle.agentId !== adapter.info.id ||
      handle.program !== program(adapter) ||
      (handle.binary && handle.binary !== binary(adapter))
    )
      return '原 Agent 的启动程序或参数已变化。请恢复原配置或新建会话。'
    if (!adapter.info.resume) return '此 Agent 不支持会话恢复，请新建会话。'
  }

  handle(id: string, agentId?: LocalTask['agentId']) {
    if (agentId) return this.native.get(handleKey(id, agentId))?.nativeId
    const matches = Array.from(this.native.values()).filter((row) => row.conversationId === id)
    return matches.length === 1 ? matches[0].nativeId : undefined
  }

  previousOptions(task: LocalTask) {
    return [...this.tasks.values()].findLast(row =>
      row !== task && !row.relocated && row.conversationId === task.conversationId && !row.compact &&
      row.agentId === task.agentId && row.projectId === task.projectId &&
      row.events.some(event => event.kind === 'progress'))
  }

  previousModel(task: LocalTask) {
    // The dispatch progress event precedes adapter.run, including failed
    // turns which may already have changed the native session's model.
    return [...this.tasks.values()].findLast(
      (row) =>
        row !== task &&
        !row.relocated &&
        row.conversationId === task.conversationId &&
        row.agentId === task.agentId &&
        row.projectId === task.projectId &&
        !row.compact &&
        (row.modelId !== 'default' || row.status === 'completed') &&
        row.events.some((event) => event.kind === 'progress'),
    )?.modelId
  }

  previous(id: string, agentId?: LocalTask['agentId']) {
    // A moved turn is context only via the bounded, untrusted handoff.
    return [...this.tasks.values()]
      .filter((t) => !t.relocated && t.conversationId === id && !t.compact &&
        t.status === 'completed' && (!agentId || t.agentId === agentId))
      .slice(-5)
      .flatMap(t => conversationText(t).map(m => ({ ...m, content: m.content.slice(0, 16000) })))
      .filter((m) => m.content)
  }

  // Whole-file snapshots cannot attribute writes once two writers overlap.
  // Retire even the earlier revisions and keep later records preview-only.
  shareWorktree(task: LocalTask) {
    if (this.sharedTurns.has(task)) return
    this.sharedTurns.add(task)
    for (const row of task.changes) this.release(row.id)
    if (task.changes.length) task.changeNotice = sharedNotice
  }

  isShared(task: LocalTask) {
    return this.sharedTurns.has(task)
  }

  // Only the opaque row id and public patch go to the renderer. Undo is a
  // session-local capability, never reconstructed from a stored patch.
  record(task: LocalTask, path: string, diff: string | null, revision?: FileRevision) {
    ensure(!task.relocated, '移动前的文件变更仅供查看')
    const existing = task.changes.find((row) => row.path === path)
    const id = existing?.id ?? randomUUID()
    this.release(id)
    if (diff === null) {
      if (existing) task.changes.splice(task.changes.indexOf(existing), 1)
      if (!task.changes.length && task.changeNotice === sharedNotice) delete task.changeNotice
      return
    }
    if (this.sharedTurns.has(task)) {
      revision = undefined
      task.changeNotice = sharedNotice
    }
    const row = existing ?? { id, path, diff, undone: false, canUndo: false }
    row.diff = diff
    row.canUndo = !!revision
    if (!existing) task.changes.push(row)
    if (revision) {
      this.changes.set(id, { revision, row })
      this.retainedChars += revisionSize(revision)
      while (this.retainedChars > 32 * 1024 * 1024 || this.changes.size > 1024) {
        const oldest = this.changes.keys().next().value
        if (!oldest) break
        this.release(oldest)
      }
    }
  }

  private release(id: string) {
    const entry = this.changes.get(id)
    if (!entry) return
    entry.row.canUndo = false
    this.retainedChars -= revisionSize(entry.revision)
    this.changes.delete(id)
  }

  afterVersion(row: LocalTask['changes'][number]): string | undefined {
    const entry = this.changes.get(row.id)
    if (!entry || entry.row !== row || row.undone || !row.canUndo) return
    return entry.revision.after?.version
  }

  take(task: LocalTask, changeId?: string) {
    ensure(!task.relocated, '移动前的文件变更仅供查看')
    ensure(['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status), '请等待本轮任务结束')
    ensure(changeId || !task.changeNotice, '本轮变更不完整，请逐个核对文件')
    const rows = task.changes.filter((row) => !row.undone && (!changeId || row.id === changeId))
    ensure(rows.length, '没有可撤销的变更')
    const revisions = rows.map((row) => {
      const entry = this.changes.get(row.id)
      ensure(entry?.row === row && row.canUndo, '变更只供查看，无法安全撤销')
      return entry.revision
    })
    return {
      revisions,
      done: () => {
        for (const row of rows) {
          row.undone = true
          this.release(row.id)
        }
      },
      checkConflicts: (project: Access) => {
        let conflict = false
        for (const [index, file] of revisions.entries()) {
          try {
            if (
              target(project, file.path).parent === file.parent &&
              snapshot(project, file.path, 'preview')?.version === file.after?.version
            )
              continue
          } catch {
            // A replaced directory or revoked grant is also a conflict.
          }
          this.release(rows[index].id)
          conflict = true
        }
        if (conflict) {
          task.changeNotice = task.changes.some((row) => row.canUndo)
            ? '部分文件已更改或不可访问。其他文件仍可在差异中单独撤销。'
            : '文件已更改或不可访问，已保留当前内容。'
        }
        return conflict
      },
    }
  }

  private releaseChanges(task: LocalTask) {
    for (const change of task.changes) {
      this.release(change.id)
      change.canUndo = false
    }
  }

  revoke(projectId: string) {
    for (const task of this.tasks.values())
      if (task.projectId === projectId) this.releaseChanges(task)
  }

  // The manager resolves the entire branch tree, including empty branches.
  // Validate the complete move before invalidating any directory-bound state.
  relocate(conversationIds: ReadonlySet<string>, fromProjectId: string, toProjectId: string) {
    const moving = [...this.tasks.values()].filter(task => conversationIds.has(task.conversationId))
    ensure(fromProjectId !== toProjectId && moving.every(task =>
      task.projectId === fromProjectId && task.agentId !== 'best-local'), '会话不属于原项目')
    ensure(moving.every(task => ['completed', 'failed', 'cancelled', 'interrupted'].includes(task.status)),
      '请等待会话及其分支中的任务结束后再移动')
    for (const [key, handle] of this.native)
      if (conversationIds.has(handle.conversationId)) this.native.delete(key)
    for (const task of moving) {
      this.releaseChanges(task)
      this.memories.relocate(task, toProjectId)
      task.projectId = toProjectId
      task.relocated = true
      delete task.resumeIssue
    }
  }

  remove(projectId: string, conversationId?: string) {
    for (const [id, task] of this.tasks) {
      if (task.projectId !== projectId || (conversationId && task.conversationId !== conversationId)) continue
      this.native.delete(handleKey(task.conversationId, task.agentId))
      this.memories.remove(task.id)
      for (const change of task.changes) this.release(change.id)
      this.tasks.delete(id)
    }
  }
}
