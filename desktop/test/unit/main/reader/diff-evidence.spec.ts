import { expect, it } from 'vitest'
import { boundary, indexPair, maxInput, verifyDiff } from '../../../../src/main/reader/diff-evidence'
import type { Evidence, Span } from '../../../../src/main/reader'

function inputs(a: string, b: string) {
  return indexPair([Buffer.from(a), Buffer.from(b)], maxInput, maxInput)
}
function span(leftStart: number, leftEnd: number, rightStart: number, rightEnd: number): Span {
  return { leftStart, leftEnd, rightStart, rightEnd }
}
function verify(a: string, b: string, ...spans: Span[]) {
  return verifyDiff({ changed: spans.length > 0, spans }, inputs(a, b))
}

it('keeps empty files, LF, CRLF, bare CR, BOM, NUL and unterminated lines distinct', () => {
  const { left, right } = inputs('\ufeff甲\r\n\n🙂\r\0', '')
  expect(left.count).toBe(3)
  expect([...left.starts.slice(0, 4)]).toEqual([0, 8, 9, 15])
  expect(right.count).toBe(0)
  expect(boundary(right.bytes, 0)).toBe(true)
  for (const n of [1, 3, 7, 10, -1, 16, NaN, 0.2, Infinity]) expect(boundary(left.bytes, n)).toBe(false)
  for (const n of [0, 8, 9, 15]) expect(boundary(left.bytes, n)).toBe(true)
  expect(verify('', '')).toEqual([])
  expect(verify('a\n', 'a\n')).toEqual([])
})

it('rejects malformed UTF-8 in either side even on otherwise identical input', () => {
  for (const bytes of [[0x80], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf4, 0x90, 0x80, 0x80]]) {
    const bad = Buffer.from(bytes)
    expect(() => indexPair([bad, bad], 100, 100)).toThrow()
    expect(() => indexPair([Buffer.alloc(0), bad], 100, 100)).toThrow()
  }
  expect(() => indexPair([new Uint8Array(new SharedArrayBuffer(1)), Buffer.alloc(0)], 100, 100)).toThrow()
})

it('checks file, aggregate, line and span budgets before consuming unbounded collections', () => {
  const pair = [Buffer.from('a'), Buffer.from('ab')] as const
  expect(() => indexPair(pair, 1, 3)).toThrow()
  expect(() => indexPair(pair, 2, 2)).toThrow()
  expect(() => indexPair(pair, 2, maxInput + 1)).toThrow()
  expect(inputs('\n'.repeat(262144), '').left.count).toBe(262144)
  expect(() => inputs('\n'.repeat(262144), 'x')).toThrow()
  expect(() => verifyDiff({ changed: true, spans: new Array(4097) }, inputs('', 'a'))).toThrow()
})

it('distinguishes bytes from JS string positions and groups non-adjacent edits', () => {
  expect(verify('甲\r\n🙂\n中\nz', '甲\r\n兀\n中\n', span(5, 10, 5, 9), span(14, 15, 13, 13))).toMatchObject([
    { left: 1, right: 1, removed: 1, added: 1 },
    { left: 3, right: 3, removed: 1, added: 0 },
  ])
  expect(verify('a\nb\n', 'b\na\n', span(0, 2, 0, 0), span(4, 4, 2, 4))).toHaveLength(2)
  expect(verify('a\n', 'a\nb\n', span(2, 2, 2, 4))).toHaveLength(1)
  expect(verify('a\nb\n', 'a\n', span(2, 4, 2, 2))).toHaveLength(1)
})

it.each([
  ['fake identical', 'x', 'y', []],
  ['unchanged slice', 'a', 'a', [span(0, 1, 0, 1)]],
  ['missing prefix', 'a\nb', 'A\nB', [span(2, 3, 2, 3)]],
  ['missing suffix', 'a\nb', 'A\nB', [span(0, 2, 0, 2)]],
  ['unequal gap', 'a\nb\nc', 'A\nB\nC', [span(0, 2, 0, 2), span(4, 5, 4, 5)]],
  ['reverse order', 'a\nb\nc', 'A\nb\nC', [span(4, 5, 4, 5), span(0, 2, 0, 2)]],
  ['overlap', 'a\nb\nc', 'A\nb\nC', [span(0, 4, 0, 4), span(2, 5, 2, 5)]],
  ['split change', 'a\nb', 'A\nB', [span(0, 2, 0, 2), span(2, 3, 2, 3)]],
  ['no change', 'a', 'b', [span(0, 0, 0, 0)]],
  ['embedded newline', 'a\r\n', 'b\r\n', [span(0, 2, 0, 2)]],
  ['partial scalar', '🙂', '😃', [span(3, 4, 3, 4)]],
  ['invalid index', 'x', 'y', [span(-1, 1, 0, 1)]],
  ['fraction', 'x', 'y', [span(0, 0.1, 0, 1)]],
  ['NaN', 'x', 'y', [span(0, 1, NaN, 1)]],
  ['past end', 'x', 'y', [span(0, 1, 0, 2)]],
  ['smuggled prefix', 'a\nb', 'a\nc', [span(0, 3, 0, 3)]],
  ['smuggled middle', 'a\nb\nc', 'A\nb\nC', [span(0, 5, 0, 5)]],
  ['wrong tie', 'a\nb\n', 'b\na\n', [span(0, 0, 0, 2), span(2, 4, 4, 4)]],
  ['wrong duplicate', 'a\na\n', 'a\n', [span(0, 2, 0, 0)]],
] as const)('rejects %s', (_name, a, b, spans) => {
  expect(() => verify(a, b, ...spans)).toThrow()
})

it('rejects shape confusion and accessors without invoking them', () => {
  const indexed = inputs('a', 'b')
  let called = 0
  const s = span(0, 1, 0, 1)
  for (const value of [
    { changed: false, spans: [s] },
    { changed: true, spans: [] },
    { changed: true, spans: new Array(1) },
    { changed: true, spans: [{ ...s, extra: 1 }] },
    {
      changed: true,
      spans: [
        {
          ...s,
          get leftEnd() {
            called++
            return 1
          },
        },
      ],
    },
    {
      changed: true,
      spans: [
        new Proxy(s, {
          get() {
            called++
            return 1
          },
        }),
      ],
    },
    null,
  ]) {
    expect(() => verifyDiff(value as Evidence, indexed)).toThrow()
  }
  expect(called).toBe(0)
})

it('accepts large pure additions but rejects excessive two-sided edit depth and byte work', () => {
  const n = 5000
  expect(verify('', '\n'.repeat(n), span(0, 0, 0, n))[0].added).toBe(n)
  expect(() => verify('a', '\n'.repeat(n), span(0, 1, 0, n))).toThrow()
  const left = ('x'.repeat(16382) + 'a\n').repeat(256)
  const right = ('x'.repeat(16382) + 'b\n').repeat(256)
  expect(() => verify(left, right, span(0, left.length, 0, right.length))).toThrow()
})
