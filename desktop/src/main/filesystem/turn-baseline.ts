import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { openRepository } from '../git/reader'
import { identity, localToolsAvailable, type Access } from '../projects/access'
import { reviewable } from './explorer'
import { snapshot, target, type Snapshot } from './files'

type Baseline = Map<string, Snapshot | null>
type Repository = NonNullable<ReturnType<typeof openRepository>>
const complete = new WeakMap<Baseline, { project: Access; index: string; dirty: Set<string>; capturedAt: number }>()
const budgetMs = 180
const maxBytes = 4 * 1024 * 1024
const fileBytes = 256 * 1024
const listingBytes = 128 * 1024
const conversions = ['filter', 'ident', 'working-tree-encoding', 'eol', 'text', 'crlf']
const regularEntry = /^H 100(644|755) ([a-f0-9]+) 0\t([^\0]+)\0$/
const untracked = [
  '--others',
  '--exclude-standard',
  '--exclude=.*',
  ...['node_modules', 'dist', 'build', 'coverage', 'out'].map((name) => '--exclude=' + name + '/'),
]

function dirtyPaths(git: Repository) {
  // XY + space + path + NUL. Disable rename folding so both paths participate.
  const tracked = git.run(
    ['status', '--porcelain=v1', '-z', '--no-renames', '--ignore-submodules=all', '--untracked-files=no'],
    listingBytes,
  )
  const others = git.run(['ls-files', '-z', ...untracked], listingBytes).catch(() => undefined)
  return { tracked, others }
}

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
    const { tracked, others } = dirtyPaths(git)
    if (!(await collect(await tracked, true))) return files
    const extra = await others
    if (!extra || !(await collect(extra, false))) return files
    git.current()
    if (index && !expired() && indexStamp(git) === index)
      complete.set(files, { project, index, dirty, capturedAt: Date.now() })
  } catch {
    // Partial captures can supply exact files, never evidence that another path was clean.
  }
  return files
}

// Unreported script writes have no authoritative file list. Supply only
// candidates for the caller's timing, ownership and on-disk version checks.
export async function commandCandidates(
  project: Access,
  signal: AbortSignal,
  baseline?: Baseline,
): Promise<string[]> {
  const proof = baseline && complete.get(baseline)
  if (!baseline || !proof || proof.project !== project || signal.aborted) return []
  try {
    const git = openRepository(project, AbortSignal.any([signal, AbortSignal.timeout(400)]))
    if (!git || indexStamp(git) !== proof.index) return []
    const { tracked, others } = dirtyPaths(git)
    const [modified, added] = await Promise.all([tracked, others])
    if (!added || indexStamp(git) !== proof.index) return []
    const paths = new Set<string>()
    for (const [data, offset] of [[modified, 3], [added, 0]] as const) {
      for (const row of data.toString().split('\0')) {
        if (paths.size >= 256) break
        if (!row) continue
        const path = row.slice(offset)
        if (reviewable(path) && !proof.dirty.has(key(path))) paths.add(path)
      }
    }
    // A previously dirty file might now be clean, or an untracked one gone.
    for (const path of baseline.keys()) paths.add(path)
    return [...paths]
  } catch {
    return []
  }
}

// For an agent-reported diff only. The caller still has to prove byte-for-byte
// equality with the prior content reconstructed independently from that diff.
export async function cleanBaseline(
  project: Access,
  path: string,
  signal: AbortSignal,
  baseline?: Baseline,
): Promise<string | undefined> {
  return (await beforeImage(project, path, signal, baseline, false))?.text
}

// Preview-only. Undefined is unknown; null requires evidence of absence.
export function commandBaseline(project: Access, path: string, signal: AbortSignal, baseline?: Baseline) {
  return beforeImage(project, path, signal, baseline, true)
}

async function beforeImage(
  project: Access,
  path: string,
  signal: AbortSignal,
  baseline: Baseline | undefined,
  command: boolean,
): Promise<Snapshot | null | undefined> {
  const proof = baseline && complete.get(baseline)
  if (!baseline || !proof || signal.aborted || proof.project !== project || !reviewable(path)) return
  const dirty = proof.dirty.has(key(path))
  if (dirty && (!command || !baseline.has(path))) return
  try {
    const git = openRepository(project, AbortSignal.any([signal, AbortSignal.timeout(400)]))
    if (!git || indexStamp(git) !== proof.index) return
    const stat = lstatSync(target(project, path).absolute, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (command && stat.size > fileBytes))) return
    const entry = git.run(['ls-files', '--stage', '-v', '-z', ...(command ? untracked : []), '--', path], 8192)
    if (command) {
      const row = (await entry).toString()
      if (indexStamp(git) !== proof.index) return
      const other = row === '? ' + path + '\0'
      if (dirty) {
        if (other || (!row && !stat) || regularEntry.exec(row)?.[3] === path) return baseline.get(path)
        return
      }
      // An existing ignored path can become visible after an ignore-rule edit.
      // Never interpret an omitted or pre-existing file as a new creation.
      if (other) return stat && stat.birthtimeMs >= proof.capturedAt ? null : undefined
    }
    // Only a normal stage-zero entry, excluding skip-worktree and assume-unchanged.
    // Avoid Git's content conversions (Orca git-checkpoint-capture-config.ts).
    const [listed, autocrlf, attributes] = await Promise.all([
      entry,
      git.run(['config', '--no-includes', '--get', '--default=false', 'core.autocrlf'], 128),
      git.run(['check-attr', '-z', ...conversions, '--', path], 32768),
    ])
    const match = regularEntry.exec(listed.toString())
    if (!match || match[3] !== path || !/^(false|no|off|0)$/i.test(autocrlf.toString().trim())) return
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
    const text = await git.blob(match[2])
    if (command && Buffer.byteLength(text) > fileBytes) return
    if (indexStamp(git) === proof.index) return { text, mode: parseInt(match[1], 8), version: 'index' }
  } catch {
    // Do not fall back to HEAD or infer an empty preimage on a Git read failure.
  }
}
