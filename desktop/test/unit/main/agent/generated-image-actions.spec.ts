import { randomUUID } from 'node:crypto'
import {
  linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import type { BrowserWindow } from 'electron'

const native = vi.hoisted(() => ({
  createFromBuffer: vi.fn(),
  write: vi.fn(),
  showSaveDialog: vi.fn(),
  showItemInFolder: vi.fn(),
  getPath: vi.fn(),
}))
vi.mock('electron', () => ({
  app: { getPath: native.getPath },
  nativeImage: { createFromBuffer: native.createFromBuffer },
  clipboard: { write: native.write },
  ClipboardItem: class {
    constructor(readonly items: Record<string, Blob>) {}
  },
  dialog: { showSaveDialog: native.showSaveDialog },
  shell: { showItemInFolder: native.showItemInFolder },
}))

import { AgentError } from '../../../../src/main/agent/errors'
import { createGeneratedImageActions } from '../../../../src/main/agent/generated-image-actions'
import { executionImageData } from '../../../../src/main/filesystem/execution-images'

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
)
const image = executionImageData(png)
const ids = { taskId: randomUUID(), imageId: randomUUID() }
const copy = { ...ids, action: 'copy' } as const
const save = { ...ids, action: 'save' } as const
const download = { ...ids, action: 'download' } as const
const reveal = { ...ids, action: 'reveal' } as const
const owner = {} as BrowserWindow
const guard = () => {}
const reject = () => { throw new Error('private /test/path') }
let base: string
let root: string
let downloads: string
let run: ReturnType<typeof createGeneratedImageActions>

function choose(path: string) {
  native.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: path })
}

beforeEach(() => {
  vi.resetAllMocks()
  base = mkdtempSync(join(realpathSync(tmpdir()), 'best-image-action-'))
  root = join(base, 'project')
  downloads = join(base, 'downloads')
  mkdirSync(root)
  mkdirSync(downloads)
  native.getPath.mockReturnValue(downloads)
  native.createFromBuffer.mockImplementation((bytes: Buffer) => ({ isEmpty: () => false, toPNG: () => bytes }))
  run = createGeneratedImageActions(owner)
})

afterEach(() => {
  rmSync(base, { recursive: true, force: true })
})

it('copies only an approved native image, rechecking the grant after decoding', async () => {
  expect(await run(copy, image, root, guard)).toBe(true)
  expect(native.createFromBuffer).toHaveBeenCalledWith(png)
  const item = native.write.mock.calls[0][0][0].items['image/png'] as Blob
  expect(item.type).toBe('image/png')
  expect(Buffer.from(await item.arrayBuffer())).toEqual(png)
  expect(native.showSaveDialog).not.toHaveBeenCalled()
  native.createFromBuffer.mockReturnValueOnce({ isEmpty: () => true })
  await expect(run(copy, image, root, guard)).rejects.toThrow('无法解码')
  let live = true
  native.createFromBuffer.mockImplementationOnce(() => {
    live = false
    return { isEmpty: () => false, toPNG: () => png }
  })
  await expect(run(copy, image, root, () => { if (!live) reject() })).rejects.toThrow('已失效')
  await expect(run(copy, { dataUrl: image.dataUrl.replace('png', 'jpeg') }, root, guard)).rejects.toThrow(AgentError)
  expect(native.write).toHaveBeenCalledTimes(1)
})

it('uses a decoded PNG for WebP clipboard data but saves the original WebP bytes', async () => {
  const bytes = await sharp({ create: { width: 3, height: 2, channels: 4, background: '#112233' } }).webp().toBuffer()
  const webp = executionImageData(bytes)
  expect(await run(copy, webp, root, guard)).toBe(true)
  expect(await sharp(native.createFromBuffer.mock.calls[0][0]).metadata()).toMatchObject({
    width: 3, height: 2, format: 'png',
  })
  const path = join(downloads, 'test.webp')
  choose(path)
  expect(await run(download, webp, root, guard)).toBe(true)
  expect(native.getPath).toHaveBeenCalledWith('downloads')
  const [parent, options] = native.showSaveDialog.mock.calls[0]
  expect(parent).toBe(owner)
  expect(options.defaultPath).toBe(join(downloads, 'Everon-' + ids.imageId.slice(0, 8) + '.webp'))
  expect(options.filters[0].extensions).toEqual(['webp'])
  expect(readFileSync(path)).toEqual(bytes)
})

