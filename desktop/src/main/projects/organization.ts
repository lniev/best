import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { StoredProject, StoredWorkspace } from '../storage/persistence'

export const workspaceNameSchema = z.string().trim().min(1).max(60).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u)

// A single folder follows its alias. Once it gains a sibling, the group
// should keep its own title even if that first folder is moved or removed.
export function keepWorkspaceName(group: StoredWorkspace, primary: StoredProject) {
  if (group.name) return
  const title = workspaceNameSchema.safeParse(primary.alias ?? primary.name)
  if (title.success) group.name = title.data
}

export function singleFolder(folderId: string): StoredWorkspace {
  return { id: randomUUID(), folderIds: [folderId] }
}

// Establish the old sidebar order exactly once. A saved order must survive
// opening a conversation, changing the primary folder and adding projects.
export function initialWorkspaces(projects: readonly StoredProject[]) {
  return projects
    .filter(item => !item.projectless)
    .sort((a, b) => Number(b.favorite) - Number(a.favorite) || b.lastOpenedAt - a.lastOpenedAt)
    .map(item => singleFolder(item.id))
}

// Keep existing memberships on this device. A later import may use another
// directory ID for the same checkout, or include only part of an old group.
export function mergeWorkspaces(
  projects: StoredProject[],
  current: StoredWorkspace[] | undefined,
  incoming: StoredWorkspace[] | undefined,
  ids: ReadonlyMap<string, string>,
) {
  if (!current && !incoming) return
  const groups = structuredClone(current ?? [])
  const assigned = new Map<string, StoredWorkspace>()
  for (const group of groups)
    for (const id of group.folderIds) assigned.set(id, group)
  for (const group of incoming ?? []) {
    const mapped = group.folderIds.flatMap(id => ids.get(id) ?? [])
    const additions = mapped.filter(id => !assigned.has(id))
    if (!additions.length) continue
    const primary = assigned.get(mapped[0])
    if (primary) {
      primary.folderIds.push(...additions)
      for (const id of additions) assigned.set(id, primary)
    } else {
      const id = groups.some(item => item.id === group.id) ? randomUUID() : group.id
      const next = { ...group, id, folderIds: additions }
      groups.push(next)
      for (const folderId of additions) assigned.set(folderId, next)
    }
  }
  const byId = new Map(projects.map(item => [item.id, item]))
  for (const group of groups) {
    const primary = byId.get(group.folderIds[0])
    if (primary && group.folderIds.length > 1) keepWorkspaceName(group, primary)
  }
  return [...groups, ...initialWorkspaces(projects.filter(item => !assigned.has(item.id)))]
}
