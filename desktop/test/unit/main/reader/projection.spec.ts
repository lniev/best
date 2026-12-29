import { expect, it, vi } from 'vitest'
import {
  createDiffProjection,
  type DiffAuthority,
  type DiffCursor,
  type DiffRow,
} from '../../../../src/main/reader/projection'

const max = 8 * 1024 * 1024
const limits = { fileBytes: max, inputBytes: max, ttlMs: 3000, cleanupMs: 500 }
const makeSession = () => Object.freeze({ signal: new AbortController().signal })

function setup(overrides: Partial<DiffAuthority> = {}) {
  const lifetime = new AbortController(),
    viewer = new AbortController(),
    writer = new AbortController()
  const view = Object.freeze({ signal: viewer.signal }),
    save = Object.freeze({ signal: writer.signal })
  const authority: { -readonly [K in keyof DiffAuthority]: DiffAuthority[K] } = {
    signal: lifetime.signal,
    current: () => true,
    permits: (s, a) => s === (a === 'view' ? view : save),
    ...overrides,
  }
  const projection = createDiffProjection(limits, authority)
  return { lifetime, viewer, writer, view, save, authority, projection, policy: projection.policy }
}

function changed(a: string, b: string) {
  const f = setup()
  const pair = [Buffer.from(a), Buffer.from(b)] as const
  expect(f.policy.accepts(pair)).toBe(true)
  const spans = [{ leftStart: 0, leftEnd: pair[0].length, rightStart: 0, rightEnd: pair[1].length }]
  const result = f.policy.project({ changed: true, spans }, pair)
  pair.forEach((bytes) => bytes.fill(0))
  return { ...f, result }
}

function readAll({ result, view, save }: ReturnType<typeof changed>) {
  const rows: DiffRow[] = []
  let page = result.page(view)
  let pages = 0
  for (;;) {
    expect(page.rows.length).toBeGreaterThan(0)
    expect(page.rows.length).toBeLessThanOrEqual(64)
    rows.push(...page.rows)
    if (++pages > 1000) throw new Error('cursor stalled')
    if (!page.next) break
    page = result.page(view, page.next)
  }
  let chunk = result.save(save)
  let text = '',
    chunks = 0
  for (;;) {
    text += chunk.text
    if (++chunks > pages) throw new Error('export stalled')
    if (!chunk.next) break
    chunk = result.save(save, chunk.next)
  }
  expect(chunks).toBe(pages)
  return { rows, text, pages }
}

it('returns a definite Chinese no-change report only for valid equal input', () => {
  for (const a of ['', '甲\r\n\n🙂']) {
    const { policy, view, save } = setup()
    const pair = [Buffer.from(a), Buffer.from(a)] as const
    expect(policy.accepts(pair)).toBe(true)
    const result = policy.project({ changed: false, spans: [] }, pair)
    const first = result.page(view)
    expect(first).toEqual({
      header: {
        title: '文档对比',
        changes: 0,
        originalLines: a ? 3 : 0,
        revisionLines: a ? 3 : 0,
        originalChangedLines: 0,
        revisionChangedLines: 0,
      },
      rows: [],
      next: null,
    })
    expect(result.save(save).text).toContain('未发现差异')
    expect(result.save(save).text).not.toContain('🙂')
    result.dispose()
  }
})

it('copies only changed bytes, maps original and revision lines and empty anchors, and freezes output', () => {
  const { policy, view, save } = setup()
  const pair = [Buffer.from('甲\n尾\n'), Buffer.from('甲\n🙂\n尾\n')] as const
  expect(policy.accepts(pair)).toBe(true)
  expect(policy.isBoundary(pair, 0, 4)).toBe(true)
  expect(policy.isBoundary(pair, 1, 8)).toBe(false)
  expect(policy.isBoundary([pair[0], pair[1]], 1, 9)).toBe(false)
  const evidence = { changed: true, spans: [{ leftStart: 4, leftEnd: 4, rightStart: 4, rightEnd: 9 }] }
  const result = policy.project(evidence, pair)
  expect(() => policy.project(evidence, pair)).toThrow()
  expect(policy.isBoundary(pair, 0, 4)).toBe(false)
  pair.forEach((bytes) => bytes.fill(0))
  evidence.spans[0].leftStart = 0
  const page = result.page(view)
  expect(page.rows).toEqual([
    {
      change: 1,
      kind: 'insert',
      original: { after: 1, count: 0 },
      revision: { after: 1, count: 1 },
      side: 'revision',
      line: 2,
      continued: false,
      text: '🙂',
      ending: 'LF',
    },
  ])
  for (const x of [result, page, page.rows, page.header, page.rows[0], page.rows[0].revision])
    expect(Object.isFrozen(x)).toBe(true)
  expect(JSON.stringify(result)).toBe('{}')
  expect(result.save(save).text).toContain('原版第 1 行后（空），新版第 2 行')
  expect(result.save(save).text).not.toMatch(/[甲尾]/)
})

