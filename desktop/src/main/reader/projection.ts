import { createHash } from 'node:crypto'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { boundary, indexPair, maxInput, prepareDiff, type CheckedSpan } from './diff-evidence'
import type { ReaderRun, Stop } from './index'
import type { PairPolicy } from './selection'
import { deferred } from './transport'

export type DiffLimits = Pick<PairPolicy<unknown>, 'fileBytes' | 'inputBytes' | 'ttlMs' | 'cleanupMs'>
export type DiffSession = Readonly<{ signal: AbortSignal }>
export type DiffAuthority = Readonly<{
  signal: AbortSignal
  current(): boolean
  permits(session: DiffSession, action: 'view' | 'save'): boolean
}>
export type DiffRange = Readonly<{ after: number; count: number }>
export type DiffHeader = Readonly<{
  title: '文档对比'
  changes: number
  originalLines: number
  revisionLines: number
  originalChangedLines: number
  revisionChangedLines: number
}>
export type DiffRow = Readonly<{
  change: number
  kind: 'insert' | 'delete' | 'replace'
  original: DiffRange
  revision: DiffRange
  side: 'original' | 'revision'
  line: number
  continued: boolean
  text: string
  ending: 'LF' | 'CRLF' | 'none' | null
}>
declare const cursor: unique symbol
export type DiffCursor = { readonly [cursor]: true }
export type DiffPage = Readonly<{ header: DiffHeader; rows: readonly DiffRow[]; next: DiffCursor | null }>
export type DiffChunk = Readonly<{ text: string; next: DiffCursor | null }>
export type DiffResult = Readonly<{
  page(session: DiffSession, cursor?: DiffCursor): DiffPage
  save(session: DiffSession, cursor?: DiffCursor): DiffChunk
  dispose(): void
}>
export type DiffProjection = Readonly<{ policy: PairPolicy<DiffResult>; dispose(): void }>

declare const candidate: unique symbol
export type DiffCandidate = { readonly [candidate]: true }
export type TrustedDiff = Readonly<{
  page(session: DiffSession, cursor?: DiffCursor): Promise<DiffPage>
  save(session: DiffSession, cursor?: DiffCursor): Promise<DiffChunk>
}>
export type DiffResultSession = Readonly<{
  policy: PairPolicy<DiffCandidate>
  commit(value: DiffCandidate, cleanup: Stop, signal: AbortSignal): Promise<TrustedDiff>
  close(): Promise<void>
  closed: Promise<void>
}>
type Verification = Generator<void, DiffResult>

type Pair = ReaderRun['pair']
type Group = Pick<DiffRow, 'kind' | 'original' | 'revision'> & { data: readonly [Buffer, Buffer] }
type Position = { group: number; side: 0 | 1; offset: number; index: number; continued: boolean }
type Ticket = { session: DiffSession; signal: AbortSignal; action: 'view' | 'save'; position: Position }

const unavailable = () => new Error('文档对比不可用')
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest()
const labels = { insert: '新增', delete: '删除', replace: '替换' }

function copy(pair: Pair, span: CheckedSpan): Group {
  const { leftStart, leftEnd, rightStart, rightEnd, removed, added } = span
  const a = Buffer.alloc(leftEnd - leftStart)
  const b = Buffer.alloc(rightEnd - rightStart)
  a.set(pair[0].subarray(leftStart, leftEnd))
  b.set(pair[1].subarray(rightStart, rightEnd))
  return {
    original: Object.freeze({ after: span.left, count: removed }),
    revision: Object.freeze({ after: span.right, count: added }),
    kind: !removed ? 'insert' : !added ? 'delete' : 'replace',
    data: [a, b],
  }
}

// Literal backslashes are escaped first as part of the same pass. A line
// cannot inject a new report heading, a terminal sequence or a bidi override.
function visible(text: string) {
  return text.replace(/[\\\p{Cc}\p{Cf}\p{Z}]/gu, (c) => {
    if (c === '\\') return '\\\\'
    if (c === ' ') return '\\s'
    if (c === '\t') return '\\t'
    return '\\u{' + c.codePointAt(0)!.toString(16) + '}'
  })
}

