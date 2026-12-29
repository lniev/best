import { resolve } from 'node:path'
import { readFirstString } from './codex/orca/item-fields'

// Only an opaque, turn-local number leaves the adapter. Neither search inputs
// nor hidden paths become public timeline data. This is display metadata only.
export function activityTargets(root: string) {
  const keys = new Map<string, string>()
  function group(...parts: string[]) {
    const target = JSON.stringify(parts)
    const known = keys.get(target)
    if (known) return known
    if (keys.size >= 2048) return
    const key = 'g' + (keys.size + 1)
    keys.set(target, key)
    return key
  }
  return {
    file(action: 'read' | 'edit', paths: Iterable<string | null>, cwd?: string | null) {
      if (cwd && cwd.length > 4096) return
      let target: string | undefined
      for (const path of paths) {
        if (!path || path.length > 4096 || path.includes('\0')) return
        const resolved = resolve(root, cwd || '.', path)
        if (target && resolved !== target) return
        target = resolved
      }
      if (target) return group(action, target)
    },
    search(input: Record<string, unknown>, name?: string, cwd?: string | null) {
      const query = readFirstString(input, ['pattern', 'query'])
      if (!query || query.length > 4096 || input.paths != null || (cwd && cwd.length > 4096)) return
      const scope = input.path ?? input.directory ?? '.'
      if (typeof scope !== 'string' || scope.length > 4096) return
      const filters = [input.glob, input.include, input.exclude, input.type, input.file_type]
      if (filters.some(value => value != null && (typeof value !== 'string' || value.length > 1024))) return
      const mode = name?.toLowerCase() === 'glob' ? 'glob' : 'content'
      return group('search', mode, query, resolve(root, cwd || '.', scope), JSON.stringify(filters))
    },
  }
}
