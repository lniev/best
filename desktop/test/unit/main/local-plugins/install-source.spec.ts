import { constants, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  clearSnapshot,
  digest,
  encodeSnapshot,
  maxArchive,
  type Snapshot,
} from '../../../../src/main/local-plugins/archive'
import { createInstallSource } from '../../../../src/main/local-plugins/install-source'
import { application, type ReaderDistribution } from '../../../../src/main/local-plugins/reader-release'

const io = vi.hoisted(() => ({
  access: vi.fn(),
  lstat: vi.fn(),
  open: vi.fn(),
  proof: vi.fn(),
  policy: vi.fn(),
  lock: vi.fn(),
  close: vi.fn(),
}))
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  access: io.access,
  lstat: io.lstat,
  open: io.open,
}))
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: () => '/Library/Best/Best.app/Contents/Resources/app.asar',
    hasSingleInstanceLock: io.lock,
  },
}))

// The packaged host, protected directory metadata and issuer are simulated.
// C6 encoding and the read-only descriptor operations use actual local bytes.
vi.mock('../../../../src/main/local-plugins/reader-release', async (original) => {
  const real = await original<typeof import('../../../../src/main/local-plugins/reader-release')>()
  return {
    ...real,
    distribution: io.policy,
    verifyArchive: io.proof,
  }
})
const disk = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const fixed = application + '/Contents/Resources/BestReader.snapshot'
const minimal: Snapshot = {
  manifest: Buffer.from('{}'),
  program: Buffer.from('not executable'),
  releaseProof: Buffer.alloc(64, 1),
  assets: [{ entry: 'ui/index.html', bytes: Buffer.from('sample') }],
}
let root: string
let file: string
let body: Buffer
let release: ReaderDistribution
let modify: (info: BigIntStats, path: string) => void
let duringRead: () => void
let captured: Buffer | undefined

function source() {
  const result = createInstallSource(release)
  expect(result).not.toBeNull()
  return result!
}

beforeEach(async () => {
  root = await disk.mkdtemp(join(await disk.realpath(tmpdir()), 'install-source-'))
  file = join(root, 'archive')
  body = encodeSnapshot(minimal)
  await disk.writeFile(file, body, { flag: 'wx', mode: 0o400 })
  release = { sourceId: 'fixture', archiveSha256: digest(body) } as ReaderDistribution
  modify = () => {}
  duringRead = () => {}
  captured = undefined
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: { value: 'darwin' },
      arch: { value: 'arm64' },
      type: { value: 'browser' },
      execPath: { value: application + '/Contents/MacOS/Best' },
    }),
  )
  io.lock.mockReturnValue(true)
  io.policy.mockImplementation((pins: ReaderDistribution) => ({ pins: Object.freeze({ ...pins }) }))
  io.proof.mockResolvedValue({ archive: release.archiveSha256, byteLength: minimal.program.length })
  io.lstat.mockImplementation(async (path: string) => {
    const info = await disk.lstat(path === fixed ? file : root, { bigint: true })
    info.uid = 0n
    modify(info, path)
    return info
  })
  io.access.mockImplementation(async (path: string, mode: number) => {
    if (mode !== constants.W_OK) throw Error('unexpected access')
    if (path === fixed) return disk.access(file, mode)
    throw Object.assign(Error(), { code: 'EACCES' })
  })
  io.open.mockImplementation(async (path: string, flags: number) => {
    if (path !== fixed) throw Error('unknown source')
    const fd = await disk.open(file, flags)
    return {
      async stat() {
        const info = await fd.stat({ bigint: true })
        info.uid = 0n
        return info
      },
      async read(bytes: Buffer, start: number, length: number, offset: number) {
        captured = bytes
        const read = await fd.read(bytes, start, Math.min(11, length), offset)
        duringRead()
        return read
      },
      async close() {
        await fd.close()
        io.close()
      },
    }
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  await disk.rm(root, { recursive: true })
})

it('fails without static release material, missing trust or a valid host', async () => {
  expect(createInstallSource(null)).toBeNull()
  io.policy.mockImplementationOnce(() => {
    throw Error('missing release')
  })
  expect(createInstallSource({} as ReaderDistribution)).toBeNull()
  const s = source()
  io.lock.mockReturnValue(false)
  expect(await s.load(new AbortController().signal)).toBeNull()
  io.lock.mockReturnValue(true)
  expect(await s.load(AbortSignal.abort())).toBeNull()
  expect(io.open).not.toHaveBeenCalled()
})

it('uses only the fixed path and hands out independent, tightly owned snapshots', async () => {
  const s = source()
  expect(Object.isFrozen(s.distribution)).toBe(true)
  expect(Object.isFrozen(s)).toBe(true)
  Object.assign(release, { archiveSha256: '0'.repeat(64) })
  const a = await s.load(new AbortController().signal)
  const b = await s.load(new AbortController().signal)
  expect(a && encodeSnapshot(a)).toEqual(body)
  expect(b && encodeSnapshot(b)).toEqual(body)
  expect(io.open.mock.calls).toEqual(Array(2).fill([fixed, constants.O_RDONLY | constants.O_NONBLOCK | 0x20000000]))
  expect(io.proof).toHaveBeenCalledTimes(2)
  expect(io.close).toHaveBeenCalledTimes(2)
  expect(captured?.every((byte) => byte === 0)).toBe(true)
  const fields = [a!.manifest, a!.program, a!.releaseProof, a!.assets[0].bytes]
  expect(new Set(fields.map((field) => field.buffer)).size).toBe(4)
  for (const field of fields) expect(field.buffer.byteLength).toBe(field.byteLength)
  clearSnapshot(a!)
  expect(encodeSnapshot(b!)).toEqual(body)
  expect(await disk.readFile(file)).toEqual(body)
})