function fragment(bytes: Buffer, start: number, budget: number) {
  // Peek at most two bytes beyond this page for an exact-fit CRLF.
  const stop = Math.min(bytes.length, start + budget)
  const lf = bytes.subarray(start, stop + 2).indexOf(10)
  let end = stop,
    next = stop,
    ending: DiffRow['ending'] = null
  if (lf >= 0) {
    const cr = lf > 0 && bytes[start + lf - 1] === 13
    const contentEnd = start + lf - Number(cr)
    if (contentEnd <= stop) {
      end = contentEnd
      next = start + lf + 1
      ending = cr ? 'CRLF' : 'LF'
    }
  } else if (stop === bytes.length) ending = 'none'
  if (ending === null) {
    while ((bytes[end] & 0xc0) === 0x80) end--
    next = end
  }
  if (next <= start) throw unavailable()
  return { text: visible(bytes.toString('utf8', start, end)), ending, next, used: end - start }
}

function rowsFor(groups: Group[], p: Position) {
  const rows: DiffRow[] = []
  let budget = 4096
  while (p.group < groups.length && rows.length < 64 && budget >= 4) {
    const group = groups[p.group]
    if (!group.original.count) p.side = 1
    const side = p.side === 0 ? 'original' : 'revision'
    const bytes = group.data[p.side]
    const piece = fragment(bytes, p.offset, budget)
    rows.push(
      Object.freeze({
        change: p.group + 1,
        kind: group.kind,
        original: group.original,
        revision: group.revision,
        side,
        line: group[side].after + p.index + 1,
        continued: p.continued,
        text: piece.text,
        ending: piece.ending,
      }),
    )
    budget -= piece.used
    p.offset = piece.next
    p.continued = piece.ending === null
    if (!p.continued) p.index++
    if (p.offset === bytes.length) {
      if (p.continued || p.index !== group[side].count) throw unavailable()
      if (!p.side && group.revision.count) p.side = 1
      else {
        p.side = 0
        p.group++
      }
      p.index = 0
      p.offset = 0
    }
  }
  return Object.freeze(rows)
}

function describe({ after, count }: DiffRange) {
  if (!count) return after ? '第 ' + after + ' 行后（空）' : '文首（空）'
  return '第 ' + (after + 1) + (count > 1 ? ' 至 ' + (after + count) : '') + ' 行'
}

function format(page: DiffPage, first: boolean) {
  const h = page.header
  let text = first
    ? h.title +
      '\n原版 ' +
      h.originalLines +
      ' 行，新版 ' +
      h.revisionLines +
      ' 行。' +
      (h.changes
        ? '共 ' +
          h.changes +
          ' 处差异，原版涉及 ' +
          h.originalChangedLines +
          ' 行，新版涉及 ' +
          h.revisionChangedLines +
          ' 行。'
        : '未发现差异。') +
      '\n空格为 \\s，制表符为 \\t，反斜杠为 \\\\，其他空白、控制和格式字符为 \\u{十六进制}。\n'
    : ''
  for (const row of page.rows) {
    if (!row.continued) {
      const original = row.side === 'original'
      if ((original || !row.original.count) && row.line === row[row.side].after + 1) {
        text +=
          '\n第 ' +
          row.change +
          ' 处 · ' +
          labels[row.kind] +
          '　原版' +
          describe(row.original) +
          '，新版' +
          describe(row.revision) +
          '\n'
      }
      text += (original ? '原版' : '新版') + '第 ' + row.line + ' 行　'
    }
    text += row.text
    if (row.ending) text += '　〔' + (row.ending === 'none' ? '末尾无换行' : row.ending) + '〕\n'
  }
  return text
}

export function createDiffProjection(limits: DiffLimits, authority: DiffAuthority): DiffProjection {
  const { policy, dispose } = bindProjection(limits, authority, false, (steps) => {
    for (;;) {
      const step = steps.next()
      if (step.done) return step.value
    }
  })
  return Object.freeze({ policy, dispose })
}