it('represents removals, two-sided changes and multiple shifted anchors across equal gaps', () => {
  const { policy, view, save } = setup()
  const pair = [Buffer.from('a\nb\nc\nd\ne\n'), Buffer.from('b\nC\nD\ne\nf')] as const
  expect(policy.accepts(pair)).toBe(true)
  const result = policy.project(
    {
      changed: true,
      spans: [
        { leftStart: 0, leftEnd: 2, rightStart: 0, rightEnd: 0 },
        { leftStart: 4, leftEnd: 8, rightStart: 2, rightEnd: 6 },
        { leftStart: 10, leftEnd: 10, rightStart: 8, rightEnd: 9 },
      ],
    },
    pair,
  )
  const page = result.page(view)
  expect(page.header).toEqual({
    title: '文档对比',
    changes: 3,
    originalLines: 5,
    revisionLines: 5,
    originalChangedLines: 3,
    revisionChangedLines: 3,
  })
  expect(page.rows.map((r) => [r.kind, r.line, r.text])).toEqual([
    ['delete', 1, 'a'],
    ['replace', 3, 'c'],
    ['replace', 4, 'd'],
    ['replace', 2, 'C'],
    ['replace', 3, 'D'],
    ['insert', 5, 'f'],
  ])
  expect(page.rows[0].revision).toEqual({ after: 0, count: 0 })
  expect(page.rows.at(-1)?.original).toEqual({ after: 5, count: 0 })
  expect(result.save(save).text).toContain('新版文首（空）')
  expect(result.save(save).text).toContain('末尾无换行')
})

it('escapes controls, BOM, separators, spaces and backslashes without rendering Markdown or HTML', () => {
  const f = changed('', '\ufeff# *<a>* \t\\s\u0000\u001b\u202e\u2028\rX\r\n\n尾')
  const { rows, text } = readAll(f)
  expect(rows.map((row) => [row.text, row.ending])).toEqual([
    ['\\u{feff}#\\s*<a>*\\s\\t\\\\s\\u{0}\\u{1b}\\u{202e}\\u{2028}\\u{d}X', 'CRLF'],
    ['', 'LF'],
    ['尾', 'none'],
  ])
  expect(text).toContain(rows[0].text + '　〔CRLF〕')
  expect(text).not.toMatch(/[\r\u202e\u2028]/u)
})

it('uses actual row consumption across empty lines and a group spanning both sides', () => {
  const f = changed('\n'.repeat(129), 'a\n'.repeat(66))
  const { rows, pages, text } = readAll(f)
  expect(pages).toBe(4)
  expect(rows.map((r) => r.line)).toEqual([
    ...Array.from({ length: 129 }, (_, i) => i + 1),
    ...Array.from({ length: 66 }, (_, i) => i + 1),
  ])
  expect(text.match(/第 1 处/g)).toHaveLength(1)
  expect(text.match(/〔LF〕/g)).toHaveLength(195)
})

it.each([4093, 4094, 4095, 4096, 4097])('splits long lines at whole scalar and CRLF boundaries after %i bytes', (n) => {
  const a = 'x'.repeat(n) + '🙂'.repeat(2050) + '甲'
  const b = 'y'.repeat(4096)
  const f = changed('', a + '\r\n' + b + '\r\nz')
  const { rows, text } = readAll(f)
  const first = rows.filter((r) => r.line === 1)
  expect(first.map((r) => r.text).join('')).toBe(a)
  expect(first[0].continued).toBe(false)
  expect(first.slice(1).every((r) => r.continued)).toBe(true)
  expect(first.filter((r) => r.ending !== null)).toHaveLength(1)
  expect(first.at(-1)?.ending).toBe('CRLF')
  expect(text).toContain(a + '　〔CRLF〕\n新版第 2 行　' + b + '　〔CRLF〕\n新版第 3 行　z　〔末尾无换行〕')
  expect(text).not.toContain('�')
})

it('limits escaped text expansion without skipping bytes or inventing extra lines', () => {
  const f = changed('', '\0'.repeat(8192) + '\r\n')
  const { rows, text, pages } = readAll(f)
  expect(pages).toBe(2)
  expect(rows.map((r) => r.ending)).toEqual([null, 'CRLF'])
  expect(text).toContain('\\u{0}'.repeat(8192) + '　〔CRLF〕')
})

