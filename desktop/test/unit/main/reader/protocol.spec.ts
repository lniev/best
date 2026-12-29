import { describe, expect, it } from 'vitest'
import { Lines, Transcript } from '../../../../src/main/reader/protocol'

const make = (a = 'ab', b = 'ac', max = 2) =>
  new Transcript('i', 'j', [Buffer.from(a), Buffer.from(b)], () => true, max)

describe('bounded reader control lines', () => {
  it('splits every byte and accepts a coalesced chunk at the exact budget', () => {
    const data = Buffer.from('X\nYY\n')
    const lines = new Lines(data.length)
    expect([...data].flatMap((n) => [...lines.push(Buffer.from([n]))])).toEqual(['X', 'YY'])
    lines.boundary()
    expect([...new Lines(data.length).push(data)]).toEqual(['X', 'YY'])
    expect(() => [...lines.push(Buffer.from('Z\n'))]).toThrow()
  })

  it.each(['\n', 'ABC\r\n', 'A\tB\n', 'A\0\n', '草\n', 'a'.repeat(257)])(
    'rejects invalid bytes and long lines %#',
    (text) => {
      expect(() => [...new Lines(300).push(Buffer.from(text))]).toThrow()
    },
  )

  it('rejects an incomplete suffix at EOF', () => {
    const lines = new Lines(300)
    expect([...lines.push(Buffer.from('a'.repeat(256) + '\nx'))]).toHaveLength(1)
    expect(() => lines.boundary()).toThrow()
  })
})

describe('reader response grammar', () => {
  it.each([
    'RESULT other j 1 0',
    'RESULT i other 1 0',
    'RESULT i j 2 0',
    'RESULT i j 01 0',
    'ERROR i j 1 oops',
    'ERROR i j 1 invalid path',
    'STOPPED i j 1',
    'READY i j 1',
    'RESULT i j 1 0',
    'RESULT i j 1 1',
    'SPAN i j 1 0 1 0 1',
    'SPAN i j 1 0 0 0 0',
    'SPAN i j 1 1 3 1 2',
    'SPAN i j 1 0 2 0 9007199254740992',
    'SPAN i j 1 2 1 0 1',
    'SPAN i j 1 1 2 0 1',
    'SPAN i j 1 -1 2 0 1',
    'SPAN i j 1 01 2 1 2',
    'PROGRESS i j 1 2 1',
    'PROGRESS i j 1 0 0',
    'PROGRESS i j 1 0 10001',
    'PROGRESS i j 1  0 2',
    'PROGRESS i j 1 2 2 ',
    'PROGRESS i j 1 1e0 2',
  ])('rejects %s', (line) => {
    expect(() => make().receive(line, false)).toThrow()
  })

  it.each(['PROGRESS i j 2 1 2', 'PROGRESS i j 2 0 2', 'PROGRESS i j 2 2 3', 'PROGRESS i j 1 2 2', 'RESULT i j 2 0'])(
    'rejects stale or incomplete progress %s',
    (line) => {
      const frames = make('a', 'a')
      frames.receive('PROGRESS i j 1 1 2', false)
      expect(() => frames.receive(line, false)).toThrow()
    },
  )

  it('accepts deletions, insertions and unchanged gaps but rejects another terminal', () => {
    const frames = make('axb', 'aby')
    frames.receive('SPAN i j 1 1 2 1 1', false)
    frames.receive('SPAN i j 2 3 3 2 3', false)
    const expected = [
      { leftStart: 1, leftEnd: 2, rightStart: 1, rightEnd: 1 },
      { leftStart: 3, leftEnd: 3, rightStart: 2, rightEnd: 3 },
    ]
    expect(frames.receive('RESULT i j 3 2', false)).toEqual({ state: 'ok', value: { changed: true, spans: expected } })
    expect(() => frames.receive('RESULT i j 4 2', false)).toThrow()
  })

  it('rejects truncated coverage, overlapping ranges, excess spans and edits on equal bytes', () => {
    const gap = make('xx', 'yy')
    gap.receive('SPAN i j 1 0 1 0 1', false)
    expect(() => gap.receive('RESULT i j 2 1', false)).toThrow()
    const overlap = make('xx', 'yy')
    overlap.receive('SPAN i j 1 0 1 0 1', false)
    expect(() => overlap.receive('SPAN i j 2 0 2 0 2', false)).toThrow()
    const limit = make('xx', 'yy', 1)
    limit.receive('SPAN i j 1 0 1 0 1', false)
    expect(() => limit.receive('SPAN i j 2 1 2 1 2', false)).toThrow()
    const equal = make('a', 'a')
    equal.receive('SPAN i j 1 0 1 0 0', false)
    equal.receive('SPAN i j 2 1 1 0 1', false)
    expect(() => equal.receive('RESULT i j 3 2', false)).toThrow()
  })

  it('delegates encoding boundaries to the trusted adapter', () => {
    const frames = new Transcript('i', 'j', [Buffer.from('é'), Buffer.from('ê')], (_, n) => n !== 1, 1)
    expect(() => frames.receive('SPAN i j 1 1 2 1 2', false)).toThrow()
  })
})
