import { diffArrays } from 'diff'
import type { CodeGuide } from '@best/contracts'
import type { Prior } from './versions'

const CONTEXT = 3
const MAX_CODE = 150
const MAX_BEFORE = 180
const MAX_DIFF_LINES = 50_000

function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

type Block = { oldStart: number; oldEnd: number; curStart: number; curEnd: number }
type Piece = Pick<CodeGuide['steps'][number]['files'][number], 'code' | 'startLine' | 'before'>

export function excerpt(text: string, prior: Prior | undefined, fromLine: number, toLine: number): Piece {
  const cur = linesOf(text)
  const start = Math.max(0, fromLine - 1 - CONTEXT)
  const end = Math.min(cur.length, toLine + CONTEXT)
  const original: Piece = {
    startLine: start + 1,
    code: cur.slice(start, end).join('\n'),
  }
  if (end - start > MAX_CODE || !prior) return original

  const old = linesOf(prior.text)
  if (old.length === 0) {
    return { ...original, before: { startLine: 1, code: '', source: prior.source } }
  }
  if (old.length > MAX_DIFF_LINES || cur.length > MAX_DIFF_LINES) return original
  const parts = diffArrays(old, cur, { timeout: 50, maxEditLength: 4096 })
  if (!parts) return original

  const blocks: Block[] = []
  let o = 0
  let c = 0
  for (const part of parts) {
    const len = part.count ?? part.value.length
    if (part.added || part.removed) {
      const last = blocks[blocks.length - 1]
      if (last && last.curEnd === c && last.oldEnd === o) {
        if (part.added) last.curEnd += len
        else last.oldEnd += len
      } else {
        blocks.push(
          part.added
            ? { oldStart: o, oldEnd: o, curStart: c, curEnd: c + len }
            : { oldStart: o, oldEnd: o + len, curStart: c, curEnd: c },
        )
      }
    }
    if (part.added) c += len
    else if (part.removed) o += len
    else {
      o += len
      c += len
    }
  }

  const hit = blocks.filter((b) => {
    if (b.curEnd > b.curStart) return b.curEnd > start && b.curStart < end
    return (
      (b.curStart > start && b.curStart < end) ||
      (b.curStart === 0 && start === 0) ||
      (b.curStart === cur.length && end === cur.length)
    )
  })
  if (hit.length === 0) return original
  const first = hit[0]
  const last = hit[hit.length - 1]
  const ws = Math.min(start, first.curStart)
  const we = Math.max(end, last.curEnd)
  if (we - ws > MAX_CODE) return original
  const oldStart = first.oldStart - (first.curStart - ws)
  const oldEnd = last.oldEnd + (we - last.curEnd)
  if (oldStart < 0 || oldEnd > old.length || oldEnd < oldStart) return original
  if (oldEnd - oldStart > MAX_BEFORE) return original

  const out: Piece = { startLine: ws + 1, code: cur.slice(ws, we).join('\n') }
  const onlyAdded = oldStart === oldEnd
  if (onlyAdded) {
    if (out.code === '') return original
    return { ...out, before: { startLine: oldStart + 1, code: '', source: prior.source } }
  }
  const beforeCode = old.slice(oldStart, oldEnd).join('\n')
  if (!beforeCode || beforeCode === out.code) return original
  return {
    ...out,
    before: { startLine: oldStart + 1, code: beforeCode, source: prior.source },
  }
}