function bindProjection<T>(
  limits: DiffLimits,
  authority: DiffAuthority,
  staged: boolean,
  offer: (steps: Verification) => T,
  onDispose?: () => void,
) {
  const { fileBytes, inputBytes, ttlMs, cleanupMs } = limits
  if (
    ![fileBytes, inputBytes, ttlMs, cleanupMs].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2147483647) ||
    fileBytes > maxInput ||
    inputBytes > maxInput ||
    !(authority?.signal instanceof AbortSignal) ||
    authority.signal.aborted ||
    typeof authority.current !== 'function' ||
    typeof authority.permits !== 'function'
  )
    throw unavailable()

  const signal = authority.signal
  const accepted = new WeakSet<Pair>()
  let seals: Buffer[] = []
  let snapshot: [Buffer, Buffer] | undefined
  let state: 'new' | 'selected' | 'verifying' | 'ready' | 'closed' = 'new'
  let busy = false
  let tickets = new WeakMap<DiffCursor, Ticket>()
  const groups: Group[] = []
  let header: DiffHeader | undefined

  function clearSeals() {
    for (const seal of seals) seal.fill(0)
    seals = []
  }

  function wipeSnapshot() {
    if (snapshot) for (const bytes of snapshot) bytes.fill(0)
    snapshot = undefined
  }

  function dispose() {
    if (state === 'closed') return
    state = 'closed'
    signal.removeEventListener('abort', dispose)
    clearSeals()
    wipeSnapshot()
    for (const group of groups) for (const bytes of group.data) bytes.fill(0)
    groups.length = 0
    header = undefined
    tickets = new WeakMap()
    onDispose?.()
  }
  signal.addEventListener('abort', dispose, { once: true })

  function live() {
    return authority.signal === signal && !signal.aborted && state !== 'closed'
  }
  // A lost owner ends this result permanently. Denying a particular view
  // or save request, on the other hand, must not destroy another live view.
  function guard() {
    try {
      if (live() && authority.current() === true && live()) return
    } catch {
      // Never propagate a host exception or its private context.
    }
    dispose()
    throw unavailable()
  }
  function authorize(session: DiffSession, bound: AbortSignal, action: Ticket['action']) {
    guard()
    if (
      !(bound instanceof AbortSignal) ||
      bound.aborted ||
      session.signal !== bound ||
      authority.permits(session, action) !== true
    )
      throw unavailable()
    guard()
    if (session.signal !== bound || bound.aborted || !live()) throw unavailable()
  }

  function read(session: DiffSession, action: Ticket['action'], token?: DiffCursor): DiffPage {
    if (busy || state !== 'ready' || !header) throw unavailable()
    busy = true
    try {
      const bound = session.signal
      authorize(session, bound, action)
      let p: Position = { group: 0, side: 0, index: 0, offset: 0, continued: false }
      if (token !== undefined) {
        const saved = tickets.get(token)
        if (!saved || saved.session !== session || saved.action !== action || saved.signal !== bound)
          throw unavailable()
        p = { ...saved.position }
      }
      const rows = rowsFor(groups, p)
      authorize(session, bound, action)
      const next = p.group === groups.length ? null : (Object.freeze(Object.create(null)) as DiffCursor)
      if (next) tickets.set(next, { position: p, session, signal: bound, action })
      return Object.freeze({ header, rows, next })
    } catch {
      throw unavailable()
    } finally {
      busy = false
    }
  }

  const result: DiffResult = Object.freeze({
    page: (session: DiffSession, token?: DiffCursor) => read(session, 'view', token),
    save(session: DiffSession, token?: DiffCursor) {
      const page = read(session, 'save', token)
      return Object.freeze({ text: format(page, token === undefined), next: page.next })
    },
    dispose,
  })

  function* verify(
    pair: Pair,
    verification: ReturnType<typeof prepareDiff>,
    originalLines: number,
    revisionLines: number,
  ): Verification {
    const changes = yield* verification
    let originalChangedLines = 0,
      revisionChangedLines = 0
    for (const span of changes) {
      groups.push(copy(pair, span))
      originalChangedLines += span.removed
      revisionChangedLines += span.added
      if (groups.length % 128 === 0) yield
    }
    wipeSnapshot()
    header = Object.freeze({
      title: '文档对比',
      changes: groups.length,
      originalLines,
      revisionLines,
      originalChangedLines,
      revisionChangedLines,
    })
    guard()
    state = 'ready'
    return result
  }

  const policy: PairPolicy<T> = {
    fileBytes,
    inputBytes,
    ttlMs,
    cleanupMs,
    accepts(pair) {
      if (busy || state !== 'new') return false
      busy = true
      try {
        guard()
        indexPair(pair, fileBytes, inputBytes)
        seals = [hash(pair[0]), hash(pair[1])]
        guard()
        accepted.add(pair)
        state = 'selected'
        return true
      } catch {
        dispose()
        return false
      } finally {
        busy = false
      }
    },
    isBoundary(pair, side, offset) {
      return (
        state === 'selected' &&
        !signal.aborted &&
        accepted.has(pair) &&
        (side === 0 || side === 1) &&
        boundary(pair[side], offset)
      )
    },
    project(evidence, pair) {
      if (busy || state !== 'selected') throw unavailable()
      state = 'verifying'
      busy = true
      try {
        guard()
        if (!accepted.has(pair)) throw unavailable()
        const indexed = indexPair(pair, fileBytes, inputBytes)
        if (!hash(pair[0]).equals(seals[0]) || !hash(pair[1]).equals(seals[1])) throw unavailable()
        clearSeals()
        // F4 immediately wipes its pair after project returns. Keep only a
        // bounded private copy until validation, rejection or close.
        if (staged) {
          snapshot = [Buffer.alloc(pair[0].length), Buffer.alloc(pair[1].length)]
          snapshot[0].set(pair[0])
          snapshot[1].set(pair[1])
          indexed.left.bytes = snapshot[0]
          indexed.right.bytes = snapshot[1]
        }
        const steps = prepareDiff(evidence, indexed)
        guard()
        return offer(verify(snapshot ?? pair, steps, indexed.left.count, indexed.right.count))
      } catch {
        dispose()
        throw unavailable()
      } finally {
        busy = false
      }
    },
  }
  return { policy: Object.freeze(policy), dispose, guard, authorize }
}

