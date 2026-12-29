import type { LocalBranch, LocalCommand, LocalTask } from '@best/contracts'
import { ensure } from '../agent/errors'
import { hasTaskAnswer } from '../../shared/task-parts'

const MAX_BRANCHES = 1000
const MAX_ANCESTORS = 31
const TITLE_MAX = 48
const FALLBACK_TITLE = '分支会话'

const isBestLocal = (task: LocalTask): boolean => task.agentId === 'best-local'

const isCompletedAnswer = (task: LocalTask): boolean =>
  task.status === 'completed' && !task.compact && !isBestLocal(task) && hasTaskAnswer(task)

const truncateTitle = (source: string): string => {
  const points = Array.from(source.trim())
  if (points.length === 0) return FALLBACK_TITLE
  return points.slice(0, TITLE_MAX).join('')
}

export function latestAnswer(tasks: readonly LocalTask[], conversationId: string): LocalTask | undefined {
  let latest: LocalTask | undefined
  for (const task of tasks) {
    if (task.conversationId !== conversationId) continue
    if (!isCompletedAnswer(task)) continue
    latest = task
  }
  return latest
}

export function validateBranches(tasks: readonly LocalTask[], branches: readonly LocalBranch[]): void {
  if (!branches.length) return
  ensure(branches.length <= MAX_BRANCHES, '分支过多')

  const taskById = new Map<string, { task: LocalTask; index: number }>()
  tasks.forEach((task, index) => {
    ensure(!taskById.has(task.id), '任务编号重复')
    taskById.set(task.id, { task, index })
  })

  const branchById = new Map<string, LocalBranch>()
  for (const b of branches) {
    ensure(!branchById.has(b.id), '分支编号重复')
    ensure(!taskById.has(b.id), '分支编号与任务冲突')
    branchById.set(b.id, b)
  }

  for (const task of tasks) {
    const branch = branchById.get(task.conversationId)
    if (branch === undefined) continue
    ensure(task.projectId === branch.projectId, '分支任务跨项目')
    ensure(!isBestLocal(task), '分支任务不能使用 best-local')
  }

  for (const b of branches) {
    const parent = branchById.get(b.parentConversationId)

    if (parent !== undefined) {
      ensure(parent.projectId === b.projectId, '分支与父分支跨项目')
    }

    const through = taskById.get(b.throughTaskId)
    ensure(through !== undefined, '切分任务不存在')
    ensure(through.task.conversationId === b.parentConversationId, '切分任务不属于父会话')
    ensure(through.task.projectId === b.projectId, '切分任务跨项目')
    ensure(isCompletedAnswer(through.task), '切分任务不是已完成的回答')

    if (parent !== undefined) {
      ensure(b.ancestorTaskIds.length === parent.ancestorTaskIds.length + 1, '祖先数量不一致')
      ensure(b.ancestorTaskIds.length <= MAX_ANCESTORS, '祖先链过深')
      for (let i = 0; i < parent.ancestorTaskIds.length; i += 1) {
        ensure(b.ancestorTaskIds[i] === parent.ancestorTaskIds[i], '祖先前缀不一致')
      }

      const frozenId = b.ancestorTaskIds[b.ancestorTaskIds.length - 1]

      const frozenEntry = taskById.get(frozenId)
      ensure(frozenEntry !== undefined, '冻结任务不存在')
      ensure(frozenEntry.task.conversationId === parent.parentConversationId, '冻结任务不属于父分支的父会话')
      ensure(!isBestLocal(frozenEntry.task), '冻结任务不能使用 best-local')
      ensure(frozenEntry.task.projectId === b.projectId, '冻结任务跨项目')
      ensure(isCompletedAnswer(frozenEntry.task), '冻结任务不是已完成的回答')

      const parentThroughEntry = taskById.get(parent.throughTaskId)
      ensure(parentThroughEntry !== undefined, '父分支切分任务不存在')
      ensure(frozenEntry.index <= parentThroughEntry.index, '冻结任务顺序错误')
    } else {
      ensure(b.ancestorTaskIds.length === 0, '无父分支不应有祖先')
    }
  }
}

