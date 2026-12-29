import { describe, expect, it } from 'vitest'
import {
  bundleOf,
  clearSnapshot,
  decodeSnapshot,
  digest,
  encodeSnapshot,
  type Snapshot,
} from '../../../../src/main/local-plugins/archive'

function sample(): Snapshot {
  return {
    manifest: Buffer.from('manifest'),
    program: Buffer.from('inert bytes'),
    releaseProof: Buffer.from('proof'),
    assets: [
      { entry: 'ui/index.html', bytes: Buffer.from('ui') },
      { entry: 'services/data/table', bytes: Buffer.from('private') },
    ],
  }
}

describe('immutable private reader archive', () => {
  it('detaches all inputs, canonicalizes attached files and isolates static content', () => {
    const initial = sample()
    const body = encodeSnapshot(initial)
    expect(encodeSnapshot({ ...initial, assets: [...initial.assets].reverse() })).toEqual(body)
    clearSnapshot(initial)
    const copy = decodeSnapshot(body)
    expect(copy.program).toEqual(Buffer.from('inert bytes'))
    expect(copy.assets[0].bytes).toEqual(Buffer.from('private'))
    expect(bundleOf(copy).map((f) => f.path)).toEqual(['plugin.json', 'ui/index.html'])
    clearSnapshot(copy)
    expect(encodeSnapshot(sample())).toEqual(body)
  })
  it('commits to the proof, actual program, UI and each private file', () => {
    const original = digest(encodeSnapshot(sample()))
    for (const select of ['program', 'manifest', 'releaseProof'] as const) {
      const value = sample()
      value[select][0] ^= 1
      expect(digest(encodeSnapshot(value))).not.toBe(original)
    }
    for (const i of [0, 1]) {
      const value = sample()
      value.assets[i].bytes[0] ^= 1
      expect(digest(encodeSnapshot(value))).not.toBe(original)
    }
  })
  it.each([
    'services/reader',
    'services/reader/file',
    'services/../escape',
    'services/Data/table',
    'ui/INDEX.html',
    '/other',
    'skills/demo',
    'services/data',
    'services/a\\b',
    'services/.hidden',
    'services/a//b',
  ])('rejects ambiguous or unrelated entry %s', (entry) => {
    const value = sample()
    expect(() => encodeSnapshot({ ...value, assets: [...value.assets, { entry, bytes: Buffer.of(1) }] })).toThrow()
  })
  it('rejects ambiguous serialization, oversized manifests and missing proof', () => {
    expect(() => decodeSnapshot(Buffer.concat([encodeSnapshot(sample()), Buffer.from(' ')]))).toThrow()
    expect(() => encodeSnapshot({ ...sample(), manifest: Buffer.alloc(32769) })).toThrow()
    expect(() => encodeSnapshot({ ...sample(), releaseProof: Buffer.alloc(0) })).toThrow()
  })
})
