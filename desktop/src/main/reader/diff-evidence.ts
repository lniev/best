import { isUtf8 } from 'node:buffer'
import { types } from 'node:util'
import type { Evidence, ReaderRun, Span } from './index'

type Pair = ReaderRun['pair']
type Lines = { bytes: Uint8Array; starts: Uint32Array; count: number }
export type CheckedSpan = Span & { left: number; right: number; removed: number; added: number }

const maxLines = 262144
const maxEdits = 4096
const maxCompared = 128 * 1024 * 1024
export const maxInput = 8 * 1024 * 1024

function check(value: unknown): asserts value {
  if (!value) throw new Error('文档对比结果无效')
}

export function boundary(bytes: Uint8Array, offset: number) {
  return (
    Number.isSafeInteger(offset) &&
    offset >= 0 &&
    offset <= bytes.length &&
    (offset === 0 || offset === bytes.length || bytes[offset - 1] === 10)
  )
}

function index(bytes: Uint8Array, starts: Uint32Array): Lines {
  check(types.isUint8Array(bytes) && types.isArrayBuffer(bytes.buffer) && isUtf8(bytes))
  let count = 0
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10 || i === bytes.length - 1) {
      check(++count < starts.length)
      starts[count] = i + 1
    }
  }
  return { bytes, starts, count }
}

export function indexPair(pair: Pair, fileBytes: number, inputBytes: number) {
  check(Array.isArray(pair) && pair.length === 2 && pair[0].length <= fileBytes && pair[1].length <= fileBytes)
  check(pair[0].length + pair[1].length <= inputBytes && inputBytes <= maxInput)
  const starts = new Uint32Array(Math.min(maxLines, pair[0].length + pair[1].length) + 2)
  const left = index(pair[0], starts.subarray(0, starts.length - 1))
  const right = index(pair[1], starts.subarray(left.count + 1))
  return { left, right }
}

function lineAt({ bytes, starts, count }: Lines, offset: number) {
  check(boundary(bytes, offset))
  let lo = 0,
    hi = count
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (starts[mid] < offset) lo = mid + 1
    else hi = mid
  }
  check(starts[lo] === offset)
  return lo
}

// Only plain data as emitted by B2. Never call a supplied getter while
// validating the snapshot or keep a reference to a supplied span.
function fields(value: object, keys: string[]) {
  check(value && !types.isProxy(value) && Object.getPrototypeOf(value) === Object.prototype)
  check(Reflect.ownKeys(value).length === keys.length)
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    check(field?.enumerable && 'value' in field)
  }
}

function inspect(evidence: Evidence, a: Lines, b: Lines) {
  fields(evidence, ['changed', 'spans'])
  const { changed, spans } = evidence
  check(Array.isArray(spans) && !types.isProxy(spans) && spans.length <= maxEdits)
  check(changed === Boolean(spans.length))
  check(Reflect.ownKeys(spans).length === spans.length + 1)
  const result: CheckedSpan[] = []
  let leftEnd = 0,
    rightEnd = 0
  for (let i = 0; i < spans.length; i++) {
    const item: Span = Object.getOwnPropertyDescriptor(spans, i)?.value
    fields(item, ['leftStart', 'leftEnd', 'rightStart', 'rightEnd'])
    const left = lineAt(a, item.leftStart),
      right = lineAt(b, item.rightStart)
    const removed = lineAt(a, item.leftEnd) - left,
      added = lineAt(b, item.rightEnd) - right
    check(removed >= 0 && added >= 0 && removed + added > 0)
    check(leftEnd <= item.leftStart && rightEnd <= item.rightStart && (!i || leftEnd < item.leftStart))
    const l = a.bytes.subarray(leftEnd, item.leftStart),
      r = b.bytes.subarray(rightEnd, item.rightStart)
    check(Buffer.compare(l, r) === 0)
    check(
      Buffer.compare(
        a.bytes.subarray(item.leftStart, item.leftEnd),
        b.bytes.subarray(item.rightStart, item.rightEnd),
      ) !== 0,
    )
    result.push({ ...item, left, right, removed, added })
    leftEnd = item.leftEnd
    rightEnd = item.rightEnd
  }
  check(Buffer.compare(a.bytes.subarray(leftEnd), b.bytes.subarray(rightEnd)) === 0)
  return result
}

