import { constants, fstatSync } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createMacPair, type FileRole, type MacPairSource } from '../../../../src/main/reader/mac-pair'
import { createSnapshot } from '../../../../src/main/reader/snapshot'
import { deferred } from '../../../../src/main/reader/transport'

const closed = { state: 'closed' } as const
const blocked = { state: 'blocked' } as const
const budget = { fileBytes: 8, inputBytes: 16 }
const guard = () => {}

// This source models an already authorized in-process handoff only. The
// platform choice and the native I/O policy cannot be proved by this fixture.
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'best-mac-pair-'))
  const handles = new Map<FileRole, Awaited<ReturnType<typeof open>>>()
  onTestFinished(async () => {
    await Promise.all([...handles.values()].map((file) => file.close()))
    await rm(root, { recursive: true })
  })
  const original = join(root, 'z-original')
  const revision = join(root, 'a-revision')
  await writeFile(original, 'alpha:01')
  await writeFile(revision, 'beta:002')
  for (const role of ['revision', 'original'] as const) {
    handles.set(role, await open(role === 'original' ? original : revision, constants.O_RDONLY | constants.O_NOFOLLOW))
  }
  const controller = new AbortController()
  const descriptor = vi.fn((role: FileRole) => handles.get(role)!.fd)
  const source = {
    choose: vi.fn<MacPairSource['choose']>(async () => 'selected'),
    descriptor,
    current: vi.fn((a: number, b: number) => a === handles.get('original')!.fd && b === handles.get('revision')!.fd),
    read: vi.fn<MacPairSource['read']>(async (role, target, position) => {
      const { bytesRead } = await handles.get(role)!.read(target, 0, target.length, position)
      return bytesRead
    }),
    close: vi.fn((role: FileRole) => handles.get(role)!.close()),
    release: vi.fn<MacPairSource['release']>(async () => {
      for (const file of handles.values()) if (file.fd !== -1) await file.close()
      return closed
    }),
  }
  const native = createMacPair(source)!
  return { native, source, handles, controller, signal: controller.signal }
}

it('denies an absent native owner or unsupported host', () => {
  expect(createMacPair(null)).toBeNull()
  expect(createMacPair({} as MacPairSource)).toBeNull()
})