it.each(['missing', 'link', 'hardlink', 'writable', 'oversize', 'wrong owner', 'other volume', 'executable'])(
  'rejects %s before allocating or reading the archive',
  async (mode) => {
    if (mode === 'missing') await disk.unlink(file)
    if (mode === 'link') {
      await disk.rename(file, file + '.first')
      await disk.symlink(file + '.first', file)
    }
    if (mode === 'hardlink') await disk.link(file, file + '.other')
    if (mode === 'writable') io.access.mockResolvedValue(undefined)
    if (mode === 'oversize') {
      await disk.truncate(await writableCopy(), maxArchive + 1)
      await disk.chmod(file, 0o400)
    }
    if (mode === 'executable') await disk.chmod(file, 0o500)
    modify = (st, path) => {
      if (mode === 'wrong owner' && path === application) st.uid = 1n
      if (mode === 'other volume' && path === fixed) st.dev += 1n
    }
    expect(await source().load(new AbortController().signal)).toBeNull()
    expect(io.open).not.toHaveBeenCalled()
    expect(io.proof).not.toHaveBeenCalled()
  },
)

async function writableCopy() {
  await disk.chmod(file, 0o600)
  return file
}

it.each(['modified', 'noncanonical', 'wrong signature', 'revoked', 'replaced', 'close failure'])(
  'withholds the snapshot on %s and clears borrowed bytes',
  async (mode) => {
    if (mode === 'modified' || mode === 'noncanonical') {
      const changed =
        mode === 'modified'
          ? encodeSnapshot({ ...minimal, program: Buffer.from('replacement') })
          : Buffer.concat([body, Buffer.from('\n')])
      await disk.writeFile(await writableCopy(), changed)
      await disk.chmod(file, 0o400)
      if (mode === 'noncanonical') Object.assign(release, { archiveSha256: digest(changed) })
    }
    if (mode === 'wrong signature') io.proof.mockRejectedValue(Error('private issuer error'))
    if (mode === 'close failure')
      io.close.mockImplementation(() => {
        throw Error('private path')
      })
    const proof = { archive: release.archiveSha256, byteLength: minimal.program.length }
    if (mode === 'revoked')
      io.proof.mockImplementation(async () => {
        io.lock.mockReturnValue(false)
        return proof
      })
    if (mode === 'replaced')
      io.proof.mockImplementation(async () => {
        await disk.rename(file, file + '.old')
        await disk.writeFile(file, body, { flag: 'wx', mode: 0o400 })
        return proof
      })
    const s = source()
    expect(await s.load(new AbortController().signal)).toBeNull()
    if (mode === 'close failure') {
      expect(await s.load(new AbortController().signal)).toBeNull()
      expect(io.open).toHaveBeenCalledOnce()
    }
    expect(io.close).toHaveBeenCalledOnce()
    expect(captured?.every((byte) => byte === 0)).toBe(true)
    if (mode === 'modified' || mode === 'noncanonical') expect(io.proof).not.toHaveBeenCalled()
    else expect(io.proof.mock.calls[0][0].program.every((byte: number) => byte === 0)).toBe(true)
  },
)

it('does not continue a cancelled partial read or queue a duplicate request', async () => {
  const s = source()
  const controller = new AbortController()
  duringRead = () => controller.abort()
  const first = s.load(controller.signal)
  expect(await s.load(new AbortController().signal)).toBeNull()
  expect(await first).toBeNull()
  expect(io.open).toHaveBeenCalledOnce()
  expect(io.close).toHaveBeenCalledOnce()
  expect(io.proof).not.toHaveBeenCalled()
  expect(captured?.every((byte) => byte === 0)).toBe(true)
})

it.runIf(process.platform === 'darwin')('refuses a link substituted after metadata checks at kernel open', async () => {
  const original = io.open.getMockImplementation()!
  io.open.mockImplementationOnce(async (path: string, flags: number) => {
    await disk.rename(file, file + '.old')
    await disk.symlink(file + '.old', file)
    return original(path, flags)
  })
  expect(await source().load(new AbortController().signal)).toBeNull()
  expect(io.open).toHaveBeenCalledOnce()
  expect(captured).toBeUndefined()
  expect(io.proof).not.toHaveBeenCalled()
})

it('discards a signature result completed after the original action was cancelled', async () => {
  const c = new AbortController()
  io.proof.mockImplementationOnce(async () => {
    c.abort()
    return { archive: release.archiveSha256, byteLength: minimal.program.length }
  })
  expect(await source().load(c.signal)).toBeNull()
  expect(io.close).toHaveBeenCalledOnce()
  expect(captured?.every((byte) => byte === 0)).toBe(true)
})

it('rejects a borrowed verification result for a different release', async () => {
  io.proof.mockResolvedValueOnce({ archive: '0'.repeat(64), byteLength: minimal.program.length })
  expect(await source().load(new AbortController().signal)).toBeNull()
  expect(io.close).toHaveBeenCalledOnce()
})
