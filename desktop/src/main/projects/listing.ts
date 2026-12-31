import type { StoredProject } from '../storage/persistence'

// Registration alone never grants access. Only these fields can cross a
// profile boundary, including on platforms without private disk storage.
export function projectListing(item: StoredProject) {
  const { id, root, identity, kind, name, alias, favorite, lastOpenedAt, worktree, projectless } = item
  return { id, root, identity, kind, name, alias, favorite, lastOpenedAt, worktree, ...(projectless && { projectless }) }
}
