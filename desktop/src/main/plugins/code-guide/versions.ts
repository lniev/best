import { applyPatch, parsePatch, reversePatch } from 'diff'
import type { LocalTask } from '@best/contracts'
import { textOnly } from '../../filesystem/files'
import { openRepository } from '../../git/reader'
import type { Access } from '../../projects/access'

const maxPatch = 512 * 1024
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export type Prior = { text: string; source: 'turn' | 'git' }
type Hunk = NonNullable<ReturnType<typeof parsePatch>[number]['hunks']>[number]

export function previousVersion(history: readonly LocalTask[], path: string, text: string): Prior | undefined {
  let last: LocalTask['changes'][number] | undefined
  outer: for (let index = history.length - 1; index >= 0; index--) {
    const changes = history[index].changes
    for (let change = changes.length - 1; change >= 0; change--) {
      const row = changes[change]
      if (!row.undone && row.path === path) {
        last = row
        break outer
      }
    }
  }
  if (!last || !last.diff || last.diff.length > maxPatch) return
  try {
    const files = parsePatch(last.diff)
    if (files.length !== 1) return
    const file = files[0]
    const added = file.oldFileName === '/dev/null'
    if (file.newFileName !== 'b/' + path || file.oldFileName !== (added ? '/dev/null' : 'a/' + path)) return
    if (!file.hunks.length || file.hunks.length > 512) return
    const expectedHunks: { hunk: Hunk; oldLines: string[]; newLines: string[] }[] = []
    for (const hunk of file.hunks) {
      const expected = linesOfHunk(hunk)
      if (!expected) return
      expectedHunks.push({ hunk, ...expected })
    }
    const textLines = text.split('\n')
    for (const { hunk, newLines } of expectedHunks) {
      if (!linesMatchAt(textLines, hunk.newStart - 1, newLines)) return
    }
    const prior = applyPatch(text, reversePatch(file), { autoConvertLineEndings: false })
    if (prior === false) return
    if (applyPatch(prior, file, { autoConvertLineEndings: false }) !== text) return
    const priorLines = prior.split('\n')
    for (const { hunk, oldLines } of expectedHunks) {
      if (!linesMatchAt(priorLines, hunk.oldStart - 1, oldLines)) return
    }
    if (added) return prior === '' ? { text: '', source: 'turn' } : undefined
    textOnly(prior, 'preview')
    return { text: prior, source: 'turn' }
  } catch {
    return
  }
}

function linesOfHunk(hunk: Hunk): { oldLines: string[]; newLines: string[] } | undefined {
  const oldLines: string[] = []
  const newLines: string[] = []
  for (const line of hunk.lines) {
    if (line.startsWith('\\')) continue
    const kind = line[0]
    if (kind === ' ' || kind === '-') oldLines.push(line.slice(1))
    else if (kind !== '+') return undefined
    if (kind === ' ' || kind === '+') newLines.push(line.slice(1))
  }
  if (oldLines.length !== hunk.oldLines || newLines.length !== hunk.newLines) return undefined
  return { oldLines, newLines }
}

function linesMatchAt(lines: readonly string[], start: number, expected: readonly string[]): boolean {
  if (expected.length === 0) return start >= 0
  if (start < 0 || start + expected.length > lines.length) return false
  for (let index = 0; index < expected.length; index++) {
    if (lines[start + index] !== expected[index]) return false
  }
  return true
}

export function gitVersions(grant: Access, signal: AbortSignal): (path: string) => Promise<Prior | undefined> {
  let repo: ReturnType<typeof openRepository>
  let opened = false
  let head: Promise<string | undefined> | undefined
  let budget: AbortSignal | undefined
  return async (path) => {
    if (signal.aborted) throw signal.reason ?? new Error('Aborted')
    budget ??= AbortSignal.any([signal, AbortSignal.timeout(2000)])
    try {
      if (!opened) {
        opened = true
        repo = openRepository(grant, budget)
      }
      if (!repo) return
      head ??= repo.run(['rev-parse', '--verify', 'HEAD'], 128).then(
        (out) => {
          const sha = out.toString('ascii').trim()
          return shaPattern.test(sha) ? sha : undefined
        },
        () => undefined,
      )
      const sha = await head
      if (!sha) return
      const out = await repo.run(['ls-tree', '-z', sha, '--', path], 4096)
      const entry = out.toString('utf8')
      const tail = '\t' + path + '\0'
      if (!entry.endsWith(tail)) return
      const header = entry.slice(0, -tail.length)
      const match = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(header)
      if (!match) return
      const text = await repo.blob(match[2])
      textOnly(text, 'preview')
      return { text, source: 'git' }
    } catch {
      if (signal.aborted) throw signal.reason ?? new Error('Aborted')
      return
    }
  }
}
