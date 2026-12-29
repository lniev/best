import { expect, it } from 'vitest'
import { digest, encodeSnapshot, type Snapshot } from '../../../../src/main/local-plugins/archive'
import {
  checkReaderImage,
  distribution,
  openInspector,
  verifyArchive,
  type ReaderDistribution,
} from '../../../../src/main/local-plugins/reader-release'

const publicKey = Buffer.from(
  '302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  'hex',
).toString('base64')

function draft() {
  const sample: Snapshot = {
    manifest: Buffer.from('{}'),
    program: Buffer.from('synthetic'),
    releaseProof: Buffer.alloc(64),
    assets: [{ entry: 'ui/index.html', bytes: Buffer.from('local') }],
  }
  const policy: ReaderDistribution = {
    hostTeam: 'AAAAAAAAAA',
    readerTeam: 'BBBBBBBBBB',
    bridgeSha256: '1'.repeat(64),
    sourceId: 'example',
    policyRevision: '1',
    publicKey,
    packageVersion: '1.0.0',
    archiveSha256: digest(encodeSnapshot(sample)),
    programSha256: digest(sample.program),
  }
  return { sample, policy }
}

it('refuses incomplete pins, arbitrary requirement strings and the development host', () => {
  const { policy } = draft()
  expect(() => distribution(null)).toThrow()
  expect(() => openInspector(policy)).toThrow()
  for (const override of [
    { hostTeam: 'invalid' },
    { readerTeam: '*' },
    { readerTeam: '" or true' },
    { archiveSha256: 'f' },
    { bridgeSha256: 'g'.repeat(64) },
    { publicKey: '' },
    { publicKey: Buffer.alloc(44).toString('base64') },
    { sourceId: '../test' },
    { policyRevision: '' },
  ])
    expect(() => distribution({ ...policy, ...override })).toThrow()
})

it('rejects an invalid detached signature even when every configured digest matches', async () => {
  const { sample, policy } = draft()
  const before = encodeSnapshot(sample)
  await expect(verifyArchive(sample, distribution(policy))).rejects.toThrow('本机对比不可用')
  expect(encodeSnapshot(sample)).toEqual(before)
})

it.each(['manifest', 'program', 'releaseProof', 'asset'] as const)('rejects changes in %s', async (field) => {
  const { sample, policy } = draft()
  const bytes = field === 'asset' ? sample.assets[0].bytes : sample[field]
  bytes[0] ^= 1
  expect(digest(encodeSnapshot(sample))).not.toBe(policy.archiveSha256)
  await expect(verifyArchive(sample, distribution(policy))).rejects.toThrow()
})

it('rejects a second service object even with a matching C6 archive digest', async () => {
  const { sample, policy } = draft()
  const extra = { ...sample, assets: [...sample.assets, { entry: 'services/extra', bytes: Buffer.from('other') }] }
  await expect(
    verifyArchive(extra, distribution({ ...policy, archiveSha256: digest(encodeSnapshot(extra)) })),
  ).rejects.toThrow()
})

it('refuses shell scripts, non-native slices, truncation and an additional executable search path', () => {
  expect(() => checkReaderImage(Buffer.from('#!/bin/sh'))).toThrow()
  const bytes = Buffer.alloc(40)
  bytes.writeUInt32LE(0xfeedfacf, 0)
  bytes.writeUInt32LE(0x1000007, 4)
  bytes.writeUInt32LE(2, 12)
  expect(() => checkReaderImage(bytes)).toThrow()
  bytes.writeUInt32LE(0x100000c, 4)
  bytes.writeUInt32LE(1, 16)
  bytes.writeUInt32LE(8, 20)
  bytes.writeUInt32LE(0x8000001c, 32)
  bytes.writeUInt32LE(8, 36)
  expect(() => checkReaderImage(bytes.subarray(0, 39))).toThrow()
  expect(() => checkReaderImage(bytes)).toThrow()
})