// A larger replacement could pass all gap checks and disclose unchanged
// lines. Recheck X6's deterministic path, including duplicate-line ties.
// Two frontiers carry the furthest x and whether its path matched every
// claimed equal run so far. No quadratic backtrace in the main process.
function* verifyPath(a: Lines, b: Lines, changes: CheckedSpan[]) {
  if (!changes.length) return
  let compared = 0
  // Pause inside long equal runs as well as between frontier rows. Count
  // bytes separately: two adjacent probes can compare multi-MiB lines.
  let probes = 0
  let checkpoint = 0
  function pause() {
    if (++probes < 32768 && compared - checkpoint < 1024 * 1024) return false
    probes = 0
    checkpoint = compared
    return true
  }
  function equal(x: number, y: number) {
    const i = a.starts[x],
      j = b.starts[y],
      n = a.starts[x + 1] - i
    if (n !== b.starts[y + 1] - j) return false
    compared += n
    check(compared <= maxCompared)
    // Keep short-line probes allocation-free. Large lines benefit from
    // native comparison, especially when they differ at the final byte.
    if (n >= 256) return Buffer.compare(a.bytes.subarray(i, i + n), b.bytes.subarray(j, j + n)) === 0
    for (let k = 0; k < n; k++) if (a.bytes[i + k] !== b.bytes[j + k]) return false
    return true
  }

  let prefix = 0,
    n = a.count,
    m = b.count
  while (prefix < n && prefix < m && equal(prefix, prefix)) {
    prefix++
    if (pause()) yield
  }
  while (prefix < n && prefix < m && equal(n - 1, m - 1)) {
    n--
    m--
    if (pause()) yield
  }
  const first = changes[0],
    last = changes[changes.length - 1]
  check(
    first.left === prefix && first.right === prefix && last.left + last.removed === n && last.right + last.added === m,
  )
  if (prefix === n || prefix === m) {
    check(changes.length === 1)
    return
  }

  // A segment ends at a fixed edit depth. All other depths must have
  // zero matched lines. This also rejects an invented split or merge.
  let cost = 0
  const ends = new Map<number, CheckedSpan>()
  for (const s of changes) {
    cost += s.removed + s.added
    check(cost <= maxEdits)
    ends.set(cost, s)
  }
  let prev = new Int32Array(cost + 1),
    next = new Int32Array(cost + 1)
  let valid = new Uint8Array(cost + 1),
    matches = new Uint8Array(cost + 1)
  prev[0] = prefix
  valid[0] = 1
  for (let d = 1; d <= cost; d++) {
    const end = ends.get(d)
    for (let i = 0; i <= d; i++) {
      if (pause()) yield
      let del = i > 0 ? prev[i - 1] : -1,
        ins = i < d ? prev[i] : -1
      if (del === n) del = -1
      if (ins >= 0 && ins + d - 1 - 2 * i === m) ins = -1
      if (del < 0 && ins < 0) {
        next[i] = -1
        continue
      }
      const insert = ins > del
      const start = insert ? ins : del + 1
      let x = start,
        y = x + d - 2 * i
      while (x < n && y < m && equal(x, y)) {
        x++
        y++
        if (pause()) yield
      }
      next[i] = x
      const aligned = end
        ? start === end.left + end.removed && start + d - 2 * i === end.right + end.added
        : x === start
      matches[i] = aligned ? valid[insert ? i : i - 1] : 0
      if (x === n && y === m) {
        check(d === cost && matches[i] === 1)
        return
      }
    }
    ;[prev, next] = [next, prev]
    ;[valid, matches] = [matches, valid]
  }
  throw new Error('文档对比结果无效')
}

export function prepareDiff(evidence: Evidence, indexed: ReturnType<typeof indexPair>) {
  const { left, right } = indexed
  // Snapshot all numbers before the first suspension. Never use the
  // caller's evidence across an event-loop boundary.
  const changes = inspect(evidence, left, right)
  return verify()

  function* verify() {
    yield* verifyPath(left, right, changes)
    return changes
  }
}

export function verifyDiff(evidence: Evidence, indexed: ReturnType<typeof indexPair>) {
  const verification = prepareDiff(evidence, indexed)
  for (;;) {
    const step = verification.next()
    if (step.done) return step.value
  }
}
