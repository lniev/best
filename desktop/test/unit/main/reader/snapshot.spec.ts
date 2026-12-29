import { constants } from 'node:fs'
import { link, mkdtemp, open, rm, symlink, writeFile, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createSnapshot, type Files } from '../../../../src/main/reader/snapshot'

async function sample() {
  const dir = await mkdtemp(join(tmpdir(), 'best-snapshot-'))
  const handles: FileHandle[] = []
  onTestFinished(async () => {
    await Promise.all(handles.map((file) => file.close()))
    await rm(dir, { recursive: true })
  })
  const left = join(dir, 'left')
  const right = join(dir, 'right')
  const alias = join(dir, 'alias')
  await writeFile(left, Buffer.alloc(65539, 1))
  await writeFile(right, Buffer.alloc(8, 2))
  const openRead = async (path: string) => {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    handles.push(file)
    return file
  }
  async function capture(a = left, b = right, fileBytes = 65539, inputBytes = 65547) {
    const files: Files = [await openRead(a), await openRead(b)]
    const release = vi.fn(async () => ({ state: 'closed' }) as const)
    const current = vi.fn((pair: Files) => pair[0] === files[0] && pair[1] === files[1])
    const snapshot = createSnapshot({ select: async () => files, current, release }, { fileBytes, inputBytes })
    const read = vi.spyOn(files[0], 'read')
    const guard = vi.fn()
    const start = () => snapshot.capture(new AbortController().signal, guard)
    return { snapshot, start, read, files, release, guard, current }
  }
  return { dir, left, right, alias, openRead, capture }
}

it.each(['duplicate', 'hard link', 'directory', 'per file', 'combined'])(
  'refuses %s before the first byte',
  async (mode) => {
    const f = await sample()
    if (mode === 'hard link') await link(f.left, f.alias)
    const session = await f.capture(
      f.left,
      mode === 'duplicate' ? f.left : mode === 'directory' ? f.dir : f.right,
      mode === 'per file' ? 65538 : 65539,
      mode === 'combined' ? 65546 : 65547,
    )
    await expect(session.start()).rejects.toThrow()
    expect(session.read).not.toHaveBeenCalled()
    expect(await session.snapshot.release()).toEqual({ state: 'closed' })
    expect(session.files.map((file) => file.fd)).toEqual([-1, -1])
  },
)

it('rejects a terminal symlink at the synthetic native open boundary', async () => {
  const f = await sample()
  await symlink(f.right, f.alias)
  await expect(f.openRead(f.alias)).rejects.toMatchObject({ code: 'ELOOP' })
})

it('bounds each positional read, compares every chunk, and erases both buffers', async () => {
  const { capture } = await sample()
  const s = await capture()
  const pair = (await s.start())!
  expect(pair.map((bytes) => bytes.length)).toEqual([65539, 8])
  await s.snapshot.recheck(s.guard)
  expect(s.read).toHaveBeenCalledTimes(4)
  for (const args of s.read.mock.calls) expect(Number(Reflect.get(args, '2'))).toBeLessThanOrEqual(65536)
  // Deliberately corrupt the private test copy without changing file metadata.
  pair[0][65538] ^= 1
  await expect(s.snapshot.recheck(s.guard)).rejects.toThrow()
  expect(await s.snapshot.release()).toEqual({ state: 'closed' })
  expect(pair.every((bytes) => bytes.every((n) => n === 0))).toBe(true)
})

it('checks the native grant again between successive reads', async () => {
  const { capture } = await sample()
  const s = await capture()
  s.current.mockImplementation(() => !s.read.mock.calls.length)
  await expect(s.start()).rejects.toThrow()
  expect(s.read).toHaveBeenCalledOnce()
  await s.snapshot.release()
  expect(s.files.map((file) => file.fd)).toEqual([-1, -1])
})

it('tries both closes and native release even when the first proof fails', async () => {
  const { capture } = await sample()
  const s = await capture()
  await s.start()
  vi.spyOn(s.files[0], 'close').mockRejectedValueOnce(new Error('unconfirmed'))
  expect(await s.snapshot.release()).toEqual({ state: 'blocked' })
  expect(s.files[1].fd).toBe(-1)
  expect(s.release).toHaveBeenCalledOnce()
})
