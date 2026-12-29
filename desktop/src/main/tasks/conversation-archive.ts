import type { LocalBranch, LocalSnapshot, LocalTask } from '@best/contracts'

type ArchivedEntry = NonNullable<LocalSnapshot['archivedConversations']>[number]

const PROMPT_MAX = 160
const BRANCH_FALLBACK = '分支会话'

// Single line, at most PROMPT_MAX UTF-16 code units (never splits surrogate pairs).
function promptTitle(prompt: string): string | undefined {
  const line = prompt.replace(/\s+/g, ' ').trim()
  if (line.length === 0) return undefined
  if (line.length <= PROMPT_MAX) return line
  let end = PROMPT_MAX
  const last = line.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return line.slice(0, end)
}

export function archiveIndex(
  tasks: Iterable<LocalTask>,
  branches: readonly LocalBranch[],
  archives: ReadonlyMap<string, number>,
) {
  // Per-conversation metadata: project + display title (from branch or first prompt).
  const projectById = new Map<string, string>()
  const promptById = new Map<string, string>()
  const branchTitleById = new Map<string, string>()
  const branchParent = new Map<string, { parentId: string; projectId: string }>()

  for (const branch of branches) {
    if (!projectById.has(branch.id)) projectById.set(branch.id, branch.projectId)
    if (!branchTitleById.has(branch.id)) {
      const title = branch.title.replace(/\s+/g, ' ').trim()
      branchTitleById.set(branch.id, title.length > 0 ? title : BRANCH_FALLBACK)
    }
    if (!branchParent.has(branch.id)) {
      branchParent.set(branch.id, { parentId: branch.parentConversationId, projectId: branch.projectId })
    }
  }

  for (const task of tasks) {
    if (!projectById.has(task.conversationId)) projectById.set(task.conversationId, task.projectId)
    if (promptById.has(task.conversationId)) continue
    const title = promptTitle(task.prompt)
    if (title !== undefined) promptById.set(task.conversationId, title)
  }

  const children = new Map<string, Set<string>>()
  const addChild = (parentId: string, childId: string): void => {
    let set = children.get(parentId)
    if (set === undefined) {
      set = new Set<string>()
      children.set(parentId, set)
    }
    set.add(childId)
  }
  for (const [childId, { parentId, projectId }] of branchParent) {
    if (childId === parentId) continue
    if (projectById.get(parentId) !== projectId) continue
    addChild(parentId, childId)
  }

  const descendants = (id: string): Set<string> => {
    const result = new Set<string>()
    if (!projectById.has(id) && !children.has(id)) return result
    const rootProject = projectById.get(id)
    const stack: string[] = [id]
    while (stack.length > 0) {
      const current = stack.pop()!
      if (result.has(current)) continue
      result.add(current)
      for (const child of children.get(current) ?? []) {
        if (rootProject !== undefined && projectById.get(child) !== rootProject) continue
        if (!result.has(child)) stack.push(child)
      }
    }
    return result
  }

  const hidden = new Set<string>()
  for (const id of archives.keys()) {
    for (const member of descendants(id)) hidden.add(member)
  }

  const isArchived = (id: string): boolean => archives.has(id)
  const isCoveredByArchivedAncestor = (id: string): boolean => {
    const project = projectById.get(id)
    const seen = new Set<string>([id])
    let current = id
    for (;;) {
      const parent = branchParent.get(current)
      if (parent === undefined) return false
      if (parent.projectId !== project) return false
      if (parent.parentId === current || seen.has(parent.parentId)) return false
      if (isArchived(parent.parentId)) return true
      // Only walk up when the parent is actually recorded (same project).
      if (project !== undefined && projectById.get(parent.parentId) !== project) return false
      seen.add(parent.parentId)
      current = parent.parentId
    }
  }

  const entries: ArchivedEntry[] = []
  for (const [conversationId, archivedAt] of archives) {
    if (isCoveredByArchivedAncestor(conversationId)) continue
    const projectId = projectOf(conversationId)
    if (projectId === undefined) continue
    const parent = branchParent.get(conversationId)
    if (parent === undefined) {
      entries.push({
        conversationId,
        projectId,
        title: titleOf(conversationId),
        archivedAt,
        count: descendants(conversationId).size,
      })
      continue
    }
    entries.push({
      conversationId,
      projectId,
      parentConversationId: parent.parentId,
      title: titleOf(conversationId),
      archivedAt,
      count: descendants(conversationId).size,
    })
  }
  entries.sort((a, b) => b.archivedAt - a.archivedAt)

  function projectOf(id: string): string | undefined {
    return projectById.get(id)
  }

  function titleOf(id: string): string {
    return promptById.get(id) ?? branchTitleById.get(id) ?? ''
  }

  return { descendants, hidden, entries, projectOf, titleOf }
}
