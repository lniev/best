// Orca 1.4.214 · MIT · see desktop/third-party/orca-LICENSE.txt
// Extracted from native-chat-unified-patch.ts and native-chat-diff.ts.
// The host enforces the overall patch budget before parsing.
import { decodeGitCQuotedPath } from './git-cquoted-path'

export const FILE_SECTION_START =
  /^(?:diff |index |old mode |new mode |new file mode |deleted file mode |similarity index |dissimilarity index |rename |copy |Binary files )/

export function isFileHeaderPair(lines: readonly string[], index: number): boolean {
  return (lines[index] ?? '').startsWith('--- ') && (lines[index + 1] ?? '').startsWith('+++ ')
}

const GIT_DIFF_HEADER = 'diff --git '
const GIT_FILE_MODE = /^(new|deleted) file mode [0-7]{6}$/

export type UnifiedPatchSection = {
  /** Null when the patch text named no file, leaving it to the caller. */
  path: string | null
  oldPath: string | null
  changeKind: 'added' | 'deleted' | 'edited' | 'renamed'
  /** Opened by a `diff --git` line rather than by text that merely looks like file headers. */
  fromGitHeader: boolean
  body: string
}

type Section = {
  rows: string[]
  oldPath: string | null
  newPath: string | null
  named: boolean
  /** A `--- `/`+++ ` pair already named this section, so the next one is a new file. */
  hasHeaderPair: boolean
  /** Only a `diff --git` header states both sides of a move as such. A bare
   *  pair with differing paths is just as likely two directories compared. */
  fromGitHeader: boolean
}

/** One section per file; otherwise multi-file patches would place every row/number under the first filename. */
export function unifiedPatchSections(text: string): {
  sections: UnifiedPatchSection[]
} {
  const rows = text.split(/\r?\n/)
  if (text.endsWith('\n')) rows.pop()
  const sections: Section[] = []
  let current: Section | null = null
  let inHunk = false

  const open = (): Section => {
    const section: Section = {
      rows: [],
      oldPath: null,
      newPath: null,
      named: false,
      hasHeaderPair: false,
      fromGitHeader: false
    }
    sections.push(section)
    return section
  }

  for (let index = 0; index < rows.length; index += 1) {
    const raw = rows[index] ?? ''
    if (raw.startsWith(GIT_DIFF_HEADER)) {
      const paths = gitHeaderPaths(rows, index)
      current = open()
      current.oldPath = paths.oldPath
      current.newPath = paths.newPath
      current.named = true
      current.fromGitHeader = true
      inHunk = false
      continue
    }
    // Inside a hunk, header pairs end a file only when immediately followed by column-zero @@; literal removed --/added ++ content cannot satisfy that.
    // This supports multi-file patches without diff --git boundaries.
    if (isFileHeaderPair(rows, index) && (!inHunk || (rows[index + 2] ?? '').startsWith('@@'))) {
      // First pair names the current diff --git section; later pairs open files in header-only patches.
      if (!current || current.hasHeaderPair) {
        current = open()
      }
      current.oldPath = sourceHeaderPath(rows[index] ?? '')
      current.newPath = sourceHeaderPath(rows[index + 1] ?? '')
      current.named = true
      current.hasHeaderPair = true
      inHunk = false
      index += 1
      continue
    }
    if (raw.startsWith('@@')) {
      inHunk = true
    } else if (FILE_SECTION_START.test(raw)) {
      inHunk = false
    }
    current ??= open()
    current.rows.push(raw)
  }

  return {
    sections: sections.map((section) => ({
      path: section.newPath ?? section.oldPath,
      oldPath: sectionChangeKind(section) === 'renamed' ? section.oldPath : null,
      changeKind: sectionChangeKind(section),
      fromGitHeader: section.fromGitHeader,
      body: section.rows.join('\n')
    }))
  }
}

function sectionChangeKind(section: Section): UnifiedPatchSection['changeKind'] {
  if (!section.named) {
    return 'edited'
  }
  if (section.newPath === null) {
    return 'deleted'
  }
  if (section.oldPath === null) {
    return 'added'
  }
  if (section.oldPath === section.newPath) {
    return 'edited'
  }
  // Only explicit Git headers prove moves; bare differing paths may compare directories.
  return section.fromGitHeader ? 'renamed' : 'edited'
}

/** `--- a/<path>` / `+++ b/<path>`, where the absent side is `/dev/null` and a
 *  trailing tab introduces the timestamp some producers append. */
function sourceHeaderPath(line: string): string | null {
  const value = line.slice(4)
  const tab = value.indexOf('\t')
  return patchHeaderPath(tab === -1 ? value.trim() : value.slice(0, tab))
}

function patchHeaderPath(value: string): string | null {
  const path = decodeGitCQuotedPath(value)
  return path === '' || path === '/dev/null' ? null : path.replace(/^[ab]\//, '')
}

function gitPathSeparator(paths: string, rows: readonly string[], index: number): number {
  // Git escapes embedded quotes. Spaces and even ' b/' can occur inside a quoted path.
  const quotedDestination = paths.indexOf(' "b/')
  if (quotedDestination !== -1) {
    return quotedDestination
  }
  if (paths.startsWith('"')) {
    return paths.lastIndexOf('" b/') + 1
  }
  const last = paths.lastIndexOf(' b/')
  if (last <= 0 || !paths.startsWith('a/') || paths.indexOf(' b/') === last) {
    return last
  }

  // Unquoted paths may contain the separator. Trust rename metadata only if it reproduces the header.
  const next = rows[index + 1] ?? ''
  const modeChange =
    /^old mode [0-7]{6}$/.test(next) && /^new mode [0-7]{6}$/.test(rows[index + 2] ?? '')
  const similarity = index + (modeChange ? 3 : 1)
  if (/^similarity index (?:100|\d{1,2})%$/.test(rows[similarity] ?? '')) {
    const from = /^rename from (.+)$/s.exec(rows[similarity + 1] ?? '')?.[1]
    const to = /^rename to (.+)$/s.exec(rows[similarity + 2] ?? '')?.[1]
    if (from && to && paths === `a/${from} b/${to}`) {
      return from.length + 2
    }
  } else if (
    modeChange ||
    GIT_FILE_MODE.test(next) ||
    /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/.test(next)
  ) {
    const middle = (paths.length - 1) / 2
    if (
      Number.isInteger(middle) &&
      paths.startsWith(' b/', middle) &&
      paths.slice(2, middle) === paths.slice(middle + 3)
    ) {
      return middle
    }
  }
  return last
}

function gitHeaderPaths(
  rows: readonly string[],
  index: number
): { oldPath: string | null; newPath: string | null } {
  const rest = (rows[index] ?? '').slice(GIT_DIFF_HEADER.length)
  const split = gitPathSeparator(rest, rows, index)
  if (split <= 0) {
    return { oldPath: null, newPath: null }
  }
  const oldPath = patchHeaderPath(rest.slice(0, split))
  const newPath = patchHeaderPath(rest.slice(split + 1))
  const mode = oldPath === newPath && GIT_FILE_MODE.exec(rows[index + 1] ?? '')?.[1]
  return {
    oldPath: mode === 'new' ? null : oldPath,
    newPath: mode === 'deleted' ? null : newPath
  }
}
