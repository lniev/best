import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { openRepository } from '../git/reader'
import { identity, localToolsAvailable, type Access } from '../projects/access'
import { reviewable } from './explorer'
import { snapshot, target, type Snapshot } from './files'

type Baseline = Map<string, Snapshot | null>
type Repository = NonNullable<ReturnType<typeof openRepository>>
const complete = new WeakMap<Baseline, { project: Access; index: string; dirty: Set<string> }>()
const budgetMs = 180
const maxBytes = 4 * 1024 * 1024
const fileBytes = 256 * 1024
const listingBytes = 128 * 1024
const conversions = ['filter', 'ident', 'working-tree-encoding', 'eol', 'text', 'crlf']

function indexStamp(repository: Repository) {
  const file = lstatSync(join(repository.git, 'index'), { bigint: true, throwIfNoEntry: false })
  if (!file?.isFile() || file.nlink !== 1n) return
  return [identity(file), file.ctimeNs, file.mtimeNs, file.size].join(':')
}

function key(path: string) {
  return path.normalize().toLowerCase()
}

// Capture only dirtied files. Never interpret a missing map entry as an absent file.
// Like Orca's git-checkpoint-seed.ts, a clean shortcut requires a complete Git
// listing. Keep Best's read-only sandbox and do not create commits or scratch indexes.
export function turnBaseline(project: Access, signal: AbortSignal): Promise<Baseline> | undefined {
  if (!localToolsAvailable || signal.aborted) return
  try {
    const deadline = performance.now() + budgetMs
    const limited = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)])
    const repository = openRepository(project, limited)
    if (repository) return capture(project, repository, limited, deadline)
  } catch {
    // This is an optional aid for agents that first report paths after writing.
  }
}

async function capture(project: Access, git: Repository, signal: AbortSignal, deadline: number) {
  const files: Baseline = new Map()
  let total = 0
  let slice = performance.now()
  const expired = () => signal.aborted || performance.now() >= deadline
  const dirty = new Set<string>()
  async function collect(data: Buffer, tracked: boolean) {
    for (let offset = 0; offset < data.length;) {
      if (performance.now() - slice >= 4) {
        await setImmediate()
        slice = performance.now()
      }
      if (expired()) return false
      const end = data.indexOf(0, offset)
      if (end < offset || end - offset > 8192) return false
      const row = data.toString('utf8', offset, end)
      offset = end + 1
      if (row.includes('\ufffd') || (tracked && row[2] !== ' ')) return false
      const path = tracked ? row.slice(3) : row
      const name = key(path)
      if (dirty.has(name)) continue
      dirty.add(name)
      if (files.size >= 64 || total >= maxBytes || !reviewable(path)) continue
      try {
        const stat = lstatSync(target(project, path).absolute, { throwIfNoEntry: false })
        if (stat && (stat.size > fileBytes || total + stat.size > maxBytes)) continue
        const file = snapshot(project, path, 'preview')
        if (!file && !(tracked && row.slice(0, 2).includes('D'))) continue
        const bytes = file ? Buffer.byteLength(file.text) : 0
        if (bytes > fileBytes || total + bytes > maxBytes) continue
        files.set(path, file)
        total += bytes
      } catch {
        // A link, oversized/binary file or racing edit cannot supply a before-image.
      }
    }
    return true
  }
  try {
    const index = indexStamp(git)
    // A bounded porcelain v1 record is XY + space + path + NUL. Disable rename
    // folding so both the removed and added paths participate in the dirty set.
    const tracked = git.run(
      ['status', '--porcelain=v1', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=no'],
      listingBytes,
    )
    const others = git
      .run(
        [
          'ls-files',
          '-z',
          '--others',
          '--exclude-standard',
          '--exclude=.*',
          ...['node_modules', 'dist', 'build', 'coverage', 'out'].map((name) => '--exclude=' + name + '/'),
        ],
        listingBytes,
      )
      .catch(() => undefined)
    if (!(await collect(await tracked, true))) return files
    const extra = await others
    if (!extra || !(await collect(extra, false))) return files
    git.current()
    if (index && !expired() && indexStamp(git) === index) complete.set(files, { project, index, dirty })
  } catch {
    // Partial captures can supply exact files, never evidence that another path was clean.
  }
  return files
}

// For an agent-reported diff only. The caller still has to prove byte-for-byte
// equality with the prior content reconstructed independently from that diff.
export async function cleanBaseline(
  project: Access,
  path: string,
  signal: AbortSignal,
  baseline?: Baseline,
): Promise<string | undefined> {
  const proof = baseline && complete.get(baseline)
  if (
    !proof ||
    signal.aborted ||
    proof.project !== project ||
    !reviewable(path) ||
    proof.dirty.has(key(path))
  )
    return
  try {
    const git = openRepository(project, AbortSignal.any([signal, AbortSignal.timeout(400)]))
    if (!git || indexStamp(git) !== proof.index) return
    const stat = lstatSync(target(project, path).absolute, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) return
    // Only a normal stage-zero entry, excluding skip-worktree and assume-unchanged.
    // Avoid Git's content conversions (Orca git-checkpoint-capture-config.ts).
    const [entry, autocrlf, attributes] = await Promise.all([
      git.run(['ls-files', '--stage', '-v', '-z', '--', path], 8192),
      git.run(['config', '--no-includes', '--get', '--default=false', 'core.autocrlf'], 128),
      git.run(['check-attr', '-z', ...conversions, '--', path], 32768),
    ])
    const match = /^H 100(?:644|755) ([a-f0-9]+) 0\t([^\0]+)\0$/.exec(entry.toString())
    if (!match || match[2] !== path || !/^(false|no|off|0)$/i.test(autocrlf.toString().trim())) return
    const fields = attributes.toString().split('\0')
    if (fields.length !== conversions.length * 3 + 1) return
    for (const [i, name] of conversions.entries()) {
      const value = fields[3 * i + 2]
      if (
        fields[3 * i] !== path ||
        fields[3 * i + 1] !== name ||
        (value !== 'unspecified' && value !== 'unset')
      )
        return
    }
    const text = await git.blob(match[1])
    if (indexStamp(git) === proof.index) return text
  } catch {
    // Do not fall back to HEAD or infer an empty preimage on a Git read failure.
  }
}