it('saves only new image files and reveals the latest successful selection in its own manager and turn', async () => {
  const path = join(root, '原图.png')
  const second = join(downloads, 'image.png')
  await expect(run(reveal, image, root, guard)).rejects.toThrow('请先保存')
  choose(path)
  expect(await run(save, image, root, guard)).toBe(true)
  expect(dirname(native.showSaveDialog.mock.calls[0][1].defaultPath)).toBe(root)
  expect(readFileSync(path)).toEqual(png)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(await run(reveal, image, root, guard)).toBe(true)
  expect(native.showItemInFolder).toHaveBeenLastCalledWith(path)
  choose(second)
  expect(await run(download, image, root, guard)).toBe(true)
  native.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: path })
  expect(await run(save, image, root, guard)).toBe(false)
  expect(await run(reveal, image, root, guard)).toBe(true)
  expect(native.showItemInFolder).toHaveBeenLastCalledWith(second)
  await expect(run({ ...reveal, taskId: randomUUID() }, image, root, guard)).rejects.toThrow('请先保存')
  await expect(run({ ...reveal, imageId: randomUUID() }, image, root, guard)).rejects.toThrow('请先保存')
  await expect(run(reveal, image, downloads, guard)).rejects.toThrow('请先保存')
  await expect(createGeneratedImageActions(owner)(reveal, image, root, guard)).rejects.toThrow('请先保存')
  expect(native.showItemInFolder).toHaveBeenCalledTimes(2)
})

it.each(['replace', 'modify', 'symlink', 'hardlink'] as const)('refuses to reveal changed files (%s)', async kind => {
  const path = join(root, 'test.png')
  const other = join(root, 'other.png')
  choose(path)
  expect(await run(save, image, root, guard)).toBe(true)
  if (kind === 'modify') writeFileSync(path, 'changed')
  else if (kind === 'hardlink') linkSync(path, other)
  else {
    renameSync(path, other)
    if (kind === 'replace') writeFileSync(path, png)
    else symlinkSync(other, path)
  }
  await expect(run(reveal, image, root, guard)).rejects.toThrow('重新保存')
  expect(native.showItemInFolder).not.toHaveBeenCalled()
})

it('refuses non-project saves, hidden paths, linked parents and overwrites including late arrivals', async () => {
  const path = join(root, 'exists.png')
  writeFileSync(path, 'original')
  const linked = join(root, 'link')
  symlinkSync(downloads, linked)
  mkdirSync(join(root, 'out'))
  for (const target of [
    path, join(downloads, 'outside.png'), join(root, '.hidden.png'), join(root, 'out', 'file.png'),
    join(root, 'wrong.jpg'), join(root, 'name.html'), join(linked, 'outside.png'), root + '/../downloads/file.png',
  ]) {
    choose(target)
    await expect(run(save, image, root, guard)).rejects.toThrow(AgentError)
  }
  choose(join(root, 'bypass.png'))
  await expect(run(download, image, root, guard)).rejects.toThrow('保存到项目')
  const race = join(root, 'late.png')
  choose(race)
  const publish = () => {
    if (readdirSync(root).some(name => name.startsWith('.best-save-')) && !readdirSync(root).includes('late.png'))
      writeFileSync(race, 'mine')
  }
  await expect(run(save, image, root, publish)).rejects.toThrow('已存在')
  expect(readFileSync(race, 'utf8')).toBe('mine')
  expect(readFileSync(path, 'utf8')).toBe('original')
  expect(readdirSync(downloads)).toEqual([])
  expect(readdirSync(root).sort()).toEqual(['exists.png', 'late.png', 'link', 'out'])
})

it('rechecks authorization before the dialog, after it closes and immediately before publication', async () => {
  const path = join(root, 'test.png')
  await expect(run(save, image, root, reject)).rejects.toThrow('已失效')
  expect(native.showSaveDialog).not.toHaveBeenCalled()
  let live = true
  native.showSaveDialog.mockImplementationOnce(async () => {
    live = false
    return { canceled: false, filePath: path }
  })
  await expect(run(save, image, root, () => { if (!live) reject() })).rejects.toThrow('已失效')
  choose(path)
  await expect(run(save, image, root, () => {
    if (readdirSync(root).some(name => statSync(join(root, name)).size > 0)) reject()
  })).rejects.toThrow('已失效')
  expect(readdirSync(root)).toEqual([])
  native.showSaveDialog.mockRejectedValueOnce(new Error('/private/path/token'))
  await expect(run(save, image, root, guard)).rejects.toThrow(/^图片操作失败/)
})