function collectLayer(
  tasks: readonly LocalTask[],
  conversationId: string,
  projectId: string,
  cutoffIndex: number,
): LocalTask[] {
  const result: LocalTask[] = []
  tasks.forEach((task, index) => {
    if (index > cutoffIndex) return
    if (task.conversationId !== conversationId) return
    ensure(task.projectId === projectId, '分支历史任务跨项目')
    ensure(!isBestLocal(task), '分支历史不能使用 best-local')
    if (isCompletedAnswer(task)) result.push(task)
  })
  return result
}

export function branchHistory(
  tasks: Iterable<LocalTask>,
  branches: readonly LocalBranch[],
  conversationId: string,
): LocalTask[] {
  const list: readonly LocalTask[] = Array.from(tasks)
  validateBranches(list, branches)

  const branch = branches.find((b) => b.id === conversationId)
  if (branch === undefined) return []

  const indexById = new Map<string, number>()
  list.forEach((task, index) => indexById.set(task.id, index))

  const ids: string[] = [...branch.ancestorTaskIds, branch.throughTaskId]
  const history: LocalTask[] = []

  for (const id of ids) {
    const index = indexById.get(id)
    ensure(index !== undefined, `Missing cutoff task in history: ${id}`)
    const task = list[index]
    const layer = collectLayer(list, task.conversationId, branch.projectId, index)
    for (const item of layer) history.push(item)
  }

  return history
}

export function makeBranch(
  tasks: readonly LocalTask[],
  branches: readonly LocalBranch[],
  command: Extract<LocalCommand, { op: 'forkConversation' }>,
): LocalBranch {
  ensure(!branches.some((b) => b.id === command.id), '分支编号已存在')
  ensure(!tasks.some((t) => t.id === command.id), '分支编号与任务冲突')
  ensure(!tasks.some((t) => t.conversationId === command.id), '分支编号与会话冲突')
  ensure(!branches.some((b) => b.parentConversationId === command.id), '分支编号与会话冲突')

  const parent = branches.find((b) => b.id === command.parentConversationId)
  ensure(parent === undefined || parent.projectId === command.projectId, '分支与父分支跨项目')

  const sourceTask = tasks.find((t) => t.id === command.throughTaskId)
  ensure(sourceTask !== undefined, '切分任务不存在')
  ensure(sourceTask.conversationId === command.parentConversationId, '切分任务不属于父会话')
  ensure(sourceTask.projectId === command.projectId, '切分任务跨项目')
  ensure(!isBestLocal(sourceTask), '切分任务不能使用 best-local')

  const parentTasks = tasks.filter((t) => t.conversationId === command.parentConversationId)
  for (const task of parentTasks) {
    ensure(task.projectId === command.projectId, '父会话任务跨项目')
    ensure(!isBestLocal(task), '父会话任务不能使用 best-local')
  }

  if (command.kind === 'side') {
    const latest = latestAnswer(tasks, command.parentConversationId)
    ensure(latest !== undefined, '没有可用的已完成回答')
    ensure(latest.projectId === command.projectId, '最新回答跨项目')
    ensure(latest.id === sourceTask.id, '侧分支必须基于最新回答')
  } else {
    ensure(isCompletedAnswer(sourceTask), '切分任务不是已完成的回答')
  }

  const ancestorTaskIds = parent === undefined ? [] : parent.ancestorTaskIds.concat(parent.throughTaskId)

  ensure(ancestorTaskIds.length <= MAX_ANCESTORS, '祖先链过深')

  const title = truncateTitle(sourceTask.prompt)

  const branch: LocalBranch = {
    id: command.id,
    projectId: command.projectId,
    parentConversationId: command.parentConversationId,
    throughTaskId: command.throughTaskId,
    kind: command.kind,
    title,
    createdAt: Date.now(),
    agentId: command.agentId,
    ancestorTaskIds,
  }

  const next = [...branches, branch]
  validateBranches(tasks, next)
  return branch
}