it('binds cursors to one result, purpose and live registered session', () => {
  const f = changed('', 'a\n'.repeat(100)),
    other = changed('', 'a\n'.repeat(100))
  const cursor = f.result.page(f.view).next!
  expect(JSON.stringify(cursor)).toBe('{}')
  expect(f.result.page(f.view, cursor)).toEqual(f.result.page(f.view, cursor))
  expect(() => other.result.page(other.view, cursor)).toThrow()
  expect(() => f.result.save(f.save, cursor)).toThrow()
  expect(() => f.result.page(f.view, {} as DiffCursor)).toThrow()
  expect(() => f.result.page(f.view, null as unknown as DiffCursor)).toThrow()
  expect(() => f.result.page(f.save)).toThrow()
  expect(() => f.result.save(f.view)).toThrow()
  expect(() => f.result.page(makeSession())).toThrow()
  f.authority.permits = () => true
  expect(() => f.result.page(makeSession(), cursor)).toThrow()
  f.viewer.abort()
  expect(() => f.result.page(f.view, cursor)).toThrow()
  expect(f.result.save(f.save).next).not.toBeNull()
})

it('rejects wrong pairs, tampering and invalid inputs even when no spans are returned', () => {
  for (const mode of ['identity', 'mutation', 'truncation']) {
    const { policy } = setup()
    const pair = [Buffer.from('abc'), Buffer.from('abc')] as const
    expect(policy.accepts(pair)).toBe(true)
    expect(policy.accepts(pair)).toBe(false)
    if (mode === 'mutation') pair.forEach((b) => b.fill(0))
    if (mode === 'truncation') pair[0].fill(0)
    expect(() => policy.project({ changed: false, spans: [] }, mode === 'identity' ? [...pair] : pair)).toThrow()
    expect(policy.isBoundary(pair, 0, 0)).toBe(false)
  }
  expect(setup().policy.accepts([Buffer.from([255]), Buffer.alloc(0)])).toBe(false)
})

it('denies bad authority, invalid budgets, and non-synchronous checks', () => {
  const { authority } = setup()
  for (const n of [NaN, 0, -1, 0.5, max + 1]) {
    expect(() => createDiffProjection({ ...limits, inputBytes: n }, authority)).toThrow()
  }
  for (const current of [
    () => false,
    () => {
      throw Error('private')
    },
    (() => Promise.resolve(true)) as unknown as () => boolean,
  ]) {
    expect(setup({ current }).policy.accepts([Buffer.alloc(0), Buffer.alloc(0)])).toBe(false)
  }
  const f = changed('', 'x')
  f.authority.permits = (() => Promise.resolve(true)) as unknown as DiffAuthority['permits']
  expect(() => f.result.page(f.view)).toThrow('文档对比不可用')
  f.authority.permits = () => {
    throw new Error('private')
  }
  expect(() => f.result.save(f.save)).toThrow('文档对比不可用')
})

it.each(['dispose', 'owner', 'revoke', 'expired', 'view closed', 'save closed'])('fences reads after %s', (mode) => {
  const f = changed('', 'z'.repeat(4100))
  const a = f.result.page(f.view).next!,
    b = f.result.save(f.save).next!
  if (mode === 'dispose') f.result.dispose()
  if (mode === 'owner') f.projection.dispose()
  if (mode === 'revoke') f.lifetime.abort()
  if (mode === 'expired') f.authority.current = () => false
  if (mode === 'view closed') f.viewer.abort()
  if (mode === 'save closed') f.writer.abort()
  if (mode !== 'save closed') expect(() => f.result.page(f.view, a)).toThrow()
  if (mode !== 'view closed') expect(() => f.result.save(f.save, b)).toThrow()
  f.result.dispose()
  f.projection.dispose()
  expect(() => f.result.page(f.view)).toThrow()
})

it.each(['expired', 'threw', 'replaced'])('does not revive a %s owner after a failed check', (mode) => {
  const f = changed('', 'a')
  const original = f.authority.signal
  if (mode === 'expired') f.authority.current = () => false
  if (mode === 'threw')
    f.authority.current = () => {
      throw new Error('private')
    }
  if (mode === 'replaced') f.authority.signal = new AbortController().signal
  expect(() => f.result.page(f.view)).toThrow('文档对比不可用')
  f.authority.signal = original
  f.authority.current = () => true
  expect(() => f.result.save(f.save)).toThrow()
})

it('permits a fresh trusted view to restart, without accepting the previous view cursor', () => {
  const f = changed('', 'x'.repeat(4100))
  const cursor = f.result.page(f.view).next!
  f.viewer.abort()
  const next = makeSession()
  f.authority.permits = (session, action) => action === 'view' && session === next
  expect(() => f.result.page(next, cursor)).toThrow()
  expect(f.result.page(next).rows[0].text).toBe('x'.repeat(4096))
  expect(() => f.result.save(next)).toThrow()
  f.result.dispose()
})

it('rechecks authorization immediately before return and suppresses errors and reentrant reads', () => {
  const f = changed('', 'a')
  const check = vi
    .fn(() => true)
    .mockImplementationOnce(() => {
      expect(() => f.result.save(f.save)).toThrow()
      return true
    })
    .mockImplementationOnce(() => {
      f.lifetime.abort()
      return true
    })
  f.authority.permits = check
  expect(() => f.result.page(f.view)).toThrow('文档对比不可用')
  expect(check).toHaveBeenCalledTimes(2)
})
