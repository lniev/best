import { parsePatch } from 'diff'
import type { CodeGuide, LocalTask } from '@best/contracts'
import { reviewable } from '../../filesystem/explorer'

const maxPatch = 512 * 1024
const maxRecords = 128
const maxHunks = 512
type Hunk = NonNullable<ReturnType<typeof parsePatch>[number]['hunks']>[number]
type File = CodeGuide['steps'][number]['files'][number]

export type Evidence = {
  path: string
  added: Map<number, string>
  removed: number
  isNew: boolean
  score: number
}

const codeExtensions = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'pyi', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'groovy',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'swift', 'm', 'mm',
  'rb', 'php', 'pl', 'pm', 'lua', 'r', 'dart', 'ex', 'exs', 'erl', 'clj', 'fs', 'fsx',
  'vue', 'svelte', 'astro', 'sql', 'graphql', 'gql', 'proto', 'sh', 'bash', 'zsh', 'css', 'scss', 'less', 'html',
])

const excludedDirectories = new Set([
  'dist', 'vendor', 'build', 'node_modules', 'generated', 'coverage', 'out', '__generated__',
])

const excludedNames = /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|cargo\.lock|poetry\.lock|gemfile\.lock|uv\.lock)$/i
const excludedCredentials = /^(?:credentials?|secrets?|id_rsa|id_ed25519|private[-_]?key|passwords?|api[-_]?keys?)(?:[^A-Za-z0-9]|$)/i
const excludedArtifacts = /\.(?:generated|d|min)\.[^./]+$/i
const excludedExtensions = /\.(?:min\.js|min\.css|map|snap|lock|zip|gz|tgz|br|7z|rar|jar|war|class|o|a|so|dylib|dll|exe|bin|wasm|pdf|png|jpe?g|gif|webp|ico|svg|mp[34]|mov|avi|ttf|woff2?|eot|otf|db|sqlite)$/i

function eligible(path: string): boolean {
  if (!reviewable(path)) return false
  const parts = path.split('/')
  const name = parts[parts.length - 1]
  if (parts.some((part) => part.startsWith('.') || excludedDirectories.has(part.toLowerCase()))) return false
  if (excludedNames.test(name) || excludedExtensions.test(name)) return false
  if (excludedCredentials.test(name) || excludedArtifacts.test(name)) return false
  const dot = name.lastIndexOf('.')
  return dot > 0 && codeExtensions.has(name.slice(dot + 1).toLowerCase())
}

function parseAdded(diff: string, path: string): Evidence | undefined {
  if (!diff || diff.length > maxPatch) return
  const files = parsePatch(diff)
  if (files.length !== 1) return
  const file = files[0]
  const isNew = file.oldFileName === '/dev/null'
  if (file.newFileName !== 'b/' + path || file.oldFileName !== (isNew ? '/dev/null' : 'a/' + path)) return
  const hunks = file.hunks ?? []
  if (!hunks.length || hunks.length > maxHunks) return
  const added = new Map<number, string>()
  let removed = 0
  let previousOldEnd = 0
  let previousNewEnd = 0
  for (const hunk of hunks) {
    if (hunk.newStart < 1 || hunk.oldStart < 1) return
    if (!Number.isInteger(hunk.oldStart) || !Number.isInteger(hunk.newStart)) return
    if (!Number.isInteger(hunk.oldLines) || !Number.isInteger(hunk.newLines)) return
    if (hunk.oldLines < 0 || hunk.newLines < 0) return
    if (hunk.oldLines === 0 && hunk.newLines === 0) return
    if (hunk.oldStart < previousOldEnd || hunk.newStart < previousNewEnd) return
    if (hunk.oldStart - previousOldEnd !== hunk.newStart - previousNewEnd) return
    if (!validateLines(hunk.lines, hunk)) return
    let newLine = hunk.newStart - 1
    let removedTrimmed = new Map<string, number>()
    const bump = (key: string) => removedTrimmed.set(key, (removedTrimmed.get(key) ?? 0) + 1)
    for (const line of hunk.lines) {
      const kind = line[0]
      if (kind === '\\') continue
      if (kind === ' ') {
        newLine++
        removedTrimmed = new Map()
        continue
      }
      if (kind === '-') {
        const content = line.slice(1).replace(/\r$/, '')
        const trimmed = content.trim()
        if (trimmed) bump(trimmed)
        removed++
        continue
      }
      if (kind !== '+') continue
      newLine++
      const content = line.slice(1).replace(/\r$/, '')
      const trimmed = content.trim()
      if (trimmed) {
        const count = removedTrimmed.get(trimmed) ?? 0
        if (count > 0) {
          if (count === 1) removedTrimmed.delete(trimmed)
          else removedTrimmed.set(trimmed, count - 1)
          continue
        }
      }
      if (isLogical(content)) added.set(newLine, content)
    }
    previousOldEnd = hunk.oldStart + hunk.oldLines
    previousNewEnd = hunk.newStart + hunk.newLines
  }
  if (added.size === 0) return
  let score = added.size
  for (const line of added.values()) {
    if (/\b(?:function|class|interface|type|enum|const|let|var|return|if|for|while|switch|try|catch|import|export|from|async|await|new|throw|def|struct|fn|func|impl|pub|match)\b/.test(line)) score += 2
    if (/[=<>!&|+\-*/%]/.test(line)) score += 1
  }
  score -= removed * 0.1
  if (/(?:^|\/)(?:tests?|__tests__|spec|fixtures?|mocks?|examples?|stories)(?:\/|\.)/i.test(path)) score *= 0.5
  return { path, added, removed, isNew, score }
}

