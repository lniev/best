import { listDirectory } from './explorer'
import type { Access } from '../projects/access'
import { prepareQuickOpenFiles, rankQuickOpenFiles } from './quick-open/quick-open-path-search'

type Index = { files: ReturnType<typeof prepareQuickOpenFiles>; directories: Set<string> }
// One short-lived listing per live grant, never shared by project name or account.
const cache = new WeakMap<Access, { until: number; index: Promise<Index> }>()
async function scan(project: Access, signal: AbortSignal): Promise<Index> {
  const directories = new Set<string>()
  const paths: string[] = []
  const folders = ['']
  for (let at = 0; at < folders.length && at < 1500 && paths.length < 20000; at++) {
    signal.throwIfAborted()
    const parent = folders[at]
    const tree = await listDirectory(project, parent, signal).catch((error) => {
      if (!parent || signal.aborted) throw error
      project.current()
      return undefined
    })
    for (const entry of tree?.entries ?? []) {
      const path = parent ? parent + '/' + entry.name : entry.name
      paths.push(path)
      if (entry.kind === 'directory') {
        directories.add(path)
        if (parent.split('/').length < 20) folders.push(path)
      }
    }
  }
  return { files: prepareQuickOpenFiles(paths), directories }
}

export async function searchContext(project: Access, query: string, signal: AbortSignal) {
  let cached = cache.get(project)
  if (!cached || cached.until < Date.now()) {
    const next = { until: Infinity, index: scan(project, signal) }
    cache.set(project, next)
    cached = next
    void next.index.then(
      () => {
        next.until = Date.now() + 3000
      },
      () => {
        if (cache.get(project) === next) cache.delete(project)
      },
    )
  }
  const { files, directories } = await cached.index
  project.current()
  signal.throwIfAborted()
  // Orca native-chat/composer/pickers/use-native-chat-mention-files.ts uses
  // the same ranked paths, with a small result window for interactive typing.
  return rankQuickOpenFiles(query.replace(/\/$/, ''), files, 20).map(({ path }) => ({
    path,
    kind: directories.has(path) ? ('directory' as const) : ('file' as const),
  }))
}
