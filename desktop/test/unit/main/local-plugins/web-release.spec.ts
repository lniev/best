import { expect, it, vi } from 'vitest'
import { verify } from 'node:crypto'
import { digest, encodeSnapshot } from '../../../../src/main/local-plugins/archive'
import { openMacWeb } from '../../../../src/main/local-plugins/mac-web'
import {
  createWebInstallSource,
  verifyWeb,
  webDistribution,
  type WebDistribution,
} from '../../../../src/main/local-plugins/web-release'

vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>()
  return { ...real, verify: vi.fn(real.verify) }
})

const sample = {
  manifest: Buffer.from('{}'),
  assets: [],
  program: Buffer.from('not executable'),
  releaseProof: Buffer.alloc(64),
}
const pins: WebDistribution = {
  hostTeam: 'AAAAAAAAAA',
  webTeam: 'BBBBBBBBBB',
  bridgeSha256: 'a'.repeat(64),
  sourceId: 'example',
  policyRevision: '1',
  packageVersion: '1.0.0',
  programSha256: digest(sample.program),
  pageSha256: 'b'.repeat(64),
  programId: 'com.best.desktop.web-service',
  programVersion: '1.0.0',
  archiveSha256: digest(encodeSnapshot(sample)),
  // Public vector, no signer or corresponding private key in the test.
  publicKey: Buffer.from(
    '302a300506032b6570032100d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    'hex',
  ).toString('base64'),
}

it('does not activate on missing approval or on a development host', async () => {
  expect(createWebInstallSource(null)).toBeNull()
  const source = createWebInstallSource(pins)!
  expect(await source.load(new AbortController().signal)).toBeNull()
  const owner = Object.freeze({
    userId: 1,
    realm: 'a'.repeat(64),
    loginScope: 'b'.repeat(64),
    signal: new AbortController().signal,
  })
  expect(openMacWeb(owner, 'c'.repeat(64), pins)).toBeNull()
  expect(openMacWeb(owner, 'c'.repeat(64), null)).toBeNull()
})

it.each([
  { readerTeam: 'AAAAAAAAAA' },
  { programId: 'com.best.desktop.reader' },
  { webTeam: '' },
  { programVersion: '2.0.0' },
  { pageSha256: '*' },
  { publicKey: '' },
  { archiveSha256: 'invalid' },
  { sourceId: '../other' },
])('refuses cross-role or invalid release policy %#', (change) => {
  expect(createWebInstallSource({ ...pins, ...change })).toBeNull()
})

it('refuses invalid signatures even on matching digests, and refuses file resources', async () => {
  const policy = webDistribution(pins)
  await expect(verifyWeb(sample, policy)).rejects.toThrow()
  const extra = { ...sample, assets: [{ entry: 'ui/index.html', bytes: Buffer.from('test') }] }
  await expect(
    verifyWeb(extra, webDistribution({ ...pins, archiveSha256: digest(encodeSnapshot(extra)) })),
  ).rejects.toThrow()
  await expect(verifyWeb({ ...sample, program: Buffer.from('changed') }, policy)).rejects.toThrow()
})

it('uses the Web domain, service target, version, page and all canonical input bytes in the signature', async () => {
  vi.mocked(verify).mockClear()
  const H = digest(encodeSnapshot({ ...sample, releaseProof: Uint8Array.of(0) }))
  await expect(verifyWeb(sample, webDistribution(pins))).rejects.toThrow()
  expect(verify).toHaveBeenCalledOnce()
  const call = vi.mocked(verify).mock.calls[0]
  expect(call[1]).toEqual(
    Buffer.from(
      JSON.stringify([
        'Best.web.v1',
        pins.sourceId,
        pins.policyRevision,
        pins.webTeam,
        pins.programId,
        pins.programVersion,
        'darwin-arm64',
        'services/app',
        '/',
        pins.pageSha256,
        H,
      ]),
    ),
  )
  expect(call[3]).toEqual(sample.releaseProof)
})