function validateLines(lines: readonly string[], hunk: Hunk): boolean {
  let oldCount = 0
  let newCount = 0
  let previous: string | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (line.startsWith('\\')) {
      if (line !== '\\ No newline at end of file') return false
      if (previous === undefined || previous.startsWith('\\')) return false
      previous = line
      continue
    }
    const kind = line[0]
    if (kind !== ' ' && kind !== '-' && kind !== '+') return false
    if (kind === ' ' || kind === '-') oldCount++
    if (kind === ' ' || kind === '+') newCount++
    previous = line
  }
  if (oldCount !== hunk.oldLines || newCount !== hunk.newLines) return false
  return true
}

const stringLiteral = /^(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)$/

function isLogical(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed) return false
  if (/^(?:\/\/|\/\*|\*\/|\*|-->|<!--)/.test(trimmed)) return false
  if (/^#(?!\[)/.test(trimmed)) return false
  if ([...trimmed].every(c => '{}()[],;:.'.includes(c))) return false
  if (/^(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|(?:const|let|var)\s+\S+\s*=\s*require\(['"][^'"]+['"]\)|from\s+\S+\s+import\b|(?:use|package)\s+[A-Za-z])/.test(trimmed)) {
    return false
  }
  if (stringLiteral.test(trimmed.replace(/[;,]$/, ''))) return false
  return true
}

export function collectEvidence(task: LocalTask, verifiedVersions?: ReadonlyMap<string, string>): Evidence[] {
  const counts = new Map<string, number>()
  const changes = task.changes.slice(0, maxRecords)
  for (const change of changes) counts.set(change.path, (counts.get(change.path) ?? 0) + 1)
  const result: Evidence[] = []
  for (const change of changes) {
    if (change.canUndo !== true && verifiedVersions?.get(change.path) === undefined) continue
    if (change.undone) continue
    if (!change.diff || change.diff.length > maxPatch) continue
    if (counts.get(change.path) !== 1 || !eligible(change.path)) continue
    try {
      const evidence = parseAdded(change.diff, change.path)
      if (evidence) result.push(evidence)
    } catch {
      // 单个非法补丁不影响其它记录
    }
  }
  return result
}

export function matchesFile(file: File, evidence: Evidence): boolean {
  if (file.path !== evidence.path) return false
  if (!reviewable(file.path)) return false
  if (!Number.isInteger(file.startLine) || file.startLine < 1) return false
  const lines = file.code.split('\n').map((line) => line.replace(/\r$/, ''))
  if (file.code.endsWith('\n')) lines.pop()
  if (lines.length === 0) return false
  const endLine = file.startLine + lines.length - 1
  let covered = false
  for (const note of file.notes) {
    const noteEnd = note.endLine ?? note.line
    if (!Number.isInteger(note.line) || !Number.isInteger(noteEnd)) return false
    if (note.line < file.startLine || noteEnd > endLine || note.line > noteEnd) return false
    if (!covered) {
      for (let line = note.line; line <= noteEnd; line++) {
        if (evidence.added.has(line)) {
          covered = true
          break
        }
      }
    }
  }
  if (!covered) return false
  for (const [line, added] of evidence.added) {
    if (line < file.startLine || line > endLine) continue
    if (lines[line - file.startLine] !== added) return false
  }
  return true
}