// B3 hands back an opaque receipt. Only the owning task may consume it,
// after the combined reader and selection cleanup has been confirmed.
export function createDiffSession(limits: DiffLimits, authority: DiffAuthority): DiffResultSession {
  const done = deferred<void>()
  let closing = false
  let pending: Verification | undefined
  let active = 0
  const receipt: DiffCandidate = Object.freeze(Object.create(null))
  const inUse = new Set<'view' | 'save'>()
  const core = bindProjection(
    limits,
    authority,
    true,
    (steps) => {
      pending = steps
      return receipt
    },
    () => {
      closing = true
      pending = undefined
      if (!active) done.resolve()
    },
  )

  function leave() {
    active--
    if (closing && !active) done.resolve()
  }

  function close() {
    core.dispose()
    return done.promise
  }

  // At most one scheduled read per purpose. Yield even for the first
  // page so a consumer's await loop cannot monopolise the event loop.
  async function read<T>(session: DiffSession, action: 'view' | 'save', pull: () => T) {
    if (closing || inUse.has(action)) throw unavailable()
    inUse.add(action)
    active++
    try {
      const bound = session.signal
      core.authorize(session, bound, action)
      await nextTurn()
      if (session.signal !== bound || bound.aborted || closing) throw unavailable()
      const page = pull()
      core.authorize(session, bound, action)
      return page
    } catch {
      throw unavailable()
    } finally {
      inUse.delete(action)
      leave()
    }
  }

  function trusted(result: DiffResult): TrustedDiff {
    return Object.freeze({
      page: (session: DiffSession, token?: DiffCursor) => read(session, 'view', () => result.page(session, token)),
      save: (session: DiffSession, token?: DiffCursor) => read(session, 'save', () => result.save(session, token)),
    })
  }

  async function commit(value: DiffCandidate, cleanup: Stop, signal: AbortSignal) {
    if (!pending || value !== receipt || closing) throw unavailable()
    const steps = pending
    pending = undefined
    active++
    try {
      if (cleanup?.state !== 'closed' || !(signal instanceof AbortSignal) || signal.aborted) throw unavailable()
      signal.addEventListener('abort', core.dispose, { once: true })
      core.guard()
      for (;;) {
        await nextTurn()
        core.guard()
        if (signal.aborted) throw unavailable()
        const step = steps.next()
        if (step.done) {
          core.guard()
          if (signal.aborted) throw unavailable()
          return trusted(step.value)
        }
      }
    } catch {
      core.dispose()
      throw unavailable()
    } finally {
      if (signal instanceof AbortSignal) signal.removeEventListener('abort', core.dispose)
      leave()
    }
  }

  return Object.freeze({ policy: core.policy, commit, close, closed: done.promise })
}
