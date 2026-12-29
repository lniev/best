import { textOnly } from './files'

const header = /^@@ -(\d{1,7})(?:,(\d{1,7}))? \+(\d{1,7})(?:,(\d{1,7}))? @@(?: .*)?$/
const noNewline = '\\ No newline at end of file'

// Codex update evidence contains only unified hunks. A normal patch tool
// may relocate a hunk or ignore trailing prose. Neither is evidence that
// these exact bytes followed the previous edit at the declared positions.
export function exactUpdate(before: string, patch: string): string | undefined {
  if (!patch.startsWith('@@ ') || patch.length > 512 * 1024) return
  const input = before.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const output: string[] = []
  const rows = patch.split('\n')
  if (rows.at(-1) === '') rows.pop()
  let old = 0
  let index = 0
  let hunks = 0
  while (index < rows.length) {
    const match = header.exec(rows[index++])
    if (!match || ++hunks > 512) return
    const removed = Number(match[2] ?? 1)
    const added = Number(match[4] ?? 1)
    // A zero-length range is anchored *after* the numbered line.
    const from = Number(match[1]) - (removed ? 1 : 0)
    const to = Number(match[3]) - (added ? 1 : 0)
    if (from < old || from + removed > input.length || to !== output.length + from - old) return
    while (old < from) output.push(input[old++])
    let edited = false
    while (old < from + removed || output.length < to + added) {
      const row = rows[index++]
      if (!row || ![' ', '-', '+'].includes(row[0])) return
      const unterminated = rows[index] === noNewline
      if (unterminated) index++
      const line = row.slice(1) + (unterminated ? '' : '\n')
      if (row[0] !== '+' && input[old++] !== line) return
      if (row[0] !== '-') output.push(line)
      if (row[0] !== ' ') edited = true
    }
    if (!edited || old !== from + removed || output.length !== to + added) return
  }
  while (old < input.length) output.push(input[old++])
  if (output.some((line, i) => i < output.length - 1 && !line.endsWith('\n'))) return
  const after = output.join('')
  try {
    textOnly(after, 'preview')
    return after
  } catch {
    return
  }
}