if (process.platform === 'darwin' && process.arch === 'arm64') {
  it('binds roles independently of name and acquisition order, including F4 rechecks and close', async () => {
    const f = await setup()
    expect(createMacPair(f.source)).toBeNull()
    const snapshot = createSnapshot(f.native, budget)
    const pair = (await snapshot.capture(f.signal, guard))!
    expect(pair.map((bytes) => Buffer.from(bytes).toString())).toEqual(['alpha:01', 'beta:002'])
    await snapshot.recheck(guard)
    expect(f.source.read.mock.calls.map(([role]) => role)).toEqual(['original', 'revision', 'original', 'revision'])
    const fds = [...f.handles.values()].map((file) => file.fd)
    expect(await snapshot.release()).toEqual(closed)
    expect(await f.native.release()).toEqual(closed)
    expect(f.source.close).toHaveBeenCalledTimes(2)
    expect(f.source.release).toHaveBeenCalledOnce()
    for (const fd of fds) expect(() => fstatSync(fd)).toThrow()
    expect(pair.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true)
  })

  it('offers only the requested subrange and rejects a swapped or second handoff', async () => {
    const f = await setup()
    const pair = (await f.native.select(f.signal))!
    await expect(f.native.select(f.signal)).rejects.toThrow()
    expect(f.native.current([pair[1], pair[0]])).toBe(false)
    const target = Buffer.alloc(5, 46)
    await pair[0].read(target, 1, 3, 1)
    expect(target.toString()).toBe('.lph.')
    expect(f.source.read.mock.calls[0][1].length).toBe(3)
    await expect(pair[0].read(target, 4, 2, 1)).rejects.toThrow()
    await expect(pair[0].read(target, 0, 1, -1)).rejects.toThrow()
    expect(f.source.read).toHaveBeenCalledOnce()
    expect(await f.native.release()).toEqual(closed)
    expect(f.native.current(pair)).toBe(false)
    await expect(pair[0].read(target, 0, 1, 0)).rejects.toThrow()
  })

  it.each(['abort', 'changed', 'invalidLength', 'exception'] as const)(
    'discards data on %s at read completion',
    async (mode) => {
      const f = await setup()
      const files = (await f.native.select(f.signal))!
      f.source.read.mockImplementation(async (_, target) => {
        target.fill(42)
        if (mode === 'abort') f.controller.abort()
        if (mode === 'changed') f.source.descriptor.mockReturnValue(-1)
        if (mode === 'exception') throw new Error('private')
        return mode === 'invalidLength' ? 99 : target.length
      })
      const target = Buffer.alloc(4, 1)
      await expect(files[0].read(target, 1, 2, 0)).rejects.toEqual(new Error('Selected files unavailable'))
      expect([...target]).toEqual([1, 0, 0, 1])
      expect(await f.native.release()).toEqual(closed)
    },
  )

  it('waits for the native read before closing and never publishes its late bytes', async () => {
    const f = await setup()
    const files = (await f.native.select(f.signal))!
    const started = deferred<void>()
    const finish = deferred<number>()
    f.source.read.mockImplementation(async (_, target) => {
      started.resolve()
      target.fill(42)
      return finish.promise
    })
    const target = Buffer.alloc(4)
    const read = files[0].read(target, 0, 4, 0)
    await started.promise
    await expect(files[1].read(Buffer.alloc(4), 0, 4, 0)).rejects.toThrow()
    const end = f.native.release()
    expect(f.native.release()).toBe(end)
    expect(f.source.close).not.toHaveBeenCalled()
    finish.resolve(4)
    await expect(read).rejects.toThrow()
    expect(target.equals(Buffer.alloc(4))).toBe(true)
    expect(await end).toEqual(closed)
    expect(f.source.close).toHaveBeenCalledTimes(2)
  })

  it.each(['cancelled', 'partial', 'stale', 'duplicate'] as const)(
    'joins native cleanup on %s selection',
    async (mode) => {
      const f = await setup()
      if (mode === 'cancelled') f.source.choose.mockResolvedValue('cancelled')
      if (mode === 'partial') f.source.choose.mockRejectedValue(new Error('private'))
      if (mode === 'stale') f.source.current.mockReturnValue(false)
      if (mode === 'duplicate') f.source.descriptor.mockReturnValue(f.handles.get('original')!.fd)
      const result = f.native.select(f.signal)
      if (mode === 'cancelled') expect(await result).toBeNull()
      else await expect(result).rejects.toEqual(new Error('Selected files unavailable'))
      expect(await f.native.release()).toEqual(closed)
      expect(f.source.read).not.toHaveBeenCalled()
      expect(f.source.release).toHaveBeenCalledOnce()
      expect([...f.handles.values()].every((file) => file.fd === -1)).toBe(true)
    },
  )

  it('waits for a late choice without adopting or reading after release', async () => {
    const f = await setup()
    const started = deferred<void>()
    const finish = deferred<'selected'>()
    f.source.choose.mockImplementation(async () => {
      started.resolve()
      return finish.promise
    })
    const selecting = f.native.select(f.signal)
    await started.promise
    f.controller.abort()
    const end = f.native.release()
    expect(f.source.release).not.toHaveBeenCalled()
    finish.resolve('selected')
    await expect(selecting).rejects.toThrow('Selected files unavailable')
    expect(await end).toEqual(closed)
    expect(f.source.read).not.toHaveBeenCalled()
    expect(f.source.release).toHaveBeenCalledOnce()
    expect([...f.handles.values()].every((file) => file.fd === -1)).toBe(true)
  })

  it.each(['reject', 'stillOpen', 'missingProof'] as const)(
    'never retries or upgrades an uncertain close on %s',
    async (mode) => {
      const f = await setup()
      const files = (await f.native.select(f.signal))!
      if (mode === 'reject') f.source.close.mockRejectedValueOnce(new Error('private'))
      if (mode === 'stillOpen') f.source.close.mockResolvedValueOnce(undefined)
      if (mode === 'missingProof') f.source.release.mockRejectedValueOnce(new Error('private'))
      const close = files[0].close()
      expect(files[0].close()).toBe(close)
      if (mode !== 'missingProof') await expect(close).rejects.toThrow()
      else await close
      expect(await f.native.release()).toEqual(blocked)
      expect(await f.native.release()).toEqual(blocked)
      expect(f.source.close).toHaveBeenCalledTimes(2)
      expect(f.source.release).toHaveBeenCalledOnce()
    },
  )
}
