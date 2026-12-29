import { isAbsolute, relative, sep } from 'node:path'
import type { StoredProject } from '../storage/persistence'

// Adapted from Orca 1.4.214 main/filesystem/local-file-io/filesystem-path-containment.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Both roots come from realpath.
function isDescendantOrEqualExact(resolvedTarget: string, resolvedBase: string): boolean {
  if (resolvedTarget === resolvedBase) return true
  const rel = relative(resolvedBase, resolvedTarget)
  return rel !== '' && !(rel === '..' || rel.startsWith(`..${sep}`)) && !isAbsolute(rel)
}

export function overlaps(a: StoredProject, b: StoredProject): boolean {
  if (a.identity === b.identity) return true
  return isDescendantOrEqualExact(a.root, b.root) || isDescendantOrEqualExact(b.root, a.root)
}
